import { prisma as defaultPrisma } from "../database/index.js";
import type { PrismaClient } from "../database/generated/client.js";
import { domainEvents } from "./domainEvents.js";
import {
  PanelConnectionNotFoundError,
  ServerMappingNotFoundError,
  AmbiguousServerMappingError,
  PterodactylError,
} from "./pterodactyl/errors/index.js";

export interface ServerMappingWithPanel {
  id: string;
  guildId: string;
  panelConnectionId: string;
  panelName: string;
  panelUrl: string;
  pterodactylServerId: string;
  pterodactylUuid: string;
  serverName: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface LinkableServerInput {
  identifier: string;
  uuid: string;
  name: string;
}

export interface BulkLinkResult {
  linked: ServerMappingWithPanel[];
  skipped: Array<{
    pterodactylServerId: string;
    serverName: string;
    reason: string;
  }>;
  failed: Array<{
    pterodactylServerId: string;
    serverName: string;
    reason: string;
  }>;
}

export interface ServerMappingServiceOptions {
  prismaClient?: PrismaClient;
}

interface PrismaServerMappingRow {
  id: string;
  guildId: string;
  panelConnectionId: string;
  pterodactylServerId: string;
  pterodactylUuid: string;
  serverName: string;
  createdAt: Date;
  updatedAt: Date;
  panelConnection?: {
    id: string;
    guildId?: string;
    name: string;
    panelUrl: string;
  };
}

/**
 * Formats a linked server into a disambiguated option label suitable for Discord autocomplete
 * or select menus (max 100 chars).
 */
export function formatServerChoiceLabel(mapping: {
  serverName: string;
  pterodactylServerId: string;
  panelName: string;
}): string {
  const suffix = ` [${mapping.pterodactylServerId}] • ${mapping.panelName}`;
  const maxNameLen = Math.max(1, 100 - suffix.length);
  const cleanName =
    mapping.serverName.length > maxNameLen
      ? `${mapping.serverName.slice(0, Math.max(1, maxNameLen - 1))}…`
      : mapping.serverName;
  return `${cleanName}${suffix}`.slice(0, 100);
}

/**
 * Pure domain & persistence service for Discord-to-Pterodactyl server mappings.
 * Isolated from Discord.js so both slash workflows and future server/dashboard/monitoring
 * services can reuse guild-scoped selection, resolution, linking, and unlinking.
 */
export class ServerMappingService {
  private readonly prisma: PrismaClient;

  constructor(options?: ServerMappingServiceOptions) {
    this.prisma = options?.prismaClient ?? defaultPrisma;
  }

  /**
   * Lists all linked servers owned by a Discord guild, optionally filtered by panel connection.
   * Never selects or returns encrypted API credentials from PanelConnection.
   */
  public async listMappings(
    guildId: string,
    options?: { panelConnectionId?: string },
  ): Promise<ServerMappingWithPanel[]> {
    const validGuildId = this.validateNonEmpty(guildId, "guildId");
    const panelConnectionId = options?.panelConnectionId?.trim() || undefined;

    const rows = await this.prisma.serverMapping.findMany({
      where: {
        guildId: validGuildId,
        ...(panelConnectionId ? { panelConnectionId } : {}),
      },
      include: {
        panelConnection: {
          select: {
            id: true,
            guildId: true,
            name: true,
            panelUrl: true,
          },
        },
      },
      orderBy: [{ serverName: "asc" }, { createdAt: "asc" }],
    });

    return rows
      .filter(
        (row) => !row.panelConnection?.guildId || row.panelConnection.guildId === validGuildId,
      )
      .map((row) => this.mapRow(row as PrismaServerMappingRow));
  }

  /**
   * Retrieves a single linked server mapping, strictly verified against guild ownership.
   */
  public async getMapping(guildId: string, mappingId: string): Promise<ServerMappingWithPanel> {
    const validGuildId = this.validateNonEmpty(guildId, "guildId");
    const validMappingId = this.validateNonEmpty(mappingId, "mappingId");

    const row = await this.prisma.serverMapping.findFirst({
      where: {
        id: validMappingId,
        guildId: validGuildId,
      },
      include: {
        panelConnection: {
          select: {
            id: true,
            guildId: true,
            name: true,
            panelUrl: true,
          },
        },
      },
    });

    if (!row || (row.panelConnection?.guildId && row.panelConnection.guildId !== validGuildId)) {
      throw new ServerMappingNotFoundError(validMappingId, validGuildId);
    }

    return this.mapRow(row as PrismaServerMappingRow);
  }

