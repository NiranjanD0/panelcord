import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  PermissionFlagsBits,
  RoleSelectMenuBuilder,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type InteractionReplyOptions,
  type InteractionUpdateOptions,
  type RoleSelectMenuInteraction,
} from "discord.js";
import {
  AuthorizationService,
  GUILD_SCOPE_KEY,
  PermissionConfigurationError,
  PermissionDeniedError,
  extractAuthorizationContext,
  sharedAuthService,
  type AuthorizationEvaluationContext,
} from "./authorizationService.js";
import {
  AuditPersistenceError,
  AuditService,
  sanitizeAuditText,
  sharedAuditService,
} from "./auditService.js";
import { ServerMappingService } from "./serverMappingService.js";
import {
  ALL_PERMISSION_ACTIONS,
  PERMISSION_ACTIONS,
  isKnownPermissionAction,
  type OverrideTargetType,
  type PanelCordPermissionLevel,
  type PermissionAction,
} from "./permissions/types.js";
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

interface SetupInteractiveSession extends ExpirableGuildSession {
  kind: "perm_setup";
  adminRoleId?: string;
  operatorRoleId?: string;
  viewerRoleId?: string;
  recoveryEnabled: boolean;
}

interface GrantRolePickerSession extends ExpirableGuildSession {
  kind: "perm_grant_role";
  level: PanelCordPermissionLevel;
  serverMappingId: string | null;
  serverLabel: string;
}

interface DestructiveConfirmSession extends ExpirableGuildSession {
  kind: "perm_confirm";
  operation:
    | {
        type: "revoke_role";
        roleId: string;
        serverMappingId: string | null;
        serverLabel: string;
      }
    | {
        type: "clear_override";
        targetType: OverrideTargetType;
        targetId: string;
        action: PermissionAction;
        serverMappingId: string | null;
        serverLabel: string;
      }
    | {
        type: "deny_override";
        targetType: OverrideTargetType;
        targetId: string;
        action: PermissionAction;
        serverMappingId: string | null;
        serverLabel: string;
      }
    | {
        type: "reset";
        fullUninitialize: boolean;
      };
}

type PermissionSession =
  SetupInteractiveSession | GrantRolePickerSession | DestructiveConfirmSession;

export interface PermissionWorkflowServiceOptions {
  authService?: AuthorizationService;
  auditService?: AuditService;
  mappingService?: ServerMappingService;
}

const VALID_LEVELS = new Set<PanelCordPermissionLevel>(["ADMIN", "OPERATOR", "VIEWER"]);

function formatScopeLabel(serverName: string | null, serverMappingId: string | null): string {
  if (!serverMappingId) {
    return "Guild-wide";
  }
  return serverName ? `Server: ${serverName}` : `Server (${serverMappingId})`;
}

function errorPayload(title: string, body: string): InteractionUpdateOptions {
  return {
    content: `⚠️ **${title}**\n${body}`,
    embeds: [],
    components: [],
  };
}

function infoPayload(title: string, lines: string | string[]): InteractionUpdateOptions {
  const body = Array.isArray(lines) ? lines.join("\n") : lines;
  return {
    content: `ℹ️ **${title}**\n${body}`,
    embeds: [],
    components: [],
    allowedMentions: { parse: [] },
  };
}

function replyError(title: string, body: string): InteractionReplyOptions {
  return createErrorPayload(`**${title}**\n${body}`, true);
}

function replyInfo(title: string, lines: string | string[]): InteractionReplyOptions {
  const body = Array.isArray(lines) ? lines.join("\n") : lines;
  return {
    ...createInfoPayload(`**${title}**\n${body}`, true),
    allowedMentions: { parse: [] },
  };
}

export class PermissionWorkflowService {
  private readonly authService: AuthorizationService;
  private readonly auditService: AuditService;
  private readonly mappingService: ServerMappingService;
  private readonly sessions = new BoundedKeyedSessionStore<PermissionSession>();

  constructor(options?: PermissionWorkflowServiceOptions) {
    this.authService = options?.authService ?? sharedAuthService;
    this.auditService = options?.auditService ?? sharedAuditService;
    this.mappingService = options?.mappingService ?? new ServerMappingService();
  }

