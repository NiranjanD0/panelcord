import {
  EmbedBuilder,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
} from "discord.js";
import { z } from "zod";
import type { PrismaClient } from "../database/generated/client.js";
import { prisma as defaultPrisma, isDatabaseConnected } from "../database/index.js";
import {
  AuthorizationService,
  extractAuthorizationContext,
  sharedAuthService,
} from "./authorizationService.js";
import { AuditPersistenceError, AuditService, sharedAuditService } from "./auditService.js";
import { PERMISSION_ACTIONS } from "./permissions/types.js";
import { ServerMappingService, type ServerMappingWithPanel } from "./serverMappingService.js";
import {
  MONITORING_BOUNDS,
  MonitoringSchedulerService,
  clampMonitoringValue,
  normalizeMonitoringIntervals,
  sharedMonitoringScheduler,
} from "./monitoringSchedulerService.js";
import { TelemetryCacheService, sharedTelemetryCache } from "./telemetryCacheService.js";
import { formatBytes } from "./pterodactyl/types/resources.js";
import {
  createErrorPayload,
  createInfoPayload,
  safeDefer,
  safeReply,
} from "../interactions/responses.js";

function sanitizeName(value: string, maxLen = 80): string {
  const cleaned = value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[@`*_~|>]/g, "")
    .trim();
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 3)}...`;
}

const monitoringIntervalsSchema = z.object({
  defaultEnabled: z.boolean().optional(),
  startingStoppingSec: z
    .number()
    .int()
    .min(MONITORING_BOUNDS.startingStoppingSec.min)
    .max(MONITORING_BOUNDS.startingStoppingSec.max)
    .optional(),
  activeRunningSec: z
    .number()
    .int()
    .min(MONITORING_BOUNDS.activeRunningSec.min)
    .max(MONITORING_BOUNDS.activeRunningSec.max)
    .optional(),
  idleRunningSec: z
    .number()
    .int()
    .min(MONITORING_BOUNDS.idleRunningSec.min)
    .max(MONITORING_BOUNDS.idleRunningSec.max)
    .optional(),
  offlineSec: z
    .number()
    .int()
    .min(MONITORING_BOUNDS.offlineSec.min)
    .max(MONITORING_BOUNDS.offlineSec.max)
    .optional(),
  suspendedSec: z
    .number()
    .int()
    .min(MONITORING_BOUNDS.suspendedSec.min)
    .max(MONITORING_BOUNDS.suspendedSec.max)
    .optional(),
  metadataSec: z
    .number()
    .int()
    .min(MONITORING_BOUNDS.metadataSec.min)
    .max(MONITORING_BOUNDS.metadataSec.max)
    .optional(),
  dashboardEditSec: z
    .number()
    .int()
    .min(MONITORING_BOUNDS.dashboardEditSec.min)
    .max(MONITORING_BOUNDS.dashboardEditSec.max)
    .optional(),
  maxBackoffSec: z
    .number()
    .int()
    .min(MONITORING_BOUNDS.maxBackoffSec.min)
    .max(MONITORING_BOUNDS.maxBackoffSec.max)
    .optional(),
});

export interface MonitoringWorkflowServiceOptions {
  prismaClient?: PrismaClient;
  authService?: AuthorizationService;
  auditService?: AuditService;
  mappingService?: ServerMappingService;
  scheduler?: MonitoringSchedulerService;
  telemetryCache?: TelemetryCacheService;
}

/**
 * Coordinates Discord `/monitor` subcommands: setup, enable, disable, status, settings, list.
 * Enforces guild isolation, centralized RBAC, and fail-closed audit recording.
 */
export class MonitoringWorkflowService {
  private readonly prisma: PrismaClient;
  private readonly authService: AuthorizationService;
  private readonly auditService: AuditService;
  private readonly mappingService: ServerMappingService;
  private readonly scheduler: MonitoringSchedulerService;
  private readonly telemetryCache: TelemetryCacheService;

  constructor(options?: MonitoringWorkflowServiceOptions) {
    this.prisma = options?.prismaClient ?? defaultPrisma;
    this.authService = options?.authService ?? sharedAuthService;
    this.auditService = options?.auditService ?? sharedAuditService;
    this.mappingService = options?.mappingService ?? new ServerMappingService();
    this.scheduler = options?.scheduler ?? sharedMonitoringScheduler;
    this.telemetryCache = options?.telemetryCache ?? sharedTelemetryCache;
  }

  private async auditUnauthorized(
    interaction: ChatInputCommandInteraction,
    action: string,
    serverMappingId?: string | null,
    reason?: string,
  ): Promise<void> {
    if (!interaction.guildId) return;
    await this.auditService
      .recordEvent({
        guildId: interaction.guildId,
        actorId: interaction.user.id,
        action: "authorization.denied",
        outcome: "REJECTED",
        targetServerId: serverMappingId ?? null,
        failureReason: reason ?? `Denied ${action}`,
        metadata: { requestedAction: action, source: "monitor" },
      })
      .catch(() => {});
  }

  private async resolveAuthorizedMapping(
    interaction: ChatInputCommandInteraction,
    serverInput: string,
    requiredAction:
      typeof PERMISSION_ACTIONS.MONITOR_VIEW | typeof PERMISSION_ACTIONS.MONITOR_MANAGE,
  ): Promise<ServerMappingWithPanel | null> {
    if (!interaction.guildId) return null;
    const context = extractAuthorizationContext(interaction);
    if (!context) {
      await safeReply(
        interaction,
        createErrorPayload("Monitoring commands can only be run inside a Discord server."),
      );
      return null;
    }

    const resolved = await this.mappingService.resolveMapping(interaction.guildId, serverInput);
    if (!resolved) {
      await safeReply(
        interaction,
        createErrorPayload(
          `No linked server matching "${sanitizeName(serverInput, 60)}" was found in this Discord server.`,
        ),
      );
      return null;
    }

    const viewDecision = await this.authService.authorize(
      { ...context, serverMappingId: resolved.id },
      PERMISSION_ACTIONS.SERVER_VIEW,
    );
    const actionDecision = await this.authService.authorize(
      { ...context, serverMappingId: resolved.id },
      requiredAction,
    );

    if (!viewDecision.allowed || !actionDecision.allowed) {
      await this.auditUnauthorized(
        interaction,
        requiredAction,
        resolved.id,
        actionDecision.allowed ? viewDecision.reason : actionDecision.reason,
      );
      await safeReply(
        interaction,
        createErrorPayload(
          "Permission Denied: You are not authorized to perform this monitoring action on the selected server.",
        ),
      );
      return null;
    }

    return resolved;
  }

  public async handleSetup(interaction: ChatInputCommandInteraction): Promise<void> {
    const context = extractAuthorizationContext(interaction);
    if (!interaction.guildId || !context) {
      await safeReply(
        interaction,
        createErrorPayload("Monitoring commands can only be used inside a Discord server."),
      );
      return;
    }
    if (!isDatabaseConnected()) {
      await safeReply(
        interaction,
        createErrorPayload(
          "Database Unavailable: Monitoring settings require database connectivity.",
        ),
      );
      return;
    }

    await safeDefer(interaction, { ephemeral: true });

    const serverInput = interaction.options.getString("server")?.trim() ?? null;
    let targetMapping: ServerMappingWithPanel | null = null;

    if (serverInput) {
      targetMapping = await this.resolveAuthorizedMapping(
        interaction,
        serverInput,
        PERMISSION_ACTIONS.MONITOR_MANAGE,
      );
      if (!targetMapping) return;
    } else {
      const decision = await this.authService.authorize(context, PERMISSION_ACTIONS.MONITOR_MANAGE);
      if (!decision.allowed) {
        await this.auditUnauthorized(
          interaction,
          PERMISSION_ACTIONS.MONITOR_MANAGE,
          null,
          decision.reason,
        );
        await safeReply(interaction, createErrorPayload(`Permission Denied: ${decision.reason}`));
        return;
      }
    }

    const parsed = monitoringIntervalsSchema.safeParse({
      defaultEnabled: interaction.options.getBoolean("default_enabled") ?? undefined,
      startingStoppingSec: interaction.options.getInteger("starting_stopping_sec") ?? undefined,
      activeRunningSec: interaction.options.getInteger("active_running_sec") ?? undefined,
      idleRunningSec: interaction.options.getInteger("idle_running_sec") ?? undefined,
      offlineSec: interaction.options.getInteger("offline_sec") ?? undefined,
      suspendedSec: interaction.options.getInteger("suspended_sec") ?? undefined,
      metadataSec: interaction.options.getInteger("metadata_sec") ?? undefined,
      dashboardEditSec: interaction.options.getInteger("dashboard_edit_sec") ?? undefined,
      maxBackoffSec: interaction.options.getInteger("max_backoff_sec") ?? undefined,
    });

    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      await safeReply(
        interaction,
        createErrorPayload(issue?.message ?? "Invalid monitoring interval configuration."),
      );
      return;
    }

    const scopeLabel = targetMapping
      ? `Server: ${targetMapping.serverName}`
      : "Guild-wide Default Policy";

    let intentId: string | null = null;
    try {
      const intent = await this.auditService.recordPendingIntent({
        guildId: interaction.guildId,
        actorId: interaction.user.id,
        action: "monitor.configured",
        targetServerId: targetMapping?.id ?? null,
        targetName: targetMapping?.serverName ?? "Guild Default",
        metadata: {
          scope: targetMapping ? "server" : "guild",
          defaultEnabled: parsed.data.defaultEnabled,
        },
      });
      intentId = intent.id;

      if (targetMapping) {
        const sub = await this.prisma.monitoringSubscription.upsert({
          where: {
            guildId_serverMappingId: {
              guildId: interaction.guildId,
              serverMappingId: targetMapping.id,
            },
          },
          update: {
            enabled: true,
            ...(parsed.data.activeRunningSec !== undefined
              ? { activeRunningSec: parsed.data.activeRunningSec }
              : {}),
            ...(parsed.data.idleRunningSec !== undefined
              ? { idleRunningSec: parsed.data.idleRunningSec }
              : {}),
            ...(parsed.data.offlineSec !== undefined ? { offlineSec: parsed.data.offlineSec } : {}),
            updatedBy: interaction.user.id,
          },
          create: {
            guildId: interaction.guildId,
            serverMappingId: targetMapping.id,
            enabled: true,
            activeRunningSec: parsed.data.activeRunningSec ?? null,
            idleRunningSec: parsed.data.idleRunningSec ?? null,
            offlineSec: parsed.data.offlineSec ?? null,
            updatedBy: interaction.user.id,
          },
        });

        await this.scheduler.syncTargets().catch(() => {});
        await this.auditService.finalizeOutcome(intentId, interaction.guildId, {
          outcome: "CONFIRMED",
          metadata: {
            subscriptionId: sub.id,
            enabled: sub.enabled,
            activeRunningSec: sub.activeRunningSec ?? undefined,
            idleRunningSec: sub.idleRunningSec ?? undefined,
            offlineSec: sub.offlineSec ?? undefined,
          },
        });

        await safeReply(
          interaction,
          createInfoPayload(
            `Monitoring enabled for **${sanitizeName(targetMapping.serverName)}**.\n• Active running: ${sub.activeRunningSec ? `${sub.activeRunningSec}s` : "Guild default"}\n• Idle running: ${sub.idleRunningSec ? `${sub.idleRunningSec}s` : "Guild default"}\n• Offline: ${sub.offlineSec ? `${sub.offlineSec}s` : "Guild default"}`,
            true,
          ),
        );
        return;
      }

      const existing = await this.prisma.guildMonitoringConfig.findUnique({
        where: { guildId: interaction.guildId },
      });
      const nextIntervals = normalizeMonitoringIntervals({
        startingStoppingSec: parsed.data.startingStoppingSec ?? existing?.startingStoppingSec,
        activeRunningSec: parsed.data.activeRunningSec ?? existing?.activeRunningSec,
        idleRunningSec: parsed.data.idleRunningSec ?? existing?.idleRunningSec,
        offlineSec: parsed.data.offlineSec ?? existing?.offlineSec,
        suspendedSec: parsed.data.suspendedSec ?? existing?.suspendedSec,
        metadataSec: parsed.data.metadataSec ?? existing?.metadataSec,
        dashboardEditSec: parsed.data.dashboardEditSec ?? existing?.dashboardEditSec,
        maxBackoffSec: parsed.data.maxBackoffSec ?? existing?.maxBackoffSec,
      });

      const saved = await this.prisma.guildMonitoringConfig.upsert({
        where: { guildId: interaction.guildId },
        update: {
          defaultEnabled: parsed.data.defaultEnabled ?? existing?.defaultEnabled ?? true,
          ...nextIntervals,
          updatedBy: interaction.user.id,
        },
        create: {
          guildId: interaction.guildId,
          defaultEnabled: parsed.data.defaultEnabled ?? true,
          ...nextIntervals,
          updatedBy: interaction.user.id,
        },
      });

      await this.scheduler.syncTargets().catch(() => {});
      await this.auditService.finalizeOutcome(intentId, interaction.guildId, {
        outcome: "CONFIRMED",
        metadata: {
          scope: "guild",
          defaultEnabled: saved.defaultEnabled,
          ...nextIntervals,
        },
      });

      await safeReply(
        interaction,
        createInfoPayload(
          [
            `**Monitoring Configuration Updated**`,
            `**Scope:** ${scopeLabel}`,
            `**Default Monitoring:** ${saved.defaultEnabled ? "Enabled for all linked servers" : "Opt-in per server"}`,
            `• Starting/Stopping: **${saved.startingStoppingSec}s**`,
            `• Running (Active / Idle): **${saved.activeRunningSec}s** / **${saved.idleRunningSec}s**`,
            `• Offline / Suspended: **${saved.offlineSec}s** / **${saved.suspendedSec}s**`,
            `• Metadata Refresh: **${saved.metadataSec}s** • Dashboard Edit Cooldown: **${saved.dashboardEditSec}s**`,
            `• Unreachable Max Backoff: **${saved.maxBackoffSec}s**`,
          ].join("\n"),
          true,
        ),
      );
    } catch (error) {
      if (error instanceof AuditPersistenceError) {
        await safeReply(interaction, createErrorPayload(error.userMessage));
        return;
      }
      if (intentId) {
        await this.auditService
          .finalizeOutcome(intentId, interaction.guildId, {
            outcome: "FAILED",
            failureReason: "Failed to save monitoring configuration",
          })
          .catch(() => {});
      }
      await safeReply(
        interaction,
        createErrorPayload("Could not update monitoring configuration."),
      );
    }
  }

  public async handleToggle(
    interaction: ChatInputCommandInteraction,
    enabled: boolean,
  ): Promise<void> {
    const context = extractAuthorizationContext(interaction);
    if (!interaction.guildId || !context) {
      await safeReply(
        interaction,
        createErrorPayload("Monitoring commands can only be used inside a Discord server."),
      );
      return;
    }
    if (!isDatabaseConnected()) {
      await safeReply(
        interaction,
        createErrorPayload(
          "Database Unavailable: Monitoring controls require database connectivity.",
        ),
      );
      return;
    }

    await safeDefer(interaction, { ephemeral: true });

    const serverInput = interaction.options.getString("server")?.trim() ?? null;
    let targetMapping: ServerMappingWithPanel | null = null;

    if (serverInput) {
      targetMapping = await this.resolveAuthorizedMapping(
        interaction,
        serverInput,
        PERMISSION_ACTIONS.MONITOR_MANAGE,
      );
      if (!targetMapping) return;
    } else {
      const decision = await this.authService.authorize(context, PERMISSION_ACTIONS.MONITOR_MANAGE);
      if (!decision.allowed) {
        await this.auditUnauthorized(
          interaction,
          PERMISSION_ACTIONS.MONITOR_MANAGE,
          null,
          decision.reason,
        );
        await safeReply(interaction, createErrorPayload(`Permission Denied: ${decision.reason}`));
        return;
      }
    }

    let intentId: string | null = null;
    try {
      const intent = await this.auditService.recordPendingIntent({
        guildId: interaction.guildId,
        actorId: interaction.user.id,
        action: enabled ? "monitor.enabled" : "monitor.disabled",
        targetServerId: targetMapping?.id ?? null,
        targetName: targetMapping?.serverName ?? "Guild Default",
        metadata: { enabled, scope: targetMapping ? "server" : "guild" },
      });
      intentId = intent.id;

      if (targetMapping) {
        const sub = await this.prisma.monitoringSubscription.upsert({
          where: {
            guildId_serverMappingId: {
              guildId: interaction.guildId,
              serverMappingId: targetMapping.id,
            },
          },
          update: {
            enabled,
            updatedBy: interaction.user.id,
          },
          create: {
            guildId: interaction.guildId,
            serverMappingId: targetMapping.id,
            enabled,
            updatedBy: interaction.user.id,
          },
        });
        await this.scheduler.syncTargets().catch(() => {});
        await this.auditService.finalizeOutcome(intentId, interaction.guildId, {
          outcome: "CONFIRMED",
          metadata: { subscriptionId: sub.id, enabled: sub.enabled },
        });
        await safeReply(
          interaction,
          createInfoPayload(
            `Monitoring for **${sanitizeName(targetMapping.serverName)}** is now **${enabled ? "enabled" : "disabled"}**.${!enabled ? "\n*(Note: Active dashboards for this server will still refresh telemetry while active.)*" : ""}`,
            true,
          ),
        );
        return;
      }

      const saved = await this.prisma.guildMonitoringConfig.upsert({
        where: { guildId: interaction.guildId },
        update: {
          defaultEnabled: enabled,
          updatedBy: interaction.user.id,
        },
        create: {
          guildId: interaction.guildId,
          defaultEnabled: enabled,
          updatedBy: interaction.user.id,
        },
      });
      await this.scheduler.syncTargets().catch(() => {});
      await this.auditService.finalizeOutcome(intentId, interaction.guildId, {
        outcome: "CONFIRMED",
        metadata: { defaultEnabled: saved.defaultEnabled },
      });
      await safeReply(
        interaction,
        createInfoPayload(
          `Guild-wide default monitoring is now **${enabled ? "enabled" : "disabled"}**.`,
          true,
        ),
      );
    } catch (error) {
      if (error instanceof AuditPersistenceError) {
        await safeReply(interaction, createErrorPayload(error.userMessage));
        return;
      }
      if (intentId) {
        await this.auditService
          .finalizeOutcome(intentId, interaction.guildId, {
            outcome: "FAILED",
            failureReason: "Failed to toggle monitoring state",
          })
          .catch(() => {});
      }
      await safeReply(interaction, createErrorPayload("Could not update monitoring state."));
    }
  }

  public async handleSettings(interaction: ChatInputCommandInteraction): Promise<void> {
    const context = extractAuthorizationContext(interaction);
    if (!interaction.guildId || !context) {
      await safeReply(
        interaction,
        createErrorPayload("Monitoring commands can only be used inside a Discord server."),
      );
      return;
    }
    if (!isDatabaseConnected()) {
      await safeReply(
        interaction,
        createErrorPayload(
          "Database Unavailable: Monitoring settings require database connectivity.",
        ),
      );
      return;
    }

    await safeDefer(interaction, { ephemeral: true });
    const decision = await this.authService.authorize(context, PERMISSION_ACTIONS.MONITOR_VIEW);
    if (!decision.allowed) {
      await this.auditUnauthorized(
        interaction,
        PERMISSION_ACTIONS.MONITOR_VIEW,
        null,
        decision.reason,
      );
      await safeReply(interaction, createErrorPayload(`Permission Denied: ${decision.reason}`));
      return;
    }

    const serverInput = interaction.options.getString("server")?.trim() ?? null;
    const guildConfig = await this.prisma.guildMonitoringConfig.findUnique({
      where: { guildId: interaction.guildId },
    });
    const normalized = normalizeMonitoringIntervals(guildConfig);

    if (serverInput) {
      const mapping = await this.resolveAuthorizedMapping(
        interaction,
        serverInput,
        PERMISSION_ACTIONS.MONITOR_VIEW,
      );
      if (!mapping) return;

      const sub = await this.prisma.monitoringSubscription.findUnique({
        where: {
          guildId_serverMappingId: {
            guildId: interaction.guildId,
            serverMappingId: mapping.id,
          },
        },
      });

      const effectiveActive = clampMonitoringValue(
        "activeRunningSec",
        sub?.activeRunningSec ?? normalized.activeRunningSec,
      );
      const effectiveIdle = clampMonitoringValue(
        "idleRunningSec",
        sub?.idleRunningSec ?? normalized.idleRunningSec,
      );
      const effectiveOffline = clampMonitoringValue(
        "offlineSec",
        sub?.offlineSec ?? normalized.offlineSec,
      );

      await safeReply(
        interaction,
        createInfoPayload(
          [
            `**Monitoring Settings — ${sanitizeName(mapping.serverName)}**`,
            `**Subscription:** ${sub ? (sub.enabled ? "Explicitly Enabled" : "Explicitly Disabled") : guildConfig?.defaultEnabled ? "Enabled via Guild Default" : "Disabled"}`,
            `• Running (Active / Idle): **${effectiveActive}s** / **${effectiveIdle}s**`,
            `• Offline / Starting-Stopping: **${effectiveOffline}s** / **${normalized.startingStoppingSec}s**`,
            `• Suspended / Metadata: **${normalized.suspendedSec}s** / **${normalized.metadataSec}s**`,
            `• Dashboard Edit Cooldown: **${normalized.dashboardEditSec}s**`,
          ].join("\n"),
          true,
        ),
      );
      return;
    }

    await safeReply(
      interaction,
      createInfoPayload(
        [
          `**Guild Monitoring Settings**`,
          `**Guild Default Policy:** ${guildConfig?.defaultEnabled ? "Enabled for linked servers" : "Opt-in per server"}`,
          `• Starting / Stopping: **${normalized.startingStoppingSec}s**`,
          `• Running (Recent Activity): **${normalized.activeRunningSec}s**`,
          `• Running (Idle): **${normalized.idleRunningSec}s**`,
          `• Offline / Suspended: **${normalized.offlineSec}s** / **${normalized.suspendedSec}s**`,
          `• Server Metadata Refresh: **${normalized.metadataSec}s**`,
          `• Dashboard Message Edit Interval: **${normalized.dashboardEditSec}s**`,
          `• Unreachable Max Backoff: **${normalized.maxBackoffSec}s**`,
        ].join("\n"),
        true,
      ),
    );
  }

  public async handleStatus(interaction: ChatInputCommandInteraction): Promise<void> {
    const context = extractAuthorizationContext(interaction);
    if (!interaction.guildId || !context) {
      await safeReply(
        interaction,
        createErrorPayload("Monitoring commands can only be used inside a Discord server."),
      );
      return;
    }
    if (!isDatabaseConnected()) {
      await safeReply(
        interaction,
        createErrorPayload(
          "Database Unavailable: Monitoring status requires database connectivity.",
        ),
      );
      return;
    }

    await safeDefer(interaction, { ephemeral: true });
    const decision = await this.authService.authorize(context, PERMISSION_ACTIONS.MONITOR_VIEW);
    if (!decision.allowed) {
      await this.auditUnauthorized(
        interaction,
        PERMISSION_ACTIONS.MONITOR_VIEW,
        null,
        decision.reason,
      );
      await safeReply(interaction, createErrorPayload(`Permission Denied: ${decision.reason}`));
      return;
    }

    const serverInput = interaction.options.getString("server")?.trim() ?? null;
    if (serverInput) {
      const mapping = await this.resolveAuthorizedMapping(
        interaction,
        serverInput,
        PERMISSION_ACTIONS.MONITOR_VIEW,
      );
      if (!mapping) return;

      const snapshot = this.telemetryCache.get(
        interaction.guildId,
        mapping.panelConnectionId,
        mapping.id,
      );
      const target = this.scheduler.getTargetSnapshot(mapping.id);

      const embed = new EmbedBuilder()
        .setTitle(`Monitoring Status — ${sanitizeName(mapping.serverName)}`)
        .setColor(snapshot?.isStale ? 0xf59e0b : snapshot ? 0x22c55e : 0x64748b);

      if (!snapshot) {
        embed.setDescription(
          target
            ? "Target is scheduled for monitoring and awaiting its first telemetry observation."
            : "This server is not currently scheduled for background monitoring.",
        );
      } else {
        const obsUnix = Math.floor(snapshot.observedAt.getTime() / 1000);
        const stateLabel = snapshot.details?.resources?.currentState ?? "unknown";
        const rxRate =
          snapshot.netRxRateBps !== null ? `${formatBytes(snapshot.netRxRateBps)}/s` : "N/A";
        const txRate =
          snapshot.netTxRateBps !== null ? `${formatBytes(snapshot.netTxRateBps)}/s` : "N/A";
        embed.addFields(
          {
            name: "Telemetry Health",
            value: snapshot.isStale
              ? `⚠️ Stale (${snapshot.consecutiveFailures} consecutive failures)`
              : "🟢 Live",
            inline: true,
          },
          { name: "Observed State", value: stateLabel, inline: true },
          { name: "Last Observed", value: `<t:${obsUnix}:R>`, inline: true },
          { name: "Network Rate (RX / TX)", value: `${rxRate} / ${txRate}`, inline: true },
          {
            name: "Sources",
            value: target
              ? [
                  target.hasSubscription ? "Subscription" : null,
                  target.hasDashboard ? `Dashboards (${target.dashboardIds.length})` : null,
                ]
                  .filter(Boolean)
                  .join(", ") || "Inactive"
              : "Cache Only",
            inline: true,
          },
        );
        if (snapshot.unavailableReason) {
          embed.addFields({
            name: "Status Detail",
            value: sanitizeName(snapshot.unavailableReason, 160),
            inline: false,
          });
        }
      }

      await safeReply(interaction, { embeds: [embed], ephemeral: true });
      return;
    }

    const stats = this.scheduler.getStats();
    const cacheStats = this.telemetryCache.getStats();
    const allMappings = await this.mappingService.listMappings(interaction.guildId);
    const filterResult = await this.authService.filterAuthorizedServerIds(
      context,
      PERMISSION_ACTIONS.SERVER_VIEW,
      allMappings.map((m) => m.id),
    );
    const activeInGuild = allMappings.filter(
      (m) =>
        filterResult.authorizedServerIds.has(m.id) &&
        this.scheduler.getTargetSnapshot(m.id) !== null,
    ).length;

    const embed = new EmbedBuilder()
      .setTitle("Adaptive Monitoring Engine Status")
      .setColor(stats.running ? 0x22c55e : 0x64748b)
      .addFields(
        { name: "Engine State", value: stats.running ? "🟢 Running" : "⚫ Stopped", inline: true },
        {
          name: "Monitored Guild Servers (Visible)",
          value: `${activeInGuild}`,
          inline: true,
        },
        {
          name: "Polls (Success / Failed)",
          value: `${stats.totalSucceeded} / ${stats.totalFailed}`,
          inline: true,
        },
        {
          name: "Shared Cache Entries / Hits",
          value: `${cacheStats.size}/${cacheStats.maxEntries} (${cacheStats.hits} hits)`,
          inline: true,
        },
        {
          name: "Dashboard Auto-Edits / Skipped",
          value: `${stats.dashboardEditsTriggered} / ${stats.dashboardEditsSkippedCooldown}`,
          inline: true,
        },
      )
      .setTimestamp();

    await safeReply(interaction, { embeds: [embed], ephemeral: true });
  }

  public async handleList(interaction: ChatInputCommandInteraction): Promise<void> {
    const context = extractAuthorizationContext(interaction);
    if (!interaction.guildId || !context) {
      await safeReply(
        interaction,
        createErrorPayload("Monitoring commands can only be used inside a Discord server."),
      );
      return;
    }
    if (!isDatabaseConnected()) {
      await safeReply(
        interaction,
        createErrorPayload("Database Unavailable: Monitoring list requires database connectivity."),
      );
      return;
    }

    await safeDefer(interaction, { ephemeral: true });
    const decision = await this.authService.authorize(context, PERMISSION_ACTIONS.MONITOR_VIEW);
    if (!decision.allowed) {
      await this.auditUnauthorized(
        interaction,
        PERMISSION_ACTIONS.MONITOR_VIEW,
        null,
        decision.reason,
      );
      await safeReply(interaction, createErrorPayload(`Permission Denied: ${decision.reason}`));
      return;
    }

    const [mappings, subscriptions, guildConfig, dashboards] = await Promise.all([
      this.mappingService.listMappings(interaction.guildId),
      this.prisma.monitoringSubscription.findMany({ where: { guildId: interaction.guildId } }),
      this.prisma.guildMonitoringConfig.findUnique({ where: { guildId: interaction.guildId } }),
      this.prisma.dashboard.findMany({ where: { guildId: interaction.guildId } }),
    ]);

    const filterResult = await this.authService.filterAuthorizedServerIds(
      context,
      PERMISSION_ACTIONS.SERVER_VIEW,
      mappings.map((m) => m.id),
    );
    const visibleMappings = mappings.filter((m) => filterResult.authorizedServerIds.has(m.id));
    if (visibleMappings.length === 0) {
      await safeReply(
        interaction,
        createInfoPayload("No accessible linked servers exist in this Discord server.", true),
      );
      return;
    }

    const subMap = new Map(subscriptions.map((s) => [s.serverMappingId, s]));
    const dashCounts = new Map<string, number>();
    for (const d of dashboards) {
      if (d.serverMappingId && (d.status === "ACTIVE" || d.status === "STALE")) {
        dashCounts.set(d.serverMappingId, (dashCounts.get(d.serverMappingId) ?? 0) + 1);
      }
    }

    const lines = visibleMappings.slice(0, 20).map((m) => {
      const sub = subMap.get(m.id);
      const dashCount = dashCounts.get(m.id) ?? 0;
      const enabledBySub = sub ? sub.enabled : Boolean(guildConfig?.defaultEnabled);
      const active = enabledBySub || dashCount > 0;
      const snap = this.telemetryCache.get(interaction.guildId!, m.panelConnectionId, m.id);
      const source = sub
        ? sub.enabled
          ? "Subscription"
          : dashCount > 0
            ? "Dashboard Only (Sub Disabled)"
            : "Disabled"
        : guildConfig?.defaultEnabled
          ? "Guild Default"
          : dashCount > 0
            ? "Dashboard Only"
            : "Inactive";
      const health = !snap
        ? active
          ? "Pending first poll"
          : "Not polled"
        : snap.isStale
          ? `Stale (${snap.consecutiveFailures} failures)`
          : `${snap.details?.resources?.currentState ?? "unknown"} (<t:${Math.floor(snap.observedAt.getTime() / 1000)}:R>)`;
      return `• **${sanitizeName(m.serverName, 50)}** (\`${m.pterodactylServerId}\`) — ${source} • ${health}`;
    });

    await safeReply(
      interaction,
      createInfoPayload(
        `**Monitored Servers (${visibleMappings.length})**\n` +
          lines.join("\n") +
          (visibleMappings.length > 20
            ? `\n*Showing first 20 of ${visibleMappings.length} servers.*`
            : ""),
        true,
      ),
    );
  }

  public async handleAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    const context = extractAuthorizationContext(interaction);
    if (!interaction.guildId || !context || !isDatabaseConnected()) {
      await interaction.respond([]);
      return;
    }

    const viewDecision = await this.authService.authorize(context, PERMISSION_ACTIONS.MONITOR_VIEW);
    if (!viewDecision.allowed) {
      await interaction.respond([]);
      return;
    }

    const focused = interaction.options.getFocused(true);
    if (focused.name !== "server") {
      await interaction.respond([]);
      return;
    }

    const mappings = await this.mappingService.searchMappings(
      interaction.guildId,
      String(focused.value ?? ""),
    );
    const filterResult = await this.authService.filterAuthorizedServerIds(
      context,
      PERMISSION_ACTIONS.SERVER_VIEW,
      mappings.map((m) => m.id),
    );

    const choices = mappings
      .filter((m) => filterResult.authorizedServerIds.has(m.id))
      .slice(0, 25)
      .map((m) => ({
        name: sanitizeName(`${m.serverName} [${m.pterodactylServerId}] (${m.panelName})`, 100),
        value: m.id,
      }));

    await interaction.respond(choices);
  }
}

export const monitoringWorkflowService = new MonitoringWorkflowService();