  /**
   * Resolves a linked server within a guild by stable mapping ID, Pterodactyl short identifier,
   * full UUID, or case-insensitive server name.
   * Throws AmbiguousServerMappingError if multiple servers match the query.
   */
  public async resolveMapping(
    guildId: string,
    query: string,
    options?: { panelConnectionId?: string },
  ): Promise<ServerMappingWithPanel> {
    const validGuildId = this.validateNonEmpty(guildId, "guildId");
    const cleanQuery = this.validateNonEmpty(query, "server query");

    const allMappings = await this.listMappings(validGuildId, options);
    if (allMappings.length === 0) {
      throw new ServerMappingNotFoundError(cleanQuery, validGuildId);
    }

    // 1. Exact stable mapping UUID match (e.g. from autocomplete or select menu value)
    const byId = allMappings.find((m) => m.id === cleanQuery);
    if (byId) {
      return byId;
    }

    const lowerQuery = cleanQuery.toLowerCase();

    // 2. Exact Pterodactyl short identifier or full UUID match
    const byIdentifier = allMappings.filter(
      (m) =>
        m.pterodactylServerId.toLowerCase() === lowerQuery ||
        m.pterodactylUuid.toLowerCase() === lowerQuery,
    );
    if (byIdentifier.length === 1) {
      return byIdentifier[0]!;
    }
    if (byIdentifier.length > 1) {
      throw new AmbiguousServerMappingError(
        cleanQuery,
        byIdentifier.map((m) => ({
          id: m.id,
          serverName: m.serverName,
          pterodactylServerId: m.pterodactylServerId,
          panelName: m.panelName,
        })),
      );
    }

    // 3. Case-insensitive exact server name match
    const byName = allMappings.filter((m) => m.serverName.toLowerCase() === lowerQuery);
    if (byName.length === 1) {
      return byName[0]!;
    }
    if (byName.length > 1) {
      throw new AmbiguousServerMappingError(
        cleanQuery,
        byName.map((m) => ({
          id: m.id,
          serverName: m.serverName,
          pterodactylServerId: m.pterodactylServerId,
          panelName: m.panelName,
        })),
      );
    }

    throw new ServerMappingNotFoundError(cleanQuery, validGuildId);
  }

  /**
   * Searches linked servers within a guild for autocomplete or selection menus.
   */
  public async searchMappings(
    guildId: string,
    query: string,
    options?: { panelConnectionId?: string; limit?: number },
  ): Promise<ServerMappingWithPanel[]> {
    const mappings = await this.listMappings(guildId, {
      panelConnectionId: options?.panelConnectionId,
    });
    const needle = query.trim().toLowerCase();
    const limit = Math.min(Math.max(options?.limit ?? 25, 1), 100);

    const filtered = needle
      ? mappings.filter(
          (m) =>
            m.serverName.toLowerCase().includes(needle) ||
            m.pterodactylServerId.toLowerCase().includes(needle) ||
            m.panelName.toLowerCase().includes(needle),
        )
      : mappings;

    return filtered.slice(0, limit);
  }

  /**
   * Links one or more verified Pterodactyl servers to a Discord guild under a guild-owned
   * panel connection. Enforces ownership, avoids duplicates, and handles concurrent races safely.
   */
  public async linkServers(
    guildId: string,
    panelConnectionId: string,
    servers: LinkableServerInput[],
  ): Promise<BulkLinkResult> {
    const validGuildId = this.validateNonEmpty(guildId, "guildId");
    const validPanelId = this.validateNonEmpty(panelConnectionId, "panelConnectionId");

    // Verify panel connection exists and belongs strictly to this guild (cross-guild/panel guard)
    const panel = await this.prisma.panelConnection.findFirst({
      where: {
        id: validPanelId,
        guildId: validGuildId,
      },
      select: {
        id: true,
        guildId: true,
        name: true,
        panelUrl: true,
      },
    });

    if (!panel) {
      throw new PanelConnectionNotFoundError(validPanelId, validGuildId);
    }

    const existingMappings = await this.prisma.serverMapping.findMany({
      where: {
        guildId: validGuildId,
        panelConnectionId: validPanelId,
      },
      select: {
        pterodactylServerId: true,
        pterodactylUuid: true,
      },
    });

    const existingIdentifierSet = new Set(existingMappings.map((m) => m.pterodactylServerId));
    const existingUuidSet = new Set(existingMappings.map((m) => m.pterodactylUuid));
    const seenInputIds = new Set<string>();
    const seenUuids = new Set<string>();

    const result: BulkLinkResult = {
      linked: [],
      skipped: [],
      failed: [],
    };

    for (const server of servers) {
      const identifier = server.identifier?.trim();
      const uuid = server.uuid?.trim();
      const name = server.name?.trim();

      if (!identifier || !uuid || !name) {
        result.failed.push({
          pterodactylServerId: identifier || "unknown",
          serverName: name || "Unknown",
          reason: "Invalid or incomplete server metadata.",
        });
        continue;
      }

      if (seenInputIds.has(identifier)) {
        continue;
      }
      if (seenUuids.has(uuid)) {
        result.failed.push({
          pterodactylServerId: identifier,
          serverName: name,
          reason: "Duplicate server UUID detected with a different identifier.",
        });
        continue;
      }
      seenInputIds.add(identifier);
      seenUuids.add(uuid);

      if (existingIdentifierSet.has(identifier)) {
        result.skipped.push({
          pterodactylServerId: identifier,
          serverName: name,
          reason: "Already linked",
        });
        continue;
      }

      if (existingUuidSet.has(uuid)) {
        result.failed.push({
          pterodactylServerId: identifier,
          serverName: name,
          reason: "Server UUID is already linked under a different server identifier.",
        });
        continue;
      }

      try {
        const created = await this.prisma.serverMapping.create({
          data: {
            guildId: validGuildId,
            panelConnectionId: validPanelId,
            pterodactylServerId: identifier,
            pterodactylUuid: uuid,
            serverName: name,
          },
        });

        existingIdentifierSet.add(identifier);
        existingUuidSet.add(uuid);
        result.linked.push(
          this.mapRow({
            ...(created as PrismaServerMappingRow),
            panelConnection: panel,
          }),
        );
      } catch (error) {
        if (this.hasPrismaCode(error, "P2003")) {
          throw new PanelConnectionNotFoundError(validPanelId, validGuildId);
        }

        if (this.hasPrismaCode(error, "P2002")) {
          // Verify whether this P2002 represents a genuine concurrent duplicate for this server ID
          // rather than silently masking an unrelated constraint or UUID mismatch
          const concurrentExisting = await this.prisma.serverMapping
            .findFirst({
              where: {
                guildId: validGuildId,
                panelConnectionId: validPanelId,
                pterodactylServerId: identifier,
              },
              select: { id: true, pterodactylUuid: true },
            })
            .catch(() => null);

          if (concurrentExisting) {
            existingIdentifierSet.add(identifier);
            existingUuidSet.add(concurrentExisting.pterodactylUuid);
            result.skipped.push({
              pterodactylServerId: identifier,
              serverName: name,
              reason: "Already linked (concurrent request)",
            });
          } else {
            result.failed.push({
              pterodactylServerId: identifier,
              serverName: name,
              reason: "Unique constraint conflict (UUID or mapping conflict with another record).",
            });
          }
        } else {
          result.failed.push({
            pterodactylServerId: identifier,
            serverName: name,
            reason: "Database error while saving server mapping.",
          });
        }
      }
    }

    return result;
  }

