import { describe, it, expect, vi, afterEach } from "vitest";
import { createInMemoryRbacPrisma } from "./helpers/inMemoryRbacPrisma.js";
import { AuthorizationService } from "../src/services/authorizationService.js";
import { TelemetryCacheService } from "../src/services/telemetryCacheService.js";
import { NotificationDeliveryService } from "../src/services/notificationDeliveryService.js";
import { AlertService } from "../src/services/alertService.js";
import { DashboardService } from "../src/services/dashboardService.js";
import { MonitoringSchedulerService } from "../src/services/monitoringSchedulerService.js";
import { PterodactylRateLimitError } from "../src/services/pterodactyl/errors/index.js";
import type { NormalizedServerDetails } from "../src/services/pterodactyl/types/index.js";

function makeDetails(opts?: {
  name?: string;
  state?: string;
  cpu?: number;
  suspended?: boolean;
}): NormalizedServerDetails {
  return {
    server: {
      identifier: "srv1",
      uuid: "uuid-1",
      name: opts?.name ?? "Server",
      description: "",
      node: "node-1",
      isOwner: true,
      permissions: ["*"],
      isSuspended: opts?.suspended ?? false,
      isInstalling: false,
      isTransferring: false,
      limits: {
        memory: 2048,
        swap: 0,
        disk: 10240,
        io: 500,
        cpu: 100,
        threads: null,
      },
      featureLimits: { databases: 1, allocations: 1, backups: 1 },
      sftp: { ip: "127.0.0.1", port: 2022 },
    },
    resources: {
      currentState: opts?.state ?? "running",
      isSuspended: opts?.suspended ?? false,
      memoryBytes: 512 * 1024 * 1024,
      cpuPercentage: opts?.cpu ?? 15,
      diskBytes: 1024 * 1024 * 1024,
      networkRxBytes: 5000,
      networkTxBytes: 9000,
      uptimeMs: 60_000,
      memoryLimitBytes: 2048 * 1024 * 1024,
      diskLimitBytes: 10240 * 1024 * 1024,
      isMemoryUnlimited: false,
      isDiskUnlimited: false,
      isCpuUnlimited: false,
    },
    resourcesUnavailableReason: null,
  };
}

