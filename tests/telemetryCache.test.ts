import { describe, it, expect } from "vitest";
import { TelemetryCacheService } from "../src/services/telemetryCacheService.js";
import type { NormalizedServerDetails } from "../src/services/pterodactyl/types/index.js";

function makeDetails(overrides?: {
  state?: string;
  cpuPercentage?: number;
  rx?: number;
  tx?: number;
  uptimeMs?: number;
  missingRx?: boolean;
  isSuspended?: boolean;
  resourcesNull?: boolean;
  reason?: string | null;
}): NormalizedServerDetails {
  const resourcesNull = overrides?.resourcesNull ?? false;
  return {
    server: {
      identifier: "srv1",
      uuid: "uuid-1",
      name: "Survival SMP",
      description: "",
      node: "node-1",
      isOwner: true,
      permissions: ["*"],
      isSuspended: overrides?.isSuspended ?? false,
      isInstalling: false,
      isTransferring: false,
      limits: {
        memory: 4096,
        swap: 0,
        disk: 10240,
        io: 500,
        cpu: 200,
        threads: null,
      },
      featureLimits: { databases: 2, allocations: 2, backups: 3 },
      sftp: { ip: "127.0.0.1", port: 2022 },
    },
    resources: resourcesNull
      ? null
      : {
          currentState: overrides?.state ?? "running",
          isSuspended: overrides?.isSuspended ?? false,
          memoryBytes: 1024 * 1024 * 1024,
          cpuPercentage: overrides?.cpuPercentage ?? 25,
          diskBytes: 2048 * 1024 * 1024,
          networkRxBytes: overrides?.rx ?? 10_000,
          networkTxBytes: overrides?.tx ?? 20_000,
          uptimeMs: overrides?.uptimeMs ?? 60_000,
          ...(overrides?.missingRx ? { missingMetrics: { networkRx: true } } : {}),
          memoryLimitBytes: 4096 * 1024 * 1024,
          diskLimitBytes: 10240 * 1024 * 1024,
          isMemoryUnlimited: false,
          isDiskUnlimited: false,
          isCpuUnlimited: false,
        },
    resourcesUnavailableReason: overrides?.reason ?? null,
  };
}

