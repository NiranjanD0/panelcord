import type { NormalizedServer, NormalizedServerDetails } from "./pterodactyl/types/index.js";

export interface TelemetrySnapshot {
  readonly guildId: string;
  readonly panelConnectionId: string;
  readonly serverMappingId: string;
  readonly details: NormalizedServerDetails | null;
  readonly metadataServer: NormalizedServer | null;
  readonly metadataFetchedAt: Date | null;
  readonly observedAt: Date;
  readonly lastSuccessAt: Date | null;
  readonly consecutiveFailures: number;
  readonly isStale: boolean;
  readonly unavailableReason: string | null;
  readonly netRxRateBps: number | null;
  readonly netTxRateBps: number | null;
}

interface InternalTelemetryEntry extends TelemetrySnapshot {
  prevNetRxBytes: number | null;
  prevNetTxBytes: number | null;
  prevUptimeMs: number | null;
  prevSampleAt: Date | null;
}

export interface TelemetryCacheOptions {
  maxEntries?: number;
}

const DEFAULT_MAX_ENTRIES = 1000;

function computeCounterRate(params: {
  prevBytes: number | null;
  currBytes: number;
  currMissing: boolean;
  prevAt: Date | null;
  currAt: Date;
  counterReset: boolean;
}): number | null {
  if (
    params.currMissing ||
    params.prevBytes === null ||
    params.prevAt === null ||
    params.counterReset
  ) {
    return null;
  }

  if (params.currBytes < params.prevBytes) {
    // Counter decreased (daemon restart, container recreation, or rollover) -> reject delta
    return null;
  }

  const elapsedMs = params.currAt.getTime() - params.prevAt.getTime();
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) {
    return null;
  }

  const deltaBytes = params.currBytes - params.prevBytes;
  return (deltaBytes * 1000) / elapsedMs;
}

/**
 * Bounded process-local telemetry cache shared between the adaptive monitoring scheduler,
 * alert evaluation, and interactive dashboards. Strictly scoped by (guildId, panelConnectionId,
 * serverMappingId) so telemetry never crosses guild or credential boundaries.
 */
export class TelemetryCacheService {
  private readonly entries = new Map<string, InternalTelemetryEntry>();
  private readonly maxEntries: number;
  private hits = 0;

  constructor(options?: TelemetryCacheOptions) {
    const max = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxEntries = Math.max(10, Math.min(max, 25000));
  }

