import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  RoleSelectMenuBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type RoleSelectMenuInteraction,
  type StringSelectMenuInteraction,
} from "discord.js";
import { z } from "zod";
import {
  AuthorizationService,
  extractAuthorizationContext,
  sharedAuthService,
} from "./authorizationService.js";
import {
  AuditPersistenceError,
  AuditService,
  sharedAuditService,
  type AuditOutcome,
} from "./auditService.js";
import { PERMISSION_ACTIONS, type PermissionAction } from "./permissions/types.js";
import {
  DashboardConfigurationError,
  DashboardNotFoundError,
  DashboardService,
  DuplicateDashboardNameError,
  sharedDashboardService,
  type DashboardRecord,
} from "./dashboardService.js";
import { ServerMappingService, type ServerMappingWithPanel } from "./serverMappingService.js";
import { ServerPowerService, serverPowerService } from "./serverPowerService.js";
import {
  PanelConnectionNotFoundError,
  PterodactylError,
  ServerMappingNotFoundError,
} from "./pterodactyl/errors/index.js";
import type { PowerSignal } from "./pterodactyl/types/index.js";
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

const PICKER_PAGE_SIZE = 25;

const setupDashboardSchema = z.object({
  name: z
    .string({ error: "Dashboard name is required." })
    .trim()
    .min(1, "Dashboard name cannot be empty.")
    .max(64, "Dashboard name must be at most 64 characters.")
    .regex(
      /^[a-zA-Z0-9_\-\s]+$/,
      "Dashboard name can only contain letters, numbers, hyphens, underscores, and spaces.",
    ),
});

interface KillConfirmSession extends ExpirableGuildSession {
  kind: "dash_kill";
  dashboardId: string;
  serverMappingId: string;
  serverName: string;
}

interface RemoveConfirmSession extends ExpirableGuildSession {
  kind: "dash_remove";
  dashboardId: string;
  dashboardName: string;
  createdChannel: boolean;
  deleteCreatedChannel: boolean;
}

interface ServerSwitchSession extends ExpirableGuildSession {
  kind: "dash_pick";
  dashboardId: string;
  candidates: ServerMappingWithPanel[];
  page: number;
}

interface SettingsEditSession extends ExpirableGuildSession {
  kind: "dash_settings";
  dashboardId: string;
}

type DashboardWorkflowSession =
  KillConfirmSession | RemoveConfirmSession | ServerSwitchSession | SettingsEditSession;

export interface DashboardWorkflowServiceOptions {
  dashboardService?: DashboardService;
  authService?: AuthorizationService;
  auditService?: AuditService;
  mappingService?: ServerMappingService;
  powerService?: ServerPowerService;
}

function powerSignalToAction(signal: PowerSignal): PermissionAction {
  switch (signal) {
    case "start":
      return PERMISSION_ACTIONS.SERVER_POWER_START;
    case "stop":
      return PERMISSION_ACTIONS.SERVER_POWER_STOP;
    case "restart":
      return PERMISSION_ACTIONS.SERVER_POWER_RESTART;
    case "kill":
      return PERMISSION_ACTIONS.SERVER_POWER_KILL;
  }
}

export class DashboardWorkflowService {
  private readonly dashboardService: DashboardService;
  private readonly authService: AuthorizationService;
  private readonly auditService: AuditService;
  private readonly mappingService: ServerMappingService;
  private readonly powerService: ServerPowerService;
  private readonly sessions = new BoundedKeyedSessionStore<DashboardWorkflowSession>();

  constructor(options?: DashboardWorkflowServiceOptions) {
    this.dashboardService = options?.dashboardService ?? sharedDashboardService;
    this.authService = options?.authService ?? sharedAuthService;
    this.auditService = options?.auditService ?? sharedAuditService;
    this.mappingService = options?.mappingService ?? new ServerMappingService();
    this.powerService =
      options?.powerService ??
      (!options?.mappingService
        ? serverPowerService
        : new ServerPowerService({
            mappingService: this.mappingService,
          }));
  }

  private async authorizeAction(
    interaction:
      | ChatInputCommandInteraction
      | ButtonInteraction
      | StringSelectMenuInteraction
      | RoleSelectMenuInteraction,
    action: PermissionAction,
    serverMappingId?: string | null,
    requestedAuditName?: string,
  ): Promise<{ allowed: true; guildId: string; userId: string } | { allowed: false }> {
    const context = extractAuthorizationContext(interaction, serverMappingId ?? null);
    const decision = await this.authService.authorize(context, action);

    if (!decision.allowed || !context) {
      if (interaction.guildId && interaction.user?.id) {
        await this.auditService.recordEvent({
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: "authorization.denied",
          outcome: "REJECTED",
          targetServerId: serverMappingId ?? null,
          failureReason: decision.reason,
          metadata: {
            requestedAction: requestedAuditName ?? action,
            source: decision.source,
          },
          deliverToChannel: false,
        });
      }

      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload(decision.reason, true),
      );
      return { allowed: false };
    }