describe("TelemetryCacheService (Phase 03.7)", () => {
  it("isolates cached telemetry strictly by guildId and panelConnectionId", () => {
    const cache = new TelemetryCacheService({ maxEntries: 50 });
    const now = new Date("2026-12-30T00:00:00Z");

    cache.recordSuccess({
      guildId: "guild-a",
      panelConnectionId: "panel-1",
      serverMappingId: "map-1",
      details: makeDetails({ cpuPercentage: 42 }),
      observedAt: now,
    });

    expect(cache.get("guild-a", "panel-1", "map-1")?.details?.resources?.cpuPercentage).toBe(42);
    expect(cache.get("guild-b", "panel-1", "map-1")).toBeNull();
    expect(cache.get("guild-a", "panel-2", "map-1")).toBeNull();
  });

  it("calculates network rates from valid consecutive deltas and rejects counter resets or missing metrics", () => {
    const cache = new TelemetryCacheService();
    const t0 = new Date("2026-12-30T00:00:00Z");
    const t1 = new Date("2026-12-30T00:00:10Z");
    const t2 = new Date("2026-12-30T00:00:20Z");
    const t3 = new Date("2026-12-30T00:00:30Z");

    const s0 = cache.recordSuccess({
      guildId: "g1",
      panelConnectionId: "p1",
      serverMappingId: "m1",
      details: makeDetails({ rx: 10_000, tx: 20_000, uptimeMs: 10_000 }),
      observedAt: t0,
    });
    expect(s0.netRxRateBps).toBeNull();
    expect(s0.netTxRateBps).toBeNull();

    // 10s elapsed -> +50_000 RX bytes = 5000 B/s; +100_000 TX bytes = 10000 B/s
    const s1 = cache.recordSuccess({
      guildId: "g1",
      panelConnectionId: "p1",
      serverMappingId: "m1",
      details: makeDetails({ rx: 60_000, tx: 120_000, uptimeMs: 20_000 }),
      observedAt: t1,
    });
    expect(s1.netRxRateBps).toBe(5000);
    expect(s1.netTxRateBps).toBe(10000);

    // Container restart / counter reset (rx dropped & uptime reset to 1_000) -> must return null
    const s2 = cache.recordSuccess({
      guildId: "g1",
      panelConnectionId: "p1",
      serverMappingId: "m1",
      details: makeDetails({ rx: 5_000, tx: 8_000, uptimeMs: 1_000 }),
      observedAt: t2,
    });
    expect(s2.netRxRateBps).toBeNull();
    expect(s2.netTxRateBps).toBeNull();

    // Missing RX metric -> RX rate null while valid TX delta computes normally
    const s3 = cache.recordSuccess({
      guildId: "g1",
      panelConnectionId: "p1",
      serverMappingId: "m1",
      details: makeDetails({ rx: 0, tx: 18_000, uptimeMs: 11_000, missingRx: true }),
      observedAt: t3,
    });
    expect(s3.netRxRateBps).toBeNull();
    expect(s3.netTxRateBps).toBe(1000);
  });

  it("preserves last-known valid telemetry marked stale during failures and recovers cleanly", () => {
    const cache = new TelemetryCacheService();
    const t0 = new Date("2026-12-30T00:00:00Z");
    const t1 = new Date("2026-12-30T00:01:00Z");
    const t2 = new Date("2026-12-30T00:02:00Z");

    cache.recordSuccess({
      guildId: "g1",
      panelConnectionId: "p1",
      serverMappingId: "m1",
      details: makeDetails({ cpuPercentage: 55 }),
      observedAt: t0,
    });

    const failed = cache.recordFailure({
      guildId: "g1",
      panelConnectionId: "p1",
      serverMappingId: "m1",
      observedAt: t1,
      reason: "Panel timeout",
    });

    expect(failed.isStale).toBe(true);
    expect(failed.consecutiveFailures).toBe(1);
    expect(failed.lastSuccessAt).toEqual(t0);
    expect(failed.details?.resources?.cpuPercentage).toBe(55);
    expect(failed.netRxRateBps).toBeNull();

    const recovered = cache.recordSuccess({
      guildId: "g1",
      panelConnectionId: "p1",
      serverMappingId: "m1",
      details: makeDetails({ cpuPercentage: 30, rx: 1000, tx: 1000 }),
      observedAt: t2,
    });

    expect(recovered.isStale).toBe(false);
    expect(recovered.consecutiveFailures).toBe(0);
    expect(recovered.lastSuccessAt).toEqual(t2);
    expect(recovered.details?.resources?.cpuPercentage).toBe(30);
    // Outage resets baseline so recovery does not produce artificial rate spike
    expect(recovered.netRxRateBps).toBeNull();
  });

  it("enforces bounded LRU eviction and mapping/panel/guild deletion", () => {
    const cache = new TelemetryCacheService({ maxEntries: 10 });
    const now = new Date();

    for (let i = 1; i <= 15; i++) {
      cache.recordSuccess({
        guildId: i <= 12 ? "g1" : "g2",
        panelConnectionId: i % 2 === 0 ? "p-even" : "p-odd",
        serverMappingId: `m-${i}`,
        details: makeDetails(),
        observedAt: now,
      });
    }

    expect(cache.getStats().size).toBe(10);
    expect(cache.get("g1", "p-odd", "m-1")).toBeNull();
    expect(cache.get("g2", "p-odd", "m-15")).not.toBeNull();

    cache.deleteByPanel("p-even");
    expect(cache.getStats().size).toBeLessThan(10);

    cache.deleteByGuild("g2");
    expect(cache.get("g2", "p-odd", "m-15")).toBeNull();
  });
});
