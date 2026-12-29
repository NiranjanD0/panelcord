import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  PermissionFlagsBits,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
} from "discord.js";
import { z } from "zod";
import { AuthorizationService, sharedAuthService } from "./authorizationService.js";
import {
  AUDIT_OUTCOMES,
  AuditConfigurationError,
  AuditService,
  DEFAULT_AUDIT_PAGE_SIZE,
  MAX_MAX_EVENTS,
  MAX_RETENTION_DAYS,
  MIN_MAX_EVENTS,
  MIN_RETENTION_DAYS,
  sanitizeAuditText,
  sharedAuditService,
  type AuditEventRecord,
  type AuditListPage,
  type AuditOutcome,
} from "./auditService.js";
import { ServerMappingService } from "./serverMappingService.js";
import { PERMISSION_ACTIONS } from "./permissions/types.js";
import {
  createErrorPayload,
  createInfoPayload,
  safeDefer,
  safeDeferUpdate,
  safeReply,
  safeUpdate,
  type RespondingInteraction,
} from "../interactions/responses.js";
import { interactionDispatcher, type InteractionDispatcher } from "../interactions/dispatcher.js";
import {
  BoundedKeyedSessionStore,
  type ExpirableGuildSession,
} from "../utils/boundedSessionStore.js";
import { logger } from "../utils/logger.js";

const KNOWN_AUDIT_ACTIONS: readonly string[] = [
  "panel.connect",
  "panel.disconnect",
  "server.link",
  "server.unlink",
  "server.power.start",
  "server.power.stop",
  "server.power.restart",
  "server.power.kill",
  "permissions.setup",
  "permissions.grant",
  "permissions.revoke",
  "permissions.reset",
  "audit.channel.update",
  "audit.retention.update",
  "dashboard.create",
  "dashboard.remove",
  "dashboard.settings.update",
  "dashboard.server.select",
  "dashboard.redacted",
  "authorization.denied",
];

const retentionSchema = z.object({
  days: z.number().int().min(MIN_RETENTION_DAYS).max(MAX_RETENTION_DAYS),
  maxEvents: z.number().int().min(MIN_MAX_EVENTS).max(MAX_MAX_EVENTS).optional(),
});

interface AuditListSession extends ExpirableGuildSession {
  kind: "audit_list";
  actorFilter?: string;
  serverFilter?: string;
  actionFilter?: string;
  outcomeFilter?: AuditOutcome;
  page: number;
}

export interface AuditWorkflowServiceOptions {
  authService?: AuthorizationService;
  auditService?: AuditService;
  mappingService?: ServerMappingService;
  dispatcher?: InteractionDispatcher;
}

function errorPayload(title: string, body: string) {
  return createErrorPayload(`**${title}**\n${body}`, true);
}

function infoPayload(title: string, lines: string | string[]) {
  const body = Array.isArray(lines) ? lines.join("\n") : lines;
  return createInfoPayload(`**${title}**\n${body}`, true);
}

function buildAuditListPayload(
  session: AuditListSession,
  result: AuditListPage,
  sessionId: string,
) {
  const filterTags: string[] = [];
  if (session.actorFilter) filterTags.push(`User: <@${session.actorFilter}>`);
  if (session.serverFilter) filterTags.push(`Server ID: \`${session.serverFilter}\``);
  if (session.actionFilter) filterTags.push(`Action: \`${session.actionFilter}\``);
  if (session.outcomeFilter) filterTags.push(`Outcome: \`${session.outcomeFilter}\``);

  const lines = result.events.map((event: AuditEventRecord) => {
    const ts = `<t:${Math.floor(event.createdAt.getTime() / 1000)}:R>`;
    const target = event.targetName ? ` -> **${sanitizeAuditText(event.targetName, 50)}**` : "";
    const reason = event.failureReason ? ` — _${sanitizeAuditText(event.failureReason, 100)}_` : "";
    return `• \`${event.outcome}\` **${event.action}**${target} by <@${event.actorId}> (${ts})${reason}`;
  });

  const description = [
    filterTags.length > 0 ? `**Filters:** ${filterTags.join(" | ")}` : "**Filters:** All events",
    "",
    lines.length > 0 ? lines.join("\n") : "No audit events match this filter.",
  ].join("\n");

  const embed = new EmbedBuilder()
    .setTitle("PanelCord Audit Log")
    .setColor(0x5865f2)
    .setDescription(description.slice(0, 4000))
    .setFooter({
      text: `Page ${result.page} of ${result.totalPages} • ${result.totalCount} matching event(s)`,
    });

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`audit:page:${sessionId}:prev`)
      .setLabel("Previous")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(result.page <= 1),
    new ButtonBuilder()
      .setCustomId(`audit:page:${sessionId}:next`)
      .setLabel("Next")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(result.page >= result.totalPages),
  );

  return {
    embeds: [embed],
    components: [row],
    allowedMentions: { parse: [] as [] },
  };
}

