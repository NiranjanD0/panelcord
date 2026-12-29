import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  ChannelType,
  Collection,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type RoleSelectMenuInteraction,
  type StringSelectMenuInteraction,
} from "discord.js";
import { AuthorizationService } from "../src/services/authorizationService.js";
import { AuditService } from "../src/services/auditService.js";
import { DashboardService, DashboardNotFoundError } from "../src/services/dashboardService.js";
import {
  DashboardWorkflowService,
  registerDashboardInteractions,
} from "../src/services/dashboardWorkflowService.js";
import {
  ServerMappingService,
  type ServerMappingWithPanel,
} from "../src/services/serverMappingService.js";
import { ServerPowerService } from "../src/services/serverPowerService.js";
import { InteractionDispatcher } from "../src/interactions/dispatcher.js";
import { PERMISSION_ACTIONS } from "../src/services/permissions/types.js";
import { createInMemoryRbacPrisma } from "./helpers/inMemoryRbacPrisma.js";

function makeMember(userId: string, roleIds: string[]) {
  return {
    id: userId,
    roles: { cache: new Collection(roleIds.map((id) => [id, { id }])) },
    permissions: { has: vi.fn().mockReturnValue(false) },
  };
}

function makeInteraction(opts: {
  guildId?: string;
  userId: string;
  ownerId?: string;
  roleIds?: string[];
  subcommand?: string;
  strings?: Record<string, string | null>;
  booleans?: Record<string, boolean | null>;
  roles?: Record<string, { id: string } | null>;
  channel?: unknown;
  customId?: string;
  values?: string[];
}) {
  const guildId = opts.guildId ?? "guild-a";
  const member = makeMember(opts.userId, opts.roleIds ?? []);
  const mock = {
    guildId,
    user: { id: opts.userId },
    member,
    memberPermissions: member.permissions,
    guild: { ownerId: opts.ownerId ?? "owner-1", roles: { cache: new Collection() } },
    customId: opts.customId ?? "",
    values: opts.values ?? [],
    isChatInputCommand: () => !opts.customId && opts.values === undefined,
    isButton: () => Boolean(opts.customId) && opts.values === undefined,
    isStringSelectMenu: () => opts.values !== undefined,
    isRoleSelectMenu: () => opts.values !== undefined,
    isAnySelectMenu: () => opts.values !== undefined,
    options: {
      getSubcommand: vi.fn().mockReturnValue(opts.subcommand ?? "list"),
      getString: vi.fn((k: string) => opts.strings?.[k] ?? null),
      getBoolean: vi.fn((k: string) => opts.booleans?.[k] ?? null),
      getRole: vi.fn((k: string) => opts.roles?.[k] ?? null),
      getChannel: vi.fn().mockReturnValue(opts.channel ?? null),
      getFocused: vi.fn().mockReturnValue({ name: "dashboard", value: "" }),
    },
    reply: vi.fn().mockImplementation(async () => {
      mock.replied = true;
    }),
    deferReply: vi.fn().mockImplementation(async () => {
      mock.deferred = true;
    }),
    deferUpdate: vi.fn().mockImplementation(async () => {
      mock.deferred = true;
    }),
    update: vi.fn().mockImplementation(async () => {
      mock.replied = true;
    }),
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    respond: vi.fn().mockResolvedValue(undefined),
    replied: false,
    deferred: false,
  };
  return mock;
}

