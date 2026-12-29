import {
  ChannelType,
  DiscordAPIError,
  EmbedBuilder,
  OverwriteType,
  PermissionFlagsBits,
  type Client,
  type Guild,
  type NewsChannel,
  type TextChannel,
} from "discord.js";
import type { PrismaClient } from "../database/generated/client.js";
import { prisma as defaultPrisma } from "../database/index.js";
import { AuthorizationService, sharedAuthService } from "./authorizationService.js";
import { PERMISSION_ACTIONS } from "./permissions/types.js";
import { evaluatePermissionDecision } from "./authorizationService.js";
import { logger } from "../utils/logger.js";

export interface NotificationDeliveryItem {
  readonly guildId: string;
  readonly channelId: string;
  readonly serverMappingId: string | null;
  readonly serverName?: string | null;
  readonly alertKey: string;
  readonly mentionRoleIds?: readonly string[];
  readonly embed: EmbedBuilder;
  readonly coalescingKey?: string;
}

export interface DeliveryResult {
  delivered: boolean;
  reason?: string;
  blockedPermanently?: boolean;
  authorizedMentionRoleIds?: string[];
}

export interface NotificationDeliveryServiceOptions {
  client?: Client;
  prismaClient?: PrismaClient;
  authService?: AuthorizationService;
  maxQueueSize?: number;
  maxPerGuildQueue?: number;
  maxConcurrent?: number;
  maxRetries?: number;
  channelBackoffMs?: number;
}

const DEFAULT_MAX_QUEUE_SIZE = 500;
const DEFAULT_MAX_PER_GUILD_QUEUE = 100;
const DEFAULT_MAX_CONCURRENT = 3;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_CHANNEL_BACKOFF_MS = 60_000;

function isPermanentDiscordError(error: unknown): boolean {
  if (!(error instanceof DiscordAPIError)) {
    return false;
  }
  return error.code === 10003 || error.code === 50001 || error.code === 50013;
}

function isRetryableDiscordError(error: unknown): boolean {
  if (!(error instanceof DiscordAPIError)) {
    return false;
  }
  return error.status === 429 || (typeof error.status === "number" && error.status >= 500);
}

function getRetryDelayMs(error: unknown, attempt: number): number {
  if (error instanceof DiscordAPIError) {
    const raw = error.rawError as { retry_after?: number } | undefined;
    if (raw && typeof raw.retry_after === "number" && Number.isFinite(raw.retry_after)) {
      return Math.min(Math.max(250, Math.ceil(raw.retry_after * 1000)), 30_000);
    }
  }
  return Math.min(1000 * 2 ** attempt, 10_000);
}

/**
 * Validates channel ownership, bot permissions, audience safety, and authorized mention roles
 * before storing alert configurations or delivering Discord notifications.
 */
export class NotificationDeliveryService {
  private readonly prisma: PrismaClient;
  private readonly authService: AuthorizationService;
  private client?: Client;
  private readonly maxQueueSize: number;
  private readonly maxPerGuildQueue: number;
  private readonly maxConcurrent: number;
  private readonly maxRetries: number;
  private readonly channelBackoffMs: number;

  private readonly queue: Array<{
    item: NotificationDeliveryItem;
    resolve: (result: DeliveryResult) => void;
  }> = [];
  private activeDeliveries = 0;
  private draining = false;
  private stopped = false;
  private readonly channelCooldownUntil = new Map<string, number>();

  private deliveredCount = 0;
  private failedCount = 0;
  private droppedCount = 0;
  private coalescedCount = 0;

