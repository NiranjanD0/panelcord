import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  ChannelType,
  Collection,
  DiscordAPIError,
  OverwriteType,
  PermissionFlagsBits,
  type Client,
} from "discord.js";
import { AuthorizationService } from "../src/services/authorizationService.js";
import { PERMISSION_ACTIONS } from "../src/services/permissions/types.js";
import { AuditService } from "../src/services/auditService.js";
import {
  DashboardConfigurationError,
  DashboardService,
  DuplicateDashboardNameError,
} from "../src/services/dashboardService.js";
import {
  ServerMappingService,
  type ServerMappingWithPanel,
} from "../src/services/serverMappingService.js";
import {
  ServerPowerService,
  type ServerInspectionResult,
} from "../src/services/serverPowerService.js";
import { PanelConnectionNotFoundError } from "../src/services/pterodactyl/errors/index.js";
import type {
  NormalizedServer,
  NormalizedServerDetails,
} from "../src/services/pterodactyl/types/index.js";
import { createInMemoryRbacPrisma } from "./helpers/inMemoryRbacPrisma.js";

function makeDiscordApiError(code: number, message = "Discord API error"): DiscordAPIError {
  return new DiscordAPIError({ message, code }, code, 400, "POST", "https://discord.com/api/v10", {
    body: null,
    files: undefined,
  });
}

function makeInspection(
  mapping: ServerMappingWithPanel,
  opts?: {
    state?: string;
    suspended?: boolean;
    installing?: boolean;
    daemonUnavailable?: boolean;
    observedAt?: Date;
  },
): ServerInspectionResult {
  const server: NormalizedServer = {
    identifier: mapping.pterodactylServerId,
    uuid: mapping.pterodactylUuid,
    name: mapping.serverName,
    description: "",
    node: "node-1",
    isOwner: true,
    permissions: ["*"],
    sftp: { ip: "10.0.0.1", port: 2022 },
    limits: { memory: 4096, swap: 0, disk: 10240, io: 500, cpu: 200, threads: null },
    featureLimits: { databases: 1, allocations: 1, backups: 2 },
    isSuspended: opts?.suspended ?? false,
    isInstalling: opts?.installing ?? false,
    isTransferring: false,
  };

  const details: NormalizedServerDetails = {
    server,
    resources: opts?.daemonUnavailable
      ? null
      : {
          currentState: opts?.state ?? "running",
          isSuspended: opts?.suspended ?? false,
          memoryBytes: 1024 * 1024 * 1024,
          memoryLimitBytes: 4096 * 1024 * 1024,
          cpuPercentage: 42.5,
          diskBytes: 2048 * 1024 * 1024,
          diskLimitBytes: 10240 * 1024 * 1024,
          networkRxBytes: 1000,
          networkTxBytes: 2000,
          uptimeMs: 3600_000,
          isMemoryUnlimited: false,
          isDiskUnlimited: false,
          isCpuUnlimited: false,
        },
    resourcesUnavailableReason: opts?.daemonUnavailable ? "daemon_unavailable" : undefined,
  };

  return {
    mapping,
    details,
    observedAt: opts?.observedAt ?? new Date("2026-12-30T01:00:00Z"),
  };
}