describe("MonitoringSchedulerService & Adaptive Engine Stress (Phase 03.7)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("adapts polling intervals by server state, interaction activity, 429 Retry-After, and recovery", async () => {
    const db = createInMemoryRbacPrisma();
    db.seedServerMapping({
      id: "map-1",
      guildId: "g1",
      panelConnectionId: "p1",
      serverName: "SMP",
    });
    await db.prisma.monitoringSubscription.upsert({
      where: { guildId_serverMappingId: { guildId: "g1", serverMappingId: "map-1" } },
      update: {},
      create: { guildId: "g1", serverMappingId: "map-1", enabled: true },
    });

    const telemetryCache = new TelemetryCacheService();
    const authService = new AuthorizationService({ prismaClient: db.prisma });
    const deliveryService = new NotificationDeliveryService({
      prismaClient: db.prisma,
      authService,
    });
    const alertService = new AlertService({ prismaClient: db.prisma, deliveryService });
    const dashboardService = new DashboardService({ prismaClient: db.prisma, authService });

    let mode: "starting" | "running" | "offline" | "suspended" | "rate_limit" = "starting";
    const metadataCalls: boolean[] = [];

    const scheduler = new MonitoringSchedulerService({
      prismaClient: db.prisma,
      telemetryCache,
      alertService,
      dashboardService,
      jitterFactor: 0,
      fetcher: async ({ fetchMetadata }) => {
        metadataCalls.push(fetchMetadata);
        if (mode === "rate_limit") {
          throw new PterodactylRateLimitError("Too Many Requests", { retryAfterSeconds: 90 });
        }
        return makeDetails({
          state: mode === "suspended" ? "offline" : mode,
          suspended: mode === "suspended",
        });
      },
    });

    await scheduler.syncTargets(1000);
    await scheduler.runTick(1000, true);
    expect(metadataCalls[0]).toBe(true);
    // starting -> 20s default
    expect(scheduler.getTargetSnapshot("map-1")?.nextPollAt).toBe(21_000);

    // running with recent interaction -> 30s default & cached metadata skipped (< 300s)
    mode = "running";
    scheduler.recordServerActivity("map-1", 20_000);
    await scheduler.runTick(21_000, true);
    expect(metadataCalls[1]).toBe(false);
    expect(scheduler.getTargetSnapshot("map-1")?.nextPollAt).toBe(51_000);

    // running without recent interaction (> 300s later) -> 60s idle & metadata refreshed (> 300s)
    await scheduler.runTick(400_000, true);
    expect(metadataCalls[2]).toBe(true);
    expect(scheduler.getTargetSnapshot("map-1")?.nextPollAt).toBe(460_000);

    // offline -> 120s
    mode = "offline";
    await scheduler.runTick(460_000, true);
    expect(scheduler.getTargetSnapshot("map-1")?.nextPollAt).toBe(580_000);

    // suspended -> 300s
    mode = "suspended";
    await scheduler.runTick(580_000, true);
    expect(scheduler.getTargetSnapshot("map-1")?.nextPollAt).toBe(880_000);

    // HTTP 429 Retry-After exceeding maxBackoffSec (e.g. 900s > 600s) MUST NOT be shortened!
    mode = "rate_limit";
    await scheduler.runTick(880_000, true);
    expect(scheduler.getTargetSnapshot("map-1")?.consecutiveFailures).toBe(1);
    expect(scheduler.getTargetSnapshot("map-1")?.nextPollAt).toBe(880_000 + 90_000);

    // Override fetcher to return Retry-After = 900s (> maxBackoffSec 600s) -> must wait full 900s
    const longScheduler = new MonitoringSchedulerService({
      prismaClient: db.prisma,
      telemetryCache,
      alertService,
      dashboardService,
      jitterFactor: 0,
      fetcher: async () => {
        throw new PterodactylRateLimitError("Too Many Requests", { retryAfterSeconds: 900 });
      },
    });
    await longScheduler.syncTargets(1000);
    await longScheduler.runTick(1000, true);
    expect(longScheduler.getTargetSnapshot("map-1")?.nextPollAt).toBe(1000 + 900_000);
    await longScheduler.stop();

    // Recovery resets failure count cleanly
    mode = "running";
    await scheduler.runTick(970_000, true);
    expect(scheduler.getTargetSnapshot("map-1")?.consecutiveFailures).toBe(0);

    await scheduler.stop();
  });

  it("deduplicates polling across dashboard + monitoring subscription and decouples dashboard edit cooldown", async () => {
    const db = createInMemoryRbacPrisma();
    db.seedServerMapping({
      id: "map-1",
      guildId: "g1",
      panelConnectionId: "p1",
      serverName: "Hub",
    });
    await db.prisma.guildMonitoringConfig.upsert({
      where: { guildId: "g1" },
      update: {},
      create: {
        guildId: "g1",
        defaultEnabled: true,
        activeRunningSec: 15,
        idleRunningSec: 20,
        dashboardEditSec: 45,
      },
    });
    const dash = await db.prisma.dashboard.create({
      data: {
        guildId: "g1",
        name: "hub-dash",
        channelId: "ch-1",
        messageId: "msg-1",
        createdChannel: false,
        serverMappingId: "map-1",
        allowedRoleIds: ["r1"],
        allowServerSelection: false,
        isPrivateChannel: true,
        status: "ACTIVE",
        createdBy: "u1",
      },
    });

    const telemetryCache = new TelemetryCacheService();
    const authService = new AuthorizationService({ prismaClient: db.prisma });
    const deliveryService = new NotificationDeliveryService({
      prismaClient: db.prisma,
      authService,
    });
    const alertService = new AlertService({ prismaClient: db.prisma, deliveryService });

    const refreshMock = vi.fn().mockResolvedValue({
      dashboard: dash,
      edited: true,
      recreatedMessage: false,
      redacted: false,
      coalesced: false,
      status: "ACTIVE",
    });
    const dashboardService = {
      refreshDashboard: refreshMock,
      revalidateGuildDashboards: vi.fn().mockResolvedValue(0),
    } as unknown as DashboardService;

    let apiFetches = 0;
    const scheduler = new MonitoringSchedulerService({
      prismaClient: db.prisma,
      telemetryCache,
      alertService,
      dashboardService,
      jitterFactor: 0,
      fetcher: async () => {
        apiFetches += 1;
        return makeDetails({ cpu: 10 + apiFetches });
      },
    });

    await scheduler.syncTargets(100_000);
    // T=100s: single poll serves BOTH subscription + dashboard -> 1 API fetch, triggers 1 dashboard edit
    await scheduler.runTick(100_000, true);
    expect(apiFetches).toBe(1);
    expect(refreshMock).toHaveBeenCalledTimes(1);

    // T=120s: 20s later (< 45s dashboardEditSec) -> polls telemetry once, skips dashboard edit on cooldown!
    await scheduler.runTick(120_000, true);
    expect(apiFetches).toBe(2);
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(scheduler.getStats().dashboardEditsSkippedCooldown).toBe(1);

    // T=150s: 50s after first edit (>= 45s dashboardEditSec) -> edits dashboard with cachedSnapshot!
    await scheduler.runTick(150_000, true);
    expect(apiFetches).toBe(3);
    expect(refreshMock).toHaveBeenCalledTimes(2);
    expect(refreshMock.mock.calls[1]?.[2]?.cachedSnapshot).toBeDefined();

    await scheduler.stop();
  });

  it("handles deterministic multi-guild/multi-panel stress without concurrency breaches, panel starvation, or leaks", async () => {
    vi.useFakeTimers();
    const db = createInMemoryRbacPrisma();

    // 6 guilds x 5 servers = 30 servers across 3 panels (panel-slow always times out / 429)
    const serverIds: string[] = [];
    for (let g = 1; g <= 6; g++) {
      const guildId = `guild-${g}`;
      await db.prisma.guildMonitoringConfig.upsert({
        where: { guildId },
        update: {},
        create: {
          guildId,
          defaultEnabled: true,
          activeRunningSec: 15,
          idleRunningSec: 20,
          startingStoppingSec: 10,
          offlineSec: 30,
          suspendedSec: 60,
          maxBackoffSec: 120,
        },
      });
      for (let s = 1; s <= 5; s++) {
        const id = `map-${g}-${s}`;
        const panelConnectionId = `panel-${((g + s) % 3) + 1}`; // spread across panel-1, panel-2, panel-3
        db.seedServerMapping({
          id,
          guildId,
          panelConnectionId,
          serverName: `Srv-${g}-${s}`,
        });
        serverIds.push(id);
      }
    }

    const telemetryCache = new TelemetryCacheService({ maxEntries: 50 });
    const authService = new AuthorizationService({ prismaClient: db.prisma });
    const deliveryService = new NotificationDeliveryService({
      prismaClient: db.prisma,
      authService,
    });
    const alertService = new AlertService({ prismaClient: db.prisma, deliveryService });
    const dashboardService = new DashboardService({ prismaClient: db.prisma, authService });

    const pollsByServer = new Map<string, number>();
    let currentConcurrent = 0;
    let maxObservedConcurrent = 0;
    const panelConcurrent = new Map<string, number>();
    const maxObservedPerPanel = new Map<string, number>();

    const scheduler = new MonitoringSchedulerService({
      prismaClient: db.prisma,
      telemetryCache,
      alertService,
      dashboardService,
      maxConcurrentPolls: 4,
      maxConcurrentPerPanel: 2,
      maxPendingQueue: 50,
      jitterFactor: 0.05,
      randomFn: () => 0.5, // deterministic 0 offset with jitterFactor active
      fetcher: async ({ panelConnectionId, serverMappingId }) => {
        currentConcurrent += 1;
        maxObservedConcurrent = Math.max(maxObservedConcurrent, currentConcurrent);
        const pCur = (panelConcurrent.get(panelConnectionId) ?? 0) + 1;
        panelConcurrent.set(panelConnectionId, pCur);
        maxObservedPerPanel.set(
          panelConnectionId,
          Math.max(maxObservedPerPanel.get(panelConnectionId) ?? 0, pCur),
        );

        await Promise.resolve();

        try {
          pollsByServer.set(serverMappingId, (pollsByServer.get(serverMappingId) ?? 0) + 1);
          if (panelConnectionId === "panel-1") {
            throw new PterodactylRateLimitError("Slow Panel 1 backed off", {
              retryAfterSeconds: 60,
            });
          }
          return makeDetails({ state: "running", cpu: 30 });
        } finally {
          currentConcurrent -= 1;
          panelConcurrent.set(
            panelConnectionId,
            Math.max(0, (panelConcurrent.get(panelConnectionId) ?? 1) - 1),
          );
        }
      },
    });

    await scheduler.syncTargets(0);
    expect(scheduler.getStats().monitoredTargets).toBe(30);

    // Step virtual time across 5 minutes in 5-second increments running scheduler ticks
    for (let now = 0; now <= 300_000; now += 5_000) {
      await scheduler.runTick(now, true);
    }

    const stats = scheduler.getStats();
    expect(stats.activePolls).toBe(0);
    expect(maxObservedConcurrent).toBeLessThanOrEqual(4);
    for (const pMax of maxObservedPerPanel.values()) {
      expect(pMax).toBeLessThanOrEqual(2);
    }
    // Every single one of the 30 servers got polled fairly (zero starvation)
    for (const id of serverIds) {
      expect(pollsByServer.get(id) ?? 0).toBeGreaterThanOrEqual(3);
    }
    // Unlink cleanup removes scheduler state & cache cleanly
    scheduler.removeTarget("map-1-1");
    expect(scheduler.getTargetSnapshot("map-1-1")).toBeNull();

    await scheduler.stop();
    expect(scheduler.isRunning()).toBe(false);
    expect(scheduler.getStats().monitoredTargets).toBe(0);
  });
});
