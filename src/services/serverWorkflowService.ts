import crypto from "node:crypto";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type StringSelectMenuInteraction,
  type AnySelectMenuInteraction,
} from "discord.js";
import { z } from "zod";
import { PanelCredentialService } from "./pterodactyl/panelCredentialService.js";
import { ServerDiscoveryService } from "./pterodactyl/serverDiscoveryService.js";
import { ServerDetailService } from "./pterodactyl/serverDetailService.js";
import {
  formatServerChoiceLabel,
  ServerMappingService,
  type BulkLinkResult,
  type ServerMappingWithPanel,
} from "./serverMappingService.js";
import {
  ServerPowerService,
  serverPowerService,
  type PowerActionResult,
  type ServerInspectionResult,
} from "./serverPowerService.js";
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
  formatBytes,
  formatCpu,
  formatMemoryUsage,
  formatUptime,
} from "./pterodactyl/types/resources.js";
import type {
  NormalizedServer,
  NormalizedServerDetails,
  PowerSignal,
} from "./pterodactyl/types/index.js";
import type { PanelConnectionMetadata } from "./pterodactyl/types/credential.js";
import {
  AmbiguousServerMappingError,
  PanelConnectionNotFoundError,
  PterodactylAuthError,
  PterodactylError,
  PterodactylForbiddenError,
  PterodactylNetworkError,
  PterodactylNotFoundError,
  PterodactylRateLimitError,
  PterodactylServerError,
  PterodactylTimeoutError,
  PterodactylUrlError,
  ServerMappingNotFoundError,
} from "./pterodactyl/errors/index.js";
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
import { logger } from "../utils/logger.js";

export const DISCOVER_PAGE_SIZE = 10;
export const LIST_PAGE_SIZE = 10;
export const LINK_SELECT_PAGE_SIZE = 25;
export const PICKER_PAGE_SIZE = 25;
export const DEFAULT_SESSION_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_SESSIONS = 500;

export type ServerPermissionAction =
  | "view"
  | "info"
  | "discover"
  | "link"
  | "unlink"
  | "manage"
  | "status"
  | "resources"
  | "start"
  | "stop"
  | "restart"
  | "kill";
export type ServerPickerPurpose =
  "unlink" | "info" | "status" | "resources" | "start" | "stop" | "restart" | "kill";
export type LinkMode = "all" | "select";

const ACTION_TO_PERMISSION: Record<ServerPermissionAction, PermissionAction> = {
  view: PERMISSION_ACTIONS.SERVER_VIEW,
  info: PERMISSION_ACTIONS.SERVER_INFO,
  discover: PERMISSION_ACTIONS.SERVER_DISCOVER,
  link: PERMISSION_ACTIONS.SERVER_LINK,
  unlink: PERMISSION_ACTIONS.SERVER_UNLINK,
  manage: PERMISSION_ACTIONS.SERVER_LINK,
  status: PERMISSION_ACTIONS.SERVER_STATUS,
  resources: PERMISSION_ACTIONS.SERVER_RESOURCES,
  start: PERMISSION_ACTIONS.SERVER_POWER_START,
  stop: PERMISSION_ACTIONS.SERVER_POWER_STOP,
  restart: PERMISSION_ACTIONS.SERVER_POWER_RESTART,
  kill: PERMISSION_ACTIONS.SERVER_POWER_KILL,
};

const PICKER_ACTION_MAP: Record<ServerPickerPurpose, ServerPermissionAction> = {
  unlink: "unlink",
  info: "info",
  status: "status",
  resources: "resources",
  start: "start",
  stop: "stop",
  restart: "restart",
  kill: "kill",
};

const PICKER_PROMPT_MAP: Record<ServerPickerPurpose, { placeholder: string; prompt: string }> = {
  unlink: {
    placeholder: "Select a linked server to unlink...",
    prompt: "Select a linked server to unlink:",
  },
  info: {
    placeholder: "Select a linked server to inspect...",
    prompt: "Select a linked server to inspect:",
  },
  status: {
    placeholder: "Select a linked server to check status...",
    prompt: "Select a linked server to check live status:",
  },
  resources: {
    placeholder: "Select a linked server to inspect resources...",
    prompt: "Select a linked server to inspect resource usage:",
  },
  start: {
    placeholder: "Select a linked server to start...",
    prompt: "Select a linked server to start:",
  },
  stop: {
    placeholder: "Select a linked server to stop...",
    prompt: "Select a linked server to stop:",
  },
  restart: {
    placeholder: "Select a linked server to restart...",
    prompt: "Select a linked server to restart:",
  },
  kill: {
    placeholder: "Select a linked server to terminate...",
    prompt: "Select a linked server to forcefully terminate (kill):",
  },
};

interface BaseSession {
  userId: string;
  guildId: string;
  expiresAt: number;
  consumed?: boolean;
}

interface DiscoverPanelPickerSession extends BaseSession {
  kind: "discover_panel_pick";
  panels: PanelConnectionMetadata[];
}

interface DiscoverListSession extends BaseSession {
  kind: "discover_list";
  panelId: string;
  panelName: string;
  servers: NormalizedServer[];
  linkedIds: Set<string>;
  page: number;
  truncated: boolean;
}

interface LinkedServerListSession extends BaseSession {
  kind: "server_list";
  panelNameFilter?: string;
  mappings: ServerMappingWithPanel[];
  page: number;
}

interface LinkPanelPickerSession extends BaseSession {
  kind: "link_panel_pick";
  panels: PanelConnectionMetadata[];
  mode?: LinkMode;
}

interface LinkWorkflowSession extends BaseSession {
  kind: "link_workflow";
  panelId: string;
  panelName: string;
  servers: NormalizedServer[];
  existingIds: Set<string>;
  selectedIds: Set<string>;
  page: number;
  stage: "choose_mode" | "confirm_all" | "select_servers" | "review_selected";
}

interface ServerPickerSession extends BaseSession {
  kind: "server_pick";
  purpose: ServerPickerPurpose;
  mappings: ServerMappingWithPanel[];
  page: number;
}

interface UnlinkConfirmSession extends BaseSession {
  kind: "unlink_confirm";
  mapping: ServerMappingWithPanel;
}

interface KillConfirmSession extends BaseSession {
  kind: "kill_confirm";
  mapping: ServerMappingWithPanel;
  currentState?: string;
}

type WorkflowSession =
  | DiscoverPanelPickerSession
  | DiscoverListSession
  | LinkedServerListSession
  | LinkPanelPickerSession
  | LinkWorkflowSession
  | ServerPickerSession
  | UnlinkConfirmSession
  | KillConfirmSession;

type OmitSessionMeta<T> = T extends BaseSession ? Omit<T, "expiresAt" | "consumed"> : never;

export type SessionLookupResult<K extends WorkflowSession["kind"]> =
  | { status: "ok"; session: Extract<WorkflowSession, { kind: K }> }
  | { status: "expired" }
  | { status: "already_consumed" }
  | { status: "unauthorized" };

/**
 * Bounded, TTL-expiring, user+guild-scoped session store preventing memory leaks,
 * cross-guild session hijacking, and component replay attacks.
 */
export class BoundedSessionStore {
  private readonly sessions = new Map<string, WorkflowSession>();
  private readonly ttlMs: number;
  private readonly maxSize: number;

  constructor(options?: { ttlMs?: number; maxSize?: number }) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_SESSION_TTL_MS;
    this.maxSize = options?.maxSize ?? DEFAULT_MAX_SESSIONS;
  }

  public get size(): number {
    this.pruneExpired();
    return this.sessions.size;
  }

  public create(data: OmitSessionMeta<WorkflowSession>): string {
    this.pruneExpired();

    while (this.sessions.size >= this.maxSize) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey !== undefined) {
        this.sessions.delete(oldestKey);
      } else {
        break;
      }
    }

    const sessionId = crypto.randomBytes(12).toString("hex");
    const entry = {
      ...data,
      expiresAt: Date.now() + this.ttlMs,
      consumed: false,
    } as WorkflowSession;

    this.sessions.set(sessionId, entry);
    return sessionId;
  }

  public getForInteraction<K extends WorkflowSession["kind"]>(
    sessionId: string,
    expectedKind: K,
    userId: string,
    guildId: string,
  ): SessionLookupResult<K> {
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      return { status: "expired" };
    }

    if (Date.now() > entry.expiresAt) {
      this.sessions.delete(sessionId);
      return { status: "expired" };
    }

    if (entry.kind !== expectedKind) {
      return { status: "expired" };
    }

    if (entry.guildId !== guildId || entry.userId !== userId) {
      return { status: "unauthorized" };
    }

    if (entry.consumed) {
      return { status: "already_consumed" };
    }

    return {
      status: "ok",
      session: entry as Extract<WorkflowSession, { kind: K }>,
    };
  }

  public consume<K extends WorkflowSession["kind"]>(
    sessionId: string,
    expectedKind: K,
    userId: string,
    guildId: string,
  ): SessionLookupResult<K> {
    const lookup = this.getForInteraction(sessionId, expectedKind, userId, guildId);
    if (lookup.status === "ok") {
      lookup.session.consumed = true;
    }
    return lookup;
  }

  public delete(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  public clear(): void {
    this.sessions.clear();
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [id, session] of this.sessions.entries()) {
      if (now > session.expiresAt) {
        this.sessions.delete(id);
      }
    }
  }
}

export const linkModeSchema = z.enum(["all", "select"]);

export function formatConfiguredMemoryOrDiskLimit(limitMb: number | null | undefined): string {
  if (typeof limitMb !== "number" || !Number.isFinite(limitMb) || limitMb < 0) {
    return "Unknown";
  }
  if (limitMb === 0) {
    return "Unlimited";
  }
  return formatBytes(limitMb * 1024 * 1024);
}

export function formatConfiguredCpuLimit(cpuPercent: number | null | undefined): string {
  if (typeof cpuPercent !== "number" || !Number.isFinite(cpuPercent) || cpuPercent < 0) {
    return "Unknown";
  }
  if (cpuPercent === 0) {
    return "Unlimited";
  }
  return `${cpuPercent}%`;
}

export function formatFeatureLimitCount(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return "Unavailable";
  }
  return String(value);
}

