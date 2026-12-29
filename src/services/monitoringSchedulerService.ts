import type { PrismaClient } from "../database/generated/client.js";
import { prisma as defaultPrisma } from "../database/index.js";
import { PanelCredentialService } from "./pterodactyl/panelCredentialService.js";
import { ServerDetailService } from "./pterodactyl/serverDetailService.js";
import type { NormalizedServer, NormalizedServerDetails } from "./pterodactyl/types/index.js";
import { PterodactylError, PterodactylRateLimitError } from "./pterodactyl/errors/index.js";
import { TelemetryCacheService, sharedTelemetryCache } from "./telemetryCacheService.js";
import { AlertService, sharedAlertService } from "./alertService.js";
import { DashboardService, sharedDashboardService } from "./dashboardService.js";
import { domainEvents } from "./domainEvents.js";
import { logger } from "../utils/logger.js";

export interface BoundedMonitoringIntervals {
  startingStoppingSec: number;
  activeRunningSec: number;
  idleRunningSec: number;
  offlineSec: number;
  suspendedSec: number;
  metadataSec: number;
  dashboardEditSec: number;
  maxBackoffSec: number;
}

export const MONITORING_BOUNDS = {
  startingStoppingSec: { min: 10, max: 300, defaultValue: 20 },
  activeRunningSec: { min: 15, max: 600, defaultValue: 30 },
  idleRunningSec: { min: 20, max: 1800, defaultValue: 60 },
  offlineSec: { min: 30, max: 3600, defaultValue: 120 },
  suspendedSec: { min: 60, max: 3600, defaultValue: 300 },
  metadataSec: { min: 60, max: 3600, defaultValue: 300 },
  dashboardEditSec: { min: 15, max: 600, defaultValue: 45 },
  maxBackoffSec: { min: 60, max: 3600, defaultValue: 600 },
} as const;

export function clampMonitoringValue(
  key: keyof typeof MONITORING_BOUNDS,
  value: number | null | undefined,
): number {
  const spec = MONITORING_BOUNDS[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return spec.defaultValue;
  }
  return Math.max(spec.min, Math.min(spec.max, Math.round(value)));
}

export function normalizeMonitoringIntervals(
  partial?: Partial<BoundedMonitoringIntervals> | null,
): BoundedMonitoringIntervals {
  return {
    startingStoppingSec: clampMonitoringValue("startingStoppingSec", partial?.startingStoppingSec),
    activeRunningSec: clampMonitoringValue("activeRunningSec", partial?.activeRunningSec),
    idleRunningSec: clampMonitoringValue("idleRunningSec", partial?.idleRunningSec),
    offlineSec: clampMonitoringValue("offlineSec", partial?.offlineSec),
    suspendedSec: clampMonitoringValue("suspendedSec", partial?.suspendedSec),
    metadataSec: clampMonitoringValue("metadataSec", partial?.metadataSec),
    dashboardEditSec: clampMonitoringValue("dashboardEditSec", partial?.dashboardEditSec),
    maxBackoffSec: clampMonitoringValue("maxBackoffSec", partial?.maxBackoffSec),
  };
}

export interface MonitoredTargetState {
  readonly guildId: string;
  readonly serverMappingId: string;
  readonly panelConnectionId: string;
  readonly pterodactylServerId: string;
  serverName: string;
  panelName: string;
  hasDashboard: boolean;
  hasSubscription: boolean;
  dashboardIds: string[];
  intervals: BoundedMonitoringIntervals;
  nextPollAt: number;
  inFlight: boolean;
  consecutiveFailures: number;
  lastErrorRetryAfterMs: number | null;
  lastMetadataAt: number;
  lastInteractionAt: number;
  priorityPending: boolean;
  lastPolledAt: number;
}