  private async authorizeOrDeny(
    interaction: ChatInputCommandInteraction | ButtonInteraction | RoleSelectMenuInteraction,
    auditAction: string,
    serverMappingId?: string | null,
  ): Promise<
    | {
        allowed: true;
        guildId: string;
        userId: string;
        context: AuthorizationEvaluationContext;
      }
    | { allowed: false }
  > {
    const context = extractAuthorizationContext(interaction, serverMappingId ?? null);
    const decision = await this.authService.authorize(
      context,
      PERMISSION_ACTIONS.PERMISSIONS_MANAGE,
    );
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
            requestedAction: auditAction,
            source: decision.source,
          },
          deliverToChannel: false,
        });
      }

      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError("Permission Denied", decision.reason),
      );
      return { allowed: false };
    }

    return {
      allowed: true,
      guildId: context.guildId,
      userId: context.userId,
      context,
    };
  }

  public async handleCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const subcommand = interaction.options.getSubcommand();
    switch (subcommand) {
      case "setup":
        await this.handleSetupCommand(interaction);
        return;
      case "grant":
        await this.handleGrantCommand(interaction);
        return;
      case "revoke":
        await this.handleRevokeCommand(interaction);
        return;
      case "list":
        await this.handleListCommand(interaction);
        return;
      case "check":
        await this.handleCheckCommand(interaction);
        return;
      case "reset":
        await this.handleResetCommand(interaction);
        return;
      default:
        await safeReply(
          interaction as unknown as RespondingInteraction,
          replyError("Unknown Subcommand", "This permissions subcommand is not supported."),
        );
    }
  }

  public async handleAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    try {
      const decision = await this.authService.authorizeInteraction(
        interaction,
        PERMISSION_ACTIONS.PERMISSIONS_MANAGE,
      );
      if (!decision.allowed || !interaction.guildId) {
        await interaction.respond([]);
        return;
      }

      const focused = interaction.options.getFocused(true);
      const query = focused.value.trim().toLowerCase();

      if (focused.name === "action") {
        const matches = ALL_PERMISSION_ACTIONS.filter(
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

  private async resolveOptionalServer(
    guildId: string,
    serverOption: string | null,
  ): Promise<{ id: string | null; label: string }> {
    const trimmed = serverOption?.trim();
    if (!trimmed) {
      return { id: null, label: "Guild-wide" };
    }

    const mapping = await this.mappingService.resolveMapping(guildId, trimmed);
    return {
      id: mapping.id,
      label: formatScopeLabel(mapping.serverName, mapping.id),
    };
  }

  private buildSetupComponents(sessionId: string, session: SetupInteractiveSession) {
    const embed = new EmbedBuilder()
      .setTitle("PanelCord RBAC Interactive Setup")
      .setColor(0x5865f2)
      .setDescription(
        [
          "Select Discord roles to assign built-in PanelCord access levels, then click **Confirm Setup**.",
          "",
          `**Admin Role:** ${session.adminRoleId ? `<@&${session.adminRoleId}>` : "Not selected"}`,
          `**Operator Role:** ${session.operatorRoleId ? `<@&${session.operatorRoleId}>` : "Not selected"}`,
          `**Viewer Role:** ${session.viewerRoleId ? `<@&${session.viewerRoleId}>` : "Not selected"}`,
          `**Administrator Lockout Recovery:** ${session.recoveryEnabled ? "Enabled" : "Disabled"}`,
          "",
          "_Once RBAC is enabled, Discord Manage Server alone no longer grants unrestricted PanelCord access._",
        ].join("\n"),
      );

    const adminRow = new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(
      new RoleSelectMenuBuilder()
        .setCustomId(`perm:setup_role:${sessionId}:ADMIN`)
        .setPlaceholder("Select Admin Role (optional if owner)...")
        .setMinValues(1)
        .setMaxValues(1),
    );

    const opRow = new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(
      new RoleSelectMenuBuilder()
        .setCustomId(`perm:setup_role:${sessionId}:OPERATOR`)
        .setPlaceholder("Select Operator Role (optional)...")
        .setMinValues(1)
        .setMaxValues(1),
    );

    const viewerRow = new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(
      new RoleSelectMenuBuilder()
        .setCustomId(`perm:setup_role:${sessionId}:VIEWER`)
        .setPlaceholder("Select Viewer Role (optional)...")
        .setMinValues(1)
        .setMaxValues(1),
    );

    const btnRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`perm:setup_done:${sessionId}:confirm`)
        .setLabel("Confirm Setup")
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`perm:setup_done:${sessionId}:cancel`)
        .setLabel("Cancel")
        .setStyle(ButtonStyle.Secondary),
    );

    return {
      embeds: [embed],
      components: [adminRow, opRow, viewerRow, btnRow],
      allowedMentions: { parse: [] as [] },
    };
  }

  private async handleSetupCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const auth = await this.authorizeOrDeny(interaction, "permissions.setup");
    if (!auth.allowed) return;

    const adminRole = interaction.options.getRole("admin_role");
    const operatorRole = interaction.options.getRole("operator_role");
    const viewerRole = interaction.options.getRole("viewer_role");
    const recoveryEnabled = interaction.options.getBoolean("recovery_enabled") ?? true;

    if (!adminRole && !operatorRole && !viewerRole) {
      const sessionData = {
        kind: "perm_setup" as const,
        userId: auth.userId,
        guildId: auth.guildId,
        recoveryEnabled,
      };
      const sessionId = this.sessions.create<SetupInteractiveSession>(sessionData);
      await safeReply(interaction as unknown as RespondingInteraction, {
        ...this.buildSetupComponents(sessionId, { ...sessionData, expiresAt: 0 }),
        ephemeral: true,
      });
      return;
    }

    await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });
    await this.executeSetup({
      interaction: interaction as unknown as RespondingInteraction,
      guildId: auth.guildId,
      userId: auth.userId,
      context: auth.context,
      adminRoleId: adminRole?.id,
      operatorRoleId: operatorRole?.id,
      viewerRoleId: viewerRole?.id,
      recoveryEnabled,
    });
  }

  public async handleSetupRoleSelect(
    interaction: RoleSelectMenuInteraction,
    sessionId: string,
    roleLevel: PanelCordPermissionLevel,
  ): Promise<void> {
    const auth = await this.authorizeOrDeny(interaction, "permissions.setup.select");
    if (!auth.allowed) return;

    const lookup = this.sessions.getForInteraction(
      sessionId,
      "perm_setup",
      auth.userId,
      auth.guildId,
    );
    if (lookup.status === "unauthorized") {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError(
          "Session Unauthorized",
          "Only the user who started permission setup can modify these selections.",
        ),
      );
      return;
    }
    if (lookup.status !== "ok") {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError(
          "Session Expired",
          "This setup session expired. Run `/permissions setup` again.",
        ),
      );
      return;
    }

    const selectedRoleId = interaction.values[0];
    if (roleLevel === "ADMIN") lookup.session.adminRoleId = selectedRoleId;
    if (roleLevel === "OPERATOR") lookup.session.operatorRoleId = selectedRoleId;
    if (roleLevel === "VIEWER") lookup.session.viewerRoleId = selectedRoleId;

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);
    await safeUpdate(
      interaction as unknown as RespondingInteraction,
      this.buildSetupComponents(sessionId, lookup.session),
    );
  }

  public async handleSetupDoneButton(
    interaction: ButtonInteraction,
    sessionId: string,
    action: "confirm" | "cancel",
  ): Promise<void> {
    const auth = await this.authorizeOrDeny(interaction, "permissions.setup");
    if (!auth.allowed) return;

    const lookup = this.sessions.consume(sessionId, "perm_setup", auth.userId, auth.guildId);
    if (lookup.status === "unauthorized") {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError(
          "Session Unauthorized",
          "Only the user who started permission setup can confirm or cancel it.",
        ),
      );
      return;
    }
    if (lookup.status !== "ok") {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError("Session Expired", "This setup session has expired or was already completed."),
      );
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    if (action === "cancel") {
      await safeUpdate(
        interaction as unknown as RespondingInteraction,
        infoPayload("Setup Cancelled", "No permission changes were applied."),
      );
      return;
    }

    await this.executeSetup({
      interaction: interaction as unknown as RespondingInteraction,
      guildId: auth.guildId,
      userId: auth.userId,
      context: auth.context,
      adminRoleId: lookup.session.adminRoleId,
      operatorRoleId: lookup.session.operatorRoleId,
      viewerRoleId: lookup.session.viewerRoleId,
      recoveryEnabled: lookup.session.recoveryEnabled,
      useUpdate: true,
    });
  }

  private async sendSetupResponse(
    interaction: RespondingInteraction,
    useUpdate: boolean | undefined,
    kind: "info" | "error",
    title: string,
    body: string | string[],
  ): Promise<void> {
    if (useUpdate) {
      await safeUpdate(
        interaction,
        kind === "error"
          ? errorPayload(title, Array.isArray(body) ? body.join("\n") : body)
          : infoPayload(title, body),
      );
      return;
    }
    await safeReply(
      interaction,
      kind === "error"
        ? replyError(title, Array.isArray(body) ? body.join("\n") : body)
        : replyInfo(title, body),
    );
  }

  private async executeSetup(params: {
    interaction: RespondingInteraction;
    guildId: string;
    userId: string;
    context: AuthorizationEvaluationContext;
    adminRoleId?: string;
    operatorRoleId?: string;
    viewerRoleId?: string;
    recoveryEnabled: boolean;
    useUpdate?: boolean;
  }): Promise<void> {
    let auditIntentId: string | null = null;

    try {
      const intent = await this.auditService.recordPendingIntent({
        guildId: params.guildId,
        actorId: params.userId,
        action: "permissions.setup",
        targetName: "Guild RBAC Setup",
        metadata: {
          scope: GUILD_SCOPE_KEY,
        },
      });
      auditIntentId = intent.id;

      const result = await this.authService.setupGuild({
        guildId: params.guildId,
        actorId: params.userId,
        context: params.context,
        adminRoleId: params.adminRoleId ?? null,
        operatorRoleId: params.operatorRoleId ?? null,
        viewerRoleId: params.viewerRoleId ?? null,
        recoveryEnabled: params.recoveryEnabled,
      });

      await this.auditService.finalizeOutcome(intent.id, params.guildId, {
        outcome: "CONFIRMED",
        metadata: {
          mode: "initialized",
        },
      });

      const roleSummary =
        result.assignedRoles.length > 0
          ? result.assignedRoles.map((r) => `• <@&${r.roleId}> -> **${r.level}**`)
          : ["• No role assignments added (Discord Guild Owner recovery remains active)."];

      await this.sendSetupResponse(
        params.interaction,
        params.useUpdate,
        "info",
        "PanelCord RBAC Initialized",
        [
          "Role-based access control is now active for this Discord guild.",
          "Discord **Manage Server** alone no longer grants unrestricted PanelCord permissions.",
          "",
          "**Configured Guild Roles:**",
          ...roleSummary,
          "",
          `**Admin Lockout Recovery:** ${result.config.recoveryEnabled ? "Enabled" : "Disabled"}`,
        ],
      );
    } catch (error) {
      if (error instanceof AuditPersistenceError) {
        await this.sendSetupResponse(
          params.interaction,
          params.useUpdate,
          "error",
          "Audit Required",
          error.userMessage,
        );
        return;
      }

      const userMsg =
        error instanceof PermissionConfigurationError || error instanceof PermissionDeniedError
          ? error.message
          : "Could not complete RBAC setup. Please try again later.";

      if (auditIntentId) {
        await this.auditService.finalizeOutcome(auditIntentId, params.guildId, {
          outcome: error instanceof PermissionDeniedError ? "REJECTED" : "FAILED",
          failureReason: userMsg,
        });
      }

      await this.sendSetupResponse(
        params.interaction,
        params.useUpdate,
        "error",
        "Setup Failed",
        userMsg,
      );
    }
  }

  private async handleGrantCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const serverInput = interaction.options.getString("server");
    const levelInput = interaction.options.getString("level")?.toUpperCase() as
      PanelCordPermissionLevel | undefined;
    const actionInput = interaction.options.getString("action")?.trim();
    const role = interaction.options.getRole("role");
    const user = interaction.options.getUser("user");

    let resolvedServer: { id: string | null; label: string } = {
      id: null,
      label: "Guild-wide",
    };

    const preAuth = await this.authorizeOrDeny(interaction, "permissions.grant");
    if (!preAuth.allowed) return;

    if (serverInput) {
      try {
        resolvedServer = await this.resolveOptionalServer(preAuth.guildId, serverInput);
      } catch (error) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          replyError(
            "Invalid Server",
            error instanceof Error ? error.message : "Could not find the specified linked server.",
          ),
        );
        return;
      }
    }

    const auth =
      resolvedServer.id !== null
        ? await this.authorizeOrDeny(interaction, "permissions.grant", resolvedServer.id)
        : preAuth;
    if (!auth.allowed) return;

    if (levelInput && actionInput) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError(
          "Conflicting Options",
          "Specify either `level` (for a built-in role tier) or `action` (for an individual permission override), not both.",
        ),
      );
      return;
    }

    if (role && user) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError("Conflicting Targets", "Specify either a Discord `role` or a `user`, not both."),
      );
      return;
    }

    if (!levelInput && !actionInput) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError(
          "Missing Grant Target",
          "Specify a built-in `level` (ADMIN/OPERATOR/VIEWER) or a granular `action` to grant.",
        ),
      );
      return;
    }

    if (levelInput) {
      if (!VALID_LEVELS.has(levelInput)) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          replyError("Invalid Level", "Level must be ADMIN, OPERATOR, or VIEWER."),
        );
        return;
      }

      if (user) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          replyError(
            "Role Required for Level",
            "Built-in permission levels (ADMIN, OPERATOR, VIEWER) must be assigned to a Discord role.",
          ),
        );
        return;
      }

      if (!role) {
        const sessionId = this.sessions.create<GrantRolePickerSession>({
          kind: "perm_grant_role",
          userId: auth.userId,
          guildId: auth.guildId,
          level: levelInput,
          serverMappingId: resolvedServer.id,
          serverLabel: resolvedServer.label,
        });

        const pickerRow = new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(
          new RoleSelectMenuBuilder()
            .setCustomId(`perm:grant_role_pick:${sessionId}`)
            .setPlaceholder(`Select a Discord role to grant ${levelInput}...`)
            .setMinValues(1)
            .setMaxValues(1),
        );

        await safeReply(interaction as unknown as RespondingInteraction, {
          embeds: [
            new EmbedBuilder()
              .setTitle(`Assign ${levelInput} Role`)
              .setColor(0x5865f2)
              .setDescription(
                `Select the Discord role that should receive **${levelInput}** access (${resolvedServer.label}).`,
              ),
          ],
          components: [pickerRow],
          ephemeral: true,
        });
        return;
      }

      await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });
      await this.executeRoleGrant({
        interaction: interaction as unknown as RespondingInteraction,
        guildId: auth.guildId,
        userId: auth.userId,
        context: auth.context,
        roleId: role.id,
        level: levelInput,
        serverMappingId: resolvedServer.id,
        serverLabel: resolvedServer.label,
      });
      return;
    }

    if (!actionInput || !isKnownPermissionAction(actionInput)) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError(
          "Unknown Action",
          `Permission action "${actionInput ?? ""}" is not recognized. Unknown actions cannot be granted.`,
        ),
      );
      return;
    }

    if (!role && !user) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError(
          "Target Required",
          "Specify a Discord `role` or `user` to grant this permission action to.",
        ),
      );
      return;
    }

    const targetType: OverrideTargetType = role ? "ROLE" : "USER";
    const targetId = role ? role.id : user!.id;

    await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });
    let auditIntentId: string | null = null;

    try {
      const intent = await this.auditService.recordPendingIntent({
        guildId: auth.guildId,
        actorId: auth.userId,
        action: "permissions.grant",
        targetServerId: resolvedServer.id,
        targetRoleId: role?.id ?? null,
        targetUserId: user?.id ?? null,
        targetName: `${actionInput} (${resolvedServer.label})`,
        metadata: {
          effect: "GRANT",
          targetType,
          scope: resolvedServer.id ?? GUILD_SCOPE_KEY,
        },
      });
      auditIntentId = intent.id;

      await this.authService.setPermissionOverride({
        guildId: auth.guildId,
        actorId: auth.userId,
        context: auth.context,
        targetType,
        targetId,
        action: actionInput,
        effect: "GRANT",
        serverMappingId: resolvedServer.id,
      });

      await this.auditService.finalizeOutcome(intent.id, auth.guildId, {
        outcome: "CONFIRMED",
      });

      const targetMention = role ? `<@&${role.id}>` : `<@${user!.id}>`;
      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyInfo("Permission Granted", [
          `**Target:** ${targetMention}`,
          `**Action:** \`${actionInput}\``,
          `**Scope:** ${resolvedServer.label}`,
        ]),
      );
    } catch (error) {
      if (error instanceof AuditPersistenceError) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          replyError("Audit Required", error.userMessage),
        );
        return;
      }

      const msg =
        error instanceof PermissionConfigurationError || error instanceof PermissionDeniedError
          ? error.message
          : "Could not grant permission override right now.";

      if (auditIntentId) {
        await this.auditService.finalizeOutcome(auditIntentId, auth.guildId, {
          outcome: error instanceof PermissionDeniedError ? "REJECTED" : "FAILED",
          failureReason: msg,
        });
      }

      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError("Grant Failed", msg),
      );
    }
  }

  public async handleGrantRolePick(
    interaction: RoleSelectMenuInteraction,
    sessionId: string,
  ): Promise<void> {
    const preAuth = await this.authorizeOrDeny(interaction, "permissions.grant");
    if (!preAuth.allowed) return;

    const lookup = this.sessions.consume(
      sessionId,
      "perm_grant_role",
      preAuth.userId,
      preAuth.guildId,
    );
    if (lookup.status === "unauthorized") {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError("Session Unauthorized", "Only the initiating user can choose this role."),
      );
      return;
    }
    if (lookup.status !== "ok") {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError("Session Expired", "This role selection session has expired."),
      );
      return;
    }

    const auth =
      lookup.session.serverMappingId !== null
        ? await this.authorizeOrDeny(
            interaction,
            "permissions.grant",
            lookup.session.serverMappingId,
          )
        : preAuth;
    if (!auth.allowed) return;

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);
    const roleId = interaction.values[0];
    if (!roleId) {
      await safeUpdate(
        interaction as unknown as RespondingInteraction,
        errorPayload("No Role Selected", "Please select a valid Discord role."),
      );
      return;
    }

    await this.executeRoleGrant({
      interaction: interaction as unknown as RespondingInteraction,
      guildId: auth.guildId,
      userId: auth.userId,
      context: auth.context,
      roleId,
      level: lookup.session.level,
      serverMappingId: lookup.session.serverMappingId,
      serverLabel: lookup.session.serverLabel,
      useUpdate: true,
    });
  }

  private async executeRoleGrant(params: {
    interaction: RespondingInteraction;
    guildId: string;
    userId: string;
    context: AuthorizationEvaluationContext;
    roleId: string;
    level: PanelCordPermissionLevel;
    serverMappingId: string | null;
    serverLabel: string;
    useUpdate?: boolean;
  }): Promise<void> {
    let auditIntentId: string | null = null;

    try {
      const intent = await this.auditService.recordPendingIntent({
        guildId: params.guildId,
        actorId: params.userId,
        action: "permissions.grant",
        targetServerId: params.serverMappingId,
        targetRoleId: params.roleId,
        targetName: `${params.level} (${params.serverLabel})`,
        metadata: {
          level: params.level,
          scope: params.serverMappingId ?? GUILD_SCOPE_KEY,
        },
      });
      auditIntentId = intent.id;

      await this.authService.assignRole({
        guildId: params.guildId,
        actorId: params.userId,
        context: params.context,
        roleId: params.roleId,
        level: params.level,
        serverMappingId: params.serverMappingId,
      });

      await this.auditService.finalizeOutcome(intent.id, params.guildId, {
        outcome: "CONFIRMED",
      });

      await this.sendSetupResponse(
        params.interaction,
        params.useUpdate,
        "info",
        "Role Level Assigned",
        [
          `**Role:** <@&${params.roleId}>`,
          `**Level:** ${params.level}`,
          `**Scope:** ${params.serverLabel}`,
        ],
      );
    } catch (error) {
      if (error instanceof AuditPersistenceError) {
        await this.sendSetupResponse(
          params.interaction,
          params.useUpdate,
          "error",
          "Audit Required",
          error.userMessage,
        );
        return;
      }

      const msg =
        error instanceof PermissionConfigurationError || error instanceof PermissionDeniedError
          ? error.message
          : "Could not assign role permissions right now.";

      if (auditIntentId) {
        await this.auditService.finalizeOutcome(auditIntentId, params.guildId, {
          outcome: error instanceof PermissionDeniedError ? "REJECTED" : "FAILED",
          failureReason: msg,
        });
      }

      await this.sendSetupResponse(
        params.interaction,
        params.useUpdate,
        "error",
        "Role Assignment Failed",
        msg,
      );
    }
  }

  private async handleRevokeCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const mode = interaction.options.getString("mode") ?? "remove";
    const role = interaction.options.getRole("role");
    const user = interaction.options.getUser("user");
    const actionInput = interaction.options.getString("action")?.trim();
    const serverInput = interaction.options.getString("server");

    const preAuth = await this.authorizeOrDeny(interaction, "permissions.revoke");
    if (!preAuth.allowed) return;

    if (role && user) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError("Conflicting Targets", "Specify either a `role` or a `user`, not both."),
      );
      return;
    }
    if (!role && !user) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError("Target Required", "Specify a Discord `role` or `user`."),
      );
      return;
    }

    let resolvedServer: { id: string | null; label: string } = {
      id: null,
      label: "Guild-wide",
    };
    if (serverInput) {
      try {
        resolvedServer = await this.resolveOptionalServer(preAuth.guildId, serverInput);
      } catch (error) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          replyError(
            "Invalid Server",
            error instanceof Error ? error.message : "Could not find the specified linked server.",
          ),
        );
        return;
      }
    }

    const auth =
      resolvedServer.id !== null
        ? await this.authorizeOrDeny(interaction, "permissions.revoke", resolvedServer.id)
        : preAuth;
    if (!auth.allowed) return;

    if (mode === "deny") {
      if (!actionInput || !isKnownPermissionAction(actionInput)) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          replyError(
            "Action Required for Explicit Deny",
            "Specify a valid `action` to place an explicit denial.",
          ),
        );
        return;
      }

      const targetType: OverrideTargetType = role ? "ROLE" : "USER";
      const targetId = role ? role.id : user!.id;
      const targetMention = role ? `<@&${role.id}>` : `<@${user!.id}>`;

      const sessionId = this.sessions.create<DestructiveConfirmSession>({
        kind: "perm_confirm",
        userId: auth.userId,
        guildId: auth.guildId,
        operation: {
          type: "deny_override",
          targetType,
          targetId,
          action: actionInput,
          serverMappingId: resolvedServer.id,
          serverLabel: resolvedServer.label,
        },
      });

      await this.presentConfirmation(
        interaction,
        sessionId,
        "Confirm Explicit Permission Denial",
        [
          `This will add an explicit **DENY** for \`${actionInput}\`:`,
          `**Target:** ${targetMention}`,
          `**Scope:** ${resolvedServer.label}`,
          "",
          "Explicit denials override ordinary role grants within this scope.",
        ],
        "Confirm Deny",
      );
      return;
    }

    if (actionInput) {
      if (!isKnownPermissionAction(actionInput)) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          replyError("Unknown Action", `Unknown permission action "${actionInput}".`),
        );
        return;
      }

      const targetType: OverrideTargetType = role ? "ROLE" : "USER";
      const targetId = role ? role.id : user!.id;
      const targetMention = role ? `<@&${role.id}>` : `<@${user!.id}>`;

      const sessionId = this.sessions.create<DestructiveConfirmSession>({
        kind: "perm_confirm",
        userId: auth.userId,
        guildId: auth.guildId,
        operation: {
          type: "clear_override",
          targetType,
          targetId,
          action: actionInput,
          serverMappingId: resolvedServer.id,
          serverLabel: resolvedServer.label,
        },
      });

      await this.presentConfirmation(
        interaction,
        sessionId,
        "Confirm Override Removal",
        [
          `Remove explicit override for \`${actionInput}\`:`,
          `**Target:** ${targetMention}`,
          `**Scope:** ${resolvedServer.label}`,
        ],
        "Confirm Remove",
      );
      return;
    }

    if (!role) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError(
          "Action Required",
          "Specify an `action` when removing an override for a specific user.",
        ),
      );
      return;
    }

    const sessionId = this.sessions.create<DestructiveConfirmSession>({
      kind: "perm_confirm",
      userId: auth.userId,
      guildId: auth.guildId,
      operation: {
        type: "revoke_role",
        roleId: role.id,
        serverMappingId: resolvedServer.id,
        serverLabel: resolvedServer.label,
      },
    });

    await this.presentConfirmation(
      interaction,
      sessionId,
      "Confirm Role Assignment Revocation",
      [
        `Remove PanelCord role assignment for <@&${role.id}>:`,
        `**Scope:** ${resolvedServer.label}`,
      ],
      "Confirm Revoke",
    );
  }

  private async handleResetCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const auth = await this.authorizeOrDeny(interaction, "permissions.reset");
    if (!auth.allowed) return;

    const mode = interaction.options.getString("mode") ?? "keep_initialized";
    const fullUninitialize = mode === "full_reset";

    const sessionId = this.sessions.create<DestructiveConfirmSession>({
      kind: "perm_confirm",
      userId: auth.userId,
      guildId: auth.guildId,
      operation: {
        type: "reset",
        fullUninitialize,
      },
    });

    await this.presentConfirmation(
      interaction,
      sessionId,
      "Confirm Permission Reset",
      fullUninitialize
        ? [
            "WARNING: This will delete all PanelCord role assignments, explicit overrides, **and uninitialize RBAC**.",
            "Only the guild owner or emergency administrator recovery may perform a full reset.",
          ]
        : [
            "WARNING: This will delete all PanelCord role assignments and explicit overrides in this guild.",
            "RBAC will remain initialized so Discord Manage Server does not grant unintended access; the Guild Owner and emergency Administrator recovery remain active.",
          ],
      "Confirm Reset",
    );
  }

  private async presentConfirmation(
    interaction: ChatInputCommandInteraction,
    sessionId: string,
    title: string,
    lines: string[],
    confirmLabel: string,
  ): Promise<void> {
    const embed = new EmbedBuilder()
      .setTitle(title)
      .setColor(0xf59e0b)
      .setDescription(lines.join("\n"));

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`perm:confirm:${sessionId}:yes`)
        .setLabel(confirmLabel)
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(`perm:confirm:${sessionId}:no`)
        .setLabel("Cancel")
        .setStyle(ButtonStyle.Secondary),
    );

    await safeReply(interaction as unknown as RespondingInteraction, {
      embeds: [embed],
      components: [row],
      ephemeral: true,
      allowedMentions: { parse: [] },
    });
  }

  public async handleConfirmButton(
    interaction: ButtonInteraction,
    sessionId: string,
    confirmed: boolean,
  ): Promise<void> {
    const preAuth = await this.authorizeOrDeny(interaction, "permissions.confirm");
    if (!preAuth.allowed) return;

    const lookup = this.sessions.consume(
      sessionId,
      "perm_confirm",
      preAuth.userId,
      preAuth.guildId,
    );
    if (lookup.status === "unauthorized") {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError(
          "Session Unauthorized",
          "Only the administrator who initiated this change can confirm or cancel it.",
        ),
      );
      return;
    }
    if (lookup.status !== "ok") {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError("Confirmation Expired", "This confirmation has expired or was already used."),
      );
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    if (!confirmed) {
      await safeUpdate(
        interaction as unknown as RespondingInteraction,
        infoPayload("Action Cancelled", "No permission changes were made."),
      );
      return;
    }

    const op = lookup.session.operation;
    const scopeServerId = op.type === "reset" ? null : op.serverMappingId;
    const auth =
      scopeServerId !== null
        ? await this.authorizeOrDeny(interaction, "permissions.confirm", scopeServerId)
        : preAuth;
    if (!auth.allowed) return;

    let auditIntentId: string | null = null;
    const auditAction = op.type === "reset" ? "permissions.reset" : "permissions.revoke";

    try {
      const intent = await this.auditService.recordPendingIntent({
        guildId: auth.guildId,
        actorId: auth.userId,
        action: auditAction,
        targetServerId: scopeServerId,
        targetRoleId:
          op.type === "revoke_role"
            ? op.roleId
            : op.type !== "reset" && op.targetType === "ROLE"
              ? op.targetId
              : null,
        targetUserId:
          op.type !== "reset" && op.type !== "revoke_role" && op.targetType === "USER"
            ? op.targetId
            : null,
        targetName:
          op.type === "reset"
            ? op.fullUninitialize
              ? "Full RBAC Reset"
              : "Clear Role Assignments & Overrides"
            : op.type === "revoke_role"
              ? `Revoke Role (${op.serverLabel})`
              : `${op.action} (${op.serverLabel})`,
        metadata: {
          mode: op.type,
          scope: scopeServerId ?? GUILD_SCOPE_KEY,
        },
      });
      auditIntentId = intent.id;

      if (op.type === "revoke_role") {
        const result = await this.authService.revokeRoleAssignment({
          guildId: auth.guildId,
          actorId: auth.userId,
          context: auth.context,
          roleId: op.roleId,
          serverMappingId: op.serverMappingId,
        });

        await this.auditService.finalizeOutcome(intent.id, auth.guildId, {
          outcome: result.removed ? "CONFIRMED" : "FAILED",
          failureReason: result.removed ? null : "Role assignment did not exist in target scope.",
        });

        await safeUpdate(
          interaction as unknown as RespondingInteraction,
          infoPayload(
            result.removed ? "Role Assignment Revoked" : "No Assignment Found",
            result.removed
              ? [`Removed role assignment for <@&${op.roleId}> (${op.serverLabel}).`]
              : [`<@&${op.roleId}> did not have an assignment in scope: ${op.serverLabel}.`],
          ),
        );
        return;
      }

      if (op.type === "deny_override") {
        await this.authService.setPermissionOverride({
          guildId: auth.guildId,
          actorId: auth.userId,
          context: auth.context,
          targetType: op.targetType,
          targetId: op.targetId,
          action: op.action,
          effect: "DENY",
          serverMappingId: op.serverMappingId,
        });

        await this.auditService.finalizeOutcome(intent.id, auth.guildId, {
          outcome: "CONFIRMED",
        });

        const mention = op.targetType === "ROLE" ? `<@&${op.targetId}>` : `<@${op.targetId}>`;
        await safeUpdate(
          interaction as unknown as RespondingInteraction,
          infoPayload("Explicit Denial Applied", [
            `**Target:** ${mention}`,
            `**Denied Action:** \`${op.action}\``,
            `**Scope:** ${op.serverLabel}`,
          ]),
        );
        return;
      }

      if (op.type === "clear_override") {
        const result = await this.authService.clearPermissionOverride({
          guildId: auth.guildId,
          actorId: auth.userId,
          context: auth.context,
          targetType: op.targetType,
          targetId: op.targetId,
          action: op.action,
          serverMappingId: op.serverMappingId,
        });

        await this.auditService.finalizeOutcome(intent.id, auth.guildId, {
          outcome: result.removed ? "CONFIRMED" : "FAILED",
          failureReason: result.removed ? null : "Matching override was not found.",
        });

        const mention = op.targetType === "ROLE" ? `<@&${op.targetId}>` : `<@${op.targetId}>`;
        await safeUpdate(
          interaction as unknown as RespondingInteraction,
          infoPayload(
            result.removed ? "Override Removed" : "No Override Found",
            result.removed
              ? [`Removed \`${op.action}\` override for ${mention} (${op.serverLabel}).`]
              : [`No \`${op.action}\` override existed for ${mention} (${op.serverLabel}).`],
          ),
        );
        return;
      }

      const resetResult = await this.authService.resetGuildPermissions({
        guildId: auth.guildId,
        actorId: auth.userId,
        context: auth.context,
        fullUninitialize: op.fullUninitialize,
      });

      await this.auditService.finalizeOutcome(intent.id, auth.guildId, {
        outcome: "CONFIRMED",
        metadata: {
          clearedAssignments: resetResult.clearedAssignments,
          clearedOverrides: resetResult.clearedOverrides,
          mode: resetResult.keptInitialized ? "keep_initialized" : "full_reset",
        },
      });

      await safeUpdate(
        interaction as unknown as RespondingInteraction,
        infoPayload("Permissions Reset", [
          `**Cleared Role Assignments:** ${resetResult.clearedAssignments}`,
          `**Cleared Explicit Overrides:** ${resetResult.clearedOverrides}`,
          `**RBAC State:** ${resetResult.keptInitialized ? "Initialized (Owner/Recovery active)" : "Uninitialized (Bootstrap mode)"}`,
        ]),
      );
    } catch (error) {
      if (error instanceof AuditPersistenceError) {
        await safeUpdate(
          interaction as unknown as RespondingInteraction,
          errorPayload("Audit Required", error.userMessage),
        );
        return;
      }

      const msg =
        error instanceof PermissionConfigurationError || error instanceof PermissionDeniedError
          ? error.message
          : "Could not complete the requested permission update.";

      if (auditIntentId) {
        await this.auditService.finalizeOutcome(auditIntentId, auth.guildId, {
          outcome: error instanceof PermissionDeniedError ? "REJECTED" : "FAILED",
          failureReason: msg,
        });
      }

      await safeUpdate(
        interaction as unknown as RespondingInteraction,
        errorPayload("Operation Failed", msg),
      );
    }
  }

  private async handleListCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const auth = await this.authorizeOrDeny(interaction, "permissions.list");
    if (!auth.allowed) return;

    await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });

    const serverInput = interaction.options.getString("server");
    let serverFilterId: string | null = null;
    if (serverInput) {
      try {
        const resolved = await this.resolveOptionalServer(auth.guildId, serverInput);
        serverFilterId = resolved.id;
      } catch (error) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          replyError(
            "Invalid Server",
            error instanceof Error ? error.message : "Could not find the specified linked server.",
          ),
        );
        return;
      }
    }

    try {
      const [snapshot, mappings] = await Promise.all([
        this.authService.getGuildSnapshot(auth.guildId),
        this.mappingService.listMappings(auth.guildId),
      ]);

      const mappingNames = new Map(
        mappings.map((m) => [m.id, `${m.serverName} (${m.pterodactylServerId})`]),
      );
      const liveRoles = interaction.guild?.roles?.cache;
      const formatRole = (roleId: string): string => {
        if (liveRoles && liveRoles.size > 0 && !liveRoles.has(roleId)) {
          return `Deleted Role (\`${roleId}\`)`;
        }
        return `<@&${roleId}>`;
      };

      const filteredAssignments = serverFilterId
        ? snapshot.roleAssignments.filter(
            (a) => a.scopeKey === GUILD_SCOPE_KEY || a.scopeKey === serverFilterId,
          )
        : snapshot.roleAssignments;

      const filteredOverrides = serverFilterId
        ? snapshot.permissionOverrides.filter(
            (o) => o.scopeKey === GUILD_SCOPE_KEY || o.scopeKey === serverFilterId,
          )
        : snapshot.permissionOverrides;

      const roleLines = filteredAssignments.slice(0, 20).map((a) => {
        const scope =
          a.scopeKey === GUILD_SCOPE_KEY
            ? "Guild-wide"
            : sanitizeAuditText(mappingNames.get(a.scopeKey) ?? a.scopeKey, 50);
        return `• ${formatRole(a.roleId)} — **${a.level}** (${scope})`;
      });

      const overrideLines = filteredOverrides.slice(0, 20).map((o) => {
        const target = o.targetType === "ROLE" ? formatRole(o.targetId) : `<@${o.targetId}>`;
        const scope =
          o.scopeKey === GUILD_SCOPE_KEY
            ? "Guild-wide"
            : sanitizeAuditText(mappingNames.get(o.scopeKey) ?? o.scopeKey, 50);
        return `• **${o.effect}** \`${o.action}\` -> ${target} (${scope})`;
      });

      const statusLine = snapshot.config?.initialized
        ? `Initialized (Admin recovery: ${snapshot.config.recoveryEnabled ? "Enabled" : "Disabled"})`
        : "Not initialized (Bootstrap mode active for Discord admins/Manage Server)";

      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyInfo("PanelCord Permissions", [
          `**RBAC Status:** ${statusLine}`,
          "",
          `**Role Assignments (${filteredAssignments.length}):**`,
          ...(roleLines.length > 0 ? roleLines : ["_None configured_"]),
          ...(filteredAssignments.length > 20
            ? [`_...and ${filteredAssignments.length - 20} more._`]
            : []),
          "",
          `**Explicit Overrides (${filteredOverrides.length}):**`,
          ...(overrideLines.length > 0 ? overrideLines : ["_None configured_"]),
          ...(filteredOverrides.length > 20
            ? [`_...and ${filteredOverrides.length - 20} more._`]
            : []),
        ]),
      );
    } catch (error) {
      logger.error({ guildId: auth.guildId, err: error }, "Failed to list guild permissions.");
      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError("Database Unavailable", "Could not load guild permissions right now."),
      );
    }
  }

  private async handleCheckCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const auth = await this.authorizeOrDeny(interaction, "permissions.check");
    if (!auth.allowed) return;

    await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });

    const targetUser = interaction.options.getUser("user") ?? interaction.user;
    const serverInput = interaction.options.getString("server");

    let resolvedServer: { id: string | null; label: string } = {
      id: null,
      label: "Guild-wide",
    };
    if (serverInput) {
      try {
        resolvedServer = await this.resolveOptionalServer(auth.guildId, serverInput);
      } catch (error) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          replyError(
            "Invalid Server",
            error instanceof Error ? error.message : "Could not find the specified linked server.",
          ),
        );
        return;
      }
    }

    let targetRoleIds: string[] = [...auth.context.roleIds];
    let targetHasAdmin = auth.context.hasDiscordAdministrator ?? false;
    let targetHasManageGuild = auth.context.hasDiscordManageGuild ?? false;

    if (targetUser.id !== auth.userId) {
      const guild = interaction.guild;
      if (!guild) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          replyError("Guild Unavailable", "Could not resolve target member roles."),
        );
        return;
      }
      try {
        const member =
          guild.members.cache.get(targetUser.id) ?? (await guild.members.fetch(targetUser.id));
        targetRoleIds = Array.from(member.roles.cache.keys());
        targetHasAdmin = member.permissions.has(PermissionFlagsBits.Administrator);
        targetHasManageGuild = member.permissions.has(PermissionFlagsBits.ManageGuild);
      } catch {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          replyError(
            "Member Not Found",
            `Could not inspect <@${targetUser.id}> because they could not be resolved in this guild.`,
          ),
        );
        return;
      }
    }

    try {
      const summary = await this.authService.inspectEffectivePermissions(
        {
          guildId: auth.guildId,
          userId: targetUser.id,
          roleIds: targetRoleIds,
          guildOwnerId: auth.context.guildOwnerId,
          hasDiscordAdministrator: targetHasAdmin,
          hasDiscordManageGuild: targetHasManageGuild,
          activeGuildRoleIds: auth.context.activeGuildRoleIds,
        },
        resolvedServer.id,
      );

      const allowedList =
        summary.allowedActions.length > 0
          ? summary.allowedActions.map((a) => `\`${a}\``).join(", ")
          : "_None_";
      const deniedList =
        summary.deniedActions.length > 0
          ? summary.deniedActions.map((a) => `\`${a}\``).join(", ")
          : "_None_";

      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyInfo("Effective Permissions", [
          `**User:** <@${targetUser.id}>`,
          `**Scope:** ${resolvedServer.label}`,
          `**RBAC Initialized:** ${summary.rbacInitialized ? "Yes" : "No (Bootstrap)"}`,
          `**Effective Role Level:** ${summary.effectiveLevel ?? "None"}`,
          `**Guild Owner:** ${summary.isGuildOwner ? "Yes (Recovery Guaranteed)" : "No"}`,
          "",
          `**Allowed (${summary.allowedActions.length}):**`,
          allowedList,
          "",
          `**Denied (${summary.deniedActions.length}):**`,
          deniedList,
        ]),
      );
    } catch (error) {
      logger.error(
        { guildId: auth.guildId, err: error },
        "Failed to inspect effective permissions.",
      );
      await safeReply(
        interaction as unknown as RespondingInteraction,
        replyError("Database Unavailable", "Could not evaluate effective permissions right now."),
      );
    }
  }
}