    return {
      allowed: true,
      guildId: context.guildId,
      userId: context.userId,
    };
  }

  public async handleCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const subcommand = interaction.options.getSubcommand(false);
    switch (subcommand) {
      case "setup":
        await this.handleSetupCommand(interaction);
        return;
      case "list":
        await this.handleListCommand(interaction);
        return;
      case "refresh":
        await this.handleRefreshCommand(interaction);
        return;
      case "settings":
        await this.handleSettingsCommand(interaction);
        return;
      case "remove":
        await this.handleRemoveCommand(interaction);
        return;
      default:
        await safeReply(
          interaction as unknown as RespondingInteraction,
          createErrorPayload("Unknown dashboard subcommand.", true),
        );
    }
  }

  public async handleAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    const context = extractAuthorizationContext(interaction);
    if (!context) {
      await interaction.respond([]).catch(() => {});
      return;
    }

    const subcommand =
      typeof interaction.options.getSubcommand === "function"
        ? interaction.options.getSubcommand(false)
        : null;
    const focused = interaction.options.getFocused(true);

    try {
      if (focused.name === "server") {
        const action =
          subcommand === "setup" || subcommand === "settings"
            ? PERMISSION_ACTIONS.DASHBOARD_MANAGE
            : PERMISSION_ACTIONS.SERVER_VIEW;
        const mayAccess = await this.authService.mayAccessAnyServerInGuild(context, action);
        if (!mayAccess) {
          await interaction.respond([]);
          return;
        }
        const matches = await this.mappingService.searchMappings(context.guildId, focused.value, {
          limit: 50,
        });
        const access = await this.authService.filterAuthorizedServerIds(
          context,
          PERMISSION_ACTIONS.SERVER_VIEW,
          matches.map((m) => m.id),
        );
        const visible = matches
          .filter((m) => access.authorizedServerIds.has(m.id))
          .slice(0, 25)
          .map((m) => ({
            name: `${m.serverName} [${m.pterodactylServerId}] • ${m.panelName}`.slice(0, 100),
            value: m.id,
          }));
        await interaction.respond(visible);
        return;
      }

      if (focused.name === "dashboard") {
        const requiredAction =
          subcommand === "remove"
            ? PERMISSION_ACTIONS.DASHBOARD_MANAGE
            : subcommand === "refresh"
              ? PERMISSION_ACTIONS.DASHBOARD_REFRESH
              : PERMISSION_ACTIONS.DASHBOARD_VIEW;

        const mayAccessAny = await this.authService.mayAccessAnyServerInGuild(
          context,
          requiredAction,
        );
        if (!mayAccessAny) {
          await interaction.respond([]);
          return;
        }

        const dashboards = await this.dashboardService.searchDashboards(
          context.guildId,
          focused.value,
          50,
        );
        const serverIds = dashboards
          .map((d) => d.serverMappingId)
          .filter((id): id is string => Boolean(id));
        const [dashAccess, serverAccess] = await Promise.all([
          this.authService.filterAuthorizedServerIds(context, requiredAction, serverIds),
          this.authService.filterAuthorizedServerIds(
            context,
            PERMISSION_ACTIONS.SERVER_VIEW,
            serverIds,
          ),
        ]);
        const choices = dashboards
          .filter((d) =>
            d.serverMappingId
              ? dashAccess.authorizedServerIds.has(d.serverMappingId) &&
                serverAccess.authorizedServerIds.has(d.serverMappingId)
              : dashAccess.hasGuildWideAccess,
          )
          .slice(0, 25)
          .map((d) => ({
            name: `${d.name} [${d.status}]`.slice(0, 100),
            value: d.id,
          }));
        await interaction.respond(choices);
        return;
      }

      await interaction.respond([]);
    } catch {
      await interaction.respond([]).catch(() => {});
    }
  }

  private async handleSetupCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const auth = await this.authorizeAction(interaction, PERMISSION_ACTIONS.DASHBOARD_MANAGE);
    if (!auth.allowed) return;

    const rawName = interaction.options.getString("name", true);
    const parsedName = setupDashboardSchema.safeParse({ name: rawName });
    if (!parsedName.success) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload(parsedName.error.issues[0]?.message ?? "Invalid dashboard name.", true),
      );
      return;
    }

    const serverQuery = interaction.options.getString("server", true);
    const audienceRole = interaction.options.getRole("audience_role", true);
    const channel = interaction.options.getChannel("channel");
    const newChannelName = interaction.options.getString("channel_name");
    const allowServerSelection = interaction.options.getBoolean("allow_server_selection") ?? false;

    await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });

    try {
      const mapping = await this.mappingService.resolveMapping(auth.guildId, serverQuery);

      if (
        channel &&
        channel.type !== ChannelType.GuildText &&
        channel.type !== ChannelType.GuildAnnouncement
      ) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          createErrorPayload(
            "Please select a standard Discord text or announcement channel for the dashboard.",
            true,
          ),
        );
        return;
      }

      const created = await this.dashboardService.createDashboard({
        guildId: auth.guildId,
        actorId: auth.userId,
        name: parsedName.data.name,
        serverMappingId: mapping.id,
        allowedRoleIds: [audienceRole.id],
        allowServerSelection,
        channelMode: channel ? "existing_channel" : "create_channel",
        existingChannelId: channel?.id ?? null,
        newChannelName,
      });

      await safeReply(interaction as unknown as RespondingInteraction, {
        ...createInfoPayload(
          [
            `**Dashboard Created:** ${created.name}`,
            `**Channel:** <#${created.channelId}> (${created.createdChannel ? "Created private channel" : "Existing private channel"})`,
            `**Server:** ${mapping.serverName} (\`${mapping.pterodactylServerId}\`)`,
            `**Authorized Role:** <@&${audienceRole.id}>`,
            `**Server Switching:** ${created.allowServerSelection ? "Enabled" : "Disabled"}`,
            "",
            "Use `/dashboard settings` to grant additional audience roles or adjust dashboard options.",
          ].join("\n"),
          true,
        ),
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload(this.formatSafeError(error, "create dashboard"), true),
      );
    }
  }

  private async handleListCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const context = extractAuthorizationContext(interaction);
    if (!context) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload("This command can only be used inside a Discord server.", true),
      );
      return;
    }

    await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });

    try {
      const dashboards = await this.dashboardService.listDashboards(context.guildId);
      const serverIds = dashboards
        .map((d) => d.serverMappingId)
        .filter((id): id is string => Boolean(id));

      const [access, serverAccess] = await Promise.all([
        this.authService.filterAuthorizedServerIds(
          context,
          PERMISSION_ACTIONS.DASHBOARD_VIEW,
          serverIds,
        ),
        this.authService.filterAuthorizedServerIds(
          context,
          PERMISSION_ACTIONS.SERVER_VIEW,
          serverIds,
        ),
      ]);

      const visible = dashboards.filter((d) =>
        d.serverMappingId
          ? access.authorizedServerIds.has(d.serverMappingId) &&
            serverAccess.authorizedServerIds.has(d.serverMappingId)
          : access.hasGuildWideAccess,
      );

      if (!access.hasAnyAccess || (dashboards.length > 0 && visible.length === 0)) {
        const decision = await this.authService.authorize(
          context,
          PERMISSION_ACTIONS.DASHBOARD_VIEW,
        );
        await this.auditService.recordEvent({
          guildId: context.guildId,
          actorId: context.userId,
          action: "authorization.denied",
          outcome: "REJECTED",
          failureReason: decision.reason,
          metadata: { requestedAction: PERMISSION_ACTIONS.DASHBOARD_VIEW, source: decision.source },
          deliverToChannel: false,
        });
        await safeReply(
          interaction as unknown as RespondingInteraction,
          createErrorPayload(
            visible.length === 0 && dashboards.length > 0
              ? "You do not have permission to view any dashboards in this server."
              : decision.reason,
            true,
          ),
        );
        return;
      }

      if (visible.length === 0) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          createInfoPayload(
            access.hasGuildWideAccess
              ? "No dashboards are configured yet. Use `/dashboard setup` to create one."
              : "You do not have permission to view any dashboards in this server.",
            true,
          ),
        );
        return;
      }

      const mappings = await this.mappingService.listMappings(context.guildId);
      const mapById = new Map(mappings.map((m) => [m.id, m]));

      const embed = new EmbedBuilder()
        .setTitle(`Configured Dashboards (${visible.length})`)
        .setColor(0x5865f2)
        .setTimestamp();

      for (const dash of visible.slice(0, 25)) {
        const mapping = dash.serverMappingId ? mapById.get(dash.serverMappingId) : undefined;
        const srvLabel = mapping
          ? `${mapping.serverName} (\`${mapping.pterodactylServerId}\`)`
          : "Unlinked / Unavailable";
        const refreshed = dash.lastRefreshedAt
          ? `<t:${Math.floor(dash.lastRefreshedAt.getTime() / 1000)}:R>`
          : "Never";

        embed.addFields({
          name: `${dash.name} [${dash.status}]`,
          value: [
            `• **Channel:** <#${dash.channelId}>`,
            `• **Server:** ${srvLabel}`,
            `• **Last Refreshed:** ${refreshed}`,
          ].join("\n"),
          inline: false,
        });
      }

      await safeReply(interaction as unknown as RespondingInteraction, {
        embeds: [embed],
        ephemeral: true,
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload(this.formatSafeError(error, "list dashboards"), true),
      );
    }
  }

  private async handleRefreshCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.guildId || !interaction.user?.id) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload("This command can only be used inside a Discord server.", true),
      );
      return;
    }

    const query = interaction.options.getString("dashboard", true);

    try {
      const dash = await this.dashboardService.getDashboard(interaction.guildId, query);
      const auth = await this.authorizeAction(
        interaction,
        PERMISSION_ACTIONS.DASHBOARD_REFRESH,
        dash.serverMappingId,
      );
      if (!auth.allowed) return;
      if (dash.serverMappingId) {
        const viewCheck = await this.authorizeAction(
          interaction,
          PERMISSION_ACTIONS.SERVER_VIEW,
          dash.serverMappingId,
          PERMISSION_ACTIONS.DASHBOARD_REFRESH,
        );
        if (!viewCheck.allowed) return;
      }

      await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });

      const result = await this.dashboardService.refreshDashboard(auth.guildId, dash.id, {
        actorId: auth.userId,
        skipEditIfUnchanged: false,
      });

      const statusMsg =
        result.status === "ACTIVE"
          ? `Dashboard **${result.dashboard.name}** refreshed successfully.`
          : `Dashboard **${result.dashboard.name}** updated with status **${result.status}**${result.reason ? `: ${result.reason}` : "."}`;

      await safeReply(
        interaction as unknown as RespondingInteraction,
        createInfoPayload(
          result.recreatedMessage ? `${statusMsg} (Missing message was restored.)` : statusMsg,
          true,
        ),
      );
    } catch (error) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload(this.formatSafeError(error, "refresh dashboard"), true),
      );
    }
  }

  private async handleSettingsCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.guildId || !interaction.user?.id) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload("This command can only be used inside a Discord server.", true),
      );
      return;
    }

    const query = interaction.options.getString("dashboard", true);
    const allowSelectionOpt = interaction.options.getBoolean("allow_server_selection");
    const serverOpt = interaction.options.getString("server");
    const isMutating = allowSelectionOpt !== null || serverOpt !== null;

    try {
      const dash = await this.dashboardService.getDashboard(interaction.guildId, query);
      const auth = await this.authorizeAction(
        interaction,
        isMutating ? PERMISSION_ACTIONS.DASHBOARD_MANAGE : PERMISSION_ACTIONS.DASHBOARD_VIEW,
        dash.serverMappingId,
      );
      if (!auth.allowed) return;
      if (!isMutating && dash.serverMappingId) {
        const viewCheck = await this.authorizeAction(
          interaction,
          PERMISSION_ACTIONS.SERVER_VIEW,
          dash.serverMappingId,
          PERMISSION_ACTIONS.DASHBOARD_VIEW,
        );
        if (!viewCheck.allowed) return;
      }

      await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });

      if (isMutating) {
        const resolvedServerId = serverOpt
          ? (await this.mappingService.resolveMapping(auth.guildId, serverOpt)).id
          : undefined;

        const updated = await this.dashboardService.updateDashboardSettings({
          guildId: auth.guildId,
          dashboardId: dash.id,
          actorId: auth.userId,
          allowServerSelection: allowSelectionOpt ?? undefined,
          serverMappingId: resolvedServerId,
        });

        await safeReply(interaction as unknown as RespondingInteraction, {
          ...createInfoPayload(
            [
              `Updated settings for dashboard **${updated.name}**:`,
              `• **Server Switching:** ${updated.allowServerSelection ? "Enabled" : "Disabled"}`,
              `• **Status:** ${updated.status}`,
            ].join("\n"),
            true,
          ),
          allowedMentions: { parse: [] },
        });
        return;
      }

      const manageCheck = await this.authService.authorize(
        extractAuthorizationContext(interaction, dash.serverMappingId),
        PERMISSION_ACTIONS.DASHBOARD_MANAGE,
      );

      const rolesText =
        dash.allowedRoleIds.length > 0
          ? dash.allowedRoleIds.map((r) => `<@&${r}>`).join(", ")
          : "_None_";

      const embed = new EmbedBuilder()
        .setTitle(`Dashboard Settings: ${dash.name}`)
        .setColor(0x5865f2)
        .addFields(
          { name: "Channel", value: `<#${dash.channelId}>`, inline: true },
          { name: "Status", value: dash.status, inline: true },
          {
            name: "Server Switching",
            value: dash.allowServerSelection ? "Enabled" : "Disabled",
            inline: true,
          },
          { name: "Authorized Audience Roles", value: rolesText, inline: false },
          {
            name: "Channel Ownership",
            value: dash.createdChannel
              ? "Dedicated bot-created private channel"
              : "User-created channel",
            inline: false,
          },
        );

      if (dash.statusReason) {
        embed.addFields({ name: "Status Reason", value: dash.statusReason, inline: false });
      }

      const components: ActionRowBuilder<RoleSelectMenuBuilder | ButtonBuilder>[] = [];
      if (manageCheck.allowed) {
        const sessionId = this.sessions.create<SettingsEditSession>({
          kind: "dash_settings",
          userId: auth.userId,
          guildId: auth.guildId,
          dashboardId: dash.id,
        });

        components.push(
          new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(
            new RoleSelectMenuBuilder()
              .setCustomId(`dash_cfg:roles:${sessionId}`)
              .setPlaceholder("Update authorized audience roles...")
              .setMinValues(1)
              .setMaxValues(10),
          ),
        );
        components.push(
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(`dash_cfg:toggle:${sessionId}`)
              .setLabel(
                dash.allowServerSelection ? "Disable Server Switching" : "Enable Server Switching",
              )
              .setStyle(ButtonStyle.Secondary),
          ),
        );
      }

      await safeReply(interaction as unknown as RespondingInteraction, {
        embeds: [embed],
        components,
        ephemeral: true,
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload(this.formatSafeError(error, "inspect dashboard settings"), true),
      );
    }
  }

  public async handleSettingsRoleSelect(
    interaction: RoleSelectMenuInteraction,
    sessionId: string,
  ): Promise<void> {
    const userId = interaction.user?.id ?? "";
    const guildId = interaction.guildId ?? "";
    const peek = this.sessions.getForInteraction(sessionId, "dash_settings", userId, guildId);
    if (peek.status !== "ok") {
      const auth = await this.authorizeAction(interaction, PERMISSION_ACTIONS.DASHBOARD_MANAGE);
      if (!auth.allowed) return;
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload(
          peek.status === "unauthorized"
            ? "Only the user who opened these dashboard settings can modify them."
            : "This settings session expired. Run `/dashboard settings` again.",
          true,
        ),
      );
      return;
    }

    const dash = await this.dashboardService
      .getDashboard(guildId, peek.session.dashboardId)
      .catch(() => null);
    const auth = await this.authorizeAction(
      interaction,
      PERMISSION_ACTIONS.DASHBOARD_MANAGE,
      dash?.serverMappingId ?? null,
    );
    if (!auth.allowed) return;

    const lookup = peek;

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    try {
      const updated = await this.dashboardService.updateDashboardSettings({
        guildId: auth.guildId,
        dashboardId: lookup.session.dashboardId,
        actorId: auth.userId,
        allowedRoleIds: interaction.values,
      });

      await safeUpdate(interaction as unknown as RespondingInteraction, {
        content: `✅ Updated authorized audience roles for **${updated.name}**: ${updated.allowedRoleIds.map((r) => `<@&${r}>`).join(", ")}`,
        embeds: [],
        components: [],
        allowedMentions: { parse: [] },
      });
      this.sessions.delete(sessionId);
    } catch (error) {
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        content: `⚠️ ${this.formatSafeError(error, "update dashboard roles")}`,
        embeds: [],
        components: [],
      });
    }
  }

  public async handleSettingsToggleButton(
    interaction: ButtonInteraction,
    sessionId: string,
  ): Promise<void> {
    const userId = interaction.user?.id ?? "";
    const guildId = interaction.guildId ?? "";
    const peek = this.sessions.getForInteraction(sessionId, "dash_settings", userId, guildId);
    if (peek.status !== "ok") {
      const auth = await this.authorizeAction(interaction, PERMISSION_ACTIONS.DASHBOARD_MANAGE);
      if (!auth.allowed) return;
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload("This settings session expired. Run `/dashboard settings` again.", true),
      );
      return;
    }

    const dash = await this.dashboardService
      .getDashboard(guildId, peek.session.dashboardId)
      .catch(() => null);
    const auth = await this.authorizeAction(
      interaction,
      PERMISSION_ACTIONS.DASHBOARD_MANAGE,
      dash?.serverMappingId ?? null,
    );
    if (!auth.allowed) return;

    const lookup = this.sessions.consume(sessionId, "dash_settings", auth.userId, auth.guildId);
    if (lookup.status !== "ok") {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload("This settings session expired. Run `/dashboard settings` again.", true),
      );
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    try {
      const dash = await this.dashboardService.getDashboard(
        auth.guildId,
        lookup.session.dashboardId,
      );
      const updated = await this.dashboardService.updateDashboardSettings({
        guildId: auth.guildId,
        dashboardId: dash.id,
        actorId: auth.userId,
        allowServerSelection: !dash.allowServerSelection,
      });

      await safeUpdate(interaction as unknown as RespondingInteraction, {
        content: `✅ Server switching on **${updated.name}** is now **${updated.allowServerSelection ? "Enabled" : "Disabled"}**.`,
        embeds: [],
        components: [],
      });
    } catch (error) {
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        content: `⚠️ ${this.formatSafeError(error, "toggle server switching")}`,
        embeds: [],
        components: [],
      });
    }
  }

  private async handleRemoveCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.guildId || !interaction.user?.id) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload("This command can only be used inside a Discord server.", true),
      );
      return;
    }

    const query = interaction.options.getString("dashboard", true);
    const deleteCreatedChannel = interaction.options.getBoolean("delete_channel") ?? false;

    try {
      const dash = await this.dashboardService.getDashboard(interaction.guildId, query);
      const auth = await this.authorizeAction(
        interaction,
        PERMISSION_ACTIONS.DASHBOARD_MANAGE,
        dash.serverMappingId,
      );
      if (!auth.allowed) return;
      const sessionId = this.sessions.create<RemoveConfirmSession>({
        kind: "dash_remove",
        userId: auth.userId,
        guildId: auth.guildId,
        dashboardId: dash.id,
        dashboardName: dash.name,
        createdChannel: dash.createdChannel,
        deleteCreatedChannel: deleteCreatedChannel && dash.createdChannel,
      });

      const channelWarning =
        deleteCreatedChannel && dash.createdChannel
          ? "• The dedicated private channel created for this dashboard will also be deleted."
          : dash.createdChannel
            ? "• The dedicated channel will be preserved (pass `delete_channel: true` to remove it)."
            : "• The existing Discord channel will NOT be deleted.";

      const embed = new EmbedBuilder()
        .setTitle("⚠️ Confirm Dashboard Removal")
        .setColor(0xf59e0b)
        .setDescription(
          [
            `Remove persistent dashboard **${dash.name}**?`,
            channelWarning,
            "• Your Pterodactyl server and server mappings will NOT be deleted.",
          ].join("\n"),
        );

      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`dash_rm:yes:${sessionId}`)
          .setLabel("Remove Dashboard")
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId(`dash_rm:no:${sessionId}`)
          .setLabel("Cancel")
          .setStyle(ButtonStyle.Secondary),
      );

      await safeReply(interaction as unknown as RespondingInteraction, {
        embeds: [embed],
        components: [row],
        ephemeral: true,
      });
    } catch (error) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload(this.formatSafeError(error, "prepare dashboard removal"), true),
      );
    }
  }

  public async handleRemoveConfirmButton(
    interaction: ButtonInteraction,
    sessionId: string,
    confirmed: boolean,
  ): Promise<void> {
    const userId = interaction.user?.id ?? "";
    const guildId = interaction.guildId ?? "";
    const peek = this.sessions.getForInteraction(sessionId, "dash_remove", userId, guildId);
    if (peek.status !== "ok") {
      const auth = await this.authorizeAction(interaction, PERMISSION_ACTIONS.DASHBOARD_MANAGE);
      if (!auth.allowed) return;
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload(
          peek.status === "unauthorized"
            ? "Only the administrator who initiated removal can confirm or cancel it."
            : "This confirmation expired or was already completed.",
          true,
        ),
      );
      return;
    }

    const dash = await this.dashboardService
      .getDashboard(guildId, peek.session.dashboardId)
      .catch(() => null);
    const auth = await this.authorizeAction(
      interaction,
      PERMISSION_ACTIONS.DASHBOARD_MANAGE,
      dash?.serverMappingId ?? null,
    );
    if (!auth.allowed) return;

    const lookup = this.sessions.consume(sessionId, "dash_remove", auth.userId, auth.guildId);
    if (lookup.status !== "ok") {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload(
          lookup.status === "unauthorized"
            ? "Only the administrator who initiated removal can confirm or cancel it."
            : "This confirmation expired or was already completed.",
          true,
        ),
      );
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    if (!confirmed) {
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        content: "ℹ️ Dashboard removal cancelled. No changes were made.",
        embeds: [],
        components: [],
      });
      return;
    }

    try {
      const removed = await this.dashboardService.removeDashboard({
        guildId: auth.guildId,
        dashboardId: lookup.session.dashboardId,
        actorId: auth.userId,
        deleteCreatedChannel: lookup.session.deleteCreatedChannel,
      });

      await safeUpdate(interaction as unknown as RespondingInteraction, {
        content: `✅ Removed dashboard **${removed.dashboard.name}**${removed.deletedChannel ? " and its dedicated private channel" : ""}.`,
        embeds: [],
        components: [],
      });
    } catch (error) {
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        content: `⚠️ ${this.formatSafeError(error, "remove dashboard")}`,
        embeds: [],
        components: [],
      });
    }
  }

  // =========================================================================
  // Persistent Dashboard Interactive Controls (Survive Bot Restarts)
  // =========================================================================

  public async handlePersistentRefreshButton(
    interaction: ButtonInteraction,
    dashboardId: string,
  ): Promise<void> {
    if (!interaction.guildId || !interaction.user?.id) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload("Dashboard interactions require a guild context.", true),
      );
      return;
    }

    try {
      const dashboard = await this.dashboardService.getDashboard(interaction.guildId, dashboardId);
      const auth = await this.authorizeAction(
        interaction,
        PERMISSION_ACTIONS.DASHBOARD_REFRESH,
        dashboard.serverMappingId,
      );
      if (!auth.allowed) return;
      if (dashboard.serverMappingId) {
        const viewCheck = await this.authorizeAction(
          interaction,
          PERMISSION_ACTIONS.SERVER_VIEW,
          dashboard.serverMappingId,
          PERMISSION_ACTIONS.DASHBOARD_REFRESH,
        );
        if (!viewCheck.allowed) return;
      }

      await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });

      const result = await this.dashboardService.refreshDashboard(auth.guildId, dashboard.id, {
        actorId: auth.userId,
        skipEditIfUnchanged: false,
      });

      const msg =
        result.status === "ACTIVE"
          ? `✅ Refreshed **${result.dashboard.name}**.`
          : `⚠️ Dashboard **${result.dashboard.name}** status: **${result.status}**${result.reason ? ` (${result.reason})` : ""}`;

      await safeReply(
        interaction as unknown as RespondingInteraction,
        createInfoPayload(msg, true),
      );
    } catch (error) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload(this.formatSafeError(error, "refresh dashboard"), true),
      );
    }
  }

  public async handlePersistentPowerButton(
    interaction: ButtonInteraction,
    dashboardId: string,
    signal: PowerSignal,
  ): Promise<void> {
    if (!interaction.guildId || !interaction.user?.id) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload("Dashboard interactions require a guild context.", true),
      );
      return;
    }

    const requiredAction = powerSignalToAction(signal);

    try {
      const dashboard = await this.dashboardService.getDashboard(interaction.guildId, dashboardId);

      // Re-verify authorization unconditionally (never trust button disabled states!)
      const auth = await this.authorizeAction(
        interaction,
        requiredAction,
        dashboard.serverMappingId,
        `dashboard.power.${signal}`,
      );
      if (!auth.allowed) return;

      if (dashboard.status === "UNAVAILABLE" || !dashboard.serverMappingId) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          createErrorPayload(
            "This dashboard is currently unavailable or no longer linked to an active server.",
            true,
          ),
        );
        return;
      }

      await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });

      // Validate mapping ownership and live server existence
      const mapping = await this.mappingService.getMapping(auth.guildId, dashboard.serverMappingId);

      if (signal === "kill") {
        const eligibility = await this.powerService.checkKillEligibility(auth.guildId, mapping.id);
        if (!eligibility.eligible && eligibility.result) {
          await safeReply(
            interaction as unknown as RespondingInteraction,
            createErrorPayload(eligibility.result.message, true),
          );
          return;
        }

        const sessionId = this.sessions.create<KillConfirmSession>({
          kind: "dash_kill",
          userId: auth.userId,
          guildId: auth.guildId,
          dashboardId: dashboard.id,
          serverMappingId: mapping.id,
          serverName: mapping.serverName,
        });

        const embed = new EmbedBuilder()
          .setColor(0xed4245)
          .setTitle("⚠️ Confirm Forceful Termination (Kill)")
          .setDescription(
            [
              `Forcefully kill **${mapping.serverName}** (\`${mapping.pterodactylServerId}\`)?`,
              "",
              "**WARNING:** Killing a container immediately without graceful shutdown may cause data corruption or data loss.",
            ].join("\n"),
          );

        const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`dash_kill:yes:${sessionId}`)
            .setLabel("Confirm Force Kill")
            .setStyle(ButtonStyle.Danger),
          new ButtonBuilder()
            .setCustomId(`dash_kill:no:${sessionId}`)
            .setLabel("Cancel")
            .setStyle(ButtonStyle.Secondary),
        );

        await safeReply(interaction as unknown as RespondingInteraction, {
          embeds: [embed],
          components: [row],
          ephemeral: true,
        });
        return;
      }

      await this.executePowerAndReply({
        interaction,
        guildId: auth.guildId,
        userId: auth.userId,
        dashboard,
        mapping,
        signal,
        confirmedKill: false,
        useUpdate: false,
      });
    } catch (error) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload(this.formatSafeError(error, `${signal} server`), true),
      );
    }
  }

  public async handleKillConfirmButton(
    interaction: ButtonInteraction,
    sessionId: string,
    confirmed: boolean,
  ): Promise<void> {
    const userId = interaction.user?.id ?? "";
    const guildId = interaction.guildId ?? "";

    const peek = this.sessions.getForInteraction(sessionId, "dash_kill", userId, guildId);
    if (peek.status !== "ok") {
      const auth = await this.authorizeAction(interaction, PERMISSION_ACTIONS.SERVER_POWER_KILL);
      if (!auth.allowed) return;
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload(
          peek.status === "unauthorized"
            ? "Only the user who requested kill confirmation can confirm or cancel it."
            : "This kill confirmation has expired or was already completed.",
          true,
        ),
      );
      return;
    }

    // Revalidate live RBAC permission on the target mapping before consuming
    const scopedAuth = await this.authorizeAction(
      interaction,
      PERMISSION_ACTIONS.SERVER_POWER_KILL,
      peek.session.serverMappingId,
      "dashboard.power.kill",
    );
    if (!scopedAuth.allowed) return;

    const lookup = this.sessions.consume(sessionId, "dash_kill", userId, guildId);
    if (lookup.status !== "ok") {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload("This kill confirmation was already used.", true),
      );
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    if (!confirmed) {
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        content: `ℹ️ Force kill cancelled for **${lookup.session.serverName}**.`,
        embeds: [],
        components: [],
      });
      return;
    }

    try {
      const dashboard = await this.dashboardService.getDashboard(
        guildId,
        lookup.session.dashboardId,
      );
      if (
        !dashboard.serverMappingId ||
        dashboard.serverMappingId !== lookup.session.serverMappingId
      ) {
        await safeUpdate(interaction as unknown as RespondingInteraction, {
          content: "⚠️ This dashboard's linked server changed before kill confirmation completed.",
          embeds: [],
          components: [],
        });
        return;
      }

      const mapping = await this.mappingService.getMapping(guildId, lookup.session.serverMappingId);
      await this.executePowerAndReply({
        interaction,
        guildId,
        userId,
        dashboard,
        mapping,
        signal: "kill",
        confirmedKill: true,
        useUpdate: true,
      });
    } catch (error) {
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        content: `⚠️ ${this.formatSafeError(error, "kill server")}`,
        embeds: [],
        components: [],
      });
    }
  }

  private async executePowerAndReply(params: {
    interaction: ButtonInteraction;
    guildId: string;
    userId: string;
    dashboard: DashboardRecord;
    mapping: ServerMappingWithPanel;
    signal: PowerSignal;
    confirmedKill: boolean;
    useUpdate: boolean;
  }): Promise<void> {
    const { interaction, guildId, userId, dashboard, mapping, signal, confirmedKill, useUpdate } =
      params;
    const respond = async (text: string) => {
      if (useUpdate) {
        await safeUpdate(interaction as unknown as RespondingInteraction, {
          content: text,
          embeds: [],
          components: [],
        });
      } else {
        await safeReply(interaction as unknown as RespondingInteraction, {
          content: text,
          ephemeral: true,
        });
      }
    };

    const intent = await this.auditService.recordPendingIntent({
      guildId,
      actorId: userId,
      action: `server.power.${signal}`,
      targetPanelId: mapping.panelConnectionId,
      targetServerId: mapping.id,
      targetName: mapping.serverName,
      metadata: {
        signal,
        dashboardId: dashboard.id,
        dashboardName: dashboard.name,
      },
    });

    try {
      const result = await this.powerService.executePowerAction(guildId, mapping.id, signal, {
        confirmedKill,
      });

      const outcome: AuditOutcome =
        result.outcome === "accepted"
          ? "ACCEPTED"
          : result.outcome === "uncertain"
            ? "UNCERTAIN"
            : result.outcome === "insufficient_permissions" ||
                result.outcome === "blocked_lifecycle" ||
                result.outcome === "incompatible_state" ||
                result.outcome === "conflict" ||
                result.outcome === "confirmation_required"
              ? "REJECTED"
              : "FAILED";

      await this.auditService.finalizeOutcome(intent.id, guildId, {
        outcome,
        failureReason: result.outcome === "accepted" ? null : result.message,
        metadata: {
          reasonCode: result.outcome,
          precheckState: result.previousState ?? "unknown",
        },
      });

      if (result.outcome === "accepted") {
        await respond(
          `✅ Power signal **${signal}** accepted for **${mapping.serverName}**. Use Refresh on the dashboard after a few seconds to check live state transitions.`,
        );
        // Best-effort dashboard refresh after accepted power signal
        await this.dashboardService
          .refreshDashboard(guildId, dashboard.id, {
            actorId: userId,
            skipEditIfUnchanged: false,
          })
          .catch(() => {});
      } else {
        await respond(`⚠️ ${result.message}`);
      }
    } catch (error) {
      await this.auditService.finalizeOutcome(intent.id, guildId, {
        outcome: "FAILED",
        failureReason: this.formatSafeError(error, `${signal} server`),
      });
      await respond(`⚠️ ${this.formatSafeError(error, `${signal} server`)}`);
    }
  }

  public async handlePersistentPickButton(
    interaction: ButtonInteraction,
    dashboardId: string,
  ): Promise<void> {
    if (!interaction.guildId || !interaction.user?.id) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload("Dashboard interactions require a guild context.", true),
      );
      return;
    }

    try {
      const dashboard = await this.dashboardService.getDashboard(interaction.guildId, dashboardId);
      const auth = await this.authorizeAction(
        interaction,
        PERMISSION_ACTIONS.DASHBOARD_SELECT_SERVER,
        dashboard.serverMappingId,
      );
      if (!auth.allowed) return;

      if (!dashboard.allowServerSelection) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          createErrorPayload("Server switching is disabled on this dashboard.", true),
        );
        return;
      }

      await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });

      const context = extractAuthorizationContext(interaction);
      const allMappings = await this.mappingService.listMappings(auth.guildId);
      const userAccess = await this.authService.filterAuthorizedServerIds(
        context,
        PERMISSION_ACTIONS.SERVER_VIEW,
        allMappings.map((m) => m.id),
      );

      // Privacy filter: expose only servers authorized for BOTH the clicking user AND the shared dashboard audience
      const safeCandidates: ServerMappingWithPanel[] = [];
      for (const m of allMappings) {
        if (!userAccess.authorizedServerIds.has(m.id)) {
          continue;
        }
        const audienceSafe = await this.dashboardService.canAudienceViewServer(
          auth.guildId,
          dashboard.allowedRoleIds,
          m.id,
        );
        if (audienceSafe) {
          safeCandidates.push(m);
        }
      }

      if (safeCandidates.length === 0) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          createInfoPayload(
            "No linked servers are authorized for both your account and this dashboard's audience.",
            true,
          ),
        );
        return;
      }

      const sessionId = this.sessions.create<ServerSwitchSession>({
        kind: "dash_pick",
        userId: auth.userId,
        guildId: auth.guildId,
        dashboardId: dashboard.id,
        candidates: safeCandidates,
        page: 0,
      });

      const view = this.renderServerSwitchPicker(sessionId, safeCandidates, 0);
      await safeReply(interaction as unknown as RespondingInteraction, {
        ...view,
        ephemeral: true,
      });
    } catch (error) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload(this.formatSafeError(error, "open server selector"), true),
      );
    }
  }

  private renderServerSwitchPicker(
    sessionId: string,
    candidates: ServerMappingWithPanel[],
    page: number,
  ) {
    const totalPages = Math.max(1, Math.ceil(candidates.length / PICKER_PAGE_SIZE));
    const safePage = Math.min(Math.max(page, 0), totalPages - 1);
    const slice = candidates.slice(
      safePage * PICKER_PAGE_SIZE,
      safePage * PICKER_PAGE_SIZE + PICKER_PAGE_SIZE,
    );

    const select = new StringSelectMenuBuilder()
      .setCustomId(`dash_pick_sel:${sessionId}`)
      .setPlaceholder("Select a server to display on the dashboard...")
      .setMinValues(1)
      .setMaxValues(1)
      .addOptions(
        slice.map((m) => {
          const opt = this.dashboardService.buildPublicMappingOption(m);
          return new StringSelectMenuOptionBuilder()
            .setLabel(opt.label)
            .setValue(opt.value)
            .setDescription(opt.description);
        }),
      );

    const components: ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>[] = [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select),
    ];

    if (totalPages > 1) {
      components.push(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`dash_pick_page:${sessionId}:prev`)
            .setLabel("◀ Previous")
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(safePage <= 0),
          new ButtonBuilder()
            .setCustomId(`dash_pick_page:${sessionId}:next`)
            .setLabel("Next ▶")
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(safePage >= totalPages - 1),
        ),
      );
    }

    return {
      content: `Select a server for this dashboard (Page ${safePage + 1}/${totalPages}):`,
      components,
    };
  }

  public async handlePickPageButton(
    interaction: ButtonInteraction,
    sessionId: string,
    dir: "prev" | "next",
  ): Promise<void> {
    const userId = interaction.user?.id ?? "";
    const guildId = interaction.guildId ?? "";
    const peek = this.sessions.getForInteraction(sessionId, "dash_pick", userId, guildId);
    if (peek.status !== "ok") {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload(
          peek.status === "unauthorized"
            ? "Only the user who opened this server picker can navigate its pages."
            : "This server picker session has expired.",
          true,
        ),
      );
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);
    const totalPages = Math.max(1, Math.ceil(peek.session.candidates.length / PICKER_PAGE_SIZE));
    peek.session.page =
      dir === "next"
        ? Math.min(peek.session.page + 1, totalPages - 1)
        : Math.max(peek.session.page - 1, 0);

    await safeUpdate(
      interaction as unknown as RespondingInteraction,
      this.renderServerSwitchPicker(sessionId, peek.session.candidates, peek.session.page),
    );
  }

  public async handlePickSelectMenu(
    interaction: StringSelectMenuInteraction,
    sessionId: string,
  ): Promise<void> {
    const selectedServerId = interaction.values[0];
    const userId = interaction.user?.id ?? "";
    const guildId = interaction.guildId ?? "";

    const peek = this.sessions.getForInteraction(sessionId, "dash_pick", userId, guildId);
    if (peek.status !== "ok") {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload(
          peek.status === "unauthorized"
            ? "Only the user who opened this server selector can apply a selection."
            : "This server selection session expired or was already completed.",
          true,
        ),
      );
      return;
    }

    // Revalidate live RBAC before consuming/switching
    const auth = await this.authorizeAction(
      interaction,
      PERMISSION_ACTIONS.DASHBOARD_SELECT_SERVER,
      selectedServerId ?? null,
    );
    if (!auth.allowed) return;

    const lookup = this.sessions.consume(sessionId, "dash_pick", userId, guildId);
    if (lookup.status !== "ok") {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload("This server selection session was already completed.", true),
      );
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    if (!selectedServerId || !lookup.session.candidates.some((c) => c.id === selectedServerId)) {
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        content: "⚠️ Selected server is no longer eligible for this dashboard.",
        components: [],
      });
      return;
    }

    try {
      const updated = await this.dashboardService.switchDashboardServer({
        guildId,
        dashboardId: lookup.session.dashboardId,
        actorId: userId,
        newServerMappingId: selectedServerId,
      });

      await safeUpdate(interaction as unknown as RespondingInteraction, {
        content: `✅ Switched dashboard **${updated.name}** to the selected server.`,
        embeds: [],
        components: [],
      });
    } catch (error) {
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        content: `⚠️ ${this.formatSafeError(error, "switch dashboard server")}`,
        embeds: [],
        components: [],
      });
    }
  }

  private formatSafeError(error: unknown, operation: string): string {
    if (error instanceof AuditPersistenceError) {
      return error.userMessage;
    }
    if (
      error instanceof DashboardConfigurationError ||
      error instanceof DashboardNotFoundError ||
      error instanceof DuplicateDashboardNameError
    ) {
      return error.userMessage;
    }
    if (error instanceof ServerMappingNotFoundError) {
      return "The selected server mapping was not found in this Discord server.";
    }
    if (error instanceof PanelConnectionNotFoundError) {
      return "The associated panel connection was disconnected or removed.";
    }
    if (error instanceof PterodactylError) {
      return `Unable to ${operation} due to a Pterodactyl or database error.`;
    }
    logger.error({ error, operation }, "Unexpected dashboard workflow error");
    return `An unexpected error occurred while attempting to ${operation}. Please try again later.`;
  }
}

