import { describe, it, expect, vi, beforeEach } from "vitest";
import { PterodactylClient } from "../src/services/pterodactyl/client.js";
import {
  PterodactylServerError,
  PterodactylTimeoutError,
  PterodactylValidationError,
  isBlockedHost,
  validateAndResolveWebsocketUrl,
  validateConsoleCommand,
} from "../src/services/pterodactyl/index.js";
import { PanelCredentialService } from "../src/services/pterodactyl/panelCredentialService.js";
import { ServerMappingService } from "../src/services/serverMappingService.js";
import { AuthorizationService } from "../src/services/authorizationService.js";
import { AuditService } from "../src/services/auditService.js";
import { ConsoleService, type MinimalWebsocket } from "../src/services/consoleService.js";
import { ConsoleWorkflowService } from "../src/services/consoleWorkflowService.js";
import { formatConsoleLogOutput } from "../src/services/consoleFormatting.js";
import { createInMemoryRbacPrisma } from "./helpers/inMemoryRbacPrisma.js";
import * as dbModule from "../src/database/index.js";

function makeServerPayload(overrides?: {
  permissions?: string[];
  isOwner?: boolean;
  isSuspended?: boolean;
  state?: string;
}) {
  return {
    object: "server",
    attributes: {
      server_owner: overrides?.isOwner ?? false,
      identifier: "srv1",
      uuid: "11111111-2222-3333-4444-555555555555",
      name: "Survival SMP",
      node: "eu-node-1",
      description: "Main SMP",
      limits: { memory: 4096, swap: 0, disk: 10240, io: 500, cpu: 200, threads: null },
      feature_limits: { databases: 2, allocations: 2, backups: 3 },
      is_suspended: overrides?.isSuspended ?? false,
      is_installing: false,
      is_transferring: false,
      relationships: {},
    },
    meta: {
      user_permissions: overrides?.permissions ?? ["control.console", "websocket.connect"],
    },
  };
}

function makeStatsPayload(state = "running") {
  return {
    object: "stats",
    attributes: {
      current_state: state,
      is_suspended: false,
      resources: {
        memory_bytes: 512 * 1024 * 1024,
        cpu_absolute: 25,
        disk_bytes: 1024 * 1024 * 1024,
        network_rx_bytes: 1000,
        network_tx_bytes: 2000,
        uptime: 60_000,
      },
    },
  };
}

class FakeWebsocket implements MinimalWebsocket {
  public readyState = 0;
  public onopen: ((ev: unknown) => void) | null = null;
  public onmessage: ((ev: { data: unknown }) => void) | null = null;
  public onerror: ((ev: unknown) => void) | null = null;
  public onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  public sentFrames: string[] = [];
  public closedWith: Array<{ code?: number; reason?: string }> = [];

  constructor(
    public readonly url: string,
    public readonly options?: { headers?: Record<string, string> },
    private readonly onSend?: (ws: FakeWebsocket, data: string) => void,
  ) {
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.onopen?.({});
    });
  }

  public send(data: string): void {
    this.sentFrames.push(data);
    this.onSend?.(this, data);
  }

  public emitMessage(payload: unknown): void {
    const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
    this.onmessage?.({ data: raw });
  }

  public close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedWith.push({ code, reason });
  }
}