function createFakeDiscordGuild(opts: {
  guildId: string;
  botPermissionsInGuild?: bigint[];
  channels?: Array<{
    id: string;
    everyoneCanView?: boolean;
    missingBotPerms?: boolean;
    extraRoleOverwrites?: Array<{ id: string; allowView: boolean }>;
  }>;
  roles?: string[];
}) {
  const everyoneId = opts.guildId;
  const botId = "bot-user-id";
  const deletedChannels = new Set<string>();
  const createdChannels: string[] = [];

  const roleCache = new Collection<string, { id: string; permissions: { has: () => boolean } }>(
    [everyoneId, ...(opts.roles ?? ["role-admin", "role-op", "role-viewer"])].map((id) => [
      id,
      { id, permissions: { has: () => id === "role-admin" } },
    ]),
  );

  const channelMap = new Map<
    string,
    {
      id: string;
      guildId: string;
      type: ChannelType;
      everyoneCanView: boolean;
      missingBotPerms: boolean;
      extraRoleOverwrites: Array<{ id: string; allowView: boolean }>;
      messages: Map<
        string,
        { id: string; edit: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> }
      >;
      permissionOverwrites: { cache: Collection<string, unknown> };
      permissionsFor: ReturnType<typeof vi.fn>;
      send: ReturnType<typeof vi.fn>;
      delete: ReturnType<typeof vi.fn>;
      messagesApi: { fetch: ReturnType<typeof vi.fn> };
    }
  >();

  let msgCounter = 0;

  const buildChannel = (cfg: {
    id: string;
    everyoneCanView?: boolean;
    missingBotPerms?: boolean;
    extraRoleOverwrites?: Array<{ id: string; allowView: boolean }>;
  }) => {
    const msgs = new Map<
      string,
      { id: string; edit: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> }
    >();
    const overwrites = new Collection<
      string,
      { id: string; type: OverwriteType; allow: { has: (p: bigint) => boolean } }
    >();
    for (const ov of cfg.extraRoleOverwrites ?? []) {
      overwrites.set(ov.id, {
        id: ov.id,
        type: OverwriteType.Role,
        allow: { has: (p: bigint) => p === PermissionFlagsBits.ViewChannel && ov.allowView },
      });
    }

    const chObj = {
      id: cfg.id,
      guildId: opts.guildId,
      type: ChannelType.GuildText,
      everyoneCanView: Boolean(cfg.everyoneCanView),
      missingBotPerms: Boolean(cfg.missingBotPerms),
      extraRoleOverwrites: cfg.extraRoleOverwrites ?? [],
      messages: msgs,
      permissionOverwrites: { cache: overwrites },
      permissionsFor: vi.fn((subject: { id?: string } | string) => {
        const subjectId = typeof subject === "string" ? subject : subject?.id;
        return {
          has: (perm: bigint) => {
            if (subjectId === everyoneId) {
              return perm === PermissionFlagsBits.ViewChannel ? chObj.everyoneCanView : false;
            }
            if (subjectId === botId) {
              return !chObj.missingBotPerms;
            }
            return false;
          },
        };
      }),
      send: vi.fn(async () => {
        const id = `msg-${++msgCounter}`;
        const msg = {
          id,
          edit: vi.fn().mockResolvedValue(undefined),
          delete: vi.fn().mockResolvedValue(undefined),
        };
        msgs.set(id, msg);
        return msg;
      }),
      delete: vi.fn(async () => {
        deletedChannels.add(cfg.id);
        channelMap.delete(cfg.id);
      }),
      messagesApi: {
        fetch: vi.fn(async (msgId: string) => {
          const found = msgs.get(msgId);
          if (!found) {
            throw makeDiscordApiError(10008, "Unknown Message");
          }
          return found;
        }),
      },
    };
    // Match discord.js shape: channel.messages.fetch(...)
    return { ...chObj, messages: chObj.messagesApi, _rawMsgs: msgs, _state: chObj };
  };

  for (const ch of opts.channels ?? []) {
    const built = buildChannel(ch);
    channelMap.set(
      ch.id,
      built as unknown as typeof channelMap extends Map<string, infer V> ? V : never,
    );
  }

  const botGuildPerms = new Set(
    opts.botPermissionsInGuild ?? [
      PermissionFlagsBits.ManageChannels,
      PermissionFlagsBits.ManageRoles,
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.EmbedLinks,
      PermissionFlagsBits.ReadMessageHistory,
    ],
  );

  const guild = {
    id: opts.guildId,
    roles: {
      everyone: { id: everyoneId },
      cache: roleCache,
    },
    members: {
      me: {
        id: botId,
        permissions: {
          has: (perm: bigint) => botGuildPerms.has(perm),
        },
      },
    },
    channels: {
      cache: channelMap,
      fetch: vi.fn(async (id: string) => {
        const ch = channelMap.get(id);
        if (!ch) throw makeDiscordApiError(10003, "Unknown Channel");
        return ch;
      }),
      create: vi.fn(async (createOpts: { name: string }) => {
        const id = `created-ch-${createdChannels.length + 1}-${createOpts.name}`;
        createdChannels.push(id);
        const built = buildChannel({ id, everyoneCanView: false, missingBotPerms: false });
        channelMap.set(
          id,
          built as unknown as typeof channelMap extends Map<string, infer V> ? V : never,
        );
        return built;
      }),
    },
  };

  return { guild, channelMap, deletedChannels, createdChannels };
}