export function truncateText(text: string | null | undefined, maxLength: number): string {
  if (!text) return "";
  const normalized = text.trim().replace(/\s+/g, " ");
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(1, maxLength - 1))}…`;
}

export interface ServerWorkflowServiceOptions {
  credentialService?: PanelCredentialService;
  mappingService?: ServerMappingService;
  powerService?: ServerPowerService;
  sessionStore?: BoundedSessionStore;
  authService?: AuthorizationService;
  auditService?: AuditService;
}

/**
 * Coordinates Discord-facing workflows for `/server` discovery, linking, inspection,
 * status monitoring snapshots, resource telemetry, and power management.
 */
export class ServerWorkflowService {
  private readonly credentialService: PanelCredentialService;
  private readonly mappingService: ServerMappingService;
  private readonly powerService: ServerPowerService;
  public readonly sessionStore: BoundedSessionStore;
  private readonly authService: AuthorizationService;
  private readonly auditService: AuditService;
  private readonly inFlightLinkOps = new Set<string>();

  constructor(options?: ServerWorkflowServiceOptions) {
    this.credentialService = options?.credentialService ?? new PanelCredentialService();
    this.mappingService = options?.mappingService ?? new ServerMappingService();
    this.powerService =
      options?.powerService ??
      (!options?.credentialService && !options?.mappingService
        ? serverPowerService
        : new ServerPowerService({
            credentialService: this.credentialService,
            mappingService: this.mappingService,
          }));
    this.sessionStore = options?.sessionStore ?? new BoundedSessionStore();
    this.authService = options?.authService ?? sharedAuthService;
    this.auditService = options?.auditService ?? sharedAuditService;
  }

  private getLinkLockKey(guildId: string, panelId: string): string {
    return `${guildId}:${panelId}`;
  }

  private acquireLinkLock(guildId: string, panelId: string): boolean {
    const key = this.getLinkLockKey(guildId, panelId);
    if (this.inFlightLinkOps.has(key)) {
      return false;
    }
    this.inFlightLinkOps.add(key);
    return true;
  }

  private releaseLinkLock(guildId: string, panelId: string): void {
    this.inFlightLinkOps.delete(this.getLinkLockKey(guildId, panelId));
  }

  /**
   * Authorizes Discord interactions via centralized deny-by-default RBAC.
   * When `serverMappingId` is omitted on server-targeted operations, evaluates both guild-wide
   * and per-server access so server-scoped Operators/Viewers can access authorized servers.
   */
  public async authorizeInteraction(
    interaction: ChatInputCommandInteraction | ButtonInteraction | AnySelectMenuInteraction,
    action: ServerPermissionAction,
    serverMappingId?: string | null,
  ): Promise<
    | {
        valid: true;
        guildId: string;
        userId: string;
        authorizedServerIds?: Set<string>;
        hasGuildWideAccess?: boolean;
      }
    | { valid: false }
  > {
    const responding = interaction as unknown as RespondingInteraction;
    const permissionAction = ACTION_TO_PERMISSION[action];

    if (!interaction.guildId || !interaction.user?.id) {
      await safeReply(
        responding,
        createErrorPayload("❌ This command can only be used within a Discord server.", true),
      );
      return { valid: false };
    }

    const context = extractAuthorizationContext(interaction, serverMappingId ?? null);

    if (serverMappingId || action === "discover" || action === "link" || action === "manage") {
      const decision = await this.authService.authorize(context, permissionAction);
      if (!decision.allowed) {
        await this.auditService.recordEvent({
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: "authorization.denied",
          outcome: "REJECTED",
          targetServerId: serverMappingId ?? null,
          failureReason: decision.reason,
          metadata: {
            requestedAction: permissionAction,
            source: decision.source,
          },
          deliverToChannel: false,
        });

        await safeReply(responding, createErrorPayload(`❌ ${decision.reason}`, true));
        return { valid: false };
      }

      return {
        valid: true,
        guildId: interaction.guildId,
        userId: interaction.user.id,
        hasGuildWideAccess: serverMappingId ? undefined : true,
      };
    }

    let mappings: ServerMappingWithPanel[];
    try {
      mappings = await this.mappingService.listMappings(interaction.guildId);
    } catch {
      const decision = await this.authService.authorize(context, permissionAction);
      if (!decision.allowed) {
        await safeReply(responding, createErrorPayload(`❌ ${decision.reason}`, true));
        return { valid: false };
      }
      return {
        valid: true,
        guildId: interaction.guildId,
        userId: interaction.user.id,
        hasGuildWideAccess: true,
      };
    }

    const access = await this.authService.filterAuthorizedServerIds(
      context,
      permissionAction,
      mappings.map((m) => m.id),
    );

    if (!access.hasAnyAccess) {
      const decision = await this.authService.authorize(context, permissionAction);
      await this.auditService.recordEvent({
        guildId: interaction.guildId,
        actorId: interaction.user.id,
        action: "authorization.denied",
        outcome: "REJECTED",
        failureReason: decision.reason,
        metadata: {
          requestedAction: permissionAction,
          source: decision.source,
        },
        deliverToChannel: false,
      });

      await safeReply(responding, createErrorPayload(`❌ ${decision.reason}`, true));
      return { valid: false };
    }

    return {
      valid: true,
      guildId: interaction.guildId,
      userId: interaction.user.id,
      authorizedServerIds: access.authorizedServerIds,
      hasGuildWideAccess: access.hasGuildWideAccess,
    };
  }

  private filterAuthorizedMappings(
    mappings: ServerMappingWithPanel[],
    auth: { authorizedServerIds?: Set<string>; hasGuildWideAccess?: boolean },
  ): ServerMappingWithPanel[] {
    if (auth.authorizedServerIds) {
      return mappings.filter((m) => auth.authorizedServerIds!.has(m.id));
    }
    if (auth.hasGuildWideAccess) {
      return mappings;
    }
    return [];
  }

  public async handleCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const subcommand = interaction.options.getSubcommand(false);
    if (!subcommand) {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload(
          "Please specify a valid subcommand (`discover`, `list`, `link`, `unlink`, `info`, `status`, `resources`, `start`, `stop`, `restart`, or `kill`).",
          true,
        ),
      );
      return;
    }

    switch (subcommand) {
      case "discover":
        await this.handleDiscoverCommand(interaction);
        break;
      case "list":
        await this.handleListCommand(interaction);
        break;
      case "link":
        await this.handleLinkCommand(interaction);
        break;
      case "unlink":
        await this.handleUnlinkCommand(interaction);
        break;
      case "info":
        await this.handleInfoCommand(interaction);
        break;
      case "status":
        await this.handleStatusCommand(interaction);
        break;
      case "resources":
        await this.handleResourcesCommand(interaction);
        break;
      case "start":
      case "stop":
      case "restart":
      case "kill":
        await this.handlePowerCommand(interaction, subcommand);
        break;
      default:
        await safeReply(
          interaction as unknown as RespondingInteraction,
          createErrorPayload(`Unknown server subcommand "${subcommand}".`, true),
        );
        break;
    }
  }

  // =========================================================================
  // /server discover [panel]
  // =========================================================================

  public async handleDiscoverCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const auth = await this.authorizeInteraction(interaction, "discover");
    if (!auth.valid) return;

    await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });

    const requestedPanel = interaction.options.getString("panel")?.trim();

    try {
      const panels = await this.credentialService.listConnections(auth.guildId);
      if (panels.length === 0) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          createInfoPayload(
            "No Pterodactyl panels are currently connected to this server.\n\nUse `/panel connect` to connect a panel first.",
            true,
          ),
        );
        return;
      }

      const targetPanel = this.findPanelByQuery(panels, requestedPanel);
      if (requestedPanel && !targetPanel) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          createErrorPayload(
            `❌ No connected panel found matching "${requestedPanel}". Use \`/panel list\` to view connected panels.`,
            true,
          ),
        );
        return;
      }

      if (!targetPanel) {
        // Multiple panels available and none specified -> render panel selector
        const sessionId = this.sessionStore.create({
          kind: "discover_panel_pick",
          userId: auth.userId,
          guildId: auth.guildId,
          panels: panels.slice(0, PICKER_PAGE_SIZE),
        });

        const select = this.buildPanelSelectMenu(
          `srv_disc_pick:${sessionId}`,
          "Select a panel to discover servers...",
          panels,
        );
        const row = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);

        await safeReply(interaction as unknown as RespondingInteraction, {
          content: "🔍 Select a connected Pterodactyl panel to discover accessible servers:",
          components: [row],
          ephemeral: true,
        });
        return;
      }

      await this.executeDiscoveryAndReply(interaction, auth.guildId, auth.userId, targetPanel);
    } catch (error) {
      await this.replyWithSanitizedError(interaction, error, "discover servers", {
        guildId: auth.guildId,
      });
    }
  }

  private async executeDiscoveryAndReply(
    interaction: ChatInputCommandInteraction | StringSelectMenuInteraction,
    guildId: string,
    userId: string,
    panel: PanelConnectionMetadata,
  ): Promise<void> {
    const discovery = await this.credentialService.executeWithClient(guildId, panel.id, (client) =>
      ServerDiscoveryService.discoverServers(client),
    );

    if (discovery.servers.length === 0) {
      const payload = createInfoPayload(
        `No accessible servers were found on panel **${panel.name}** for your configured API key.`,
        true,
      );
      if (interaction.isAnySelectMenu?.()) {
        await safeUpdate(interaction as unknown as RespondingInteraction, {
          ...payload,
          components: [],
        });
      } else {
        await safeReply(interaction as unknown as RespondingInteraction, payload);
      }
      return;
    }

    const existingMappings = await this.mappingService.listMappings(guildId, {
      panelConnectionId: panel.id,
    });
    const linkedIds = new Set(existingMappings.map((m) => m.pterodactylServerId));

    const sessionId = this.sessionStore.create({
      kind: "discover_list",
      userId,
      guildId,
      panelId: panel.id,
      panelName: panel.name,
      servers: discovery.servers,
      linkedIds,
      page: 0,
      truncated: discovery.truncated,
    });

    const sessionLookup = this.sessionStore.getForInteraction(
      sessionId,
      "discover_list",
      userId,
      guildId,
    );
    if (sessionLookup.status !== "ok") return;

    const payload = this.renderDiscoveryPage(sessionId, sessionLookup.session);

    if (interaction.isAnySelectMenu?.()) {
      await safeUpdate(interaction as unknown as RespondingInteraction, payload);
    } else {
      await safeReply(interaction as unknown as RespondingInteraction, {
        ...payload,
        ephemeral: true,
      });
    }
  }

  private renderDiscoveryPage(sessionId: string, session: DiscoverListSession) {
    const totalPages = Math.max(1, Math.ceil(session.servers.length / DISCOVER_PAGE_SIZE));
    const page = Math.min(Math.max(session.page, 0), totalPages - 1);
    const start = page * DISCOVER_PAGE_SIZE;
    const pageItems = session.servers.slice(start, start + DISCOVER_PAGE_SIZE);

    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle(`🔍 Discovered Servers — ${session.panelName}`)
      .setDescription(
        `Accessible servers from **${session.panelName}**.` +
          (session.truncated
            ? "\n*Note: Discovery reached the maximum page limit; results may be truncated.*"
            : "") +
          "\n*Discovered servers are not linked automatically. Use `/server link` to link servers.*",
      )
      .setTimestamp();

    for (const srv of pageItems) {
      const isLinked = session.linkedIds.has(srv.identifier);
      const flags: string[] = [isLinked ? "🔗 Linked" : "Unlinked"];
      if (srv.isSuspended) flags.push("Suspended");
      if (srv.isInstalling) flags.push("Installing");
      if (srv.isTransferring) flags.push("Transferring");
      flags.push(srv.isOwner ? "Owner" : "Subuser");

      const desc = srv.description ? `\n• *${truncateText(srv.description, 100)}*` : "";
      embed.addFields({
        name: `🖥️ ${truncateText(srv.name, 80)} (${srv.identifier})`,
        value: `• **Panel:** ${session.panelName} • **Node:** ${srv.node}\n• **Status:** ${flags.join(" • ")}${desc}`,
        inline: false,
      });
    }

    embed.setFooter({
      text: `Page ${page + 1} of ${totalPages} • ${session.servers.length} accessible server(s)`,
    });

    const components: ActionRowBuilder<ButtonBuilder>[] = [];
    if (totalPages > 1) {
      components.push(
        this.buildPaginationRow(
          `srv_disc_page:${sessionId}:prev`,
          `srv_disc_page:${sessionId}:next`,
          page,
          totalPages,
        ),
      );
    }

    return { embeds: [embed], components };
  }

  public async handleDiscoverPanelSelect(
    interaction: StringSelectMenuInteraction,
    params: { sessionId?: string },
  ): Promise<void> {
    const auth = await this.authorizeInteraction(interaction, "discover");
    if (!auth.valid) return;

    const sessionId = params.sessionId ?? "";
    const lookup = this.sessionStore.consume(
      sessionId,
      "discover_panel_pick",
      auth.userId,
      auth.guildId,
    );

    if (lookup.status !== "ok") {
      await this.replySessionInvalid(interaction, lookup.status);
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    const selectedPanelId = interaction.values[0];
    const panel = lookup.session.panels.find((p) => p.id === selectedPanelId);
    if (!panel) {
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        ...createErrorPayload("❌ Selected panel is no longer valid.", true),
        components: [],
      });
      return;
    }

    try {
      await this.executeDiscoveryAndReply(interaction, auth.guildId, auth.userId, panel);
    } catch (error) {
      await this.replyWithSanitizedError(interaction, error, "discover servers", {
        guildId: auth.guildId,
        useUpdate: true,
      });
    }
  }

  public async handleDiscoverPageButton(
    interaction: ButtonInteraction,
    params: { sessionId?: string; dir?: string },
  ): Promise<void> {
    const auth = await this.authorizeInteraction(interaction, "discover");
    if (!auth.valid) return;

    const sessionId = params.sessionId ?? "";
    const lookup = this.sessionStore.getForInteraction(
      sessionId,
      "discover_list",
      auth.userId,
      auth.guildId,
    );

    if (lookup.status !== "ok") {
      await this.replySessionInvalid(interaction, lookup.status);
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    const totalPages = Math.max(1, Math.ceil(lookup.session.servers.length / DISCOVER_PAGE_SIZE));
    lookup.session.page =
      params.dir === "next"
        ? Math.min(lookup.session.page + 1, totalPages - 1)
        : Math.max(lookup.session.page - 1, 0);

    await safeUpdate(
      interaction as unknown as RespondingInteraction,
      this.renderDiscoveryPage(sessionId, lookup.session),
    );
  }

  // =========================================================================
  // /server list [panel]
  // =========================================================================

  public async handleListCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const auth = await this.authorizeInteraction(interaction, "view");
    if (!auth.valid) return;

    await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });

    const panelQuery = interaction.options.getString("panel")?.trim();

    try {
      let panelConnectionId: string | undefined;
      let panelNameFilter: string | undefined;

      if (panelQuery) {
        const panels = await this.credentialService.listConnections(auth.guildId);
        const matched = this.findPanelByQuery(panels, panelQuery);
        if (!matched) {
          await safeReply(
            interaction as unknown as RespondingInteraction,
            createErrorPayload(
              `❌ No connected panel found matching "${panelQuery}". Use \`/panel list\` to view available panels.`,
              true,
            ),
          );
          return;
        }
        panelConnectionId = matched.id;
        panelNameFilter = matched.name;
      }

      const allMappings = await this.mappingService.listMappings(auth.guildId, {
        panelConnectionId,
      });
      const mappings = this.filterAuthorizedMappings(allMappings, auth);

      if (mappings.length === 0) {
        const suffix = panelNameFilter ? ` for panel **${panelNameFilter}**` : "";
        await safeReply(
          interaction as unknown as RespondingInteraction,
          createInfoPayload(
            auth.hasGuildWideAccess
              ? `No Pterodactyl servers are currently linked${suffix}.\n\nUse \`/server discover\` or \`/server link\` to link accessible servers.`
              : `You do not have access to any linked servers${suffix}.`,
            true,
          ),
        );
        return;
      }

      const totalPages = Math.ceil(mappings.length / LIST_PAGE_SIZE);
      if (totalPages <= 1) {
        const embed = this.renderServerListEmbed(mappings, 0, totalPages, panelNameFilter);
        await safeReply(interaction as unknown as RespondingInteraction, {
          embeds: [embed],
          ephemeral: true,
        });
        return;
      }

      const sessionId = this.sessionStore.create({
        kind: "server_list",
        userId: auth.userId,
        guildId: auth.guildId,
        panelNameFilter,
        mappings,
        page: 0,
      });

      const embed = this.renderServerListEmbed(mappings, 0, totalPages, panelNameFilter);
      const row = this.buildPaginationRow(
        `srv_list_page:${sessionId}:prev`,
        `srv_list_page:${sessionId}:next`,
        0,
        totalPages,
      );

      await safeReply(interaction as unknown as RespondingInteraction, {
        embeds: [embed],
        components: [row],
        ephemeral: true,
      });
    } catch (error) {
      await this.replyWithSanitizedError(interaction, error, "list linked servers", {
        guildId: auth.guildId,
      });
    }
  }

  private renderServerListEmbed(
    mappings: ServerMappingWithPanel[],
    page: number,
    totalPages: number,
    panelNameFilter?: string,
  ): EmbedBuilder {
    const start = page * LIST_PAGE_SIZE;
    const pageItems = mappings.slice(start, start + LIST_PAGE_SIZE);

    const title = panelNameFilter
      ? `Linked Servers — ${panelNameFilter} (${mappings.length})`
      : `Linked Servers (${mappings.length})`;

    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle(`🔗 ${title}`)
      .setDescription("Servers currently linked to this Discord server.")
      .setTimestamp();

    for (const m of pageItems) {
      embed.addFields({
        name: `🖥️ ${truncateText(m.serverName, 80)} [${m.pterodactylServerId}]`,
        value: `• **Panel:** ${m.panelName}\n• **Mapping ID:** \`${m.id}\`\n• **Linked:** <t:${Math.floor(m.createdAt.getTime() / 1000)}:R>`,
        inline: false,
      });
    }

    embed.setFooter({
      text: `Page ${page + 1} of ${totalPages} • Use /server info or /server unlink`,
    });

    return embed;
  }

  public async handleListPageButton(
    interaction: ButtonInteraction,
    params: { sessionId?: string; dir?: string },
  ): Promise<void> {
    const auth = await this.authorizeInteraction(interaction, "view");
    if (!auth.valid) return;

    const sessionId = params.sessionId ?? "";
    const lookup = this.sessionStore.getForInteraction(
      sessionId,
      "server_list",
      auth.userId,
      auth.guildId,
    );

    if (lookup.status !== "ok") {
      await this.replySessionInvalid(interaction, lookup.status);
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    const visibleMappings = this.filterAuthorizedMappings(lookup.session.mappings, auth);
    if (visibleMappings.length === 0) {
      this.sessionStore.delete(sessionId);
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        ...createErrorPayload("❌ Your access to these linked servers has been revoked.", true),
        embeds: [],
        components: [],
      });
      return;
    }

    const totalPages = Math.max(1, Math.ceil(visibleMappings.length / LIST_PAGE_SIZE));
    lookup.session.mappings = visibleMappings;
    lookup.session.page =
      params.dir === "next"
        ? Math.min(lookup.session.page + 1, totalPages - 1)
        : Math.max(lookup.session.page - 1, 0);

    const embed = this.renderServerListEmbed(
      visibleMappings,
      lookup.session.page,
      totalPages,
      lookup.session.panelNameFilter,
    );
    const row = this.buildPaginationRow(
      `srv_list_page:${sessionId}:prev`,
      `srv_list_page:${sessionId}:next`,
      lookup.session.page,
      totalPages,
    );

    await safeUpdate(interaction as unknown as RespondingInteraction, {
      embeds: [embed],
      components: [row],
    });
  }

  // =========================================================================
  // /server link [panel] [mode]
  // =========================================================================

  public async handleLinkCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const auth = await this.authorizeInteraction(interaction, "link");
    if (!auth.valid) return;

    await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });

    const requestedPanel = interaction.options.getString("panel")?.trim();
    const rawMode = interaction.options.getString("mode")?.trim();

    let requestedMode: LinkMode | undefined;
    if (rawMode) {
      const parsedMode = linkModeSchema.safeParse(rawMode);
      if (!parsedMode.success) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          createErrorPayload('❌ Invalid link mode. Must be "all" or "select".', true),
        );
        return;
      }
      requestedMode = parsedMode.data;
    }

    try {
      const panels = await this.credentialService.listConnections(auth.guildId);
      if (panels.length === 0) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          createInfoPayload(
            "No Pterodactyl panels are currently connected to this server.\n\nUse `/panel connect` to connect a panel first.",
            true,
          ),
        );
        return;
      }

      const targetPanel = this.findPanelByQuery(panels, requestedPanel);
      if (requestedPanel && !targetPanel) {
        await safeReply(
          interaction as unknown as RespondingInteraction,
          createErrorPayload(`❌ No connected panel found matching "${requestedPanel}".`, true),
        );
        return;
      }

      if (!targetPanel) {
        const sessionId = this.sessionStore.create({
          kind: "link_panel_pick",
          userId: auth.userId,
          guildId: auth.guildId,
          panels: panels.slice(0, PICKER_PAGE_SIZE),
          mode: requestedMode,
        });

        const select = this.buildPanelSelectMenu(
          `srv_link_panel:${sessionId}`,
          "Select a panel to link servers from...",
          panels,
        );
        const row = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);

        await safeReply(interaction as unknown as RespondingInteraction, {
          content: "🔗 Select the Pterodactyl panel containing the servers you want to link:",
          components: [row],
          ephemeral: true,
        });
        return;
      }

      await this.startLinkSessionForPanel(
        interaction,
        auth.guildId,
        auth.userId,
        targetPanel,
        requestedMode,
      );
    } catch (error) {
      await this.replyWithSanitizedError(interaction, error, "initialize server linking", {
        guildId: auth.guildId,
      });
    }
  }

  public async handleLinkPanelSelect(
    interaction: StringSelectMenuInteraction,
    params: { sessionId?: string },
  ): Promise<void> {
    const auth = await this.authorizeInteraction(interaction, "link");
    if (!auth.valid) return;

    const sessionId = params.sessionId ?? "";
    const lookup = this.sessionStore.consume(
      sessionId,
      "link_panel_pick",
      auth.userId,
      auth.guildId,
    );

    if (lookup.status !== "ok") {
      await this.replySessionInvalid(interaction, lookup.status);
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    const panel = lookup.session.panels.find((p) => p.id === interaction.values[0]);
    if (!panel) {
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        ...createErrorPayload("❌ Selected panel is no longer available.", true),
        components: [],
      });
      return;
    }

    try {
      await this.startLinkSessionForPanel(
        interaction,
        auth.guildId,
        auth.userId,
        panel,
        lookup.session.mode,
      );
    } catch (error) {
      await this.replyWithSanitizedError(interaction, error, "discover servers for linking", {
        guildId: auth.guildId,
        useUpdate: true,
      });
    }
  }

  private async startLinkSessionForPanel(
    interaction: ChatInputCommandInteraction | StringSelectMenuInteraction,
    guildId: string,
    userId: string,
    panel: PanelConnectionMetadata,
    mode?: LinkMode,
  ): Promise<void> {
    const discovery = await this.credentialService.executeWithClient(guildId, panel.id, (client) =>
      ServerDiscoveryService.discoverServers(client),
    );

    if (discovery.servers.length === 0) {
      const payload = createInfoPayload(
        `No accessible servers were found on panel **${panel.name}** to link.`,
        true,
      );
      if (interaction.isAnySelectMenu?.()) {
        await safeUpdate(interaction as unknown as RespondingInteraction, {
          ...payload,
          components: [],
        });
      } else {
        await safeReply(interaction as unknown as RespondingInteraction, payload);
      }
      return;
    }

    const existing = await this.mappingService.listMappings(guildId, {
      panelConnectionId: panel.id,
    });
    const existingIds = new Set(existing.map((m) => m.pterodactylServerId));

    const stage: LinkWorkflowSession["stage"] =
      mode === "all" ? "confirm_all" : mode === "select" ? "select_servers" : "choose_mode";

    const sessionId = this.sessionStore.create({
      kind: "link_workflow",
      userId,
      guildId,
      panelId: panel.id,
      panelName: panel.name,
      servers: discovery.servers,
      existingIds,
      selectedIds: new Set<string>(),
      page: 0,
      stage,
    });

    const lookup = this.sessionStore.getForInteraction(sessionId, "link_workflow", userId, guildId);
    if (lookup.status !== "ok") return;

    const payload = this.renderLinkSessionView(sessionId, lookup.session);

    if (interaction.isAnySelectMenu?.()) {
      await safeUpdate(interaction as unknown as RespondingInteraction, payload);
    } else {
      await safeReply(interaction as unknown as RespondingInteraction, {
        ...payload,
        ephemeral: true,
      });
    }
  }

  private renderLinkSessionView(sessionId: string, session: LinkWorkflowSession) {
    if (session.stage === "choose_mode") {
      const newCount = session.servers.filter((s) => !session.existingIds.has(s.identifier)).length;
      const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle(`🔗 Link Servers — ${session.panelName}`)
        .setDescription(
          `Found **${session.servers.length}** accessible server(s) on **${session.panelName}** (${newCount} not yet linked).\n\n` +
            `Choose how you would like to link servers:`,
        )
        .setFooter({
          text: "Future servers created on this panel will not be linked automatically",
        });

      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`srv_link_mode:${sessionId}:all`)
          .setLabel(`Link All (${session.servers.length})`)
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`srv_link_mode:${sessionId}:select`)
          .setLabel("Select Specific Servers")
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(`srv_link_cancel:${sessionId}`)
          .setLabel("Cancel")
          .setStyle(ButtonStyle.Danger),
      );

      return { embeds: [embed], components: [row] };
    }

    if (session.stage === "confirm_all") {
      const newCount = session.servers.filter((s) => !session.existingIds.has(s.identifier)).length;
      const existingCount = session.servers.length - newCount;

      const embed = new EmbedBuilder()
        .setColor(0xfee75c)
        .setTitle(`⚠️ Confirm Link All Servers — ${session.panelName}`)
        .setDescription(
          `You are about to link all **${session.servers.length}** currently accessible server(s) from **${session.panelName}**.\n\n` +
            `• **New servers to link:** ${newCount}\n` +
            `• **Already linked (will be skipped):** ${existingCount}\n\n` +
            `*Only currently accessible servers will be linked. Future servers added to the panel will NOT be synced automatically.*`,
        )
        .setFooter({ text: "Confirm to create server mappings" });

      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`srv_link_confirm:${sessionId}`)
          .setLabel("Confirm Link All")
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`srv_link_cancel:${sessionId}`)
          .setLabel("Cancel")
          .setStyle(ButtonStyle.Secondary),
      );

      return { embeds: [embed], components: [row] };
    }

    if (session.stage === "select_servers") {
      const totalPages = Math.max(1, Math.ceil(session.servers.length / LINK_SELECT_PAGE_SIZE));
      const page = Math.min(Math.max(session.page, 0), totalPages - 1);
      const start = page * LINK_SELECT_PAGE_SIZE;
      const pageServers = session.servers.slice(start, start + LINK_SELECT_PAGE_SIZE);

      const selectedPreview = Array.from(session.selectedIds)
        .map((id) => session.servers.find((s) => s.identifier === id))
        .filter((s): s is NormalizedServer => Boolean(s))
        .slice(0, 10)
        .map((s) => `• **${truncateText(s.name, 40)}** (\`${s.identifier}\`)`)
        .join("\n");

      const extraCount = Math.max(0, session.selectedIds.size - 10);

      const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle(`🔗 Select Servers to Link — ${session.panelName}`)
        .setDescription(
          `Select one or more servers from the menu below. Selections are preserved across pages.\n\n` +
            `**Currently Selected (${session.selectedIds.size}):**\n` +
            (session.selectedIds.size > 0
              ? `${selectedPreview}${extraCount > 0 ? `\n*...and ${extraCount} more*` : ""}`
              : "*No servers selected yet*"),
        )
        .setFooter({
          text: `Page ${page + 1} of ${totalPages} • ${session.servers.length} accessible server(s)`,
        });

      const selectMenu = new StringSelectMenuBuilder()
        .setCustomId(`srv_link_select:${sessionId}`)
        .setPlaceholder(`Select servers (Page ${page + 1}/${totalPages})...`)
        .setMinValues(0)
        .setMaxValues(pageServers.length)
        .addOptions(
          pageServers.map((srv) => {
            const isLinked = session.existingIds.has(srv.identifier);
            const option = new StringSelectMenuOptionBuilder()
              .setLabel(truncateText(`${srv.name} [${srv.identifier}]`, 100))
              .setValue(srv.identifier)
              .setDescription(
                truncateText(
                  `${isLinked ? "Already Linked" : "Not Linked"} • Node: ${srv.node}`,
                  100,
                ),
              )
              .setDefault(session.selectedIds.has(srv.identifier));
            return option;
          }),
        );

      const selectRow = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(selectMenu);

      const actionButtons: ButtonBuilder[] = [];
      if (totalPages > 1) {
        actionButtons.push(
          new ButtonBuilder()
            .setCustomId(`srv_link_page:${sessionId}:prev`)
            .setLabel("◀ Prev Page")
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(page <= 0),
          new ButtonBuilder()
            .setCustomId(`srv_link_page:${sessionId}:next`)
            .setLabel("Next Page ▶")
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(page >= totalPages - 1),
        );
      }

      actionButtons.push(
        new ButtonBuilder()
          .setCustomId(`srv_link_review:${sessionId}`)
          .setLabel(`Review & Confirm (${session.selectedIds.size})`)
          .setStyle(ButtonStyle.Primary)
          .setDisabled(session.selectedIds.size === 0),
        new ButtonBuilder()
          .setCustomId(`srv_link_cancel:${sessionId}`)
          .setLabel("Cancel")
          .setStyle(ButtonStyle.Danger),
      );

      const btnRow = new ActionRowBuilder<ButtonBuilder>().addComponents(actionButtons);

      return { embeds: [embed], components: [selectRow, btnRow] };
    }

    // review_selected stage
    const selectedServers = session.servers.filter((s) => session.selectedIds.has(s.identifier));
    const newCount = selectedServers.filter((s) => !session.existingIds.has(s.identifier)).length;
    const existingCount = selectedServers.length - newCount;

    const previewLines = selectedServers
      .slice(0, 15)
      .map(
        (s) =>
          `• **${truncateText(s.name, 50)}** (\`${s.identifier}\`)${session.existingIds.has(s.identifier) ? " *(already linked — will skip)*" : ""}`,
      )
      .join("\n");
    const extra = Math.max(0, selectedServers.length - 15);

    const embed = new EmbedBuilder()
      .setColor(0xfee75c)
      .setTitle(`⚠️ Review Selected Servers — ${session.panelName}`)
      .setDescription(
        `Please review your selection before confirming:\n\n${previewLines}` +
          (extra > 0 ? `\n*...and ${extra} more*` : "") +
          `\n\n• **New mappings to create:** ${newCount}\n` +
          `• **Already linked (will skip):** ${existingCount}`,
      )
      .setFooter({ text: "Server accessibility will be revalidated on confirmation" });

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`srv_link_confirm:${sessionId}`)
        .setLabel(`Confirm Link (${selectedServers.length})`)
        .setStyle(ButtonStyle.Success)
        .setDisabled(selectedServers.length === 0),
      new ButtonBuilder()
        .setCustomId(`srv_link_back:${sessionId}`)
        .setLabel("Back to Selection")
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`srv_link_cancel:${sessionId}`)
        .setLabel("Cancel")
        .setStyle(ButtonStyle.Danger),
    );

    return { embeds: [embed], components: [row] };
  }

  public async handleLinkModeButton(
    interaction: ButtonInteraction,
    params: { sessionId?: string; mode?: string },
  ): Promise<void> {
    const auth = await this.authorizeInteraction(interaction, "link");
    if (!auth.valid) return;

    const sessionId = params.sessionId ?? "";
    const lookup = this.sessionStore.getForInteraction(
      sessionId,
      "link_workflow",
      auth.userId,
      auth.guildId,
    );

    if (lookup.status !== "ok") {
      await this.replySessionInvalid(interaction, lookup.status);
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    lookup.session.stage = params.mode === "all" ? "confirm_all" : "select_servers";

    await safeUpdate(
      interaction as unknown as RespondingInteraction,
      this.renderLinkSessionView(sessionId, lookup.session),
    );
  }

  public async handleLinkServerSelect(
    interaction: StringSelectMenuInteraction,
    params: { sessionId?: string },
  ): Promise<void> {
    const auth = await this.authorizeInteraction(interaction, "link");
    if (!auth.valid) return;

    const sessionId = params.sessionId ?? "";
    const lookup = this.sessionStore.getForInteraction(
      sessionId,
      "link_workflow",
      auth.userId,
      auth.guildId,
    );

    if (lookup.status !== "ok") {
      await this.replySessionInvalid(interaction, lookup.status);
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    const session = lookup.session;
    const totalPages = Math.max(1, Math.ceil(session.servers.length / LINK_SELECT_PAGE_SIZE));
    const page = Math.min(Math.max(session.page, 0), totalPages - 1);
    const start = page * LINK_SELECT_PAGE_SIZE;
    const currentPageServerIds = new Set(
      session.servers.slice(start, start + LINK_SELECT_PAGE_SIZE).map((s) => s.identifier),
    );

    // Replace only current page's selection state, preserving selections on all other pages
    for (const id of currentPageServerIds) {
      session.selectedIds.delete(id);
    }
    for (const val of interaction.values) {
      if (currentPageServerIds.has(val)) {
        session.selectedIds.add(val);
      }
    }

    await safeUpdate(
      interaction as unknown as RespondingInteraction,
      this.renderLinkSessionView(sessionId, session),
    );
  }

  public async handleLinkPageButton(
    interaction: ButtonInteraction,
    params: { sessionId?: string; dir?: string },
  ): Promise<void> {
    const auth = await this.authorizeInteraction(interaction, "link");
    if (!auth.valid) return;

    const sessionId = params.sessionId ?? "";
    const lookup = this.sessionStore.getForInteraction(
      sessionId,
      "link_workflow",
      auth.userId,
      auth.guildId,
    );

    if (lookup.status !== "ok") {
      await this.replySessionInvalid(interaction, lookup.status);
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    const totalPages = Math.max(
      1,
      Math.ceil(lookup.session.servers.length / LINK_SELECT_PAGE_SIZE),
    );
    lookup.session.page =
      params.dir === "next"
        ? Math.min(lookup.session.page + 1, totalPages - 1)
        : Math.max(lookup.session.page - 1, 0);

    await safeUpdate(
      interaction as unknown as RespondingInteraction,
      this.renderLinkSessionView(sessionId, lookup.session),
    );
  }

  public async handleLinkReviewOrBackButton(
    interaction: ButtonInteraction,
    params: { sessionId?: string; target: "review" | "back" },
  ): Promise<void> {
    const auth = await this.authorizeInteraction(interaction, "link");
    if (!auth.valid) return;

    const sessionId = params.sessionId ?? "";
    const lookup = this.sessionStore.getForInteraction(
      sessionId,
      "link_workflow",
      auth.userId,
      auth.guildId,
    );

    if (lookup.status !== "ok") {
      await this.replySessionInvalid(interaction, lookup.status);
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    if (params.target === "review" && lookup.session.selectedIds.size === 0) {
      await safeUpdate(
        interaction as unknown as RespondingInteraction,
        this.renderLinkSessionView(sessionId, lookup.session),
      );
      return;
    }

    lookup.session.stage = params.target === "review" ? "review_selected" : "select_servers";

    await safeUpdate(
      interaction as unknown as RespondingInteraction,
      this.renderLinkSessionView(sessionId, lookup.session),
    );
  }

  public async handleLinkCancelButton(
    interaction: ButtonInteraction,
    params: { sessionId?: string },
  ): Promise<void> {
    const auth = await this.authorizeInteraction(interaction, "link");
    if (!auth.valid) return;

    const sessionId = params.sessionId ?? "";
    const lookup = this.sessionStore.consume(sessionId, "link_workflow", auth.userId, auth.guildId);

    if (lookup.status !== "ok") {
      await this.replySessionInvalid(interaction, lookup.status);
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle("Server Linking Cancelled")
      .setDescription("No server mappings were modified.")
      .setTimestamp();

    await safeUpdate(interaction as unknown as RespondingInteraction, {
      embeds: [embed],
      components: [],
    });
  }

  public async handleLinkConfirmButton(
    interaction: ButtonInteraction,
    params: { sessionId?: string },
  ): Promise<void> {
    const auth = await this.authorizeInteraction(interaction, "link");
    if (!auth.valid) return;

    const sessionId = params.sessionId ?? "";
    const lookup = this.sessionStore.consume(sessionId, "link_workflow", auth.userId, auth.guildId);

    if (lookup.status !== "ok") {
      await this.replySessionInvalid(interaction, lookup.status);
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    const session = lookup.session;

    if (!this.acquireLinkLock(auth.guildId, session.panelId)) {
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        ...createErrorPayload(
          `⚠️ A linking operation for panel "${session.panelName}" is already in progress. Please wait and try again.`,
          true,
        ),
        components: [],
      });
      return;
    }

    let auditIntentId: string | null = null;
    try {
      const intent = await this.auditService.recordPendingIntent({
        guildId: auth.guildId,
        actorId: auth.userId,
        action: "server.link",
        targetPanelId: session.panelId,
        targetName: session.panelName,
        metadata: {
          panelName: session.panelName,
          mode: session.stage,
        },
      });
      auditIntentId = intent.id;

      // Revalidate panel ownership and server accessibility directly from Pterodactyl before persisting
      const liveDiscovery = await this.credentialService.executeWithClient(
        auth.guildId,
        session.panelId,
        (client) => ServerDiscoveryService.discoverServers(client),
      );

      const accessibleMap = new Map(liveDiscovery.servers.map((s) => [s.identifier, s]));

      const preFailed: BulkLinkResult["failed"] = [];
      let verifiedTargets: NormalizedServer[];

      if (session.stage === "confirm_all") {
        verifiedTargets = liveDiscovery.servers;
      } else {
        verifiedTargets = [];
        for (const selectedId of session.selectedIds) {
          const liveServer = accessibleMap.get(selectedId);
          if (liveServer) {
            verifiedTargets.push(liveServer);
          } else {
            const cached = session.servers.find((s) => s.identifier === selectedId);
            preFailed.push({
              pterodactylServerId: selectedId,
              serverName: cached?.name ?? selectedId,
              reason: "Server is no longer accessible with current panel permissions.",
            });
          }
        }
      }

      const linkResult = await this.mappingService.linkServers(
        auth.guildId,
        session.panelId,
        verifiedTargets.map((s) => ({
          identifier: s.identifier,
          uuid: s.uuid,
          name: s.name,
        })),
      );

      const allFailed = [...preFailed, ...linkResult.failed];
      await this.auditService.finalizeOutcome(intent.id, auth.guildId, {
        outcome: linkResult.linked.length === 0 && allFailed.length > 0 ? "FAILED" : "CONFIRMED",
        failureReason:
          linkResult.linked.length === 0 && allFailed.length > 0
            ? (allFailed[0]?.reason ?? "Server linking failed")
            : null,
        metadata: {
          linkedCount: linkResult.linked.length,
          skippedCount: linkResult.skipped.length,
          failedCount: allFailed.length,
        },
      });

      logger.info(
        {
          guildId: auth.guildId,
          panelId: session.panelId,
          userId: auth.userId,
          linkedCount: linkResult.linked.length,
          skippedCount: linkResult.skipped.length,
          failedCount: allFailed.length,
        },
        "Completed Discord server linking operation",
      );

      const embed = new EmbedBuilder()
        .setColor(allFailed.length > 0 && linkResult.linked.length === 0 ? 0xed4245 : 0x57f287)
        .setTitle(`✅ Server Linking Complete — ${session.panelName}`)
        .addFields(
          { name: "Linked", value: `${linkResult.linked.length}`, inline: true },
          { name: "Skipped (Existing)", value: `${linkResult.skipped.length}`, inline: true },
          { name: "Failed", value: `${allFailed.length}`, inline: true },
        )
        .setTimestamp();

      if (linkResult.linked.length > 0) {
        const preview = linkResult.linked
          .slice(0, 10)
          .map((m) => `• **${truncateText(m.serverName, 50)}** (\`${m.pterodactylServerId}\`)`)
          .join("\n");
        const more =
          linkResult.linked.length > 10 ? `\n*...and ${linkResult.linked.length - 10} more*` : "";
        embed.addFields({
          name: "Newly Linked Servers",
          value: `${preview}${more}`,
          inline: false,
        });
      }

      if (allFailed.length > 0) {
        const failPreview = allFailed
          .slice(0, 5)
          .map((f) => `• **${truncateText(f.serverName, 40)}**: ${f.reason}`)
          .join("\n");
        embed.addFields({ name: "Failure Details", value: failPreview, inline: false });
      }

      await safeUpdate(interaction as unknown as RespondingInteraction, {
        embeds: [embed],
        components: [],
      });
    } catch (error) {
      if (auditIntentId) {
        await this.auditService.finalizeOutcome(auditIntentId, auth.guildId, {
          outcome: "FAILED",
          failureReason: this.mapErrorToUserMessage(error, "confirm server mappings"),
        });
      }
      await this.replyWithSanitizedError(interaction, error, "confirm server mappings", {
        guildId: auth.guildId,
        useUpdate: true,
      });
    } finally {
      this.releaseLinkLock(auth.guildId, session.panelId);
    }
  }

  // =========================================================================
  // /server unlink [server]
  // =========================================================================

  public async handleUnlinkCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const auth = await this.authorizeInteraction(interaction, "unlink");
    if (!auth.valid) return;

    await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });

    const query = interaction.options.getString("server")?.trim();

    try {
      if (!query) {
        const all = this.filterAuthorizedMappings(
          await this.mappingService.listMappings(auth.guildId),
          auth,
        );
        if (all.length === 0) {
          await safeReply(
            interaction as unknown as RespondingInteraction,
            createInfoPayload("No authorized linked servers are available to unlink.", true),
          );
          return;
        }
        await this.presentServerPicker(interaction, auth.userId, auth.guildId, "unlink", all);
        return;
      }

      try {
        const mapping = await this.mappingService.resolveMapping(auth.guildId, query);
        const scopedAuth = await this.authorizeInteraction(interaction, "unlink", mapping.id);
        if (!scopedAuth.valid) return;

        await this.presentUnlinkConfirmation(
          interaction,
          auth.userId,
          auth.guildId,
          mapping,
          false,
        );
      } catch (err) {
        if (err instanceof AmbiguousServerMappingError) {
          const all = this.filterAuthorizedMappings(
            await this.mappingService.listMappings(auth.guildId),
            auth,
          );
          const matchingIds = new Set(err.matches.map((m) => m.id));
          const candidates = all.filter((m) => matchingIds.has(m.id));
          if (candidates.length === 0) {
            await this.authorizeInteraction(interaction, "unlink", err.matches[0]?.id);
            return;
          }
          await this.presentServerPicker(
            interaction,
            auth.userId,
            auth.guildId,
            "unlink",
            candidates,
            `Multiple servers match "${query}". Select the exact server to unlink:`,
          );
          return;
        }
        if (err instanceof ServerMappingNotFoundError) {
          await safeReply(
            interaction as unknown as RespondingInteraction,
            createErrorPayload(`❌ No linked server found matching "${query}".`, true),
          );
          return;
        }
        throw err;
      }
    } catch (error) {
      await this.replyWithSanitizedError(interaction, error, "prepare server unlink", {
        guildId: auth.guildId,
      });
    }
  }

  private async presentUnlinkConfirmation(
    interaction: ChatInputCommandInteraction | StringSelectMenuInteraction,
    userId: string,
    guildId: string,
    mapping: ServerMappingWithPanel,
    useUpdate: boolean,
  ): Promise<void> {
    const sessionId = this.sessionStore.create({
      kind: "unlink_confirm",
      userId,
      guildId,
      mapping,
    });

    const embed = new EmbedBuilder()
      .setColor(0xfee75c)
      .setTitle("⚠️ Confirm Server Unlink")
      .setDescription(
        `Are you sure you want to unlink **${mapping.serverName}** (\`${mapping.pterodactylServerId}\`)?\n\n` +
          `• **Panel:** ${mapping.panelName}\n` +
          `• **Mapping ID:** \`${mapping.id}\`\n\n` +
          `*This only removes PanelCord's mapping. Your actual Pterodactyl server and data will NOT be deleted or modified.*`,
      )
      .setFooter({ text: "Please confirm or cancel this action" });

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`srv_unlink_confirm:${sessionId}`)
        .setLabel("Unlink Server")
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(`srv_unlink_cancel:${sessionId}`)
        .setLabel("Cancel")
        .setStyle(ButtonStyle.Secondary),
    );

    if (useUpdate) {
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        content: "",
        embeds: [embed],
        components: [row],
      });
    } else {
      await safeReply(interaction as unknown as RespondingInteraction, {
        embeds: [embed],
        components: [row],
        ephemeral: true,
      });
    }
  }

  public async handleUnlinkActionButton(
    interaction: ButtonInteraction,
    params: { sessionId?: string; action: "confirm" | "cancel" },
  ): Promise<void> {
    const sessionId = params.sessionId ?? "";
    const userId = interaction.user?.id ?? "";
    const guildId = interaction.guildId ?? "";

    const peek = this.sessionStore.getForInteraction(sessionId, "unlink_confirm", userId, guildId);
    if (peek.status === "ok") {
      const scopedAuth = await this.authorizeInteraction(
        interaction,
        "unlink",
        peek.session.mapping.id,
      );
      if (!scopedAuth.valid) return;
    } else {
      const auth = await this.authorizeInteraction(interaction, "unlink");
      if (!auth.valid) return;
      await this.replySessionInvalid(interaction, peek.status);
      return;
    }

    const lookup = this.sessionStore.consume(sessionId, "unlink_confirm", userId, guildId);
    if (lookup.status !== "ok") {
      await this.replySessionInvalid(interaction, lookup.status);
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    if (params.action === "cancel") {
      const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle("Unlink Cancelled")
        .setDescription(
          `Server **${lookup.session.mapping.serverName}** (\`${lookup.session.mapping.pterodactylServerId}\`) remains linked.`,
        )
        .setTimestamp();

      await safeUpdate(interaction as unknown as RespondingInteraction, {
        embeds: [embed],
        components: [],
      });
      return;
    }

    let auditIntentId: string | null = null;
    try {
      const intent = await this.auditService.recordPendingIntent({
        guildId,
        actorId: userId,
        action: "server.unlink",
        targetPanelId: lookup.session.mapping.panelConnectionId,
        targetServerId: lookup.session.mapping.id,
        targetName: lookup.session.mapping.serverName,
        metadata: {
          panelName: lookup.session.mapping.panelName,
        },
      });
      auditIntentId = intent.id;

      const removed = await this.mappingService.unlinkMapping(guildId, lookup.session.mapping.id);

      await this.auditService.finalizeOutcome(intent.id, guildId, {
        outcome: "CONFIRMED",
      });

      logger.info(
        {
          guildId,
          mappingId: removed.id,
          panelId: removed.panelConnectionId,
          serverIdentifier: removed.pterodactylServerId,
          userId,
        },
        "Server mapping unlinked by user",
      );

      const embed = new EmbedBuilder()
        .setColor(0x57f287)
        .setTitle("✅ Server Unlinked")
        .setDescription(
          `Successfully unlinked **${removed.serverName}** (\`${removed.pterodactylServerId}\`) from panel **${removed.panelName}**.\n\n*Your Pterodactyl server was not modified.*`,
        )
        .setTimestamp();

      await safeUpdate(interaction as unknown as RespondingInteraction, {
        embeds: [embed],
        components: [],
      });
    } catch (error) {
      if (auditIntentId) {
        await this.auditService.finalizeOutcome(auditIntentId, guildId, {
          outcome: "FAILED",
          failureReason: this.mapErrorToUserMessage(error, "unlink server"),
        });
      }

      if (error instanceof ServerMappingNotFoundError) {
        await safeUpdate(interaction as unknown as RespondingInteraction, {
          ...createErrorPayload("⚠️ This server mapping has already been removed.", true),
          components: [],
        });
        return;
      }

      await this.replyWithSanitizedError(interaction, error, "unlink server", {
        guildId,
        useUpdate: true,
      });
    }
  }

  // =========================================================================
  // /server info [server]
  // =========================================================================

  public async handleInfoCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const auth = await this.authorizeInteraction(interaction, "info");
    if (!auth.valid) return;

    await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });

    const query = interaction.options.getString("server")?.trim();

    try {
      if (!query) {
        const all = this.filterAuthorizedMappings(
          await this.mappingService.listMappings(auth.guildId),
          auth,
        );
        if (all.length === 0) {
          await safeReply(
            interaction as unknown as RespondingInteraction,
            createInfoPayload(
              auth.hasGuildWideAccess
                ? "No servers are currently linked to this Discord server.\n\nUse `/server link` to link a server first."
                : "You do not have access to any linked servers in this Discord server.",
              true,
            ),
          );
          return;
        }
        if (all.length === 1) {
          await this.fetchAndRenderServerInfo(interaction, auth.guildId, all[0]!, false);
          return;
        }
        await this.presentServerPicker(interaction, auth.userId, auth.guildId, "info", all);
        return;
      }

      try {
        const mapping = await this.mappingService.resolveMapping(auth.guildId, query);
        const scopedAuth = await this.authorizeInteraction(interaction, "info", mapping.id);
        if (!scopedAuth.valid) return;

        await this.fetchAndRenderServerInfo(interaction, auth.guildId, mapping, false);
      } catch (err) {
        if (err instanceof AmbiguousServerMappingError) {
          const all = this.filterAuthorizedMappings(
            await this.mappingService.listMappings(auth.guildId),
            auth,
          );
          const matchingIds = new Set(err.matches.map((m) => m.id));
          const candidates = all.filter((m) => matchingIds.has(m.id));
          if (candidates.length === 0) {
            await this.authorizeInteraction(interaction, "info", err.matches[0]?.id);
            return;
          }
          if (candidates.length === 1) {
            await this.fetchAndRenderServerInfo(interaction, auth.guildId, candidates[0]!, false);
            return;
          }
          await this.presentServerPicker(
            interaction,
            auth.userId,
            auth.guildId,
            "info",
            candidates,
            `Multiple servers match "${query}". Select the exact server:`,
          );
          return;
        }
        if (err instanceof ServerMappingNotFoundError) {
          await safeReply(
            interaction as unknown as RespondingInteraction,
            createErrorPayload(`❌ No linked server found matching "${query}".`, true),
          );
          return;
        }
        throw err;
      }
    } catch (error) {
      await this.replyWithSanitizedError(interaction, error, "retrieve server info", {
        guildId: auth.guildId,
      });
    }
  }

  private async fetchAndRenderServerInfo(
    interaction: ChatInputCommandInteraction | StringSelectMenuInteraction,
    guildId: string,
    mapping: ServerMappingWithPanel,
    useUpdate: boolean,
  ): Promise<void> {
    const details = await this.credentialService.executeWithClient(
      guildId,
      mapping.panelConnectionId,
      (client) => ServerDetailService.getServerWithResources(client, mapping.pterodactylServerId),
    );

    const embed = this.buildServerInfoEmbed(mapping, details);

    if (useUpdate) {
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        content: "",
        embeds: [embed],
        components: [],
      });
    } else {
      await safeReply(interaction as unknown as RespondingInteraction, {
        embeds: [embed],
        ephemeral: true,
      });
    }
  }

  public buildServerInfoEmbed(
    mapping: ServerMappingWithPanel,
    details: NormalizedServerDetails,
  ): EmbedBuilder {
    const { server, resources, resourcesUnavailableReason } = details;

    const statusLabel = this.formatServerStateLabel(server, resources, resourcesUnavailableReason);
    const nodeLabel = server.node && server.node !== "unknown" ? server.node : "Unknown";
    const descriptionText = server.description
      ? truncateText(server.description, 300)
      : "No description set.";

    const memoryLimit = formatConfiguredMemoryOrDiskLimit(server.limits.memory);
    const diskLimit = formatConfiguredMemoryOrDiskLimit(server.limits.disk);
    const cpuLimit = formatConfiguredCpuLimit(server.limits.cpu);

    const embed = new EmbedBuilder()
      .setColor(resources?.currentState === "running" ? 0x57f287 : 0x5865f2)
      .setTitle(`🖥️ ${truncateText(server.name, 100)}`)
      .setDescription(descriptionText)
      .addFields(
        { name: "Identifier", value: `\`${server.identifier}\``, inline: true },
        { name: "Panel", value: mapping.panelName, inline: true },
        { name: "Node", value: nodeLabel, inline: true },
        { name: "Status", value: statusLabel, inline: true },
        { name: "CPU Limit", value: cpuLimit, inline: true },
        { name: "Memory Limit", value: memoryLimit, inline: true },
        { name: "Disk Limit", value: diskLimit, inline: true },
        {
          name: "Feature Limits",
          value: `Databases: **${formatFeatureLimitCount(server.featureLimits.databases)}** • Allocations: **${formatFeatureLimitCount(server.featureLimits.allocations)}** • Backups: **${formatFeatureLimitCount(server.featureLimits.backups)}**`,
          inline: false,
        },
      )
      .setFooter({ text: `Mapping ID: ${mapping.id}` })
      .setTimestamp();

    if (resources) {
      const memUsage = formatMemoryUsage(
        resources.memoryBytes,
        resources.memoryLimitBytes,
        resources.isMemoryUnlimited,
      );
      const diskUsed = formatBytes(resources.diskBytes);
      const cpuUsage = formatCpu(resources.cpuPercentage);
      const uptime = formatUptime(resources.uptimeMs);

      embed.addFields({
        name: "Live Resource Usage",
        value: `• **CPU:** ${cpuUsage}\n• **Memory:** ${memUsage}\n• **Disk:** ${diskUsed} / ${diskLimit}\n• **Uptime:** ${uptime}`,
        inline: false,
      });
    } else if (resourcesUnavailableReason) {
      embed.addFields({
        name: "Live Resource Usage",
        value: `Unavailable (${this.formatUnavailableReason(resourcesUnavailableReason)})`,
        inline: false,
      });
    }

    return embed;
  }

  // =========================================================================
  // /server status, /server resources, /server start|stop|restart|kill
  // =========================================================================

  private async resolveTargetAndRun(
    interaction: ChatInputCommandInteraction,
    purpose: ServerPickerPurpose,
    action: ServerPermissionAction,
    operationLabel: string,
    onResolved: (
      mapping: ServerMappingWithPanel,
      guildId: string,
      userId: string,
      useUpdate: boolean,
    ) => Promise<void>,
  ): Promise<void> {
    const auth = await this.authorizeInteraction(interaction, action);
    if (!auth.valid) return;

    await safeDefer(interaction as unknown as RespondingInteraction, { ephemeral: true });

    const query = interaction.options.getString("server")?.trim();

    try {
      if (!query) {
        const all = this.filterAuthorizedMappings(
          await this.mappingService.listMappings(auth.guildId),
          auth,
        );
        if (all.length === 0) {
          await safeReply(
            interaction as unknown as RespondingInteraction,
            createInfoPayload(
              auth.hasGuildWideAccess
                ? "No servers are currently linked to this Discord server.\n\nUse `/server link` to link a server first."
                : "You do not have access to perform this action on any linked server.",
              true,
            ),
          );
          return;
        }
        if (all.length === 1) {
          await onResolved(all[0]!, auth.guildId, auth.userId, false);
          return;
        }
        await this.presentServerPicker(interaction, auth.userId, auth.guildId, purpose, all);
        return;
      }

      try {
        const mapping = await this.mappingService.resolveMapping(auth.guildId, query);
        const scopedAuth = await this.authorizeInteraction(interaction, action, mapping.id);
        if (!scopedAuth.valid) return;

        await onResolved(mapping, auth.guildId, auth.userId, false);
      } catch (err) {
        if (err instanceof AmbiguousServerMappingError) {
          const all = this.filterAuthorizedMappings(
            await this.mappingService.listMappings(auth.guildId),
            auth,
          );
          const matchingIds = new Set(err.matches.map((m) => m.id));
          const candidates = all.filter((m) => matchingIds.has(m.id));
          if (candidates.length === 0) {
            await this.authorizeInteraction(interaction, action, err.matches[0]?.id);
            return;
          }
          if (candidates.length === 1) {
            await onResolved(candidates[0]!, auth.guildId, auth.userId, false);
            return;
          }
          await this.presentServerPicker(
            interaction,
            auth.userId,
            auth.guildId,
            purpose,
            candidates,
            `Multiple servers match "${query}". Select the exact server:`,
          );
          return;
        }
        if (err instanceof ServerMappingNotFoundError) {
          await safeReply(
            interaction as unknown as RespondingInteraction,
            createErrorPayload(`❌ No linked server found matching "${query}".`, true),
          );
          return;
        }
        throw err;
      }
    } catch (error) {
      await this.replyWithSanitizedError(interaction, error, operationLabel, {
        guildId: auth.guildId,
      });
    }
  }

  public async handleStatusCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    await this.resolveTargetAndRun(
      interaction,
      "status",
      "status",
      "check server status",
      async (mapping, guildId, _userId, useUpdate) => {
        await this.executeStatusAndRender(interaction, guildId, mapping, useUpdate);
      },
    );
  }

  public async handleResourcesCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    await this.resolveTargetAndRun(
      interaction,
      "resources",
      "resources",
      "inspect server resources",
      async (mapping, guildId, _userId, useUpdate) => {
        await this.executeResourcesAndRender(interaction, guildId, mapping, useUpdate);
      },
    );
  }

  public async handlePowerCommand(
    interaction: ChatInputCommandInteraction,
    signal: PowerSignal,
  ): Promise<void> {
    await this.resolveTargetAndRun(
      interaction,
      signal,
      signal,
      `${signal} server`,
      async (mapping, guildId, userId, useUpdate) => {
        if (signal === "kill") {
          await this.prepareKillConfirmation(interaction, userId, guildId, mapping, useUpdate);
          return;
        }
        await this.executePowerAndRender(interaction, guildId, userId, mapping, signal, useUpdate);
      },
    );
  }

  private async executeStatusAndRender(
    interaction: ChatInputCommandInteraction | StringSelectMenuInteraction,
    guildId: string,
    mapping: ServerMappingWithPanel,
    useUpdate: boolean,
  ): Promise<void> {
    const inspection = await this.powerService.inspectServer(guildId, mapping.id);
    const embed = this.buildServerStatusEmbed(inspection);

    if (useUpdate) {
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        content: "",
        embeds: [embed],
        components: [],
      });
    } else {
      await safeReply(interaction as unknown as RespondingInteraction, {
        embeds: [embed],
        ephemeral: true,
      });
    }
  }

  private async executeResourcesAndRender(
    interaction: ChatInputCommandInteraction | StringSelectMenuInteraction,
    guildId: string,
    mapping: ServerMappingWithPanel,
    useUpdate: boolean,
  ): Promise<void> {
    const inspection = await this.powerService.inspectServer(guildId, mapping.id);
    const embed = this.buildServerResourcesEmbed(inspection);

    if (useUpdate) {
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        content: "",
        embeds: [embed],
        components: [],
      });
    } else {
      await safeReply(interaction as unknown as RespondingInteraction, {
        embeds: [embed],
        ephemeral: true,
      });
    }
  }

  private async executePowerAndRender(
    interaction: ChatInputCommandInteraction | StringSelectMenuInteraction | ButtonInteraction,
    guildId: string,
    userId: string,
    mapping: ServerMappingWithPanel,
    signal: PowerSignal,
    useUpdate: boolean,
    confirmedKill = false,
  ): Promise<void> {
    const auditAction = `server.power.${signal}`;
    const intent = await this.auditService.recordPendingIntent({
      guildId,
      actorId: userId,
      action: auditAction,
      targetPanelId: mapping.panelConnectionId,
      targetServerId: mapping.id,
      targetName: mapping.serverName,
      metadata: {
        signal,
        panelName: mapping.panelName,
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

      const payload = this.buildPowerActionPayload(result);

      if (useUpdate) {
        await safeUpdate(interaction as unknown as RespondingInteraction, {
          content: payload.content ?? "",
          embeds: payload.embeds ?? [],
          components: [],
        });
      } else {
        await safeReply(interaction as unknown as RespondingInteraction, {
          ...payload,
          ephemeral: true,
        });
      }
    } catch (error) {
      await this.auditService.finalizeOutcome(intent.id, guildId, {
        outcome: "FAILED",
        failureReason: this.mapErrorToUserMessage(error, `${signal} server`),
      });
      throw error;
    }
  }

  private async prepareKillConfirmation(
    interaction: ChatInputCommandInteraction | StringSelectMenuInteraction,
    userId: string,
    guildId: string,
    mapping: ServerMappingWithPanel,
    useUpdate: boolean,
  ): Promise<void> {
    const eligibility = await this.powerService.checkKillEligibility(guildId, mapping.id);
    if (!eligibility.eligible && eligibility.result) {
      const payload = this.buildPowerActionPayload(eligibility.result);
      if (useUpdate) {
        await safeUpdate(interaction as unknown as RespondingInteraction, {
          content: payload.content ?? "",
          embeds: payload.embeds ?? [],
          components: [],
        });
      } else {
        await safeReply(interaction as unknown as RespondingInteraction, {
          ...payload,
          ephemeral: true,
        });
      }
      return;
    }

    const sessionId = this.sessionStore.create({
      kind: "kill_confirm",
      userId,
      guildId,
      mapping: eligibility.mapping,
      currentState: eligibility.currentState,
    });

    const stateLabel = eligibility.currentState ? `\`${eligibility.currentState}\`` : "`unknown`";
    const embed = new EmbedBuilder()
      .setColor(0xed4245)
      .setTitle(`⚠️ Confirm Forceful Server Termination (Kill)`)
      .setDescription(
        `Are you sure you want to forcefully **kill** **${eligibility.mapping.serverName}** (\`${eligibility.mapping.pterodactylServerId}\`)?\n\n` +
          `• **Panel:** ${eligibility.mapping.panelName}\n` +
          `• **Current State:** ${stateLabel}\n` +
          `• **Mapping ID:** \`${eligibility.mapping.id}\`\n\n` +
          `**WARNING:** Forcefully terminating a running server kills the container immediately without graceful shutdown and **may cause world/database corruption or data loss**. Use \`/server stop\` unless the server is unresponsive.`,
      )
      .setFooter({ text: "Only confirm if you accept the risk of data loss" });

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`srv_kill_confirm:${sessionId}`)
        .setLabel("Confirm Force Kill")
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(`srv_kill_cancel:${sessionId}`)
        .setLabel("Cancel")
        .setStyle(ButtonStyle.Secondary),
    );

    if (useUpdate) {
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        content: "",
        embeds: [embed],
        components: [row],
      });
    } else {
      await safeReply(interaction as unknown as RespondingInteraction, {
        embeds: [embed],
        components: [row],
        ephemeral: true,
      });
    }
  }

  public async handleKillActionButton(
    interaction: ButtonInteraction,
    params: { sessionId?: string; action: "confirm" | "cancel" },
  ): Promise<void> {
    const sessionId = params.sessionId ?? "";
    const userId = interaction.user?.id ?? "";
    const guildId = interaction.guildId ?? "";

    const peek = this.sessionStore.getForInteraction(sessionId, "kill_confirm", userId, guildId);
    if (peek.status === "ok") {
      const scopedAuth = await this.authorizeInteraction(
        interaction,
        "kill",
        peek.session.mapping.id,
      );
      if (!scopedAuth.valid) return;
    } else {
      const auth = await this.authorizeInteraction(interaction, "kill");
      if (!auth.valid) return;
      await this.replySessionInvalid(interaction, peek.status);
      return;
    }

    const lookup = this.sessionStore.consume(sessionId, "kill_confirm", userId, guildId);

    if (lookup.status !== "ok") {
      await this.replySessionInvalid(interaction, lookup.status);
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    if (params.action === "cancel") {
      const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle("Force Kill Cancelled")
        .setDescription(
          `Forceful termination was cancelled for **${lookup.session.mapping.serverName}** (\`${lookup.session.mapping.pterodactylServerId}\`). No power signal was sent.`,
        )
        .setTimestamp();

      await safeUpdate(interaction as unknown as RespondingInteraction, {
        content: "",
        embeds: [embed],
        components: [],
      });
      return;
    }

    try {
      await this.executePowerAndRender(
        interaction,
        guildId,
        userId,
        lookup.session.mapping,
        "kill",
        true,
        true,
      );
    } catch (error) {
      await this.replyWithSanitizedError(interaction, error, "kill server", {
        guildId,
        useUpdate: true,
      });
    }
  }

  public buildServerStatusEmbed(inspection: ServerInspectionResult): EmbedBuilder {
    const { mapping, details, observedAt } = inspection;
    const { server, resources, resourcesUnavailableReason } = details;
    const unixTs = Math.floor(observedAt.getTime() / 1000);

    const powerStateLabel =
      !resources && !server.isSuspended && !server.isInstalling && !server.isTransferring
        ? `⚠️ Unavailable (${this.formatUnavailableReason(resourcesUnavailableReason ?? "daemon_unavailable")})`
        : this.formatServerStateLabel(server, resources, resourcesUnavailableReason);
    const suspensionLabel =
      server.isSuspended || resources?.isSuspended ? "⛔ Suspended" : "✅ Active (Not suspended)";
    const provisioningLabel = server.isInstalling
      ? "⚙️ Installing"
      : server.isTransferring
        ? "🔄 Transferring"
        : "✅ Ready";

    let uptimeLabel = "Unavailable";
    if (resources) {
      if (resources.missingMetrics?.uptime) {
        uptimeLabel = "Unknown";
      } else if (resources.currentState === "offline" || resources.currentState === "stopped") {
        uptimeLabel = "0s (Offline)";
      } else {
        uptimeLabel = formatUptime(resources.uptimeMs);
      }
    }

    const color = server.isSuspended
      ? 0xed4245
      : !resources
        ? 0xfee75c
        : resources.currentState === "running"
          ? 0x57f287
          : 0x5865f2;

    const embed = new EmbedBuilder()
      .setColor(color)
      .setTitle(`📡 Server Status: ${truncateText(server.name, 90)}`)
      .addFields(
        { name: "Server Name", value: truncateText(server.name, 100), inline: true },
        { name: "Identifier", value: `\`${server.identifier}\``, inline: true },
        { name: "Associated Panel", value: mapping.panelName, inline: true },
        { name: "Power State", value: powerStateLabel, inline: true },
        { name: "Suspension Status", value: suspensionLabel, inline: true },
        { name: "Lifecycle Status", value: provisioningLabel, inline: true },
        { name: "Uptime", value: uptimeLabel, inline: true },
        { name: "Observed", value: `<t:${unixTs}:F> (<t:${unixTs}:R>)`, inline: false },
      )
      .setFooter({
        text: `Observed ${observedAt.toISOString()} • Mapping ID: ${mapping.id}`,
      })
      .setTimestamp(observedAt);

    return embed;
  }

  public buildServerResourcesEmbed(inspection: ServerInspectionResult): EmbedBuilder {
    const { mapping, details, observedAt } = inspection;
    const { server, resources, resourcesUnavailableReason } = details;
    const unixTs = Math.floor(observedAt.getTime() / 1000);

    const stateLabel = this.formatServerStateLabel(server, resources, resourcesUnavailableReason);
    const cpuLimit = formatConfiguredCpuLimit(server.limits.cpu);
    const memoryLimit = formatConfiguredMemoryOrDiskLimit(server.limits.memory);
    const diskLimit = formatConfiguredMemoryOrDiskLimit(server.limits.disk);

    let cpuValue: string;
    let memoryValue: string;
    let diskValue: string;
    let rxValue: string;
    let txValue: string;
    let uptimeValue: string;

    if (!resources) {
      const reason = this.formatUnavailableReason(
        resourcesUnavailableReason ?? "daemon_unavailable",
      );
      const unavail = `Unavailable (${reason})`;
      cpuValue = `${unavail} • Limit: ${cpuLimit}`;
      memoryValue = `${unavail} • Limit: ${memoryLimit}`;
      diskValue = `${unavail} • Limit: ${diskLimit}`;
      rxValue = unavail;
      txValue = unavail;
      uptimeValue = unavail;
    } else {
      const missing = resources.missingMetrics;
      cpuValue = missing?.cpu
        ? `Unknown / ${cpuLimit}`
        : `${formatCpu(resources.cpuPercentage)} / ${cpuLimit}`;
      memoryValue = missing?.memory
        ? `Unknown / ${memoryLimit}`
        : formatMemoryUsage(
            resources.memoryBytes,
            resources.memoryLimitBytes,
            resources.isMemoryUnlimited,
          );
      diskValue = missing?.disk
        ? `Unknown / ${diskLimit}`
        : `${formatBytes(resources.diskBytes)} / ${diskLimit}`;
      rxValue = missing?.networkRx
        ? "Unknown"
        : `${formatBytes(resources.networkRxBytes)} (cumulative)`;
      txValue = missing?.networkTx
        ? "Unknown"
        : `${formatBytes(resources.networkTxBytes)} (cumulative)`;
      uptimeValue = missing?.uptime ? "Unknown" : formatUptime(resources.uptimeMs);
    }

    const embed = new EmbedBuilder()
      .setColor(resources?.currentState === "running" ? 0x57f287 : 0x5865f2)
      .setTitle(`📊 Server Resources: ${truncateText(server.name, 90)}`)
      .setDescription(
        `Panel: **${mapping.panelName}** • Identifier: \`${server.identifier}\` • State: **${stateLabel}**`,
      )
      .addFields(
        { name: "CPU Usage / Limit", value: cpuValue, inline: true },
        { name: "Memory Usage / Limit", value: memoryValue, inline: true },
        { name: "Disk Usage / Limit", value: diskValue, inline: true },
        { name: "Network RX (Cumulative)", value: rxValue, inline: true },
        { name: "Network TX (Cumulative)", value: txValue, inline: true },
        { name: "Uptime", value: uptimeValue, inline: true },
        { name: "Observed", value: `<t:${unixTs}:F> (<t:${unixTs}:R>)`, inline: false },
      )
      .setFooter({
        text: `Cumulative network counters • Subject to upstream caching • ${observedAt.toISOString()}`,
      })
      .setTimestamp(observedAt);

    return embed;
  }

  public buildPowerActionPayload(result: PowerActionResult): {
    content?: string;
    embeds?: EmbedBuilder[];
  } {
    if (result.outcome === "accepted") {
      const embed = new EmbedBuilder()
        .setColor(0x57f287)
        .setTitle(`⚡ Power Signal Accepted: ${result.signal.toUpperCase()}`)
        .setDescription(result.message)
        .addFields(
          { name: "Server", value: truncateText(result.mapping.serverName, 100), inline: true },
          { name: "Identifier", value: `\`${result.mapping.pterodactylServerId}\``, inline: true },
          { name: "Panel", value: result.mapping.panelName, inline: true },
          {
            name: "Delivery Status",
            value: "Accepted by panel (verify live state with `/server status`)",
            inline: false,
          },
        )
        .setTimestamp();
      return { embeds: [embed] };
    }

    if (result.outcome === "uncertain") {
      const embed = new EmbedBuilder()
        .setColor(0xfee75c)
        .setTitle(`⚠️ Uncertain Operation Outcome: ${result.signal.toUpperCase()}`)
        .setDescription(result.message)
        .addFields(
          { name: "Server", value: truncateText(result.mapping.serverName, 100), inline: true },
          { name: "Panel", value: result.mapping.panelName, inline: true },
          {
            name: "Automatic Retry",
            value: "Disabled (unsafe requests are not retried automatically)",
            inline: false,
          },
        )
        .setTimestamp();
      return { embeds: [embed] };
    }

    if (result.outcome === "already_in_state") {
      return { content: createInfoPayload(result.message, true).content };
    }

    return { content: createErrorPayload(`❌ ${result.message}`, true).content };
  }

  private formatServerStateLabel(
    server: NormalizedServer,
    resources: NormalizedServerDetails["resources"],
    reason: string | null | undefined,
  ): string {
    if (server.isSuspended || resources?.isSuspended) return "⛔ Suspended";
    if (server.isInstalling) return "⚙️ Installing";
    if (server.isTransferring) return "🔄 Transferring";
    if (resources) {
      if (resources.missingMetrics?.state) return "❓ Unknown";
      const s = resources.currentState;
      if (s === "running") return "🟢 Running";
      if (s === "starting") return "🟡 Starting";
      if (s === "stopping") return "🟠 Stopping";
      if (s === "offline" || s === "stopped") return "⚫ Offline";
      if (s === "unknown") return "❓ Unknown";
      return s;
    }
    if (reason) {
      return `⚠️ ${this.formatUnavailableReason(reason)}`;
    }
    return "❓ Unknown";
  }

  private formatUnavailableReason(reason: string): string {
    switch (reason) {
      case "suspended":
        return "Server suspended";
      case "installing":
        return "Server installing";
      case "transferring":
        return "Server transferring";
      case "daemon_unavailable":
        return "Node daemon unreachable";
      default:
        return "Unavailable";
    }
  }

  // =========================================================================
  // Shared Server Picker (reused across unlink, info, status, resources, and power actions)
  // =========================================================================

  private async presentServerPicker(
    interaction: ChatInputCommandInteraction,
    userId: string,
    guildId: string,
    purpose: ServerPickerPurpose,
    mappings: ServerMappingWithPanel[],
    promptText?: string,
  ): Promise<void> {
    const sessionId = this.sessionStore.create({
      kind: "server_pick",
      purpose,
      userId,
      guildId,
      mappings,
      page: 0,
    });

    const lookup = this.sessionStore.getForInteraction(sessionId, "server_pick", userId, guildId);
    if (lookup.status !== "ok") return;

    const payload = this.renderServerPickerView(sessionId, lookup.session, promptText);
    await safeReply(interaction as unknown as RespondingInteraction, {
      ...payload,
      ephemeral: true,
    });
  }

  private renderServerPickerView(
    sessionId: string,
    session: ServerPickerSession,
    customPrompt?: string,
  ) {
    const totalPages = Math.max(1, Math.ceil(session.mappings.length / PICKER_PAGE_SIZE));
    const page = Math.min(Math.max(session.page, 0), totalPages - 1);
    const start = page * PICKER_PAGE_SIZE;
    const pageItems = session.mappings.slice(start, start + PICKER_PAGE_SIZE);

    const actionPrefix = `srv_${session.purpose}`;
    const promptMeta = PICKER_PROMPT_MAP[session.purpose];
    const selectMenu = new StringSelectMenuBuilder()
      .setCustomId(`${actionPrefix}_pick:${sessionId}`)
      .setPlaceholder(promptMeta.placeholder)
      .addOptions(
        pageItems.map((m) =>
          new StringSelectMenuOptionBuilder()
            .setLabel(formatServerChoiceLabel(m))
            .setValue(m.id)
            .setDescription(
              truncateText(`Panel: ${m.panelName} • ID: ${m.pterodactylServerId}`, 100),
            ),
        ),
      );

    const components: Array<
      ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>
    > = [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(selectMenu)];

    if (totalPages > 1) {
      components.push(
        this.buildPaginationRow(
          `${actionPrefix}_page:${sessionId}:prev`,
          `${actionPrefix}_page:${sessionId}:next`,
          page,
          totalPages,
        ),
      );
    }

    return {
      content: `${customPrompt ?? promptMeta.prompt} (Page ${page + 1}/${totalPages})`,
      components,
    };
  }

  public async handleServerPickSelect(
    interaction: StringSelectMenuInteraction,
    params: { sessionId?: string; purpose: ServerPickerPurpose },
  ): Promise<void> {
    const action = PICKER_ACTION_MAP[params.purpose];
    const selectedId = interaction.values[0];
    const sessionId = params.sessionId ?? "";
    const userId = interaction.user?.id ?? "";
    const guildId = interaction.guildId ?? "";

    const peek = this.sessionStore.getForInteraction(sessionId, "server_pick", userId, guildId);
    if (peek.status !== "ok") {
      const auth = await this.authorizeInteraction(interaction, action);
      if (!auth.valid) return;
      await this.replySessionInvalid(interaction, peek.status);
      return;
    }

    const selectedFromSession = peek.session.mappings.find((m) => m.id === selectedId);
    const scopedAuth = await this.authorizeInteraction(
      interaction,
      action,
      selectedFromSession?.id ?? null,
    );
    if (!scopedAuth.valid) return;

    const lookup = this.sessionStore.consume(sessionId, "server_pick", userId, guildId);
    if (lookup.status !== "ok") {
      await this.replySessionInvalid(interaction, lookup.status);
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    if (!selectedFromSession) {
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        ...createErrorPayload("❌ Selected server mapping is no longer valid.", true),
        components: [],
      });
      return;
    }

    try {
      // Re-fetch mapping scoped by guildId from persistence before proceeding
      const verifiedMapping = await this.mappingService.getMapping(guildId, selectedFromSession.id);

      switch (params.purpose) {
        case "unlink":
          await this.presentUnlinkConfirmation(interaction, userId, guildId, verifiedMapping, true);
          break;
        case "info":
          await this.fetchAndRenderServerInfo(interaction, guildId, verifiedMapping, true);
          break;
        case "status":
          await this.executeStatusAndRender(interaction, guildId, verifiedMapping, true);
          break;
        case "resources":
          await this.executeResourcesAndRender(interaction, guildId, verifiedMapping, true);
          break;
        case "kill":
          await this.prepareKillConfirmation(interaction, userId, guildId, verifiedMapping, true);
          break;
        case "start":
        case "stop":
        case "restart":
          await this.executePowerAndRender(
            interaction,
            guildId,
            userId,
            verifiedMapping,
            params.purpose,
            true,
          );
          break;
      }
    } catch (error) {
      await this.replyWithSanitizedError(interaction, error, `process ${params.purpose}`, {
        guildId,
        useUpdate: true,
      });
    }
  }

  public async handleServerPickerPageButton(
    interaction: ButtonInteraction,
    params: { sessionId?: string; dir?: string; purpose: ServerPickerPurpose },
  ): Promise<void> {
    const action = PICKER_ACTION_MAP[params.purpose];
    const auth = await this.authorizeInteraction(interaction, action);
    if (!auth.valid) return;

    const sessionId = params.sessionId ?? "";
    const lookup = this.sessionStore.getForInteraction(
      sessionId,
      "server_pick",
      auth.userId,
      auth.guildId,
    );

    if (lookup.status !== "ok") {
      await this.replySessionInvalid(interaction, lookup.status);
      return;
    }

    await safeDeferUpdate(interaction as unknown as RespondingInteraction);

    const visibleMappings = this.filterAuthorizedMappings(lookup.session.mappings, auth);
    if (visibleMappings.length === 0) {
      this.sessionStore.delete(sessionId);
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        ...createErrorPayload("❌ Your access to these servers has been revoked.", true),
        embeds: [],
        components: [],
      });
      return;
    }

    lookup.session.mappings = visibleMappings;
    const totalPages = Math.max(1, Math.ceil(visibleMappings.length / PICKER_PAGE_SIZE));
    lookup.session.page =
      params.dir === "next"
        ? Math.min(lookup.session.page + 1, totalPages - 1)
        : Math.max(lookup.session.page - 1, 0);

    await safeUpdate(
      interaction as unknown as RespondingInteraction,
      this.renderServerPickerView(sessionId, lookup.session),
    );
  }

  // =========================================================================
  // Autocomplete Handler
  // =========================================================================

  private resolveAutocompletePermission(subcommand: string | null): PermissionAction {
    switch (subcommand) {
      case "discover":
        return PERMISSION_ACTIONS.SERVER_DISCOVER;
      case "link":
        return PERMISSION_ACTIONS.SERVER_LINK;
      case "unlink":
        return PERMISSION_ACTIONS.SERVER_UNLINK;
      case "info":
        return PERMISSION_ACTIONS.SERVER_INFO;
      case "status":
        return PERMISSION_ACTIONS.SERVER_STATUS;
      case "resources":
        return PERMISSION_ACTIONS.SERVER_RESOURCES;
      case "start":
        return PERMISSION_ACTIONS.SERVER_POWER_START;
      case "stop":
        return PERMISSION_ACTIONS.SERVER_POWER_STOP;
      case "restart":
        return PERMISSION_ACTIONS.SERVER_POWER_RESTART;
      case "kill":
        return PERMISSION_ACTIONS.SERVER_POWER_KILL;
      case "list":
      default:
        return PERMISSION_ACTIONS.SERVER_VIEW;
    }
  }

  public async handleAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    const context = extractAuthorizationContext(interaction);
    if (!context) {
      try {
        if (!interaction.responded) await interaction.respond([]);
      } catch {
        // Ignore expired autocomplete tokens
      }
      return;
    }

    const guildId = context.guildId;
    const focused = interaction.options.getFocused(true);
    const subcommand =
      typeof interaction.options.getSubcommand === "function"
        ? interaction.options.getSubcommand(false)
        : null;
    const requiredAction = this.resolveAutocompletePermission(subcommand);

    try {
      const mayAccessAny = await this.authService.mayAccessAnyServerInGuild(
        context,
        requiredAction,
      );
      if (!mayAccessAny) {
        if (!interaction.responded) await interaction.respond([]);
        return;
      }
      if (focused.name === "panel") {
        if (
          requiredAction === PERMISSION_ACTIONS.SERVER_DISCOVER ||
          requiredAction === PERMISSION_ACTIONS.SERVER_LINK
        ) {
          const decision = await this.authService.authorize(context, requiredAction);
          if (!decision.allowed) {
            if (!interaction.responded) await interaction.respond([]);
            return;
          }
          const connections = await this.credentialService.listConnections(guildId);
          const q = focused.value.toLowerCase();
          const choices = connections
            .filter((c) => c.name.toLowerCase().includes(q))
            .slice(0, 25)
            .map((c) => ({
              name: truncateText(`${c.name} (${c.panelUrl})`, 100),
              value: c.name,
            }));
          if (!interaction.responded) {
            await interaction.respond(choices);
          }
          return;
        }

        // For /server list panel filter: show only panels that have at least one authorized server
        const [connections, mappings] = await Promise.all([
          this.credentialService.listConnections(guildId),
          this.mappingService.listMappings(guildId),
        ]);
        const access = await this.authService.filterAuthorizedServerIds(
          context,
          requiredAction,
          mappings.map((m) => m.id),
        );
        if (!access.hasAnyAccess) {
          if (!interaction.responded) await interaction.respond([]);
          return;
        }
        const allowedPanelIds =
          mappings.length === 0 && access.hasGuildWideAccess
            ? null
            : new Set(
                mappings
                  .filter((m) => access.authorizedServerIds.has(m.id))
                  .map((m) => m.panelConnectionId),
              );
        const q = focused.value.toLowerCase();
        const choices = connections
          .filter(
            (c) =>
              (!allowedPanelIds || allowedPanelIds.has(c.id)) && c.name.toLowerCase().includes(q),
          )
          .slice(0, 25)
          .map((c) => ({
            name: truncateText(`${c.name} (${c.panelUrl})`, 100),
            value: c.name,
          }));
        if (!interaction.responded) {
          await interaction.respond(choices);
        }
        return;
      }

      if (focused.name === "server") {
        const matches = await this.mappingService.searchMappings(guildId, focused.value, {
          limit: 50,
        });
        const access = await this.authService.filterAuthorizedServerIds(
          context,
          requiredAction,
          matches.map((m) => m.id),
        );
        if (!access.hasAnyAccess) {
          if (!interaction.responded) await interaction.respond([]);
          return;
        }
        const authorizedMatches = matches
          .filter((m) => access.authorizedServerIds.has(m.id))
          .slice(0, 25);
        const choices = authorizedMatches.map((m) => ({
          name: formatServerChoiceLabel(m),
          value: m.id,
        }));
        if (!interaction.responded) {
          await interaction.respond(choices);
        }
      }
    } catch (err) {
      logger.debug({ err, guildId }, "Server autocomplete failed safely");
      if (!interaction.responded) {
        try {
          await interaction.respond([]);
        } catch {
          // Ignore expired autocomplete tokens
        }
      }
    }
  }

  // =========================================================================
  // Shared Helpers & Sanitized Error Mapping
  // =========================================================================

  private findPanelByQuery(
    panels: PanelConnectionMetadata[],
    query?: string,
  ): PanelConnectionMetadata | undefined {
    if (!query) {
      return panels.length === 1 ? panels[0] : undefined;
    }
    const normalized = query.toLowerCase();
    return (
      panels.find((p) => p.id === query) ?? panels.find((p) => p.name.toLowerCase() === normalized)
    );
  }

  private buildPanelSelectMenu(
    customId: string,
    placeholder: string,
    panels: PanelConnectionMetadata[],
  ): StringSelectMenuBuilder {
    return new StringSelectMenuBuilder()
      .setCustomId(customId)
      .setPlaceholder(placeholder)
      .addOptions(
        panels
          .slice(0, PICKER_PAGE_SIZE)
          .map((p) =>
            new StringSelectMenuOptionBuilder()
              .setLabel(truncateText(p.name, 100))
              .setValue(p.id)
              .setDescription(truncateText(p.panelUrl, 100)),
          ),
      );
  }

  private buildPaginationRow(
    prevCustomId: string,
    nextCustomId: string,
    page: number,
    totalPages: number,
  ): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(prevCustomId)
        .setLabel("◀ Previous")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page <= 0),
      new ButtonBuilder()
        .setCustomId(nextCustomId)
        .setLabel("Next ▶")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page >= totalPages - 1),
    );
  }

  private async replySessionInvalid(
    interaction: ButtonInteraction | StringSelectMenuInteraction,
    reason: "expired" | "already_consumed" | "unauthorized",
  ): Promise<void> {
    if (reason === "unauthorized") {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload(
          "❌ Only the user who started this interactive session can control it.",
          true,
        ),
      );
      return;
    }

    if (reason === "already_consumed") {
      await safeReply(
        interaction as unknown as RespondingInteraction,
        createErrorPayload(
          "⚠️ This action is already being processed or has already been completed.",
          true,
        ),
      );
      return;
    }

    await safeUpdate(interaction as unknown as RespondingInteraction, {
      ...createErrorPayload(
        "⚠️ This interactive session has expired or is no longer active. Please run the command again.",
        true,
      ),
      embeds: [],
      components: [],
    });
  }

  private mapErrorToUserMessage(error: unknown, operation: string): string {
    if (error instanceof AuditPersistenceError) {
      return `❌ ${error.userMessage}`;
    }
    if (error instanceof PanelConnectionNotFoundError) {
      return "❌ The associated panel connection was not found or has been disconnected.";
    }
    if (error instanceof ServerMappingNotFoundError) {
      return "❌ The requested server mapping was not found in this Discord server.";
    }
    if (error instanceof PterodactylAuthError) {
      return "❌ Authentication failed: the panel API key is invalid or has been revoked.";
    }
    if (error instanceof PterodactylForbiddenError) {
      return "❌ Insufficient Pterodactyl API permissions to access this resource.";
    }
    if (error instanceof PterodactylNotFoundError) {
      return "❌ The requested server was not found on the Pterodactyl panel.";
    }
    if (error instanceof PterodactylRateLimitError) {
      return "⏳ The Pterodactyl panel is rate limiting requests right now. Please try again shortly.";
    }
    if (error instanceof PterodactylTimeoutError) {
      return "❌ Connection to the Pterodactyl panel timed out. Please try again later.";
    }
    if (error instanceof PterodactylNetworkError || error instanceof PterodactylServerError) {
      return "❌ Unable to communicate with the Pterodactyl panel right now. Please verify the panel is online.";
    }
    if (error instanceof PterodactylUrlError) {
      return `❌ Invalid or blocked panel URL configuration: ${error.message}`;
    }
    if (error instanceof PterodactylError) {
      return `❌ Failed to ${operation} due to a panel or database error.`;
    }
    return `❌ An unexpected error occurred while attempting to ${operation}. Please try again later.`;
  }

  private async replyWithSanitizedError(
    interaction: ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction,
    error: unknown,
    operation: string,
    context: { guildId: string; useUpdate?: boolean },
  ): Promise<void> {
    logger.error({ error, guildId: context.guildId, operation }, `Failed to ${operation}`);
    const payload = createErrorPayload(this.mapErrorToUserMessage(error, operation), true);

    if (context.useUpdate) {
      await safeUpdate(interaction as unknown as RespondingInteraction, {
        ...payload,
        embeds: [],
        components: [],
      });
    } else {
      await safeReply(interaction as unknown as RespondingInteraction, payload);
    }
  }
}

