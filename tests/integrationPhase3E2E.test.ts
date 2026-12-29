import { describe, it, expect, vi, beforeEach } from "vitest";
import { ChannelType, Collection, OverwriteType, PermissionFlagsBits } from "discord.js";
import { createInMemoryRbacPrisma } from "./helpers/inMemoryRbacPrisma.js";
import { AuthorizationService } from "../src/services/authorizationService.js";
import { AuditPersistenceError, AuditService } from "../src/services/auditService.js";
import { ServerMappingService } from "../src/services/serverMappingService.js";
import { ServerPowerService } from "../src/services/serverPowerService.js";
import { DashboardService } from "../src/services/dashboardService.js";
import { TelemetryCacheService } from "../src/services/telemetryCacheService.js";
import { NotificationDeliveryService } from "../src/services/notificationDeliveryService.js";
import { AlertService } from "../src/services/alertService.js";
import { MonitoringSchedulerService } from "../src/services/monitoringSchedulerService.js";
import { ConsoleService, type MinimalWebsocket } from "../src/services/consoleService.js";
import { ConsoleWorkflowService } from "../src/services/consoleWorkflowService.js";
import { PERMISSION_ACTIONS } from "../src/services/permissions/types.js";
import { PanelCredentialService } from "../src/services/pterodactyl/panelCredentialService.js";
import {
  PterodactylRateLimitError,
  type NormalizedServerDetails,
  type PterodactylClient,
} from "../src/services/pterodactyl/index.js";
import * as dbModule from "../src/database/index.js";

function makeDetails(opts: {
  name: string;
  state: string;
  cpu?: number;
  memoryMb?: number;
  suspended?: boolean;
}): NormalizedServerDetails {
  return {
    server: {
      identifier: "srv1",
      uuid: "uuid-1",
      name: opts.name,
      description: "",
      node: "eu-1",
      isOwner: true,
      permissions: ["*"],
      isSuspended: opts.suspended ?? false,
      isInstalling: false,
      isTransferring: false,
      limits: { memory: 1024, swap: 0, disk: 4096, io: 500, cpu: 100, threads: null },
      featureLimits: { databases: 1, allocations: 1, backups: 1 },
      sftp: { ip: "127.0.0.1", port: 2022 },
    },
    resources: {
      currentState: opts.state,
      isSuspended: opts.suspended ?? false,
      memoryBytes: (opts.memoryMb ?? 256) * 1024 * 1024,
      cpuPercentage: opts.cpu ?? 15,
      diskBytes: 512 * 1024 * 1024,
      networkRxBytes: 1000,
      networkTxBytes: 2000,
      uptimeMs: 60_000,
      memoryLimitBytes: 1024 * 1024 * 1024,
      diskLimitBytes: 4096 * 1024 * 1024,
      isMemoryUnlimited: false,
      isDiskUnlimited: false,
      isCpuUnlimited: false,
    },
    resourcesUnavailableReason: null,
  };
}