describe("DashboardService Lifecycle, Privacy, Coalescing & Recovery (Phase 03.6)", () => {
  const GUILD_A = "guild-a";
  const OWNER_ID = "owner-1";
  const ADMIN_ID = "admin-1";
  const ROLE_ADMIN = "role-admin";
  const ROLE_VIEWER = "role-viewer";
  const ROLE_OUTSIDER = "role-outsider";

  let db: ReturnType<typeof createInMemoryRbacPrisma>;
  let authService: AuthorizationService;
  let auditService: AuditService;
  let mapping1: ServerMappingWithPanel;
  let mapping2: ServerMappingWithPanel;
  let mockMappingService: ServerMappingService;
  let mockPowerService: ServerPowerService;
  let fakeDiscord: ReturnType<typeof createFakeDiscordGuild>;
  let client: Client;
  let service: DashboardService;

  beforeEach(async () => {
    db = createInMemoryRbacPrisma();
    db.seedServerMapping({ id: "map-1", guildId: GUILD_A, serverName: "Survival" });
    db.seedServerMapping({ id: "map-2", guildId: GUILD_A, serverName: "Creative" });

    authService = new AuthorizationService({ prismaClient: db.prisma });
    auditService = new AuditService({ prismaClient: db.prisma });

    await authService.setupGuild({
      guildId: GUILD_A,
      actorId: OWNER_ID,
      context: { guildId: GUILD_A, userId: OWNER_ID, roleIds: [], guildOwnerId: OWNER_ID },
      adminRoleId: ROLE_ADMIN,
      viewerRoleId: ROLE_VIEWER,
    });

    mapping1 = {
      id: "map-1",
      guildId: GUILD_A,
      panelConnectionId: "panel-1",
      panelName: "EU-Panel",
      panelUrl: "https://panel.example.com",
      pterodactylServerId: "srv001",
      pterodactylUuid: "uuid-1",
      serverName: "Survival",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    mapping2 = {
      id: "map-2",
      guildId: GUILD_A,
      panelConnectionId: "panel-1",
      panelName: "EU-Panel",
      panelUrl: "https://panel.example.com",
      pterodactylServerId: "srv002",
      pterodactylUuid: "uuid-2",
      serverName: "Creative",
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    mockMappingService = {
      listMappings: vi.fn().mockResolvedValue([mapping1, mapping2]),
      getMapping: vi.fn(async (_g, id) => (id === "map-1" ? mapping1 : mapping2)),
      resolveMapping: vi.fn(async (_g, q) => (q === "map-1" ? mapping1 : mapping2)),
      searchMappings: vi.fn().mockResolvedValue([mapping1, mapping2]),
    } as unknown as ServerMappingService;

    mockPowerService = {
      inspectServer: vi.fn(async () => makeInspection(mapping1, { state: "running" })),
      checkKillEligibility: vi.fn(),
      executePowerAction: vi.fn(),
    } as unknown as ServerPowerService;

    fakeDiscord = createFakeDiscordGuild({
      guildId: GUILD_A,
      roles: [ROLE_ADMIN, ROLE_VIEWER, ROLE_OUTSIDER],
      channels: [
        { id: "ch-private", everyoneCanView: false },
        { id: "ch-public", everyoneCanView: true },
        { id: "ch-noperms", everyoneCanView: false, missingBotPerms: true },
        {
          id: "ch-leak-role",
          everyoneCanView: false,
          extraRoleOverwrites: [{ id: ROLE_OUTSIDER, allowView: true }],
        },
      ],
    });

    client = {
      user: { id: "bot-user-id" },
      guilds: {
        cache: new Collection([[GUILD_A, fakeDiscord.guild]]),
        fetch: vi.fn(async (id: string) => (id === GUILD_A ? fakeDiscord.guild : null)),
      },
    } as unknown as Client;

    service = new DashboardService({
      prismaClient: db.prisma,
      authService,
      auditService,
      mappingService: mockMappingService,
      powerService: mockPowerService,
      client,
    });
  });

  it("creates multiple dashboards (new private channel + existing private channel) with disabled start when running", async () => {
    const d1 = await service.createDashboard({
      guildId: GUILD_A,
      actorId: ADMIN_ID,
      name: "Survival Dash",
      serverMappingId: "map-1",
      allowedRoleIds: [ROLE_VIEWER],
      channelMode: "create_channel",
      newChannelName: "survival-dash",
    });

    expect(d1.createdChannel).toBe(true);
    expect(d1.messageId).toBeTruthy();
    expect(d1.status).toBe("ACTIVE");
    expect(fakeDiscord.guild.channels.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "survival-dash",
        permissionOverwrites: expect.arrayContaining([
          expect.objectContaining({ id: GUILD_A, deny: [PermissionFlagsBits.ViewChannel] }),
          expect.objectContaining({
            id: ROLE_VIEWER,
            allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory],
          }),
        ]),
      }),
    );

    const ch = fakeDiscord.channelMap.get(d1.channelId)!;
    const sentArgs = ch.send.mock.calls[0]![0];
    const buttons = sentArgs.components[0].components;
    // Running server: Start disabled, Stop/Restart/Kill/Refresh enabled
    expect(buttons[0].data.disabled).toBe(true);
    expect(buttons[1].data.disabled).toBe(false);
    expect(buttons[2].data.disabled).toBe(false);
    expect(buttons[3].data.disabled).toBe(false);

    // Second dashboard in existing private channel
    const d2 = await service.createDashboard({
      guildId: GUILD_A,
      actorId: ADMIN_ID,
      name: "Creative Dash",
      serverMappingId: "map-2",
      allowedRoleIds: [ROLE_VIEWER],
      channelMode: "existing_channel",
      existingChannelId: "ch-private",
    });
    expect(d2.createdChannel).toBe(false);
    expect(d2.channelId).toBe("ch-private");

    // Duplicate name rejected cleanly
    await expect(
      service.createDashboard({
        guildId: GUILD_A,
        actorId: ADMIN_ID,
        name: "Survival Dash",
        serverMappingId: "map-1",
        allowedRoleIds: [ROLE_VIEWER],
        channelMode: "existing_channel",
        existingChannelId: "ch-private",
      }),
    ).rejects.toThrow(DuplicateDashboardNameError);
  });

  it("rejects public channels, missing bot permissions, unauthorized role overwrites, and unauthorized audience roles", async () => {
    await expect(
      service.createDashboard({
        guildId: GUILD_A,
        actorId: ADMIN_ID,
        name: "Public Leak",
        serverMappingId: "map-1",
        allowedRoleIds: [ROLE_VIEWER],
        channelMode: "existing_channel",
        existingChannelId: "ch-public",
      }),
    ).rejects.toThrow(/@everyone/);

    await expect(
      service.createDashboard({
        guildId: GUILD_A,
        actorId: ADMIN_ID,
        name: "No Perms",
        serverMappingId: "map-1",
        allowedRoleIds: [ROLE_VIEWER],
        channelMode: "existing_channel",
        existingChannelId: "ch-noperms",
      }),
    ).rejects.toThrow(/View Channel, Send Messages/);

    await expect(
      service.createDashboard({
        guildId: GUILD_A,
        actorId: ADMIN_ID,
        name: "Leak Overwrite",
        serverMappingId: "map-1",
        allowedRoleIds: [ROLE_VIEWER],
        channelMode: "existing_channel",
        existingChannelId: "ch-leak-role",
      }),
    ).rejects.toThrow(DashboardConfigurationError);

    // Outsider role has no RBAC server.view access -> rejected even when creating private channel
    await expect(
      service.createDashboard({
        guildId: GUILD_A,
        actorId: ADMIN_ID,
        name: "Outsider Access",
        serverMappingId: "map-1",
        allowedRoleIds: [ROLE_OUTSIDER],
        channelMode: "create_channel",
      }),
    ).rejects.toThrow(/server.view/);
    expect(fakeDiscord.guild.channels.create).not.toHaveBeenCalled();
  });

  it("coalesces concurrent refreshes and skips unnecessary edits when content hash is unchanged", async () => {
    const fixedTime = new Date("2026-12-30T01:05:00Z");
    vi.mocked(mockPowerService.inspectServer).mockImplementation(async () =>
      makeInspection(mapping1, { state: "offline", observedAt: fixedTime }),
    );

    const dash = await service.createDashboard({
      guildId: GUILD_A,
      actorId: ADMIN_ID,
      name: "Coalesce Dash",
      serverMappingId: "map-1",
      allowedRoleIds: [ROLE_VIEWER],
      channelMode: "existing_channel",
      existingChannelId: "ch-private",
    });

    const ch = fakeDiscord.channelMap.get("ch-private") as unknown as {
      _rawMsgs: Map<string, { edit: ReturnType<typeof vi.fn> }>;
    };
    const msg = ch._rawMsgs.get(dash.messageId!)!;
    const callsBefore = vi.mocked(mockPowerService.inspectServer).mock.calls.length;

    // Fire 3 concurrent refreshes with skipEditIfUnchanged -> single telemetry inspect + zero edit since unchanged!
    const [r1, r2, r3] = await Promise.all([
      service.refreshDashboard(GUILD_A, dash.id, { skipEditIfUnchanged: true }),
      service.refreshDashboard(GUILD_A, dash.id, { skipEditIfUnchanged: true }),
      service.refreshDashboard(GUILD_A, dash.id, { skipEditIfUnchanged: true }),
    ]);

    expect(vi.mocked(mockPowerService.inspectServer).mock.calls.length).toBe(callsBefore + 1);
    expect([r1.coalesced, r2.coalesced, r3.coalesced].filter(Boolean).length).toBe(2);
    expect(msg.edit).not.toHaveBeenCalled();
    expect(service.getInFlightRefreshCount()).toBe(0);
  });

  it("marks unavailable telemetry / daemon unreachable as STALE cleanly without crashing", async () => {
    vi.mocked(mockPowerService.inspectServer).mockResolvedValueOnce(
      makeInspection(mapping1, { daemonUnavailable: true }),
    );

    const dash = await service.createDashboard({
      guildId: GUILD_A,
      actorId: ADMIN_ID,
      name: "Stale Dash",
      serverMappingId: "map-1",
      allowedRoleIds: [ROLE_VIEWER],
      channelMode: "existing_channel",
      existingChannelId: "ch-private",
    });

    expect(dash.status).toBe("STALE");
    expect(dash.statusReason).toContain("Wings daemon unreachable");
  });

  it("recovers deleted messages on startup without duplicating valid messages, and redacts when permissions/channel/server become unsafe", async () => {
    const validDash = await service.createDashboard({
      guildId: GUILD_A,
      actorId: ADMIN_ID,
      name: "KeepValid",
      serverMappingId: "map-1",
      allowedRoleIds: [ROLE_VIEWER],
      channelMode: "existing_channel",
      existingChannelId: "ch-private",
    });

    // Simulate deleted Discord message for validDash
    const privCh = fakeDiscord.channelMap.get("ch-private") as unknown as {
      _rawMsgs: Map<string, { id: string; edit: ReturnType<typeof vi.fn> }>;
      send: ReturnType<typeof vi.fn>;
    };
    privCh._rawMsgs.delete(validDash.messageId!);

    // Create a second dashboard that loses server mapping (unlinked) and a third whose channel turns public
    const unlinkedDash = await service.createDashboard({
      guildId: GUILD_A,
      actorId: ADMIN_ID,
      name: "ToBeUnlinked",
      serverMappingId: "map-2",
      allowedRoleIds: [ROLE_VIEWER],
      channelMode: "existing_channel",
      existingChannelId: "ch-private",
    });
    const publicLeakDash = await service.createDashboard({
      guildId: GUILD_A,
      actorId: ADMIN_ID,
      name: "ToTurnPublic",
      serverMappingId: "map-1",
      allowedRoleIds: [ROLE_VIEWER],
      channelMode: "create_channel",
      newChannelName: "temp-priv",
    });

    db.deleteServerMapping("map-2");
    const createdCh = fakeDiscord.channelMap.get(publicLeakDash.channelId) as unknown as {
      _state: { everyoneCanView: boolean };
    };
    createdCh._state.everyoneCanView = true;

    const summary = await service.recoverDashboardsOnStartup();
    expect(summary.totalChecked).toBe(3);
    expect(summary.restoredMessages).toBe(1);
    expect(summary.redacted).toBe(2);

    const restoredRow = await service.getDashboard(GUILD_A, validDash.id);
    expect(restoredRow.messageId).not.toBe(validDash.messageId);
    expect(restoredRow.status).toBe("ACTIVE");

    const redactedUnlinked = await service.getDashboard(GUILD_A, unlinkedDash.id);
    expect(redactedUnlinked.status).toBe("UNAVAILABLE");

    const unlinkedMsg = privCh._rawMsgs.get(unlinkedDash.messageId!)!;
    expect(unlinkedMsg.edit).toHaveBeenCalledWith(
      expect.objectContaining({
        components: [],
        embeds: [
          expect.objectContaining({
            data: expect.objectContaining({ title: expect.stringContaining("Unavailable") }),
          }),
        ],
      }),
    );

    const redactAudits = await auditService.listEvents({
      guildId: GUILD_A,
      action: "dashboard.redacted",
    });
    expect(redactAudits.totalCount).toBe(2);
  });

  it("handles deleted channels, revoked RBAC permissions, deleted roles, disconnected panels, and safe channel preservation on remove", async () => {
    const dashPrivate = await service.createDashboard({
      guildId: GUILD_A,
      actorId: ADMIN_ID,
      name: "PrivateDedicated",
      serverMappingId: "map-1",
      allowedRoleIds: [ROLE_VIEWER],
      channelMode: "create_channel",
    });
    const dashExisting = await service.createDashboard({
      guildId: GUILD_A,
      actorId: ADMIN_ID,
      name: "ExistingUserChannel",
      serverMappingId: "map-1",
      allowedRoleIds: [ROLE_VIEWER],
      channelMode: "existing_channel",
      existingChannelId: "ch-private",
    });

    // 1. Revoke VIEWER server.view permission -> refresh redacts dashExisting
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
      action: "server.view",
      effect: "DENY",
      serverMappingId: "map-1",
    });
    const revokedRefresh = await service.refreshDashboard(GUILD_A, dashExisting.id);
    expect(revokedRefresh.status).toBe("UNAVAILABLE");
    expect(revokedRefresh.redacted).toBe(true);

    // 2. Delete channel externally -> refresh marks UNAVAILABLE cleanly
    fakeDiscord.channelMap.delete(dashPrivate.channelId);
    const delChRefresh = await service.refreshDashboard(GUILD_A, dashPrivate.id);
    expect(delChRefresh.status).toBe("UNAVAILABLE");
    expect(delChRefresh.reason).toContain("channel was deleted");

    // 3. Removing dashboard in user-created channel MUST NEVER delete user channel even when deleteCreatedChannel=true
    const removedExisting = await service.removeDashboard({
      guildId: GUILD_A,
      dashboardId: dashExisting.id,
      actorId: ADMIN_ID,
      deleteCreatedChannel: true,
    });
    expect(removedExisting.deletedChannel).toBe(false);
    expect(fakeDiscord.channelMap.has("ch-private")).toBe(true);

    // 4. Panel disconnect exception during telemetry fetch redacts safely
    const dashPanelGone = await service.createDashboard({
      guildId: GUILD_A,
      actorId: ADMIN_ID,
      name: "PanelDisconnected",
      serverMappingId: "map-2",
      allowedRoleIds: [ROLE_ADMIN],
      channelMode: "existing_channel",
      existingChannelId: "ch-private",
    });
    vi.mocked(mockPowerService.inspectServer).mockRejectedValueOnce(
      new PanelConnectionNotFoundError("panel-1", GUILD_A),
    );
    const panelErrRefresh = await service.refreshDashboard(GUILD_A, dashPanelGone.id);
    expect(panelErrRefresh.status).toBe("UNAVAILABLE");
    expect(panelErrRefresh.redacted).toBe(true);
  });

  it("audits FAILED redaction when missing bot permissions prevent editing, and prevents channel creation when audit storage fails", async () => {
    const dashNoPerms = await service.createDashboard({
      guildId: GUILD_A,
      actorId: ADMIN_ID,
      name: "LosePerms",
      serverMappingId: "map-1",
      allowedRoleIds: [ROLE_VIEWER],
      channelMode: "existing_channel",
      existingChannelId: "ch-private",
    });

    // Drop bot permissions on ch-private -> missingPerms triggers FAILED redaction audit notification
    const privCh = fakeDiscord.channelMap.get("ch-private") as unknown as {
      _state: { missingBotPerms: boolean };
    };
    privCh._state.missingBotPerms = true;
    const lostPermsRes = await service.refreshDashboard(GUILD_A, dashNoPerms.id);
    expect(lostPermsRes.status).toBe("UNAVAILABLE");
    expect(lostPermsRes.redacted).toBe(false);

    const failedAudit = await auditService.listEvents({
      guildId: GUILD_A,
      action: "dashboard.redacted",
      outcome: "FAILED",
    });
    expect(failedAudit.totalCount).toBe(1);

    // If AuditPersistenceError throws during createDashboard, private Discord channel MUST NOT be created
    vi.spyOn(auditService, "recordPendingIntent").mockRejectedValueOnce(
      new (await import("../src/services/auditService.js")).AuditPersistenceError(),
    );
    await expect(
      service.createDashboard({
        guildId: GUILD_A,
        actorId: ADMIN_ID,
        name: "AuditDown",
        serverMappingId: "map-1",
        allowedRoleIds: [ROLE_ADMIN],
        channelMode: "create_channel",
      }),
    ).rejects.toThrow(/Persistent audit logging/);
    expect(fakeDiscord.guild.channels.create).not.toHaveBeenCalled();
  });

  it("guards concurrent switchDashboardServer calls safely without leaving corrupted state", async () => {
    const dash = await service.createDashboard({
      guildId: GUILD_A,
      actorId: ADMIN_ID,
      name: "SwitchRace",
      serverMappingId: "map-1",
      allowedRoleIds: [ROLE_ADMIN],
      allowServerSelection: true,
      channelMode: "existing_channel",
      existingChannelId: "ch-private",
    });

    const slowSwitch = service.switchDashboardServer({
      guildId: GUILD_A,
      dashboardId: dash.id,
      actorId: ADMIN_ID,
      newServerMappingId: "map-2",
    });
    const concurrentSwitch = service.switchDashboardServer({
      guildId: GUILD_A,
      dashboardId: dash.id,
      actorId: ADMIN_ID,
      newServerMappingId: "map-1",
    });

    const results = await Promise.allSettled([slowSwitch, concurrentSwitch]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  });

  it("skips redundant edits when only observedAt timestamp changes and telemetry matches", async () => {
    const dash = await service.createDashboard({
      guildId: GUILD_A,
      actorId: ADMIN_ID,
      name: "TimestampDedup",
      serverMappingId: "map-1",
      allowedRoleIds: [ROLE_ADMIN],
      channelMode: "existing_channel",
      existingChannelId: "ch-private",
    });

    const samplePayload = (offsetMs: number) => ({
      mapping: {
        id: "map-1",
        guildId: GUILD_A,
        panelConnectionId: "panel-1",
        panelName: "EU Panel",
        panelUrl: "https://panel.example.com",
        pterodactylServerId: "srv1",
        pterodactylUuid: "uuid-1",
        serverName: "Survival",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      details: {
        server: {
          identifier: "srv1",
          uuid: "uuid-1",
          name: "Survival",
          description: "",
          node: "eu-1",
          isOwner: true,
          permissions: ["*"],
          isSuspended: false,
          isInstalling: false,
          isTransferring: false,
          limits: { memory: 4096, swap: 0, disk: 10240, io: 500, cpu: 200, threads: null },
          featureLimits: { databases: 2, allocations: 2, backups: 3 },
          sftp: { ip: "127.0.0.1", port: 2022 },
        },
        resources: {
          currentState: "running",
          isSuspended: false,
          memoryBytes: 1024 * 1024 * 1024,
          cpuPercentage: 25,
          diskBytes: 2048 * 1024 * 1024,
          networkRxBytes: 1000,
          networkTxBytes: 2000,
          uptimeMs: 60_000,
          memoryLimitBytes: 4096 * 1024 * 1024,
          diskLimitBytes: 10240 * 1024 * 1024,
          isMemoryUnlimited: false,
          isDiskUnlimited: false,
          isCpuUnlimited: false,
        },
        resourcesUnavailableReason: null,
      },
      observedAt: new Date(Date.now() + offsetMs),
    });

    vi.spyOn(mockPowerService, "inspectServer")
      .mockResolvedValueOnce(samplePayload(0))
      .mockResolvedValueOnce(samplePayload(90_000));

    await service.refreshDashboard(GUILD_A, dash.id, { skipEditIfUnchanged: true });

    const msgObj = (
      fakeDiscord.channelMap.get("ch-private") as unknown as {
        _rawMsgs: Map<string, { edit: ReturnType<typeof vi.fn> }>;
      }
    )._rawMsgs.get(dash.messageId!)!;
    const editCallsBefore = (msgObj.edit as ReturnType<typeof vi.fn>).mock.calls.length;

    const refreshed = await service.refreshDashboard(GUILD_A, dash.id, {
      skipEditIfUnchanged: true,
    });
    expect(refreshed.edited).toBe(false);
    expect((msgObj.edit as ReturnType<typeof vi.fn>).mock.calls.length).toBe(editCallsBefore);
  });

  it("enforces USER DENY and Discord Administrator bypass checks and redacts on RBAC revocation (Phase 03.7)", async () => {
    const { DiscordAPIError: _ignored } = await import("discord.js");
    // Seed a member holding ROLE_VIEWER in guild.members.cache
    const viewerMember = {
      id: "denied-viewer-user",
      user: { bot: false },
      roles: { cache: new Map([[ROLE_VIEWER, { id: ROLE_VIEWER }]]) },
      permissions: { has: () => false },
    };
    const membersMap = new Map([["denied-viewer-user", viewerMember]]);
    (fakeDiscord.guild.members as unknown as { cache: unknown; fetch: unknown }).cache = membersMap;
    (fakeDiscord.guild.members as unknown as { fetch: unknown }).fetch = vi.fn(
      async (id: string) => membersMap.get(id) ?? null,
    );

    await authService.assignRole({
      guildId: GUILD_A,
      actorId: OWNER_ID,
      context: { guildId: GUILD_A, userId: OWNER_ID, roleIds: [], guildOwnerId: OWNER_ID },
      roleId: ROLE_VIEWER,
      level: "VIEWER",
    });

    const dash = await service.createDashboard({
      guildId: GUILD_A,
      actorId: ADMIN_ID,
      name: "StrictPrivacy",
      serverMappingId: "map-1",
      allowedRoleIds: [ROLE_VIEWER],
      channelMode: "existing_channel",
      existingChannelId: "ch-private",
    });
    expect(dash.status).toBe("ACTIVE");

    // Place an explicit USER DENY for denied-viewer-user (who holds ROLE_VIEWER in the channel)
    service.bindDomainEvents();
    await authService.setPermissionOverride({
      guildId: GUILD_A,
      actorId: OWNER_ID,
      context: { guildId: GUILD_A, userId: OWNER_ID, roleIds: [], guildOwnerId: OWNER_ID },
      targetType: "USER",
      targetId: "denied-viewer-user",
      action: PERMISSION_ACTIONS.SERVER_VIEW,
      effect: "DENY",
    });

    // Wait microtask / promise settlement for proactive event-driven redaction
    await new Promise((r) => setTimeout(r, 20));
    const afterDeny = await service.getDashboard(GUILD_A, dash.id);
    expect(afterDeny.status).toBe("UNAVAILABLE");
    expect(afterDeny.statusReason).toContain("denied-viewer-user");
    service.unbindDomainEvents();

    // Add a non-managed Discord Administrator role without PanelCord server.view -> safety check fails closed!
    const badAdminRoleId = "role-rogue-discord-admin";
    fakeDiscord.guild.roles.cache.set(badAdminRoleId, {
      id: badAdminRoleId,
      managed: false,
      permissions: { has: (p: bigint) => p === PermissionFlagsBits.Administrator },
    } as never);
    await authService.setPermissionOverride({
      guildId: GUILD_A,
      actorId: OWNER_ID,
      context: { guildId: GUILD_A, userId: OWNER_ID, roleIds: [], guildOwnerId: OWNER_ID },
      targetType: "ROLE",
      targetId: badAdminRoleId,
      action: PERMISSION_ACTIONS.SERVER_VIEW,
      effect: "DENY",
    });

    const safetyWithBypass = await service.validateChannelAndAudienceSafety({
      guild: fakeDiscord.guild as never,
      channel: fakeDiscord.channelMap.get("ch-private") as never,
      allowedRoleIds: [ROLE_ADMIN],
      serverMappingId: "map-1",
      allowServerSelection: false,
    });
    expect(safetyWithBypass.safe).toBe(false);
    if (!safetyWithBypass.safe) {
      expect(safetyWithBypass.reason).toContain("Discord Administrator");
    }
  });
});
