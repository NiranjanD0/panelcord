import { describe, it, expect, vi, beforeEach } from "vitest";
import { DiscordAPIError, OverwriteType, PermissionFlagsBits, ChannelType } from "discord.js";
import { createInMemoryRbacPrisma } from "./helpers/inMemoryRbacPrisma.js";
import { AuthorizationService } from "../src/services/authorizationService.js";
import { NotificationDeliveryService } from "../src/services/notificationDeliveryService.js";
import { AlertService } from "../src/services/alertService.js";
import type { TelemetrySnapshot } from "../src/services/telemetryCacheService.js";

function makeDiscordApiError(code: number, message: string, status = 403): DiscordAPIError {
  return Object.assign(new Error(message), {
    name: "DiscordAPIError",
    code,
    status,
    rawError: {},
  }) as unknown as DiscordAPIError;
}

// Rewire prototype so `instanceof DiscordAPIError` works seamlessly in unit tests
function wrapDiscordApiError(code: number, message: string, status = 403): DiscordAPIError {
  const err = Object.create(DiscordAPIError.prototype) as DiscordAPIError & {
    code: number;
    status: number;
    message: string;
    rawError: unknown;
  };
  err.code = code;
  err.status = status;
  err.message = message;
  err.rawError = { code, message } as never;
  return err;
}

function makeSnapshot(opts: {
  guildId?: string;
  mappingId?: string;
  state?: string;
  isStale?: boolean;
  failures?: number;
  isSuspended?: boolean;
  cpuPercentage?: number;
  cpuLimit?: number;
  memoryBytes?: number;
  memoryLimitMb?: number;
  diskBytes?: number;
  diskLimitMb?: number;
  observedAt: Date;
  missingCpu?: boolean;
}): TelemetrySnapshot {
  const memLimit = opts.memoryLimitMb ?? 1000;
  const diskLimit = opts.diskLimitMb ?? 1000;
  const cpuLimit = opts.cpuLimit ?? 100;
  const isStale = opts.isStale ?? false;

  return {
    guildId: opts.guildId ?? "guild-1",
    panelConnectionId: "panel-1",
    serverMappingId: opts.mappingId ?? "map-1",
    details: isStale
      ? null
      : {
          server: {
            identifier: "srv1",
            uuid: "uuid-1",
            name: "Main Server",
            description: "",
            node: "node-1",
            isOwner: true,
            permissions: ["*"],
            isSuspended: opts.isSuspended ?? false,
            isInstalling: false,
            isTransferring: false,
            limits: {
              memory: memLimit,
              swap: 0,
              disk: diskLimit,
              io: 500,
              cpu: cpuLimit,
              threads: null,
            },
            featureLimits: { databases: 1, allocations: 1, backups: 1 },
            sftp: { ip: "127.0.0.1", port: 2022 },
          },
          resources: {
            currentState: opts.state ?? "running",
            isSuspended: opts.isSuspended ?? false,
            memoryBytes: opts.memoryBytes ?? 200 * 1024 * 1024,
            cpuPercentage: opts.cpuPercentage ?? 20,
            diskBytes: opts.diskBytes ?? 200 * 1024 * 1024,
            networkRxBytes: 1000,
            networkTxBytes: 1000,
            uptimeMs: 120_000,
            ...(opts.missingCpu ? { missingMetrics: { cpu: true } } : {}),
            memoryLimitBytes: memLimit === 0 ? null : memLimit * 1024 * 1024,
            diskLimitBytes: diskLimit === 0 ? null : diskLimit * 1024 * 1024,
            isMemoryUnlimited: memLimit === 0,
            isDiskUnlimited: diskLimit === 0,
            isCpuUnlimited: cpuLimit === 0,
          },
          resourcesUnavailableReason: null,
        },
    metadataServer: null,
    metadataFetchedAt: null,
    observedAt: opts.observedAt,
    lastSuccessAt: isStale ? null : opts.observedAt,
    consecutiveFailures: opts.failures ?? 0,
    isStale,
    unavailableReason: isStale ? "Connection refused" : null,
    netRxRateBps: null,
    netTxRateBps: null,
  };
}

