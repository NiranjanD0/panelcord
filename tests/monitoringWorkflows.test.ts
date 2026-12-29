import { describe, it, expect, vi, beforeEach } from "vitest";
import { ChannelType, OverwriteType, PermissionFlagsBits } from "discord.js";
import { createInMemoryRbacPrisma } from "./helpers/inMemoryRbacPrisma.js";
import { AuthorizationService } from "../src/services/authorizationService.js";
import { AuditService } from "../src/services/auditService.js";
import { ServerMappingService } from "../src/services/serverMappingService.js";
import { TelemetryCacheService } from "../src/services/telemetryCacheService.js";
import { NotificationDeliveryService } from "../src/services/notificationDeliveryService.js";
import { AlertService } from "../src/services/alertService.js";
import { MonitoringSchedulerService } from "../src/services/monitoringSchedulerService.js";
import { MonitoringWorkflowService } from "../src/services/monitoringWorkflowService.js";
import { AlertWorkflowService } from "../src/services/alertWorkflowService.js";
import { DashboardService } from "../src/services/dashboardService.js";
import * as dbModule from "../src/database/index.js";

function makeSlashInteraction(opts: {
  guildId?: string | null;
  userId: string;
  roleIds?: string[];
  strings?: Record<string, string | null>;
  booleans?: Record<string, boolean | null>;
  integers?: Record<string, number | null>;
  channel?: { id: string; type: ChannelType } | null;
  role?: { id: string } | null;
}) {
  const replies: unknown[] = [];
  const interaction = {
    id: `int-${Math.random().toString(36).slice(2)}`,
    guildId: opts.guildId === undefined ? "guild-1" : opts.guildId,
    guild: { ownerId: "owner-1" },
    user: { id: opts.userId },
    member: {
      roles: { cache: new Map((opts.roleIds ?? []).map((id) => [id, { id }])) },
      permissions: { has: () => false },
    },
    deferred: false,
    replied: false,
    deferReply: vi.fn(async () => {
      interaction.deferred = true;
    }),
    reply: vi.fn(async (payload: unknown) => {
      interaction.replied = true;
      replies.push(payload);
    }),
    editReply: vi.fn(async (payload: unknown) => {
      replies.push(payload);
    }),
    followUp: vi.fn(async (payload: unknown) => {
      replies.push(payload);
    }),
    options: {
      getString: (name: string) => opts.strings?.[name] ?? null,
      getBoolean: (name: string) => opts.booleans?.[name] ?? null,
      getInteger: (name: string) => opts.integers?.[name] ?? null,
      getChannel: () => opts.channel ?? null,
      getRole: () => opts.role ?? null,
    },
  };

  return { interaction: interaction as never, replies };
}

function buildMockDiscordClient(opts?: { publicChannel?: boolean }) {
  const everyoneId = "guild-1";
  const botId = "bot-1";
  const sent: unknown[] = [];

  const privateChannel = {
    id: "chan-private",
    guildId: "guild-1",
    type: ChannelType.GuildText,
    permissionOverwrites: {
      cache: new Map([
        [
          "role-admin",
          {
            id: "role-admin",
            type: OverwriteType.Role,
            allow: { has: (p: bigint) => p === PermissionFlagsBits.ViewChannel },
          },
        ],
      ]),
    },
    permissionsFor: (target: unknown) => {
      if (target === everyoneId) {
        return {
          has: (p: bigint) => Boolean(opts?.publicChannel && p === PermissionFlagsBits.ViewChannel),
        };
      }
      return { has: () => true };
    },
    send: vi.fn(async (payload: unknown) => {
      sent.push(payload);
      return { id: `msg-${sent.length}` };
    }),
  };

  const rolesCache = new Map([
    ["role-admin", { id: "role-admin", permissions: { has: () => false } }],
    ["role-viewer", { id: "role-viewer", permissions: { has: () => false } }],
    ["role-outsider", { id: "role-outsider", permissions: { has: () => false } }],
  ]);

  const guild = {
    id: "guild-1",
    ownerId: "owner-1",
    roles: { everyone: { id: everyoneId }, cache: rolesCache },
    members: { me: { id: botId, permissions: { has: () => true } } },
    channels: {
      cache: new Map([["chan-private", privateChannel]]),
      fetch: vi.fn(async () => privateChannel),
    },
  };

  const client = {
    user: { id: botId },
    guilds: {
      cache: new Map([["guild-1", guild]]),
      fetch: vi.fn(async () => guild),
    },
  };

  return { client: client as never, sent };
}