export class AuditWorkflowService {
  private readonly authService: AuthorizationService;
  private readonly auditService: AuditService;
  private readonly mappingService: ServerMappingService;
  private readonly sessions = new BoundedKeyedSessionStore<AuditListSession>();

  constructor(options?: AuditWorkflowServiceOptions) {
    this.authService = options?.authService ?? sharedAuthService;
    this.auditService = options?.auditService ?? sharedAuditService;
    this.mappingService = options?.mappingService ?? new ServerMappingService();
  }

  private async authorizeOrDeny(
    interaction: ChatInputCommandInteraction | ButtonInteraction,
    action: string,
    auditAction: string,
  ): Promise<{ allowed: true; guildId: string; userId: string } | { allowed: false }> {
    const decision = await this.authService.authorizeInteraction(interaction, action);
    if (!decision.allowed || !interaction.guildId) {
      if (interaction.guildId && interaction.user?.id) {
        await this.auditService.recordEvent({
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: "authorization.denied",
          outcome: "REJECTED",
          failureReason: decision.reason,
          metadata: {
            requestedAction: auditAction,
            source: decision.source,
          },
          deliverToChannel: false,
        });
      }

      await safeReply(
        interaction as unknown as RespondingInteraction,
        errorPayload("Permission Denied", decision.reason),
      );
      return { allowed: false };
    }

    return {
      allowed: true,
      guildId: interaction.guildId,
      userId: interaction.user.id,
    };
  }

