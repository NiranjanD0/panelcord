import { randomUUID } from "node:crypto";
import type { PrismaClient } from "../../src/database/generated/client.js";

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
  dashboards: Map<
    string,
    {
      id: string;
      guildId: string;
      name: string;
      channelId: string;
      messageId: string | null;
      createdChannel: boolean;
      serverMappingId: string | null;
      allowedRoleIds: string[];
      allowServerSelection: boolean;
      isPrivateChannel: boolean;
      status: "ACTIVE" | "UNAVAILABLE" | "STALE" | "NEEDS_RECOVERY";
      statusReason: string | null;
      lastContentHash: string | null;
      lastObservedAt: Date | null;
      lastRefreshedAt: Date | null;
      createdBy: string;
      createdAt: Date;
      updatedAt: Date;
    }
  >;
  guildMonitoringConfigs: Map<
    string,
    {
      guildId: string;
      defaultEnabled: boolean;
      startingStoppingSec: number;
      activeRunningSec: number;
      idleRunningSec: number;
      offlineSec: number;
      suspendedSec: number;
      metadataSec: number;
      dashboardEditSec: number;
      maxBackoffSec: number;
      updatedBy: string | null;
      createdAt: Date;
      updatedAt: Date;
    }
  >;
  monitoringSubscriptions: Map<
    string,
    {
      id: string;
      guildId: string;
      serverMappingId: string;
      enabled: boolean;
      activeRunningSec: number | null;
      idleRunningSec: number | null;
      offlineSec: number | null;
      updatedBy: string | null;
      createdAt: Date;
      updatedAt: Date;
    }
  >;
  alertConfigs: Map<
    string,
    {
      id: string;
      guildId: string;
      serverMappingId: string | null;
      scopeKey: string;
      enabled: boolean;
      channelId: string | null;
      mentionRoleIds: string[];
      notifyStarting: boolean;
      notifyRunning: boolean;
      notifyStopping: boolean;
      notifyOffline: boolean;
      notifyUnexpectedShutdown: boolean;
      notifySuspended: boolean;
      notifyUnreachable: boolean;
      notifyRecovered: boolean;
      cpuAlertsEnabled: boolean;
      cpuWarningPercent: number;
      cpuCriticalPercent: number;
      cpuWarningRawPercent: number | null;
      cpuCriticalRawPercent: number | null;
      memoryAlertsEnabled: boolean;
      memoryWarningPercent: number;
      memoryCriticalPercent: number;
      memoryWarningMb: number | null;
      memoryCriticalMb: number | null;
      diskAlertsEnabled: boolean;
      diskWarningPercent: number;
      diskCriticalPercent: number;
      diskWarningMb: number | null;
      diskCriticalMb: number | null;
      consecutiveSamples: number;
      hysteresisPercent: number;
      cooldownSeconds: number;
      updatedBy: string | null;
      createdAt: Date;
      updatedAt: Date;
    }
  >;
  alertStates: Map<
    string,
    {
      id: string;
      guildId: string;
      serverMappingId: string;
      alertKey: string;
      lastLifecycleState: string | null;
      lastReachable: boolean | null;
      lastSuspended: boolean | null;
      lastAcceptedSignal: string | null;
      lastAcceptedAt: Date | null;
      activeSeverity: string | null;
      consecutiveBreaches: number;
      lastObservedValue: number | null;
      lastTriggeredAt: Date | null;
      lastResolvedAt: Date | null;
      cooldownUntil: Date | null;
      createdAt: Date;
      updatedAt: Date;
    }
  >;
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
    dashboards: new Map(),
    guildMonitoringConfigs: new Map(),
    monitoringSubscriptions: new Map(),
    alertConfigs: new Map(),
    alertStates: new Map(),
  };

  let timeCounter = Date.now();
  const nextNow = (): Date => new Date(++timeCounter);

  const txDelegates = {
    serverMapping: {
      async findFirst({ where }: { where: { id?: string; guildId?: string } }) {
        for (const item of state.serverMappings.values()) {
          if (where.id && item.id !== where.id) continue;
          if (where.guildId && item.guildId !== where.guildId) continue;
          return { ...item };
        }
        return null;
      },
      async findMany({ where }: { where?: { guildId?: string } } = {}) {
        const res = [];
        for (const item of state.serverMappings.values()) {
          if (where?.guildId && item.guildId !== where.guildId) continue;
          res.push({ ...item });
        }
        return res;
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
    dashboard: {
      async findFirst({
        where,
      }: {
        where: { guildId?: string; id?: string; name?: string; channelId?: string };
      }) {
        for (const d of state.dashboards.values()) {
          if (where.guildId && d.guildId !== where.guildId) continue;
          if (where.id && d.id !== where.id) continue;
          if (where.name && d.name !== where.name) continue;
          if (where.channelId && d.channelId !== where.channelId) continue;
          return { ...d, allowedRoleIds: [...d.allowedRoleIds] };
        }
        return null;
      },
      async findMany({
        where,
      }: {
        where?: { guildId?: string };
      } = {}) {
        return Array.from(state.dashboards.values())
          .filter((d) => !where?.guildId || d.guildId === where.guildId)
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((d) => ({ ...d, allowedRoleIds: [...d.allowedRoleIds] }));
      },
      async count({
        where,
      }: {
        where: { guildId?: string; channelId?: string; id?: { not?: string } };
      }) {
        let total = 0;
        for (const d of state.dashboards.values()) {
          if (where.guildId && d.guildId !== where.guildId) continue;
          if (where.channelId && d.channelId !== where.channelId) continue;
          if (where.id?.not && d.id === where.id.not) continue;
          total++;
        }
        return total;
      },
      async create({
        data,
      }: {
        data: {
          guildId: string;
          name: string;
          channelId: string;
          messageId: string | null;
          createdChannel: boolean;
          serverMappingId: string | null;
          allowedRoleIds: string[];
          allowServerSelection: boolean;
          isPrivateChannel: boolean;
          status: "ACTIVE" | "UNAVAILABLE" | "STALE" | "NEEDS_RECOVERY";
          statusReason: string | null;
          lastObservedAt: Date | null;
          lastRefreshedAt: Date | null;
          createdBy: string;
        };
      }) {
        for (const existing of state.dashboards.values()) {
          if (existing.guildId === data.guildId && existing.name === data.name) {
            const err = new Error("Unique constraint violation on dashboards(guild_id, name)");
            (err as unknown as { code: string }).code = "P2002";
            throw err;
          }
          if (
            data.messageId &&
            existing.channelId === data.channelId &&
            existing.messageId === data.messageId
          ) {
            const err = new Error(
              "Unique constraint violation on dashboards(channel_id, message_id)",
            );
            (err as unknown as { code: string }).code = "P2002";
            throw err;
          }
        }
        if (data.serverMappingId) {
          const mapping = state.serverMappings.get(data.serverMappingId);
          if (!mapping || mapping.guildId !== data.guildId) {
            throw new Error("Foreign key constraint violation on server_mappings(id, guild_id)");
          }
        }
        const now = nextNow();
        const created = {
          id: randomUUID(),
          ...data,
          allowedRoleIds: [...data.allowedRoleIds],
          lastContentHash: null,
          createdAt: now,
          updatedAt: now,
        };
        state.dashboards.set(created.id, created);
        return { ...created, allowedRoleIds: [...created.allowedRoleIds] };
      },
      async update({
        where,
        data,
      }: {
        where: { id: string };
        data: Partial<InMemoryDbState["dashboards"] extends Map<string, infer V> ? V : never>;
      }) {
        const existing = state.dashboards.get(where.id);
        if (!existing) throw new Error("Dashboard not found");
        if (data.serverMappingId) {
          const mapping = state.serverMappings.get(data.serverMappingId);
          if (!mapping || mapping.guildId !== existing.guildId) {
            throw new Error("Foreign key constraint violation on server_mappings(id, guild_id)");
          }
        }
        const updated = {
          ...existing,
          ...data,
          allowedRoleIds: data.allowedRoleIds
            ? [...data.allowedRoleIds]
            : [...existing.allowedRoleIds],
          updatedAt: nextNow(),
        };
        state.dashboards.set(existing.id, updated);
        return { ...updated, allowedRoleIds: [...updated.allowedRoleIds] };
      },
      async delete({ where }: { where: { id: string } }) {
        const existing = state.dashboards.get(where.id);
        if (!existing) throw new Error("Dashboard not found");
        state.dashboards.delete(where.id);
        return { ...existing };
      },
    },

    guildMonitoringConfig: {
      async findUnique({ where }: { where: { guildId: string } }) {
        const found = state.guildMonitoringConfigs.get(where.guildId);
        return found ? { ...found } : null;
      },
      async findMany({ where }: { where?: { defaultEnabled?: boolean; guildId?: string } } = {}) {
        const res = [];
        for (const cfg of state.guildMonitoringConfigs.values()) {
          if (where?.guildId && cfg.guildId !== where.guildId) continue;
          if (where?.defaultEnabled !== undefined && cfg.defaultEnabled !== where.defaultEnabled) {
            continue;
          }
          res.push({ ...cfg });
        }
        return res;
      },
      async upsert({
        where,
        update,
        create,
      }: {
        where: { guildId: string };
        update: Record<string, unknown>;
        create: Record<string, unknown> & { guildId: string };
      }) {
        const existing = state.guildMonitoringConfigs.get(where.guildId);
        const now = nextNow();
        if (existing) {
          const updated = { ...existing, ...update, updatedAt: now };
          state.guildMonitoringConfigs.set(where.guildId, updated);
          return { ...updated };
        }
        const created = {
          defaultEnabled: false,
          startingStoppingSec: 20,
          activeRunningSec: 30,
          idleRunningSec: 60,
          offlineSec: 120,
          suspendedSec: 300,
          metadataSec: 300,
          dashboardEditSec: 45,
          maxBackoffSec: 600,
          updatedBy: null,
          ...create,
          createdAt: now,
          updatedAt: now,
        };
        state.guildMonitoringConfigs.set(where.guildId, created);
        return { ...created };
      },
    },

    monitoringSubscription: {
      async findUnique({
        where,
      }: {
        where: {
          guildId_serverMappingId?: { guildId: string; serverMappingId: string };
          id?: string;
        };
      }) {
        if (where.id) {
          const found = state.monitoringSubscriptions.get(where.id);
          return found ? { ...found } : null;
        }
        if (where.guildId_serverMappingId) {
          for (const sub of state.monitoringSubscriptions.values()) {
            if (
              sub.guildId === where.guildId_serverMappingId.guildId &&
              sub.serverMappingId === where.guildId_serverMappingId.serverMappingId
            ) {
              return { ...sub };
            }
          }
        }
        return null;
      },
      async findMany({
        where,
      }: { where?: { guildId?: string; serverMappingId?: string; enabled?: boolean } } = {}) {
        const res = [];
        for (const sub of state.monitoringSubscriptions.values()) {
          if (where?.guildId && sub.guildId !== where.guildId) continue;
          if (where?.serverMappingId && sub.serverMappingId !== where.serverMappingId) continue;
          if (where?.enabled !== undefined && sub.enabled !== where.enabled) continue;
          res.push({ ...sub });
        }
        return res;
      },
      async upsert({
        where,
        update,
        create,
      }: {
        where: { guildId_serverMappingId: { guildId: string; serverMappingId: string } };
        update: Record<string, unknown>;
        create: {
          guildId: string;
          serverMappingId: string;
          enabled?: boolean;
          activeRunningSec?: number | null;
          idleRunningSec?: number | null;
          offlineSec?: number | null;
          updatedBy?: string | null;
        };
      }) {
        const mapping = state.serverMappings.get(create.serverMappingId);
        if (!mapping || mapping.guildId !== create.guildId) {
          throw new Error("Foreign key constraint violation on server_mappings(id, guild_id)");
        }
        const existing = await this.findUnique({ where });
        const now = nextNow();
        if (existing) {
          const updated = { ...existing, ...update, updatedAt: now };
          state.monitoringSubscriptions.set(existing.id, updated);
          return { ...updated };
        }
        const created = {
          id: randomUUID(),
          guildId: create.guildId,
          serverMappingId: create.serverMappingId,
          enabled: create.enabled ?? true,
          activeRunningSec: create.activeRunningSec ?? null,
          idleRunningSec: create.idleRunningSec ?? null,
          offlineSec: create.offlineSec ?? null,
          updatedBy: create.updatedBy ?? null,
          createdAt: now,
          updatedAt: now,
        };
        state.monitoringSubscriptions.set(created.id, created);
        return { ...created };
      },
      async deleteMany({ where }: { where: { guildId?: string; serverMappingId?: string } }) {
        let count = 0;
        for (const [k, v] of state.monitoringSubscriptions.entries()) {
          if (where.guildId && v.guildId !== where.guildId) continue;
          if (where.serverMappingId && v.serverMappingId !== where.serverMappingId) continue;
          state.monitoringSubscriptions.delete(k);
          count++;
        }
        return { count };
      },
    },

    alertConfig: {
      async findUnique({
        where,
      }: {
        where: { guildId_scopeKey?: { guildId: string; scopeKey: string }; id?: string };
      }) {
        if (where.id) {
          const found = state.alertConfigs.get(where.id);
          return found ? { ...found, mentionRoleIds: [...found.mentionRoleIds] } : null;
        }
        if (where.guildId_scopeKey) {
          for (const cfg of state.alertConfigs.values()) {
            if (
              cfg.guildId === where.guildId_scopeKey.guildId &&
              cfg.scopeKey === where.guildId_scopeKey.scopeKey
            ) {
              return { ...cfg, mentionRoleIds: [...cfg.mentionRoleIds] };
            }
          }
        }
        return null;
      },
      async findMany({
        where,
      }: {
        where?: { guildId?: string; serverMappingId?: string | null; enabled?: boolean };
      } = {}) {
        const res = [];
        for (const cfg of state.alertConfigs.values()) {
          if (where?.guildId && cfg.guildId !== where.guildId) continue;
          if (
            where?.serverMappingId !== undefined &&
            cfg.serverMappingId !== where.serverMappingId
          ) {
            continue;
          }
          if (where?.enabled !== undefined && cfg.enabled !== where.enabled) continue;
          res.push({ ...cfg, mentionRoleIds: [...cfg.mentionRoleIds] });
        }
        return res;
      },
      async upsert({
        where,
        update,
        create,
      }: {
        where: { guildId_scopeKey: { guildId: string; scopeKey: string } };
        update: Record<string, unknown>;
        create: Record<string, unknown> & {
          guildId: string;
          scopeKey: string;
          serverMappingId?: string | null;
        };
      }) {
        if (create.serverMappingId) {
          const mapping = state.serverMappings.get(create.serverMappingId);
          if (!mapping || mapping.guildId !== create.guildId) {
            throw new Error("Foreign key constraint violation on server_mappings(id, guild_id)");
          }
        }
        const existing = await this.findUnique({ where });
        const now = nextNow();
        if (existing) {
          const updated = {
            ...existing,
            ...update,
            mentionRoleIds: Array.isArray(update.mentionRoleIds)
              ? [...(update.mentionRoleIds as string[])]
              : [...existing.mentionRoleIds],
            updatedAt: now,
          };
          state.alertConfigs.set(existing.id, updated);
          return { ...updated, mentionRoleIds: [...updated.mentionRoleIds] };
        }
        const created = {
          id: randomUUID(),
          serverMappingId: null,
          enabled: false,
          channelId: null,
          notifyStarting: false,
          notifyRunning: true,
          notifyStopping: false,
          notifyOffline: true,
          notifyUnexpectedShutdown: true,
          notifySuspended: true,
          notifyUnreachable: true,
          notifyRecovered: true,
          cpuAlertsEnabled: true,
          cpuWarningPercent: 80,
          cpuCriticalPercent: 95,
          cpuWarningRawPercent: null,
          cpuCriticalRawPercent: null,
          memoryAlertsEnabled: true,
          memoryWarningPercent: 80,
          memoryCriticalPercent: 95,
          memoryWarningMb: null,
          memoryCriticalMb: null,
          diskAlertsEnabled: true,
          diskWarningPercent: 85,
          diskCriticalPercent: 95,
          diskWarningMb: null,
          diskCriticalMb: null,
          consecutiveSamples: 2,
          hysteresisPercent: 5,
          cooldownSeconds: 300,
          updatedBy: null,
          ...create,
          mentionRoleIds: Array.isArray(create.mentionRoleIds)
            ? [...(create.mentionRoleIds as string[])]
            : [],
          createdAt: now,
          updatedAt: now,
        };
        state.alertConfigs.set(created.id, created);
        return { ...created, mentionRoleIds: [...created.mentionRoleIds] };
      },
      async deleteMany({ where }: { where: { guildId?: string; scopeKey?: string } }) {
        let count = 0;
        for (const [k, v] of state.alertConfigs.entries()) {
          if (where.guildId && v.guildId !== where.guildId) continue;
          if (where.scopeKey && v.scopeKey !== where.scopeKey) continue;
          state.alertConfigs.delete(k);
          count++;
        }
        return { count };
      },
    },

    alertState: {
      async findUnique({
        where,
      }: {
        where: {
          guildId_serverMappingId_alertKey: {
            guildId: string;
            serverMappingId: string;
            alertKey: string;
          };
        };
      }) {
        const key = where.guildId_serverMappingId_alertKey;
        for (const st of state.alertStates.values()) {
          if (
            st.guildId === key.guildId &&
            st.serverMappingId === key.serverMappingId &&
            st.alertKey === key.alertKey
          ) {
            return { ...st };
          }
        }
        return null;
      },
      async findMany({ where }: { where?: { guildId?: string; serverMappingId?: string } } = {}) {
        const res = [];
        for (const st of state.alertStates.values()) {
          if (where?.guildId && st.guildId !== where.guildId) continue;
          if (where?.serverMappingId && st.serverMappingId !== where.serverMappingId) continue;
          res.push({ ...st });
        }
        return res;
      },
      async upsert({
        where,
        update,
        create,
      }: {
        where: {
          guildId_serverMappingId_alertKey: {
            guildId: string;
            serverMappingId: string;
            alertKey: string;
          };
        };
        update: Record<string, unknown>;
        create: Record<string, unknown> & {
          guildId: string;
          serverMappingId: string;
          alertKey: string;
        };
      }) {
        const mapping = state.serverMappings.get(create.serverMappingId);
        if (!mapping || mapping.guildId !== create.guildId) {
          throw new Error("Foreign key constraint violation on server_mappings(id, guild_id)");
        }
        const existing = await this.findUnique({ where });
        const now = nextNow();
        if (existing) {
          const updated = { ...existing, ...update, updatedAt: now };
          state.alertStates.set(existing.id, updated);
          return { ...updated };
        }
        const created = {
          id: randomUUID(),
          lastLifecycleState: null,
          lastReachable: null,
          lastSuspended: null,
          lastAcceptedSignal: null,
          lastAcceptedAt: null,
          activeSeverity: null,
          consecutiveBreaches: 0,
          lastObservedValue: null,
          lastTriggeredAt: null,
          lastResolvedAt: null,
          cooldownUntil: null,
          ...create,
          createdAt: now,
          updatedAt: now,
        };
        state.alertStates.set(created.id, created);
        return { ...created };
      },
      async deleteMany({ where }: { where: { guildId?: string; serverMappingId?: string } }) {
        let count = 0;
        for (const [k, v] of state.alertStates.entries()) {
          if (where.guildId && v.guildId !== where.guildId) continue;
          if (where.serverMappingId && v.serverMappingId !== where.serverMappingId) continue;
          state.alertStates.delete(k);
          count++;
        }
        return { count };
      },
    },
  };

  const client = {
    ...txDelegates,
    async $transaction<T>(fn: (tx: typeof txDelegates) => Promise<T>): Promise<T> {
      return fn(txDelegates);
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
      // Cascade delete role assignments & overrides for this server mapping,
      // preserve AuditEvents, and column-level SetNull on Dashboard.serverMappingId!
      for (const [k, v] of state.guildRoleAssignments.entries()) {
        if (v.serverMappingId === id) state.guildRoleAssignments.delete(k);
      }
      for (const [k, v] of state.permissionOverrides.entries()) {
        if (v.serverMappingId === id) state.permissionOverrides.delete(k);
      }
      for (const d of state.dashboards.values()) {
        if (d.serverMappingId === id) {
          d.serverMappingId = null;
        }
      }
      for (const [k, v] of state.monitoringSubscriptions.entries()) {
        if (v.serverMappingId === id) state.monitoringSubscriptions.delete(k);
      }
      for (const [k, v] of state.alertConfigs.entries()) {
        if (v.serverMappingId === id) state.alertConfigs.delete(k);
      }
      for (const [k, v] of state.alertStates.entries()) {
        if (v.serverMappingId === id) state.alertStates.delete(k);
      }
    },
  };
}
