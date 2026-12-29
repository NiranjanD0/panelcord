import { randomUUID } from "node:crypto";
import { EmbedBuilder } from "discord.js";
import { prisma as defaultPrisma } from "../database/index.js";
import type { PrismaClient, Prisma } from "../database/generated/client.js";
import { logger } from "../utils/logger.js";

export type AuditOutcome =
  "PENDING" | "ACCEPTED" | "CONFIRMED" | "REJECTED" | "FAILED" | "UNCERTAIN";

export const AUDIT_OUTCOMES: readonly AuditOutcome[] = [
  "PENDING",
  "ACCEPTED",
  "CONFIRMED",
  "REJECTED",
  "FAILED",
  "UNCERTAIN",
];

export const MIN_RETENTION_DAYS = 1;
export const MAX_RETENTION_DAYS = 365;
export const DEFAULT_RETENTION_DAYS = 30;

export const MIN_MAX_EVENTS = 100;
export const MAX_MAX_EVENTS = 50_000;
export const DEFAULT_MAX_EVENTS = 5000;

export const DEFAULT_AUDIT_PAGE_SIZE = 8;
export const MAX_AUDIT_PAGE_SIZE = 20;

const MAX_TARGET_NAME_LENGTH = 120;
const MAX_FAILURE_REASON_LENGTH = 400;
const MAX_METADATA_STRING_LENGTH = 200;
const MAX_METADATA_BYTES = 1024;

const ALLOWED_METADATA_KEYS = new Set<string>([
  "panelName",
  "panelUrl",
  "signal",
  "method",
  "scope",
  "level",
  "effect",
  "targetType",
  "requestedAction",
  "linkedCount",
  "skippedCount",
  "failedCount",
  "clearedAssignments",
  "clearedOverrides",
  "retentionDays",
  "maxEvents",
  "channelId",
  "source",
  "precheckState",
  "mode",
  "reasonCode",
  "prunedCount",
  "dashboardId",
  "dashboardName",
  "allowServerSelection",
  "isPrivateChannel",
  "deletedChannel",
  "previousServerId",
  "newServerId",
  "status",
  "subscriptionId",
  "enabled",
  "defaultEnabled",
  "startingStoppingSec",
  "activeRunningSec",
  "idleRunningSec",
  "offlineSec",
  "suspendedSec",
  "metadataSec",
  "dashboardEditSec",
  "maxBackoffSec",
  "cpuWarningPercent",
  "cpuCriticalPercent",
  "memoryWarningPercent",
  "memoryCriticalPercent",
  "diskWarningPercent",
  "diskCriticalPercent",
  "consecutiveSamples",
  "hysteresisPercent",
  "cooldownSeconds",
  "mentionRoleCount",
  "alertKey",
  "testAlert",
  "notifyType",
  "redactedCount",
  "lineCount",
  "truncated",
  "attachmentUsed",
  "bytesReturned",
  "consoleOutcome",
]);

export class AuditPersistenceError extends Error {
  public readonly userMessage: string;

  constructor(
    userMessage = "Persistent audit logging is currently unavailable. Sensitive operation was halted fail-closed.",
    technicalMessage?: string,
  ) {
    super(technicalMessage ?? userMessage);
    this.name = "AuditPersistenceError";
    this.userMessage = userMessage;
  }
}

export class AuditConfigurationError extends Error {
  public readonly userMessage: string;

  constructor(userMessage: string, technicalMessage?: string) {
    super(technicalMessage ?? userMessage);
    this.name = "AuditConfigurationError";
    this.userMessage = userMessage;
  }
}

