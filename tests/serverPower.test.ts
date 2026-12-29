import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  PermissionFlagsBits,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type StringSelectMenuInteraction,
} from "discord.js";
import { PterodactylClient } from "../src/services/pterodactyl/client.js";
import { ServerDetailService } from "../src/services/pterodactyl/serverDetailService.js";
import {
  ServerPowerService,
  type ServerInspectionResult,
} from "../src/services/serverPowerService.js";
import {
  BoundedSessionStore,
  ServerWorkflowService,
  registerServerInteractions,
} from "../src/services/serverWorkflowService.js";
import {
  ServerMappingService,
  type ServerMappingWithPanel,
} from "../src/services/serverMappingService.js";
import { PanelCredentialService } from "../src/services/pterodactyl/panelCredentialService.js";
import { InteractionDispatcher } from "../src/interactions/dispatcher.js";
import {
  PterodactylError,
  PterodactylForbiddenError,
  PterodactylNetworkError,
  PterodactylServerError,
  PterodactylTimeoutError,
  PterodactylValidationError,
  ServerMappingNotFoundError,
} from "../src/services/pterodactyl/errors/index.js";
import {
  POWER_SIGNALS,
  type NormalizedServer,
  type NormalizedServerDetails,
  type NormalizedServerResources,
  type PowerSignal,
  type PterodactylServerAttributes,
} from "../src/services/pterodactyl/types/index.js";
import { normalizeServerResources } from "../src/services/pterodactyl/serverDetailService.js";
import { AuthorizationService } from "../src/services/authorizationService.js";
import { AuditService } from "../src/services/auditService.js";
import { createInMemoryRbacPrisma } from "./helpers/inMemoryRbacPrisma.js";

function makeServer(overrides?: Partial<NormalizedServer>): NormalizedServer {
  return {
    identifier: "srv1001",
    uuid: "11111111-1111-4111-8111-111111111111",
    name: "Production Survival",
    description: "Main survival realm",
    node: "eu-node-01",
    isOwner: true,
    permissions: ["*"],
    sftp: { ip: "10.10.10.2", port: 2022 },
    limits: {
      memory: 4096,
      swap: 0,
      disk: 20480,
      io: 500,
      cpu: 200,
      threads: null,
    },
    featureLimits: {
      databases: 2,
      allocations: 1,
      backups: 3,
    },
    isSuspended: false,
    isInstalling: false,
    isTransferring: false,
    ...overrides,
  };
}

function makeResources(overrides?: Partial<NormalizedServerResources>): NormalizedServerResources {
  return {
    currentState: "running",
    isSuspended: false,
    memoryBytes: 1073741824, // 1 GiB
    cpuPercentage: 45.25,
    diskBytes: 5368709120, // 5 GiB
    networkRxBytes: 104857600, // 100 MiB
    networkTxBytes: 209715200, // 200 MiB
    uptimeMs: 3665000, // 1h 1m 5s
    memoryLimitBytes: 4294967296,
    diskLimitBytes: 21474836480,
    isMemoryUnlimited: false,
    isDiskUnlimited: false,
    isCpuUnlimited: false,
    ...overrides,
  };
}