describe("Console Command Validation, WebSocket SSRF & Log Sanitization (Phase 03.8)", () => {
  it("validates single-line commands, preserves syntax, and rejects multiline/control/oversized commands", () => {
    expect(validateConsoleCommand('say "Hello @a [tag=vip]"')).toBe('say "Hello @a [tag=vip]"');
    expect(() => validateConsoleCommand("")).toThrow(PterodactylValidationError);
    expect(() => validateConsoleCommand("   ")).toThrow(PterodactylValidationError);
    expect(() => validateConsoleCommand("say one\nsay two")).toThrow(PterodactylValidationError);
    expect(() => validateConsoleCommand("say one\rsay two")).toThrow(PterodactylValidationError);
    expect(() => validateConsoleCommand("say \x1b[31mred")).toThrow(PterodactylValidationError);
    expect(() => validateConsoleCommand("a".repeat(2001))).toThrow(PterodactylValidationError);
  });

  it("blocks metadata, IPv4-mapped IPv6, non-wss schemes, and DNS-rebinding targets for WebSockets", async () => {
    expect(isBlockedHost("::ffff:169.254.169.254")).toBe(true);
    expect(isBlockedHost("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedHost("::ffff:7f00:1")).toBe(true);
    expect(isBlockedHost("febf::1")).toBe(true);

    await expect(
      validateAndResolveWebsocketUrl("ws://node.example.com:8080/api/servers/1/ws"),
    ).rejects.toThrow(/Unsupported WebSocket protocol/);

    await expect(
      validateAndResolveWebsocketUrl("wss://169.254.169.254/api/servers/1/ws", {
        allowPrivateNetworks: true,
      }),
    ).rejects.toThrow(/blocked by network SSRF policy/);

    await expect(
      validateAndResolveWebsocketUrl("wss://user:pass@node.example.com:8080/ws"),
    ).rejects.toThrow(/embed credentials/);

    await expect(
      validateAndResolveWebsocketUrl("wss://rebind.attacker.example:8080/ws", {
        dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
      }),
    ).rejects.toThrow(/resolved to a blocked network address/);

    // Legitimate Wings node hosted on separate FQDN passes with public IP resolution
    const valid = await validateAndResolveWebsocketUrl(
      "wss://eu-wings-02.example.com:8080/api/servers/uuid/ws",
      {
        dnsLookup: async () => [{ address: "203.0.113.45", family: 4 }],
      },
    );
    expect(valid.url.hostname).toBe("eu-wings-02.example.com");
    expect(valid.resolvedIps).toEqual(["203.0.113.45"]);
  });

  it("strips ANSI/control chars, breaks code-block injections, neutralizes mentions, redacts secrets, and creates attachment when oversized", () => {
    const raw = [
      "\x1b[32m[INFO] Server started with token ptlc_1234567890abcdef and jwt-secret-xyz",
      "Chat <user> said: @everyone ```hacked``` Bearer eyJhbGciOi.payload123.sig456789 <@&999999>",
      "Config PASSWORD=superSecretPassword123 url=https://admin:hunter2@panel.example.com",
    ];
    const inline = formatConsoleLogOutput({
      rawChunks: raw,
      requestedLines: 50,
      serverIdentifier: "srv1",
      extraSecrets: ["jwt-secret-xyz"],
    });

    expect(inline.useAttachment).toBe(false);
    expect(inline.inlineContent).not.toContain("\x1b[");
    expect(inline.inlineContent).not.toContain("ptlc_1234567890abcdef");
    expect(inline.inlineContent).not.toContain("jwt-secret-xyz");
    expect(inline.inlineContent).not.toContain("superSecretPassword123");
    expect(inline.inlineContent).not.toContain("hunter2");
    expect(inline.inlineContent).not.toContain("eyJhbGciOi");
    expect(inline.inlineContent).toContain("@\u200beveryone");
    expect(inline.inlineContent).toContain("<@\u200b&999999>");
    expect(inline.inlineContent).not.toContain("```hacked```");

    // Large output switches cleanly to in-memory Buffer attachment capped to lines
    const manyLines = Array.from(
      { length: 180 },
      (_, i) => `Line ${i + 1}: ticking chunk data ${"x".repeat(30)}`,
    );
    const large = formatConsoleLogOutput({
      rawChunks: [manyLines.join("\n")],
      requestedLines: 100,
      serverIdentifier: "srv1",
    });
    expect(large.useAttachment).toBe(true);
    expect(large.lineCount).toBe(100);
    expect(large.truncated).toBe(true);
    expect(Buffer.isBuffer(large.attachmentBuffer)).toBe(true);
    expect(large.attachmentBuffer!.toString("utf8")).toContain("Line 180");
    expect(large.attachmentBuffer!.toString("utf8")).not.toContain("Line 80:");
  });
});

describe("ConsoleService & ConsoleWorkflowService Security, Execution & Logs (Phase 03.8)", () => {
  const GUILD_ID = "guild-1";
  const SECRET_WS_JWT = "eyJhbGciOiJIUzI1NiJ9.dGVzdHBheWxvYWQ.c2lnbmF0dXJlMTIz";

  let db: ReturnType<typeof createInMemoryRbacPrisma>;
  let authService: AuthorizationService;
  let auditService: AuditService;
  let mappingService: ServerMappingService;
  let clientMock: {
    baseUrl: URL;
    allowPrivateNetworks: boolean;
    postCalls: Array<{ path: string; body: unknown; options: unknown }>;
    client: PterodactylClient;
  };

  beforeEach(async () => {
    vi.spyOn(dbModule, "isDatabaseConnected").mockReturnValue(true);
    db = createInMemoryRbacPrisma();
    db.seedServerMapping({
      id: "map-1",
      guildId: GUILD_ID,
      panelConnectionId: "p1",
      serverName: "SMP",
    });
    authService = new AuthorizationService({ prismaClient: db.prisma });
    auditService = new AuditService({ prismaClient: db.prisma });

    await authService.setupGuild({
      guildId: GUILD_ID,
      actorId: "owner-1",
      context: { guildId: GUILD_ID, userId: "owner-1", roleIds: [], guildOwnerId: "owner-1" },
      adminRoleId: "role-admin",
      operatorRoleId: "role-op",
      viewerRoleId: "role-viewer",
    });

    mappingService = {
      getMapping: vi.fn(async (gid: string, mid: string) => {
        const found = db.state.serverMappings.get(mid);
        if (!found || found.guildId !== gid) throw new Error("Not found");
        return {
          ...found,
          panelName: "EU Panel",
          panelUrl: "https://panel.example.com",
          pterodactylServerId: "srv1",
          pterodactylUuid: "11111111-2222-3333-4444-555555555555",
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      }),
      resolveMapping: vi.fn(async (gid: string, input: string) => {
        const found = db.state.serverMappings.get(input);
        if (!found || found.guildId !== gid) return null;
        return {
          ...found,
          panelName: "EU Panel",
          panelUrl: "https://panel.example.com",
          pterodactylServerId: "srv1",
          pterodactylUuid: "11111111-2222-3333-4444-555555555555",
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      }),
      searchMappings: vi.fn(async () => [
        {
          id: "map-1",
          guildId: GUILD_ID,
          panelConnectionId: "p1",
          panelName: "EU Panel",
          panelUrl: "https://panel.example.com",
          pterodactylServerId: "srv1",
          pterodactylUuid: "uuid-1",
          serverName: "SMP",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ]),
    } as unknown as ServerMappingService;

    const postCalls: Array<{ path: string; body: unknown; options: unknown }> = [];
    const client = {
      baseUrl: new URL("https://panel.example.com"),
      allowPrivateNetworks: false,
      servers: {
        getServer: vi.fn(async () => makeServerPayload()),
        getServerResources: vi.fn(async () => makeStatsPayload("running")),
        sendConsoleCommand: vi.fn(async (serverId: string, command: string) => {
          postCalls.push({
            path: `/api/client/servers/${serverId}/command`,
            body: { command },
            options: { retryUnsafeMethods: false },
          });
        }),
        getWebsocketDetails: vi.fn(async () => ({
          token: SECRET_WS_JWT,
          socket: "wss://eu-wings.example.com:8080/api/servers/uuid-1/ws",
        })),
      },
    } as unknown as PterodactylClient;

    clientMock = {
      baseUrl: new URL("https://panel.example.com"),
      allowPrivateNetworks: false,
      postCalls,
      client,
    };
  });

  function makeCredentialService() {
    return {
      executeWithClient: vi.fn(
        async (_gid: string, _pid: string, fn: (c: PterodactylClient) => Promise<unknown>) =>
          fn(clientMock.client),
      ),
    } as unknown as PanelCredentialService;
  }

  it("executes authorized console command without retrying POST, flags uncertain timeout outcomes, and records redacted audit trail", async () => {
    const consoleService = new ConsoleService({
      credentialService: makeCredentialService(),
      mappingService,
      commandCooldownMs: 0,
    });
    const workflow = new ConsoleWorkflowService({
      authService,
      auditService,
      mappingService,
      consoleService,
    });

    const replies: unknown[] = [];
    const interaction = {
      id: "int-cmd-1",
      guildId: GUILD_ID,
      guild: { ownerId: "owner-1" },
      user: { id: "op-1" },
      member: {
        roles: { cache: new Map([["role-op", { id: "role-op" }]]) },
        permissions: { has: () => false },
      },
      deferred: false,
      replied: false,
      deferReply: vi.fn(async () => {
        interaction.deferred = true;
      }),
      editReply: vi.fn(async (p: unknown) => replies.push(p)),
      reply: vi.fn(async (p: unknown) => replies.push(p)),
      followUp: vi.fn(async (p: unknown) => replies.push(p)),
      options: {
        getString: (name: string) => (name === "server" ? "map-1" : "say SuperSecretCommandArg"),
      },
    };

    await workflow.handleCommand(interaction as never);
    expect(clientMock.postCalls).toHaveLength(1);
    expect(clientMock.postCalls[0]).toEqual({
      path: "/api/client/servers/srv1/command",
      body: { command: "say SuperSecretCommandArg" },
      options: { retryUnsafeMethods: false },
    });
    expect(JSON.stringify(replies[0])).toContain("accepted by the Pterodactyl panel");
    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });

    // Duplicate interaction ID MUST be rejected cleanly
    const dupReplies: unknown[] = [];
    await workflow.handleCommand({
      ...interaction,
      deferred: false,
      replied: false,
      reply: vi.fn(async (p: unknown) => dupReplies.push(p)),
    } as never);
    expect(JSON.stringify(dupReplies[0])).toContain("Duplicate");
    expect(clientMock.postCalls).toHaveLength(1);

    // Verify audit event NEVER stores raw command string!
    const events = db.state.auditEvents.filter((e) => e.action === "console.command");
    expect(events).toHaveLength(1);
    expect(events[0]?.outcome).toBe("ACCEPTED");
    expect(JSON.stringify(events[0])).not.toContain("SuperSecretCommandArg");

    // Viewer is denied by default
    const viewerReplies: unknown[] = [];
    await workflow.handleCommand({
      ...interaction,
      id: "int-cmd-viewer",
      user: { id: "viewer-1" },
      member: {
        roles: { cache: new Map([["role-viewer", { id: "role-viewer" }]]) },
        permissions: { has: () => false },
      },
      deferred: false,
      replied: false,
      deferReply: vi.fn(),
      reply: vi.fn(async (p: unknown) => viewerReplies.push(p)),
    } as never);
    expect(JSON.stringify(viewerReplies[0])).toContain("Permission Denied");

    // Timeout during POST /command produces honest "uncertain" outcome without retry
    vi.spyOn(clientMock.client.servers, "sendConsoleCommand").mockRejectedValueOnce(
      new PterodactylTimeoutError("Timed out after 10000ms"),
    );
    const uncertain = await consoleService.executeConsoleCommand({
      guildId: GUILD_ID,
      actorId: "op-1",
      mappingId: "map-1",
      command: "save-all",
    });
    expect(uncertain.outcome).toBe("uncertain");

    vi.spyOn(clientMock.client.servers, "sendConsoleCommand").mockRejectedValueOnce(
      new PterodactylServerError("Server must be online", { statusCode: 502 }),
    );
    const badGw = await consoleService.executeConsoleCommand({
      guildId: GUILD_ID,
      actorId: "op-1",
      mappingId: "map-1",
      command: "save-all",
    });
    expect(badGw.outcome).toBe("incompatible_state");
  });

  it("authenticates short-lived Wings WebSocket, fetches bounded logs cleanly, closes socket, and blocks oversized/token-error frames", async () => {
    let createdSocket: FakeWebsocket | null = null;
    const consoleService = new ConsoleService({
      credentialService: makeCredentialService(),
      mappingService,
      dnsLookup: async () => [{ address: "203.0.113.50", family: 4 }],
      logsCooldownMs: 0,
      wsIdleSettleMs: 60,
      wsEmptyWaitMs: 120,
      maxTotalWsBytes: 256,
      websocketFactory: (url, opts) => {
        createdSocket = new FakeWebsocket(url, opts, (ws, raw) => {
          const parsed = JSON.parse(raw) as { event: string; args?: unknown[] };
          if (parsed.event === "auth") {
            expect(parsed.args?.[0]).toBe(SECRET_WS_JWT);
            expect(opts?.headers?.Origin).toBe("https://panel.example.com");
            // Never pass panel API key to Wings
            expect(raw).not.toContain("Authorization");
            ws.emitMessage({ event: "auth success" });
          } else if (parsed.event === "send logs") {
            ws.emitMessage({
              event: "console output",
              args: [`\x1b[33m[Server] Started token=${SECRET_WS_JWT}`],
            });
            ws.emitMessage({
              event: "console output",
              args: ["[Server] Ready for @everyone players!"],
            });
          }
        });
        return createdSocket;
      },
    });

    const res = await consoleService.fetchRecentLogs({
      guildId: GUILD_ID,
      actorId: "op-1",
      mappingId: "map-1",
      lines: 50,
    });

    expect(res.outcome).toBe("retrieved");
    expect(createdSocket!.closedWith.length).toBeGreaterThanOrEqual(1);
    expect(res.logs?.inlineContent).not.toContain(SECRET_WS_JWT);
    expect(res.logs?.inlineContent).not.toContain("\x1b[");
    expect(res.logs?.inlineContent).toContain("@\u200beveryone");
    expect(consoleService.getStats().activeWsGlobal).toBe(0);

    // JWT error terminates immediately without reconnect loops
    const jwtFailService = new ConsoleService({
      credentialService: makeCredentialService(),
      mappingService,
      dnsLookup: async () => [{ address: "203.0.113.50", family: 4 }],
      logsCooldownMs: 0,
      websocketFactory: (url, opts) =>
        new FakeWebsocket(url, opts, (ws, raw) => {
          const parsed = JSON.parse(raw) as { event: string };
          if (parsed.event === "auth") {
            ws.emitMessage({ event: "jwt error", args: ["expired"] });
          }
        }),
    });

    const failRes = await jwtFailService.fetchRecentLogs({
      guildId: GUILD_ID,
      actorId: "op-1",
      mappingId: "map-1",
    });
    expect(failRes.outcome).toBe("ws_error");
    expect(failRes.message).toContain("rejected or expired");
    expect(jwtFailService.getStats().activeWsGlobal).toBe(0);
  });

  it("enforces Wings control.console denial and shuts down active WebSockets cleanly", async () => {
    vi.spyOn(clientMock.client.servers, "getServer").mockResolvedValueOnce(
      makeServerPayload({ permissions: ["websocket.connect"], isOwner: false }) as never,
    );
    const consoleService = new ConsoleService({
      credentialService: makeCredentialService(),
      mappingService,
      commandCooldownMs: 0,
      logsCooldownMs: 0,
    });

    const denied = await consoleService.executeConsoleCommand({
      guildId: GUILD_ID,
      actorId: "op-1",
      mappingId: "map-1",
      command: "stop",
    });
    expect(denied.outcome).toBe("insufficient_permissions");

    // Stop cancels in-flight WebSocket cleanly
    const hangingWsService = new ConsoleService({
      credentialService: makeCredentialService(),
      mappingService,
      dnsLookup: async () => [{ address: "203.0.113.50", family: 4 }],
      logsCooldownMs: 0,
      wsTotalTimeoutMs: 10_000,
      websocketFactory: (url, opts) => new FakeWebsocket(url, opts), // never responds
    });

    const pending = hangingWsService.fetchRecentLogs({
      guildId: GUILD_ID,
      actorId: "op-1",
      mappingId: "map-1",
    });
    await new Promise((r) => setTimeout(r, 15));
    hangingWsService.stop();
    const stoppedRes = await pending;
    expect(stoppedRes.outcome).toBe("ws_error");
    expect(hangingWsService.getStats().activeWsGlobal).toBe(0);
  });

  it("coordinates with ServerPowerService active locks to reject console ops during in-flight power transitions", async () => {
    const sharedPowerMock = {
      getActiveLock: vi.fn().mockReturnValue({
        guildId: GUILD_ID,
        mappingId: "map-1",
        signal: "stop",
        startedAt: Date.now(),
      }),
    };
    const coordinated = new ConsoleService({
      credentialService: makeCredentialService(),
      mappingService,
      powerService: sharedPowerMock as never,
      commandCooldownMs: 0,
      logsCooldownMs: 0,
    });

    const cmdConflict = await coordinated.executeConsoleCommand({
      guildId: GUILD_ID,
      actorId: "op-1",
      mappingId: "map-1",
      command: "save-all",
    });
    expect(cmdConflict.outcome).toBe("conflict");
    expect(cmdConflict.message).toContain("stop");

    const logsConflict = await coordinated.fetchRecentLogs({
      guildId: GUILD_ID,
      actorId: "op-1",
      mappingId: "map-1",
    });
    expect(logsConflict.outcome).toBe("conflict");
    expect(logsConflict.message).toContain("stop");
  });
});
