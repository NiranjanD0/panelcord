import { randomUUID } from "node:crypto";
import type { PrismaClient } from "../../src/database/generated/client.ts";

export interface InMemoryDbState {
  serverMappings: Map<
    string,
    { id: string; guildId: string; panelConnectionId: string; serverName: string }
  >;
  guildPermissionConfigs: Map<
    string,
    {
      guildId: string;
      initialized: boolean;
      initializedBy: string;
      recoveryEnabled: boolean;
      createdAt: Date;
      updatedAt: Date;
    }
  >;
  guildRoleAssignments: Map<
    string,
    {
      id: string;
      guildId: string;
      roleId: string;
      level: "ADMIN" | "OPERATOR" | "VIEWER";
      serverMappingId: string | null;
      scopeKey: string;
      createdBy: string;
      createdAt: Date;
      updatedAt: Date;
    }
  >;
  permissionOverrides: Map<
    string,
    {
      id: string;
      guildId: string;
      targetType: "ROLE" | "USER";
      targetId: string;
      action: string;
      effect: "GRANT" | "DENY";
      serverMappingId: string | null;
      scopeKey: string;
      createdBy: string;
      createdAt: Date;
      updatedAt: Date;
    }
  >;
  auditConfigs: Map<
    string,
    {
      guildId: string;
      channelId: string | null;
      retentionDays: number;
      maxEvents: number;
      updatedBy: string | null;
      createdAt: Date;
      updatedAt: Date;
    }
  >;
  auditEvents: Array<{
    id: string;
    guildId: string;
    actorId: string;
    action: string;
    outcome: "PENDING" | "ACCEPTED" | "CONFIRMED" | "REJECTED" | "FAILED" | "UNCERTAIN";
    targetPanelId: string | null;
    targetServerId: string | null;
    targetUserId: string | null;
    targetRoleId: string | null;
    targetName: string | null;
    correlationId: string | null;
    failureReason: string | null;
    metadata: Record<string, unknown> | null;
    createdAt: Date;
    updatedAt: Date;
  }>;
}

/**
 * Stateful in-memory Prisma double that enforces composite guild ownership,
 * uniqueness constraints, cascade deletions on serverMapping/guildPermissionConfig,
 * and audit event isolation (surviving server/config deletion).
 */