export type MonitoringServerFetcher = (params: {
  guildId: string;
  panelConnectionId: string;
  serverMappingId: string;
  pterodactylServerId: string;
  cachedMetadata: NormalizedServer | null;
  fetchMetadata: boolean;
}) => Promise<NormalizedServerDetails>;

export interface MonitoringSchedulerOptions {
  prismaClient?: PrismaClient;
  credentialService?: PanelCredentialService;
  telemetryCache?: TelemetryCacheService;
  alertService?: AlertService;
  dashboardService?: DashboardService;
  fetcher?: MonitoringServerFetcher;
  maxConcurrentPolls?: number;
  maxConcurrentPerPanel?: number;
  maxPendingQueue?: number;
  syncIntervalMs?: number;
  privacyReconcileIntervalMs?: number;
  reconcileBatchSize?: number;
  activeInteractionWindowMs?: number;
  jitterFactor?: number;
  drainTimeoutMs?: number;
  randomFn?: () => number;
}

export interface MonitoringSchedulerStats {
  running: boolean;
  monitoredTargets: number;
  activePolls: number;
  maxObservedConcurrency: number;
  totalPolls: number;
  totalSucceeded: number;
  totalFailed: number;
  droppedQueueCount: number;
  dashboardEditsTriggered: number;
  dashboardEditsSkippedCooldown: number;
}

const DEFAULT_ACTIVE_INTERACTION_WINDOW_MS = 300_000;
const DEFAULT_SYNC_INTERVAL_MS = 60_000;
const DEFAULT_PRIVACY_RECONCILE_MS = 300_000;
const DEFAULT_RECONCILE_BATCH = 5;
const MAX_TICK_SLEEP_MS = 30_000;

/**
 * Centralized adaptive monitoring scheduler.
 * Drives all server polling, bounded telemetry caching, lifecycle/threshold alerting,
 * decoupled dashboard message updates, and fallback privacy reconciliation from one
 * jittered timer loop with fair guild/panel concurrency limits.
 */
export class MonitoringSchedulerService {
  private readonly prisma: PrismaClient;
  private readonly credentialService: PanelCredentialService;
  private readonly telemetryCache: TelemetryCacheService;
  private readonly alertService: AlertService;
  private readonly dashboardService: DashboardService;
  private readonly fetcher?: MonitoringServerFetcher;

  private readonly maxConcurrentPolls: number;
  private readonly maxConcurrentPerPanel: number;
  private readonly maxPendingQueue: number;
  private readonly syncIntervalMs: number;
  private readonly privacyReconcileIntervalMs: number;
  private readonly reconcileBatchSize: number;
  private readonly activeInteractionWindowMs: number;
  private readonly jitterFactor: number;
  private readonly drainTimeoutMs: number;
  private readonly randomFn: () => number;

  private readonly targets = new Map<string, MonitoredTargetState>();
  private readonly activePollPromises = new Set<Promise<void>>();
  private readonly activePerPanel = new Map<string, number>();
  private readonly lastDashboardAutoEditAt = new Map<string, number>();
  private readonly unbindListeners: Array<() => void> = [];

  private running = false;
  private tickTimer: NodeJS.Timeout | null = null;
  private syncTimer: NodeJS.Timeout | null = null;
  private syncInFlight: Promise<void> | null = null;
  private lastPrivacyReconcileAt = 0;
  private reconcileGuildOffset = 0;

  private maxObservedConcurrency = 0;
  private totalPolls = 0;
  private totalSucceeded = 0;
  private totalFailed = 0;
  private droppedQueueCount = 0;
  private dashboardEditsTriggered = 0;
  private dashboardEditsSkippedCooldown = 0;