describe("Monitor & Alerts Workflow Services (Phase 03.7)", () => {
  const GUILD_ID = "guild-1";
  let db: ReturnType<typeof createInMemoryRbacPrisma>;
  let authService: AuthorizationService;
  let auditService: AuditService;
  let mappingService: ServerMappingService;

  beforeEach(async () => {
    vi.spyOn(dbModule, "isDatabaseConnected").mockReturnValue(true);
    db = createInMemoryRbacPrisma();
    db.seedServerMapping({
      id: "map-1",
      guildId: GUILD_ID,
      panelConnectionId: "p1",
      serverName: "Alpha",
    });
    db.seedServerMapping({
      id: "map-2",
      guildId: GUILD_ID,
      panelConnectionId: "p1",
      serverName: "Beta",
    });

    authService = new AuthorizationService({ prismaClient: db.prisma });
    auditService = new AuditService({ prismaClient: db.prisma });
    mappingService = {
      listMappings: vi.fn(async (gid: string) =>
        Array.from(db.state.serverMappings.values())
          .filter((m) => m.guildId === gid)
          .map((m) => ({
            ...m,
            panelName: "Main Panel",
            panelUrl: "https://panel.example.com",
            pterodactylServerId: m.id,
            pterodactylUuid: `uuid-${m.id}`,
            createdAt: new Date(),
            updatedAt: new Date(),
          })),
      ),
      searchMappings: vi.fn(async (gid: string) =>
        Array.from(db.state.serverMappings.values())
          .filter((m) => m.guildId === gid)
          .map((m) => ({
            ...m,
            panelName: "Main Panel",
            panelUrl: "https://panel.example.com",
            pterodactylServerId: m.id,
            pterodactylUuid: `uuid-${m.id}`,
            createdAt: new Date(),
            updatedAt: new Date(),
          })),
      ),
      resolveMapping: vi.fn(async (gid: string, input: string) => {
        const m = db.state.serverMappings.get(input);
        if (!m || m.guildId !== gid) return null;
        return {
          ...m,
          panelName: "Main Panel",
          panelUrl: "https://panel.example.com",
          pterodactylServerId: m.id,
          pterodactylUuid: `uuid-${m.id}`,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      }),
    } as unknown as ServerMappingService;

    await authService.setupGuild({
      guildId: GUILD_ID,
      actorId: "owner-1",
      context: { guildId: GUILD_ID, userId: "owner-1", roleIds: [], guildOwnerId: "owner-1" },
      adminRoleId: "role-admin",
      viewerRoleId: "role-viewer",
    });
  });

  it("enforces RBAC on /monitor setup, enable/disable, and filters /monitor list by server.view", async () => {
    const telemetryCache = new TelemetryCacheService();
    const deliveryService = new NotificationDeliveryService({
      prismaClient: db.prisma,
      authService,
    });
    const alertService = new AlertService({ prismaClient: db.prisma, deliveryService });
    const dashboardService = new DashboardService({ prismaClient: db.prisma, authService });
    const scheduler = new MonitoringSchedulerService({
      prismaClient: db.prisma,
      telemetryCache,
      alertService,
      dashboardService,
    });

    const workflow = new MonitoringWorkflowService({
      prismaClient: db.prisma,
      authService,
      auditService,
      mappingService,
      scheduler,
      telemetryCache,
    });

    // Viewer cannot setup monitoring (requires monitor.manage)
    const viewerSetup = makeSlashInteraction({
      userId: "viewer-1",
      roleIds: ["role-viewer"],
      integers: { active_running_sec: 25 },
    });
    await workflow.handleSetup(viewerSetup.interaction);
    expect(JSON.stringify(viewerSetup.replies[0])).toContain("Permission Denied");

    // Admin configures guild defaults -> persists & audits
    const adminSetup = makeSlashInteraction({
      userId: "admin-1",
      roleIds: ["role-admin"],
      booleans: { default_enabled: false },
      integers: { active_running_sec: 25, idle_running_sec: 75 },
    });
    await workflow.handleSetup(adminSetup.interaction);
    expect(JSON.stringify(adminSetup.replies[0])).toContain("Monitoring Configuration Updated");
    expect(db.state.guildMonitoringConfigs.get(GUILD_ID)?.activeRunningSec).toBe(25);

    // Admin enables monitoring only for map-1
    const adminEnable = makeSlashInteraction({
      userId: "admin-1",
      roleIds: ["role-admin"],
      strings: { server: "map-1" },
    });
    await workflow.handleToggle(adminEnable.interaction, true);
    expect(scheduler.getTargetSnapshot("map-1")).not.toBeNull();
    expect(scheduler.getTargetSnapshot("map-2")).toBeNull();

    // Deny map-2 for viewer-1 -> /monitor list only displays map-1!
    await authService.setPermissionOverride({
      guildId: GUILD_ID,
      actorId: "owner-1",
      context: { guildId: GUILD_ID, userId: "owner-1", roleIds: [], guildOwnerId: "owner-1" },
      targetType: "USER",
      targetId: "viewer-1",
      action: "server.view",
      effect: "DENY",
      serverMappingId: "map-2",
    });

    const viewerList = makeSlashInteraction({
      userId: "viewer-1",
      roleIds: ["role-viewer"],
    });
    await workflow.handleList(viewerList.interaction);
    const listText = JSON.stringify(viewerList.replies[0]);
    expect(listText).toContain("Alpha");
    expect(listText).not.toContain("Beta");
  });

  it("validates channel safety, mention authorization, threshold invariants, and /alerts test delivery", async () => {
    const publicMock = buildMockDiscordClient({ publicChannel: true });
    const pubDelivery = new NotificationDeliveryService({
      client: publicMock.client,
      prismaClient: db.prisma,
      authService,
    });
    const pubAlerts = new AlertWorkflowService({
      prismaClient: db.prisma,
      authService,
      auditService,
      mappingService,
      alertService: new AlertService({ prismaClient: db.prisma, deliveryService: pubDelivery }),
      deliveryService: pubDelivery,
    });

    // Reject public @everyone alert channel
    const pubSetup = makeSlashInteraction({
      userId: "admin-1",
      roleIds: ["role-admin"],
      channel: { id: "chan-private", type: ChannelType.GuildText },
    });
    await pubAlerts.handleSetup(pubSetup.interaction);
    expect(JSON.stringify(pubSetup.replies[0])).toContain("Unsafe Alert Channel");

    // Switch to private channel
    const privMock = buildMockDiscordClient({ publicChannel: false });
    const privDelivery = new NotificationDeliveryService({
      client: privMock.client,
      prismaClient: db.prisma,
      authService,
    });
    const privAlerts = new AlertWorkflowService({
      prismaClient: db.prisma,
      authService,
      auditService,
      mappingService,
      alertService: new AlertService({ prismaClient: db.prisma, deliveryService: privDelivery }),
      deliveryService: privDelivery,
    });

    // Reject unauthorized @role-outsider mention
    const badMentionSetup = makeSlashInteraction({
      userId: "admin-1",
      roleIds: ["role-admin"],
      channel: { id: "chan-private", type: ChannelType.GuildText },
      role: { id: "role-outsider" },
    });
    await privAlerts.handleSetup(badMentionSetup.interaction);
    expect(JSON.stringify(badMentionSetup.replies[0])).toContain("not authorized");

    // Valid private channel + authorized mention role -> saves and delivers /alerts test
    const okSetup = makeSlashInteraction({
      userId: "admin-1",
      roleIds: ["role-admin"],
      channel: { id: "chan-private", type: ChannelType.GuildText },
      role: { id: "role-admin" },
    });
    await privAlerts.handleSetup(okSetup.interaction);
    expect(JSON.stringify(okSetup.replies[0])).toContain("Alert Configuration Saved");

    // Critical threshold < Warning threshold -> rejected!
    const badThresholds = makeSlashInteraction({
      userId: "admin-1",
      roleIds: ["role-admin"],
      integers: { cpu_warning_percent: 90, cpu_critical_percent: 70 },
    });
    await privAlerts.handleSettings(badThresholds.interaction);
    expect(JSON.stringify(badThresholds.replies[0])).toContain("CPU critical threshold");

    // Send live test alert
    const testCall = makeSlashInteraction({
      userId: "admin-1",
      roleIds: ["role-admin"],
    });
    await privAlerts.handleTest(testCall.interaction);
    expect(JSON.stringify(testCall.replies[0])).toContain("Successfully sent a test alert");
    expect(privMock.sent).toHaveLength(1);
  });
});