export function createInMemoryRbacPrisma(): {
  prisma: PrismaClient;
  state: InMemoryDbState;
  seedServerMapping: (entry: {
    id: string;
    guildId: string;
    panelConnectionId?: string;
    serverName?: string;
  }) => void;
  deleteServerMapping: (id: string) => void;
} {
  const state: InMemoryDbState = {
    serverMappings: new Map(),
    guildPermissionConfigs: new Map(),
    guildRoleAssignments: new Map(),
    permissionOverrides: new Map(),
    auditConfigs: new Map(),
    auditEvents: [],
  };

  let timeCounter = Date.now();
  const nextNow = (): Date => new Date(++timeCounter);

  const client = {
    serverMapping: {
      async findFirst({ where }: { where: { id?: string; guildId?: string } }) {
        for (const item of state.serverMappings.values()) {
          if (where.id && item.id !== where.id) continue;
          if (where.guildId && item.guildId !== where.guildId) continue;
          return { ...item };
        }
        return null;
      },
    },

    guildPermissionConfig: {
      async findUnique({ where }: { where: { guildId: string } }) {
        const found = state.guildPermissionConfigs.get(where.guildId);
        return found ? { ...found } : null;
      },
      async upsert({
        where,
        update,
        create,
      }: {
        where: { guildId: string };
        update: Partial<{ initialized: boolean; recoveryEnabled: boolean }>;
        create: {
          guildId: string;
          initialized?: boolean;
          initializedBy: string;
          recoveryEnabled?: boolean;
        };
      }) {
        const existing = state.guildPermissionConfigs.get(where.guildId);
        const now = nextNow();
        if (existing) {
          const updated = {
            ...existing,
            ...update,
            updatedAt: now,
          };
          state.guildPermissionConfigs.set(where.guildId, updated);
          return { ...updated };
        }
        const created = {
          guildId: create.guildId,
          initialized: create.initialized ?? true,
          initializedBy: create.initializedBy,
          recoveryEnabled: create.recoveryEnabled ?? true,
          createdAt: now,
          updatedAt: now,
        };
        state.guildPermissionConfigs.set(where.guildId, created);
        return { ...created };
      },
      async deleteMany({ where }: { where: { guildId: string } }) {
        const existed = state.guildPermissionConfigs.delete(where.guildId);
        return { count: existed ? 1 : 0 };
      },
    },

    guildRoleAssignment: {
      async findMany({ where }: { where: { guildId: string } }) {
        return Array.from(state.guildRoleAssignments.values())
          .filter((r) => r.guildId === where.guildId)
          .map((r) => ({ ...r }));
      },
      async upsert({
        where,
        update,
        create,
      }: {
        where: {
          guildId_roleId_scopeKey: { guildId: string; roleId: string; scopeKey: string };
        };
        update: { level?: "ADMIN" | "OPERATOR" | "VIEWER"; createdBy?: string };
        create: {
          guildId: string;
          roleId: string;
          level: "ADMIN" | "OPERATOR" | "VIEWER";
          serverMappingId: string | null;
          scopeKey: string;
          createdBy: string;
        };
      }) {
        const keyObj = where.guildId_roleId_scopeKey;
        const compositeKey = `${keyObj.guildId}:${keyObj.roleId}:${keyObj.scopeKey}`;
        const existing = state.guildRoleAssignments.get(compositeKey);
        const now = nextNow();
        if (existing) {
          const updated = { ...existing, ...update, updatedAt: now };
          state.guildRoleAssignments.set(compositeKey, updated);
          return { ...updated };
        }
        if (create.serverMappingId) {
          const mapping = state.serverMappings.get(create.serverMappingId);
          if (!mapping || mapping.guildId !== create.guildId) {
            throw new Error("Foreign key constraint violation on server_mappings(id, guild_id)");
          }
        }
        const created = {
          id: randomUUID(),
          guildId: create.guildId,
          roleId: create.roleId,
          level: create.level,
          serverMappingId: create.serverMappingId,
          scopeKey: create.scopeKey,
          createdBy: create.createdBy,
          createdAt: now,
          updatedAt: now,
        };
        state.guildRoleAssignments.set(compositeKey, created);
        return { ...created };
      },
      async deleteMany({
        where,
      }: {
        where: { guildId: string; roleId?: string; scopeKey?: string };
      }) {
        let count = 0;
        for (const [k, v] of state.guildRoleAssignments.entries()) {
          if (v.guildId !== where.guildId) continue;
          if (where.roleId !== undefined && v.roleId !== where.roleId) continue;
          if (where.scopeKey !== undefined && v.scopeKey !== where.scopeKey) continue;
          state.guildRoleAssignments.delete(k);
          count++;
        }
        return { count };
      },
    },

    permissionOverride: {
      async findMany({ where }: { where: { guildId: string } }) {
        return Array.from(state.permissionOverrides.values())
          .filter((o) => o.guildId === where.guildId)
          .map((o) => ({ ...o }));
      },
      async upsert({
        where,
        update,
        create,
      }: {
        where: {
          guildId_targetType_targetId_action_scopeKey: {
            guildId: string;
            targetType: "ROLE" | "USER";
            targetId: string;
            action: string;
            scopeKey: string;
          };
        };
        update: { effect?: "GRANT" | "DENY"; createdBy?: string };
        create: {
          guildId: string;
          targetType: "ROLE" | "USER";
          targetId: string;
          action: string;
          effect: "GRANT" | "DENY";
          serverMappingId: string | null;
          scopeKey: string;
          createdBy: string;
        };
      }) {
        const k = where.guildId_targetType_targetId_action_scopeKey;
        const key = `${k.guildId}:${k.targetType}:${k.targetId}:${k.action}:${k.scopeKey}`;
        const existing = state.permissionOverrides.get(key);
        const now = nextNow();
        if (existing) {
          const updated = { ...existing, ...update, updatedAt: now };
          state.permissionOverrides.set(key, updated);
          return { ...updated };
        }
        if (create.serverMappingId) {
          const mapping = state.serverMappings.get(create.serverMappingId);
          if (!mapping || mapping.guildId !== create.guildId) {
            throw new Error("Foreign key constraint violation on server_mappings(id, guild_id)");
          }
        }
        const created = {
          id: randomUUID(),
          guildId: create.guildId,
          targetType: create.targetType,
          targetId: create.targetId,
          action: create.action,
          effect: create.effect,
          serverMappingId: create.serverMappingId,
          scopeKey: create.scopeKey,
          createdBy: create.createdBy,
          createdAt: now,
          updatedAt: now,
        };
        state.permissionOverrides.set(key, created);
        return { ...created };
      },
      async deleteMany({
        where,
      }: {
        where: {
          guildId: string;
          targetType?: "ROLE" | "USER";
          targetId?: string;
          action?: string;
          scopeKey?: string;
        };
      }) {
        let count = 0;
        for (const [k, v] of state.permissionOverrides.entries()) {
          if (v.guildId !== where.guildId) continue;
          if (where.targetType !== undefined && v.targetType !== where.targetType) continue;
          if (where.targetId !== undefined && v.targetId !== where.targetId) continue;
          if (where.action !== undefined && v.action !== where.action) continue;
          if (where.scopeKey !== undefined && v.scopeKey !== where.scopeKey) continue;
          state.permissionOverrides.delete(k);
          count++;
        }
        return { count };
      },
    },

    auditConfig: {
      async findUnique({ where }: { where: { guildId: string } }) {
        const found = state.auditConfigs.get(where.guildId);
        return found ? { ...found } : null;
      },
      async upsert({
        where,
        update,
        create,
      }: {
        where: { guildId: string };
        update: Partial<{
          channelId: string | null;
          retentionDays: number;
          maxEvents: number;
          updatedBy: string | null;
        }>;
        create: {
          guildId: string;
          channelId: string | null;
          retentionDays: number;
          maxEvents: number;
          updatedBy: string | null;
        };
      }) {
        const existing = state.auditConfigs.get(where.guildId);
        const now = nextNow();
        if (existing) {
          const updated = { ...existing, ...update, updatedAt: now };
          state.auditConfigs.set(where.guildId, updated);
          return { ...updated };
        }
        const created = { ...create, createdAt: now, updatedAt: now };
        state.auditConfigs.set(where.guildId, created);
        return { ...created };
      },
    },

    auditEvent: {
      async create({
        data,
      }: {
        data: {
          guildId: string;
          actorId: string;
          action: string;
          outcome: "PENDING" | "ACCEPTED" | "CONFIRMED" | "REJECTED" | "FAILED" | "UNCERTAIN";
          targetPanelId?: string | null;
          targetServerId?: string | null;
          targetUserId?: string | null;
          targetRoleId?: string | null;
          targetName?: string | null;
          correlationId?: string | null;
          failureReason?: string | null;
          metadata?: Record<string, unknown> | null;
          createdAt?: Date;
        };
      }) {
        const now = data.createdAt ?? nextNow();
        const record = {
          id: randomUUID(),
          guildId: data.guildId,
          actorId: data.actorId,
          action: data.action,
          outcome: data.outcome,
          targetPanelId: data.targetPanelId ?? null,
          targetServerId: data.targetServerId ?? null,
          targetUserId: data.targetUserId ?? null,
          targetRoleId: data.targetRoleId ?? null,
          targetName: data.targetName ?? null,
          correlationId: data.correlationId ?? null,
          failureReason: data.failureReason ?? null,
          metadata: data.metadata ? { ...data.metadata } : null,
          createdAt: now,
          updatedAt: now,
        };
        state.auditEvents.push(record);
        return { ...record };
      },
      async findFirst({ where }: { where: { id?: string; guildId?: string } }) {
        const found = state.auditEvents.find(
          (e) =>
            (!where.id || e.id === where.id) && (!where.guildId || e.guildId === where.guildId),
        );
        return found ? { ...found } : null;
      },
      async update({ where, data }: { where: { id: string }; data: Record<string, unknown> }) {
        const idx = state.auditEvents.findIndex((e) => e.id === where.id);
        if (idx === -1) throw new Error("AuditEvent not found");
        const current = state.auditEvents[idx]!;
        const updated = {
          ...current,
          ...data,
          updatedAt: nextNow(),
        };
        state.auditEvents[idx] = updated;
        return { ...updated };
      },
      async count({ where }: { where: Record<string, unknown> }) {
        return filterEvents(state.auditEvents, where).length;
      },
      async findMany({
        where,
        skip = 0,
        take,
      }: {
        where: Record<string, unknown>;
        skip?: number;
        take?: number;
      }) {
        const matching = filterEvents(state.auditEvents, where).sort((a, b) => {
          const diff = b.createdAt.getTime() - a.createdAt.getTime();
          if (diff !== 0) return diff;
          return b.id.localeCompare(a.id);
        });
        const sliced =
          take !== undefined ? matching.slice(skip, skip + take) : matching.slice(skip);
        return sliced.map((e) => ({ ...e }));
      },
      async deleteMany({
        where,
      }: {
        where: { guildId: string; createdAt?: { lt?: Date }; id?: { in?: string[] } };
      }) {
        let count = 0;
        const idSet = where.id?.in ? new Set(where.id.in) : null;
        state.auditEvents = state.auditEvents.filter((e) => {
          if (e.guildId !== where.guildId) return true;
          if (where.createdAt?.lt && !(e.createdAt < where.createdAt.lt)) return true;
          if (idSet && !idSet.has(e.id)) return true;
          count++;
          return false;
        });
        return { count };
      },
    },

    async $transaction<T>(fn: (tx: typeof client) => Promise<T>): Promise<T> {
      return fn(client);
    },
  };

  function filterEvents(events: InMemoryDbState["auditEvents"], where: Record<string, unknown>) {
    return events.filter((e) => {
      if (where.guildId && e.guildId !== where.guildId) return false;
      if (where.actorId && e.actorId !== where.actorId) return false;
      if (where.targetServerId && e.targetServerId !== where.targetServerId) return false;
      if (where.action && e.action !== where.action) return false;
      if (where.outcome && e.outcome !== where.outcome) return false;
      return true;
    });
  }

  return {
    prisma: client as unknown as PrismaClient,
    state,
    seedServerMapping(entry) {
      state.serverMappings.set(entry.id, {
        id: entry.id,
        guildId: entry.guildId,
        panelConnectionId: entry.panelConnectionId ?? "panel-1",
        serverName: entry.serverName ?? "Server",
      });
    },
    deleteServerMapping(id) {
      state.serverMappings.delete(id);
      // Cascade delete role assignments & overrides for this server mapping, NEVER audit events!
      for (const [k, v] of state.guildRoleAssignments.entries()) {
        if (v.serverMappingId === id) state.guildRoleAssignments.delete(k);
      }
      for (const [k, v] of state.permissionOverrides.entries()) {
        if (v.serverMappingId === id) state.permissionOverrides.delete(k);
      }
    },
  };
}