describe("DashboardWorkflowService & Persistent Interaction Security (Phase 03.6)", () => {
  const GUILD_A = "guild-a";
  const GUILD_B = "guild-b";
  const OWNER_ID = "owner-1";
  const ADMIN_ID = "admin-1";
  const OP_ID = "op-1";
  const VIEWER_ID = "viewer-1";
  const ROLE_ADMIN = "role-admin";
  const ROLE_OP = "role-op";
  const ROLE_VIEWER = "role-viewer";

  let db: ReturnType<typeof createInMemoryRbacPrisma>;
  let authService: AuthorizationService;
  let auditService: AuditService;
  let mappingList: ServerMappingWithPanel[];
  let mockMappingService: ServerMappingService;
  let mockPowerService: ServerPowerService;
  let dashboardService: DashboardService;
  let workflow: DashboardWorkflowService;

  beforeEach(async () => {
    db = createInMemoryRbacPrisma();
    mappingList = [];
    for (let i = 1; i <= 30; i++) {
      const id = `map-${i}`;
      db.seedServerMapping({ id, guildId: GUILD_A, serverName: `Node-${i}` });
      mappingList.push({
        id,
        guildId: GUILD_A,
        panelConnectionId: "panel-1",
        panelName: "EU-Panel",
        panelUrl: "https://panel.example.com",
        pterodactylServerId: `srv${i.toString().padStart(3, "0")}`,
        pterodactylUuid: `uuid-${i}`,
        serverName: `Node-${i}`,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }
    db.seedServerMapping({ id: "map-guild-b", guildId: GUILD_B, serverName: "ForeignServer" });

    authService = new AuthorizationService({ prismaClient: db.prisma });
    auditService = new AuditService({ prismaClient: db.prisma });
    await authService.setupGuild({
      guildId: GUILD_A,
      actorId: OWNER_ID,
      context: { guildId: GUILD_A, userId: OWNER_ID, roleIds: [], guildOwnerId: OWNER_ID },
      adminRoleId: ROLE_ADMIN,
      operatorRoleId: ROLE_OP,
      viewerRoleId: ROLE_VIEWER,
    });

    // Restrict map-2 to ADMIN/OP ONLY (deny ROLE_VIEWER on map-2 for shared-audience privacy testing!)
    await authService.setPermissionOverride({
      guildId: GUILD_A,
      actorId: ADMIN_ID,
      context: {
        guildId: GUILD_A,
        userId: ADMIN_ID,
        roleIds: [ROLE_ADMIN],
        guildOwnerId: OWNER_ID,
      },
      targetType: "ROLE",
      targetId: ROLE_VIEWER,
      action: PERMISSION_ACTIONS.SERVER_VIEW,
      effect: "DENY",
      serverMappingId: "map-2",
    });

    mockMappingService = {
      listMappings: vi.fn().mockResolvedValue(mappingList),
      getMapping: vi.fn(async (guildId, id) => {
        if (guildId !== GUILD_A) throw new Error("Cross-guild mapping lookup denied");
        return mappingList.find((m) => m.id === id) ?? mappingList[0]!;
      }),
      resolveMapping: vi.fn(
        async (_g, q) =>
          mappingList.find((m) => m.id === q || m.serverName === q) ?? mappingList[0]!,
      ),
      searchMappings: vi.fn().mockResolvedValue(mappingList),
    } as unknown as ServerMappingService;

    mockPowerService = {
      inspectServer: vi.fn(async (_g, mappingId) => {
        const m = mappingList.find((x) => x.id === mappingId) ?? mappingList[0]!;
        return {
          mapping: m,
          observedAt: new Date("2026-12-30T02:00:00Z"),
          details: {
            server: {
              identifier: m.pterodactylServerId,
              uuid: m.pterodactylUuid,
              name: m.serverName,
              description: "",
              node: "node-1",
              isOwner: true,
              permissions: ["*"],
              sftp: { ip: "10.0.0.1", port: 2022 },
              limits: { memory: 2048, swap: 0, disk: 10240, io: 500, cpu: 100, threads: null },
              featureLimits: { databases: 1, allocations: 1, backups: 1 },
              isSuspended: false,
              isInstalling: false,
              isTransferring: false,
            },
            resources: {
              currentState: "running",
              isSuspended: false,
              memoryBytes: 512 * 1024 * 1024,
              memoryLimitBytes: 2048 * 1024 * 1024,
              cpuPercentage: 12,
              diskBytes: 1024 * 1024 * 1024,
              networkRxBytes: 10,
              networkTxBytes: 20,
              uptimeMs: 60_000,
            },
          },
        };
      }),
      checkKillEligibility: vi.fn(async () => ({
        eligible: true,
        mapping: mappingList[0]!,
        currentState: "running",
      })),
      executePowerAction: vi.fn(async (_g, id, signal) => ({
        outcome: "accepted",
        signal,
        mapping: mappingList.find((m) => m.id === id) ?? mappingList[0]!,
        previousState: "running",
        message: `Power signal ${signal} accepted`,
      })),
    } as unknown as ServerPowerService;

    const fakeChannel = {
      id: "ch-priv",
      guildId: GUILD_A,
      type: ChannelType.GuildText,
      permissionOverwrites: { cache: new Collection() },
      permissionsFor: vi.fn((subject: { id?: string } | string) => {
        const sid = typeof subject === "string" ? subject : subject?.id;
        return { has: () => sid === "bot-id" };
      }),
      send: vi.fn(async () => ({
        id: "msg-1",
        edit: vi.fn().mockResolvedValue(undefined),
        delete: vi.fn().mockResolvedValue(undefined),
      })),
      messages: {
        fetch: vi.fn(async () => ({
          id: "msg-1",
          edit: vi.fn().mockResolvedValue(undefined),
          delete: vi.fn().mockResolvedValue(undefined),
        })),
      },
    };

    const fakeGuild = {
      id: GUILD_A,
      roles: { everyone: { id: GUILD_A }, cache: new Collection() },
      members: { me: { id: "bot-id", permissions: { has: () => true } } },
      channels: {
        cache: new Collection([["ch-priv", fakeChannel]]),
        fetch: vi.fn(async () => fakeChannel),
      },
    };

    const fakeClient = {
      user: { id: "bot-id" },
      guilds: { cache: new Collection([[GUILD_A, fakeGuild]]) },
    } as unknown as import("discord.js").Client;

    dashboardService = new DashboardService({
      prismaClient: db.prisma,
      authService,
      auditService,
      mappingService: mockMappingService,
      powerService: mockPowerService,
      client: fakeClient,
    });

    workflow = new DashboardWorkflowService({
      dashboardService,
      authService,
      auditService,
      mappingService: mockMappingService,
      powerService: mockPowerService,
    });
  });

  it("enforces RBAC on persistent power/kill/refresh buttons, survives fresh service instance (restart), and records ACCEPTED (not CONFIRMED)", async () => {
    const dash = await dashboardService.createDashboard({
      guildId: GUILD_A,
      actorId: ADMIN_ID,
      name: "RestartTest",
      serverMappingId: "map-1",
      allowedRoleIds: [ROLE_VIEWER, ROLE_OP],
      allowServerSelection: true,
      channelMode: "existing_channel",
      existingChannelId: "ch-priv",
    });

    // Simulate bot restart: create fresh DashboardWorkflowService + fresh InteractionDispatcher
    const dispatcher = new InteractionDispatcher();
    const restartedWorkflow = new DashboardWorkflowService({
      dashboardService,
      authService,
      auditService,
      mappingService: mockMappingService,
      powerService: mockPowerService,
    });
    registerDashboardInteractions(dispatcher, restartedWorkflow);

    // 1. Viewer clicking Start button -> rejected + audited authorization.denied
    const viewerStartBtn = makeInteraction({
      userId: VIEWER_ID,
      roleIds: [ROLE_VIEWER],
      customId: `dash:act:${dash.id}:start`,
    });
    await dispatcher.handleButton(viewerStartBtn as unknown as ButtonInteraction);
    expect(mockPowerService.executePowerAction).not.toHaveBeenCalled();
    expect(viewerStartBtn.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("server.power.start") }),
    );

    // 2. Operator clicking Restart -> executed cleanly with ephemeral reply & ACCEPTED audit outcome
    const opRestartBtn = makeInteraction({
      userId: OP_ID,
      roleIds: [ROLE_OP],
      customId: `dash:act:${dash.id}:restart`,
    });
    await dispatcher.handleButton(opRestartBtn as unknown as ButtonInteraction);
    expect(mockPowerService.executePowerAction).toHaveBeenCalledWith(GUILD_A, "map-1", "restart", {
      confirmedKill: false,
    });
    const restartAudits = await auditService.listEvents({
      guildId: GUILD_A,
      action: "server.power.restart",
    });
    expect(restartAudits.events[0]?.outcome).toBe("ACCEPTED");

    // 3. Admin clicking Kill opens confirmation; revoking permission before Confirm click blocks execution!
    const killBtn = makeInteraction({
      userId: ADMIN_ID,
      roleIds: [ROLE_ADMIN],
      customId: `dash:act:${dash.id}:kill`,
    });
    await dispatcher.handleButton(killBtn as unknown as ButtonInteraction);
    const killReply = (killBtn.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    const confirmCustomId: string = killReply.components[0].components[0].data.custom_id;

    // Place explicit DENY on ADMIN for kill right before clicking confirm
    await authService.setPermissionOverride({
      guildId: GUILD_A,
      actorId: OWNER_ID,
      context: { guildId: GUILD_A, userId: OWNER_ID, roleIds: [], guildOwnerId: OWNER_ID },
      targetType: "USER",
      targetId: ADMIN_ID,
      action: PERMISSION_ACTIONS.SERVER_POWER_KILL,
      effect: "DENY",
    });
    const confirmKillBtn = makeInteraction({
      userId: ADMIN_ID,
      roleIds: [ROLE_ADMIN],
      customId: confirmCustomId,
    });
    await dispatcher.handleButton(confirmKillBtn as unknown as ButtonInteraction);
    expect(confirmKillBtn.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("Denied") }),
    );
    expect(mockPowerService.executePowerAction).toHaveBeenCalledTimes(1); // Only the earlier restart!

    // 4. Refresh button succeeds without creating high-volume refresh audit events
    const beforeAuditCount = (await auditService.listEvents({ guildId: GUILD_A })).totalCount;
    const refBtn = makeInteraction({
      userId: VIEWER_ID,
      roleIds: [ROLE_VIEWER],
      customId: `dash:ref:${dash.id}`,
    });
    await dispatcher.handleButton(refBtn as unknown as ButtonInteraction);
    expect(refBtn.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("Refreshed") }),
    );
    const afterAuditCount = (await auditService.listEvents({ guildId: GUILD_A })).totalCount;
    expect(afterAuditCount).toBe(beforeAuditCount);
  });

  it("filters shared dashboard Switch Server selector against BOTH user RBAC and audience privacy and supports >25 server pagination", async () => {
    const dash = await dashboardService.createDashboard({
      guildId: GUILD_A,
      actorId: ADMIN_ID,
      name: "SharedSwitch",
      serverMappingId: "map-1",
      allowedRoleIds: [ROLE_VIEWER, ROLE_OP],
      allowServerSelection: true,
      channelMode: "existing_channel",
      existingChannelId: "ch-priv",
    });

    // Even when ADMIN clicks "Select Server", map-2 MUST NOT appear because ROLE_VIEWER is denied map-2!
    const pickBtn = makeInteraction({
      userId: ADMIN_ID,
      roleIds: [ROLE_ADMIN],
      customId: `dash:pick:${dash.id}`,
    });
    await workflow.handlePersistentPickButton(pickBtn as unknown as ButtonInteraction, dash.id);
    const pickPayload = (pickBtn.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    const optionsPage1 = pickPayload.components[0].components[0].options as Array<{
      data: { value: string };
    }>;
    expect(optionsPage1.some((o) => o.data.value === "map-2")).toBe(false);
    expect(optionsPage1.length).toBe(25);
    expect(pickPayload.components[1]).toBeDefined(); // Page 2 button for remaining 4 servers!

    const pageBtnId: string = pickPayload.components[1].components[1].data.custom_id;
    const sessionId = pageBtnId.split(":")[1]!;

    // Another user cannot hijack or advance pages
    const hijackPage = makeInteraction({
      userId: OP_ID,
      roleIds: [ROLE_OP],
      customId: pageBtnId,
    });
    await workflow.handlePickPageButton(
      hijackPage as unknown as ButtonInteraction,
      sessionId,
      "next",
    );
    expect(hijackPage.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("Only the user") }),
    );

    // Owner user advances to page 2 and switches dashboard to map-30
    const nextPageBtn = makeInteraction({
      userId: ADMIN_ID,
      roleIds: [ROLE_ADMIN],
      customId: pageBtnId,
    });
    await workflow.handlePickPageButton(
      nextPageBtn as unknown as ButtonInteraction,
      sessionId,
      "next",
    );
    const page2Update = (nextPageBtn.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(page2Update.content).toContain("Page 2/2");

    const selectMenu = makeInteraction({
      userId: ADMIN_ID,
      roleIds: [ROLE_ADMIN],
      customId: `dash_pick_sel:${sessionId}`,
      values: ["map-30"],
    });
    await workflow.handlePickSelectMenu(
      selectMenu as unknown as StringSelectMenuInteraction,
      sessionId,
    );
    const updatedDash = await dashboardService.getDashboard(GUILD_A, dash.id);
    expect(updatedDash.serverMappingId).toBe("map-30");
  });

  it("enforces cross-guild isolation and supports /dashboard list filtering, settings, and confirmed removal", async () => {
    const dash = await dashboardService.createDashboard({
      guildId: GUILD_A,
      actorId: ADMIN_ID,
      name: "AdminOnly",
      serverMappingId: "map-2",
      allowedRoleIds: [ROLE_ADMIN],
      channelMode: "existing_channel",
      existingChannelId: "ch-priv",
    });

    // Cross-guild lookup rejected cleanly
    await expect(dashboardService.getDashboard(GUILD_B, dash.id)).rejects.toThrow(
      DashboardNotFoundError,
    );

    // VIEWER cannot see AdminOnly dashboard (map-2 denied for ROLE_VIEWER)
    const viewerList = makeInteraction({
      userId: VIEWER_ID,
      roleIds: [ROLE_VIEWER],
      subcommand: "list",
    });
    await workflow.handleCommand(viewerList as unknown as ChatInputCommandInteraction);
    expect(viewerList.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("do not have permission") }),
    );

    // Settings updates audience roles via RoleSelectMenu
    const settingsCmd = makeInteraction({
      userId: ADMIN_ID,
      roleIds: [ROLE_ADMIN],
      subcommand: "settings",
      strings: { dashboard: dash.id },
    });
    await workflow.handleCommand(settingsCmd as unknown as ChatInputCommandInteraction);
    const settingsPayload = (settingsCmd.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    const roleMenuId: string = settingsPayload.components[0].components[0].data.custom_id;
    const cfgSession = roleMenuId.split(":")[2]!;

    const rolePick = makeInteraction({
      userId: ADMIN_ID,
      roleIds: [ROLE_ADMIN],
      customId: roleMenuId,
      values: [ROLE_ADMIN, ROLE_OP],
    });
    await workflow.handleSettingsRoleSelect(
      rolePick as unknown as RoleSelectMenuInteraction,
      cfgSession,
    );
    expect((await dashboardService.getDashboard(GUILD_A, dash.id)).allowedRoleIds).toEqual([
      ROLE_ADMIN,
      ROLE_OP,
    ]);

    // Remove requires confirmation and deletes only dashboard record/message
    const rmCmd = makeInteraction({
      userId: ADMIN_ID,
      roleIds: [ROLE_ADMIN],
      subcommand: "remove",
      strings: { dashboard: dash.id },
    });
    await workflow.handleCommand(rmCmd as unknown as ChatInputCommandInteraction);
    const rmPayload = (rmCmd.reply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    const rmYesId: string = rmPayload.components[0].components[0].data.custom_id;
    const rmBtn = makeInteraction({
      userId: ADMIN_ID,
      roleIds: [ROLE_ADMIN],
      customId: rmYesId,
    });
    await workflow.handleRemoveConfirmButton(
      rmBtn as unknown as ButtonInteraction,
      rmYesId.split(":")[2]!,
      true,
    );
    await expect(dashboardService.getDashboard(GUILD_A, dash.id)).rejects.toThrow(
      DashboardNotFoundError,
    );
  });
});