  constructor(options?: MonitoringSchedulerOptions) {
    this.prisma = options?.prismaClient ?? defaultPrisma;
    this.credentialService = options?.credentialService ?? new PanelCredentialService();
    this.telemetryCache = options?.telemetryCache ?? sharedTelemetryCache;
    this.alertService = options?.alertService ?? sharedAlertService;
    this.dashboardService = options?.dashboardService ?? sharedDashboardService;
    this.fetcher = options?.fetcher;

    this.maxConcurrentPolls = Math.max(1, options?.maxConcurrentPolls ?? 4);
    this.maxConcurrentPerPanel = Math.max(1, options?.maxConcurrentPerPanel ?? 2);
    this.maxPendingQueue = Math.max(10, options?.maxPendingQueue ?? 250);
    this.syncIntervalMs = Math.max(1000, options?.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS);
    this.privacyReconcileIntervalMs = Math.max(
      5000,
      options?.privacyReconcileIntervalMs ?? DEFAULT_PRIVACY_RECONCILE_MS,
    );
    this.reconcileBatchSize = Math.max(1, options?.reconcileBatchSize ?? DEFAULT_RECONCILE_BATCH);
    this.activeInteractionWindowMs = Math.max(
      5000,
      options?.activeInteractionWindowMs ?? DEFAULT_ACTIVE_INTERACTION_WINDOW_MS,
    );
    this.jitterFactor = Math.max(0, Math.min(0.4, options?.jitterFactor ?? 0.1));
    this.drainTimeoutMs = Math.max(100, options?.drainTimeoutMs ?? 2000);
    this.randomFn = options?.randomFn ?? Math.random;
  }

  public isRunning(): boolean {
    return this.running;
  }

  /**
   * Starts the centralized monitoring loop, binds reactive domain event hooks,
   * and synchronizes targets from PostgreSQL.
   */
  public async start(): Promise<void> {
    if (this.running) {
      return;
    }

    this.running = true;
    this.bindDomainEvents();
    await this.syncTargets();

    this.syncTimer = setInterval(() => {
      if (!this.running) return;
      void this.syncTargets().catch((err) => {
        logger.warn({ err }, "Periodic monitoring target sync failed");
      });
    }, this.syncIntervalMs);
    this.syncTimer.unref?.();

    this.scheduleNextTick(0);
  }

  /**
   * Gracefully stops timers, unbinds listeners, clears ephemeral scheduler state,
   * and waits up to `drainTimeoutMs` for in-flight polls to finish cleanly.
   */
  public async stop(): Promise<void> {
    this.running = false;
    this.unbindDomainEvents();

    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }

