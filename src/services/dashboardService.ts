import { createHash } from "node:crypto";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  DiscordAPIError,
  EmbedBuilder,
  OverwriteType,
  PermissionFlagsBits,
  type Client,
  type Guild,
  type NewsChannel,
  type TextChannel,
  type Message,
  type OverwriteResolvable,
} from "discord.js";
import { prisma as defaultPrisma } from "../database/index.js";
import type { PrismaClient } from "../database/generated/client.js";
import {
  AuthorizationService,
  evaluatePermissionDecision,
  sharedAuthService,
} from "./authorizationService.js";
import { AuditPersistenceError, AuditService, sharedAuditService } from "./auditService.js";
import { PERMISSION_ACTIONS } from "./permissions/types.js";
import { ServerMappingService, type ServerMappingWithPanel } from "./serverMappingService.js";
import {
  ServerPowerService,
  serverPowerService,
  type ServerInspectionResult,
} from "./serverPowerService.js";
import type { TelemetrySnapshot } from "./telemetryCacheService.js";
import { domainEvents } from "./domainEvents.js";
import {
  PanelConnectionNotFoundError,
  PterodactylAuthError,
  PterodactylForbiddenError,
  PterodactylNetworkError,
  PterodactylNotFoundError,
  PterodactylRateLimitError,
  PterodactylServerError,
  PterodactylTimeoutError,
  ServerMappingNotFoundError,
} from "./pterodactyl/errors/index.js";
import { formatCpu, formatMemoryUsage, formatUptime } from "./pterodactyl/types/resources.js";
import { logger } from "../utils/logger.js";

export type DashboardStatus = "ACTIVE" | "UNAVAILABLE" | "STALE" | "NEEDS_RECOVERY";

export interface DashboardRecord {
  id: string;
  guildId: string;
  name: string;
  channelId: string;
  messageId: string | null;
  createdChannel: boolean;
  serverMappingId: string | null;
  allowedRoleIds: string[];
  allowServerSelection: boolean;
  isPrivateChannel: boolean;
  status: DashboardStatus;
  statusReason: string | null;
  lastContentHash: string | null;
  lastObservedAt: Date | null;
  lastRefreshedAt: Date | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export class DashboardConfigurationError extends Error {
  public readonly userMessage: string;

  constructor(userMessage: string, technicalMessage?: string) {
    super(technicalMessage ?? userMessage);
    this.name = "DashboardConfigurationError";
    this.userMessage = userMessage;
  }
}

export class DashboardNotFoundError extends Error {
  public readonly userMessage: string;

  constructor(dashboardIdOrName: string) {
    super(`Dashboard "${dashboardIdOrName}" was not found in this guild.`);
    this.name = "DashboardNotFoundError";
    this.userMessage = `Dashboard "${dashboardIdOrName}" was not found in this Discord server.`;
  }
}

export class DuplicateDashboardNameError extends Error {
  public readonly userMessage: string;

  constructor(name: string) {
    super(`Dashboard "${name}" already exists in this guild.`);
    this.name = "DuplicateDashboardNameError";
    this.userMessage = `A dashboard named "${name}" already exists in this Discord server.`;
  }
}

export interface CreateDashboardInput {
  guildId: string;
  actorId: string;
  name: string;
  serverMappingId: string;
  allowedRoleIds: string[];
  allowServerSelection?: boolean;
  channelMode: "create_channel" | "existing_channel";
  existingChannelId?: string | null;
  newChannelName?: string | null;
}

export interface UpdateDashboardSettingsInput {
  guildId: string;
  dashboardId: string;
  actorId: string;
  allowedRoleIds?: string[];
  allowServerSelection?: boolean;
  serverMappingId?: string;
}

export interface RemoveDashboardInput {
  guildId: string;
  dashboardId: string;
  actorId: string;
  deleteCreatedChannel?: boolean;
}

export interface DashboardRefreshResult {
  dashboard: DashboardRecord;
  edited: boolean;
  recreatedMessage: boolean;
  redacted: boolean;
  coalesced: boolean;
  status: DashboardStatus;
  reason?: string;
}

export interface DashboardRecoverySummary {
  totalChecked: number;
  restoredMessages: number;
  refreshed: number;
  redacted: number;
  unavailable: number;
  skipped: number;
}

export interface DashboardRenderPayload {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
  allowedMentions: { parse: [] };
}

function sanitizeChannelName(rawName: string): string {
  const slug = rawName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 90);
  return slug || "panelcord-dashboard";
}