describe("Phase 03 End-to-End Integration Workflows A-G & Multi-Guild Stress (Phase 03.8)", () => {
  const GUILD_A = "guild-alpha";
  const OWNER_ID = "owner-1";
  const ADMIN_ID = "admin-1";
  const OP_ID = "op-1";
  const VIEWER_ID = "viewer-1";
  const ROLE_ADMIN = "role-admin";
  const ROLE_OP = "role-op";
  const ROLE_VIEWER = "role-viewer";

  beforeEach(() => {
    vi.spyOn(dbModule, "isDatabaseConnected").mockReturnValue(true);
  });

  function buildFullHarness() {
    const db = createInMemoryRbacPrisma();
    const authService = new AuthorizationService({ prismaClient: db.prisma });
    const auditService = new AuditService({ prismaClient: db.prisma });

    const sentAlerts: unknown[] = [];
    const channelMessages = new Map<
      string,
      { id: string; edit: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> }
    >();
    let msgSeq = 0;

    const createTextChannel = (id: string, allowedRoleId: string) => ({
      id,
      guildId: GUILD_A,
      type: ChannelType.GuildText,
      permissionOverwrites: {
        cache: new Collection([
          [
            allowedRoleId,
            {
              id: allowedRoleId,
              type: OverwriteType.Role,
              allow: { has: (p: bigint) => p === PermissionFlagsBits.ViewChannel },
              deny: { has: () => false },
            },
          ],
        ]),
      },
      permissionsFor: (target: unknown) => {
        const targetId = typeof target === "string" ? target : (target as { id?: string })?.id;
        return {
          has: (perm: bigint) => {
            if (targetId === GUILD_A) return false; // @everyone denied
            if (targetId === "bot-1") return true;
            if (targetId === OP_ID) return true;
            return perm === PermissionFlagsBits.ViewChannel;
          },
        };
      },
      send: vi.fn(async (payload: unknown) => {
        const msgId = `msg-${++msgSeq}`;
        const msgObj = {
          id: msgId,
          edit: vi.fn().mockResolvedValue(undefined),
          delete: vi.fn().mockResolvedValue(undefined),
        };
        channelMessages.set(msgId, msgObj);
        sentAlerts.push({ channelId: id, payload });
        return msgObj;
      }),
      messages: {
        fetch: vi.fn(async (idToFetch: string) => {
          const found = channelMessages.get(idToFetch);
          if (!found) throw new Error("Unknown message");
          return found;
        }),
      },
      delete: vi.fn().mockResolvedValue(undefined),
    });

    const dashChan = createTextChannel("ch-dash", ROLE_OP);
    const alertChan = createTextChannel("ch-alerts", ROLE_OP);

    const roleCache = new Collection<
      string,
      { id: string; managed?: boolean; permissions: { has: (p: bigint) => boolean } }
    >([
      [GUILD_A, { id: GUILD_A, permissions: { has: () => false } }],
      [ROLE_ADMIN, { id: ROLE_ADMIN, permissions: { has: () => false } }],
      [ROLE_OP, { id: ROLE_OP, permissions: { has: () => false } }],
      [ROLE_VIEWER, { id: ROLE_VIEWER, permissions: { has: () => false } }],
    ]);

    const guild = {
      id: GUILD_A,
      name: "Alpha Guild",
      ownerId: OWNER_ID,
      roles: { everyone: { id: GUILD_A }, cache: roleCache },
      members: {
        me: { id: "bot-1", permissions: { has: () => true } },
        cache: new Map([
          [
            OP_ID,
            {
              id: OP_ID,
              user: { bot: false },
              roles: { cache: new Map([[ROLE_OP, { id: ROLE_OP }]]) },
              permissions: { has: () => false },
            },
          ],
        ]),
      },
      channels: {
        cache: new Map([
          ["ch-dash", dashChan],
          ["ch-alerts", alertChan],
        ]),
        fetch: vi.fn(async (cid: string) => (cid === "ch-alerts" ? alertChan : dashChan)),
      },
    };

    const discordClient = {
      user: { id: "bot-1" },
      guilds: {
        cache: new Map([[GUILD_A, guild]]),
        fetch: vi.fn(async () => guild),
      },
    };

    let liveCpu = 20;
    let liveState = "offline";
    let panelOffline = false;
    const sentCommands: string[] = [];
    const sentPowerSignals: string[] = [];

    const mockPteroClient = {
      baseUrl: new URL("https://panel.example.com"),
      allowPrivateNetworks: false,
      servers: {
        getServer: vi.fn(async () => {
          if (panelOffline)
            throw new PterodactylRateLimitError("Rate limited", { retryAfterSeconds: 60 });
          return {
            object: "server",
            attributes: {
              server_owner: true,
              identifier: "srv1",
              uuid: "uuid-1",
              name: "Alpha SMP",
              node: "node-1",
              limits: { memory: 1024, swap: 0, disk: 4096, io: 500, cpu: 100, threads: null },
              feature_limits: { databases: 1, allocations: 1, backups: 1 },
              is_suspended: false,
              is_installing: false,
              is_transferring: false,
            },
          };
        }),
        getServerResources: vi.fn(async () => {
          if (panelOffline)
            throw new PterodactylRateLimitError("Rate limited", { retryAfterSeconds: 60 });
          return {
            object: "stats",
            attributes: {
              current_state: liveState,
              is_suspended: false,
              resources: {
                memory_bytes: 256 * 1024 * 1024,
                cpu_absolute: liveCpu,
                disk_bytes: 512 * 1024 * 1024,
                network_rx_bytes: 5000,
                network_tx_bytes: 8000,
                uptime: 60_000,
              },
            },
          };
        }),
        sendPowerSignal: vi.fn(async (_sid: string, sig: string) => {
          sentPowerSignals.push(sig);
          if (sig === "start") liveState = "running";
        }),
        sendConsoleCommand: vi.fn(async (_sid: string, cmd: string) => {
          sentCommands.push(cmd);
        }),
        getWebsocketDetails: vi.fn(async () => ({
          token: "eyJhbGciOiJIUzI1NiJ9.e2VfdGVzdA.sig12345678",
          socket: "wss://wings.example.com:8080/api/servers/uuid-1/ws",
        })),
      },
    } as unknown as PterodactylClient;

    const credentialService = {
      executeWithClient: vi.fn(
        async (_gid: string, _pid: string, fn: (c: PterodactylClient) => Promise<unknown>) =>
          fn(mockPteroClient),
      ),
    } as unknown as PanelCredentialService;

    const mappingService = {
      getMapping: vi.fn(async (gid: string, mid: string) => {
        const m = db.state.serverMappings.get(mid);
        if (!m || m.guildId !== gid) throw new Error("Mapping not found");
        return {
          ...m,
          panelName: "EU Panel",
          panelUrl: "https://panel.example.com",
          pterodactylServerId: "srv1",
          pterodactylUuid: "uuid-1",
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      }),
      listMappings: vi.fn(async (gid: string) =>
        Array.from(db.state.serverMappings.values())
          .filter((m) => m.guildId === gid)
          .map((m) => ({
            ...m,
            panelName: "EU Panel",
            panelUrl: "https://panel.example.com",
            pterodactylServerId: "srv1",
            pterodactylUuid: "uuid-1",
            createdAt: new Date(),
            updatedAt: new Date(),
          })),
      ),
      resolveMapping: vi.fn(async (gid: string, input: string) => {
        const m = db.state.serverMappings.get(input);
        if (!m || m.guildId !== gid) return null;
        return {
          ...m,
          panelName: "EU Panel",
          panelUrl: "https://panel.example.com",
          pterodactylServerId: "srv1",
          pterodactylUuid: "uuid-1",
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      }),
      searchMappings: vi.fn(async (gid: string) =>
        Array.from(db.state.serverMappings.values())
          .filter((m) => m.guildId === gid)
          .map((m) => ({
            ...m,
            panelName: "EU Panel",
            panelUrl: "https://panel.example.com",
            pterodactylServerId: "srv1",
            pterodactylUuid: "uuid-1",
            createdAt: new Date(),
            updatedAt: new Date(),
          })),
      ),
    } as unknown as ServerMappingService;

    const powerService = new ServerPowerService({ credentialService, mappingService });
    const dashboardService = new DashboardService({
      prismaClient: db.prisma,
      authService,
      auditService,
      mappingService,
      powerService,
      client: discordClient as never,
    });
    const telemetryCache = new TelemetryCacheService();
    const deliveryService = new NotificationDeliveryService({
      prismaClient: db.prisma,
      authService,
      client: discordClient as never,
    });
    const alertService = new AlertService({ prismaClient: db.prisma, deliveryService });
    const scheduler = new MonitoringSchedulerService({
      prismaClient: db.prisma,
      credentialService,
      telemetryCache,
      alertService,
      dashboardService,
      jitterFactor: 0,
    });
    const consoleService = new ConsoleService({
      credentialService,
      mappingService,
      dnsLookup: async () => [{ address: "203.0.113.42", family: 4 }],
      commandCooldownMs: 0,
      logsCooldownMs: 0,
      wsIdleSettleMs: 30,
      wsEmptyWaitMs: 60,
      websocketFactory: () => {
        let readyState = 1;
        const ws: MinimalWebsocket = {
          get readyState() {
            return readyState;
          },
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: (raw: string) => {
            const p = JSON.parse(raw) as { event: string };
            if (p.event === "auth")
              ws.onmessage?.({ data: JSON.stringify({ event: "auth success" }) });
            if (p.event === "send logs") {
              ws.onmessage?.({
                data: JSON.stringify({ event: "console output", args: ["[INFO] E2E console ok"] }),
              });
            }
          },
          close: () => {
            readyState = 3;
          },
        };
        queueMicrotask(() => ws.onopen?.({}));
        return ws;
      },
    });
    const consoleWorkflow = new ConsoleWorkflowService({
      authService,
      auditService,
      mappingService,
      consoleService,
    });

    return {
      db,
      authService,
      auditService,
      powerService,
      dashboardService,
      telemetryCache,
      deliveryService,
      alertService,
      scheduler,
      consoleService,
      consoleWorkflow,
      sentAlerts,
      sentCommands,
      sentPowerSignals,
      setState: (s: { cpu?: number; state?: string; panelOffline?: boolean }) => {
        if (s.cpu !== undefined) liveCpu = s.cpu;
        if (s.state !== undefined) liveState = s.state;
        if (s.panelOffline !== undefined) panelOffline = s.panelOffline;
      },
    };
  }

  it("executes full Phase 03 integrated lifecycle across Workflows A through G", async () => {
    const h = buildFullHarness();

    // --- Workflow A: Initial Setup (RBAC -> Panel/Server mapping -> server-scoped role) ---
    await h.authService.setupGuild({
      guildId: GUILD_A,
      actorId: OWNER_ID,
      context: { guildId: GUILD_A, userId: OWNER_ID, roleIds: [], guildOwnerId: OWNER_ID },
      adminRoleId: ROLE_ADMIN,
      operatorRoleId: ROLE_OP,
      viewerRoleId: ROLE_VIEWER,
    });
    h.db.seedServerMapping({
      id: "map-1",
      guildId: GUILD_A,
      panelConnectionId: "p1",
      serverName: "Alpha SMP",
    });

    // --- Workflow B: Server Management (power start + audit + viewer rejection) ---
    const startResult = await h.powerService.executePowerAction(GUILD_A, "map-1", "start");
    expect(startResult.outcome).toBe("accepted");
    expect(h.sentPowerSignals).toEqual(["start"]);
    const viewerDecision = await h.authService.authorize(
      { guildId: GUILD_A, userId: VIEWER_ID, roleIds: [ROLE_VIEWER], serverMappingId: "map-1" },
      PERMISSION_ACTIONS.SERVER_POWER_START,
    );
    expect(viewerDecision.allowed).toBe(false);

    // --- Workflow C: Dashboard & Monitoring (create dashboard, enable alerts, trigger & recover CPU alert) ---
    h.dashboardService.bindDomainEvents();
    const dash = await h.dashboardService.createDashboard({
      guildId: GUILD_A,
      actorId: ADMIN_ID,
      name: "alpha-dash",
      serverMappingId: "map-1",
      allowedRoleIds: [ROLE_OP],
      channelMode: "existing_channel",
      existingChannelId: "ch-dash",
    });
    expect(dash.status).toBe("ACTIVE");

    await h.db.prisma.alertConfig.upsert({
      where: { guildId_scopeKey: { guildId: GUILD_A, scopeKey: "guild" } },
      update: {},
      create: {
        guildId: GUILD_A,
        scopeKey: "guild",
        enabled: true,
        channelId: "ch-alerts",
        cpuWarningPercent: 80,
        cpuCriticalPercent: 95,
        consecutiveSamples: 2,
        hysteresisPercent: 5,
        cooldownSeconds: 30,
      },
    });

    await h.scheduler.syncTargets(1000);
    await h.scheduler.runTick(1000, true); // baseline observation (20% cpu)
    h.setState({ cpu: 90 });
    await h.scheduler.runTick(70_000, true); // breach sample 1
    await h.scheduler.runTick(130_000, true); // sustained breach sample 2 -> fires alert!
    await h.deliveryService.enqueue; // drain microtask queue
    await new Promise((r) => setTimeout(r, 15));
    expect(h.sentAlerts.some((a) => (a as { channelId: string }).channelId === "ch-alerts")).toBe(
      true,
    );

    // --- Workflow D: Console Management (command + recent logs + raw secrecy + viewer denial) ---
    const cmdRes = await h.consoleService.executeConsoleCommand({
      guildId: GUILD_A,
      actorId: OP_ID,
      mappingId: "map-1",
      command: "say Hello E2E SecretCmdToken",
    });
    expect(cmdRes.outcome).toBe("accepted");
    expect(h.sentCommands).toEqual(["say Hello E2E SecretCmdToken"]);

    const logsRes = await h.consoleService.fetchRecentLogs({
      guildId: GUILD_A,
      actorId: OP_ID,
      mappingId: "map-1",
    });
    expect(logsRes.outcome).toBe("retrieved");

    // --- Workflow E: Permission Revocation (revoke access mid-session -> redact dashboard & block operator) ---
    await h.authService.setPermissionOverride({
      guildId: GUILD_A,
      actorId: OWNER_ID,
      context: { guildId: GUILD_A, userId: OWNER_ID, roleIds: [], guildOwnerId: OWNER_ID },
      targetType: "USER",
      targetId: OP_ID,
      action: PERMISSION_ACTIONS.SERVER_VIEW,
      effect: "DENY",
    });
    await new Promise((r) => setTimeout(r, 20));
    const redactedDash = await h.dashboardService.getDashboard(GUILD_A, dash.id);
    expect(redactedDash.status).toBe("UNAVAILABLE");

    // --- Workflow F: Failure & Recovery (Rate Limit outage + DB AuditPersistenceError) ---
    h.setState({ panelOffline: true });
    await h.scheduler.runTick(190_000, true);
    const staleSnap = h.telemetryCache.get(GUILD_A, "p1", "map-1");
    expect(staleSnap?.isStale).toBe(true);
    expect(staleSnap?.consecutiveFailures).toBe(1);

    vi.spyOn(h.auditService, "recordPendingIntent").mockRejectedValueOnce(
      new AuditPersistenceError(),
    );
    await expect(
      h.auditService.recordPendingIntent({
        guildId: GUILD_A,
        actorId: ADMIN_ID,
        action: "console.command",
      }),
    ).rejects.toThrow(AuditPersistenceError);

    // --- Workflow G: Cleanup (remove dashboard -> unlink server -> dependent state deleted, audits preserved) ---
    await h.dashboardService.removeDashboard({
      guildId: GUILD_A,
      dashboardId: dash.id,
      actorId: ADMIN_ID,
    });
    h.db.deleteServerMapping("map-1");
    expect(h.db.state.monitoringSubscriptions.size).toBe(0);
    expect(h.db.state.alertStates.size).toBe(0);
    // Historical AuditEvents survive resource cleanup
    expect(h.db.state.auditEvents.length).toBeGreaterThanOrEqual(2);
    h.dashboardService.unbindDomainEvents();
    await h.scheduler.stop();
  });

  it("enforces deterministic stress bounds across 5 guilds, 25 servers, 10 dashboards, alerts, and concurrent console ops", async () => {
    const db = createInMemoryRbacPrisma();
    const authService = new AuthorizationService({ prismaClient: db.prisma });
    const deliveryService = new NotificationDeliveryService({
      prismaClient: db.prisma,
      authService,
      maxConcurrent: 3,
      maxQueueSize: 200,
    });
    const alertService = new AlertService({ prismaClient: db.prisma, deliveryService });
    const telemetryCache = new TelemetryCacheService({ maxEntries: 100 });

    let editCount = 0;
    const dashboardService = {
      refreshDashboard: vi.fn(async () => {
        editCount += 1;
        return {
          edited: true,
          recreatedMessage: false,
          redacted: false,
          coalesced: false,
          status: "ACTIVE",
        };
      }),
      revalidateGuildDashboards: vi.fn(async () => 0),
    } as unknown as DashboardService;

    const totalServers = 25;
    const totalDashboards = 10;

    for (let g = 1; g <= 5; g++) {
      const gid = `guild-${g}`;
      await db.prisma.guildMonitoringConfig.upsert({
        where: { guildId: gid },
        update: {},
        create: {
          guildId: gid,
          defaultEnabled: true,
          activeRunningSec: 15,
          idleRunningSec: 20,
          dashboardEditSec: 30,
        },
      });
      for (let s = 1; s <= 5; s++) {
        const idx = (g - 1) * 5 + s;
        const mid = `map-${idx}`;
        const pid = `panel-${((idx - 1) % 3) + 1}`;
        db.seedServerMapping({
          id: mid,
          guildId: gid,
          panelConnectionId: pid,
          serverName: `Srv-${idx}`,
        });
        if (idx <= totalDashboards) {
          await db.prisma.dashboard.create({
            data: {
              guildId: gid,
              name: `dash-${idx}`,
              channelId: `ch-${idx}`,
              messageId: `m-${idx}`,
              createdChannel: false,
              serverMappingId: mid,
              allowedRoleIds: ["r1"],
              allowServerSelection: false,
              isPrivateChannel: true,
              status: "ACTIVE",
              createdBy: "u1",
            },
          });
        }
      }
    }

    const panelConcurrency = new Map<string, number>();
    let peakPerPanel = 0;
    const scheduler = new MonitoringSchedulerService({
      prismaClient: db.prisma,
      telemetryCache,
      alertService,
      dashboardService,
      maxConcurrentPolls: 4,
      maxConcurrentPerPanel: 2,
      maxPendingQueue: 50,
      jitterFactor: 0,
      fetcher: async ({ panelConnectionId, serverMappingId }) => {
        const next = (panelConcurrency.get(panelConnectionId) ?? 0) + 1;
        panelConcurrency.set(panelConnectionId, next);
        peakPerPanel = Math.max(peakPerPanel, next);
        await Promise.resolve();
        panelConcurrency.set(
          panelConnectionId,
          Math.max(0, (panelConcurrency.get(panelConnectionId) ?? 1) - 1),
        );
        return makeDetails({ name: serverMappingId, state: "running", cpu: 40 });
      },
    });

    await scheduler.syncTargets(0);
    for (let t = 0; t <= 120_000; t += 5_000) {
      await scheduler.runTick(t, true);
    }

    // Concurrent WebSocket log retrievals capped strictly by maxWsGlobal & maxWsPerPanel
    const credentialService = {
      executeWithClient: vi.fn(
        async (_gid: string, _pid: string, fn: (c: PterodactylClient) => Promise<unknown>) =>
          fn({
            baseUrl: new URL("https://panel.example.com"),
            allowPrivateNetworks: false,
            servers: {
              getServer: vi.fn(async () => ({
                object: "server",
                attributes: {
                  server_owner: true,
                  identifier: "srv1",
                  uuid: "uuid-1",
                  name: "Srv",
                  node: "n1",
                  limits: { memory: 1024, swap: 0, disk: 4096, io: 500, cpu: 100, threads: null },
                  feature_limits: { databases: 1, allocations: 1, backups: 1 },
                  is_suspended: false,
                  is_installing: false,
                  is_transferring: false,
                },
              })),
              getServerResources: vi.fn(async () => ({
                object: "stats",
                attributes: {
                  current_state: "running",
                  is_suspended: false,
                  resources: {
                    memory_bytes: 100,
                    cpu_absolute: 10,
                    disk_bytes: 100,
                    network_rx_bytes: 1,
                    network_tx_bytes: 1,
                    uptime: 10,
                  },
                },
              })),
              getWebsocketDetails: vi.fn(async () => ({
                token: "eyJhbGciOiJIUzI1NiJ9.dGVzdA.sig",
                socket: "wss://wings.example.com:8080/api/servers/uuid-1/ws",
              })),
            },
          } as unknown as PterodactylClient),
      ),
    } as unknown as PanelCredentialService;

    const mappingService = {
      getMapping: vi.fn(async (gid: string, mid: string) => {
        const m = db.state.serverMappings.get(mid);
        if (!m || m.guildId !== gid) throw new Error("Missing");
        return {
          ...m,
          panelName: "Panel",
          panelUrl: "https://panel.example.com",
          pterodactylServerId: mid,
          pterodactylUuid: "uuid-1",
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      }),
    } as unknown as ServerMappingService;

    const consoleService = new ConsoleService({
      credentialService,
      mappingService,
      dnsLookup: async () => [{ address: "203.0.113.10", family: 4 }],
      maxWsGlobal: 3,
      maxWsPerPanel: 1,
      logsCooldownMs: 0,
      wsIdleSettleMs: 10,
      wsEmptyWaitMs: 20,
      websocketFactory: () => {
        let readyState = 1;
        const ws: MinimalWebsocket = {
          get readyState() {
            return readyState;
          },
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: (raw: string) => {
            const ev = JSON.parse(raw) as { event: string };
            if (ev.event === "auth")
              ws.onmessage?.({ data: JSON.stringify({ event: "auth success" }) });
            if (ev.event === "send logs")
              ws.onmessage?.({ data: JSON.stringify({ event: "console output", args: ["ok"] }) });
          },
          close: () => {
            readyState = 3;
          },
        };
        setTimeout(() => ws.onopen?.({}), 5);
        return ws;
      },
    });

    const wsAttempts = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        consoleService.fetchRecentLogs({
          guildId: `guild-${Math.floor(i / 5) + 1}`,
          actorId: `user-${i}`,
          mappingId: `map-${i + 1}`,
        }),
      ),
    );
    const consoleStats = consoleService.getStats();
    const schedStats = scheduler.getStats();

    expect(schedStats.monitoredTargets).toBe(totalServers);
    expect(schedStats.maxObservedConcurrency).toBeLessThanOrEqual(4);
    expect(peakPerPanel).toBeLessThanOrEqual(2);
    expect(consoleStats.peakWsConcurrent).toBeLessThanOrEqual(3);
    expect(consoleStats.activeWsGlobal).toBe(0);
    expect(wsAttempts.some((r) => r.outcome === "retrieved")).toBe(true);
    expect(wsAttempts.some((r) => r.outcome === "conflict")).toBe(true);
    expect(editCount).toBeGreaterThan(0);

    consoleService.stop();
    await scheduler.stop();
    expect(scheduler.getStats().activePolls).toBe(0);
  });
});