    if (this.activePollPromises.size > 0) {
      await Promise.race([
        Promise.allSettled(Array.from(this.activePollPromises)),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, this.drainTimeoutMs);
          t.unref?.();
        }),
      ]);
    }

    this.targets.clear();
    this.activePerPanel.clear();
    this.lastDashboardAutoEditAt.clear();
  }

  private bindDomainEvents(): void {
    if (this.unbindListeners.length > 0) {
      return;
    }

    this.unbindListeners.push(
      domainEvents.onServerActivity(({ serverMappingId, observedAt }) => {
        this.recordServerActivity(serverMappingId, observedAt.getTime());
      }),
      domainEvents.onServerPowerAccepted(({ guildId, serverMappingId, signal, observedAt }) => {
        void this.handlePowerSignalAccepted(guildId, serverMappingId, signal, observedAt);
      }),
      domainEvents.onServerUnlinked(({ serverMappingId }) => {
        this.removeTarget(serverMappingId);
      }),
      domainEvents.onPanelDisconnected(({ panelConnectionId }) => {
        this.removeTargetsByPanel(panelConnectionId);
      }),
    );
  }

  private unbindDomainEvents(): void {
    while (this.unbindListeners.length > 0) {
      const fn = this.unbindListeners.pop();
      fn?.();
    }
  }

  public recordServerActivity(serverMappingId: string, nowMs = Date.now()): void {
    const target = this.targets.get(serverMappingId);
    if (!target) {
      return;
    }
    target.lastInteractionAt = Math.max(target.lastInteractionAt, nowMs);
  }

  private async handlePowerSignalAccepted(
    guildId: string,
    serverMappingId: string,
    signal: "start" | "stop" | "restart" | "kill",
    observedAt: Date,
  ): Promise<void> {
    await this.alertService.recordAcceptedPowerSignal({
      guildId,
      serverMappingId,
      signal,
      acceptedAt: observedAt,
    });

    const target = this.targets.get(serverMappingId);
    if (target) {
      target.priorityPending = true;
      target.lastInteractionAt = observedAt.getTime();
      // Poll shortly after an accepted power request to observe state transitions quickly
      target.nextPollAt = Math.min(target.nextPollAt, observedAt.getTime() + 2000);
      if (this.running) {
        this.scheduleNextTick(2000);
      }
    }
  }

  public removeTarget(serverMappingId: string): void {
    this.targets.delete(serverMappingId);
    this.telemetryCache.deleteByMapping(serverMappingId);
  }

  public removeTargetsByPanel(panelConnectionId: string): void {
    for (const [id, target] of this.targets.entries()) {
      if (target.panelConnectionId === panelConnectionId) {
        this.targets.delete(id);
      }
    }
    this.telemetryCache.deleteByPanel(panelConnectionId);
  }

  /**
   * Synchronizes monitored server targets from PostgreSQL: active/stale dashboards
   * and enabled monitoring subscriptions (or guild-wide default monitoring).
   */
  public async syncTargets(nowMs = Date.now()): Promise<number> {
    if (this.syncInFlight) {
      await this.syncInFlight;
      return this.targets.size;
    }

    this.syncInFlight = (async () => {
      const [guildConfigs, subscriptions, dashboards, mappings] = await Promise.all([
        this.prisma.guildMonitoringConfig.findMany({}),
        this.prisma.monitoringSubscription.findMany({}),
        this.prisma.dashboard.findMany({}),
        this.prisma.serverMapping.findMany({
          include: { panelConnection: { select: { name: true } } },
        }),
      ]);

      const guildConfigMap = new Map(guildConfigs.map((c) => [c.guildId, c]));
      const subscriptionByMapping = new Map(subscriptions.map((s) => [s.serverMappingId, s]));
      const dashboardsByMapping = new Map<string, string[]>();

      for (const dash of dashboards) {
        if (!dash.serverMappingId) continue;
        if (dash.status !== "ACTIVE" && dash.status !== "STALE") continue;
        const list = dashboardsByMapping.get(dash.serverMappingId) ?? [];
        list.push(dash.id);
        dashboardsByMapping.set(dash.serverMappingId, list);
      }

      const activeIds = new Set<string>();

      for (const mapping of mappings) {
        const guildCfg = guildConfigMap.get(mapping.guildId);
        const sub = subscriptionByMapping.get(mapping.id);
        const dashIds = dashboardsByMapping.get(mapping.id) ?? [];

        const hasDashboard = dashIds.length > 0;
        const hasSubscription = sub ? sub.enabled : Boolean(guildCfg?.defaultEnabled);

        if (!hasDashboard && !hasSubscription) {
          continue;
        }

        // Enforce target queue upper bound cleanly
        if (!this.targets.has(mapping.id) && this.targets.size >= this.maxPendingQueue) {
          this.droppedQueueCount += 1;
          logger.warn(
            { guildId: mapping.guildId, serverMappingId: mapping.id, limit: this.maxPendingQueue },
            "Monitoring target queue cap reached; deferring additional target",
          );
          continue;
        }

        activeIds.add(mapping.id);
        const intervals = normalizeMonitoringIntervals({
          startingStoppingSec: guildCfg?.startingStoppingSec,
          activeRunningSec: sub?.activeRunningSec ?? guildCfg?.activeRunningSec,
          idleRunningSec: sub?.idleRunningSec ?? guildCfg?.idleRunningSec,
          offlineSec: sub?.offlineSec ?? guildCfg?.offlineSec,
          suspendedSec: guildCfg?.suspendedSec,
          metadataSec: guildCfg?.metadataSec,
          dashboardEditSec: guildCfg?.dashboardEditSec,
          maxBackoffSec: guildCfg?.maxBackoffSec,
        });

        const existing = this.targets.get(mapping.id);
        const panelName =
          "panelConnection" in mapping &&
          mapping.panelConnection &&
          typeof (mapping.panelConnection as { name?: string }).name === "string"
            ? (mapping.panelConnection as { name: string }).name
            : (existing?.panelName ?? "Connected Panel");

        if (existing) {
          existing.serverName = mapping.serverName;
          existing.panelName = panelName;
          existing.hasDashboard = hasDashboard;
          existing.hasSubscription = hasSubscription;
          existing.dashboardIds = dashIds;
          existing.intervals = intervals;
        } else {
          // Stagger initial polls using bounded jitter up to 2s so startup doesn't burst panels
          const initialStagger = Math.round(
            this.randomFn() * Math.min(2000, this.jitterFactor * 20000),
          );
          this.targets.set(mapping.id, {
            guildId: mapping.guildId,
            serverMappingId: mapping.id,
            panelConnectionId: mapping.panelConnectionId,
            pterodactylServerId: mapping.pterodactylServerId ?? mapping.id,
            serverName: mapping.serverName,
            panelName,
            hasDashboard,
            hasSubscription,
            dashboardIds: dashIds,
            intervals,
            nextPollAt: nowMs + initialStagger,
            inFlight: false,
            consecutiveFailures: 0,
            lastErrorRetryAfterMs: null,
            lastMetadataAt: 0,
            lastInteractionAt: 0,
            priorityPending: false,
            lastPolledAt: 0,
          });
        }
      }

      // Remove stale targets whose dashboards/subscriptions were removed or disabled
      for (const existingId of Array.from(this.targets.keys())) {
        if (!activeIds.has(existingId)) {
          this.targets.delete(existingId);
        }
      }
    })().finally(() => {
      this.syncInFlight = null;
    });

    await this.syncInFlight;
    return this.targets.size;
  }

  /**
   * Computes next adaptive polling delay in milliseconds for a target given its current state,
   * recent interaction timestamps, failures, upstream Retry-After, and configured jitter.
   */
  public computeNextDelayMs(target: MonitoredTargetState, nowMs: number): number {
    if (target.consecutiveFailures > 0) {
      const baseBackoffSec = Math.min(
        target.intervals.maxBackoffSec,
        30 * 2 ** Math.min(target.consecutiveFailures - 1, 6),
      );
      let backoffMs = baseBackoffSec * 1000;
      if (this.jitterFactor > 0) {
        const offset = (this.randomFn() * 2 - 1) * this.jitterFactor * backoffMs;
        backoffMs = Math.max(10_000, Math.round(backoffMs + offset));
      }
      if (target.lastErrorRetryAfterMs !== null) {
        backoffMs = Math.max(backoffMs, target.lastErrorRetryAfterMs);
      }
      return Math.min(
        backoffMs,
        Math.max(target.intervals.maxBackoffSec * 1000, target.lastErrorRetryAfterMs ?? 0),
      );
    }

    const cached = this.telemetryCache.get(
      target.guildId,
      target.panelConnectionId,
      target.serverMappingId,
    );

    let baseSec = target.intervals.idleRunningSec;
    const server = cached?.details?.server;
    const resources = cached?.details?.resources;
    const state = resources?.currentState;

    if (server?.isSuspended || resources?.isSuspended) {
      baseSec = target.intervals.suspendedSec;
    } else if (server?.isInstalling || server?.isTransferring) {
      baseSec = target.intervals.suspendedSec;
    } else if (state === "starting" || state === "stopping" || target.priorityPending) {
      baseSec = target.intervals.startingStoppingSec;
    } else if (state === "offline" || state === "stopped") {
      baseSec = target.intervals.offlineSec;
    } else if (state === "running") {
      const recentlyInteracted = nowMs - target.lastInteractionAt <= this.activeInteractionWindowMs;
      baseSec = recentlyInteracted
        ? target.intervals.activeRunningSec
        : target.intervals.idleRunningSec;
    }

    let delayMs = baseSec * 1000;
    if (this.jitterFactor > 0) {
      const delta = (this.randomFn() * 2 - 1) * this.jitterFactor * delayMs;
      delayMs = Math.max(5_000, Math.round(delayMs + delta));
    }
    return delayMs;
  }

  private scheduleNextTick(delayMs: number): void {
    if (!this.running) {
      return;
    }
    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }

    const bounded = Math.max(50, Math.min(delayMs, MAX_TICK_SLEEP_MS));
    this.tickTimer = setTimeout(() => {
      this.tickTimer = null;
      if (!this.running) return;
      void this.runTick(Date.now()).catch((err) => {
        logger.warn({ err }, "Monitoring scheduler tick encountered unexpected error");
      });
    }, bounded);
    this.tickTimer.unref?.();
  }

  /**
   * Executes one scheduler pass: picks due targets fairly across guilds/panels within
   * global and per-panel concurrency limits, performs bounded periodic privacy reconciliation,
   * and reschedules the next wakeup. Exported for deterministic unit/stress testing.
   */
  public async runTick(nowMs = Date.now(), awaitCompletion = false): Promise<number> {
    if (this.targets.size === 0 && awaitCompletion) {
      await this.syncTargets(nowMs);
    }

    const dueTargets = Array.from(this.targets.values()).filter(
      (t) => !t.inFlight && t.nextPollAt <= nowMs,
    );

    // Fair scheduling: favor panels with zero currently running polls first, then least-recently-polled targets
    dueTargets.sort((a, b) => {
      const aPanelLoad = this.activePerPanel.get(a.panelConnectionId) ?? 0;
      const bPanelLoad = this.activePerPanel.get(b.panelConnectionId) ?? 0;
      if (aPanelLoad !== bPanelLoad) {
        return aPanelLoad - bPanelLoad;
      }
      if (a.lastPolledAt !== b.lastPolledAt) {
        return a.lastPolledAt - b.lastPolledAt;
      }
      return a.nextPollAt - b.nextPollAt;
    });

    const dispatched: Promise<void>[] = [];

    for (const target of dueTargets) {
      if (this.activePollPromises.size >= this.maxConcurrentPolls) {
        break;
      }
      const panelActive = this.activePerPanel.get(target.panelConnectionId) ?? 0;
      if (panelActive >= this.maxConcurrentPerPanel) {
        continue;
      }

      const promise = this.pollTarget(target, nowMs);
      dispatched.push(promise);
    }

    // Bounded periodic dashboard privacy reconciliation fallback
    if (nowMs - this.lastPrivacyReconcileAt >= this.privacyReconcileIntervalMs) {
      this.lastPrivacyReconcileAt = nowMs;
      void this.runPeriodicPrivacyReconciliation().catch((err) => {
        logger.warn({ err }, "Periodic dashboard privacy reconciliation failed");
      });
    }

    if (awaitCompletion && dispatched.length > 0) {
      await Promise.allSettled(dispatched);
    }

    if (this.running) {
      let nextDueAt = nowMs + MAX_TICK_SLEEP_MS;
      for (const target of this.targets.values()) {
        if (!target.inFlight && target.nextPollAt < nextDueAt) {
          nextDueAt = target.nextPollAt;
        }
      }
      this.scheduleNextTick(Math.max(50, nextDueAt - Date.now()));
    }

    return dispatched.length;
  }

  private async runPeriodicPrivacyReconciliation(): Promise<void> {
    const guildIds = Array.from(
      new Set(
        Array.from(this.targets.values())
          .filter((t) => t.hasDashboard)
          .map((t) => t.guildId),
      ),
    );
    if (guildIds.length === 0) {
      return;
    }

    const start = this.reconcileGuildOffset % guildIds.length;
    const batch: string[] = [];
    for (let i = 0; i < Math.min(this.reconcileBatchSize, guildIds.length); i++) {
      batch.push(guildIds[(start + i) % guildIds.length]!);
    }
    this.reconcileGuildOffset = (start + batch.length) % guildIds.length;

    for (const guildId of batch) {
      await this.dashboardService.revalidateGuildDashboards(guildId, "periodic_reconciliation");
    }
  }

  private pollTarget(target: MonitoredTargetState, nowMs: number): Promise<void> {
    target.inFlight = true;
    const currentPanelLoad = this.activePerPanel.get(target.panelConnectionId) ?? 0;
    this.activePerPanel.set(target.panelConnectionId, currentPanelLoad + 1);
    this.totalPolls += 1;

    const promise = (async () => {
      try {
        const cached = this.telemetryCache.get(
          target.guildId,
          target.panelConnectionId,
          target.serverMappingId,
        );
        const metadataAgeMs = nowMs - target.lastMetadataAt;
        const shouldFetchMetadata =
          !cached?.metadataServer ||
          target.lastMetadataAt === 0 ||
          metadataAgeMs >= target.intervals.metadataSec * 1000;

        let details: NormalizedServerDetails;
        if (this.fetcher) {
          details = await this.fetcher({
            guildId: target.guildId,
            panelConnectionId: target.panelConnectionId,
            serverMappingId: target.serverMappingId,
            pterodactylServerId: target.pterodactylServerId,
            cachedMetadata: cached?.metadataServer ?? null,
            fetchMetadata: shouldFetchMetadata,
          });
        } else {
          details = await this.credentialService.executeWithClient(
            target.guildId,
            target.panelConnectionId,
            (client) =>
              !shouldFetchMetadata && cached?.metadataServer
                ? ServerDetailService.getResourcesForCachedServer(client, cached.metadataServer)
                : ServerDetailService.getServerWithResources(client, target.pterodactylServerId),
          );
        }

        const observedAt = new Date(nowMs);
        if (shouldFetchMetadata) {
          target.lastMetadataAt = nowMs;
        }
        target.consecutiveFailures = 0;
        target.lastErrorRetryAfterMs = null;
        this.totalSucceeded += 1;

        const snapshot = this.telemetryCache.recordSuccess({
          guildId: target.guildId,
          panelConnectionId: target.panelConnectionId,
          serverMappingId: target.serverMappingId,
          details,
          observedAt,
          metadataRefreshed: shouldFetchMetadata,
        });

        await this.alertService.evaluateTelemetry({
          guildId: target.guildId,
          serverMappingId: target.serverMappingId,
          serverName: details.server.name || target.serverName,
          serverIdentifier: target.pterodactylServerId,
          panelName: target.panelName,
          snapshot,
        });

        if (target.hasDashboard && target.dashboardIds.length > 0) {
          await this.updateDashboardsForTarget(target, snapshot, nowMs);
        }

        target.priorityPending = false;
      } catch (error) {
        target.consecutiveFailures += 1;
        this.totalFailed += 1;

        let retryAfterMs: number | null = null;
        let reason = "Panel API request failed.";
        if (error instanceof PterodactylRateLimitError) {
          reason = "Panel API rate limit exceeded (HTTP 429).";
          if (typeof error.retryAfterSeconds === "number" && error.retryAfterSeconds > 0) {
            retryAfterMs = error.retryAfterSeconds * 1000;
          }
        } else if (error instanceof PterodactylError) {
          reason = error.message;
          if (typeof error.retryAfterSeconds === "number" && error.retryAfterSeconds > 0) {
            retryAfterMs = error.retryAfterSeconds * 1000;
          }
        }
        target.lastErrorRetryAfterMs = retryAfterMs;

        const observedAt = new Date(nowMs);
        const snapshot = this.telemetryCache.recordFailure({
          guildId: target.guildId,
          panelConnectionId: target.panelConnectionId,
          serverMappingId: target.serverMappingId,
          observedAt,
          reason,
        });

        await this.alertService
          .evaluateTelemetry({
            guildId: target.guildId,
            serverMappingId: target.serverMappingId,
            serverName: target.serverName,
            serverIdentifier: target.pterodactylServerId,
            panelName: target.panelName,
            snapshot,
          })
          .catch((alertErr) => {
            logger.warn({ alertErr }, "Alert evaluation failed after poll error");
          });

        if (target.hasDashboard && target.dashboardIds.length > 0) {
          await this.updateDashboardsForTarget(target, snapshot, nowMs).catch(() => {});
        }
      } finally {
        target.inFlight = false;
        target.lastPolledAt = nowMs;
        const remaining = (this.activePerPanel.get(target.panelConnectionId) ?? 1) - 1;
        if (remaining <= 0) {
          this.activePerPanel.delete(target.panelConnectionId);
        } else {
          this.activePerPanel.set(target.panelConnectionId, remaining);
        }

        // Compute adaptive next wakeup delay using latest observed state
        if (this.targets.has(target.serverMappingId)) {
          target.nextPollAt = nowMs + this.computeNextDelayMs(target, nowMs);
        }
      }
    })();

    this.activePollPromises.add(promise);
    this.maxObservedConcurrency = Math.max(
      this.maxObservedConcurrency,
      this.activePollPromises.size,
    );
    void promise.finally(() => {
      this.activePollPromises.delete(promise);
    });

    return promise;
  }

  private async updateDashboardsForTarget(
    target: MonitoredTargetState,
    snapshot: ReturnType<TelemetryCacheService["recordSuccess"]>,
    nowMs: number,
  ): Promise<void> {
    const minEditIntervalMs = target.intervals.dashboardEditSec * 1000;

    for (const dashId of target.dashboardIds) {
      const lastEdit = this.lastDashboardAutoEditAt.get(dashId) ?? 0;
      const cooldownElapsed = nowMs - lastEdit >= minEditIntervalMs;

      if (!target.priorityPending && !cooldownElapsed) {
        this.dashboardEditsSkippedCooldown += 1;
        continue;
      }

      try {
        const res = await this.dashboardService.refreshDashboard(target.guildId, dashId, {
          skipEditIfUnchanged: true,
          cachedSnapshot: snapshot,
        });
        if (res.edited) {
          this.lastDashboardAutoEditAt.set(dashId, nowMs);
          this.dashboardEditsTriggered += 1;
        }
      } catch (err) {
        logger.warn(
          { guildId: target.guildId, dashboardId: dashId, err },
          "Automatic dashboard update failed during monitoring poll",
        );
      }
    }
  }

  public getStats(): MonitoringSchedulerStats {
    return {
      running: this.running,
      monitoredTargets: this.targets.size,
      activePolls: this.activePollPromises.size,
      maxObservedConcurrency: this.maxObservedConcurrency,
      totalPolls: this.totalPolls,
      totalSucceeded: this.totalSucceeded,
      totalFailed: this.totalFailed,
      droppedQueueCount: this.droppedQueueCount,
      dashboardEditsTriggered: this.dashboardEditsTriggered,
      dashboardEditsSkippedCooldown: this.dashboardEditsSkippedCooldown,
    };
  }

  public getTargetSnapshot(serverMappingId: string): MonitoredTargetState | null {
    const target = this.targets.get(serverMappingId);
    return target ? { ...target, dashboardIds: [...target.dashboardIds] } : null;
  }
}

export const sharedMonitoringScheduler = new MonitoringSchedulerService();