  private evictIfNeeded(): void {
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) {
        break;
      }
      this.entries.delete(oldestKey);
    }
  }

  private toPublicSnapshot(entry: InternalTelemetryEntry): TelemetrySnapshot {
    return {
      guildId: entry.guildId,
      panelConnectionId: entry.panelConnectionId,
      serverMappingId: entry.serverMappingId,
      details: entry.details,
      metadataServer: entry.metadataServer,
      metadataFetchedAt: entry.metadataFetchedAt,
      observedAt: entry.observedAt,
      lastSuccessAt: entry.lastSuccessAt,
      consecutiveFailures: entry.consecutiveFailures,
      isStale: entry.isStale,
      unavailableReason: entry.unavailableReason,
      netRxRateBps: entry.netRxRateBps,
      netTxRateBps: entry.netTxRateBps,
    };
  }

  /**
   * Retrieves cached telemetry only when both guildId and panelConnectionId match the stored entry.
   */
  public get(
    guildId: string,
    panelConnectionId: string,
    serverMappingId: string,
  ): TelemetrySnapshot | null {
    const entry = this.entries.get(serverMappingId);
    if (!entry) {
      return null;
    }

    if (entry.guildId !== guildId || entry.panelConnectionId !== panelConnectionId) {
      return null;
    }

    // Refresh LRU order
    this.entries.delete(serverMappingId);
    this.entries.set(serverMappingId, entry);
    this.hits += 1;

    return this.toPublicSnapshot(entry);
  }

  /**
   * Records a successful live observation. Calculates network RX/TX rates from consecutive
   * valid counters and resets failure/staleness tracking when telemetry is live.
   */
  public recordSuccess(params: {
    guildId: string;
    panelConnectionId: string;
    serverMappingId: string;
    details: NormalizedServerDetails;
    observedAt: Date;
    metadataRefreshed?: boolean;
  }): TelemetrySnapshot {
    const existing = this.entries.get(params.serverMappingId);
    const sameOwner =
      existing &&
      existing.guildId === params.guildId &&
      existing.panelConnectionId === params.panelConnectionId;

    const prevEntry = sameOwner ? existing : undefined;
    const resources = params.details.resources;
    const server = params.details.server;

    // Lifecycle blocks (suspended / installing / transferring) are valid live states rather than errors
    const isLifecycleBlocked = Boolean(
      server.isSuspended || server.isInstalling || server.isTransferring,
    );

    const daemonUnavailable = !resources && !isLifecycleBlocked;

    let netRxRateBps: number | null = null;
    let netTxRateBps: number | null = null;
    let nextPrevRx: number | null = null;
    let nextPrevTx: number | null = null;
    let nextPrevUptime: number | null = null;
    let nextPrevSampleAt: Date | null = null;

    if (resources) {
      const missingRx = Boolean(resources.missingMetrics?.networkRx);
      const missingTx = Boolean(resources.missingMetrics?.networkTx);
      const missingUptime = Boolean(resources.missingMetrics?.uptime);

      const uptimeDecreased =
        !missingUptime &&
        prevEntry?.prevUptimeMs !== null &&
        prevEntry?.prevUptimeMs !== undefined &&
        resources.uptimeMs < prevEntry.prevUptimeMs;

      const prevState = prevEntry?.details?.resources?.currentState;
      const restartedFromOffline =
        (prevState === "offline" || prevState === "stopped") &&
        (resources.currentState === "running" || resources.currentState === "starting");

      const counterReset = uptimeDecreased || restartedFromOffline;

      netRxRateBps = computeCounterRate({
        prevBytes: prevEntry?.prevNetRxBytes ?? null,
        currBytes: resources.networkRxBytes,
        currMissing: missingRx,
        prevAt: prevEntry?.prevSampleAt ?? null,
        currAt: params.observedAt,
        counterReset,
      });

      netTxRateBps = computeCounterRate({
        prevBytes: prevEntry?.prevNetTxBytes ?? null,
        currBytes: resources.networkTxBytes,
        currMissing: missingTx,
        prevAt: prevEntry?.prevSampleAt ?? null,
        currAt: params.observedAt,
        counterReset,
      });

      nextPrevRx = missingRx ? null : resources.networkRxBytes;
      nextPrevTx = missingTx ? null : resources.networkTxBytes;
      nextPrevUptime = missingUptime ? null : resources.uptimeMs;
      nextPrevSampleAt = params.observedAt;
    }

    // Preserve last-known valid resources if Wings daemon is temporarily unavailable
    const preservedDetails: NormalizedServerDetails =
      daemonUnavailable && prevEntry?.details?.resources
        ? {
            server: params.details.server,
            resources: prevEntry.details.resources,
            resourcesUnavailableReason: params.details.resourcesUnavailableReason ?? null,
          }
        : params.details;

    const entry: InternalTelemetryEntry = {
      guildId: params.guildId,
      panelConnectionId: params.panelConnectionId,
      serverMappingId: params.serverMappingId,
      details: preservedDetails,
      metadataServer: params.details.server,
      metadataFetchedAt:
        params.metadataRefreshed || !prevEntry?.metadataFetchedAt
          ? params.observedAt
          : prevEntry.metadataFetchedAt,
      observedAt: params.observedAt,
      lastSuccessAt: daemonUnavailable ? (prevEntry?.lastSuccessAt ?? null) : params.observedAt,
      consecutiveFailures: daemonUnavailable ? (prevEntry?.consecutiveFailures ?? 0) + 1 : 0,
      isStale: daemonUnavailable,
      unavailableReason: params.details.resourcesUnavailableReason ?? null,
      netRxRateBps: daemonUnavailable ? null : netRxRateBps,
      netTxRateBps: daemonUnavailable ? null : netTxRateBps,
      prevNetRxBytes: nextPrevRx,
      prevNetTxBytes: nextPrevTx,
      prevUptimeMs: nextPrevUptime,
      prevSampleAt: nextPrevSampleAt,
    };

    this.entries.delete(params.serverMappingId);
    this.entries.set(params.serverMappingId, entry);
    this.evictIfNeeded();

    return this.toPublicSnapshot(entry);
  }

  /**
   * Records a panel/transport failure while preserving last-known telemetry marked clearly stale.
   */
  public recordFailure(params: {
    guildId: string;
    panelConnectionId: string;
    serverMappingId: string;
    observedAt: Date;
    reason: string;
  }): TelemetrySnapshot {
    const existing = this.entries.get(params.serverMappingId);
    const sameOwner =
      existing &&
      existing.guildId === params.guildId &&
      existing.panelConnectionId === params.panelConnectionId;
    const prevEntry = sameOwner ? existing : undefined;

    const entry: InternalTelemetryEntry = {
      guildId: params.guildId,
      panelConnectionId: params.panelConnectionId,
      serverMappingId: params.serverMappingId,
      details: prevEntry?.details ?? null,
      metadataServer: prevEntry?.metadataServer ?? null,
      metadataFetchedAt: prevEntry?.metadataFetchedAt ?? null,
      observedAt: params.observedAt,
      lastSuccessAt: prevEntry?.lastSuccessAt ?? null,
      consecutiveFailures: (prevEntry?.consecutiveFailures ?? 0) + 1,
      isStale: true,
      unavailableReason: params.reason,
      netRxRateBps: null,
      netTxRateBps: null,
      // Reset rate baselines across outages so recovery does not produce artificial rate spikes
      prevNetRxBytes: null,
      prevNetTxBytes: null,
      prevUptimeMs: null,
      prevSampleAt: null,
    };

    this.entries.delete(params.serverMappingId);
    this.entries.set(params.serverMappingId, entry);
    this.evictIfNeeded();

    return this.toPublicSnapshot(entry);
  }

  public deleteByMapping(serverMappingId: string): boolean {
    return this.entries.delete(serverMappingId);
  }

  public deleteByGuild(guildId: string): number {
    let removed = 0;
    for (const [key, entry] of this.entries.entries()) {
      if (entry.guildId === guildId) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  public deleteByPanel(panelConnectionId: string): number {
    let removed = 0;
    for (const [key, entry] of this.entries.entries()) {
      if (entry.panelConnectionId === panelConnectionId) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  public clear(): void {
    this.entries.clear();
    this.hits = 0;
  }

  public getStats(): { size: number; maxEntries: number; hits: number } {
    return {
      size: this.entries.size,
      maxEntries: this.maxEntries,
      hits: this.hits,
    };
  }
}

export const sharedTelemetryCache = new TelemetryCacheService();
