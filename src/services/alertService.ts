import { EmbedBuilder } from "discord.js";
import type { PrismaClient, AlertConfig, AlertState } from "../database/generated/client.js";
import { prisma as defaultPrisma } from "../database/index.js";
import type { PowerSignal } from "./pterodactyl/types/index.js";
import type { TelemetrySnapshot } from "./telemetryCacheService.js";
import {
  NotificationDeliveryService,
  sharedNotificationDeliveryService,
  type DeliveryResult,
} from "./notificationDeliveryService.js";
import { logger } from "../utils/logger.js";

export type AlertSeverity = "warning" | "critical";

export type LifecycleCondition =
  | "starting"
  | "running"
  | "stopping"
  | "offline"
  | "suspended"
  | "unreachable"
  | "installing"
  | "unknown";

export type LifecycleNotificationType =
  | "starting"
  | "running"
  | "stopping"
  | "offline"
  | "unexpected_shutdown"
  | "suspended"
  | "unreachable"
  | "connectivity_recovered";

export type ResourceMetricKey = "cpu" | "memory" | "disk";

export interface EvaluatedAlertEvent {
  readonly kind: "lifecycle" | "resource_threshold" | "resource_recovery";
  readonly alertKey: string;
  readonly lifecycleType?: LifecycleNotificationType;
  readonly severity?: AlertSeverity;
  readonly message: string;
}

export interface AlertEvaluationSummary {
  readonly evaluated: boolean;
  readonly suppressedInitialObservation: boolean;
  readonly events: EvaluatedAlertEvent[];
  readonly deliveries: DeliveryResult[];
}

export interface EffectiveAlertConfig {
  readonly guildId: string;
  readonly serverMappingId: string | null;
  readonly scopeKey: string;
  readonly enabled: boolean;
  readonly channelId: string | null;
  readonly mentionRoleIds: string[];
  readonly notifyStarting: boolean;
  readonly notifyRunning: boolean;
  readonly notifyStopping: boolean;
  readonly notifyOffline: boolean;
  readonly notifyUnexpectedShutdown: boolean;
  readonly notifySuspended: boolean;
  readonly notifyUnreachable: boolean;
  readonly notifyRecovered: boolean;
  readonly cpuAlertsEnabled: boolean;
  readonly cpuWarningPercent: number;
  readonly cpuCriticalPercent: number;
  readonly cpuWarningRawPercent: number | null;
  readonly cpuCriticalRawPercent: number | null;
  readonly memoryAlertsEnabled: boolean;
  readonly memoryWarningPercent: number;
  readonly memoryCriticalPercent: number;
  readonly memoryWarningMb: number | null;
  readonly memoryCriticalMb: number | null;
  readonly diskAlertsEnabled: boolean;
  readonly diskWarningPercent: number;
  readonly diskCriticalPercent: number;
  readonly diskWarningMb: number | null;
  readonly diskCriticalMb: number | null;
  readonly consecutiveSamples: number;
  readonly hysteresisPercent: number;
  readonly cooldownSeconds: number;
}

export const POWER_SIGNAL_CORRELATION_WINDOW_MS = 180_000;

