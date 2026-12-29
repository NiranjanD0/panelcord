import {
  Events,
  type DMChannel,
  type GuildChannel,
  type GuildMember,
  type PartialGuildMember,
  type Role,
} from "discord.js";
import type { Event } from "../types/event.js";
import { isDatabaseConnected } from "../database/index.js";
import { sharedDashboardService } from "../services/dashboardService.js";
import { logger } from "../utils/logger.js";

const DEBOUNCE_MS = 750;
const pendingTimers = new Map<string, NodeJS.Timeout>();

function schedulePrivacyRevalidation(guildId: string, reason: string): void {
  if (!guildId || !isDatabaseConnected()) {
    return;
  }

  const existing = pendingTimers.get(guildId);
  if (existing) {
    clearTimeout(existing);
  }

  const timer = setTimeout(() => {
    pendingTimers.delete(guildId);
    void sharedDashboardService.revalidateGuildDashboards(guildId, reason).catch((err) => {
      logger.warn({ guildId, reason, err }, "Reactive dashboard privacy revalidation failed");
    });
  }, DEBOUNCE_MS);
  timer.unref?.();
  pendingTimers.set(guildId, timer);
}

export function clearPendingPrivacySyncTimers(): void {
  for (const timer of pendingTimers.values()) {
    clearTimeout(timer);
  }
  pendingTimers.clear();
}

export const channelUpdatePrivacyEvent: Event<Events.ChannelUpdate> = {
  name: Events.ChannelUpdate,
  async execute(_oldChannel: DMChannel | GuildChannel, newChannel: DMChannel | GuildChannel) {
    if ("guildId" in newChannel && newChannel.guildId) {
      schedulePrivacyRevalidation(newChannel.guildId, "discord_channel_update");
    }
  },
};

export const channelDeletePrivacyEvent: Event<Events.ChannelDelete> = {
  name: Events.ChannelDelete,
  async execute(channel: DMChannel | GuildChannel) {
    if ("guildId" in channel && channel.guildId) {
      schedulePrivacyRevalidation(channel.guildId, "discord_channel_delete");
    }
  },
};

export const roleUpdatePrivacyEvent: Event<Events.GuildRoleUpdate> = {
  name: Events.GuildRoleUpdate,
  async execute(_oldRole: Role, newRole: Role) {
    if (newRole.guild?.id) {
      schedulePrivacyRevalidation(newRole.guild.id, "discord_role_update");
    }
  },
};

export const roleDeletePrivacyEvent: Event<Events.GuildRoleDelete> = {
  name: Events.GuildRoleDelete,
  async execute(role: Role) {
    if (role.guild?.id) {
      schedulePrivacyRevalidation(role.guild.id, "discord_role_delete");
    }
  },
};

export const guildMemberUpdatePrivacyEvent: Event<Events.GuildMemberUpdate> = {
  name: Events.GuildMemberUpdate,
  async execute(oldMember: GuildMember | PartialGuildMember, newMember: GuildMember) {
    // Revalidate when roles or permissions changed for a member
    const oldRoleCount = oldMember.roles?.cache?.size ?? -1;
    const newRoleCount = newMember.roles?.cache?.size ?? -1;
    const rolesChanged =
      oldRoleCount !== newRoleCount ||
      Boolean(newMember.roles?.cache?.some((r) => !oldMember.roles?.cache?.has(r.id)));
    if (rolesChanged && newMember.guild?.id) {
      schedulePrivacyRevalidation(newMember.guild.id, "discord_member_role_update");
    }
  },
};