function truncateText(text: string, maxLength: number): string {
  const cleaned = text.replace(/@/g, "@\u200b").trim();
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(1, maxLength - 3))}...`;
}

function formatUnavailableReason(reason: string): string {
  switch (reason) {
    case "daemon_unavailable":
      return "Wings daemon unreachable";
    case "server_installing":
      return "Server is installing";
    case "server_suspended":
      return "Server is suspended";
    case "server_transferring":
      return "Server is transferring";
    default:
      return "Telemetry unavailable";
  }
}

function computePayloadHash(input: {
  dashboardId: string;
  serverMappingId: string | null;
  status: DashboardStatus;
  powerState: string;
  cpu: string;
  memory: string;
  disk: string;
  uptime: string;
  staleIndicator: string | null;
  disabledStates: Record<string, boolean>;
}): string {
  // Deliberately excludes observedAtSec / refreshedAtSec so timestamp advances alone
  // do not trigger redundant Discord message edits.
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

function isDiscordUnknownMessage(error: unknown): boolean {
  return error instanceof DiscordAPIError && error.code === 10008;
}

function isDiscordUnknownChannel(error: unknown): boolean {
  return error instanceof DiscordAPIError && error.code === 10003;
}

function isDiscordMissingPermissions(error: unknown): boolean {
  return error instanceof DiscordAPIError && (error.code === 50013 || error.code === 50001);
}

export interface DashboardServiceOptions {
  prismaClient?: PrismaClient;
  authService?: AuthorizationService;
  auditService?: AuditService;
  mappingService?: ServerMappingService;
  powerService?: ServerPowerService;
  client?: Client;
}

/**
 * Coordinates persistent Discord interactive dashboards:
 * channel/audience safety verification, state-aware embed rendering, refresh coalescing,
 * restart recovery, automatic redaction on security/mapping invalidation, and audit trails.
 */
export class DashboardService {
  private readonly prisma: PrismaClient;
  private readonly authService: AuthorizationService;
  private readonly auditService: AuditService;
  private readonly mappingService: ServerMappingService;
  private readonly powerService: ServerPowerService;
  private client?: Client;
  private readonly inFlightRefreshes = new Map<string, Promise<DashboardRefreshResult>>();
  private readonly inFlightMutations = new Set<string>();
  private readonly inFlightRevalidations = new Map<string, Promise<number>>();
  private readonly unbindListeners: Array<() => void> = [];

  constructor(options?: DashboardServiceOptions) {
    this.prisma = options?.prismaClient ?? defaultPrisma;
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
    this.client = options?.client;
  }

  /**
   * Subscribes this dashboard service instance to RBAC, unlink, and panel-disconnect
   * domain events so affected dashboards are revalidated and redacted proactively.
   */
  public bindDomainEvents(): void {
    if (this.unbindListeners.length > 0) {
      return;
    }
    this.unbindListeners.push(
      domainEvents.onRbacChanged(({ guildId }) => {
        void this.revalidateGuildDashboards(guildId, "rbac_changed");
      }),
      domainEvents.onServerUnlinked(({ guildId }) => {
        void this.revalidateGuildDashboards(guildId, "server_unlinked");
      }),
      domainEvents.onPanelDisconnected(({ guildId }) => {
        void this.revalidateGuildDashboards(guildId, "panel_disconnected");
      }),
    );
  }

  public unbindDomainEvents(): void {
    while (this.unbindListeners.length > 0) {
      const fn = this.unbindListeners.pop();
      fn?.();
    }
  }

  public setClient(client: Client): void {
    this.client = client;
  }

  private getClientOrThrow(): Client {
    if (!this.client) {
      throw new DashboardConfigurationError(
        "Discord client is not ready yet. Please try again in a moment.",
      );
    }
    return this.client;
  }

  private async fetchGuildSafely(guildId: string): Promise<Guild | null> {
    if (!this.client) {
      return null;
    }
    return (
      this.client.guilds.cache.get(guildId) ??
      (await this.client.guilds.fetch(guildId).catch(() => null))
    );
  }

  private async fetchTextChannelSafely(
    guild: Guild,
    channelId: string,
  ): Promise<{ channel: TextChannel | NewsChannel | null; deleted: boolean }> {
    try {
      const existing =
        guild.channels.cache.get(channelId) ?? (await guild.channels.fetch(channelId));
      if (
        !existing ||
        !("guildId" in existing) ||
        existing.guildId !== guild.id ||
        (existing.type !== ChannelType.GuildText && existing.type !== ChannelType.GuildAnnouncement)
      ) {
        return { channel: null, deleted: !existing };
      }
      return { channel: existing as TextChannel | NewsChannel, deleted: false };
    } catch (error) {
      if (isDiscordUnknownChannel(error)) {
        return { channel: null, deleted: true };
      }
      if (isDiscordMissingPermissions(error)) {
        return { channel: null, deleted: false };
      }
      logger.warn({ guildId: guild.id, channelId, error }, "Failed fetching dashboard channel");
      return { channel: null, deleted: false };
    }
  }

  /**
   * Validates bot channel permissions and strict privacy alignment between channel visibility,
   * allowed audience roles, and RBAC server permissions.
   */
  public async validateChannelAndAudienceSafety(params: {
    guild: Guild;
    channel: TextChannel | NewsChannel | null;
    allowedRoleIds: readonly string[];
    serverMappingId: string;
    allowServerSelection: boolean;
  }): Promise<{ safe: true } | { safe: false; reason: string; isMissingPerms?: boolean }> {
    const { guild, channel, allowedRoleIds, serverMappingId, allowServerSelection } = params;

    if (allowedRoleIds.length === 0) {
      return {
        safe: false,
        reason:
          "At least one authorized Discord role must be selected for dashboard audience access.",
      };
    }

    // Verify all configured roles still exist in the Discord guild
    if (guild.roles.cache.size > 0) {
      const missingRole = allowedRoleIds.find((roleId) => !guild.roles.cache.has(roleId));
      if (missingRole) {
        return {
          safe: false,
          reason: `Configured audience role (${missingRole}) no longer exists in this Discord server.`,
        };
      }
    }

    // Never allow selecting the @everyone role directly as a dashboard audience role
    const everyoneId = guild.roles.everyone?.id ?? guild.id;
    if (allowedRoleIds.includes(everyoneId)) {
      return {
        safe: false,
        reason: "The @everyone role cannot be granted dashboard visibility.",
      };
    }

    if (channel) {
      const me =
        guild.members.me ??
        (this.client?.user
          ? await guild.members.fetch(this.client.user.id).catch(() => null)
          : null);
      if (!me) {
        return {
          safe: false,
          reason: "Could not verify bot permissions in this Discord server.",
          isMissingPerms: true,
        };
      }

      const botPerms = channel.permissionsFor(me);
      if (
        !botPerms?.has(PermissionFlagsBits.ViewChannel) ||
        !botPerms?.has(PermissionFlagsBits.SendMessages) ||
        !botPerms?.has(PermissionFlagsBits.EmbedLinks) ||
        !botPerms?.has(PermissionFlagsBits.ReadMessageHistory)
      ) {
        return {
          safe: false,
          reason:
            "PanelCord needs View Channel, Send Messages, Embed Links, and Read Message History in the dashboard channel.",
          isMissingPerms: true,
        };
      }

      // Fail closed if @everyone can read the dashboard channel (public channel information disclosure)
      const everyonePerms = channel.permissionsFor(everyoneId);
      if (everyonePerms?.has(PermissionFlagsBits.ViewChannel)) {
        return {
          safe: false,
          reason:
            "Selected channel allows @everyone to view messages. Dashboards require a private channel restricted to authorized roles.",
        };
      }

      // Check explicit channel role overwrites do not expose content to unrelated non-admin roles
      const snapshot = await this.authService.getGuildSnapshot(guild.id);
      const allowedSet = new Set(allowedRoleIds);
      const overwrites = channel.permissionOverwrites?.cache;
      if (overwrites) {
        for (const overwrite of overwrites.values()) {
          if (overwrite.id === everyoneId || overwrite.id === me.id) {
            continue;
          }
          if (!overwrite.allow.has(PermissionFlagsBits.ViewChannel)) {
            continue;
          }

          if (overwrite.type === OverwriteType.Role) {
            if (allowedSet.has(overwrite.id)) {
              continue;
            }
            if (snapshot.config?.initialized) {
              const decision = evaluatePermissionDecision(
                snapshot,
                {
                  guildId: guild.id,
                  userId: `role-check-${overwrite.id}`,
                  roleIds: [overwrite.id],
                  serverMappingId,
                },
                PERMISSION_ACTIONS.SERVER_VIEW,
              );
              if (!decision.allowed) {
                return {
                  safe: false,
                  reason: `Channel grants View Channel to role <@&${overwrite.id}> which is not authorized for this dashboard/server.`,
                };
              }
            } else {
              const role = guild.roles.cache.get(overwrite.id);
              const isBootstrapAdmin =
                role?.permissions.has(PermissionFlagsBits.Administrator) ||
                role?.permissions.has(PermissionFlagsBits.ManageGuild);
              if (!isBootstrapAdmin) {
                return {
                  safe: false,
                  reason: `Channel grants View Channel to unconfigured role <@&${overwrite.id}>.`,
                };
              }
            }
          } else {
            // Explicit member overwrite in channel: ensure user has server.view
            if (snapshot.config?.initialized) {
              const decision = evaluatePermissionDecision(
                snapshot,
                {
                  guildId: guild.id,
                  userId: overwrite.id,
                  roleIds: [],
                  serverMappingId,
                },
                PERMISSION_ACTIONS.SERVER_VIEW,
              );
              if (!decision.allowed) {
                return {
                  safe: false,
                  reason: `Channel grants View Channel to user <@${overwrite.id}> who is not authorized for this server.`,
                };
              }
            } else {
              return {
                safe: false,
                reason: `Channel grants View Channel to individual member <@${overwrite.id}> outside configured audience roles.`,
              };
            }
          }
        }
      }
    }

    // Verify all configured audience roles actually have RBAC access to view this server
    const snapshot = await this.authService.getGuildSnapshot(guild.id);
    if (snapshot.config?.initialized) {
      for (const roleId of allowedRoleIds) {
        const decision = evaluatePermissionDecision(
          snapshot,
          {
            guildId: guild.id,
            userId: `audience-role-${roleId}`,
            roleIds: [roleId],
            serverMappingId,
          },
          PERMISSION_ACTIONS.SERVER_VIEW,
        );
        if (!decision.allowed) {
          return {
            safe: false,
            reason: `Audience role <@&${roleId}> does not have PanelCord \`server.view\` access to this server (${decision.reason}).`,
          };
        }
      }

      // If shared dashboard permits server switching across multiple audience roles, verify there is no mixed-audience leak
      if (allowServerSelection && allowedRoleIds.length > 1) {
        const allMappings = await this.mappingService.listMappings(guild.id);
        for (const roleId of allowedRoleIds) {
          const roleViewCount = allMappings.filter(
            (m) =>
              evaluatePermissionDecision(
                snapshot,
                {
                  guildId: guild.id,
                  userId: `audience-role-${roleId}`,
                  roleIds: [roleId],
                  serverMappingId: m.id,
                },
                PERMISSION_ACTIONS.SERVER_VIEW,
              ).allowed,
          ).length;
          if (roleViewCount === 0) {
            return {
              safe: false,
              reason: `Role <@&${roleId}> has no viewable servers in this guild.`,
            };
          }
        }
      }

      // Account for Discord Administrator channel visibility bypass:
      // any non-managed Discord Administrator role bypasses channel overwrites completely.
      if (guild.roles.cache.size > 0) {
        for (const role of guild.roles.cache.values()) {
          if (role.id === everyoneId || role.managed) {
            continue;
          }
          if (!role.permissions.has(PermissionFlagsBits.Administrator)) {
            continue;
          }
          const adminRoleDecision = evaluatePermissionDecision(
            snapshot,
            {
              guildId: guild.id,
              userId: `admin-bypass-${role.id}`,
              roleIds: [role.id],
              hasDiscordAdministrator: true,
              serverMappingId,
            },
            PERMISSION_ACTIONS.SERVER_VIEW,
          );
          if (!adminRoleDecision.allowed) {
            return {
              safe: false,
              reason: `Discord Administrator role <@&${role.id}> bypasses channel restrictions but is denied PanelCord \`server.view\` access.`,
            };
          }
        }
      }

      // Account for user-specific explicit DENY overrides on server.view:
      // an audience role does NOT guarantee every member holding that role is authorized.
      const userDenyOverrides = snapshot.permissionOverrides.filter(
        (o) =>
          o.targetType === "USER" &&
          o.effect === "DENY" &&
          o.action === PERMISSION_ACTIONS.SERVER_VIEW &&
          (o.scopeKey === "guild" || o.scopeKey === serverMappingId),
      );

      if (userDenyOverrides.length > 0) {
        const overwrites = channel?.permissionOverwrites?.cache;
        for (const deny of userDenyOverrides) {
          let member = guild.members?.cache?.get(deny.targetId) ?? null;
          let memberLookupFailed = false;
          if (!member && typeof guild.members?.fetch === "function") {
            try {
              member = await guild.members.fetch(deny.targetId);
            } catch (err) {
              // 10007 Unknown Member means the user is no longer in the guild (safe); other errors fail closed
              if (!(err instanceof DiscordAPIError && err.code === 10007)) {
                memberLookupFailed = true;
              }
            }
          } else if (!member && !guild.members?.cache) {
            memberLookupFailed = true;
          }

          const explicitChanDeny = Boolean(
            overwrites?.get(deny.targetId)?.deny.has(PermissionFlagsBits.ViewChannel),
          );
          const isDiscordAdmin = Boolean(
            member?.permissions?.has(PermissionFlagsBits.Administrator),
          );

          if (explicitChanDeny && !isDiscordAdmin) {
            continue;
          }

          if (memberLookupFailed) {
            return {
              safe: false,
              reason: `Cannot verify channel exclusion for user <@${deny.targetId}> who holds an explicit server.view denial.`,
            };
          }

          if (member) {
            const memberRoleIds = member.roles?.cache ? Array.from(member.roles.cache.keys()) : [];
            const holdsAudienceRole = memberRoleIds.some((rId) => allowedRoleIds.includes(rId));
            const canSeeChannel =
              isDiscordAdmin ||
              Boolean(channel?.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel)) ||
              (!explicitChanDeny && holdsAudienceRole);

            if (canSeeChannel) {
              return {
                safe: false,
                reason: `User <@${deny.targetId}> can access this channel while explicitly denied \`server.view\` access.`,
              };
            }
          }
        }
      }

      // Check combined role permissions & overrides for cached non-bot guild members who can view the channel
      if (channel && guild.members?.cache) {
        for (const member of guild.members.cache.values()) {
          if (member.user?.bot || member.id === guild.members.me?.id) {
            continue;
          }
          const canSee = Boolean(
            channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel),
          );
          if (!canSee) {
            continue;
          }
          const memberRoleIds = member.roles?.cache ? Array.from(member.roles.cache.keys()) : [];
          const combinedDecision = evaluatePermissionDecision(
            snapshot,
            {
              guildId: guild.id,
              userId: member.id,
              roleIds: memberRoleIds,
              guildOwnerId: guild.ownerId,
              hasDiscordAdministrator: Boolean(
                member.permissions?.has(PermissionFlagsBits.Administrator),
              ),
              hasDiscordManageGuild: Boolean(
                member.permissions?.has(PermissionFlagsBits.ManageGuild),
              ),
              serverMappingId,
            },
            PERMISSION_ACTIONS.SERVER_VIEW,
          );
          if (!combinedDecision.allowed) {
            return {
              safe: false,
              reason: `Channel exposes server telemetry to member <@${member.id}> whose combined RBAC permissions deny \`server.view\`.`,
            };
          }
        }
      }
    } else {
      // Uninitialized bootstrap: only roles holding Administrator or ManageGuild have server.view
      for (const roleId of allowedRoleIds) {
        const role = guild.roles.cache.get(roleId);
        if (
          guild.roles.cache.size > 0 &&
          !role?.permissions.has(PermissionFlagsBits.Administrator) &&
          !role?.permissions.has(PermissionFlagsBits.ManageGuild)
        ) {
          return {
            safe: false,
            reason: `RBAC is not initialized yet, so role <@&${roleId}> without Manage Server cannot access servers. Run \`/permissions setup\` first.`,
          };
        }
      }
    }

    return { safe: true };
  }

  /**
   * Checks whether a given audience role set is permitted to display `candidateServerMappingId`
   * inside a shared dashboard embed without leaking restricted servers to other audience members.
   */
  public async canAudienceViewServer(
    guildId: string,
    allowedRoleIds: readonly string[],
    candidateServerMappingId: string,
  ): Promise<boolean> {
    if (allowedRoleIds.length === 0) {
      return false;
    }

    const snapshot = await this.authService.getGuildSnapshot(guildId);
    if (!snapshot.config?.initialized) {
      return true;
    }

    return allowedRoleIds.every(
      (roleId) =>
        evaluatePermissionDecision(
          snapshot,
          {
            guildId,
            userId: `audience-role-${roleId}`,
            roleIds: [roleId],
            serverMappingId: candidateServerMappingId,
          },
          PERMISSION_ACTIONS.SERVER_VIEW,
        ).allowed,
    );
  }

  public async listDashboards(guildId: string): Promise<DashboardRecord[]> {
    const rows = await this.prisma.dashboard.findMany({
      where: { guildId },
      orderBy: { name: "asc" },
    });
    return rows as DashboardRecord[];
  }

  public async getDashboard(guildId: string, dashboardIdOrName: string): Promise<DashboardRecord> {
    const byId = await this.prisma.dashboard.findFirst({
      where: { guildId, id: dashboardIdOrName },
    });
    if (byId) {
      return byId as DashboardRecord;
    }

    const byName = await this.prisma.dashboard.findFirst({
      where: { guildId, name: dashboardIdOrName },
    });
    if (byName) {
      return byName as DashboardRecord;
    }

    throw new DashboardNotFoundError(dashboardIdOrName);
  }

  public async searchDashboards(
    guildId: string,
    query: string,
    limit = 25,
  ): Promise<DashboardRecord[]> {
    const all = await this.listDashboards(guildId);
    const normalized = query.trim().toLowerCase();
    return all
      .filter((d) => !normalized || d.name.toLowerCase().includes(normalized))
      .slice(0, limit);
  }

  public async createDashboard(input: CreateDashboardInput): Promise<DashboardRecord> {
    const client = this.getClientOrThrow();
    const guild = await this.fetchGuildSafely(input.guildId);
    if (!guild) {
      throw new DashboardConfigurationError("Could not access this Discord server.");
    }

    const lockKey = `${input.guildId}:${input.name.trim().toLowerCase()}`;
    if (this.inFlightMutations.has(lockKey)) {
      throw new DashboardConfigurationError(
        `A setup operation for dashboard "${input.name}" is already in progress.`,
      );
    }
    this.inFlightMutations.add(lockKey);

    let createdPrivateChannel: TextChannel | NewsChannel | null = null;
    let auditIntentId: string | null = null;

    try {
      // Check duplicate name early before touching Discord channels
      const existing = await this.prisma.dashboard.findFirst({
        where: { guildId: input.guildId, name: input.name },
      });
      if (existing) {
        throw new DuplicateDashboardNameError(input.name);
      }

      // Verify target server mapping belongs to this guild
      const mapping = await this.mappingService.getMapping(input.guildId, input.serverMappingId);

      // Deduplicated audience roles
      const allowedRoleIds = Array.from(new Set(input.allowedRoleIds));
      const allowServerSelection = input.allowServerSelection === true;

      let targetChannel: TextChannel | NewsChannel;
      let existingChannelChecked: TextChannel | NewsChannel | null = null;
      let createPerms: {
        everyoneId: string;
        overwrites: OverwriteResolvable[];
        channelName: string;
      } | null = null;

      if (input.channelMode === "create_channel") {
        const preSafety = await this.validateChannelAndAudienceSafety({
          guild,
          channel: null,
          allowedRoleIds,
          serverMappingId: mapping.id,
          allowServerSelection,
        });
        if (!preSafety.safe) {
          throw new DashboardConfigurationError(preSafety.reason);
        }

        const me =
          guild.members.me ??
          (client.user ? await guild.members.fetch(client.user.id).catch(() => null) : null);
        if (
          !me ||
          !me.permissions.has(PermissionFlagsBits.ManageChannels) ||
          !me.permissions.has(PermissionFlagsBits.ManageRoles)
        ) {
          throw new DashboardConfigurationError(
            "PanelCord needs **Manage Channels** and **Manage Roles** permissions to create a private dashboard channel.",
          );
        }

        const everyoneId = guild.roles.everyone?.id ?? guild.id;
        const overwrites: OverwriteResolvable[] = [
          {
            id: everyoneId,
            type: OverwriteType.Role,
            deny: [PermissionFlagsBits.ViewChannel],
          },
          {
            id: me.id,
            type: OverwriteType.Member,
            allow: [
              PermissionFlagsBits.ViewChannel,
              PermissionFlagsBits.SendMessages,
              PermissionFlagsBits.EmbedLinks,
              PermissionFlagsBits.ReadMessageHistory,
            ],
          },
          ...allowedRoleIds.map((roleId) => ({
            id: roleId,
            type: OverwriteType.Role,
            allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory],
          })),
        ];

        createPerms = {
          everyoneId,
          overwrites,
          channelName: sanitizeChannelName(input.newChannelName ?? input.name),
        };
      } else {
        const channelId = input.existingChannelId?.trim();
        if (!channelId) {
          throw new DashboardConfigurationError("Please select an existing text channel.");
        }

        const { channel } = await this.fetchTextChannelSafely(guild, channelId);
        if (!channel) {
          throw new DashboardConfigurationError(
            "The selected channel does not exist in this server or is not a text channel.",
          );
        }

        const safety = await this.validateChannelAndAudienceSafety({
          guild,
          channel,
          allowedRoleIds,
          serverMappingId: mapping.id,
          allowServerSelection,
        });
        if (!safety.safe) {
          throw new DashboardConfigurationError(safety.reason);
        }

        existingChannelChecked = channel;
      }

      // Persist audit intent BEFORE creating Discord channels or messages (fails closed if audit DB unavailable)
      const intent = await this.auditService.recordPendingIntent({
        guildId: input.guildId,
        actorId: input.actorId,
        action: "dashboard.create",
        targetServerId: mapping.id,
        targetPanelId: mapping.panelConnectionId,
        targetName: input.name,
        metadata: {
          dashboardName: input.name,
          isPrivateChannel: true,
          allowServerSelection,
        },
      });
      auditIntentId = intent.id;

      if (createPerms) {
        const created = await guild.channels.create({
          name: createPerms.channelName,
          type: ChannelType.GuildText,
          permissionOverwrites: createPerms.overwrites,
          reason: `PanelCord private dashboard "${input.name}" created by user ${input.actorId}`,
        });
        targetChannel = created as TextChannel;
        createdPrivateChannel = targetChannel;
      } else {
        targetChannel = existingChannelChecked!;
      }

      // Inspect initial server state/resources cleanly before posting
      const initialBuild = await this.buildLiveDashboardView({
        dashboardId: "pending",
        guildId: input.guildId,
        name: input.name,
        serverMappingId: mapping.id,
        allowServerSelection,
        refreshedAt: new Date(),
      });

      // Create persistent DB record first or post after? Wait: component customIds need dashboard.id!
      // Create DB row first (with messageId: null), then send Discord message with real dashboard.id customIds, then update messageId!
      let createdRecord: DashboardRecord;
      try {
        createdRecord = (await this.prisma.dashboard.create({
          data: {
            guildId: input.guildId,
            name: input.name,
            channelId: targetChannel.id,
            messageId: null,
            createdChannel: input.channelMode === "create_channel",
            serverMappingId: mapping.id,
            allowedRoleIds,
            allowServerSelection,
            isPrivateChannel: true,
            status: initialBuild.status,
            statusReason: initialBuild.statusReason,
            lastObservedAt: initialBuild.observedAt,
            lastRefreshedAt: initialBuild.refreshedAt,
            createdBy: input.actorId,
          },
        })) as DashboardRecord;
      } catch (err) {
        if ((err as { code?: string })?.code === "P2002") {
          throw new DuplicateDashboardNameError(input.name);
        }
        throw err;
      }

      const finalView = this.renderFromSnapshot({
        dashboard: createdRecord,
        inspection: initialBuild.inspection,
        errorReason: initialBuild.statusReason,
        refreshedAt: initialBuild.refreshedAt,
      });

      let postedMessage: Message;
      try {
        postedMessage = await targetChannel.send(finalView.payload);
      } catch (postErr) {
        await this.prisma.dashboard.delete({ where: { id: createdRecord.id } }).catch(() => {});
        throw postErr;
      }

      const updated = (await this.prisma.dashboard.update({
        where: { id: createdRecord.id },
        data: {
          messageId: postedMessage.id,
          lastContentHash: finalView.contentHash,
        },
      })) as DashboardRecord;

      await this.auditService.finalizeOutcome(intent.id, input.guildId, {
        outcome: "CONFIRMED",
        metadata: {
          dashboardId: updated.id,
          status: updated.status,
        },
      });

      return updated;
    } catch (error) {
      if (createdPrivateChannel) {
        await createdPrivateChannel
          .delete("Rollback failed PanelCord dashboard setup")
          .catch(() => {});
      }

      if (error instanceof AuditPersistenceError) {
        throw error;
      }

      if (auditIntentId) {
        await this.auditService.finalizeOutcome(auditIntentId, input.guildId, {
          outcome: "FAILED",
          failureReason:
            error instanceof DashboardConfigurationError ||
            error instanceof DuplicateDashboardNameError ||
            error instanceof ServerMappingNotFoundError
              ? error.message
              : "Failed to create dashboard",
        });
      }

      throw error;
    } finally {
      this.inFlightMutations.delete(lockKey);
    }
  }

  public async updateDashboardSettings(
    input: UpdateDashboardSettingsInput,
  ): Promise<DashboardRecord> {
    const guild = await this.fetchGuildSafely(input.guildId);
    if (!guild) {
      throw new DashboardConfigurationError("Discord server context is unavailable.");
    }

    const existing = await this.getDashboard(input.guildId, input.dashboardId);
    const nextRoleIds = input.allowedRoleIds
      ? Array.from(new Set(input.allowedRoleIds))
      : existing.allowedRoleIds;
    const nextAllowSelect =
      input.allowServerSelection !== undefined
        ? input.allowServerSelection
        : existing.allowServerSelection;
    const nextServerMappingId =
      input.serverMappingId !== undefined ? input.serverMappingId : existing.serverMappingId;

    if (!nextServerMappingId) {
      throw new DashboardConfigurationError(
        "This dashboard has no linked server assigned. Specify a valid linked server before saving settings.",
      );
    }

    const mapping = await this.mappingService.getMapping(input.guildId, nextServerMappingId);
    const { channel } = await this.fetchTextChannelSafely(guild, existing.channelId);

    const safety = await this.validateChannelAndAudienceSafety({
      guild,
      channel,
      allowedRoleIds: nextRoleIds,
      serverMappingId: mapping.id,
      allowServerSelection: nextAllowSelect,
    });
    if (!safety.safe) {
      throw new DashboardConfigurationError(safety.reason);
    }

    const mutLockKey = `${input.guildId}:dash:${existing.id}`;
    if (this.inFlightMutations.has(mutLockKey)) {
      throw new DashboardConfigurationError(
        `Settings update for dashboard "${existing.name}" is already in progress.`,
      );
    }
    this.inFlightMutations.add(mutLockKey);

    try {
      const inflight = this.inFlightRefreshes.get(existing.id);
      if (inflight) {
        await inflight.catch(() => {});
      }

      const intent = await this.auditService.recordPendingIntent({
        guildId: input.guildId,
        actorId: input.actorId,
        action: "dashboard.settings.update",
        targetServerId: mapping.id,
        targetPanelId: mapping.panelConnectionId,
        targetName: existing.name,
        metadata: {
          dashboardId: existing.id,
          dashboardName: existing.name,
          allowServerSelection: nextAllowSelect,
        },
      });

      try {
        const updated = (await this.prisma.dashboard.update({
          where: { id: existing.id },
          data: {
            allowedRoleIds: nextRoleIds,
            allowServerSelection: nextAllowSelect,
            serverMappingId: mapping.id,
          },
        })) as DashboardRecord;

        await this.auditService.finalizeOutcome(intent.id, input.guildId, {
          outcome: "CONFIRMED",
        });

        await this.refreshDashboard(input.guildId, updated.id, {
          actorId: input.actorId,
          skipEditIfUnchanged: false,
        });

        return await this.getDashboard(input.guildId, updated.id);
      } catch (error) {
        await this.auditService.finalizeOutcome(intent.id, input.guildId, {
          outcome: "FAILED",
          failureReason: error instanceof Error ? error.message : "Settings update failed",
        });
        throw error;
      }
    } finally {
      this.inFlightMutations.delete(mutLockKey);
    }
  }

  public async switchDashboardServer(params: {
    guildId: string;
    dashboardId: string;
    actorId: string;
    newServerMappingId: string;
  }): Promise<DashboardRecord> {
    const dashboard = await this.getDashboard(params.guildId, params.dashboardId);
    if (!dashboard.allowServerSelection) {
      throw new DashboardConfigurationError("Server switching is disabled on this dashboard.");
    }

    const newMapping = await this.mappingService.getMapping(
      params.guildId,
      params.newServerMappingId,
    );

    const audienceOk = await this.canAudienceViewServer(
      params.guildId,
      dashboard.allowedRoleIds,
      newMapping.id,
    );
    if (!audienceOk) {
      throw new DashboardConfigurationError(
        `Cannot switch this shared dashboard to **${newMapping.serverName}** because not all configured audience roles have permission to view that server.`,
      );
    }

    const mutLockKey = `${params.guildId}:dash:${dashboard.id}`;
    if (this.inFlightMutations.has(mutLockKey)) {
      throw new DashboardConfigurationError(
        `Another server switch or configuration change for dashboard "${dashboard.name}" is already in progress.`,
      );
    }
    this.inFlightMutations.add(mutLockKey);

    try {
      const inflight = this.inFlightRefreshes.get(dashboard.id);
      if (inflight) {
        await inflight.catch(() => {});
      }

      const intent = await this.auditService.recordPendingIntent({
        guildId: params.guildId,
        actorId: params.actorId,
        action: "dashboard.server.select",
        targetServerId: newMapping.id,
        targetPanelId: newMapping.panelConnectionId,
        targetName: `${dashboard.name} -> ${newMapping.serverName}`,
        metadata: {
          dashboardId: dashboard.id,
          dashboardName: dashboard.name,
          previousServerId: dashboard.serverMappingId ?? "none",
          newServerId: newMapping.id,
        },
      });

      try {
        await this.prisma.dashboard.update({
          where: { id: dashboard.id },
          data: {
            serverMappingId: newMapping.id,
            lastContentHash: null,
          },
        });

        await this.auditService.finalizeOutcome(intent.id, params.guildId, {
          outcome: "CONFIRMED",
        });

        const refreshed = await this.refreshDashboard(params.guildId, dashboard.id, {
          actorId: params.actorId,
          skipEditIfUnchanged: false,
        });
        return refreshed.dashboard;
      } catch (error) {
        await this.auditService.finalizeOutcome(intent.id, params.guildId, {
          outcome: "FAILED",
          failureReason: error instanceof Error ? error.message : "Failed to switch server",
        });
        throw error;
      }
    } finally {
      this.inFlightMutations.delete(mutLockKey);
    }
  }

  public async removeDashboard(input: RemoveDashboardInput): Promise<{
    dashboard: DashboardRecord;
    deletedChannel: boolean;
  }> {
    const dashboard = await this.getDashboard(input.guildId, input.dashboardId);

    const intent = await this.auditService.recordPendingIntent({
      guildId: input.guildId,
      actorId: input.actorId,
      action: "dashboard.remove",
      targetServerId: dashboard.serverMappingId,
      targetName: dashboard.name,
      metadata: {
        dashboardId: dashboard.id,
        dashboardName: dashboard.name,
      },
    });

    try {
      const guild = await this.fetchGuildSafely(input.guildId);
      let deletedChannel = false;

      if (guild) {
        const { channel } = await this.fetchTextChannelSafely(guild, dashboard.channelId);
        if (channel) {
          if (dashboard.messageId) {
            const msg = await channel.messages.fetch(dashboard.messageId).catch(() => null);
            if (msg && typeof msg.delete === "function") {
              await Promise.resolve(msg.delete()).catch(() => {});
            }
          }

          // Never delete a user-created channel; only delete a dedicated bot-created channel if requested and unshared
          if (input.deleteCreatedChannel && dashboard.createdChannel) {
            const siblings = await this.prisma.dashboard.count({
              where: {
                guildId: input.guildId,
                channelId: dashboard.channelId,
                id: { not: dashboard.id },
              },
            });
            if (siblings === 0) {
              await channel
                .delete(`PanelCord dashboard "${dashboard.name}" removed by ${input.actorId}`)
                .then(() => {
                  deletedChannel = true;
                })
                .catch((err) => {
                  logger.warn(
                    { guildId: input.guildId, dashboardId: dashboard.id, err },
                    "Failed to delete dedicated dashboard channel during removal",
                  );
                });
            }
          }
        }
      }

      await this.prisma.dashboard.delete({
        where: { id: dashboard.id },
      });

      await this.auditService.finalizeOutcome(intent.id, input.guildId, {
        outcome: "CONFIRMED",
        metadata: { deletedChannel },
      });

      return { dashboard, deletedChannel };
    } catch (error) {
      await this.auditService.finalizeOutcome(intent.id, input.guildId, {
        outcome: "FAILED",
        failureReason: error instanceof Error ? error.message : "Failed to remove dashboard",
      });
      throw error;
    }
  }

  /**
   * Coalesces concurrent refreshes targeting the same dashboard ID so duplicate Discord edits
   * and duplicate Pterodactyl telemetry calls cannot race.
   */
  public async refreshDashboard(
    guildId: string,
    dashboardIdOrName: string,
    options?: {
      skipEditIfUnchanged?: boolean;
      actorId?: string;
      cachedSnapshot?: TelemetrySnapshot;
    },
  ): Promise<DashboardRefreshResult> {
    const existing = await this.getDashboard(guildId, dashboardIdOrName);
    const active = this.inFlightRefreshes.get(existing.id);
    if (active) {
      const coalesced = await active;
      return { ...coalesced, coalesced: true };
    }

    const runPromise = this.executeRefreshInternal(existing, options).finally(() => {
      this.inFlightRefreshes.delete(existing.id);
    });
    this.inFlightRefreshes.set(existing.id, runPromise);
    return runPromise;
  }

  /**
   * Revalidates all non-unavailable dashboards in a guild after RBAC, Discord permission,
   * role, member, channel, or server-mapping changes, redacting any that are no longer safe.
   */
  public async revalidateGuildDashboards(
    guildId: string,
    reason = "privacy_sync",
  ): Promise<number> {
    const active = this.inFlightRevalidations.get(guildId);
    if (active) {
      return active;
    }

    const promise = (async (): Promise<number> => {
      const guild = await this.fetchGuildSafely(guildId);
      if (!guild) {
        return 0;
      }

      const dashboards = (await this.prisma.dashboard.findMany({
        where: { guildId },
      })) as DashboardRecord[];

      let invalidated = 0;
      for (const dash of dashboards) {
        if (dash.status === "UNAVAILABLE") {
          continue;
        }
        const { channel, deleted: channelDeleted } = await this.fetchTextChannelSafely(
          guild,
          dash.channelId,
        );
        if (channelDeleted || !channel) {
          await this.prisma.dashboard
            .update({
              where: { id: dash.id },
              data: {
                status: "UNAVAILABLE",
                statusReason: channelDeleted
                  ? "Dashboard channel was deleted."
                  : "Dashboard channel is inaccessible.",
              },
            })
            .catch(() => {});
          invalidated++;
          continue;
        }

        if (!dash.serverMappingId) {
          await this.redactAndMarkUnavailable(
            dash,
            channel,
            "The linked server for this dashboard has been unlinked.",
          );
          invalidated++;
          continue;
        }

        const mapping = await this.prisma.serverMapping
          .findFirst({ where: { id: dash.serverMappingId, guildId }, select: { id: true } })
          .catch(() => null);
        if (!mapping) {
          await this.redactAndMarkUnavailable(
            dash,
            channel,
            "Associated server mapping or panel connection no longer exists.",
          );
          invalidated++;
          continue;
        }

        const safety = await this.validateChannelAndAudienceSafety({
          guild,
          channel,
          allowedRoleIds: dash.allowedRoleIds,
          serverMappingId: dash.serverMappingId,
          allowServerSelection: dash.allowServerSelection,
        });
        if (!safety.safe) {
          logger.info(
            { guildId, dashboardId: dash.id, syncReason: reason, safetyReason: safety.reason },
            "Redacting dashboard after privacy revalidation failure",
          );
          await this.redactAndMarkUnavailable(
            dash,
            channel,
            safety.reason,
            undefined,
            safety.isMissingPerms,
          );
          invalidated++;
        }
      }

      return invalidated;
    })().finally(() => {
      this.inFlightRevalidations.delete(guildId);
    });

    this.inFlightRevalidations.set(guildId, promise);
    return promise;
  }

  private async executeRefreshInternal(
    dashboard: DashboardRecord,
    options?: {
      skipEditIfUnchanged?: boolean;
      actorId?: string;
      cachedSnapshot?: TelemetrySnapshot;
    },
  ): Promise<DashboardRefreshResult> {
    const guild = await this.fetchGuildSafely(dashboard.guildId);
    if (!guild) {
      return {
        dashboard,
        edited: false,
        recreatedMessage: false,
        redacted: false,
        coalesced: false,
        status: dashboard.status,
        reason: "Discord guild is currently unavailable.",
      };
    }

    const { channel, deleted: channelDeleted } = await this.fetchTextChannelSafely(
      guild,
      dashboard.channelId,
    );

    if (channelDeleted || !channel) {
      const reason = channelDeleted
        ? "Dashboard channel was deleted."
        : "Dashboard channel is inaccessible or unsupported.";
      const updated = (await this.prisma.dashboard.update({
        where: { id: dashboard.id },
        data: { status: "UNAVAILABLE", statusReason: reason },
      })) as DashboardRecord;
      return {
        dashboard: updated,
        edited: false,
        recreatedMessage: false,
        redacted: false,
        coalesced: false,
        status: "UNAVAILABLE",
        reason,
      };
    }

    // Re-check server mapping existence first
    if (!dashboard.serverMappingId) {
      return this.redactAndMarkUnavailable(
        dashboard,
        channel,
        "The linked server for this dashboard has been unlinked.",
        options?.actorId,
      );
    }

    const safety = await this.validateChannelAndAudienceSafety({
      guild,
      channel,
      allowedRoleIds: dashboard.allowedRoleIds,
      serverMappingId: dashboard.serverMappingId,
      allowServerSelection: dashboard.allowServerSelection,
    });

    if (!safety.safe) {
      return this.redactAndMarkUnavailable(
        dashboard,
        channel,
        safety.reason,
        options?.actorId,
        safety.isMissingPerms,
      );
    }

    const refreshedAt = new Date();
    const build = await this.buildLiveDashboardView({
      dashboardId: dashboard.id,
      guildId: dashboard.guildId,
      name: dashboard.name,
      serverMappingId: dashboard.serverMappingId,
      allowServerSelection: dashboard.allowServerSelection,
      refreshedAt,
      cachedSnapshot: options?.cachedSnapshot,
    });

    // If mapping was concurrently unlinked/panel disconnected during telemetry fetch -> redact
    if (build.unlinkedOrDisconnected) {
      return this.redactAndMarkUnavailable(
        dashboard,
        channel,
        build.statusReason ?? "Associated server mapping or panel connection no longer exists.",
        options?.actorId,
      );
    }

    // Re-check latest persisted dashboard selection so slow in-flight refreshes
    // never overwrite a newer server selection switch.
    const currentRecord = (await this.prisma.dashboard
      .findFirst({
        where: { id: dashboard.id, guildId: dashboard.guildId },
      })
      .catch(() => null)) as DashboardRecord | null;
    if (!currentRecord || currentRecord.serverMappingId !== dashboard.serverMappingId) {
      return {
        dashboard: currentRecord ?? dashboard,
        edited: false,
        recreatedMessage: false,
        redacted: false,
        coalesced: false,
        status: currentRecord?.status ?? dashboard.status,
        reason: "Skipped stale refresh because dashboard server selection changed concurrently.",
      };
    }

    const rendered = this.renderFromSnapshot({
      dashboard,
      inspection: build.inspection,
      errorReason: build.statusReason,
      refreshedAt,
    });

    let message: Message | null = null;
    let messageMissing = false;

    if (dashboard.messageId) {
      try {
        message = await channel.messages.fetch(dashboard.messageId);
      } catch (err) {
        if (isDiscordUnknownMessage(err)) {
          messageMissing = true;
        } else if (isDiscordMissingPermissions(err)) {
          const updated = (await this.prisma.dashboard.update({
            where: { id: dashboard.id },
            data: {
              status: "UNAVAILABLE",
              statusReason: "Missing bot permissions to access dashboard message.",
            },
          })) as DashboardRecord;
          return {
            dashboard: updated,
            edited: false,
            recreatedMessage: false,
            redacted: false,
            coalesced: false,
            status: "UNAVAILABLE",
            reason: updated.statusReason ?? undefined,
          };
        } else {
          throw err;
        }
      }
    } else {
      messageMissing = true;
    }

    if (messageMissing || !message) {
      const recreated = await channel.send(rendered.payload);
      const updated = (await this.prisma.dashboard.update({
        where: { id: dashboard.id },
        data: {
          messageId: recreated.id,
          status: build.status,
          statusReason: build.statusReason,
          lastContentHash: rendered.contentHash,
          lastObservedAt: build.observedAt ?? dashboard.lastObservedAt,
          lastRefreshedAt: refreshedAt,
        },
      })) as DashboardRecord;

      return {
        dashboard: updated,
        edited: true,
        recreatedMessage: true,
        redacted: false,
        coalesced: false,
        status: updated.status,
        reason: updated.statusReason ?? undefined,
      };
    }

    const contentUnchanged = dashboard.lastContentHash === rendered.contentHash;
    if (options?.skipEditIfUnchanged && contentUnchanged && dashboard.status === build.status) {
      return {
        dashboard,
        edited: false,
        recreatedMessage: false,
        redacted: false,
        coalesced: false,
        status: dashboard.status,
        reason: dashboard.statusReason ?? undefined,
      };
    }

    await message.edit(rendered.payload);
    const updated = (await this.prisma.dashboard.update({
      where: { id: dashboard.id },
      data: {
        status: build.status,
        statusReason: build.statusReason,
        lastContentHash: rendered.contentHash,
        lastObservedAt: build.observedAt ?? dashboard.lastObservedAt,
        lastRefreshedAt: refreshedAt,
      },
    })) as DashboardRecord;

    return {
      dashboard: updated,
      edited: true,
      recreatedMessage: false,
      redacted: false,
      coalesced: false,
      status: updated.status,
      reason: updated.statusReason ?? undefined,
    };
  }

  private async redactAndMarkUnavailable(
    dashboard: DashboardRecord,
    channel: TextChannel | NewsChannel,
    reason: string,
    actorId?: string,
    missingPerms = false,
  ): Promise<DashboardRefreshResult> {
    let messageEdited = false;
    let messageDeletedFallback = false;
    let redactionFailed = false;

    if (dashboard.messageId) {
      if (!missingPerms) {
        try {
          const msg = await channel.messages.fetch(dashboard.messageId);
          const redactedEmbed = new EmbedBuilder()
            .setColor(0xed4245)
            .setTitle(`🔒 Dashboard Unavailable: ${truncateText(dashboard.name, 80)}`)
            .setDescription(
              [
                "This dashboard's server details have been redacted because it is no longer valid or authorized.",
                "",
                `**Reason:** ${truncateText(reason, 300)}`,
                "",
                "Ask an administrator to inspect `/dashboard settings` or remove this dashboard with `/dashboard remove`.",
              ].join("\n"),
            )
            .setTimestamp();

          await msg.edit({
            content: "",
            embeds: [redactedEmbed],
            components: [],
            allowedMentions: { parse: [] },
          });
          messageEdited = true;
        } catch (editErr) {
          logger.error(
            { guildId: dashboard.guildId, dashboardId: dashboard.id, err: editErr },
            "Failed to edit unavailable dashboard message; attempting deletion fallback",
          );
          try {
            const msg = await channel.messages.fetch(dashboard.messageId);
            await msg.delete();
            messageDeletedFallback = true;
          } catch {
            redactionFailed = true;
          }
        }
      } else {
        redactionFailed = true;
      }
    }

    const updated = (await this.prisma.dashboard.update({
      where: { id: dashboard.id },
      data: {
        status: "UNAVAILABLE",
        statusReason: reason,
        lastContentHash: null,
        ...(messageDeletedFallback ? { messageId: null } : {}),
      },
    })) as DashboardRecord;

    if (messageEdited || messageDeletedFallback) {
      await this.auditService.recordEvent({
        guildId: dashboard.guildId,
        actorId: actorId ?? dashboard.createdBy,
        action: "dashboard.redacted",
        outcome: "CONFIRMED",
        targetServerId: dashboard.serverMappingId,
        targetName: dashboard.name,
        failureReason: reason,
        metadata: {
          dashboardId: dashboard.id,
          dashboardName: dashboard.name,
          status: "UNAVAILABLE",
        },
      });
    } else if (redactionFailed) {
      await this.auditService.recordEvent({
        guildId: dashboard.guildId,
        actorId: actorId ?? dashboard.createdBy,
        action: "dashboard.redacted",
        outcome: "FAILED",
        targetServerId: dashboard.serverMappingId,
        targetName: dashboard.name,
        failureReason: `Failed to redact or delete unsafe dashboard message: ${reason}`,
        metadata: {
          dashboardId: dashboard.id,
          dashboardName: dashboard.name,
          status: "UNAVAILABLE",
        },
      });
      await this.notifyAuthorizedAdminOfRedactionFailure(dashboard, reason).catch(() => {});
    }

    return {
      dashboard: updated,
      edited: messageEdited || messageDeletedFallback,
      recreatedMessage: false,
      redacted: messageEdited || messageDeletedFallback,
      coalesced: false,
      status: "UNAVAILABLE",
      reason,
    };
  }

  /**
   * Restores persisted dashboards on bot startup (or recovery trigger):
   * recreates missing messages without duplicating live ones, redacts unsafe dashboards,
   * and preserves state across restarts.
   */
  public async recoverDashboardsOnStartup(): Promise<DashboardRecoverySummary> {
    const summary: DashboardRecoverySummary = {
      totalChecked: 0,
      restoredMessages: 0,
      refreshed: 0,
      redacted: 0,
      unavailable: 0,
      skipped: 0,
    };

    if (!this.client) {
      return summary;
    }

    const allDashboards = (await this.prisma.dashboard.findMany({
      orderBy: [{ guildId: "asc" }, { createdAt: "asc" }],
    })) as DashboardRecord[];

    for (const dash of allDashboards) {
      summary.totalChecked++;
      try {
        const res = await this.refreshDashboard(dash.guildId, dash.id, {
          skipEditIfUnchanged: true,
        });
        if (res.recreatedMessage) summary.restoredMessages++;
        else if (res.redacted) summary.redacted++;
        else if (res.edited) summary.refreshed++;
        else if (res.status === "UNAVAILABLE") summary.unavailable++;
        else summary.skipped++;
      } catch (err) {
        logger.warn(
          { guildId: dash.guildId, dashboardId: dash.id, err },
          "Dashboard recovery failed for record; marking unavailable/skipped",
        );
        summary.unavailable++;
      }
    }

    return summary;
  }

  private async notifyAuthorizedAdminOfRedactionFailure(
    dashboard: DashboardRecord,
    reason: string,
  ): Promise<void> {
    const guild = await this.fetchGuildSafely(dashboard.guildId);
    if (!guild || typeof guild.fetchOwner !== "function") {
      return;
    }

    // If no Discord audit channel is configured, fall back to notifying the guild owner directly
    const auditConfig = await this.prisma.auditConfig
      .findUnique({ where: { guildId: dashboard.guildId } })
      .catch(() => null);
    if (auditConfig?.channelId) {
      return;
    }

    const owner = await guild.fetchOwner().catch(() => null);
    if (!owner || typeof owner.send !== "function") {
      return;
    }

    await owner
      .send({
        content: `⚠️ **PanelCord Security Notice (${truncateText(guild.name, 60)})**\nFailed to automatically redact or delete unsafe dashboard **${truncateText(dashboard.name, 60)}** in <#${dashboard.channelId}>.\n**Reason:** ${truncateText(reason, 200)}\nPlease inspect permissions and remove the message or run \`/dashboard remove\`.`,
      })
      .catch(() => {});
  }

  private async buildLiveDashboardView(params: {
    dashboardId: string;
    guildId: string;
    name: string;
    serverMappingId: string;
    allowServerSelection: boolean;
    refreshedAt: Date;
    cachedSnapshot?: TelemetrySnapshot;
  }): Promise<{
    inspection: ServerInspectionResult | null;
    status: DashboardStatus;
    statusReason: string | null;
    observedAt: Date | null;
    refreshedAt: Date;
    unlinkedOrDisconnected: boolean;
  }> {
    try {
      if (
        params.cachedSnapshot &&
        params.cachedSnapshot.guildId === params.guildId &&
        params.cachedSnapshot.serverMappingId === params.serverMappingId
      ) {
        const mapping = await this.mappingService.getMapping(
          params.guildId,
          params.serverMappingId,
        );
        if (mapping.panelConnectionId === params.cachedSnapshot.panelConnectionId) {
          if (!params.cachedSnapshot.details) {
            return {
              inspection: null,
              status: "STALE",
              statusReason:
                params.cachedSnapshot.unavailableReason ?? "Telemetry temporarily unavailable.",
              observedAt: params.cachedSnapshot.lastSuccessAt ?? params.cachedSnapshot.observedAt,
              refreshedAt: params.refreshedAt,
              unlinkedOrDisconnected: false,
            };
          }

          const inspection: ServerInspectionResult = {
            mapping,
            details: params.cachedSnapshot.details,
            observedAt: params.cachedSnapshot.lastSuccessAt ?? params.cachedSnapshot.observedAt,
          };

          if (params.cachedSnapshot.isStale) {
            return {
              inspection,
              status: "STALE",
              statusReason:
                params.cachedSnapshot.unavailableReason ?? "Showing last known telemetry (stale).",
              observedAt: inspection.observedAt,
              refreshedAt: params.refreshedAt,
              unlinkedOrDisconnected: false,
            };
          }

          const { server, resources, resourcesUnavailableReason } = inspection.details;
          if (!resources && !server.isSuspended && !server.isInstalling && !server.isTransferring) {
            return {
              inspection,
              status: "STALE",
              statusReason: formatUnavailableReason(
                resourcesUnavailableReason ?? "daemon_unavailable",
              ),
              observedAt: inspection.observedAt,
              refreshedAt: params.refreshedAt,
              unlinkedOrDisconnected: false,
            };
          }

          return {
            inspection,
            status: "ACTIVE",
            statusReason: null,
            observedAt: inspection.observedAt,
            refreshedAt: params.refreshedAt,
            unlinkedOrDisconnected: false,
          };
        }
      }

      const inspection = await this.powerService.inspectServer(
        params.guildId,
        params.serverMappingId,
      );
      const { server, resources, resourcesUnavailableReason } = inspection.details;

      if (!resources && !server.isSuspended && !server.isInstalling && !server.isTransferring) {
        return {
          inspection,
          status: "STALE",
          statusReason: formatUnavailableReason(resourcesUnavailableReason ?? "daemon_unavailable"),
          observedAt: inspection.observedAt,
          refreshedAt: params.refreshedAt,
          unlinkedOrDisconnected: false,
        };
      }

      return {
        inspection,
        status: "ACTIVE",
        statusReason: null,
        observedAt: inspection.observedAt,
        refreshedAt: params.refreshedAt,
        unlinkedOrDisconnected: false,
      };
    } catch (error) {
      if (
        error instanceof ServerMappingNotFoundError ||
        error instanceof PanelConnectionNotFoundError
      ) {
        return {
          inspection: null,
          status: "UNAVAILABLE",
          statusReason: "Associated server mapping or panel connection was removed.",
          observedAt: null,
          refreshedAt: params.refreshedAt,
          unlinkedOrDisconnected: true,
        };
      }

      let safeReason = "Unable to communicate with panel.";
      if (error instanceof PterodactylAuthError) {
        safeReason = "Panel API credentials are invalid or revoked.";
      } else if (error instanceof PterodactylForbiddenError) {
        safeReason = "Panel API key lacks permission to inspect this server.";
      } else if (error instanceof PterodactylNotFoundError) {
        safeReason = "Server was not found on the connected Pterodactyl panel.";
      } else if (error instanceof PterodactylRateLimitError) {
        safeReason = "Panel API is temporarily rate limited.";
      } else if (error instanceof PterodactylTimeoutError) {
        safeReason = "Timed out waiting for Pterodactyl panel response.";
      } else if (
        error instanceof PterodactylNetworkError ||
        error instanceof PterodactylServerError
      ) {
        safeReason = "Pterodactyl panel is unreachable or returned an error.";
      }

      return {
        inspection: null,
        status: "STALE",
        statusReason: safeReason,
        observedAt: null,
        refreshedAt: params.refreshedAt,
        unlinkedOrDisconnected: false,
      };
    }
  }

  private renderFromSnapshot(params: {
    dashboard: DashboardRecord;
    inspection: ServerInspectionResult | null;
    errorReason: string | null;
    refreshedAt: Date;
  }): { payload: DashboardRenderPayload; contentHash: string } {
    const { dashboard, inspection, errorReason, refreshedAt } = params;
    const refUnix = Math.floor(refreshedAt.getTime() / 1000);

    if (!inspection) {
      const embed = new EmbedBuilder()
        .setColor(0xfee75c)
        .setTitle(`📊 ${truncateText(dashboard.name, 80)} — Telemetry Stale / Unavailable`)
        .setDescription(
          errorReason
            ? `**Status:** ⚠️ Stale / Unavailable — ${truncateText(errorReason, 250)}`
            : "**Status:** ⚠️ Stale / Unavailable",
        )
        .addFields(
          {
            name: "Last Observed",
            value: dashboard.lastObservedAt
              ? `<t:${Math.floor(dashboard.lastObservedAt.getTime() / 1000)}:R>`
              : "Unavailable",
            inline: true,
          },
          { name: "Last Dashboard Refresh", value: `<t:${refUnix}:R>`, inline: true },
        )
        .setFooter({ text: "Manual Refresh & Controls • Runtime RBAC enforced" })
        .setTimestamp(refreshedAt);

      const disabledStates = {
        start: true,
        stop: true,
        restart: true,
        kill: true,
      };

      const rows = this.buildActionRows(dashboard, disabledStates);
      const contentHash = computePayloadHash({
        dashboardId: dashboard.id,
        serverMappingId: dashboard.serverMappingId,
        status: "STALE",
        powerState: "unavailable",
        cpu: "unavailable",
        memory: "unavailable",
        disk: "unavailable",
        uptime: "unavailable",
        staleIndicator: errorReason,
        disabledStates,
      });

      return {
        payload: { embeds: [embed], components: rows, allowedMentions: { parse: [] } },
        contentHash,
      };
    }

    const { mapping, details, observedAt } = inspection;
    const { server, resources, resourcesUnavailableReason } = details;
    const obsUnix = Math.floor(observedAt.getTime() / 1000);

    const stateStr = resources?.currentState ?? "unknown";
    const isOffline = stateStr === "offline" || stateStr === "stopped";
    const isRunning = stateStr === "running";
    const isStarting = stateStr === "starting";
    const isStopping = stateStr === "stopping";
    const isLocked = Boolean(
      server.isSuspended || resources?.isSuspended || server.isInstalling || server.isTransferring,
    );
    const telemetryMissing = !resources;

    let powerLabel = "❓ Unknown";
    let color = 0x5865f2;
    if (server.isSuspended || resources?.isSuspended) {
      powerLabel = "⛔ Suspended";
      color = 0xed4245;
    } else if (server.isInstalling) {
      powerLabel = "⚙️ Installing";
      color = 0xfee75c;
    } else if (server.isTransferring) {
      powerLabel = "🔄 Transferring";
      color = 0xfee75c;
    } else if (!resources) {
      powerLabel = `⚠️ Unavailable (${formatUnavailableReason(resourcesUnavailableReason ?? "daemon_unavailable")})`;
      color = 0xfee75c;
    } else if (isRunning) {
      powerLabel = "🟢 Running";
      color = 0x57f287;
    } else if (isStarting) {
      powerLabel = "🟡 Starting";
      color = 0xfee75c;
    } else if (isStopping) {
      powerLabel = "🟠 Stopping";
      color = 0xe67e22;
    } else if (isOffline) {
      powerLabel = "⚫ Offline";
      color = 0x747f8d;
    }

    const cpuLimitLabel = server.limits.cpu === 0 ? "Unlimited" : `${server.limits.cpu}%`;
    const cpuText = resources
      ? resources.missingMetrics?.cpu
        ? `Unknown / ${cpuLimitLabel}`
        : `${formatCpu(resources.cpuPercentage)} / ${cpuLimitLabel}`
      : `Unavailable (Limit: ${cpuLimitLabel})`;

    const memText = resources
      ? resources.missingMetrics?.memory
        ? "Unknown"
        : formatMemoryUsage(
            resources.memoryBytes,
            resources.memoryLimitBytes,
            resources.isMemoryUnlimited,
          )
      : "Unavailable";

    const diskText = resources
      ? resources.missingMetrics?.disk
        ? "Unknown"
        : formatMemoryUsage(
            resources.diskBytes,
            resources.diskLimitBytes,
            resources.isDiskUnlimited,
          )
      : "Unavailable";

    let uptimeText = "Unavailable";
    if (resources) {
      if (resources.missingMetrics?.uptime) uptimeText = "Unknown";
      else if (isOffline) uptimeText = "0s (Offline)";
      else uptimeText = formatUptime(resources.uptimeMs);
    }

    const staleIndicator =
      errorReason ??
      (resourcesUnavailableReason ? formatUnavailableReason(resourcesUnavailableReason) : null);

    const embed = new EmbedBuilder()
      .setColor(color)
      .setTitle(`📊 ${truncateText(server.name, 90)}`)
      .setDescription(
        staleIndicator
          ? `**Dashboard:** ${truncateText(dashboard.name, 60)} • ⚠️ **Stale / Unavailable:** ${staleIndicator}`
          : `**Dashboard:** ${truncateText(dashboard.name, 60)}`,
      )
      .addFields(
        { name: "Associated Panel", value: truncateText(mapping.panelName, 80), inline: true },
        { name: "Power State", value: powerLabel, inline: true },
        { name: "Uptime", value: uptimeText, inline: true },
        { name: "CPU Usage / Limit", value: cpuText, inline: true },
        { name: "Memory Usage / Limit", value: memText, inline: true },
        { name: "Disk Usage / Limit", value: diskText, inline: true },
        { name: "Last Observed", value: `<t:${obsUnix}:R> (<t:${obsUnix}:T>)`, inline: true },
        { name: "Last Refreshed", value: `<t:${refUnix}:R> (<t:${refUnix}:T>)`, inline: true },
      )
      .setFooter({ text: "Manual Refresh • Permissions revalidated on every action" })
      .setTimestamp(refreshedAt);

    const disabledStates = {
      start: isLocked || telemetryMissing || isRunning || isStarting,
      stop: isLocked || telemetryMissing || isOffline || isStopping,
      restart: isLocked || telemetryMissing,
      kill: isLocked || telemetryMissing || isOffline,
    };

    const rows = this.buildActionRows(dashboard, disabledStates);
    const contentHash = computePayloadHash({
      dashboardId: dashboard.id,
      serverMappingId: mapping.id,
      status: staleIndicator ? "STALE" : "ACTIVE",
      powerState: powerLabel,
      cpu: cpuText,
      memory: memText,
      disk: diskText,
      uptime: uptimeText,
      staleIndicator,
      disabledStates,
    });

    return {
      payload: { embeds: [embed], components: rows, allowedMentions: { parse: [] } },
      contentHash,
    };
  }

  private buildActionRows(
    dashboard: DashboardRecord,
    disabled: { start: boolean; stop: boolean; restart: boolean; kill: boolean },
  ): ActionRowBuilder<ButtonBuilder>[] {
    const primaryRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`dash:act:${dashboard.id}:start`)
        .setLabel("Start")
        .setStyle(ButtonStyle.Success)
        .setDisabled(disabled.start),
      new ButtonBuilder()
        .setCustomId(`dash:act:${dashboard.id}:stop`)
        .setLabel("Stop")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(disabled.stop),
      new ButtonBuilder()
        .setCustomId(`dash:act:${dashboard.id}:restart`)
        .setLabel("Restart")
        .setStyle(ButtonStyle.Primary)
        .setDisabled(disabled.restart),
      new ButtonBuilder()
        .setCustomId(`dash:act:${dashboard.id}:kill`)
        .setLabel("Kill")
        .setStyle(ButtonStyle.Danger)
        .setDisabled(disabled.kill),
      new ButtonBuilder()
        .setCustomId(`dash:ref:${dashboard.id}`)
        .setLabel("Refresh")
        .setStyle(ButtonStyle.Secondary),
    );

    const rows: ActionRowBuilder<ButtonBuilder>[] = [primaryRow];

    if (dashboard.allowServerSelection) {
      rows.push(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`dash:pick:${dashboard.id}`)
            .setLabel("Select Server")
            .setStyle(ButtonStyle.Secondary),
        ),
      );
    }

    return rows;
  }

  public getInFlightRefreshCount(): number {
    return this.inFlightRefreshes.size;
  }

  public buildPublicMappingOption(mapping: ServerMappingWithPanel): {
    label: string;
    value: string;
    description: string;
  } {
    return {
      label: truncateText(`${mapping.serverName} [${mapping.pterodactylServerId}]`, 100),
      value: mapping.id,
      description: truncateText(`Panel: ${mapping.panelName}`, 100),
    };
  }
}

export const sharedDashboardService = new DashboardService();