  public async handleCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const subcommand = interaction.options.getSubcommand();
    switch (subcommand) {
      case "list":
        await this.handleListCommand(interaction);
        return;
      case "settings":
        await this.handleSettingsCommand(interaction);
        return;
      case "channel":
        await this.handleChannelCommand(interaction);
        return;
      case "retention":
        await this.handleRetentionCommand(interaction);
        return;
      default:
        await safeReply(
          interaction as unknown as RespondingInteraction,
          errorPayload("Unknown Subcommand", "This audit subcommand is not supported."),
        );
    }
  }

  public async handleAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    try {
      const decision = await this.authService.authorizeInteraction(
        interaction,
        PERMISSION_ACTIONS.AUDIT_VIEW,
      );
      if (!decision.allowed || !interaction.guildId) {
        await interaction.respond([]);
        return;
      }

      const focused = interaction.options.getFocused(true);
      const query = focused.value.trim().toLowerCase();

      if (focused.name === "action") {
        const matches = KNOWN_AUDIT_ACTIONS.filter(
          (act) => !query || act.toLowerCase().includes(query),
        )
          .slice(0, 25)
          .map((act) => ({ name: act, value: act }));
        await interaction.respond(matches);
        return;
      }

      if (focused.name === "server") {
        const mappings = await this.mappingService.searchMappings(interaction.guildId, query, {
          limit: 25,
        });
        await interaction.respond(
          mappings.map((m) => ({
            name: `${m.serverName} (${m.pterodactylServerId}) [${m.panelName}]`.slice(0, 100),
            value: m.id,
          })),
        );
        return;
      }

      await interaction.respond([]);
    } catch {
      await interaction.respond([]).catch(() => {});
    }
  }

  private async handleListCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const auth = await this.authorizeOrDeny(
      interaction,
      PERMISSION_ACTIONS.AUDIT_VIEW,
      "audit.list",
    );
    if (!auth.allowed) return;

    await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });

    const actorUser = interaction.options.getUser("user");
    const rawServerInput = interaction.options.getString("server")?.trim();
    const rawAction = interaction.options.getString("action")?.trim();
    const rawOutcome = interaction.options.getString("outcome")?.trim();

    let serverFilter: string | undefined;
    if (rawServerInput) {
      try {
        const mapping = await this.mappingService.resolveMapping(auth.guildId, rawServerInput);
        serverFilter = mapping.id;
      } catch {
        serverFilter = rawServerInput;
      }
    }

    const outcomeFilter =
      rawOutcome && AUDIT_OUTCOMES.includes(rawOutcome as AuditOutcome)
        ? (rawOutcome as AuditOutcome)
        : undefined;

    try {
      const page = await this.auditService.listEvents({
        guildId: auth.guildId,
        actorId: actorUser?.id,
        serverId: serverFilter,
        action: rawAction || undefined,
        outcome: outcomeFilter,
        page: 1,
        pageSize: DEFAULT_AUDIT_PAGE_SIZE,
      });

      const sessionData = {
        kind: "audit_list" as const,
        userId: auth.userId,
        guildId: auth.guildId,
        actorFilter: actorUser?.id,
        serverFilter,
        actionFilter: rawAction || undefined,
        outcomeFilter,
        page: page.page,
      };
      const sessionId = this.sessions.create(sessionData);

      await safeReply(interaction as unknown as RespondingInteraction, {
        ...buildAuditListPayload({ ...sessionData, expiresAt: 0 }, page, sessionId),
        ephemeral: true,
      });
    } catch (error) {
      logger.error({ guildId: auth.guildId, err: error }, "Failed to load audit events.");
      await safeReply(
        interaction as unknown as RespondingInteraction,
        errorPayload(
          "Database Unavailable",
          "Could not load persistent audit events right now. Please try again later.",
        ),
      );
    }
  }

  public async handlePageButton(
    interaction: ButtonInteraction,
    sessionId: string,
    direction: "prev" | "next",
  ): Promise<void> {
    const auth = await this.authorizeOrDeny(
      interaction,
      PERMISSION_ACTIONS.AUDIT_VIEW,
      "audit.list.page",
    );
    if (!auth.allowed) return;

    const lookup = this.sessions.getForInteraction(
      sessionId,
      "audit_list",
      auth.userId,
      auth.guildId,
    );
    if (lookup.status === "unauthorized") {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        errorPayload(
          "Session Unauthorized",
          "Only the user who opened this audit view can change pages.",
        ),
      );
      return;
    }
    if (lookup.status !== "ok") {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        errorPayload(
          "Session Expired",
          "This audit list session has expired. Run `/audit list` again.",
        ),
      );
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    const targetPage =
      direction === "next" ? lookup.session.page + 1 : Math.max(1, lookup.session.page - 1);

    try {
      const result = await this.auditService.listEvents({
        guildId: auth.guildId,
        actorId: lookup.session.actorFilter,
        serverId: lookup.session.serverFilter,
        action: lookup.session.actionFilter,
        outcome: lookup.session.outcomeFilter,
        page: targetPage,
        pageSize: DEFAULT_AUDIT_PAGE_SIZE,
      });

      lookup.session.page = result.page;
      await safeUpdate(
        interaction as unknown as RespondingInteraction,
        buildAuditListPayload(lookup.session, result, sessionId),
      );
    } catch (error) {
      logger.error({ guildId: auth.guildId, err: error }, "Failed to paginate audit events.");
      await safeReply(
        interaction as unknown as RespondingInteraction,
        errorPayload(
          "Database Unavailable",
          "Could not load the requested audit log page right now.",
        ),
      );
    }
  }

  private async handleSettingsCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const auth = await this.authorizeOrDeny(
      interaction,
      PERMISSION_ACTIONS.AUDIT_VIEW,
      "audit.settings",
    );
    if (!auth.allowed) return;

    await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });

    try {
      const config = await this.auditService.getConfig(auth.guildId);
      const channelText = config.channelId ? `<#${config.channelId}>` : "Disabled (database only)";
      const updatedBy = config.updatedBy ? `<@${config.updatedBy}>` : "Default policy";

      await safeReply(interaction as unknown as RespondingInteraction, {
        ...infoPayload("Audit Configuration", [
          `**Delivery Channel:** ${channelText}`,
          `**Retention Window:** ${config.retentionDays} day(s)`,
          `**Maximum Stored Events:** ${config.maxEvents}`,
          `**Last Updated By:** ${updatedBy}`,
          "",
          "All sensitive audit events are stored persistently in PostgreSQL even if Discord channel delivery is disabled or fails.",
        ]),
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      logger.error({ guildId: auth.guildId, err: error }, "Failed to load audit configuration.");
      await safeReply(
        interaction as unknown as RespondingInteraction,
        errorPayload(
          "Database Unavailable",
          "Could not read audit settings right now. Please try again later.",
        ),
      );
    }
  }

  private async handleChannelCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const auth = await this.authorizeOrDeny(
      interaction,
      PERMISSION_ACTIONS.AUDIT_MANAGE,
      "audit.channel.update",
    );
    if (!auth.allowed) return;

    await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });

    const channel = interaction.options.getChannel("channel");
    if (!channel) {
      try {
        await this.auditService.updateChannel({
          guildId: auth.guildId,
          actorId: auth.userId,
          channelId: null,
        });
        await safeReply(
          interaction as unknown as RespondingInteraction,
          infoPayload("Audit Channel Disabled", [
            "Discord channel notifications have been disabled.",
            "Persistent audit logging in the database remains active.",
          ]),
        );
      } catch (error) {
        logger.error({ guildId: auth.guildId, err: error }, "Failed to disable audit channel.");
        await safeReply(
          interaction as unknown as RespondingInteraction,
          errorPayload("Update Failed", "Could not update audit channel settings."),
        );
      }
      return;
    }

    const channelGuildId = "guildId" in channel ? channel.guildId : undefined;
    if (channelGuildId !== auth.guildId) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        errorPayload("Invalid Channel", "The audit channel must belong to this Discord guild."),
      );
      return;
    }

    if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        errorPayload(
          "Unsupported Channel Type",
          "Please select a standard server text or announcement channel for audit notifications.",
        ),
      );
      return;
    }

    const me = interaction.guild?.members?.me;
    if (me && "permissionsFor" in channel && typeof channel.permissionsFor === "function") {
      const perms = channel.permissionsFor(me);
      if (
        !perms?.has(PermissionFlagsBits.ViewChannel) ||
        !perms?.has(PermissionFlagsBits.SendMessages) ||
        !perms?.has(PermissionFlagsBits.EmbedLinks)
      ) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          errorPayload(
            "Missing Channel Permissions",
            `PanelCord needs **View Channel**, **Send Messages**, and **Embed Links** permissions in <#${channel.id}>.`,
          ),
        );
        return;
      }
    }

    try {
      await this.auditService.updateChannel({
        guildId: auth.guildId,
        actorId: auth.userId,
        channelId: channel.id,
      });

      await safeReply(
        interaction as unknown as RespondingInteraction,
        infoPayload("Audit Channel Updated", [
          `Audit notifications will now be posted to <#${channel.id}>.`,
          "Persistent database logging remains active regardless of channel delivery status.",
        ]),
      );
    } catch (error) {
      logger.error({ guildId: auth.guildId, err: error }, "Failed to update audit channel.");
      await safeReply(
        interaction as unknown as RespondingInteraction,
        errorPayload("Update Failed", "Could not save the selected audit channel."),
      );
    }
  }

  private async handleRetentionCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const auth = await this.authorizeOrDeny(
      interaction,
      PERMISSION_ACTIONS.AUDIT_MANAGE,
      "audit.retention.update",
    );
    if (!auth.allowed) return;

    const rawDays = interaction.options.getInteger("days", true);
    const rawMaxEvents = interaction.options.getInteger("max_events") ?? undefined;
    const parsed = retentionSchema.safeParse({ days: rawDays, maxEvents: rawMaxEvents });
    if (!parsed.success) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        errorPayload(
          "Invalid Retention Bounds",
          `Retention days must be ${MIN_RETENTION_DAYS}–${MAX_RETENTION_DAYS}, and max events must be ${MIN_MAX_EVENTS}–${MAX_MAX_EVENTS}.`,
        ),
      );
      return;
    }

    await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });

    try {
      const { config, prunedCount } = await this.auditService.updateRetention({
        guildId: auth.guildId,
        actorId: auth.userId,
        retentionDays: parsed.data.days,
        maxEvents: parsed.data.maxEvents,
      });

      await safeReply(
        interaction as unknown as RespondingInteraction,
        infoPayload("Audit Retention Updated", [
          `**Retention Window:** ${config.retentionDays} day(s)`,
          `**Maximum Events:** ${config.maxEvents}`,
          `**Expired/Overflow Events Pruned:** ${prunedCount}`,
        ]),
      );
    } catch (error) {
      const message =
        error instanceof AuditConfigurationError
          ? error.userMessage
          : "Could not update audit retention settings right now.";
      await safeReply(
        interaction as unknown as RespondingInteraction,
        errorPayload("Update Failed", message),
      );
    }
  }
}

export const auditWorkflowService = new AuditWorkflowService();

let registeredAuditHandlers = false;

export function registerAuditInteractions(
  dispatcher: InteractionDispatcher = interactionDispatcher,
  service: AuditWorkflowService = auditWorkflowService,
): void {
  if (registeredAuditHandlers && dispatcher === interactionDispatcher) {
    return;
  }

  dispatcher.registerButton({
    customId: /^audit:page:(?<sessionId>[a-f0-9]+):(?<direction>prev|next)$/,
    execute: async (interaction, params) => {
      const sessionId = params?.sessionId ?? "";
      const direction = params?.direction === "next" ? "next" : "prev";
      await service.handlePageButton(interaction, sessionId, direction);
    },
  });

  if (dispatcher === interactionDispatcher) {
    registeredAuditHandlers = true;
  }
}

registerAuditInteractions();