export const serverWorkflowService = new ServerWorkflowService();

/**
 * Registers button and select menu routes for `/server` workflows on the dispatcher.
 */
export function registerServerInteractions(
  dispatcher: InteractionDispatcher = interactionDispatcher,
  workflowService: ServerWorkflowService = serverWorkflowService,
): void {
  dispatcher.registerSelectMenu({
    customId: /^srv_disc_pick:(?<sessionId>[a-f0-9]+)$/,
    execute: (interaction, params) =>
      workflowService.handleDiscoverPanelSelect(
        interaction as StringSelectMenuInteraction,
        params ?? {},
      ),
  });

  dispatcher.registerButton({
    customId: /^srv_disc_page:(?<sessionId>[a-f0-9]+):(?<dir>prev|next)$/,
    execute: (interaction, params) =>
      workflowService.handleDiscoverPageButton(interaction, params ?? {}),
  });

  dispatcher.registerButton({
    customId: /^srv_list_page:(?<sessionId>[a-f0-9]+):(?<dir>prev|next)$/,
    execute: (interaction, params) =>
      workflowService.handleListPageButton(interaction, params ?? {}),
  });

  dispatcher.registerSelectMenu({
    customId: /^srv_link_panel:(?<sessionId>[a-f0-9]+)$/,
    execute: (interaction, params) =>
      workflowService.handleLinkPanelSelect(
        interaction as StringSelectMenuInteraction,
        params ?? {},
      ),
  });

  dispatcher.registerButton({
    customId: /^srv_link_mode:(?<sessionId>[a-f0-9]+):(?<mode>all|select)$/,
    execute: (interaction, params) =>
      workflowService.handleLinkModeButton(interaction, params ?? {}),
  });

  dispatcher.registerSelectMenu({
    customId: /^srv_link_select:(?<sessionId>[a-f0-9]+)$/,
    execute: (interaction, params) =>
      workflowService.handleLinkServerSelect(
        interaction as StringSelectMenuInteraction,
        params ?? {},
      ),
  });

  dispatcher.registerButton({
    customId: /^srv_link_page:(?<sessionId>[a-f0-9]+):(?<dir>prev|next)$/,
    execute: (interaction, params) =>
      workflowService.handleLinkPageButton(interaction, params ?? {}),
  });

  dispatcher.registerButton({
    customId: /^srv_link_review:(?<sessionId>[a-f0-9]+)$/,
    execute: (interaction, params) =>
      workflowService.handleLinkReviewOrBackButton(interaction, {
        sessionId: params?.sessionId,
        target: "review",
      }),
  });

  dispatcher.registerButton({
    customId: /^srv_link_back:(?<sessionId>[a-f0-9]+)$/,
    execute: (interaction, params) =>
      workflowService.handleLinkReviewOrBackButton(interaction, {
        sessionId: params?.sessionId,
        target: "back",
      }),
  });

  dispatcher.registerButton({
    customId: /^srv_link_confirm:(?<sessionId>[a-f0-9]+)$/,
    execute: (interaction, params) =>
      workflowService.handleLinkConfirmButton(interaction, params ?? {}),
  });

  dispatcher.registerButton({
    customId: /^srv_link_cancel:(?<sessionId>[a-f0-9]+)$/,
    execute: (interaction, params) =>
      workflowService.handleLinkCancelButton(interaction, params ?? {}),
  });

  dispatcher.registerSelectMenu({
    customId:
      /^srv_(?<purpose>unlink|info|status|resources|start|stop|restart|kill)_pick:(?<sessionId>[a-f0-9]+)$/,
    execute: (interaction, params) => {
      const purpose = params?.purpose as ServerPickerPurpose | undefined;
      if (!purpose || !(purpose in PICKER_ACTION_MAP)) return Promise.resolve();
      return workflowService.handleServerPickSelect(interaction as StringSelectMenuInteraction, {
        sessionId: params?.sessionId,
        purpose,
      });
    },
  });

  dispatcher.registerButton({
    customId:
      /^srv_(?<purpose>unlink|info|status|resources|start|stop|restart|kill)_page:(?<sessionId>[a-f0-9]+):(?<dir>prev|next)$/,
    execute: (interaction, params) => {
      const purpose = params?.purpose as ServerPickerPurpose | undefined;
      if (!purpose || !(purpose in PICKER_ACTION_MAP)) return Promise.resolve();
      return workflowService.handleServerPickerPageButton(interaction, {
        sessionId: params?.sessionId,
        dir: params?.dir,
        purpose,
      });
    },
  });

  dispatcher.registerButton({
    customId: /^srv_unlink_confirm:(?<sessionId>[a-f0-9]+)$/,
    execute: (interaction, params) =>
      workflowService.handleUnlinkActionButton(interaction, {
        sessionId: params?.sessionId,
        action: "confirm",
      }),
  });

  dispatcher.registerButton({
    customId: /^srv_unlink_cancel:(?<sessionId>[a-f0-9]+)$/,
    execute: (interaction, params) =>
      workflowService.handleUnlinkActionButton(interaction, {
        sessionId: params?.sessionId,
        action: "cancel",
      }),
  });

  dispatcher.registerButton({
    customId: /^srv_kill_confirm:(?<sessionId>[a-f0-9]+)$/,
    execute: (interaction, params) =>
      workflowService.handleKillActionButton(interaction, {
        sessionId: params?.sessionId,
        action: "confirm",
      }),
  });

  dispatcher.registerButton({
    customId: /^srv_kill_cancel:(?<sessionId>[a-f0-9]+)$/,
    execute: (interaction, params) =>
      workflowService.handleKillActionButton(interaction, {
        sessionId: params?.sessionId,
        action: "cancel",
      }),
  });
}

// Register routes on default dispatcher
registerServerInteractions();