function sanitizeDisplayText(value: string, maxLen = 100): string {
  const cleaned = value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[@`*_~|>]/g, "")
    .trim();
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 3)}...`;
}

export function classifyLifecycleCondition(snapshot: TelemetrySnapshot): {
  condition: LifecycleCondition;
  reachable: boolean;
  suspended: boolean;
} {
  // Never report unreachable panels or Wings daemons as offline containers
  if (!snapshot.details || snapshot.isStale || snapshot.consecutiveFailures > 0) {
    return { condition: "unreachable", reachable: false, suspended: false };
  }

  const { server, resources } = snapshot.details;
  if (server.isSuspended || resources?.isSuspended) {
    return { condition: "suspended", reachable: true, suspended: true };
  }

  if (server.isInstalling || server.isTransferring) {
    return { condition: "installing", reachable: true, suspended: false };
  }

  if (!resources) {
    return { condition: "unreachable", reachable: false, suspended: false };
  }

  switch (resources.currentState) {
    case "starting":
      return { condition: "starting", reachable: true, suspended: false };
    case "running":
      return { condition: "running", reachable: true, suspended: false };
    case "stopping":
      return { condition: "stopping", reachable: true, suspended: false };
    case "offline":
    case "stopped":
      return { condition: "offline", reachable: true, suspended: false };
    default:
      return { condition: "unknown", reachable: true, suspended: false };
  }
}

interface ResourceMetricMeasurement {
  readonly key: ResourceMetricKey;
  readonly label: string;
  readonly value: number;
  readonly warnThreshold: number;
  readonly critThreshold: number;
  readonly hysteresisDelta: number;
  readonly unit: "%" | "MiB" | "% raw";
  readonly detailText: string;
}

function measureResourceThreshold(
  snapshot: TelemetrySnapshot,
  config: EffectiveAlertConfig,
  key: ResourceMetricKey,
): ResourceMetricMeasurement | null {
  const details = snapshot.details;
  const resources = details?.resources;
  if (!details || !resources || snapshot.isStale || snapshot.consecutiveFailures > 0) {
    return null;
  }

  if (resources.currentState !== "running") {
    return null;
  }

  const missing = resources.missingMetrics;

  if (key === "cpu") {
    if (!config.cpuAlertsEnabled || missing?.cpu) {
      return null;
    }
    const cpuLimit = details.server.limits.cpu;
    if (!resources.isCpuUnlimited && cpuLimit > 0) {
      const allocationPercent = (resources.cpuPercentage / cpuLimit) * 100;
      const warn = config.cpuWarningPercent;
      const crit = config.cpuCriticalPercent;
      return {
        key: "cpu",
        label: "CPU Utilization",
        value: Number(allocationPercent.toFixed(1)),
        warnThreshold: warn,
        critThreshold: crit,
        hysteresisDelta: config.hysteresisPercent,
        unit: "%",
        detailText: `${allocationPercent.toFixed(1)}% of ${cpuLimit}% limit (raw ${resources.cpuPercentage.toFixed(1)}%)`,
      };
    }

    // Unlimited CPU: evaluate ONLY when explicit raw % thresholds are configured
    if (config.cpuWarningRawPercent !== null || config.cpuCriticalRawPercent !== null) {
      const warn = config.cpuWarningRawPercent ?? config.cpuCriticalRawPercent!;
      const crit = config.cpuCriticalRawPercent ?? config.cpuWarningRawPercent!;
      return {
        key: "cpu",
        label: "CPU Raw Usage (Unlimited Allocation)",
        value: Number(resources.cpuPercentage.toFixed(1)),
        warnThreshold: warn,
        critThreshold: crit,
        hysteresisDelta: Math.max(1, (warn * config.hysteresisPercent) / 100),
        unit: "% raw",
        detailText: `${resources.cpuPercentage.toFixed(1)}% raw (unlimited CPU limit)`,
      };
    }
    return null;
  }

  if (key === "memory") {
    if (!config.memoryAlertsEnabled || missing?.memory) {
      return null;
    }
    const usedMb = resources.memoryBytes / (1024 * 1024);
    if (
      !resources.isMemoryUnlimited &&
      resources.memoryLimitBytes &&
      resources.memoryLimitBytes > 0
    ) {
      const limitMb = resources.memoryLimitBytes / (1024 * 1024);
      const percent = (resources.memoryBytes / resources.memoryLimitBytes) * 100;
      return {
        key: "memory",
        label: "Memory Usage",
        value: Number(percent.toFixed(1)),
        warnThreshold: config.memoryWarningPercent,
        critThreshold: config.memoryCriticalPercent,
        hysteresisDelta: config.hysteresisPercent,
        unit: "%",
        detailText: `${percent.toFixed(1)}% (${usedMb.toFixed(0)} MiB / ${limitMb.toFixed(0)} MiB)`,
      };
    }

    if (config.memoryWarningMb !== null || config.memoryCriticalMb !== null) {
      const warn = config.memoryWarningMb ?? config.memoryCriticalMb!;
      const crit = config.memoryCriticalMb ?? config.memoryWarningMb!;
      return {
        key: "memory",
        label: "Memory Usage (Unlimited Limit)",
        value: Number(usedMb.toFixed(1)),
        warnThreshold: warn,
        critThreshold: crit,
        hysteresisDelta: Math.max(1, (warn * config.hysteresisPercent) / 100),
        unit: "MiB",
        detailText: `${usedMb.toFixed(0)} MiB used (unlimited memory limit)`,
      };
    }
    return null;
  }

  // Disk
  if (!config.diskAlertsEnabled || missing?.disk) {
    return null;
  }
  const usedMb = resources.diskBytes / (1024 * 1024);
  if (!resources.isDiskUnlimited && resources.diskLimitBytes && resources.diskLimitBytes > 0) {
    const limitMb = resources.diskLimitBytes / (1024 * 1024);
    const percent = (resources.diskBytes / resources.diskLimitBytes) * 100;
    return {
      key: "disk",
      label: "Disk Usage",
      value: Number(percent.toFixed(1)),
      warnThreshold: config.diskWarningPercent,
      critThreshold: config.diskCriticalPercent,
      hysteresisDelta: config.hysteresisPercent,
      unit: "%",
      detailText: `${percent.toFixed(1)}% (${usedMb.toFixed(0)} MiB / ${limitMb.toFixed(0)} MiB)`,
    };
  }

  if (config.diskWarningMb !== null || config.diskCriticalMb !== null) {
    const warn = config.diskWarningMb ?? config.diskCriticalMb!;
    const crit = config.diskCriticalMb ?? config.diskWarningMb!;
    return {
      key: "disk",
      label: "Disk Usage (Unlimited Limit)",
      value: Number(usedMb.toFixed(1)),
      warnThreshold: warn,
      critThreshold: crit,
      hysteresisDelta: Math.max(1, (warn * config.hysteresisPercent) / 100),
      unit: "MiB",
      detailText: `${usedMb.toFixed(0)} MiB used (unlimited disk limit)`,
    };
  }

  return null;
}

export interface AlertServiceOptions {
  prismaClient?: PrismaClient;
  deliveryService?: NotificationDeliveryService;
}

/**
 * Evaluates server lifecycle transitions and sustained resource threshold violations using
 * persisted deduplication/cooldown state and dispatches bounded Discord alerts.
 */
export class AlertService {
  private readonly prisma: PrismaClient;
  private readonly deliveryService: NotificationDeliveryService;

  constructor(options?: AlertServiceOptions) {
    this.prisma = options?.prismaClient ?? defaultPrisma;
    this.deliveryService = options?.deliveryService ?? sharedNotificationDeliveryService;
  }

  /**
   * Resolves effective alert configuration for a server, preferring server-specific settings
   * and falling back to guild defaults for missing channel or mention roles.
   */
  public async getEffectiveAlertConfig(
    guildId: string,
    serverMappingId: string,
  ): Promise<EffectiveAlertConfig | null> {
    const [serverCfg, guildCfg] = await Promise.all([
      this.prisma.alertConfig.findUnique({
        where: { guildId_scopeKey: { guildId, scopeKey: serverMappingId } },
      }),
      this.prisma.alertConfig.findUnique({
        where: { guildId_scopeKey: { guildId, scopeKey: "guild" } },
      }),
    ]);

    const primary: AlertConfig | null = serverCfg ?? guildCfg;
    if (!primary) {
      return null;
    }

    return {
      guildId,
      serverMappingId: primary.serverMappingId,
      scopeKey: primary.scopeKey,
      enabled: primary.enabled,
      channelId: serverCfg?.channelId ?? guildCfg?.channelId ?? primary.channelId ?? null,
      mentionRoleIds:
        serverCfg && serverCfg.mentionRoleIds.length > 0
          ? [...serverCfg.mentionRoleIds]
          : [...(guildCfg?.mentionRoleIds ?? primary.mentionRoleIds)],
      notifyStarting: primary.notifyStarting,
      notifyRunning: primary.notifyRunning,
      notifyStopping: primary.notifyStopping,
      notifyOffline: primary.notifyOffline,
      notifyUnexpectedShutdown: primary.notifyUnexpectedShutdown,
      notifySuspended: primary.notifySuspended,
      notifyUnreachable: primary.notifyUnreachable,
      notifyRecovered: primary.notifyRecovered,
      cpuAlertsEnabled: primary.cpuAlertsEnabled,
      cpuWarningPercent: primary.cpuWarningPercent,
      cpuCriticalPercent: primary.cpuCriticalPercent,
      cpuWarningRawPercent: primary.cpuWarningRawPercent,
      cpuCriticalRawPercent: primary.cpuCriticalRawPercent,
      memoryAlertsEnabled: primary.memoryAlertsEnabled,
      memoryWarningPercent: primary.memoryWarningPercent,
      memoryCriticalPercent: primary.memoryCriticalPercent,
      memoryWarningMb: primary.memoryWarningMb,
      memoryCriticalMb: primary.memoryCriticalMb,
      diskAlertsEnabled: primary.diskAlertsEnabled,
      diskWarningPercent: primary.diskWarningPercent,
      diskCriticalPercent: primary.diskCriticalPercent,
      diskWarningMb: primary.diskWarningMb,
      diskCriticalMb: primary.diskCriticalMb,
      consecutiveSamples: primary.consecutiveSamples,
      hysteresisPercent: primary.hysteresisPercent,
      cooldownSeconds: primary.cooldownSeconds,
    };
  }

  /**
   * Records an accepted power action signal so subsequent offline transitions can distinguish
   * intentional stop/restart/kill requests from unexpected shutdowns.
   */
  public async recordAcceptedPowerSignal(params: {
    guildId: string;
    serverMappingId: string;
    signal: PowerSignal;
    acceptedAt?: Date;
  }): Promise<void> {
    const now = params.acceptedAt ?? new Date();
    try {
      await this.prisma.alertState.upsert({
        where: {
          guildId_serverMappingId_alertKey: {
            guildId: params.guildId,
            serverMappingId: params.serverMappingId,
            alertKey: "lifecycle",
          },
        },
        update: {
          lastAcceptedSignal: params.signal,
          lastAcceptedAt: now,
        },
        create: {
          guildId: params.guildId,
          serverMappingId: params.serverMappingId,
          alertKey: "lifecycle",
          lastAcceptedSignal: params.signal,
          lastAcceptedAt: now,
        },
      });
    } catch (error) {
      logger.warn(
        {
          guildId: params.guildId,
          serverMappingId: params.serverMappingId,
          signal: params.signal,
          error,
        },
        "Failed persisting accepted power signal for alert correlation",
      );
    }
  }

  private isIntentionalShutdownCorrelated(state: AlertState | null, now: Date): boolean {
    if (!state?.lastAcceptedSignal || !state.lastAcceptedAt) {
      return false;
    }
    const signal = state.lastAcceptedSignal;
    if (signal !== "stop" && signal !== "restart" && signal !== "kill") {
      return false;
    }
    const elapsedMs = now.getTime() - state.lastAcceptedAt.getTime();
    return elapsedMs >= 0 && elapsedMs <= POWER_SIGNAL_CORRELATION_WINDOW_MS;
  }

  private buildLifecycleEmbed(params: {
    serverName: string;
    serverIdentifier?: string;
    panelName?: string;
    lifecycleType: LifecycleNotificationType;
    snapshot: TelemetrySnapshot;
  }): EmbedBuilder {
    const safeName = sanitizeDisplayText(params.serverName, 80);
    const tsUnix = Math.floor(params.snapshot.observedAt.getTime() / 1000);

    const metaByType: Record<
      LifecycleNotificationType,
      { title: string; color: number; summary: string }
    > = {
      starting: {
        title: `Server Starting — ${safeName}`,
        color: 0x3b82f6,
        summary: "Server startup sequence observed.",
      },
      running: {
        title: `Server Running — ${safeName}`,
        color: 0x22c55e,
        summary: "Server is now running and online.",
      },
      stopping: {
        title: `Server Stopping — ${safeName}`,
        color: 0xf59e0b,
        summary: "Server shutdown sequence observed.",
      },
      offline: {
        title: `Server Offline — ${safeName}`,
        color: 0x64748b,
        summary: "Server transitioned to offline.",
      },
      unexpected_shutdown: {
        title: `Unexpected Server Shutdown — ${safeName}`,
        color: 0xef4444,
        summary:
          "Server transitioned to offline without a recent correlated stop/restart/kill request from PanelCord (unexpected shutdown).",
      },
      suspended: {
        title: `Server Suspended — ${safeName}`,
        color: 0xdc2626,
        summary: "Server is marked suspended on the Pterodactyl panel.",
      },
      unreachable: {
        title: `Server Connectivity Unreachable — ${safeName}`,
        color: 0xf97316,
        summary:
          "Panel API or Wings daemon did not return live telemetry. Container status may differ from last known state.",
      },
      connectivity_recovered: {
        title: `Server Connectivity Recovered — ${safeName}`,
        color: 0x10b981,
        summary: "Panel and daemon telemetry connectivity has recovered.",
      },
    };

    const meta = metaByType[params.lifecycleType];
    const embed = new EmbedBuilder()
      .setTitle(meta.title)
      .setColor(meta.color)
      .setDescription(meta.summary)
      .addFields(
        {
          name: "Observed At",
          value: `<t:${tsUnix}:f> (<t:${tsUnix}:R>)`,
          inline: true,
        },
        ...(params.serverIdentifier
          ? [
              {
                name: "Identifier",
                value: `\`${sanitizeDisplayText(params.serverIdentifier, 32)}\``,
                inline: true,
              },
            ]
          : []),
        ...(params.panelName
          ? [{ name: "Panel", value: sanitizeDisplayText(params.panelName, 60), inline: true }]
          : []),
      )
      .setTimestamp(params.snapshot.observedAt);

    if (params.lifecycleType === "unreachable" && params.snapshot.unavailableReason) {
      embed.addFields({
        name: "Reason",
        value: sanitizeDisplayText(params.snapshot.unavailableReason, 180),
        inline: false,
      });
    }

    return embed;
  }

  private buildResourceEmbed(params: {
    serverName: string;
    panelName?: string;
    measurement: ResourceMetricMeasurement;
    severity?: AlertSeverity;
    resolved: boolean;
    observedAt: Date;
  }): EmbedBuilder {
    const safeName = sanitizeDisplayText(params.serverName, 80);
    const tsUnix = Math.floor(params.observedAt.getTime() / 1000);

    if (params.resolved) {
      return new EmbedBuilder()
        .setTitle(`Resource Alert Resolved (${params.measurement.label}) — ${safeName}`)
        .setColor(0x22c55e)
        .setDescription(
          `${params.measurement.label} returned below the hysteresis recovery threshold.`,
        )
        .addFields(
          { name: "Current Value", value: params.measurement.detailText, inline: true },
          ...(params.panelName
            ? [{ name: "Panel", value: sanitizeDisplayText(params.panelName, 60), inline: true }]
            : []),
          { name: "Observed At", value: `<t:${tsUnix}:f>`, inline: true },
        )
        .setTimestamp(params.observedAt);
    }

    const sevLabel = params.severity === "critical" ? "CRITICAL" : "WARNING";
    const color = params.severity === "critical" ? 0xef4444 : 0xf59e0b;
    const thresholdValue =
      params.severity === "critical"
        ? params.measurement.critThreshold
        : params.measurement.warnThreshold;

    return new EmbedBuilder()
      .setTitle(`${sevLabel}: ${params.measurement.label} — ${safeName}`)
      .setColor(color)
      .setDescription(
        `${params.measurement.label} sustained above the ${params.severity} threshold (${thresholdValue}${params.measurement.unit}).`,
      )
      .addFields(
        { name: "Current Value", value: params.measurement.detailText, inline: true },
        {
          name: "Threshold",
          value: `${thresholdValue} ${params.measurement.unit}`,
          inline: true,
        },
        ...(params.panelName
          ? [{ name: "Panel", value: sanitizeDisplayText(params.panelName, 60), inline: true }]
          : []),
        { name: "Observed At", value: `<t:${tsUnix}:f>`, inline: true },
      )
      .setTimestamp(params.observedAt);
  }

  /**
   * Evaluates one telemetry observation against alert rules, updates persisted observation/dedup state,
   * and enqueues authorized Discord notifications.
   */
  public async evaluateTelemetry(params: {
    guildId: string;
    serverMappingId: string;
    serverName: string;
    serverIdentifier?: string;
    panelName?: string;
    snapshot: TelemetrySnapshot;
    immediateDelivery?: boolean;
  }): Promise<AlertEvaluationSummary> {
    const config = await this.getEffectiveAlertConfig(params.guildId, params.serverMappingId);
    if (!config || !config.enabled || !config.channelId) {
      return {
        evaluated: false,
        suppressedInitialObservation: false,
        events: [],
        deliveries: [],
      };
    }

    const now = params.snapshot.observedAt;
    const events: EvaluatedAlertEvent[] = [];
    const deliveryItems: Array<{
      alertKey: string;
      embed: EmbedBuilder;
      coalescingKey: string;
      includeMentions: boolean;
    }> = [];

    // 1. Evaluate lifecycle transition state
    const existingLifecycle = await this.prisma.alertState.findUnique({
      where: {
        guildId_serverMappingId_alertKey: {
          guildId: params.guildId,
          serverMappingId: params.serverMappingId,
          alertKey: "lifecycle",
        },
      },
    });

    const classified = classifyLifecycleCondition(params.snapshot);
    let suppressedInitialObservation = false;

    if (!existingLifecycle || existingLifecycle.lastLifecycleState === null) {
      // Suppress false transition alerts on initial baseline observation
      suppressedInitialObservation = true;
      await this.prisma.alertState.upsert({
        where: {
          guildId_serverMappingId_alertKey: {
            guildId: params.guildId,
            serverMappingId: params.serverMappingId,
            alertKey: "lifecycle",
          },
        },
        update: {
          lastLifecycleState: classified.condition,
          lastReachable: classified.reachable,
          lastSuspended: classified.suspended,
        },
        create: {
          guildId: params.guildId,
          serverMappingId: params.serverMappingId,
          alertKey: "lifecycle",
          lastLifecycleState: classified.condition,
          lastReachable: classified.reachable,
          lastSuspended: classified.suspended,
        },
      });
    } else {
      const prevState = existingLifecycle.lastLifecycleState;
      const prevReachable = existingLifecycle.lastReachable;
      const cooldownUntil = existingLifecycle.cooldownUntil;
      const cooldownActive = Boolean(cooldownUntil && now < cooldownUntil);

      let lifecycleType: LifecycleNotificationType | null = null;

      if (prevReachable === false && classified.reachable) {
        if (config.notifyRecovered) {
          lifecycleType = "connectivity_recovered";
        }
      } else if (prevReachable !== false && !classified.reachable) {
        if (config.notifyUnreachable) {
          lifecycleType = "unreachable";
        }
      } else if (classified.reachable && classified.condition !== prevState) {
        if (classified.condition === "suspended") {
          if (config.notifySuspended) lifecycleType = "suspended";
        } else if (classified.condition === "starting") {
          if (config.notifyStarting) lifecycleType = "starting";
        } else if (classified.condition === "running") {
          if (config.notifyRunning) lifecycleType = "running";
        } else if (classified.condition === "stopping") {
          if (config.notifyStopping) lifecycleType = "stopping";
        } else if (classified.condition === "offline") {
          const wasRunningOrStarting = prevState === "running" || prevState === "starting";
          const correlated = this.isIntentionalShutdownCorrelated(existingLifecycle, now);
          if (wasRunningOrStarting && !correlated) {
            if (config.notifyUnexpectedShutdown) lifecycleType = "unexpected_shutdown";
          } else if (config.notifyOffline) {
            lifecycleType = "offline";
          }
        }
      }

      const lifecycleTransitioned =
        prevState !== classified.condition || prevReachable !== classified.reachable;

      const shouldNotifyLifecycle = lifecycleType !== null && !cooldownActive;

      await this.prisma.alertState.upsert({
        where: {
          guildId_serverMappingId_alertKey: {
            guildId: params.guildId,
            serverMappingId: params.serverMappingId,
            alertKey: "lifecycle",
          },
        },
        update: {
          lastLifecycleState: classified.condition,
          lastReachable: classified.reachable,
          lastSuspended: classified.suspended,
          ...(lifecycleType === "offline" || lifecycleType === "unexpected_shutdown"
            ? { lastAcceptedSignal: null, lastAcceptedAt: null }
            : {}),
          ...(shouldNotifyLifecycle
            ? {
                lastTriggeredAt: now,
                cooldownUntil: new Date(now.getTime() + config.cooldownSeconds * 1000),
              }
            : {}),
        },
        create: {
          guildId: params.guildId,
          serverMappingId: params.serverMappingId,
          alertKey: "lifecycle",
          lastLifecycleState: classified.condition,
          lastReachable: classified.reachable,
          lastSuspended: classified.suspended,
        },
      });

      if (lifecycleTransitioned && shouldNotifyLifecycle && lifecycleType) {
        const embed = this.buildLifecycleEmbed({
          serverName: params.serverName,
          serverIdentifier: params.serverIdentifier,
          panelName: params.panelName,
          lifecycleType,
          snapshot: params.snapshot,
        });
        events.push({
          kind: "lifecycle",
          alertKey: `lifecycle:${lifecycleType}`,
          lifecycleType,
          message: `Lifecycle transition to ${lifecycleType}`,
        });
        deliveryItems.push({
          alertKey: `lifecycle:${lifecycleType}`,
          embed,
          coalescingKey: `lifecycle:${params.serverMappingId}`,
          includeMentions:
            lifecycleType === "unexpected_shutdown" ||
            lifecycleType === "unreachable" ||
            lifecycleType === "suspended",
        });
      }
    }

    // 2. Evaluate resource thresholds (only when reachable, running, non-stale, and valid limits/metrics)
    for (const key of ["cpu", "memory", "disk"] as const) {
      const measurement = measureResourceThreshold(params.snapshot, config, key);
      if (!measurement) {
        // Clear pending unconfirmed consecutive breach counters when server stops or metrics become invalid
        const prev = await this.prisma.alertState.findUnique({
          where: {
            guildId_serverMappingId_alertKey: {
              guildId: params.guildId,
              serverMappingId: params.serverMappingId,
              alertKey: key,
            },
          },
        });
        if (prev && prev.consecutiveBreaches > 0 && !prev.activeSeverity) {
          await this.prisma.alertState.upsert({
            where: {
              guildId_serverMappingId_alertKey: {
                guildId: params.guildId,
                serverMappingId: params.serverMappingId,
                alertKey: key,
              },
            },
            update: { consecutiveBreaches: 0 },
            create: {
              guildId: params.guildId,
              serverMappingId: params.serverMappingId,
              alertKey: key,
              consecutiveBreaches: 0,
            },
          });
        }
        continue;
      }

      const prevState = await this.prisma.alertState.findUnique({
        where: {
          guildId_serverMappingId_alertKey: {
            guildId: params.guildId,
            serverMappingId: params.serverMappingId,
            alertKey: key,
          },
        },
      });

      const activeSeverity = (prevState?.activeSeverity as AlertSeverity | null) ?? null;
      const targetSeverity: AlertSeverity | null =
        measurement.value >= measurement.critThreshold
          ? "critical"
          : measurement.value >= measurement.warnThreshold
            ? "warning"
            : null;

      if (targetSeverity !== null) {
        const nextBreaches = (prevState?.consecutiveBreaches ?? 0) + 1;
        const sustained = nextBreaches >= config.consecutiveSamples;
        const cooldownUntil = prevState?.cooldownUntil;
        const inCooldown = Boolean(cooldownUntil && now < cooldownUntil);

        const isNewEpisode = activeSeverity === null;
        const isEscalation = activeSeverity === "warning" && targetSeverity === "critical";

        let shouldEmit = false;
        if (sustained) {
          if (isEscalation) {
            shouldEmit = true;
          } else if (isNewEpisode && !inCooldown) {
            shouldEmit = true;
          }
        }

        const nextActiveSeverity = sustained ? targetSeverity : activeSeverity;

        await this.prisma.alertState.upsert({
          where: {
            guildId_serverMappingId_alertKey: {
              guildId: params.guildId,
              serverMappingId: params.serverMappingId,
              alertKey: key,
            },
          },
          update: {
            consecutiveBreaches: nextBreaches,
            lastObservedValue: measurement.value,
            activeSeverity: nextActiveSeverity,
            ...(shouldEmit
              ? {
                  lastTriggeredAt: now,
                  cooldownUntil: new Date(now.getTime() + config.cooldownSeconds * 1000),
                }
              : {}),
          },
          create: {
            guildId: params.guildId,
            serverMappingId: params.serverMappingId,
            alertKey: key,
            consecutiveBreaches: nextBreaches,
            lastObservedValue: measurement.value,
            activeSeverity: nextActiveSeverity,
            ...(shouldEmit
              ? {
                  lastTriggeredAt: now,
                  cooldownUntil: new Date(now.getTime() + config.cooldownSeconds * 1000),
                }
              : {}),
          },
        });

        if (shouldEmit) {
          const embed = this.buildResourceEmbed({
            serverName: params.serverName,
            panelName: params.panelName,
            measurement,
            severity: targetSeverity,
            resolved: false,
            observedAt: now,
          });
          events.push({
            kind: "resource_threshold",
            alertKey: key,
            severity: targetSeverity,
            message: `${measurement.label} ${targetSeverity}: ${measurement.detailText}`,
          });
          deliveryItems.push({
            alertKey: `${key}:${targetSeverity}`,
            embed,
            coalescingKey: `resource:${params.serverMappingId}:${key}`,
            includeMentions: true,
          });
        }
      } else {
        // Below warning threshold: reset consecutive breaches and check hysteresis recovery
        const recoveryThreshold = Math.max(
          0,
          measurement.warnThreshold - measurement.hysteresisDelta,
        );
        const recovered = activeSeverity !== null && measurement.value <= recoveryThreshold;

        await this.prisma.alertState.upsert({
          where: {
            guildId_serverMappingId_alertKey: {
              guildId: params.guildId,
              serverMappingId: params.serverMappingId,
              alertKey: key,
            },
          },
          update: {
            consecutiveBreaches: 0,
            lastObservedValue: measurement.value,
            ...(recovered ? { activeSeverity: null, lastResolvedAt: now } : {}),
          },
          create: {
            guildId: params.guildId,
            serverMappingId: params.serverMappingId,
            alertKey: key,
            consecutiveBreaches: 0,
            lastObservedValue: measurement.value,
          },
        });

        if (recovered && config.notifyRecovered) {
          const embed = this.buildResourceEmbed({
            serverName: params.serverName,
            panelName: params.panelName,
            measurement,
            resolved: true,
            observedAt: now,
          });
          events.push({
            kind: "resource_recovery",
            alertKey: key,
            message: `${measurement.label} recovered (${measurement.detailText})`,
          });
          deliveryItems.push({
            alertKey: `${key}:recovered`,
            embed,
            coalescingKey: `resource:${params.serverMappingId}:${key}`,
            includeMentions: false,
          });
        }
      }
    }

    const deliveries: DeliveryResult[] = [];
    for (const item of deliveryItems) {
      const deliveryReq = {
        guildId: params.guildId,
        channelId: config.channelId,
        serverMappingId: params.serverMappingId,
        serverName: params.serverName,
        alertKey: item.alertKey,
        mentionRoleIds: item.includeMentions ? config.mentionRoleIds : [],
        embed: item.embed,
        coalescingKey: item.coalescingKey,
      };
      const result = params.immediateDelivery
        ? await this.deliveryService.deliverNow(deliveryReq)
        : await this.deliveryService.enqueue(deliveryReq);
      deliveries.push(result);
    }

    return {
      evaluated: true,
      suppressedInitialObservation,
      events,
      deliveries,
    };
  }

  /**
   * Sends a controlled test notification after revalidating channel safety, permissions,
   * and authorized role mentions.
   */
  public async sendTestAlert(params: {
    guildId: string;
    channelId: string;
    serverMappingId: string | null;
    serverName?: string | null;
    mentionRoleIds?: readonly string[];
    actorUserId: string;
  }): Promise<DeliveryResult> {
    const label = params.serverName
      ? `Server: ${sanitizeDisplayText(params.serverName, 80)}`
      : "Guild-wide Default Alert Configuration";

    const embed = new EmbedBuilder()
      .setTitle("PanelCord Test Alert")
      .setColor(0x3b82f6)
      .setDescription(
        "This is a test notification verifying channel permissions, mention restrictions, and alert delivery.",
      )
      .addFields(
        { name: "Scope", value: label, inline: true },
        { name: "Triggered By", value: `<@${params.actorUserId}>`, inline: true },
      )
      .setTimestamp(new Date());

    return this.deliveryService.deliverNow({
      guildId: params.guildId,
      channelId: params.channelId,
      serverMappingId: params.serverMappingId,
      serverName: params.serverName ?? null,
      alertKey: "test",
      mentionRoleIds: params.mentionRoleIds,
      embed,
    });
  }
}

export const sharedAlertService = new AlertService();