export interface AuditEventRecord {
  id: string;
  guildId: string;
  actorId: string;
  action: string;
  outcome: AuditOutcome;
  targetPanelId: string | null;
  targetServerId: string | null;
  targetUserId: string | null;
  targetRoleId: string | null;
  targetName: string | null;
  correlationId: string | null;
  failureReason: string | null;
  metadata: Record<string, string | number | boolean> | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuditConfigRecord {
  guildId: string;
  channelId: string | null;
  retentionDays: number;
  maxEvents: number;
  updatedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RecordAuditInput {
  guildId: string;
  actorId: string;
  action: string;
  outcome: AuditOutcome;
  targetPanelId?: string | null;
  targetServerId?: string | null;
  targetUserId?: string | null;
  targetRoleId?: string | null;
  targetName?: string | null;
  correlationId?: string | null;
  failureReason?: string | null;
  metadata?: Record<string, unknown> | null;
  deliverToChannel?: boolean;
}

export interface FinalizeAuditInput {
  outcome: Exclude<AuditOutcome, "PENDING">;
  failureReason?: string | null;
  targetPanelId?: string | null;
  targetServerId?: string | null;
  targetName?: string | null;
  metadata?: Record<string, unknown> | null;
  deliverToChannel?: boolean;
}

export interface AuditListFilter {
  guildId: string;
  actorId?: string | null;
  serverId?: string | null;
  action?: string | null;
  outcome?: AuditOutcome | null;
  page?: number;
  pageSize?: number;
}

export interface AuditListPage {
  events: AuditEventRecord[];
  totalCount: number;
  page: number;
  totalPages: number;
  pageSize: number;
}

export interface AuditSendableChannel {
  send(options: { embeds: EmbedBuilder[]; allowedMentions?: { parse: [] } }): Promise<unknown>;
}

export type AuditChannelResolver = (
  guildId: string,
  channelId: string,
) => Promise<AuditSendableChannel | null>;

export interface AuditServiceOptions {
  prismaClient?: PrismaClient;
  channelResolver?: AuditChannelResolver;
}

function redactSecretStrings(text: string): string {
  return text
    .replace(/\bptlc_[A-Za-z0-9_-]+\b/gi, "[REDACTED_KEY]")
    .replace(/\bptla_[A-Za-z0-9_-]+\b/gi, "[REDACTED_KEY]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]+\b/gi, "Bearer [REDACTED]")
    .replace(/(https?:\/\/)([^\s/@]+):([^\s/@]+)@/gi, "$1[REDACTED]@");
}

/**
 * Sanitizes text stored in audit records and displayed in Discord:
 * strips control characters, escapes mentions so notifications cannot ping @everyone/users/roles,
 * redacts accidental credentials, and enforces bounded lengths.
 */
export function sanitizeAuditText(
  raw: string | null | undefined,
  maxLength: number,
): string | null {
  if (!raw) {
    return null;
  }

  let cleaned = redactSecretStrings(raw)
    .replace(/[\r\n\t]+/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1F\x7F]/g, "")
    .trim();

  if (!cleaned) {
    return null;
  }

  // Neutralize Discord mention syntax
  cleaned = cleaned.replace(/@/g, "@\u200b");

  if (cleaned.length > maxLength) {
    return `${cleaned.slice(0, Math.max(0, maxLength - 3))}...`;
  }
  return cleaned;
}

/**
 * Filters and bounds metadata using an explicit key allowlist so secrets, API keys,
 * headers or complete interaction payloads can never enter persistent audit logs.
 */
export function sanitizeAuditMetadata(
  raw: Record<string, unknown> | null | undefined,
): Record<string, string | number | boolean> | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }

  const sanitized: Record<string, string | number | boolean> = {};

  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWED_METADATA_KEYS.has(key)) {
      continue;
    }

    if (typeof value === "boolean") {
      sanitized[key] = value;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      sanitized[key] = value;
    } else if (typeof value === "string") {
      const cleanStr = sanitizeAuditText(value, MAX_METADATA_STRING_LENGTH);
      if (cleanStr !== null) {
        sanitized[key] = cleanStr;
      }
    }
  }

  if (Object.keys(sanitized).length === 0) {
    return null;
  }

  // Bound total serialized JSON byte size
  while (Buffer.byteLength(JSON.stringify(sanitized), "utf8") > MAX_METADATA_BYTES) {
    const keys = Object.keys(sanitized);
    if (keys.length === 0) {
      return null;
    }
    delete sanitized[keys[keys.length - 1]!];
  }

  return Object.keys(sanitized).length > 0 ? sanitized : null;
}

function getOutcomeBadge(outcome: AuditOutcome): { label: string; color: number } {
  switch (outcome) {
    case "CONFIRMED":
      return { label: "CONFIRMED", color: 0x22c55e };
    case "ACCEPTED":
      return { label: "ACCEPTED", color: 0x3b82f6 };
    case "PENDING":
      return { label: "PENDING", color: 0x94a3b8 };
    case "REJECTED":
      return { label: "REJECTED", color: 0xf59e0b };
    case "UNCERTAIN":
      return { label: "UNCERTAIN", color: 0xeab308 };
    case "FAILED":
      return { label: "FAILED", color: 0xef4444 };
  }
}

export class AuditService {
  private readonly prisma: PrismaClient;
  private channelResolver?: AuditChannelResolver;

  constructor(options?: AuditServiceOptions) {
    this.prisma = options?.prismaClient ?? defaultPrisma;
    this.channelResolver = options?.channelResolver;
  }