function makeMapping(
  id: string,
  guildId: string,
  overrides?: Partial<ServerMappingWithPanel>,
): ServerMappingWithPanel {
  return {
    id,
    guildId,
    panelConnectionId: "conn-eu-1",
    panelName: "EU Panel",
    panelUrl: "https://eu.panel.example.com",
    pterodactylServerId: "srv1001",
    pterodactylUuid: "11111111-1111-4111-8111-111111111111",
    serverName: "Production Survival",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

function makeRawServerItem(identifier = "srv1001"): {
  object: "server";
  attributes: PterodactylServerAttributes;
  meta: { is_server_owner: boolean; user_permissions: string[] };
} {
  return {
    object: "server",
    attributes: {
      server_owner: true,
      identifier,
      uuid: "11111111-1111-4111-8111-111111111111",
      name: "Production Survival",
      node: "eu-node-01",
      limits: { memory: 4096, swap: 0, disk: 20480, io: 500, cpu: 200, threads: null },
      feature_limits: { databases: 2, allocations: 1, backups: 3 },
      is_suspended: false,
      is_installing: false,
      is_transferring: false,
    },
    meta: { is_server_owner: true, user_permissions: ["*"] },
  };
}

function createMockCommand(options: {
  guildId?: string | null;
  userId?: string;
  subcommand: string;
  serverQuery?: string | null;
  hasManageGuild?: boolean;
}): ChatInputCommandInteraction {
  const {
    guildId = "guild_1",
    userId = "user_admin",
    subcommand,
    serverQuery = null,
    hasManageGuild = true,
  } = options;

  const mock = {
    isChatInputCommand: () => true,
    isButton: () => false,
    isAnySelectMenu: () => false,
    isModalSubmit: () => false,
    isAutocomplete: () => false,
    guildId,
    user: { id: userId },
    memberPermissions: {
      has: vi.fn((perm) => (perm === PermissionFlagsBits.ManageGuild ? hasManageGuild : false)),
    },
    options: {
      getSubcommand: vi.fn().mockReturnValue(subcommand),
      getString: vi.fn((key: string) => (key === "server" ? serverQuery : null)),
    },
    reply: vi.fn().mockImplementation(async () => {
      mock.replied = true;
    }),
    deferReply: vi.fn().mockImplementation(async () => {
      mock.deferred = true;
    }),
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    replied: false,
    deferred: false,
  } as unknown as ChatInputCommandInteraction;

  return mock;
}

function createMockButton(options: {
  guildId?: string | null;
  userId?: string;
  customId: string;
  hasManageGuild?: boolean;
}): ButtonInteraction {
  const { guildId = "guild_1", userId = "user_admin", customId, hasManageGuild = true } = options;

  const mock = {
    isChatInputCommand: () => false,
    isButton: () => true,
    isAnySelectMenu: () => false,
    isModalSubmit: () => false,
    isAutocomplete: () => false,
    customId,
    guildId,
    user: { id: userId },
    memberPermissions: {
      has: vi.fn((perm) => (perm === PermissionFlagsBits.ManageGuild ? hasManageGuild : false)),
    },
    reply: vi.fn().mockImplementation(async () => {
      mock.replied = true;
    }),
    deferUpdate: vi.fn().mockImplementation(async () => {
      mock.deferred = true;
    }),
    update: vi.fn().mockImplementation(async () => {
      mock.replied = true;
    }),
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    replied: false,
    deferred: false,
  } as unknown as ButtonInteraction;

  return mock;
}

function createMockSelect(options: {
  guildId?: string | null;
  userId?: string;
  customId: string;
  values: string[];
  hasManageGuild?: boolean;
}): StringSelectMenuInteraction {
  const {
    guildId = "guild_1",
    userId = "user_admin",
    customId,
    values,
    hasManageGuild = true,
  } = options;

  const mock = {
    isChatInputCommand: () => false,
    isButton: () => false,
    isAnySelectMenu: () => true,
    isModalSubmit: () => false,
    isAutocomplete: () => false,
    customId,
    guildId,
    user: { id: userId },
    values,
    memberPermissions: {
      has: vi.fn((perm) => (perm === PermissionFlagsBits.ManageGuild ? hasManageGuild : false)),
    },
    reply: vi.fn().mockImplementation(async () => {
      mock.replied = true;
    }),
    deferUpdate: vi.fn().mockImplementation(async () => {
      mock.deferred = true;
    }),
    update: vi.fn().mockImplementation(async () => {
      mock.replied = true;
    }),
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    replied: false,
    deferred: false,
  } as unknown as StringSelectMenuInteraction;

  return mock;
}

describe("Server Power Management & Resource Inspection (Phase 03.4)", () => {
  const GUILD_A = "guild_1";
  const GUILD_B = "guild_2";
  const USER_A = "user_admin";
  const USER_B = "user_other";
  const API_KEY = "ptlc_secret_power_token_never_leak";

  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  describe("Pterodactyl Power Endpoint (POST /api/client/servers/{server}/power)", () => {
    it("sends valid power signals to the exact endpoint with Bearer auth and handles HTTP 204", async () => {
      const fetchMock = vi.fn().mockImplementation(async () => new Response(null, { status: 204 }));
      globalThis.fetch = fetchMock;

      const client = new PterodactylClient({
        baseUrl: "https://panel.example.com",
        apiKey: API_KEY,
        retry: { maxRetries: 3 },
      });

      for (const signal of POWER_SIGNALS) {
        await client.servers.sendPowerSignal("srv1001", signal);
      }

      expect(fetchMock).toHaveBeenCalledTimes(4);
      for (let i = 0; i < POWER_SIGNALS.length; i++) {
        const [url, init] = fetchMock.mock.calls[i]!;
        expect(String(url)).toBe("https://panel.example.com/api/client/servers/srv1001/power");
        expect(init.method).toBe("POST");
        expect(JSON.parse(init.body)).toEqual({ signal: POWER_SIGNALS[i] });
        expect(init.headers.Authorization).toBe(`Bearer ${API_KEY}`);
      }
    });

    it("rejects invalid server identifiers and invalid signals before making network calls", async () => {
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock;

      const client = new PterodactylClient({
        baseUrl: "https://panel.example.com",
        apiKey: API_KEY,
      });

      await expect(client.servers.sendPowerSignal("../admin", "start")).rejects.toThrow(
        PterodactylValidationError,
      );
      await expect(
        client.servers.sendPowerSignal("srv1001", "nuke" as PowerSignal),
      ).rejects.toThrow(PterodactylValidationError);

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("never retries unsafe power POST requests even on transient 502/504/429/network failures", async () => {
      const client = new PterodactylClient({
        baseUrl: "https://panel.example.com",
        apiKey: API_KEY,
        retry: { maxRetries: 5, baseDelayMs: 1 },
      });

      globalThis.fetch = vi.fn().mockResolvedValue(new Response("", { status: 502 }));
      await expect(client.servers.sendPowerSignal("srv1001", "start")).rejects.toThrow();
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);

      globalThis.fetch = vi.fn().mockRejectedValue(new TypeError("socket hang up"));
      await expect(client.servers.sendPowerSignal("srv1001", "restart")).rejects.toThrow();
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });
  });

  describe("ServerPowerService Semantics, Safety & Concurrency", () => {
    let mappingA: ServerMappingWithPanel;
    let mockCredentialService: PanelCredentialService;
    let mockMappingService: ServerMappingService;
    let sendPowerSignalMock: ReturnType<typeof vi.fn>;
    let powerService: ServerPowerService;

    beforeEach(() => {
      mappingA = makeMapping("map-a1", GUILD_A);
      sendPowerSignalMock = vi.fn().mockResolvedValue(undefined);

      const mockClient = {
        servers: {
          sendPowerSignal: sendPowerSignalMock,
          getServer: vi.fn().mockResolvedValue(makeRawServerItem()),
        },
      } as unknown as PterodactylClient;

      mockCredentialService = {
        executeWithClient: vi.fn(async (_guildId, _panelId, fn) => fn(mockClient)),
      } as unknown as PanelCredentialService;

      mockMappingService = {
        getMapping: vi.fn(async (guildId, mappingId) => {
          if (guildId === GUILD_A && mappingId === mappingA.id) return mappingA;
          throw new ServerMappingNotFoundError(mappingId, guildId);
        }),
      } as unknown as ServerMappingService;

      powerService = new ServerPowerService({
        credentialService: mockCredentialService,
        mappingService: mockMappingService,
      });
    });

    it("enforces start, stop, restart, and kill state semantics cleanly", async () => {
      const inspectSpy = vi.spyOn(ServerDetailService, "getServerWithResources");

      // Start on running server -> already_in_state, no POST
      inspectSpy.mockResolvedValueOnce({
        server: makeServer(),
        resources: makeResources({ currentState: "running" }),
      });
      const startRunning = await powerService.executePowerAction(GUILD_A, mappingA.id, "start");
      expect(startRunning.outcome).toBe("already_in_state");
      expect(sendPowerSignalMock).not.toHaveBeenCalled();

      // Start on stopping server -> incompatible_state, no POST
      inspectSpy.mockResolvedValueOnce({
        server: makeServer(),
        resources: makeResources({ currentState: "stopping" }),
      });
      const startStopping = await powerService.executePowerAction(GUILD_A, mappingA.id, "start");
      expect(startStopping.outcome).toBe("incompatible_state");
      expect(sendPowerSignalMock).not.toHaveBeenCalled();

      // Start on offline server -> accepted
      inspectSpy.mockResolvedValueOnce({
        server: makeServer(),
        resources: makeResources({ currentState: "offline" }),
      });
      const startOffline = await powerService.executePowerAction(GUILD_A, mappingA.id, "start");
      expect(startOffline.outcome).toBe("accepted");
      expect(sendPowerSignalMock).toHaveBeenCalledWith("srv1001", "start");

      // Stop on offline server -> already_in_state
      inspectSpy.mockResolvedValueOnce({
        server: makeServer(),
        resources: makeResources({ currentState: "offline" }),
      });
      const stopOffline = await powerService.executePowerAction(GUILD_A, mappingA.id, "stop");
      expect(stopOffline.outcome).toBe("already_in_state");

      // Stop on running server sends stop (never escalates to kill)
      inspectSpy.mockResolvedValueOnce({
        server: makeServer(),
        resources: makeResources({ currentState: "running" }),
      });
      const stopRunning = await powerService.executePowerAction(GUILD_A, mappingA.id, "stop");
      expect(stopRunning.outcome).toBe("accepted");
      expect(sendPowerSignalMock).toHaveBeenLastCalledWith("srv1001", "stop");

      // Restart sends single restart signal directly
      inspectSpy.mockResolvedValueOnce({
        server: makeServer(),
        resources: makeResources({ currentState: "running" }),
      });
      const restartRes = await powerService.executePowerAction(GUILD_A, mappingA.id, "restart");
      expect(restartRes.outcome).toBe("accepted");
      expect(sendPowerSignalMock).toHaveBeenLastCalledWith("srv1001", "restart");

      // Kill without confirmedKill refused
      const unconfirmedKill = await powerService.executePowerAction(GUILD_A, mappingA.id, "kill");
      expect(unconfirmedKill.outcome).toBe("confirmation_required");

      // Confirmed kill on stuck starting server accepted
      inspectSpy.mockResolvedValueOnce({
        server: makeServer(),
        resources: makeResources({ currentState: "starting" }),
      });
      const confirmedKill = await powerService.executePowerAction(GUILD_A, mappingA.id, "kill", {
        confirmedKill: true,
      });
      expect(confirmedKill.outcome).toBe("accepted");
      expect(sendPowerSignalMock).toHaveBeenLastCalledWith("srv1001", "kill");
    });

    it("blocks lifecycle states (suspended, installing, transferring), unavailable daemons, and missing subuser permissions", async () => {
      const inspectSpy = vi.spyOn(ServerDetailService, "getServerWithResources");

      inspectSpy.mockResolvedValueOnce({
        server: makeServer({ isSuspended: true }),
        resources: null,
        resourcesUnavailableReason: "suspended",
      });
      expect((await powerService.executePowerAction(GUILD_A, mappingA.id, "start")).outcome).toBe(
        "blocked_lifecycle",
      );

      inspectSpy.mockResolvedValueOnce({
        server: makeServer({ isInstalling: true }),
        resources: null,
        resourcesUnavailableReason: "installing",
      });
      expect((await powerService.executePowerAction(GUILD_A, mappingA.id, "restart")).outcome).toBe(
        "blocked_lifecycle",
      );

      inspectSpy.mockResolvedValueOnce({
        server: makeServer({ isTransferring: true }),
        resources: null,
        resourcesUnavailableReason: "transferring",
      });
      expect((await powerService.executePowerAction(GUILD_A, mappingA.id, "stop")).outcome).toBe(
        "blocked_lifecycle",
      );

      inspectSpy.mockResolvedValueOnce({
        server: makeServer(),
        resources: null,
        resourcesUnavailableReason: "daemon_unavailable",
      });
      expect((await powerService.executePowerAction(GUILD_A, mappingA.id, "stop")).outcome).toBe(
        "daemon_unavailable",
      );

      inspectSpy.mockResolvedValueOnce({
        server: makeServer({ isOwner: false, permissions: ["control.start"] }),
        resources: makeResources({ currentState: "running" }),
      });
      expect((await powerService.executePowerAction(GUILD_A, mappingA.id, "stop")).outcome).toBe(
        "insufficient_permissions",
      );

      expect(sendPowerSignalMock).not.toHaveBeenCalled();
    });

    it("communicates uncertain outcome on dispatch timeout/network failure and distinguishes precheck failures", async () => {
      const inspectSpy = vi.spyOn(ServerDetailService, "getServerWithResources");

      // Failure during GET precheck -> rethrows cleanly (guaranteed signal NOT sent)
      inspectSpy.mockRejectedValueOnce(new PterodactylTimeoutError("GET timed out"));
      await expect(powerService.executePowerAction(GUILD_A, mappingA.id, "stop")).rejects.toThrow(
        PterodactylTimeoutError,
      );

      // Timeout during POST dispatch -> returns outcome: "uncertain"
      inspectSpy.mockResolvedValueOnce({
        server: makeServer(),
        resources: makeResources({ currentState: "running" }),
      });
      sendPowerSignalMock.mockRejectedValueOnce(new PterodactylTimeoutError("POST timed out"));
      const uncertainTimeout = await powerService.executePowerAction(GUILD_A, mappingA.id, "stop");
      expect(uncertainTimeout.outcome).toBe("uncertain");
      expect(uncertainTimeout.message).toContain("may still have received");

      // Network drop during POST dispatch -> returns outcome: "uncertain"
      inspectSpy.mockResolvedValueOnce({
        server: makeServer(),
        resources: makeResources({ currentState: "running" }),
      });
      sendPowerSignalMock.mockRejectedValueOnce(new PterodactylNetworkError("ECONNRESET"));
      const uncertainNet = await powerService.executePowerAction(GUILD_A, mappingA.id, "restart");
      expect(uncertainNet.outcome).toBe("uncertain");
    });

    it("prevents simultaneous conflicting operations even across duplicate mappings for the same server and cleans locks after exceptions", async () => {
      const duplicateMapping = makeMapping("map-a2-dup", GUILD_A, {
        panelConnectionId: "conn-eu-duplicate",
        panelUrl: "https://eu.panel.example.com/",
      });

      vi.mocked(mockMappingService.getMapping).mockImplementation(async (guildId, id) => {
        if (guildId === GUILD_A && id === mappingA.id) return mappingA;
        if (guildId === GUILD_A && id === duplicateMapping.id) return duplicateMapping;
        throw new ServerMappingNotFoundError(id, guildId);
      });

      vi.spyOn(ServerDetailService, "getServerWithResources").mockResolvedValue({
        server: makeServer(),
        resources: makeResources({ currentState: "running" }),
      });

      let releasePost!: () => void;
      sendPowerSignalMock.mockImplementationOnce(
        () =>
          new Promise<void>((res) => {
            releasePost = res;
          }),
      );

      // Operation 1 starts on mappingA
      const op1Promise = powerService.executePowerAction(GUILD_A, mappingA.id, "stop");
      // Wait microtask for op1 to reach sendPowerSignal and hold lock
      await Promise.resolve();
      await Promise.resolve();

      // Operation 2 targets duplicateMapping referencing same server origin + UUID
      const conflictRes = await powerService.executePowerAction(
        GUILD_A,
        duplicateMapping.id,
        "restart",
      );
      expect(conflictRes.outcome).toBe("conflict");
      expect(conflictRes.conflictingSignal).toBe("stop");

      releasePost();
      const op1Res = await op1Promise;
      expect(op1Res.outcome).toBe("accepted");

      // Simulate exception inside POST -> lock must release cleanly so next call succeeds
      sendPowerSignalMock.mockRejectedValueOnce(new Error("Boom"));
      await expect(
        powerService.executePowerAction(GUILD_A, mappingA.id, "restart"),
      ).rejects.toThrow("Boom");

      sendPowerSignalMock.mockResolvedValueOnce(undefined);
      const afterErr = await powerService.executePowerAction(GUILD_A, mappingA.id, "restart");
      expect(afterErr.outcome).toBe("accepted");
    });

    it("rejects cross-guild operations on ServerPowerService", async () => {
      await expect(powerService.executePowerAction(GUILD_B, mappingA.id, "start")).rejects.toThrow(
        ServerMappingNotFoundError,
      );
      await expect(powerService.inspectServer(GUILD_B, mappingA.id)).rejects.toThrow(
        ServerMappingNotFoundError,
      );
      expect(sendPowerSignalMock).not.toHaveBeenCalled();
    });

    it("refuses unknown state transitions, truncates verbose 409 messages, handles 504 as uncertain, and allows distinct servers concurrently", async () => {
      const inspectSpy = vi.spyOn(ServerDetailService, "getServerWithResources");

      // Unknown / missing current_state refused safely
      inspectSpy.mockResolvedValueOnce({
        server: makeServer(),
        resources: makeResources({ currentState: "unknown", missingMetrics: { state: true } }),
      });
      const unknownRes = await powerService.executePowerAction(GUILD_A, mappingA.id, "stop");
      expect(unknownRes.outcome).toBe("incompatible_state");
      expect(unknownRes.message).toContain("unknown");
      expect(sendPowerSignalMock).not.toHaveBeenCalled();

      // 409 Conflict with overly long upstream detail is safely truncated
      inspectSpy.mockResolvedValueOnce({
        server: makeServer(),
        resources: makeResources({ currentState: "running" }),
      });
      sendPowerSignalMock.mockRejectedValueOnce(
        new PterodactylError("X".repeat(300), { statusCode: 409 }),
      );
      const conflict409 = await powerService.executePowerAction(GUILD_A, mappingA.id, "stop");
      expect(conflict409.outcome).toBe("incompatible_state");
      expect(conflict409.message.length).toBeLessThan(260);

      // 504 Gateway Timeout during dispatch -> uncertain
      inspectSpy.mockResolvedValueOnce({
        server: makeServer(),
        resources: makeResources({ currentState: "running" }),
      });
      sendPowerSignalMock.mockRejectedValueOnce(
        new PterodactylServerError("Gateway timeout", { statusCode: 504 }),
      );
      const uncertain504 = await powerService.executePowerAction(GUILD_A, mappingA.id, "restart");
      expect(uncertain504.outcome).toBe("uncertain");

      // Distinct servers on the same panel must NOT contend on each other's lock
      const mappingOther = makeMapping("map-other", GUILD_A, {
        pterodactylServerId: "srv2002",
        pterodactylUuid: "22222222-2222-4222-8222-222222222222",
      });
      vi.mocked(mockMappingService.getMapping).mockImplementation(async (guildId, id) => {
        if (guildId === GUILD_A && id === mappingA.id) return mappingA;
        if (guildId === GUILD_A && id === mappingOther.id) return mappingOther;
        throw new ServerMappingNotFoundError(id, guildId);
      });

      inspectSpy.mockResolvedValue({
        server: makeServer(),
        resources: makeResources({ currentState: "running" }),
      });

      let releaseA!: () => void;
      sendPowerSignalMock
        .mockImplementationOnce(
          () =>
            new Promise<void>((res) => {
              releaseA = res;
            }),
        )
        .mockResolvedValueOnce(undefined);

      const pA = powerService.executePowerAction(GUILD_A, mappingA.id, "stop");
      await Promise.resolve();
      await Promise.resolve();

      const resOther = await powerService.executePowerAction(GUILD_A, mappingOther.id, "restart");
      expect(resOther.outcome).toBe("accepted");

      releaseA();
      expect((await pA).outcome).toBe("accepted");
    });
  });

  describe("Discord Workflows: Status, Resources, Power & Kill Confirmations", () => {
    let mappingA: ServerMappingWithPanel;
    let mockCredentialService: PanelCredentialService;
    let mockMappingService: ServerMappingService;
    let mockPowerService: ServerPowerService;
    let sessionStore: BoundedSessionStore;
    let workflow: ServerWorkflowService;

    beforeEach(() => {
      mappingA = makeMapping("map-a1", GUILD_A);

      mockCredentialService = {
        listConnections: vi.fn().mockResolvedValue([]),
      } as unknown as PanelCredentialService;

      mockMappingService = {
        listMappings: vi.fn().mockResolvedValue([mappingA]),
        getMapping: vi.fn(async (guildId, id) => {
          if (guildId === GUILD_A && id === mappingA.id) return mappingA;
          throw new ServerMappingNotFoundError(id, guildId);
        }),
        resolveMapping: vi.fn(async (guildId, query) => {
          if (guildId === GUILD_A && (query === mappingA.id || query === mappingA.serverName)) {
            return mappingA;
          }
          throw new ServerMappingNotFoundError(query, guildId);
        }),
      } as unknown as ServerMappingService;

      mockPowerService = {
        inspectServer: vi.fn(),
        checkKillEligibility: vi.fn(),
        executePowerAction: vi.fn(),
      } as unknown as ServerPowerService;

      const db = createInMemoryRbacPrisma();
      sessionStore = new BoundedSessionStore({ ttlMs: 10 * 60 * 1000, maxSize: 100 });
      workflow = new ServerWorkflowService({
        credentialService: mockCredentialService,
        mappingService: mockMappingService,
        powerService: mockPowerService,
        sessionStore,
        authService: new AuthorizationService({ prismaClient: db.prisma }),
        auditService: new AuditService({ prismaClient: db.prisma }),
      });
    });

    it("renders /server status accurately without confusing daemon unavailability with offline", async () => {
      const inspection: ServerInspectionResult = {
        mapping: mappingA,
        observedAt: new Date("2026-12-30T00:00:00Z"),
        details: {
          server: makeServer(),
          resources: null,
          resourcesUnavailableReason: "daemon_unavailable",
        },
      };
      vi.mocked(mockPowerService.inspectServer).mockResolvedValueOnce(inspection);

      const cmd = createMockCommand({ subcommand: "status", serverQuery: mappingA.id });
      await workflow.handleCommand(cmd);

      const reply = (cmd.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      const fields = reply.embeds[0].data.fields as Array<{ name: string; value: string }>;
      const powerField = fields.find((f) => f.name === "Power State")!;
      expect(powerField.value).toContain("Unavailable (Node daemon unreachable)");
      expect(powerField.value).not.toContain("Offline");
      expect(fields.find((f) => f.name === "Observed")).toBeDefined();
    });

    it("renders /server resources with CPU > 100%, Unlimited limits, cumulative network, and missing/malformed metrics", async () => {
      // Test missing metrics + CPU > 100% distinction via normalizeServerResources
      const normalizedWithOver100 = normalizeServerResources(
        {
          current_state: "running",
          is_suspended: false,
          resources: {
            memory_bytes: 524288000,
            cpu_absolute: 245.5,
            disk_bytes: 1073741824,
            network_rx_bytes: 5242880,
            network_tx_bytes: null, // missing/malformed metric!
            uptime: 1800000,
          },
        },
        { memory: 0, swap: 0, disk: 0, io: 500, cpu: 0, threads: null },
      );

      expect(normalizedWithOver100.cpuPercentage).toBe(245.5);
      expect(normalizedWithOver100.missingMetrics).toEqual({ networkTx: true });

      const details: NormalizedServerDetails = {
        server: makeServer({
          limits: { memory: 0, swap: 0, disk: 0, io: 500, cpu: 0, threads: null },
        }),
        resources: normalizedWithOver100,
      };
      vi.mocked(mockPowerService.inspectServer).mockResolvedValueOnce({
        mapping: mappingA,
        details,
        observedAt: new Date("2026-12-30T00:00:00Z"),
      });

      const cmd = createMockCommand({ subcommand: "resources", serverQuery: mappingA.id });
      await workflow.handleCommand(cmd);

      const reply = (cmd.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      const embed = reply.embeds[0];
      const fields = embed.data.fields as Array<{ name: string; value: string }>;

      expect(fields.find((f) => f.name === "CPU Usage / Limit")!.value).toBe("245.50% / Unlimited");
      expect(fields.find((f) => f.name === "Memory Usage / Limit")!.value).toBe(
        "500.00 MiB / Unlimited",
      );
      expect(fields.find((f) => f.name === "Network RX (Cumulative)")!.value).toContain(
        "cumulative",
      );
      expect(fields.find((f) => f.name === "Network TX (Cumulative)")!.value).toBe("Unknown");
      expect(embed.data.footer.text).toContain("Cumulative network counters");
      expect(embed.data.footer.text).toContain("upstream caching");
    });

    it("requires explicit kill confirmation, blocks non-owner/revoked permissions/replays, and executes on confirmation", async () => {
      vi.mocked(mockPowerService.checkKillEligibility).mockResolvedValue({
        eligible: true,
        mapping: mappingA,
        currentState: "running",
      });

      const cmd = createMockCommand({ subcommand: "kill", serverQuery: mappingA.id });
      await workflow.handleCommand(cmd);

      expect(mockPowerService.executePowerAction).not.toHaveBeenCalled();
      const prompt = (cmd.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(prompt.embeds[0].data.description).toContain("data loss");

      const confirmCustomId = prompt.components[0].components[0].toJSON().custom_id as string;
      const sessionId = confirmCustomId.split(":")[1]!;

      // Another user tries to confirm User A's kill prompt -> rejected, session stays intact
      const hijackBtn = createMockButton({
        userId: USER_B,
        customId: confirmCustomId,
      });
      await workflow.handleKillActionButton(hijackBtn, { sessionId, action: "confirm" });
      expect(hijackBtn.reply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("Only the user who started this interactive session"),
          ephemeral: true,
        }),
      );
      expect(mockPowerService.executePowerAction).not.toHaveBeenCalled();

      // User A loses ManageGuild permission before clicking Confirm -> rejected cleanly
      const revokedPermBtn = createMockButton({
        userId: USER_A,
        customId: confirmCustomId,
        hasManageGuild: false,
      });
      await workflow.handleKillActionButton(revokedPermBtn, { sessionId, action: "confirm" });
      expect(revokedPermBtn.reply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("RBAC is not initialized yet"),
          ephemeral: true,
        }),
      );
      expect(mockPowerService.executePowerAction).not.toHaveBeenCalled();

      // User A legitimately confirms
      vi.mocked(mockPowerService.executePowerAction).mockResolvedValueOnce({
        outcome: "accepted",
        signal: "kill",
        mapping: mappingA,
        previousState: "running",
        message: "Forceful kill signal was accepted.",
      });

      const confirmBtn = createMockButton({ userId: USER_A, customId: confirmCustomId });
      await workflow.handleKillActionButton(confirmBtn, { sessionId, action: "confirm" });

      expect(mockPowerService.executePowerAction).toHaveBeenCalledWith(
        GUILD_A,
        mappingA.id,
        "kill",
        {
          confirmedKill: true,
        },
      );

      // Replaying the kill confirmation button -> blocked cleanly
      const replayBtn = createMockButton({ userId: USER_A, customId: confirmCustomId });
      await workflow.handleKillActionButton(replayBtn, { sessionId, action: "confirm" });
      expect(replayBtn.reply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("already been completed"),
          ephemeral: true,
        }),
      );
      expect(mockPowerService.executePowerAction).toHaveBeenCalledTimes(1);
    });

    it("supports kill cancellation and routes picker selections through InteractionDispatcher", async () => {
      const mapping2 = makeMapping("map-a2", GUILD_A, {
        pterodactylServerId: "srv2002",
        serverName: "Creative Realm",
      });
      vi.mocked(mockMappingService.listMappings).mockResolvedValue([mappingA, mapping2]);
      vi.mocked(mockMappingService.getMapping).mockResolvedValueOnce(mapping2);

      const cmd = createMockCommand({ subcommand: "start" });
      await workflow.handleCommand(cmd);

      const picker = (cmd.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      const pickCustomId = picker.components[0].components[0].toJSON().custom_id as string;

      const dispatcher = new InteractionDispatcher();
      registerServerInteractions(dispatcher, workflow);

      vi.mocked(mockPowerService.executePowerAction).mockResolvedValueOnce({
        outcome: "accepted",
        signal: "start",
        mapping: mapping2,
        previousState: "offline",
        message: "Start accepted.",
      });

      const selectInt = createMockSelect({
        customId: pickCustomId,
        values: [mapping2.id],
      });

      await dispatcher.dispatch(selectInt);
      expect(mockPowerService.executePowerAction).toHaveBeenCalledWith(
        GUILD_A,
        mapping2.id,
        "start",
        { confirmedKill: false },
      );

      // Kill cancel path through dispatcher
      const killSessionId = sessionStore.create({
        kind: "kill_confirm",
        userId: USER_A,
        guildId: GUILD_A,
        mapping: mappingA,
        currentState: "running",
      });
      const cancelBtn = createMockButton({ customId: `srv_kill_cancel:${killSessionId}` });
      await dispatcher.dispatch(cancelBtn);
      expect(cancelBtn.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          embeds: [
            expect.objectContaining({
              data: expect.objectContaining({ title: "Force Kill Cancelled" }),
            }),
          ],
          components: [],
        }),
      );
    });

    it("handles PterodactylForbiddenError during kill confirmation cleanly without leaking internals", async () => {
      const killSessionId = sessionStore.create({
        kind: "kill_confirm",
        userId: USER_A,
        guildId: GUILD_A,
        mapping: mappingA,
        currentState: "running",
      });

      vi.mocked(mockPowerService.executePowerAction).mockRejectedValueOnce(
        new PterodactylForbiddenError(`Forbidden with token ${API_KEY}`, {
          apiKeyToRedact: API_KEY,
        }),
      );

      const confirmBtn = createMockButton({ customId: `srv_kill_confirm:${killSessionId}` });
      await workflow.handleKillActionButton(confirmBtn, {
        sessionId: killSessionId,
        action: "confirm",
      });

      const reply = (confirmBtn.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(reply.content).toContain("Insufficient Pterodactyl API permissions");
      expect(JSON.stringify(reply)).not.toContain(API_KEY);
    });
  });
});
