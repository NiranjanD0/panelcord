import {
  ChannelType,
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
import { AlertService, sharedAlertService } from "./alertService.js";
import {
  NotificationDeliveryService,
  sharedNotificationDeliveryService,
} from "./notificationDeliveryService.js";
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

const thresholdSettingsSchema = z
  .object({
    cpuAlertsEnabled: z.boolean().optional(),
    cpuWarningPercent: z.number().int().min(1).max(100).optional(),
    cpuCriticalPercent: z.number().int().min(1).max(100).optional(),
    cpuWarningRawPercent: z.number().int().min(1).max(10000).optional(),
    cpuCriticalRawPercent: z.number().int().min(1).max(10000).optional(),
    memoryAlertsEnabled: z.boolean().optional(),
    memoryWarningPercent: z.number().int().min(1).max(100).optional(),
    memoryCriticalPercent: z.number().int().min(1).max(100).optional(),
    memoryWarningMb: z.number().int().min(1).max(10_000_000).optional(),
    memoryCriticalMb: z.number().int().min(1).max(10_000_000).optional(),
    diskAlertsEnabled: z.boolean().optional(),
    diskWarningPercent: z.number().int().min(1).max(100).optional(),
    diskCriticalPercent: z.number().int().min(1).max(100).optional(),
    diskWarningMb: z.number().int().min(1).max(50_000_000).optional(),
    diskCriticalMb: z.number().int().min(1).max(50_000_000).optional(),
    consecutiveSamples: z.number().int().min(1).max(20).optional(),
    hysteresisPercent: z.number().int().min(0).max(50).optional(),
    cooldownSeconds: z.number().int().min(30).max(86400).optional(),
  })
  .refine(
    (v) =>
      v.cpuWarningPercent === undefined ||
      v.cpuCriticalPercent === undefined ||
      v.cpuCriticalPercent >= v.cpuWarningPercent,
    { message: "CPU critical threshold must be greater than or equal to CPU warning threshold." },
  )
  .refine(
    (v) =>
      v.memoryWarningPercent === undefined ||
      v.memoryCriticalPercent === undefined ||
      v.memoryCriticalPercent >= v.memoryWarningPercent,
    {
      message:
        "Memory critical threshold must be greater than or equal to memory warning threshold.",
    },
  )
  .refine(
    (v) =>
      v.diskWarningPercent === undefined ||
      v.diskCriticalPercent === undefined ||
      v.diskCriticalPercent >= v.diskWarningPercent,
    { message: "Disk critical threshold must be greater than or equal to disk warning threshold." },
  )
  .refine(
    (v) =>
      v.cpuWarningRawPercent === undefined ||
      v.cpuCriticalRawPercent === undefined ||
      v.cpuCriticalRawPercent >= v.cpuWarningRawPercent,
    {
      message:
        "CPU raw critical threshold must be greater than or equal to CPU raw warning threshold.",
    },
  )
  .refine(
    (v) =>
      v.memoryWarningMb === undefined ||
      v.memoryCriticalMb === undefined ||
      v.memoryCriticalMb >= v.memoryWarningMb,
    {
      message:
        "Memory MiB critical threshold must be greater than or equal to memory MiB warning threshold.",
    },
  )
  .refine(
    (v) =>
      v.diskWarningMb === undefined ||
      v.diskCriticalMb === undefined ||
      v.diskCriticalMb >= v.diskWarningMb,
    {
      message:
        "Disk MiB critical threshold must be greater than or equal to disk MiB warning threshold.",
    },
  );

export interface AlertWorkflowServiceOptions {
  prismaClient?: PrismaClient;
  authService?: AuthorizationService;
  auditService?: AuditService;
  mappingService?: ServerMappingService;
  alertService?: AlertService;
  deliveryService?: NotificationDeliveryService;
}

/**
 * Coordinates Discord `/alerts` subcommands: setup, list, settings, enable, disable, test.
 * Validates destination channels, audience safety, and authorized role mentions fail-closed.
 */
export class AlertWorkflowService {
  private readonly prisma: PrismaClient;
  private readonly authService: AuthorizationService;
  private readonly auditService: AuditService;
  private readonly mappingService: ServerMappingService;
  private readonly alertService: AlertService;
  private readonly deliveryService: NotificationDeliveryService;

  constructor(options?: AlertWorkflowServiceOptions) {
    this.prisma = options?.prismaClient ?? defaultPrisma;
    this.authService = options?.authService ?? sharedAuthService;
    this.auditService = options?.auditService ?? sharedAuditService;
    this.mappingService = options?.mappingService ?? new ServerMappingService();
    this.alertService = options?.alertService ?? sharedAlertService;
    this.deliveryService = options?.deliveryService ?? sharedNotificationDeliveryService;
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
        metadata: { requestedAction: action, source: "alerts" },
      })
      .catch(() => {});
  }

  private async resolveAuthorizedMapping(
    interaction: ChatInputCommandInteraction,
    serverInput: string,
    requiredAction: typeof PERMISSION_ACTIONS.ALERTS_VIEW | typeof PERMISSION_ACTIONS.ALERTS_MANAGE,
  ): Promise<ServerMappingWithPanel | null> {
    const context = extractAuthorizationContext(interaction);
    if (!interaction.guildId || !context) {
      await safeReply(
        interaction,
        createErrorPayload("Alert commands can only be run inside a Discord server."),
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
          "Permission Denied: You are not authorized to access alert settings for this server.",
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
        createErrorPayload("Alert commands can only be used inside a Discord server."),
      );
      return;
    }
    if (!isDatabaseConnected()) {
      await safeReply(
        interaction,
        createErrorPayload(
          "Database Unavailable: Alert configuration requires database connectivity.",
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
        PERMISSION_ACTIONS.ALERTS_MANAGE,
      );
      if (!targetMapping) return;
    } else {
      const decision = await this.authService.authorize(context, PERMISSION_ACTIONS.ALERTS_MANAGE);
      if (!decision.allowed) {
        await this.auditUnauthorized(
          interaction,
          PERMISSION_ACTIONS.ALERTS_MANAGE,
          null,
          decision.reason,
        );
        await safeReply(interaction, createErrorPayload(`Permission Denied: ${decision.reason}`));
        return;
      }
    }

    const scopeKey = targetMapping ? targetMapping.id : "guild";
    const [existingScope, guildDefault] = await Promise.all([
      this.prisma.alertConfig.findUnique({
        where: { guildId_scopeKey: { guildId: interaction.guildId, scopeKey } },
      }),
      targetMapping
        ? this.prisma.alertConfig.findUnique({
            where: { guildId_scopeKey: { guildId: interaction.guildId, scopeKey: "guild" } },
          })
        : Promise.resolve(null),
    ]);

    const channelOption = interaction.options.getChannel("channel");
    const mentionRoleOption = interaction.options.getRole("mention_role");
    const clearMentions = interaction.options.getBoolean("clear_mentions") ?? false;
    const enabledOption = interaction.options.getBoolean("enabled");

    const effectiveChannelId =
      channelOption?.id ?? existingScope?.channelId ?? guildDefault?.channelId ?? null;

    if (!effectiveChannelId) {
      await safeReply(
        interaction,
        createErrorPayload(
          "Specify a private text channel using the `channel` option (or configure a guild-wide default channel first).",
        ),
      );
      return;
    }

    if (
      channelOption &&
      channelOption.type !== ChannelType.GuildText &&
      channelOption.type !== ChannelType.GuildAnnouncement
    ) {
      await safeReply(
        interaction,
        createErrorPayload("Alert notifications require a standard text or announcement channel."),
      );
      return;
    }

    const channelValidation = await this.deliveryService.validateDestinationChannel({
      guildId: interaction.guildId,
      channelId: effectiveChannelId,
      serverMappingId: targetMapping?.id ?? null,
    });
    if (!channelValidation.valid) {
      await safeReply(
        interaction,
        createErrorPayload(`Unsafe Alert Channel: ${channelValidation.reason}`),
      );
      return;
    }

    let nextMentionRoles = clearMentions ? [] : [...(existingScope?.mentionRoleIds ?? [])];

    if (mentionRoleOption) {
      const authorizedMentions = await this.deliveryService.filterAuthorizedMentionRoles({
        guild: channelValidation.guild,
        roleIds: [mentionRoleOption.id],
        serverMappingId: targetMapping?.id ?? null,
      });
      if (authorizedMentions.length === 0) {
        await safeReply(
          interaction,
          createErrorPayload(
            `Role <@&${mentionRoleOption.id}> is not authorized to view ${targetMapping ? "this server" : "alerts"} (or is @everyone) and cannot be mentioned in alerts.`,
          ),
        );
        return;
      }
      nextMentionRoles = authorizedMentions;
    }

    const notifyStarting =
      interaction.options.getBoolean("notify_starting") ?? existingScope?.notifyStarting ?? false;
    const notifyRunning =
      interaction.options.getBoolean("notify_running") ?? existingScope?.notifyRunning ?? true;
    const notifyStopping =
      interaction.options.getBoolean("notify_stopping") ?? existingScope?.notifyStopping ?? false;
    const notifyOffline =
      interaction.options.getBoolean("notify_offline") ?? existingScope?.notifyOffline ?? true;
    const notifyUnexpectedShutdown =
      interaction.options.getBoolean("notify_unexpected_shutdown") ??
      existingScope?.notifyUnexpectedShutdown ??
      true;
    const notifySuspended =
      interaction.options.getBoolean("notify_suspended") ?? existingScope?.notifySuspended ?? true;
    const notifyUnreachable =
      interaction.options.getBoolean("notify_unreachable") ??
      existingScope?.notifyUnreachable ??
      true;
    const notifyRecovered =
      interaction.options.getBoolean("notify_recovered") ?? existingScope?.notifyRecovered ?? true;

    const enabled = enabledOption ?? existingScope?.enabled ?? true;

    let intentId: string | null = null;
    try {
      const intent = await this.auditService.recordPendingIntent({
        guildId: interaction.guildId,
        actorId: interaction.user.id,
        action: "alerts.configured",
        targetServerId: targetMapping?.id ?? null,
        targetName: targetMapping?.serverName ?? "Guild Default",
        metadata: {
          scope: targetMapping ? "server" : "guild",
          channelId: channelOption?.id ?? effectiveChannelId,
          enabled,
          mentionRoleCount: nextMentionRoles.length,
        },
      });
      intentId = intent.id;

      const saved = await this.prisma.alertConfig.upsert({
        where: {
          guildId_scopeKey: {
            guildId: interaction.guildId,
            scopeKey,
          },
        },
        update: {
          enabled,
          channelId: channelOption ? channelOption.id : (existingScope?.channelId ?? null),
          mentionRoleIds: nextMentionRoles,
          notifyStarting,
          notifyRunning,
          notifyStopping,
          notifyOffline,
          notifyUnexpectedShutdown,
          notifySuspended,
          notifyUnreachable,
          notifyRecovered,
          updatedBy: interaction.user.id,
        },
        create: {
          guildId: interaction.guildId,
          serverMappingId: targetMapping?.id ?? null,
          scopeKey,
          enabled,
          channelId: channelOption ? channelOption.id : null,
          mentionRoleIds: nextMentionRoles,
          notifyStarting,
          notifyRunning,
          notifyStopping,
          notifyOffline,
          notifyUnexpectedShutdown,
          notifySuspended,
          notifyUnreachable,
          notifyRecovered,
          updatedBy: interaction.user.id,
        },
      });

      await this.auditService.finalizeOutcome(intentId, interaction.guildId, {
        outcome: "CONFIRMED",
        metadata: {
          enabled: saved.enabled,
          channelId: saved.channelId ?? effectiveChannelId,
          mentionRoleCount: saved.mentionRoleIds.length,
        },
      });

      await safeReply(
        interaction,
        createInfoPayload(
          [
            `**Alert Configuration Saved**`,
            `**Scope:** ${targetMapping ? sanitizeName(targetMapping.serverName) : "Guild-wide Default"}`,
            `**Status:** ${saved.enabled ? "Enabled" : "Disabled"}`,
            `**Channel:** <#${saved.channelId ?? effectiveChannelId}>`,
            `**Authorized Mentions:** ${saved.mentionRoleIds.length > 0 ? saved.mentionRoleIds.map((r) => `<@&${r}>`).join(", ") : "None"}`,
            `**Lifecycle Events:** Starting(${saved.notifyStarting ? "Y" : "N"}), Running(${saved.notifyRunning ? "Y" : "N"}), Stopping(${saved.notifyStopping ? "Y" : "N"}), Offline(${saved.notifyOffline ? "Y" : "N"}), Unexpected Shutdown(${saved.notifyUnexpectedShutdown ? "Y" : "N"}), Suspended(${saved.notifySuspended ? "Y" : "N"}), Unreachable(${saved.notifyUnreachable ? "Y" : "N"}), Recovered(${saved.notifyRecovered ? "Y" : "N"})`,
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
            failureReason: "Failed saving alert configuration",
          })
          .catch(() => {});
      }
      await safeReply(interaction, createErrorPayload("Could not save alert configuration."));
    }
  }

  public async handleSettings(interaction: ChatInputCommandInteraction): Promise<void> {
    const context = extractAuthorizationContext(interaction);
    if (!interaction.guildId || !context) {
      await safeReply(
        interaction,
        createErrorPayload("Alert commands can only be used inside a Discord server."),
      );
      return;
    }
    if (!isDatabaseConnected()) {
      await safeReply(
        interaction,
        createErrorPayload("Database Unavailable: Alert settings require database connectivity."),
      );
      return;
    }

    await safeDefer(interaction, { ephemeral: true });
    const serverInput = interaction.options.getString("server")?.trim() ?? null;

    const patchInput = {
      cpuAlertsEnabled: interaction.options.getBoolean("cpu_alerts_enabled") ?? undefined,
      cpuWarningPercent: interaction.options.getInteger("cpu_warning_percent") ?? undefined,
      cpuCriticalPercent: interaction.options.getInteger("cpu_critical_percent") ?? undefined,
      cpuWarningRawPercent: interaction.options.getInteger("cpu_warning_raw_percent") ?? undefined,
      cpuCriticalRawPercent:
        interaction.options.getInteger("cpu_critical_raw_percent") ?? undefined,
      memoryAlertsEnabled: interaction.options.getBoolean("memory_alerts_enabled") ?? undefined,
      memoryWarningPercent: interaction.options.getInteger("memory_warning_percent") ?? undefined,
      memoryCriticalPercent: interaction.options.getInteger("memory_critical_percent") ?? undefined,
      memoryWarningMb: interaction.options.getInteger("memory_warning_mb") ?? undefined,
      memoryCriticalMb: interaction.options.getInteger("memory_critical_mb") ?? undefined,
      diskAlertsEnabled: interaction.options.getBoolean("disk_alerts_enabled") ?? undefined,
      diskWarningPercent: interaction.options.getInteger("disk_warning_percent") ?? undefined,
      diskCriticalPercent: interaction.options.getInteger("disk_critical_percent") ?? undefined,
      diskWarningMb: interaction.options.getInteger("disk_warning_mb") ?? undefined,
      diskCriticalMb: interaction.options.getInteger("disk_critical_mb") ?? undefined,
      consecutiveSamples: interaction.options.getInteger("consecutive_samples") ?? undefined,
      hysteresisPercent: interaction.options.getInteger("hysteresis_percent") ?? undefined,
      cooldownSeconds: interaction.options.getInteger("cooldown_seconds") ?? undefined,
    };

    const hasMutation = Object.values(patchInput).some((v) => v !== undefined);
    const requiredAction = hasMutation
      ? PERMISSION_ACTIONS.ALERTS_MANAGE
      : PERMISSION_ACTIONS.ALERTS_VIEW;

    let targetMapping: ServerMappingWithPanel | null = null;
    if (serverInput) {
      targetMapping = await this.resolveAuthorizedMapping(interaction, serverInput, requiredAction);
      if (!targetMapping) return;
    } else {
      const decision = await this.authService.authorize(context, requiredAction);
      if (!decision.allowed) {
        await this.auditUnauthorized(interaction, requiredAction, null, decision.reason);
        await safeReply(interaction, createErrorPayload(`Permission Denied: ${decision.reason}`));
        return;
      }
    }

    const scopeKey = targetMapping ? targetMapping.id : "guild";
    const existing = await this.prisma.alertConfig.findUnique({
      where: { guildId_scopeKey: { guildId: interaction.guildId, scopeKey } },
    });

    if (!hasMutation) {
      const effective = targetMapping
        ? await this.alertService.getEffectiveAlertConfig(interaction.guildId, targetMapping.id)
        : existing;

      if (!effective) {
        await safeReply(
          interaction,
          createInfoPayload(
            "No alert configuration exists yet. Run `/alerts setup` to configure an alert channel.",
            true,
          ),
        );
        return;
      }

      await safeReply(
        interaction,
        createInfoPayload(
          [
            `**Alert Threshold Settings — ${targetMapping ? sanitizeName(targetMapping.serverName) : "Guild Default"}**`,
            `**Status:** ${effective.enabled ? "Enabled" : "Disabled"} • **Channel:** ${effective.channelId ? `<#${effective.channelId}>` : "Not set"}`,
            `• **CPU (${effective.cpuAlertsEnabled ? "On" : "Off"}):** Warn **${effective.cpuWarningPercent}%** / Crit **${effective.cpuCriticalPercent}%**${effective.cpuWarningRawPercent ? ` (Unlimited raw fallback: ${effective.cpuWarningRawPercent}%/${effective.cpuCriticalRawPercent ?? effective.cpuWarningRawPercent}%)` : ""}`,
            `• **Memory (${effective.memoryAlertsEnabled ? "On" : "Off"}):** Warn **${effective.memoryWarningPercent}%** / Crit **${effective.memoryCriticalPercent}%**${effective.memoryWarningMb ? ` (Unlimited MiB fallback: ${effective.memoryWarningMb}/${effective.memoryCriticalMb ?? effective.memoryWarningMb})` : ""}`,
            `• **Disk (${effective.diskAlertsEnabled ? "On" : "Off"}):** Warn **${effective.diskWarningPercent}%** / Crit **${effective.diskCriticalPercent}%**${effective.diskWarningMb ? ` (Unlimited MiB fallback: ${effective.diskWarningMb}/${effective.diskCriticalMb ?? effective.diskWarningMb})` : ""}`,
            `• **Consecutive Samples:** ${effective.consecutiveSamples} • **Hysteresis:** ${effective.hysteresisPercent}% • **Cooldown:** ${effective.cooldownSeconds}s`,
          ].join("\n"),
          true,
        ),
      );
      return;
    }

    const combinedCheck = thresholdSettingsSchema.safeParse({
      ...patchInput,
      cpuWarningPercent: patchInput.cpuWarningPercent ?? existing?.cpuWarningPercent ?? 80,
      cpuCriticalPercent: patchInput.cpuCriticalPercent ?? existing?.cpuCriticalPercent ?? 95,
      memoryWarningPercent: patchInput.memoryWarningPercent ?? existing?.memoryWarningPercent ?? 80,
      memoryCriticalPercent:
        patchInput.memoryCriticalPercent ?? existing?.memoryCriticalPercent ?? 95,
      diskWarningPercent: patchInput.diskWarningPercent ?? existing?.diskWarningPercent ?? 85,
      diskCriticalPercent: patchInput.diskCriticalPercent ?? existing?.diskCriticalPercent ?? 95,
    });

    if (!combinedCheck.success) {
      await safeReply(
        interaction,
        createErrorPayload(
          combinedCheck.error.issues[0]?.message ?? "Threshold validation failed.",
        ),
      );
      return;
    }

    let intentId: string | null = null;
    try {
      const intent = await this.auditService.recordPendingIntent({
        guildId: interaction.guildId,
        actorId: interaction.user.id,
        action: "alerts.updated",
        targetServerId: targetMapping?.id ?? null,
        targetName: targetMapping?.serverName ?? "Guild Default",
        metadata: {
          scope: targetMapping ? "server" : "guild",
          cpuWarningPercent: combinedCheck.data.cpuWarningPercent,
          cpuCriticalPercent: combinedCheck.data.cpuCriticalPercent,
          memoryWarningPercent: combinedCheck.data.memoryWarningPercent,
          memoryCriticalPercent: combinedCheck.data.memoryCriticalPercent,
          diskWarningPercent: combinedCheck.data.diskWarningPercent,
          diskCriticalPercent: combinedCheck.data.diskCriticalPercent,
          consecutiveSamples: combinedCheck.data.consecutiveSamples,
          hysteresisPercent: combinedCheck.data.hysteresisPercent,
          cooldownSeconds: combinedCheck.data.cooldownSeconds,
        },
      });
      intentId = intent.id;

      const updateFields: Record<string, unknown> = { updatedBy: interaction.user.id };
      for (const [k, v] of Object.entries(patchInput)) {
        if (v !== undefined) {
          updateFields[k] = v;
        }
      }

      const saved = await this.prisma.alertConfig.upsert({
        where: { guildId_scopeKey: { guildId: interaction.guildId, scopeKey } },
        update: updateFields,
        create: {
          guildId: interaction.guildId,
          serverMappingId: targetMapping?.id ?? null,
          scopeKey,
          enabled: false,
          ...updateFields,
        },
      });

      await this.auditService.finalizeOutcome(intentId, interaction.guildId, {
        outcome: "CONFIRMED",
        metadata: {
          cpuWarningPercent: saved.cpuWarningPercent,
          cpuCriticalPercent: saved.cpuCriticalPercent,
          consecutiveSamples: saved.consecutiveSamples,
          cooldownSeconds: saved.cooldownSeconds,
        },
      });

      await safeReply(
        interaction,
        createInfoPayload(
          `Updated threshold settings for **${targetMapping ? sanitizeName(targetMapping.serverName) : "Guild Default"}**.\n• CPU: **${saved.cpuWarningPercent}% / ${saved.cpuCriticalPercent}%**\n• Memory: **${saved.memoryWarningPercent}% / ${saved.memoryCriticalPercent}%**\n• Disk: **${saved.diskWarningPercent}% / ${saved.diskCriticalPercent}%**\n• Samples: **${saved.consecutiveSamples}** • Hysteresis: **${saved.hysteresisPercent}%** • Cooldown: **${saved.cooldownSeconds}s**`,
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
            failureReason: "Failed updating alert thresholds",
          })
          .catch(() => {});
      }
      await safeReply(interaction, createErrorPayload("Could not update alert thresholds."));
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
        createErrorPayload("Alert commands can only be used inside a Discord server."),
      );
      return;
    }
    if (!isDatabaseConnected()) {
      await safeReply(
        interaction,
        createErrorPayload("Database Unavailable: Alert toggles require database connectivity."),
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
        PERMISSION_ACTIONS.ALERTS_MANAGE,
      );
      if (!targetMapping) return;
    } else {
      const decision = await this.authService.authorize(context, PERMISSION_ACTIONS.ALERTS_MANAGE);
      if (!decision.allowed) {
        await this.auditUnauthorized(
          interaction,
          PERMISSION_ACTIONS.ALERTS_MANAGE,
          null,
          decision.reason,
        );
        await safeReply(interaction, createErrorPayload(`Permission Denied: ${decision.reason}`));
        return;
      }
    }

    const scopeKey = targetMapping ? targetMapping.id : "guild";
    const [existing, guildDefault] = await Promise.all([
      this.prisma.alertConfig.findUnique({
        where: { guildId_scopeKey: { guildId: interaction.guildId, scopeKey } },
      }),
      targetMapping
        ? this.prisma.alertConfig.findUnique({
            where: { guildId_scopeKey: { guildId: interaction.guildId, scopeKey: "guild" } },
          })
        : Promise.resolve(null),
    ]);

    const resolvedChannel = existing?.channelId ?? guildDefault?.channelId ?? null;
    if (enabled && !resolvedChannel) {
      await safeReply(
        interaction,
        createErrorPayload(
          "Configure a destination channel with `/alerts setup` before enabling alerts.",
        ),
      );
      return;
    }

    if (enabled && resolvedChannel) {
      const check = await this.deliveryService.validateDestinationChannel({
        guildId: interaction.guildId,
        channelId: resolvedChannel,
        serverMappingId: targetMapping?.id ?? null,
      });
      if (!check.valid) {
        await safeReply(interaction, createErrorPayload(`Unsafe Alert Channel: ${check.reason}`));
        return;
      }
    }

    let intentId: string | null = null;
    try {
      const intent = await this.auditService.recordPendingIntent({
        guildId: interaction.guildId,
        actorId: interaction.user.id,
        action: enabled ? "alerts.enabled" : "alerts.disabled",
        targetServerId: targetMapping?.id ?? null,
        targetName: targetMapping?.serverName ?? "Guild Default",
        metadata: { enabled, scope: targetMapping ? "server" : "guild" },
      });
      intentId = intent.id;

      await this.prisma.alertConfig.upsert({
        where: { guildId_scopeKey: { guildId: interaction.guildId, scopeKey } },
        update: { enabled, updatedBy: interaction.user.id },
        create: {
          guildId: interaction.guildId,
          serverMappingId: targetMapping?.id ?? null,
          scopeKey,
          enabled,
          updatedBy: interaction.user.id,
        },
      });

      await this.auditService.finalizeOutcome(intentId, interaction.guildId, {
        outcome: "CONFIRMED",
        metadata: { enabled },
      });

      await safeReply(
        interaction,
        createInfoPayload(
          `Alerts for **${targetMapping ? sanitizeName(targetMapping.serverName) : "Guild Default"}** are now **${enabled ? "enabled" : "disabled"}**.`,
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
            failureReason: "Failed toggling alert status",
          })
          .catch(() => {});
      }
      await safeReply(interaction, createErrorPayload("Could not update alert status."));
    }
  }

  public async handleList(interaction: ChatInputCommandInteraction): Promise<void> {
    const context = extractAuthorizationContext(interaction);
    if (!interaction.guildId || !context) {
      await safeReply(
        interaction,
        createErrorPayload("Alert commands can only be used inside a Discord server."),
      );
      return;
    }
    if (!isDatabaseConnected()) {
      await safeReply(
        interaction,
        createErrorPayload("Database Unavailable: Alert listing requires database connectivity."),
      );
      return;
    }

    await safeDefer(interaction, { ephemeral: true });
    const decision = await this.authService.authorize(context, PERMISSION_ACTIONS.ALERTS_VIEW);
    if (!decision.allowed) {
      await this.auditUnauthorized(
        interaction,
        PERMISSION_ACTIONS.ALERTS_VIEW,
        null,
        decision.reason,
      );
      await safeReply(interaction, createErrorPayload(`Permission Denied: ${decision.reason}`));
      return;
    }

    const [configs, mappings] = await Promise.all([
      this.prisma.alertConfig.findMany({ where: { guildId: interaction.guildId } }),
      this.mappingService.listMappings(interaction.guildId),
    ]);

    const filterResult = await this.authService.filterAuthorizedServerIds(
      context,
      PERMISSION_ACTIONS.SERVER_VIEW,
      mappings.map((m) => m.id),
    );
    const mappingMap = new Map(mappings.map((m) => [m.id, m]));

    const visibleConfigs = configs.filter(
      (c) =>
        c.scopeKey === "guild" ||
        (c.serverMappingId && filterResult.authorizedServerIds.has(c.serverMappingId)),
    );

    if (visibleConfigs.length === 0) {
      await safeReply(
        interaction,
        createInfoPayload(
          "No alert configurations have been created yet. Use `/alerts setup` to get started.",
          true,
        ),
      );
      return;
    }

    const lines = visibleConfigs.slice(0, 20).map((cfg) => {
      const targetName =
        cfg.scopeKey === "guild"
          ? "Guild-wide Default"
          : sanitizeName(mappingMap.get(cfg.serverMappingId!)?.serverName ?? "Server Override", 50);
      const chan = cfg.channelId ? `<#${cfg.channelId}>` : "Inherited/Unset";
      const status = cfg.enabled ? "🟢 Enabled" : "⚫ Disabled";
      return `• **${targetName}** — ${status} • Channel: ${chan} • Mentions: ${cfg.mentionRoleIds.length}`;
    });

    await safeReply(
      interaction,
      createInfoPayload(
        `**Alert Configurations (${visibleConfigs.length})**\n${lines.join("\n")}`,
        true,
      ),
    );
  }

  public async handleTest(interaction: ChatInputCommandInteraction): Promise<void> {
    const context = extractAuthorizationContext(interaction);
    if (!interaction.guildId || !context) {
      await safeReply(
        interaction,
        createErrorPayload("Alert commands can only be used inside a Discord server."),
      );
      return;
    }
    if (!isDatabaseConnected()) {
      await safeReply(
        interaction,
        createErrorPayload("Database Unavailable: Alert testing requires database connectivity."),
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
        PERMISSION_ACTIONS.ALERTS_MANAGE,
      );
      if (!targetMapping) return;
    } else {
      const decision = await this.authService.authorize(context, PERMISSION_ACTIONS.ALERTS_MANAGE);
      if (!decision.allowed) {
        await this.auditUnauthorized(
          interaction,
          PERMISSION_ACTIONS.ALERTS_MANAGE,
          null,
          decision.reason,
        );
        await safeReply(interaction, createErrorPayload(`Permission Denied: ${decision.reason}`));
        return;
      }
    }

    const effective = targetMapping
      ? await this.alertService.getEffectiveAlertConfig(interaction.guildId, targetMapping.id)
      : await this.prisma.alertConfig.findUnique({
          where: { guildId_scopeKey: { guildId: interaction.guildId, scopeKey: "guild" } },
        });

    if (!effective?.channelId) {
      await safeReply(
        interaction,
        createErrorPayload(
          "Configure a destination channel with `/alerts setup` before testing alerts.",
        ),
      );
      return;
    }

    let intentId: string | null = null;
    try {
      const intent = await this.auditService.recordPendingIntent({
        guildId: interaction.guildId,
        actorId: interaction.user.id,
        action: "alerts.tested",
        targetServerId: targetMapping?.id ?? null,
        targetName: targetMapping?.serverName ?? "Guild Default",
        metadata: { channelId: effective.channelId, testAlert: true },
      });
      intentId = intent.id;

      const result = await this.alertService.sendTestAlert({
        guildId: interaction.guildId,
        channelId: effective.channelId,
        serverMappingId: targetMapping?.id ?? null,
        serverName: targetMapping?.serverName ?? null,
        mentionRoleIds: effective.mentionRoleIds,
        actorUserId: interaction.user.id,
      });

      await this.auditService.finalizeOutcome(intentId, interaction.guildId, {
        outcome: result.delivered ? "CONFIRMED" : "FAILED",
        failureReason: result.reason,
        metadata: {
          channelId: effective.channelId,
          mentionRoleCount: result.authorizedMentionRoleIds?.length ?? 0,
        },
      });

      if (!result.delivered) {
        await safeReply(
          interaction,
          createErrorPayload(
            result.reason ?? "Could not deliver test alert to the configured channel.",
          ),
        );
        return;
      }

      await safeReply(
        interaction,
        createInfoPayload(
          `Successfully sent a test alert to <#${effective.channelId}> (${result.authorizedMentionRoleIds?.length ?? 0} authorized role mention(s) applied).`,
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
            failureReason: "Unexpected error during alert test delivery",
          })
          .catch(() => {});
      }
      await safeReply(interaction, createErrorPayload("Unexpected failure sending test alert."));
    }
  }

  public async handleAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    const context = extractAuthorizationContext(interaction);
    if (!interaction.guildId || !context || !isDatabaseConnected()) {
      await interaction.respond([]);
      return;
    }

    const viewDecision = await this.authService.authorize(context, PERMISSION_ACTIONS.ALERTS_VIEW);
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

export const alertWorkflowService = new AlertWorkflowService();