export const dashboardWorkflowService = new DashboardWorkflowService();

let registeredDashboardHandlers = false;

export function registerDashboardInteractions(
  dispatcher: InteractionDispatcher = interactionDispatcher,
  service: DashboardWorkflowService = dashboardWorkflowService,
): void {
  if (registeredDashboardHandlers && dispatcher === interactionDispatcher) {
    return;
  }

  dispatcher.registerButton({
    customId: /^dash:act:(?<dashboardId>[a-zA-Z0-9-]+):(?<signal>start|stop|restart|kill)$/,
    execute: async (interaction, params) => {
      const dashboardId = params?.dashboardId ?? "";
      const signal = (params?.signal ?? "start") as PowerSignal;
      await service.handlePersistentPowerButton(interaction, dashboardId, signal);
    },
  });

  dispatcher.registerButton({
    customId: /^dash:ref:(?<dashboardId>[a-zA-Z0-9-]+)$/,
    execute: async (interaction, params) => {
      await service.handlePersistentRefreshButton(interaction, params?.dashboardId ?? "");
    },
  });

  dispatcher.registerButton({
    customId: /^dash:pick:(?<dashboardId>[a-zA-Z0-9-]+)$/,
    execute: async (interaction, params) => {
      await service.handlePersistentPickButton(interaction, params?.dashboardId ?? "");
    },
  });

  dispatcher.registerButton({
    customId: /^dash_kill:(?<choice>yes|no):(?<sessionId>[a-f0-9]+)$/,
    execute: async (interaction, params) => {
      await service.handleKillConfirmButton(
        interaction,
        params?.sessionId ?? "",
        params?.choice === "yes",
      );
    },
  });

  dispatcher.registerButton({
    customId: /^dash_rm:(?<choice>yes|no):(?<sessionId>[a-f0-9]+)$/,
    execute: async (interaction, params) => {
      await service.handleRemoveConfirmButton(
        interaction,
        params?.sessionId ?? "",
        params?.choice === "yes",
      );
    },
  });

  dispatcher.registerSelectMenu({
    customId: /^dash_cfg:roles:(?<sessionId>[a-f0-9]+)$/,
    execute: async (interaction, params) => {
      if (!interaction.isRoleSelectMenu()) return;
      await service.handleSettingsRoleSelect(interaction, params?.sessionId ?? "");
    },
  });

  dispatcher.registerButton({
    customId: /^dash_cfg:toggle:(?<sessionId>[a-f0-9]+)$/,
    execute: async (interaction, params) => {
      await service.handleSettingsToggleButton(interaction, params?.sessionId ?? "");
    },
  });

  dispatcher.registerButton({
    customId: /^dash_pick_page:(?<sessionId>[a-f0-9]+):(?<dir>prev|next)$/,
    execute: async (interaction, params) => {
      await service.handlePickPageButton(
        interaction,
        params?.sessionId ?? "",
        params?.dir === "next" ? "next" : "prev",
      );
    },
  });

  dispatcher.registerSelectMenu({
    customId: /^dash_pick_sel:(?<sessionId>[a-f0-9]+)$/,
    execute: async (interaction, params) => {
      if (!interaction.isStringSelectMenu()) return;
      await service.handlePickSelectMenu(interaction, params?.sessionId ?? "");
    },
  });

  if (dispatcher === interactionDispatcher) {
    registeredDashboardHandlers = true;
  }
}

registerDashboardInteractions();