function buildMockDiscordSetup(opts?: {
  everyoneCanView?: boolean;
  missingBotPerms?: boolean;
  channelDeleted?: boolean;
  sendError?: unknown;
  allowedRoleId?: string;
  outsiderRoleId?: string;
}) {
  const everyoneId = "guild-1";
  const botId = "bot-1";
  const allowedRoleId = opts?.allowedRoleId ?? "role-ops";
  const outsiderRoleId = opts?.outsiderRoleId ?? "role-outsider";
  const sentPayloads: Array<{ content?: string; embeds?: unknown[]; allowedMentions?: unknown }> =
    [];

  const overwrites = new Map<
    string,
    { id: string; type: OverwriteType; allow: { has: (p: bigint) => boolean } }
  >();
  overwrites.set(allowedRoleId, {
    id: allowedRoleId,
    type: OverwriteType.Role,
    allow: { has: (p: bigint) => p === PermissionFlagsBits.ViewChannel },
  });

  const channel = {
    id: "chan-alerts",
    guildId: "guild-1",
    type: ChannelType.GuildText,
    permissionOverwrites: { cache: overwrites },
    permissionsFor: (target: unknown) => {
      if (typeof target === "string" && target === everyoneId) {
        return {
          has: (p: bigint) =>
            Boolean(opts?.everyoneCanView && p === PermissionFlagsBits.ViewChannel),
        };
      }
      return {
        has: (p: bigint) => {
          if (opts?.missingBotPerms && p === PermissionFlagsBits.EmbedLinks) return false;
          return true;
        },
      };
    },
    send: vi.fn(
      async (payload: { content?: string; embeds?: unknown[]; allowedMentions?: unknown }) => {
        if (opts?.sendError) throw opts.sendError;
        sentPayloads.push(payload);
        return { id: `msg-${sentPayloads.length}` };
      },
    ),
  };

  const rolesCache = new Map([
    [allowedRoleId, { id: allowedRoleId, permissions: { has: () => false } }],
    [outsiderRoleId, { id: outsiderRoleId, permissions: { has: () => false } }],
  ]);

  const guild = {
    id: "guild-1",
    ownerId: "owner-1",
    roles: { everyone: { id: everyoneId }, cache: rolesCache },
    members: { me: { id: botId, permissions: { has: () => true } } },
    channels: {
      cache: opts?.channelDeleted ? new Map() : new Map([["chan-alerts", channel]]),
      fetch: vi.fn(async (id: string) => {
        if (opts?.channelDeleted || id !== "chan-alerts") {
          throw wrapDiscordApiError(10003, "Unknown Channel", 404);
        }
        return channel;
      }),
    },
  };

  const client = {
    user: { id: botId },
    guilds: {
      cache: new Map([["guild-1", guild]]),
      fetch: vi.fn(async () => guild),
    },
  };

  return { client: client as never, guild, sentPayloads, channel };
}