  /**
   * Unlinks (deletes) a specific server mapping belonging to the guild.
   * Never modifies or deletes the remote Pterodactyl server.
   */
  public async unlinkMapping(guildId: string, mappingId: string): Promise<ServerMappingWithPanel> {
    const existing = await this.getMapping(guildId, mappingId);

    // Atomic scoped delete preventing cross-guild TOCTOU deletion or double-delete races
    const deleted = await this.prisma.serverMapping.deleteMany({
      where: {
        id: existing.id,
        guildId: existing.guildId,
      },
    });

    if (deleted.count === 0) {
      throw new ServerMappingNotFoundError(existing.id, existing.guildId);
    }

    domainEvents.emitServerUnlinked(existing.guildId, existing.id);
    return existing;
  }

  /**
   * Counts linked servers grouped by panelConnectionId for a given guild.
   */
  public async countMappingsByPanel(guildId: string): Promise<Map<string, number>> {
    const validGuildId = this.validateNonEmpty(guildId, "guildId");
    const mappings = await this.prisma.serverMapping.findMany({
      where: { guildId: validGuildId },
      select: { panelConnectionId: true },
    });

    const counts = new Map<string, number>();
    for (const row of mappings) {
      counts.set(row.panelConnectionId, (counts.get(row.panelConnectionId) ?? 0) + 1);
    }
    return counts;
  }

  /**
   * Counts linked servers for a specific guild panel connection.
   */
  public async countMappingsForPanel(guildId: string, panelConnectionId: string): Promise<number> {
    const validGuildId = this.validateNonEmpty(guildId, "guildId");
    const validPanelId = this.validateNonEmpty(panelConnectionId, "panelConnectionId");

    return this.prisma.serverMapping.count({
      where: {
        guildId: validGuildId,
        panelConnectionId: validPanelId,
      },
    });
  }

  private mapRow(row: PrismaServerMappingRow): ServerMappingWithPanel {
    return {
      id: row.id,
      guildId: row.guildId,
      panelConnectionId: row.panelConnectionId,
      panelName: row.panelConnection?.name ?? "Unknown Panel",
      panelUrl: row.panelConnection?.panelUrl ?? "",
      pterodactylServerId: row.pterodactylServerId,
      pterodactylUuid: row.pterodactylUuid,
      serverName: row.serverName,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private validateNonEmpty(value: unknown, label: string): string {
    if (!value || typeof value !== "string" || value.trim().length === 0) {
      throw new PterodactylError(`${label} is required and must be a non-empty string.`, {
        isRetryable: false,
      });
    }
    return value.trim();
  }

  private hasPrismaCode(error: unknown, code: string): boolean {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code: string }).code === code
    );
  }
}

export const serverMappingService = new ServerMappingService();