export const permissionWorkflowService = new PermissionWorkflowService();

let registeredPermissionHandlers = false;

export function registerPermissionInteractions(
  dispatcher: InteractionDispatcher = interactionDispatcher,
  service: PermissionWorkflowService = permissionWorkflowService,
): void {
  if (registeredPermissionHandlers && dispatcher === interactionDispatcher) {
    return;
  }

  dispatcher.registerSelectMenu({
    customId: /^perm:setup_role:(?<sessionId>[a-f0-9]+):(?<level>ADMIN|OPERATOR|VIEWER)$/,
    execute: async (interaction, params) => {
      if (!interaction.isRoleSelectMenu()) {
        return;
      }
      const sessionId = params?.sessionId ?? "";
      const level = (params?.level as PanelCordPermissionLevel) ?? "VIEWER";
      await service.handleSetupRoleSelect(interaction, sessionId, level);
    },
  });

  dispatcher.registerButton({
    customId: /^perm:setup_done:(?<sessionId>[a-f0-9]+):(?<action>confirm|cancel)$/,
    execute: async (interaction, params) => {
      const sessionId = params?.sessionId ?? "";
      const action = params?.action === "confirm" ? "confirm" : "cancel";
      await service.handleSetupDoneButton(interaction, sessionId, action);
    },
  });

  dispatcher.registerSelectMenu({
    customId: /^perm:grant_role_pick:(?<sessionId>[a-f0-9]+)$/,
    execute: async (interaction, params) => {
      if (!interaction.isRoleSelectMenu()) {
        return;
      }
      const sessionId = params?.sessionId ?? "";
      await service.handleGrantRolePick(interaction, sessionId);
    },
  });

  dispatcher.registerButton({
    customId: /^perm:confirm:(?<sessionId>[a-f0-9]+):(?<choice>yes|no)$/,
    execute: async (interaction, params) => {
      const sessionId = params?.sessionId ?? "";
      const confirmed = params?.choice === "yes";
      await service.handleConfirmButton(interaction, sessionId, confirmed);
    },
  });

  if (dispatcher === interactionDispatcher) {
    registeredPermissionHandlers = true;
  }
}

registerPermissionInteractions();