  constructor(options?: NotificationDeliveryServiceOptions) {
    this.client = options?.client;
    this.prisma = options?.prismaClient ?? defaultPrisma;
    this.authService = options?.authService ?? sharedAuthService;
    this.maxQueueSize = Math.max(10, options?.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE);
    this.maxPerGuildQueue = Math.max(5, options?.maxPerGuildQueue ?? DEFAULT_MAX_PER_GUILD_QUEUE);
    this.maxConcurrent = Math.max(1, options?.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    this.maxRetries = Math.max(0, options?.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.channelBackoffMs = Math.max(1000, options?.channelBackoffMs ?? DEFAULT_CHANNEL_BACKOFF_MS);
  }

  public setClient(client: Client): void {
    this.client = client;
  }

  public stop(): void {
    this.stopped = true;
    while (this.queue.length > 0) {
      const entry = this.queue.shift();
      entry?.resolve({ delivered: false, reason: "Notification delivery service stopped." });
    }
    this.channelCooldownUntil.clear();
  }

  public start(): void {
    this.stopped = false;
  }

  private async fetchGuild(guildId: string): Promise<Guild | null> {
    if (!this.client) {
      return null;
    }
    return (
      this.client.guilds.cache.get(guildId) ??
      (await this.client.guilds.fetch(guildId).catch(() => null))
    );
  }

  private async fetchTextChannel(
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
      if (error instanceof DiscordAPIError && error.code === 10003) {
        return { channel: null, deleted: true };
      }
      return { channel: null, deleted: false };
    }
  }

  /**
   * Filters candidate mention roles so only guild roles authorized for alert viewing/server viewing
   * (and never @everyone or missing roles) can be mentioned.
   */
  public async filterAuthorizedMentionRoles(params: {
    guild: Guild;
    roleIds: readonly string[];
    serverMappingId: string | null;
  }): Promise<string[]> {
    const everyoneId = params.guild.roles.everyone?.id ?? params.guild.id;
    const unique = Array.from(new Set(params.roleIds)).filter((id) => id && id !== everyoneId);
    if (unique.length === 0) {
      return [];
    }

    const snapshot = await this.authService.getGuildSnapshot(params.guild.id);
    const requiredAction = params.serverMappingId
      ? PERMISSION_ACTIONS.SERVER_VIEW
      : PERMISSION_ACTIONS.ALERTS_VIEW;

    const authorized: string[] = [];
    for (const roleId of unique) {
      if (params.guild.roles.cache.size > 0 && !params.guild.roles.cache.has(roleId)) {
        continue;
      }

      if (snapshot.config?.initialized) {
        const decision = evaluatePermissionDecision(
          snapshot,
          {
            guildId: params.guild.id,
            userId: `mention-role-${roleId}`,
            roleIds: [roleId],
            serverMappingId: params.serverMappingId,
          },
          requiredAction,
        );
        if (decision.allowed) {
          authorized.push(roleId);
        }
      } else {
        const role = params.guild.roles.cache.get(roleId);
        if (
          role &&
          (role.permissions.has(PermissionFlagsBits.Administrator) ||
            role.permissions.has(PermissionFlagsBits.ManageGuild))
        ) {
          authorized.push(roleId);
        }
      }
    }

    return authorized;
  }

  /**
   * Verifies that the destination channel belongs to the guild, grants PanelCord the required
   * messaging permissions, is not open to @everyone, and does not expose server telemetry to
   * unconfigured roles or users.
   */
  public async validateDestinationChannel(params: {
    guildId: string;
    channelId: string;
    serverMappingId: string | null;
  }): Promise<
    | { valid: true; guild: Guild; channel: TextChannel | NewsChannel }
    | { valid: false; reason: string; permanent?: boolean }
  > {
    const guild = await this.fetchGuild(params.guildId);
    if (!guild) {
      return { valid: false, reason: "Discord guild could not be resolved.", permanent: false };
    }

    const { channel, deleted } = await this.fetchTextChannel(guild, params.channelId);
    if (!channel) {
      return {
        valid: false,
        reason: deleted
          ? "Alert destination channel no longer exists."
          : "Alert destination channel is unavailable or is not a guild text channel.",
        permanent: deleted,
      };
    }

    const me =
      guild.members.me ??
      (this.client?.user ? await guild.members.fetch(this.client.user.id).catch(() => null) : null);
    if (!me) {
      return { valid: false, reason: "Could not resolve bot member in this guild." };
    }

    const botPerms = channel.permissionsFor(me);
    if (
      !botPerms?.has(PermissionFlagsBits.ViewChannel) ||
      !botPerms?.has(PermissionFlagsBits.SendMessages) ||
      !botPerms?.has(PermissionFlagsBits.EmbedLinks)
    ) {
      return {
        valid: false,
        reason:
          "PanelCord needs View Channel, Send Messages, and Embed Links permissions in the alert channel.",
        permanent: true,
      };
    }

    const everyoneId = guild.roles.everyone?.id ?? guild.id;
    const everyonePerms = channel.permissionsFor(everyoneId);
    if (everyonePerms?.has(PermissionFlagsBits.ViewChannel)) {
      return {
        valid: false,
        reason:
          "Selected alert channel allows @everyone to view messages. Use a private channel restricted to authorized roles.",
        permanent: true,
      };
    }

    const snapshot = await this.authService.getGuildSnapshot(guild.id);
    const requiredAction = params.serverMappingId
      ? PERMISSION_ACTIONS.SERVER_VIEW
      : PERMISSION_ACTIONS.ALERTS_VIEW;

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
          if (snapshot.config?.initialized) {
            const decision = evaluatePermissionDecision(
              snapshot,
              {
                guildId: guild.id,
                userId: `alert-chan-role-${overwrite.id}`,
                roleIds: [overwrite.id],
                serverMappingId: params.serverMappingId,
              },
              requiredAction,
            );
            if (!decision.allowed) {
              return {
                valid: false,
                reason: `Channel grants View Channel to role <@&${overwrite.id}> which is not authorized for ${params.serverMappingId ? "this server" : "server alerts"}.`,
                permanent: true,
              };
            }
          } else {
            const role = guild.roles.cache.get(overwrite.id);
            const isBootstrapAdmin =
              role?.permissions.has(PermissionFlagsBits.Administrator) ||
              role?.permissions.has(PermissionFlagsBits.ManageGuild);
            if (!isBootstrapAdmin) {
              return {
                valid: false,
                reason: `Channel grants View Channel to unconfigured role <@&${overwrite.id}> before RBAC setup.`,
                permanent: true,
              };
            }
          }
        } else if (snapshot.config?.initialized) {
          const decision = evaluatePermissionDecision(
            snapshot,
            {
              guildId: guild.id,
              userId: overwrite.id,
              roleIds: [],
              serverMappingId: params.serverMappingId,
            },
            requiredAction,
          );
          if (!decision.allowed) {
            return {
              valid: false,
              reason: `Channel grants View Channel to member <@${overwrite.id}> who is not authorized for ${params.serverMappingId ? "this server" : "server alerts"}.`,
              permanent: true,
            };
          }
        } else {
          return {
            valid: false,
            reason: `Channel grants View Channel to individual member <@${overwrite.id}> before RBAC setup.`,
            permanent: true,
          };
        }
      }
    }

    return { valid: true, guild, channel };
  }

  /**
   * Queues a notification through bounded global and per-guild queues with duplicate coalescing.
   */
  public enqueue(item: NotificationDeliveryItem): Promise<DeliveryResult> {
    if (this.stopped) {
      return Promise.resolve({ delivered: false, reason: "Delivery service is stopped." });
    }

    if (item.coalescingKey) {
      const existing = this.queue.find(
        (entry) =>
          entry.item.guildId === item.guildId &&
          entry.item.channelId === item.channelId &&
          entry.item.coalescingKey === item.coalescingKey,
      );
      if (existing) {
        existing.item = item;
        this.coalescedCount += 1;
        return Promise.resolve({
          delivered: false,
          reason: "Coalesced with pending queued alert for this condition.",
        });
      }
    }

    const guildQueued = this.queue.filter((entry) => entry.item.guildId === item.guildId).length;
    if (this.queue.length >= this.maxQueueSize || guildQueued >= this.maxPerGuildQueue) {
      this.droppedCount += 1;
      logger.warn(
        {
          guildId: item.guildId,
          channelId: item.channelId,
          alertKey: item.alertKey,
          queueDepth: this.queue.length,
        },
        "Notification queue bound reached; dropping notification to prevent alert storm",
      );
      return Promise.resolve({
        delivered: false,
        reason: "Notification queue full; alert suppressed to prevent storming.",
      });
    }

    return new Promise<DeliveryResult>((resolve) => {
      this.queue.push({ item, resolve });
      this.schedulePump();
    });
  }

  private schedulePump(): void {
    if (this.draining || this.stopped) {
      return;
    }
    this.draining = true;
    queueMicrotask(() => {
      void this.pump();
    });
  }

  private async pump(): Promise<void> {
    try {
      while (!this.stopped && this.queue.length > 0 && this.activeDeliveries < this.maxConcurrent) {
        const next = this.queue.shift();
        if (!next) {
          break;
        }
        this.activeDeliveries += 1;
        void this.deliverWithIsolation(next.item)
          .then((result) => next.resolve(result))
          .catch((error) => {
            logger.warn(
              { guildId: next.item.guildId, channelId: next.item.channelId, error },
              "Unexpected error inside isolated notification delivery worker",
            );
            next.resolve({ delivered: false, reason: "Unexpected delivery failure." });
          })
          .finally(() => {
            this.activeDeliveries = Math.max(0, this.activeDeliveries - 1);
            if (this.queue.length > 0 && !this.stopped) {
              void this.pump();
            }
          });
      }
    } finally {
      this.draining = false;
    }
  }

  /**
   * Executes one notification delivery with channel backoff, privacy/permission revalidation,
   * restricted allowedMentions, and bounded transient retries. Never throws or spawns alerts.
   */
  public async deliverNow(item: NotificationDeliveryItem): Promise<DeliveryResult> {
    return this.deliverWithIsolation(item);
  }

  private async deliverWithIsolation(item: NotificationDeliveryItem): Promise<DeliveryResult> {
    const channelCooldown = this.channelCooldownUntil.get(item.channelId) ?? 0;
    if (Date.now() < channelCooldown) {
      this.failedCount += 1;
      return {
        delivered: false,
        reason: "Destination channel temporarily backed off after repeated Discord failure.",
      };
    }

    const validation = await this.validateDestinationChannel({
      guildId: item.guildId,
      channelId: item.channelId,
      serverMappingId: item.serverMappingId,
    });

    if (!validation.valid) {
      this.failedCount += 1;
      if (validation.permanent) {
        this.channelCooldownUntil.set(item.channelId, Date.now() + this.channelBackoffMs);
      }
      logger.warn(
        {
          guildId: item.guildId,
          channelId: item.channelId,
          serverMappingId: item.serverMappingId,
          alertKey: item.alertKey,
          reason: validation.reason,
        },
        "Skipped alert notification due to destination channel safety or permission failure",
      );
      return {
        delivered: false,
        reason: validation.reason,
        blockedPermanently: validation.permanent,
      };
    }

    // Re-check server mapping still belongs to the guild when server-scoped
    if (item.serverMappingId) {
      const mappingExists = await this.prisma.serverMapping
        .findFirst({
          where: { id: item.serverMappingId, guildId: item.guildId },
          select: { id: true },
        })
        .catch(() => null);
      if (!mappingExists) {
        return {
          delivered: false,
          reason: "Server mapping no longer exists in this guild.",
          blockedPermanently: true,
        };
      }
    }

    const authorizedRoleIds = item.mentionRoleIds?.length
      ? await this.filterAuthorizedMentionRoles({
          guild: validation.guild,
          roleIds: item.mentionRoleIds,
          serverMappingId: item.serverMappingId,
        })
      : [];

    const content =
      authorizedRoleIds.length > 0
        ? authorizedRoleIds.map((roleId) => `<@&${roleId}>`).join(" ")
        : undefined;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (this.stopped) {
        return { delivered: false, reason: "Delivery service stopped." };
      }

      try {
        await validation.channel.send({
          content,
          embeds: [item.embed],
          allowedMentions: {
            parse: [],
            roles: authorizedRoleIds,
            users: [],
          },
        });
        this.deliveredCount += 1;
        this.channelCooldownUntil.delete(item.channelId);
        return {
          delivered: true,
          authorizedMentionRoleIds: authorizedRoleIds,
        };
      } catch (error) {
        if (isPermanentDiscordError(error) || !isRetryableDiscordError(error)) {
          this.failedCount += 1;
          this.channelCooldownUntil.set(item.channelId, Date.now() + this.channelBackoffMs);
          logger.warn(
            {
              guildId: item.guildId,
              channelId: item.channelId,
              alertKey: item.alertKey,
              error,
            },
            "Permanent Discord failure while sending alert notification",
          );
          return {
            delivered: false,
            reason: "Failed sending alert due to missing channel or Discord permissions.",
            blockedPermanently: true,
          };
        }

        if (attempt < this.maxRetries) {
          const delayMs = getRetryDelayMs(error, attempt);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        } else {
          this.failedCount += 1;
          logger.warn(
            {
              guildId: item.guildId,
              channelId: item.channelId,
              alertKey: item.alertKey,
              attempts: attempt + 1,
              error,
            },
            "Exhausted retries while sending alert notification",
          );
          return {
            delivered: false,
            reason: "Failed sending alert after transient Discord rate-limit/server errors.",
          };
        }
      }
    }

    return { delivered: false, reason: "Delivery failed." };
  }

  public getStats(): {
    queueDepth: number;
    activeDeliveries: number;
    deliveredCount: number;
    failedCount: number;
    droppedCount: number;
    coalescedCount: number;
  } {
    return {
      queueDepth: this.queue.length,
      activeDeliveries: this.activeDeliveries,
      deliveredCount: this.deliveredCount,
      failedCount: this.failedCount,
      droppedCount: this.droppedCount,
      coalescedCount: this.coalescedCount,
    };
  }
}

export const sharedNotificationDeliveryService = new NotificationDeliveryService();