  public setChannelResolver(resolver: AuditChannelResolver): void {
    this.channelResolver = resolver;
  }

  /**
   * Persists a PENDING audit intent BEFORE an external or sensitive mutation executes.
   * Throws AuditPersistenceError (fail-closed) if the intent cannot be persisted so external
   * mutations never run un-audited or risk duplicate side effects.
   */
  public async recordPendingIntent(
    input: Omit<RecordAuditInput, "outcome">,
  ): Promise<AuditEventRecord> {
    const correlationId = input.correlationId ?? randomUUID();
    const sanitizedMetadata = sanitizeAuditMetadata(input.metadata);
    const targetName = sanitizeAuditText(input.targetName, MAX_TARGET_NAME_LENGTH);

    try {
      const created = await this.prisma.auditEvent.create({
        data: {
          guildId: input.guildId,
          actorId: input.actorId,
          action: input.action,
          outcome: "PENDING",
          targetPanelId: input.targetPanelId ?? null,
          targetServerId: input.targetServerId ?? null,
          targetUserId: input.targetUserId ?? null,
          targetRoleId: input.targetRoleId ?? null,
          targetName,
          correlationId,
          failureReason: null,
          metadata: sanitizedMetadata ? (sanitizedMetadata as Prisma.InputJsonValue) : undefined,
        },
      });

      return created as AuditEventRecord;
    } catch (error) {
      logger.error(
        {
          guildId: input.guildId,
          actorId: input.actorId,
          action: input.action,
          correlationId,
          err: error,
        },
        "Failed to persist audit intent before sensitive operation; aborting fail-closed.",
      );
      throw new AuditPersistenceError();
    }
  }

  /**
   * Updates an existing PENDING audit intent with the honest observed outcome.
   * Never throws if the post-action DB write fails (so callers never retry external mutations);
   * the PENDING row stays intact as evidence of an in-flight/unfinalized mutation.
   */
  public async finalizeOutcome(
    eventId: string,
    guildId: string,
    input: FinalizeAuditInput,
  ): Promise<AuditEventRecord | null> {
    const sanitizedReason = sanitizeAuditText(input.failureReason, MAX_FAILURE_REASON_LENGTH);
    const sanitizedTargetName =
      input.targetName !== undefined
        ? sanitizeAuditText(input.targetName, MAX_TARGET_NAME_LENGTH)
        : undefined;
    const sanitizedMeta =
      input.metadata !== undefined ? sanitizeAuditMetadata(input.metadata) : undefined;

    try {
      const existing = await this.prisma.auditEvent.findFirst({
        where: { id: eventId, guildId },
      });
      if (!existing) {
        logger.warn({ eventId, guildId }, "Audit intent record not found during finalization.");
        return null;
      }

      const mergedMeta = sanitizedMeta
        ? sanitizeAuditMetadata({
            ...((existing.metadata as Record<string, unknown> | null) ?? {}),
            ...sanitizedMeta,
          })
        : (existing.metadata as Record<string, string | number | boolean> | null);

      const updated = await this.prisma.auditEvent.update({
        where: { id: existing.id },
        data: {
          outcome: input.outcome,
          failureReason: sanitizedReason,
          ...(input.targetPanelId !== undefined ? { targetPanelId: input.targetPanelId } : {}),
          ...(input.targetServerId !== undefined ? { targetServerId: input.targetServerId } : {}),
          ...(sanitizedTargetName !== undefined ? { targetName: sanitizedTargetName } : {}),
          ...(mergedMeta !== undefined && mergedMeta !== null
            ? { metadata: mergedMeta as Prisma.InputJsonValue }
            : {}),
        },
      });

      const record = updated as AuditEventRecord;

      await this.enforceRetentionSafely(guildId);

      if (input.deliverToChannel !== false) {
        await this.deliverToAuditChannelSafely(record);
      }

      return record;
    } catch (error) {
      logger.error(
        {
          eventId,
          guildId,
          intendedOutcome: input.outcome,
          err: error,
        },
        "Failed to finalize persistent audit event; original PENDING intent retained.",
      );
      return null;
    }
  }

