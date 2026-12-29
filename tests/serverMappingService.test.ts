import { describe, expect, it, vi, beforeEach } from "vitest";
import crypto from "node:crypto";
import {
  ServerMappingService,
  formatServerChoiceLabel,
} from "../src/services/serverMappingService.js";
import {
  PanelConnectionNotFoundError,
  ServerMappingNotFoundError,
  AmbiguousServerMappingError,
} from "../src/services/pterodactyl/errors/index.js";
import type { PrismaClient } from "../src/database/generated/client.ts";

interface DbPanelConnection {
  id: string;
  guildId: string;
  name: string;
  panelUrl: string;
  encryptedApiKey: string;
  encryptionIv: string;
  encryptionAuthTag: string;
  encryptionKeyVersion: number;
  createdAt: Date;
  updatedAt: Date;
}

interface DbServerMapping {
  id: string;
  guildId: string;
  panelConnectionId: string;
  pterodactylServerId: string;
  pterodactylUuid: string;
  serverName: string;
  createdAt: Date;
  updatedAt: Date;
}

describe("ServerMappingService (Phase 03.3)", () => {
  const GUILD_A = "111111111111111111";
  const GUILD_B = "222222222222222222";
  const PANEL_A1 = "panel-a1-uuid";
  const PANEL_A2 = "panel-a2-uuid";
  const PANEL_B1 = "panel-b1-uuid";

  let panels: Map<string, DbPanelConnection>;
  let mappings: Map<string, DbServerMapping>;
  let mockPrisma: PrismaClient;
  let service: ServerMappingService;

  beforeEach(() => {
    vi.restoreAllMocks();
    panels = new Map<string, DbPanelConnection>();
    mappings = new Map<string, DbServerMapping>();

    const now = new Date();
    panels.set(PANEL_A1, {
      id: PANEL_A1,
      guildId: GUILD_A,
      name: "EU-Panel",
      panelUrl: "https://eu.panel.example.com",
      encryptedApiKey: "secret-cipher-a1",
      encryptionIv: "iv-a1",
      encryptionAuthTag: "tag-a1",
      encryptionKeyVersion: 1,
      createdAt: now,
      updatedAt: now,
    });
    panels.set(PANEL_A2, {
      id: PANEL_A2,
      guildId: GUILD_A,
      name: "US-Panel",
      panelUrl: "https://us.panel.example.com",
      encryptedApiKey: "secret-cipher-a2",
      encryptionIv: "iv-a2",
      encryptionAuthTag: "tag-a2",
      encryptionKeyVersion: 1,
      createdAt: now,
      updatedAt: now,
    });
    panels.set(PANEL_B1, {
      id: PANEL_B1,
      guildId: GUILD_B,
      name: "OtherGuild-Panel",
      panelUrl: "https://other.panel.example.com",
      encryptedApiKey: "secret-cipher-b1",
      encryptionIv: "iv-b1",
      encryptionAuthTag: "tag-b1",
      encryptionKeyVersion: 1,
      createdAt: now,
      updatedAt: now,
    });

    const projectPanel = (
      panel: DbPanelConnection | undefined,
      select?: Record<string, boolean>,
    ) => {
      if (!panel) return undefined;
      if (!select) return { ...panel };
      const projected: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(select)) {
        if (v) projected[k] = panel[k as keyof DbPanelConnection];
      }
      return projected;
    };

    mockPrisma = {
      panelConnection: {
        findFirst: vi.fn().mockImplementation(async ({ where, select }) => {
          for (const p of panels.values()) {
            if (where.id && p.id !== where.id) continue;
            if (where.guildId && p.guildId !== where.guildId) continue;
            return projectPanel(p, select);
          }
          return null;
        }),
        delete: vi.fn().mockImplementation(async ({ where }) => {
          const panel = panels.get(where.id);
          if (!panel) throw new Error("Not found");
          panels.delete(where.id);
          // Simulate FK onDelete: Cascade
          for (const [mId, m] of mappings.entries()) {
            if (m.panelConnectionId === where.id) {
              mappings.delete(mId);
            }
          }
          return panel;
        }),
      },
      serverMapping: {
        findMany: vi.fn().mockImplementation(async ({ where, include, select }) => {
          const results: Record<string, unknown>[] = [];
          for (const m of mappings.values()) {
            if (where?.guildId && m.guildId !== where.guildId) continue;
            if (where?.panelConnectionId && m.panelConnectionId !== where.panelConnectionId) {
              continue;
            }
            if (select) {
              const row: Record<string, unknown> = {};
              for (const [k, v] of Object.entries(select)) {
                if (v) row[k] = m[k as keyof DbServerMapping];
              }
              results.push(row);
            } else {
              const row: Record<string, unknown> = { ...m };
              if (include?.panelConnection) {
                row.panelConnection = projectPanel(
                  panels.get(m.panelConnectionId),
                  include.panelConnection.select,
                );
              }
              results.push(row);
            }
          }
          return results.sort((a, b) =>
            String(a.serverName ?? "").localeCompare(String(b.serverName ?? "")),
          );
        }),
        findFirst: vi.fn().mockImplementation(async ({ where, include }) => {
          for (const m of mappings.values()) {
            if (where.id && m.id !== where.id) continue;
            if (where.guildId && m.guildId !== where.guildId) continue;
            if (where.panelConnectionId && m.panelConnectionId !== where.panelConnectionId) {
              continue;
            }
            const row: Record<string, unknown> = { ...m };
            if (include?.panelConnection) {
              row.panelConnection = projectPanel(
                panels.get(m.panelConnectionId),
                include.panelConnection.select,
              );
            }
            return row;
          }
          return null;
        }),
        create: vi.fn().mockImplementation(async ({ data }) => {
          // Enforce composite FK (panel_connection_id, guild_id) -> panel_connections(id, guild_id)
          const parent = panels.get(data.panelConnectionId);
          if (!parent || parent.guildId !== data.guildId) {
            const err = new Error(
              "Foreign key constraint failed on (panel_connection_id, guild_id)",
            );
            (err as unknown as { code: string }).code = "P2003";
            throw err;
          }

          for (const existing of mappings.values()) {
            if (
              existing.panelConnectionId === data.panelConnectionId &&
              (existing.pterodactylServerId === data.pterodactylServerId ||
                existing.pterodactylUuid === data.pterodactylUuid)
            ) {
              const err = new Error("Unique constraint failed");
              (err as unknown as { code: string }).code = "P2002";
              throw err;
            }
          }
          const ts = new Date();
          const record: DbServerMapping = {
            id: crypto.randomUUID(),
            guildId: data.guildId,
            panelConnectionId: data.panelConnectionId,
            pterodactylServerId: data.pterodactylServerId,
            pterodactylUuid: data.pterodactylUuid,
            serverName: data.serverName,
            createdAt: ts,
            updatedAt: ts,
          };
          mappings.set(record.id, record);
          return { ...record };
        }),
        deleteMany: vi.fn().mockImplementation(async ({ where }) => {
          let count = 0;
          for (const [id, m] of mappings.entries()) {
            if (where.id && m.id !== where.id) continue;
            if (where.guildId && m.guildId !== where.guildId) continue;
            mappings.delete(id);
            count++;
          }
          return { count };
        }),
        count: vi.fn().mockImplementation(async ({ where }) => {
          let count = 0;
          for (const m of mappings.values()) {
            if (where?.guildId && m.guildId !== where.guildId) continue;
            if (where?.panelConnectionId && m.panelConnectionId !== where.panelConnectionId) {
              continue;
            }
            count++;
          }
          return count;
        }),
      },
    } as unknown as PrismaClient;

    service = new ServerMappingService({ prismaClient: mockPrisma });
  });

  it("links servers, skips duplicates, and handles invalid items without exposing panel secrets", async () => {
    const res1 = await service.linkServers(GUILD_A, PANEL_A1, [
      { identifier: "srv1", uuid: "uuid-1", name: "Survival" },
      { identifier: "srv2", uuid: "uuid-2", name: "Creative" },
      { identifier: "", uuid: "uuid-bad", name: "Broken" },
    ]);

    expect(res1.linked).toHaveLength(2);
    expect(res1.skipped).toHaveLength(0);
    expect(res1.failed).toHaveLength(1);

    // Ensure no encrypted credential fields leak into serialized mapping objects
    const serialized = JSON.stringify(res1.linked);
    expect(serialized).not.toContain("secret-cipher");
    expect(serialized).not.toContain("encryptionIv");
    expect(serialized).not.toContain("encryptionAuthTag");

    // Linking again skips existing ones
    const res2 = await service.linkServers(GUILD_A, PANEL_A1, [
      { identifier: "srv1", uuid: "uuid-1", name: "Survival" },
      { identifier: "srv3", uuid: "uuid-3", name: "Skyblock" },
    ]);
    expect(res2.linked).toHaveLength(1);
    expect(res2.skipped).toHaveLength(1);
    expect(res2.skipped[0]!.pterodactylServerId).toBe("srv1");
  });

  it("handles concurrent duplicate insertion race (P2002) safely as skipped", async () => {
    const createMock = mockPrisma.serverMapping.create as unknown as ReturnType<typeof vi.fn>;
    createMock.mockImplementationOnce(async () => {
      // Simulate concurrent transaction committing srv_race right before our insert
      const now = new Date();
      mappings.set("concurrent-id", {
        id: "concurrent-id",
        guildId: GUILD_A,
        panelConnectionId: PANEL_A1,
        pterodactylServerId: "srv_race",
        pterodactylUuid: "uuid-race",
        serverName: "RaceServer",
        createdAt: now,
        updatedAt: now,
      });
      const err = new Error("Unique constraint violation");
      (err as unknown as { code: string }).code = "P2002";
      throw err;
    });

    const res = await service.linkServers(GUILD_A, PANEL_A1, [
      { identifier: "srv_race", uuid: "uuid-race", name: "RaceServer" },
    ]);

    expect(res.linked).toHaveLength(0);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0]!.reason).toContain("concurrent");
  });

  it("rejects cross-guild and cross-panel mapping attempts", async () => {
    // Guild B attempting to link against Guild A's panel
    await expect(
      service.linkServers(GUILD_B, PANEL_A1, [
        { identifier: "srv1", uuid: "uuid-1", name: "Hijack" },
      ]),
    ).rejects.toThrow(PanelConnectionNotFoundError);

    // Guild A creates a mapping
    const { linked } = await service.linkServers(GUILD_A, PANEL_A1, [
      { identifier: "srv1", uuid: "uuid-1", name: "GuildAServer" },
    ]);
    const mappingId = linked[0]!.id;

    // Guild B cannot read, list, search, resolve, or unlink Guild A's mapping
    await expect(service.getMapping(GUILD_B, mappingId)).rejects.toThrow(
      ServerMappingNotFoundError,
    );
    expect(await service.listMappings(GUILD_B)).toHaveLength(0);
    expect(await service.searchMappings(GUILD_B, "GuildA")).toHaveLength(0);
    await expect(service.resolveMapping(GUILD_B, mappingId)).rejects.toThrow(
      ServerMappingNotFoundError,
    );
    await expect(service.unlinkMapping(GUILD_B, mappingId)).rejects.toThrow(
      ServerMappingNotFoundError,
    );

    // Guild A's mapping remains intact
    expect(await service.getMapping(GUILD_A, mappingId)).toMatchObject({
      serverName: "GuildAServer",
    });
  });

  it("supports multiple panels per guild, filtering, and disambiguating identical server names", async () => {
    await service.linkServers(GUILD_A, PANEL_A1, [
      { identifier: "eu01", uuid: "uuid-eu01", name: "Survival" },
      { identifier: "eu02", uuid: "uuid-eu02", name: "Lobby" },
    ]);
    await service.linkServers(GUILD_A, PANEL_A2, [
      { identifier: "us01", uuid: "uuid-us01", name: "Survival" },
    ]);

    const all = await service.listMappings(GUILD_A);
    expect(all).toHaveLength(3);

    const euOnly = await service.listMappings(GUILD_A, { panelConnectionId: PANEL_A1 });
    expect(euOnly).toHaveLength(2);
    expect(euOnly.every((m) => m.panelName === "EU-Panel")).toBe(true);

    // Querying "Survival" by name throws AmbiguousServerMappingError with both candidates
    await expect(service.resolveMapping(GUILD_A, "Survival")).rejects.toThrow(
      AmbiguousServerMappingError,
    );

    // Resolving by stable mapping ID or identifier succeeds unambiguously
    const usSurvival = all.find((m) => m.pterodactylServerId === "us01")!;
    expect(await service.resolveMapping(GUILD_A, usSurvival.id)).toMatchObject({
      id: usSurvival.id,
      panelName: "US-Panel",
    });
    expect(await service.resolveMapping(GUILD_A, "us01")).toMatchObject({
      id: usSurvival.id,
    });

    // Disambiguated choice label contains name, short ID, and panel name
    expect(formatServerChoiceLabel(usSurvival)).toBe("Survival [us01] • US-Panel");
  });

  it("unlinks safely, handles repeated unlink, and cleans up on panel disconnect without affecting other panels", async () => {
    const { linked: euLinked } = await service.linkServers(GUILD_A, PANEL_A1, [
      { identifier: "eu01", uuid: "uuid-eu01", name: "EU-One" },
      { identifier: "eu02", uuid: "uuid-eu02", name: "EU-Two" },
    ]);
    await service.linkServers(GUILD_A, PANEL_A2, [
      { identifier: "us01", uuid: "uuid-us01", name: "US-One" },
    ]);

    const counts = await service.countMappingsByPanel(GUILD_A);
    expect(counts.get(PANEL_A1)).toBe(2);
    expect(counts.get(PANEL_A2)).toBe(1);

    // Explicit unlink
    const removed = await service.unlinkMapping(GUILD_A, euLinked[0]!.id);
    expect(removed.pterodactylServerId).toBe("eu01");

    // Repeated unlink fails safely
    await expect(service.unlinkMapping(GUILD_A, euLinked[0]!.id)).rejects.toThrow(
      ServerMappingNotFoundError,
    );

    // Simulating panel disconnection cascades only to PANEL_A1's remaining mappings
    await mockPrisma.panelConnection.delete({ where: { id: PANEL_A1 } });

    const remaining = await service.listMappings(GUILD_A);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.panelConnectionId).toBe(PANEL_A2);
  });

  it("distinguishes UUID P2002 conflict from concurrent same-server duplicate without masking", async () => {
    const createMock = mockPrisma.serverMapping.create as unknown as ReturnType<typeof vi.fn>;
    createMock.mockImplementationOnce(async () => {
      const err = new Error("Unique constraint failed on pterodactyl_uuid");
      (err as unknown as { code: string }).code = "P2002";
      throw err;
    });
    vi.mocked(mockPrisma.serverMapping.findFirst).mockResolvedValueOnce(null);

    const res = await service.linkServers(GUILD_A, PANEL_A1, [
      { identifier: "srv_new_id", uuid: "uuid-collision", name: "CollidingServer" },
    ]);

    expect(res.linked).toHaveLength(0);
    expect(res.skipped).toHaveLength(0);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0]!.reason).toContain("Unique constraint conflict");
  });

  it("throws PanelConnectionNotFoundError cleanly when panel is concurrently deleted mid-link (P2003)", async () => {
    const createMock = mockPrisma.serverMapping.create as unknown as ReturnType<typeof vi.fn>;
    createMock.mockImplementationOnce(async () => {
      const err = new Error("Foreign key constraint failed");
      (err as unknown as { code: string }).code = "P2003";
      throw err;
    });

    await expect(
      service.linkServers(GUILD_A, PANEL_A1, [
        { identifier: "srv1", uuid: "uuid-1", name: "OrphanRace" },
      ]),
    ).rejects.toThrow(PanelConnectionNotFoundError);
  });
});