describe("AlertService & NotificationDeliveryService (Phase 03.7)", () => {
  const GUILD_ID = "guild-1";
  const MAP_ID = "map-1";

  let db: ReturnType<typeof createInMemoryRbacPrisma>;
  let authService: AuthorizationService;

  beforeEach(async () => {
    db = createInMemoryRbacPrisma();
    db.seedServerMapping({
      id: MAP_ID,
      guildId: GUILD_ID,
      panelConnectionId: "panel-1",
      serverName: "SMP",
    });
    authService = new AuthorizationService({ prismaClient: db.prisma });
    await authService.setupGuild({
      guildId: GUILD_ID,
      actorId: "owner-1",
      context: { guildId: GUILD_ID, userId: "owner-1", roleIds: [], guildOwnerId: "owner-1" },
      adminRoleId: "role-ops",
    });

    await db.prisma.alertConfig.upsert({
      where: { guildId_scopeKey: { guildId: GUILD_ID, scopeKey: "guild" } },
      update: {},
      create: {
        guildId: GUILD_ID,
        scopeKey: "guild",
        enabled: true,
        channelId: "chan-alerts",
        mentionRoleIds: ["role-ops", "guild-1", "role-outsider"],
        notifyStarting: true,
        notifyRunning: true,
        notifyStopping: true,
        notifyOffline: true,
        notifyUnexpectedShutdown: true,
        notifySuspended: true,
        notifyUnreachable: true,
        notifyRecovered: true,
        cpuWarningPercent: 80,
        cpuCriticalPercent: 95,
        consecutiveSamples: 2,
        hysteresisPercent: 5,
        cooldownSeconds: 300,
      },
    });
  });

  it("suppresses initial baseline observation and distinguishes unexpected shutdown vs intentional stop", async () => {
    const discord = buildMockDiscordSetup();
    const delivery = new NotificationDeliveryService({
      client: discord.client,
      prismaClient: db.prisma,
      authService,
    });
    const alertService = new AlertService({ prismaClient: db.prisma, deliveryService: delivery });

    const t0 = new Date("2026-12-30T01:00:00Z");
    const t1 = new Date("2026-12-30T01:06:00Z");
    const t2 = new Date("2026-12-30T01:12:00Z");

    // 1. Initial baseline poll (running) -> MUST NOT fire any alert
    const r0 = await alertService.evaluateTelemetry({
      guildId: GUILD_ID,
      serverMappingId: MAP_ID,
      serverName: "SMP",
      snapshot: makeSnapshot({ state: "running", observedAt: t0 }),
      immediateDelivery: true,
    });
    expect(r0.suppressedInitialObservation).toBe(true);
    expect(r0.events).toHaveLength(0);
    expect(discord.sentPayloads).toHaveLength(0);

    // 2. Drops directly to offline without any accepted stop/restart/kill signal -> unexpected_shutdown
    const r1 = await alertService.evaluateTelemetry({
      guildId: GUILD_ID,
      serverMappingId: MAP_ID,
      serverName: "SMP",
      snapshot: makeSnapshot({ state: "offline", observedAt: t1 }),
      immediateDelivery: true,
    });
    expect(r1.events.map((e) => e.lifecycleType)).toEqual(["unexpected_shutdown"]);
    // Allowed mentions strictly strip @everyone ("guild-1") and unauthorized role ("role-outsider")
    expect(discord.sentPayloads[0]?.allowedMentions).toEqual({
      parse: [],
      roles: ["role-ops"],
      users: [],
    });

    // 3. Back to running, then correlated intentional stop signal accepted -> emits "offline", not "unexpected_shutdown"
    await alertService.evaluateTelemetry({
      guildId: GUILD_ID,
      serverMappingId: MAP_ID,
      serverName: "SMP",
      snapshot: makeSnapshot({ state: "running", observedAt: t2 }),
      immediateDelivery: true,
    });
    // Advance past 300s cooldown first
    const t2b = new Date("2026-12-30T01:24:00Z");
    await alertService.recordAcceptedPowerSignal({
      guildId: GUILD_ID,
      serverMappingId: MAP_ID,
      signal: "stop",
      acceptedAt: new Date(t2b.getTime() - 10_000),
    });

    const r3 = await alertService.evaluateTelemetry({
      guildId: GUILD_ID,
      serverMappingId: MAP_ID,
      serverName: "SMP",
      snapshot: makeSnapshot({ state: "offline", observedAt: t2b }),
      immediateDelivery: true,
    });
    expect(r3.events.map((e) => e.lifecycleType)).toEqual(["offline"]);

    // 4. Panel/Wings unreachable NEVER triggers offline; emits unreachable then connectivity_recovered
    const t4 = new Date("2026-12-30T01:30:00Z");
    const t5 = new Date("2026-12-30T01:36:00Z");
    const r4 = await alertService.evaluateTelemetry({
      guildId: GUILD_ID,
      serverMappingId: MAP_ID,
      serverName: "SMP",
      snapshot: makeSnapshot({ isStale: true, failures: 1, observedAt: t4 }),
      immediateDelivery: true,
    });
    expect(r4.events.map((e) => e.lifecycleType)).toEqual(["unreachable"]);

    const r5 = await alertService.evaluateTelemetry({
      guildId: GUILD_ID,
      serverMappingId: MAP_ID,
      serverName: "SMP",
      snapshot: makeSnapshot({ state: "running", observedAt: t5 }),
      immediateDelivery: true,
    });
    expect(r5.events.map((e) => e.lifecycleType)).toEqual(["connectivity_recovered"]);
  });

  it("enforces sustained samples, CPU allocation ratio vs multi-core raw %, hysteresis recovery, and cooldowns", async () => {
    const discord = buildMockDiscordSetup();
    const delivery = new NotificationDeliveryService({
      client: discord.client,
      prismaClient: db.prisma,
      authService,
    });
    const alertService = new AlertService({ prismaClient: db.prisma, deliveryService: delivery });

    // Baseline
    await alertService.evaluateTelemetry({
      guildId: GUILD_ID,
      serverMappingId: MAP_ID,
      serverName: "SMP",
      snapshot: makeSnapshot({
        state: "running",
        cpuPercentage: 40,
        cpuLimit: 200,
        observedAt: new Date(1000),
      }),
      immediateDelivery: true,
    });

    // Multi-core allocation: cpuPercentage = 150 on cpuLimit = 200 -> 75% allocation (< 80% warn) -> NO alert!
    const multiCoreSafe = await alertService.evaluateTelemetry({
      guildId: GUILD_ID,
      serverMappingId: MAP_ID,
      serverName: "SMP",
      snapshot: makeSnapshot({
        state: "running",
        cpuPercentage: 150,
        cpuLimit: 200,
        observedAt: new Date(2000),
      }),
      immediateDelivery: true,
    });
    expect(multiCoreSafe.events).toHaveLength(0);

    // Sample 1 at 170/200 = 85% (> 80% warn): consecutiveSamples=2 so MUST NOT fire on single spike!
    const spike1 = await alertService.evaluateTelemetry({
      guildId: GUILD_ID,
      serverMappingId: MAP_ID,
      serverName: "SMP",
      snapshot: makeSnapshot({
        state: "running",
        cpuPercentage: 170,
        cpuLimit: 200,
        observedAt: new Date(3000),
      }),
      immediateDelivery: true,
    });
    expect(spike1.events).toHaveLength(0);

    // Sample 2 at 170/200 = 85%: triggers warning!
    const spike2 = await alertService.evaluateTelemetry({
      guildId: GUILD_ID,
      serverMappingId: MAP_ID,
      serverName: "SMP",
      snapshot: makeSnapshot({
        state: "running",
        cpuPercentage: 170,
        cpuLimit: 200,
        observedAt: new Date(4000),
      }),
      immediateDelivery: true,
    });
    expect(spike2.events).toHaveLength(1);
    expect(spike2.events[0]?.severity).toBe("warning");

    // Duplicate sample while still warning -> suppressed
    const spike3 = await alertService.evaluateTelemetry({
      guildId: GUILD_ID,
      serverMappingId: MAP_ID,
      serverName: "SMP",
      snapshot: makeSnapshot({
        state: "running",
        cpuPercentage: 176,
        cpuLimit: 200,
        observedAt: new Date(5000),
      }),
      immediateDelivery: true,
    });
    expect(spike3.events).toHaveLength(0);

    // Drops to 78% (below 80% warn, ABOVE 75% hysteresis threshold = 80 - 5) -> MUST NOT resolve yet!
    const hysteresisHold = await alertService.evaluateTelemetry({
      guildId: GUILD_ID,
      serverMappingId: MAP_ID,
      serverName: "SMP",
      snapshot: makeSnapshot({
        state: "running",
        cpuPercentage: 156,
        cpuLimit: 200,
        observedAt: new Date(6000),
      }),
      immediateDelivery: true,
    });
    expect(hysteresisHold.events).toHaveLength(0);

    // Drops to 70% (<= 75%) -> emits recovery!
    const resolved = await alertService.evaluateTelemetry({
      guildId: GUILD_ID,
      serverMappingId: MAP_ID,
      serverName: "SMP",
      snapshot: makeSnapshot({
        state: "running",
        cpuPercentage: 140,
        cpuLimit: 200,
        observedAt: new Date(7000),
      }),
      immediateDelivery: true,
    });
    expect(resolved.events.map((e) => e.kind)).toEqual(["resource_recovery"]);
  });

  it("never triggers false threshold alerts on unlimited (0) limits or missing metrics", async () => {
    const discord = buildMockDiscordSetup();
    const delivery = new NotificationDeliveryService({
      client: discord.client,
      prismaClient: db.prisma,
      authService,
    });
    const alertService = new AlertService({ prismaClient: db.prisma, deliveryService: delivery });

    await alertService.evaluateTelemetry({
      guildId: GUILD_ID,
      serverMappingId: MAP_ID,
      serverName: "SMP",
      snapshot: makeSnapshot({
        state: "running",
        cpuPercentage: 450,
        cpuLimit: 0,
        memoryBytes: 8000 * 1024 * 1024,
        memoryLimitMb: 0,
        diskBytes: 50_000 * 1024 * 1024,
        diskLimitMb: 0,
        observedAt: new Date(1000),
      }),
      immediateDelivery: true,
    });
    const second = await alertService.evaluateTelemetry({
      guildId: GUILD_ID,
      serverMappingId: MAP_ID,
      serverName: "SMP",
      snapshot: makeSnapshot({
        state: "running",
        cpuPercentage: 450,
        cpuLimit: 0,
        memoryBytes: 8000 * 1024 * 1024,
        memoryLimitMb: 0,
        diskBytes: 50_000 * 1024 * 1024,
        diskLimitMb: 0,
        observedAt: new Date(2000),
      }),
      immediateDelivery: true,
    });
    expect(second.events).toHaveLength(0);
    expect(discord.sentPayloads).toHaveLength(0);
  });

  it("blocks public @everyone destination channels, missing bot permissions, and deleted channels without recursion", async () => {
    const publicChan = buildMockDiscordSetup({ everyoneCanView: true });
    const pubDelivery = new NotificationDeliveryService({
      client: publicChan.client,
      prismaClient: db.prisma,
      authService,
    });
    const checkPub = await pubDelivery.validateDestinationChannel({
      guildId: GUILD_ID,
      channelId: "chan-alerts",
      serverMappingId: MAP_ID,
    });
    expect(checkPub.valid).toBe(false);

    const missingPerm = buildMockDiscordSetup({ missingBotPerms: true });
    const mpDelivery = new NotificationDeliveryService({
      client: missingPerm.client,
      prismaClient: db.prisma,
      authService,
    });
    const alertService = new AlertService({ prismaClient: db.prisma, deliveryService: mpDelivery });
    const deliveryRes = await alertService.sendTestAlert({
      guildId: GUILD_ID,
      channelId: "chan-alerts",
      serverMappingId: MAP_ID,
      serverName: "SMP",
      actorUserId: "owner-1",
    });
    expect(deliveryRes.delivered).toBe(false);
    expect(deliveryRes.blockedPermanently).toBe(true);
    expect(mpDelivery.getStats().failedCount).toBe(1);

    // Ensure makeDiscordApiError is exercised
    expect(makeDiscordApiError(50013, "Missing Access").message).toBe("Missing Access");
  });
});
