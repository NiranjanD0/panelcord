import { describe, expect, it, vi, beforeEach } from "vitest";
import type { PrismaClient } from "../src/database/generated/client.ts";
import {
  AuditConfigurationError,
  AuditPersistenceError,
  AuditService,
  sanitizeAuditMetadata,
  sanitizeAuditText,
} from "../src/services/auditService.js";
import { AuthorizationService } from "../src/services/authorizationService.js";
import { createInMemoryRbacPrisma } from "./helpers/inMemoryRbacPrisma.js";

describe("AuditService & Persistent Audit Reliability (Phase 03.5)", () => {
  const GUILD_A = "guild-a";
  const GUILD_B = "guild-b";
  const ACTOR = "user-actor";

  let db: ReturnType<typeof createInMemoryRbacPrisma>;
  let auditService: AuditService;

  beforeEach(() => {
    db = createInMemoryRbacPrisma();
    auditService = new AuditService({ prismaClient: db.prisma });
  });

  it("persists two-phase PENDING intent before mutation and finalizes ACCEPTED vs CONFIRMED vs UNCERTAIN outcomes", async () => {
    const intent = await auditService.recordPendingIntent({
      guildId: GUILD_A,
      actorId: ACTOR,
      action: "server.power.restart",
      targetServerId: "srv-1",
      targetName: "Survival Node",
      metadata: {
        signal: "restart",
        apiKey: "ptlc_SECRET_MUST_NOT_BE_STORED",
      },
    });

    expect(intent.outcome).toBe("PENDING");
    expect(intent.correlationId).toBeTruthy();
    expect(JSON.stringify(intent.metadata)).not.toContain("ptlc_");

    const finalized = await auditService.finalizeOutcome(intent.id, GUILD_A, {
      outcome: "ACCEPTED",
      metadata: { precheckState: "running" },
    });
    expect(finalized?.outcome).toBe("ACCEPTED");
    expect(finalized?.metadata).toEqual({
      signal: "restart",
      precheckState: "running",
    });

    const uncertainIntent = await auditService.recordPendingIntent({
      guildId: GUILD_A,
      actorId: ACTOR,
      action: "server.power.stop",
      targetServerId: "srv-1",
    });
    const uncertain = await auditService.finalizeOutcome(uncertainIntent.id, GUILD_A, {
      outcome: "UNCERTAIN",
      failureReason: "Request timed out after power POST was sent.",
    });
    expect(uncertain?.outcome).toBe("UNCERTAIN");
  });

  it("fails closed on recordPendingIntent when persistent audit storage is unavailable", async () => {
    const brokenPrisma = {
      auditEvent: {
        create: async () => {
          throw new Error("PostgreSQL offline");
        },
      },
    } as unknown as PrismaClient;

    const brokenAudit = new AuditService({ prismaClient: brokenPrisma });
    await expect(
      brokenAudit.recordPendingIntent({
        guildId: GUILD_A,
        actorId: ACTOR,
        action: "server.power.kill",
      }),
    ).rejects.toThrow(AuditPersistenceError);
  });

  it("preserves original PENDING intent without throwing when finalizeOutcome DB write fails", async () => {
    const intent = await auditService.recordPendingIntent({
      guildId: GUILD_A,
      actorId: ACTOR,
      action: "server.power.start",
      targetServerId: "srv-1",
    });

    const updateSpy = vi
      .spyOn(db.prisma.auditEvent, "update")
      .mockRejectedValueOnce(new Error("Transient DB blip"));

    const result = await auditService.finalizeOutcome(intent.id, GUILD_A, {
      outcome: "ACCEPTED",
    });
    expect(result).toBeNull();
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(db.state.auditEvents.find((e) => e.id === intent.id)?.outcome).toBe("PENDING");
  });

  it("redacts API tokens/headers, neutralizes mentions, drops non-allowlisted keys, and bounds metadata", () => {
    const text = sanitizeAuditText(
      "Error using ptlc_abcdef123456 Bearer secret.tok https://u:pass@panel.io for @everyone\nline2",
      200,
    );
    expect(text).not.toContain("ptlc_abcdef123456");
    expect(text).not.toContain("secret.tok");
    expect(text).not.toContain("u:pass@");
    expect(text).not.toContain("@everyone");
    expect(text).toContain("@\u200beveryone");

    const hugeMeta = sanitizeAuditMetadata({
      panelName: "MyPanel",
      apiKey: "ptlc_leak",
      headers: { Authorization: "Bearer xyz" },
      reasonCode: "x".repeat(300),
    });
    expect(hugeMeta).not.toHaveProperty("apiKey");
    expect(hugeMeta).not.toHaveProperty("headers");
    expect((hugeMeta?.reasonCode as string).length).toBeLessThanOrEqual(200);
  });

  it("isolates audit events across guilds, supports filtering/pagination, and preserves history after server deletion", async () => {
    db.seedServerMapping({ id: "srv-del", guildId: GUILD_A, serverName: "Ephemeral" });
    const authService = new AuthorizationService({ prismaClient: db.prisma });
    await authService.setupGuild({
      guildId: GUILD_A,
      actorId: "owner-a",
      context: { guildId: GUILD_A, userId: "owner-a", roleIds: [], guildOwnerId: "owner-a" },
      adminRoleId: "role-a",
    });
    await authService.assignRole({
      guildId: GUILD_A,
      actorId: "owner-a",
      context: { guildId: GUILD_A, userId: "owner-a", roleIds: [], guildOwnerId: "owner-a" },
      roleId: "role-srv",
      level: "VIEWER",
      serverMappingId: "srv-del",
    });

    await auditService.recordEvent({
      guildId: GUILD_A,
      actorId: "user-1",
      action: "server.power.start",
      outcome: "ACCEPTED",
      targetServerId: "srv-del",
      targetName: "Ephemeral",
    });
    await auditService.recordEvent({
      guildId: GUILD_A,
      actorId: "user-2",
      action: "authorization.denied",
      outcome: "REJECTED",
      targetServerId: "srv-keep",
    });
    await auditService.recordEvent({
      guildId: GUILD_B,
      actorId: "user-b",
      action: "panel.connect",
      outcome: "CONFIRMED",
    });

    // Delete server mapping (cascades RBAC server assignments, must NOT delete AuditEvent!)
    db.deleteServerMapping("srv-del");
    expect(db.state.guildRoleAssignments.size).toBe(1); // role-a remains, role-srv cascaded

    const guildAAll = await auditService.listEvents({ guildId: GUILD_A, pageSize: 1 });
    expect(guildAAll.totalCount).toBe(2);
    expect(guildAAll.totalPages).toBe(2);

    const guildAFiltered = await auditService.listEvents({
      guildId: GUILD_A,
      serverId: "srv-del",
      outcome: "ACCEPTED",
    });
    expect(guildAFiltered.totalCount).toBe(1);
    expect(guildAFiltered.events[0]?.targetServerId).toBe("srv-del");
    expect(guildAFiltered.events[0]?.targetName).toBe("Ephemeral");
  });

  it("enforces bounded retention days and maxEvents without affecting other guilds", async () => {
    const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    await db.prisma.auditEvent.create({
      data: {
        guildId: GUILD_A,
        actorId: ACTOR,
        action: "panel.connect",
        outcome: "CONFIRMED",
        createdAt: oldDate,
      },
    });
    await db.prisma.auditEvent.create({
      data: {
        guildId: GUILD_B,
        actorId: ACTOR,
        action: "panel.connect",
        outcome: "CONFIRMED",
        createdAt: oldDate,
      },
    });

    await expect(
      auditService.updateRetention({ guildId: GUILD_A, actorId: ACTOR, retentionDays: 0 }),
    ).rejects.toThrow(AuditConfigurationError);

    const res = await auditService.updateRetention({
      guildId: GUILD_A,
      actorId: ACTOR,
      retentionDays: 30,
      maxEvents: 100,
    });
    expect(res.prunedCount).toBe(1);

    // Guild B old event untouched
    const guildBPage = await auditService.listEvents({ guildId: GUILD_B });
    expect(guildBPage.totalCount).toBe(1);
  });

  it("delivers sanitized audit embeds with disabled mentions and preserves DB records if channel delivery fails", async () => {
    const sendMock = vi.fn().mockRejectedValueOnce(new Error("Missing Permissions"));
    auditService.setChannelResolver(async () => ({ send: sendMock }));

    await auditService.updateChannel({
      guildId: GUILD_A,
      actorId: ACTOR,
      channelId: "chan-audit",
    });

    const saved = await auditService.recordEvent({
      guildId: GUILD_A,
      actorId: ACTOR,
      action: "server.power.kill",
      outcome: "ACCEPTED",
      targetName: "MC @everyone ptlc_topsecret",
    });

    expect(saved).not.toBeNull();
    expect(sendMock).toHaveBeenCalledWith(
      expect.objectContaining({
        allowedMentions: { parse: [] },
        embeds: expect.any(Array),
      }),
    );

    const persisted = await auditService.listEvents({
      guildId: GUILD_A,
      action: "server.power.kill",
    });
    expect(persisted.totalCount).toBe(1);
    expect(persisted.events[0]?.targetName).toContain("@\u200beveryone");
    expect(persisted.events[0]?.targetName).not.toContain("ptlc_topsecret");
  });

  it("prunes more than 500 overflow events cleanly across chunked batches", async () => {
    for (let i = 0; i < 650; i++) {
      await db.prisma.auditEvent.create({
        data: {
          guildId: GUILD_A,
          actorId: ACTOR,
          action: "panel.status",
          outcome: "CONFIRMED",
        },
      });
    }

    const res = await auditService.updateRetention({
      guildId: GUILD_A,
      actorId: ACTOR,
      retentionDays: 30,
      maxEvents: 100,
    });
    expect(res.prunedCount).toBe(550);
    const remaining = await auditService.listEvents({ guildId: GUILD_A });
    // recordEvent immediately runs enforceRetention, capping total stored events at maxEvents=100
    expect(remaining.totalCount).toBe(100);
  });
});