  /**
   * Best-effort audit event creation for immediate outcomes (e.g. REJECTED authorization attempts).
   * Never throws if storage is unavailable so error/denial responses always reach the user.
   */
  public async recordEvent(input: RecordAuditInput): Promise<AuditEventRecord | null> {
    const correlationId = input.correlationId ?? randomUUID();
    const sanitizedMetadata = sanitizeAuditMetadata(input.metadata);
    const targetName = sanitizeAuditText(input.targetName, MAX_TARGET_NAME_LENGTH);
    const failureReason = sanitizeAuditText(input.failureReason, MAX_FAILURE_REASON_LENGTH);

    try {
      const created = await this.prisma.auditEvent.create({
        data: {
          guildId: input.guildId,
          actorId: input.actorId,
          action: input.action,
          outcome: input.outcome,
          targetPanelId: input.targetPanelId ?? null,
          targetServerId: input.targetServerId ?? null,
          targetUserId: input.targetUserId ?? null,
          targetRoleId: input.targetRoleId ?? null,
          targetName,
          correlationId,
          failureReason,
          metadata: sanitizedMetadata ? (sanitizedMetadata as Prisma.InputJsonValue) : undefined,
        },
      });

      const record = created as AuditEventRecord;
      await this.enforceRetentionSafely(input.guildId);

      if (input.deliverToChannel !== false && input.outcome !== "PENDING") {
        await this.deliverToAuditChannelSafely(record);
      }

      return record;
    } catch (error) {
      logger.error(
        {
          guildId: input.guildId,
          actorId: input.actorId,
          action: input.action,
          outcome: input.outcome,
          correlationId,
          err: error,
        },
        "Failed to persist audit event.",
      );
      return null;
    }
  }

  public async getConfig(guildId: string): Promise<AuditConfigRecord> {
    const existing = await this.prisma.auditConfig.findUnique({ where: { guildId } });
    if (existing) {
      return existing as AuditConfigRecord;
    }
    return {
      guildId,
      channelId: null,
      retentionDays: DEFAULT_RETENTION_DAYS,
      maxEvents: DEFAULT_MAX_EVENTS,
      updatedBy: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
  }

  public async updateChannel(input: {
    guildId: string;
    actorId: string;
    channelId: string | null;
  }): Promise<AuditConfigRecord> {
    const config = await this.prisma.auditConfig.upsert({
      where: { guildId: input.guildId },
      update: {
        channelId: input.channelId,
        updatedBy: input.actorId,
      },
      create: {
        guildId: input.guildId,
        channelId: input.channelId,
        retentionDays: DEFAULT_RETENTION_DAYS,
        maxEvents: DEFAULT_MAX_EVENTS,
        updatedBy: input.actorId,
      },
    });

    await this.recordEvent({
      guildId: input.guildId,
      actorId: input.actorId,
      action: "audit.channel.update",
      outcome: "CONFIRMED",
      targetName: input.channelId ? `#${input.channelId}` : "Disabled",
      metadata: {
        channelId: input.channelId ?? "none",
      },
      deliverToChannel: Boolean(input.channelId),
    });

    return config as AuditConfigRecord;
  }

  public async updateRetention(input: {
    guildId: string;
    actorId: string;
    retentionDays: number;
    maxEvents?: number;
  }): Promise<{ config: AuditConfigRecord; prunedCount: number }> {
    if (
      !Number.isInteger(input.retentionDays) ||
      input.retentionDays < MIN_RETENTION_DAYS ||
      input.retentionDays > MAX_RETENTION_DAYS
    ) {
      throw new AuditConfigurationError(
        `Retention days must be an integer between ${MIN_RETENTION_DAYS} and ${MAX_RETENTION_DAYS}.`,
      );
    }

    const maxEvents = input.maxEvents ?? DEFAULT_MAX_EVENTS;
    if (!Number.isInteger(maxEvents) || maxEvents < MIN_MAX_EVENTS || maxEvents > MAX_MAX_EVENTS) {
      throw new AuditConfigurationError(
        `Max events must be an integer between ${MIN_MAX_EVENTS} and ${MAX_MAX_EVENTS}.`,
      );
    }

    const config = (await this.prisma.auditConfig.upsert({
      where: { guildId: input.guildId },
      update: {
        retentionDays: input.retentionDays,
        ...(input.maxEvents !== undefined ? { maxEvents } : {}),
        updatedBy: input.actorId,
      },
      create: {
        guildId: input.guildId,
        channelId: null,
        retentionDays: input.retentionDays,
        maxEvents,
        updatedBy: input.actorId,
      },
    })) as AuditConfigRecord;

    const prunedCount = await this.enforceRetention(input.guildId, config);

    await this.recordEvent({
      guildId: input.guildId,
      actorId: input.actorId,
      action: "audit.retention.update",
      outcome: "CONFIRMED",
      metadata: {
        retentionDays: config.retentionDays,
        maxEvents: config.maxEvents,
        prunedCount,
      },
    });

    return { config, prunedCount };
  }

  /**
   * Prunes audit events strictly scoped to `guildId` according to configured retentionDays and maxEvents.
   */
  public async enforceRetention(
    guildId: string,
    providedConfig?: AuditConfigRecord,
  ): Promise<number> {
    const config = providedConfig ?? (await this.getConfig(guildId));
    const retentionDays = Math.min(
      MAX_RETENTION_DAYS,
      Math.max(MIN_RETENTION_DAYS, config.retentionDays),
    );
    const maxEvents = Math.min(MAX_MAX_EVENTS, Math.max(MIN_MAX_EVENTS, config.maxEvents));

    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
    let pruned = 0;

    const expiredResult = await this.prisma.auditEvent.deleteMany({
      where: {
        guildId,
        createdAt: { lt: cutoff },
      },
    });
    pruned += expiredResult.count;

    // Enforce bounded event count per guild in chunks without loading the entire table into memory
    const batchSize = 500;
    for (let iteration = 0; iteration < 100; iteration++) {
      const overflowRows = await this.prisma.auditEvent.findMany({
        where: { guildId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: maxEvents,
        take: batchSize,
        select: { id: true },
      });

      if (overflowRows.length === 0) {
        break;
      }

      const overflowDelete = await this.prisma.auditEvent.deleteMany({
        where: {
          guildId,
          id: { in: overflowRows.map((row) => row.id) },
        },
      });
      pruned += overflowDelete.count;

      if (overflowRows.length < batchSize) {
        break;
      }
    }

    return pruned;
  }

  private async enforceRetentionSafely(guildId: string): Promise<void> {
    try {
      await this.enforceRetention(guildId);
    } catch (error) {
      logger.warn({ guildId, err: error }, "Non-fatal error while enforcing audit retention.");
    }
  }

  public async listEvents(filter: AuditListFilter): Promise<AuditListPage> {
    const pageSize = Math.min(
      MAX_AUDIT_PAGE_SIZE,
      Math.max(1, filter.pageSize ?? DEFAULT_AUDIT_PAGE_SIZE),
    );

    const where: Prisma.AuditEventWhereInput = {
      guildId: filter.guildId,
      ...(filter.actorId ? { actorId: filter.actorId } : {}),
      ...(filter.serverId ? { targetServerId: filter.serverId } : {}),
      ...(filter.action ? { action: filter.action } : {}),
      ...(filter.outcome ? { outcome: filter.outcome } : {}),
    };

    const totalCount = await this.prisma.auditEvent.count({ where });
    const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
    const page = Math.min(totalPages, Math.max(1, filter.page ?? 1));
    const skip = (page - 1) * pageSize;

    const events = await this.prisma.auditEvent.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip,
      take: pageSize,
    });

    return {
      events: events as AuditEventRecord[],
      totalCount,
      page,
      totalPages,
      pageSize,
    };
  }

  private async deliverToAuditChannelSafely(record: AuditEventRecord): Promise<void> {
    if (!this.channelResolver) {
      return;
    }

    try {
      const config = await this.prisma.auditConfig.findUnique({
        where: { guildId: record.guildId },
      });
      if (!config?.channelId) {
        return;
      }

      const channel = await this.channelResolver(record.guildId, config.channelId);
      if (!channel) {
        return;
      }

      const badge = getOutcomeBadge(record.outcome);
      const embed = new EmbedBuilder()
        .setTitle(`Audit: ${record.action}`)
        .setColor(badge.color)
        .addFields(
          { name: "Outcome", value: badge.label, inline: true },
          { name: "Actor", value: `<@${record.actorId}>`, inline: true },
        )
        .setTimestamp(record.createdAt);

      if (record.targetName) {
        embed.addFields({
          name: "Target",
          value: sanitizeAuditText(record.targetName, MAX_TARGET_NAME_LENGTH) ?? "Unknown",
          inline: true,
        });
      }

      if (record.failureReason) {
        embed.addFields({
          name: "Details",
          value: sanitizeAuditText(record.failureReason, MAX_FAILURE_REASON_LENGTH) ?? "No details",
        });
      }

      if (record.correlationId) {
        embed.setFooter({ text: `Correlation ID: ${record.correlationId}` });
      }

      await channel.send({
        embeds: [embed],
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      // Delivery failures MUST NOT erase persistent audit events or fail the completed operation
      logger.warn(
        {
          guildId: record.guildId,
          eventId: record.id,
          action: record.action,
          err: error,
        },
        "Failed to deliver audit event to configured Discord channel; database record preserved.",
      );
    }
  }
}

export const sharedAuditService = new AuditService();
