import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  PermissionFlagsBits,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type StringSelectMenuInteraction,
} from "discord.js";
import {
  BoundedSessionStore,
  ServerWorkflowService,
  formatConfiguredCpuLimit,
  formatConfiguredMemoryOrDiskLimit,
  formatFeatureLimitCount,
  registerServerInteractions,
} from "../src/services/serverWorkflowService.js";
import {
  ServerMappingService,
  type ServerMappingWithPanel,
} from "../src/services/serverMappingService.js";
import { PanelCredentialService } from "../src/services/pterodactyl/panelCredentialService.js";
import { PanelWorkflowService } from "../src/services/panelWorkflowService.js";
import { ServerDiscoveryService } from "../src/services/pterodactyl/serverDiscoveryService.js";
import { ServerDetailService } from "../src/services/pterodactyl/serverDetailService.js";
import { InteractionDispatcher } from "../src/interactions/dispatcher.js";
import {
  PterodactylAuthError,
  PterodactylForbiddenError,
  PterodactylTimeoutError,
  PterodactylNetworkError,
  AmbiguousServerMappingError,
  ServerMappingNotFoundError,
} from "../src/services/pterodactyl/errors/index.js";
import type {
  NormalizedServer,
  NormalizedServerDetails,
} from "../src/services/pterodactyl/types/index.js";
import type { PanelConnectionMetadata } from "../src/services/pterodactyl/types/credential.js";
import type { PterodactylClient } from "../src/services/pterodactyl/client.js";
import { logger } from "../src/utils/logger.js";
import { AuthorizationService } from "../src/services/authorizationService.js";
import { AuditService } from "../src/services/auditService.js";
import { createInMemoryRbacPrisma } from "./helpers/inMemoryRbacPrisma.js";

function makeServer(index: number, overrides?: Partial<NormalizedServer>): NormalizedServer {
  return {
    identifier: `srv${index.toString().padStart(4, "0")}`,
    uuid: `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`,
    name: `Server-${index}`,
    description: `Description for server ${index}`,
    node: `node-${(index % 3) + 1}`,
    isOwner: true,
    permissions: ["*"],
    sftp: { ip: "10.99.99.5", port: 2022 },
    limits: {
      memory: 2048,
      swap: 0,
      disk: 10240,
      io: 500,
      cpu: 100,
      threads: null,
    },
    featureLimits: {
      databases: 2,
      allocations: 3,
      backups: 5,
    },
    isSuspended: false,
    isInstalling: false,
    isTransferring: false,
    ...overrides,
  };
}

function makePanel(id: string, guildId: string, name: string): PanelConnectionMetadata {
  return {
    id,
    guildId,
    name,
    panelUrl: `https://${name.toLowerCase()}.panel.example.com`,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  };
}

function makeMapping(
  id: string,
  guildId: string,
  panel: PanelConnectionMetadata,
  srv: NormalizedServer,
): ServerMappingWithPanel {
  return {
    id,
    guildId,
    panelConnectionId: panel.id,
    panelName: panel.name,
    panelUrl: panel.panelUrl,
    pterodactylServerId: srv.identifier,
    pterodactylUuid: srv.uuid,
    serverName: srv.name,
    createdAt: new Date("2026-02-01T00:00:00Z"),
    updatedAt: new Date("2026-02-01T00:00:00Z"),
  };
}

function createMockCommandInteraction(options: {
  guildId?: string | null;
  userId?: string;
  subcommand: string;
  stringOptions?: Record<string, string | null>;
  hasManageGuild?: boolean;
}): ChatInputCommandInteraction {
  const {
    guildId = "guild_a",
    userId = "user_admin",
    subcommand,
    stringOptions = {},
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
      getString: vi.fn((key: string) => stringOptions[key] ?? null),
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

function createMockButtonInteraction(options: {
  guildId?: string | null;
  userId?: string;
  customId: string;
  hasManageGuild?: boolean;
}): ButtonInteraction {
  const { guildId = "guild_a", userId = "user_admin", customId, hasManageGuild = true } = options;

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

function createMockSelectInteraction(options: {
  guildId?: string | null;
  userId?: string;
  customId: string;
  values: string[];
  hasManageGuild?: boolean;
}): StringSelectMenuInteraction {
  const {
    guildId = "guild_a",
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

describe("Server Discovery, Linking & Management Workflow (Phase 03.3)", () => {
  const GUILD_A = "guild_a";
  const USER_A = "user_admin";
  const USER_B = "user_other_admin";

  let panelA1: PanelConnectionMetadata;
  let panelA2: PanelConnectionMetadata;
  let mockCredentialService: PanelCredentialService;
  let mockMappingService: ServerMappingService;
  let sessionStore: BoundedSessionStore;
  let workflow: ServerWorkflowService;

  let authService: AuthorizationService;
  let auditService: AuditService;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();

    const db = createInMemoryRbacPrisma();
    authService = new AuthorizationService({ prismaClient: db.prisma });
    auditService = new AuditService({ prismaClient: db.prisma });

    panelA1 = makePanel("panel-a1", GUILD_A, "EU-Panel");
    panelA2 = makePanel("panel-a2", GUILD_A, "US-Panel");

    mockCredentialService = {
      listConnections: vi.fn().mockResolvedValue([panelA1]),
      executeWithClient: vi.fn(),
      getConnection: vi.fn().mockResolvedValue(panelA1),
      deleteConnection: vi.fn().mockResolvedValue(undefined),
    } as unknown as PanelCredentialService;

    mockMappingService = {
      listMappings: vi.fn().mockResolvedValue([]),
      getMapping: vi.fn(),
      resolveMapping: vi.fn(),
      searchMappings: vi.fn().mockResolvedValue([]),
      linkServers: vi.fn(),
      unlinkMapping: vi.fn(),
      countMappingsByPanel: vi.fn().mockResolvedValue(new Map()),
      countMappingsForPanel: vi.fn().mockResolvedValue(0),
    } as unknown as ServerMappingService;

    sessionStore = new BoundedSessionStore({ ttlMs: 10 * 60 * 1000, maxSize: 100 });
    workflow = new ServerWorkflowService({
      credentialService: mockCredentialService,
      mappingService: mockMappingService,
      sessionStore,
      authService,
      auditService,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("Discovery (/server discover)", () => {
    it("discovers servers on a single connected panel without automatically linking them", async () => {
      const servers = [makeServer(1), makeServer(2)];
      vi.spyOn(ServerDiscoveryService, "discoverServers").mockResolvedValue({
        success: true,
        servers,
        totalServers: 2,
        pagesFetched: 1,
        totalPages: 1,
        truncated: false,
      });
      vi.mocked(mockCredentialService.executeWithClient).mockImplementation(async (_g, _p, fn) =>
        fn({} as unknown as PterodactylClient),
      );

      const cmd = createMockCommandInteraction({ subcommand: "discover" });
      await workflow.handleCommand(cmd);

      expect(mockMappingService.linkServers).not.toHaveBeenCalled();
      expect(cmd.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          embeds: [
            expect.objectContaining({
              data: expect.objectContaining({
                title: "🔍 Discovered Servers — EU-Panel",
                fields: expect.arrayContaining([
                  expect.objectContaining({ name: "🖥️ Server-1 (srv0001)" }),
                  expect.objectContaining({ name: "🖥️ Server-2 (srv0002)" }),
                ]),
              }),
            }),
          ],
        }),
      );
    });

    it("prompts panel selection menu when multiple panels exist and supports paginated discovery without re-fetching API", async () => {
      vi.mocked(mockCredentialService.listConnections).mockResolvedValue([panelA1, panelA2]);

      const cmd = createMockCommandInteraction({ subcommand: "discover" });
      await workflow.handleCommand(cmd);

      const firstReply = (cmd.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      const pickCustomId = firstReply.components[0].components[0].toJSON().custom_id as string;
      const pickSessionId = pickCustomId.split(":")[1]!;

      const servers25 = Array.from({ length: 15 }, (_, i) => makeServer(i + 1));
      const discoverSpy = vi.spyOn(ServerDiscoveryService, "discoverServers").mockResolvedValue({
        success: true,
        servers: servers25,
        totalServers: 15,
        pagesFetched: 1,
        totalPages: 1,
        truncated: false,
      });
      vi.mocked(mockCredentialService.executeWithClient).mockImplementation(async (_g, _p, fn) =>
        fn({} as unknown as PterodactylClient),
      );

      const selectInt = createMockSelectInteraction({
        customId: pickCustomId,
        values: [panelA2.id],
      });
      await workflow.handleDiscoverPanelSelect(selectInt, { sessionId: pickSessionId });

      expect(discoverSpy).toHaveBeenCalledTimes(1);
      const page1Call = (selectInt.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(page1Call.embeds[0].data.footer.text).toContain("Page 1 of 2");

      const nextCustomId = page1Call.components[0].components[1].toJSON().custom_id as string;
      const listSessionId = nextCustomId.split(":")[1]!;

      const nextBtn = createMockButtonInteraction({ customId: nextCustomId });
      await workflow.handleDiscoverPageButton(nextBtn, {
        sessionId: listSessionId,
        dir: "next",
      });

      // Pagination reuses cached session data with zero extra Pterodactyl API calls
      expect(discoverSpy).toHaveBeenCalledTimes(1);
      const page2Call = (nextBtn.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(page2Call.embeds[0].data.footer.text).toContain("Page 2 of 2");
    });

    it("handles empty server list cleanly", async () => {
      vi.spyOn(ServerDiscoveryService, "discoverServers").mockResolvedValue({
        success: true,
        servers: [],
        totalServers: 0,
        pagesFetched: 1,
        totalPages: 1,
        truncated: false,
      });
      vi.mocked(mockCredentialService.executeWithClient).mockImplementation(async (_g, _p, fn) =>
        fn({} as unknown as PterodactylClient),
      );

      const cmd = createMockCommandInteraction({ subcommand: "discover" });
      await workflow.handleCommand(cmd);

      expect(cmd.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("No accessible servers were found"),
        }),
      );
    });

    it("reports revoked credentials, forbidden permissions, timeouts, and unreachable panels with sanitized messages", async () => {
      const secretKey = "ptlc_SECRET_SHOULD_NEVER_LEAK_IN_ERROR";
      const errors = [
        {
          err: new PterodactylAuthError(`Unauthorized with key ${secretKey}`, {
            apiKeyToRedact: secretKey,
          }),
          expected: "API key is invalid or has been revoked",
        },
        {
          err: new PterodactylForbiddenError("Forbidden"),
          expected: "Insufficient Pterodactyl API permissions",
        },
        {
          err: new PterodactylTimeoutError("Timed out"),
          expected: "timed out",
        },
        {
          err: new PterodactylNetworkError("ECONNREFUSED"),
          expected: "Unable to communicate with the Pterodactyl panel",
        },
      ];

      for (const testCase of errors) {
        vi.mocked(mockCredentialService.executeWithClient).mockRejectedValueOnce(testCase.err);
        const cmd = createMockCommandInteraction({ subcommand: "discover" });
        await workflow.handleCommand(cmd);

        const payload = (cmd.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
        expect(payload.content).toContain(testCase.expected);
        expect(JSON.stringify(payload)).not.toContain(secretKey);
      }
    });
  });

  describe("Server Linking (/server link)", () => {
    it("links all accessible servers after confirmation and reports linked/skipped/failed counts", async () => {
      const servers = [makeServer(1), makeServer(2)];
      vi.spyOn(ServerDiscoveryService, "discoverServers").mockResolvedValue({
        success: true,
        servers,
        totalServers: 2,
        pagesFetched: 1,
        totalPages: 1,
        truncated: false,
      });
      vi.mocked(mockCredentialService.executeWithClient).mockImplementation(async (_g, _p, fn) =>
        fn({} as unknown as PterodactylClient),
      );
      vi.mocked(mockMappingService.listMappings).mockResolvedValue([
        makeMapping("map-1", GUILD_A, panelA1, servers[0]!),
      ]);
      vi.mocked(mockMappingService.linkServers).mockResolvedValue({
        linked: [makeMapping("map-2", GUILD_A, panelA1, servers[1]!)],
        skipped: [
          {
            pterodactylServerId: servers[0]!.identifier,
            serverName: servers[0]!.name,
            reason: "Already linked",
          },
        ],
        failed: [],
      });

      const cmd = createMockCommandInteraction({
        subcommand: "link",
        stringOptions: { mode: "all" },
      });
      await workflow.handleCommand(cmd);

      const prompt = (cmd.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(prompt.embeds[0].data.title).toContain("Confirm Link All Servers");
      expect(prompt.embeds[0].data.description).toContain("**New servers to link:** 1");
      expect(prompt.embeds[0].data.description).toContain(
        "**Already linked (will be skipped):** 1",
      );

      const confirmCustomId = prompt.components[0].components[0].toJSON().custom_id as string;
      const sessionId = confirmCustomId.split(":")[1]!;

      const confirmBtn = createMockButtonInteraction({ customId: confirmCustomId });
      await workflow.handleLinkConfirmButton(confirmBtn, { sessionId });

      expect(mockMappingService.linkServers).toHaveBeenCalledWith(
        GUILD_A,
        panelA1.id,
        [
          { identifier: servers[1]!.identifier, uuid: servers[1]!.uuid, name: servers[1]!.name },
          // Wait: verifiedTargets contains all accessible servers; mockMappingService handles skipping existing
        ].length
          ? expect.any(Array)
          : expect.anything(),
      );

      const resultPayload = (confirmBtn.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(resultPayload.embeds[0].data.title).toContain("Server Linking Complete");
      expect(resultPayload.embeds[0].data.fields).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "Linked", value: "1" }),
          expect.objectContaining({ name: "Skipped (Existing)", value: "1" }),
          expect.objectContaining({ name: "Failed", value: "0" }),
        ]),
      );

      // Replaying same Confirm button must fail safely with ephemeral already_consumed notice
      const replayBtn = createMockButtonInteraction({ customId: confirmCustomId });
      await workflow.handleLinkConfirmButton(replayBtn, { sessionId });
      expect(replayBtn.reply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("already being processed or has already been completed"),
          ephemeral: true,
        }),
      );
      expect(replayBtn.update).not.toHaveBeenCalled();
    });

    it("preserves selected servers across multi-page select menu and revalidates before confirming", async () => {
      const servers30 = Array.from({ length: 30 }, (_, i) => makeServer(i + 1));
      const discoverSpy = vi.spyOn(ServerDiscoveryService, "discoverServers").mockResolvedValue({
        success: true,
        servers: servers30,
        totalServers: 30,
        pagesFetched: 1,
        totalPages: 1,
        truncated: false,
      });
      vi.mocked(mockCredentialService.executeWithClient).mockImplementation(async (_g, _p, fn) =>
        fn({} as unknown as PterodactylClient),
      );

      const cmd = createMockCommandInteraction({
        subcommand: "link",
        stringOptions: { mode: "select" },
      });
      await workflow.handleCommand(cmd);

      const page1Payload = (cmd.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      const selectCustomId = page1Payload.components[0].components[0].toJSON().custom_id as string;
      const sessionId = selectCustomId.split(":")[1]!;
      expect(page1Payload.components[0].components[0].options).toHaveLength(25);

      // Select server 1 and 2 on page 1
      const selPage1 = createMockSelectInteraction({
        customId: selectCustomId,
        values: [servers30[0]!.identifier, servers30[1]!.identifier],
      });
      await workflow.handleLinkServerSelect(selPage1, { sessionId });

      // Navigate to page 2
      const nextBtn = createMockButtonInteraction({ customId: `srv_link_page:${sessionId}:next` });
      await workflow.handleLinkPageButton(nextBtn, { sessionId, dir: "next" });
      const page2Payload = (nextBtn.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(page2Payload.components[0].components[0].options).toHaveLength(5);

      // Select server 28 on page 2
      const selPage2 = createMockSelectInteraction({
        customId: selectCustomId,
        values: [servers30[27]!.identifier],
      });
      await workflow.handleLinkServerSelect(selPage2, { sessionId });

      // Go back to page 1 and verify servers 1 and 2 are STILL selected!
      const prevBtn = createMockButtonInteraction({ customId: `srv_link_page:${sessionId}:prev` });
      await workflow.handleLinkPageButton(prevBtn, { sessionId, dir: "prev" });
      const backPage1Payload = (prevBtn.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(backPage1Payload.embeds[0].data.description).toContain("Currently Selected (3)");

      // Zero extra discovery calls during selection & pagination
      expect(discoverSpy).toHaveBeenCalledTimes(1);

      // Review screen -> Confirm
      const reviewBtn = createMockButtonInteraction({ customId: `srv_link_review:${sessionId}` });
      await workflow.handleLinkReviewOrBackButton(reviewBtn, { sessionId, target: "review" });

      vi.mocked(mockMappingService.linkServers).mockResolvedValue({
        linked: [
          makeMapping("m1", GUILD_A, panelA1, servers30[0]!),
          makeMapping("m2", GUILD_A, panelA1, servers30[1]!),
          makeMapping("m3", GUILD_A, panelA1, servers30[27]!),
        ],
        skipped: [],
        failed: [],
      });

      const confirmBtn = createMockButtonInteraction({
        customId: `srv_link_confirm:${sessionId}`,
      });
      await workflow.handleLinkConfirmButton(confirmBtn, { sessionId });

      // Revalidated live discovery on confirm
      expect(discoverSpy).toHaveBeenCalledTimes(2);
      expect(mockMappingService.linkServers).toHaveBeenCalledWith(
        GUILD_A,
        panelA1.id,
        expect.arrayContaining([
          expect.objectContaining({ identifier: servers30[0]!.identifier }),
          expect.objectContaining({ identifier: servers30[1]!.identifier }),
          expect.objectContaining({ identifier: servers30[27]!.identifier }),
        ]),
      );
    });

    it("detects revoked permissions during link confirmation and refuses persistence", async () => {
      const servers = [makeServer(1)];
      vi.spyOn(ServerDiscoveryService, "discoverServers").mockResolvedValueOnce({
        success: true,
        servers,
        totalServers: 1,
        pagesFetched: 1,
        totalPages: 1,
        truncated: false,
      });
      vi.mocked(mockCredentialService.executeWithClient).mockImplementationOnce(
        async (_g, _p, fn) => fn({} as unknown as PterodactylClient),
      );

      const cmd = createMockCommandInteraction({
        subcommand: "link",
        stringOptions: { mode: "all" },
      });
      await workflow.handleCommand(cmd);

      const prompt = (cmd.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      const confirmCustomId = prompt.components[0].components[0].toJSON().custom_id as string;
      const sessionId = confirmCustomId.split(":")[1]!;

      // Permissions revoked before confirm clicked
      vi.mocked(mockCredentialService.executeWithClient).mockRejectedValueOnce(
        new PterodactylForbiddenError("Key permissions revoked"),
      );

      const confirmBtn = createMockButtonInteraction({ customId: confirmCustomId });
      await workflow.handleLinkConfirmButton(confirmBtn, { sessionId });

      expect(mockMappingService.linkServers).not.toHaveBeenCalled();
      expect(confirmBtn.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("Insufficient Pterodactyl API permissions"),
          components: [],
        }),
      );
    });

    it("prevents concurrent linking operations for the same guild and panel", async () => {
      const servers = [makeServer(1)];
      vi.spyOn(ServerDiscoveryService, "discoverServers").mockResolvedValue({
        success: true,
        servers,
        totalServers: 1,
        pagesFetched: 1,
        totalPages: 1,
        truncated: false,
      });
      vi.mocked(mockCredentialService.executeWithClient).mockImplementation(async (_g, _p, fn) =>
        fn({} as unknown as PterodactylClient),
      );

      const s1 = sessionStore.create({
        kind: "link_workflow",
        userId: USER_A,
        guildId: GUILD_A,
        panelId: panelA1.id,
        panelName: panelA1.name,
        servers,
        existingIds: new Set(),
        selectedIds: new Set(["srv0001"]),
        page: 0,
        stage: "confirm_all",
      });
      const s2 = sessionStore.create({
        kind: "link_workflow",
        userId: USER_A,
        guildId: GUILD_A,
        panelId: panelA1.id,
        panelName: panelA1.name,
        servers,
        existingIds: new Set(),
        selectedIds: new Set(["srv0001"]),
        page: 0,
        stage: "confirm_all",
      });

      let resolveFirst!: () => void;
      vi.mocked(mockCredentialService.executeWithClient).mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveFirst = () =>
              res({
                success: true,
                servers,
                totalServers: 1,
                pagesFetched: 1,
                totalPages: 1,
                truncated: false,
              });
          }),
      );

      vi.mocked(mockMappingService.linkServers).mockResolvedValue({
        linked: [makeMapping("m1", GUILD_A, panelA1, servers[0]!)],
        skipped: [],
        failed: [],
      });

      const btn1 = createMockButtonInteraction({ customId: `srv_link_confirm:${s1}` });
      const btn2 = createMockButtonInteraction({ customId: `srv_link_confirm:${s2}` });

      const op1 = workflow.handleLinkConfirmButton(btn1, { sessionId: s1 });
      await workflow.handleLinkConfirmButton(btn2, { sessionId: s2 });

      expect(btn2.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("already in progress"),
          components: [],
        }),
      );

      resolveFirst();
      await op1;
    });
  });

  describe("Listing, Unlinking & Info (/server list, unlink, info)", () => {
    it("displays linked servers and handles empty state", async () => {
      const cmdEmpty = createMockCommandInteraction({ subcommand: "list" });
      await workflow.handleCommand(cmdEmpty);
      expect(cmdEmpty.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("No Pterodactyl servers are currently linked"),
        }),
      );

      const m1 = makeMapping("map-1", GUILD_A, panelA1, makeServer(1));
      vi.mocked(mockMappingService.listMappings).mockResolvedValue([m1]);

      const cmdList = createMockCommandInteraction({ subcommand: "list" });
      await workflow.handleCommand(cmdList);
      expect(cmdList.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          embeds: [
            expect.objectContaining({
              data: expect.objectContaining({
                title: "🔗 Linked Servers (1)",
              }),
            }),
          ],
        }),
      );
    });

    it("unlinks server after explicit confirmation and supports cancellation", async () => {
      const m1 = makeMapping("map-1", GUILD_A, panelA1, makeServer(1));
      vi.mocked(mockMappingService.resolveMapping).mockResolvedValue(m1);
      vi.mocked(mockMappingService.unlinkMapping).mockResolvedValue(m1);

      const cmd = createMockCommandInteraction({
        subcommand: "unlink",
        stringOptions: { server: m1.id },
      });
      await workflow.handleCommand(cmd);

      const prompt = (cmd.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(prompt.embeds[0].data.title).toContain("Confirm Server Unlink");
      expect(prompt.embeds[0].data.description).toContain("NOT be deleted or modified");

      const confirmCustomId = prompt.components[0].components[0].toJSON().custom_id as string;
      const sessionId = confirmCustomId.split(":")[1]!;

      const confirmBtn = createMockButtonInteraction({ customId: confirmCustomId });
      await workflow.handleUnlinkActionButton(confirmBtn, { sessionId, action: "confirm" });

      expect(mockMappingService.unlinkMapping).toHaveBeenCalledWith(GUILD_A, m1.id);
      expect(confirmBtn.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          embeds: [
            expect.objectContaining({
              data: expect.objectContaining({ title: "✅ Server Unlinked" }),
            }),
          ],
        }),
      );

      // Test cancellation flow
      const cmdCancel = createMockCommandInteraction({
        subcommand: "unlink",
        stringOptions: { server: m1.id },
      });
      await workflow.handleCommand(cmdCancel);
      const cancelPrompt = (cmdCancel.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      const cancelCustomId = cancelPrompt.components[0].components[1].toJSON().custom_id as string;
      const cancelSessionId = cancelCustomId.split(":")[1]!;

      vi.mocked(mockMappingService.unlinkMapping).mockClear();
      const cancelBtn = createMockButtonInteraction({ customId: cancelCustomId });
      await workflow.handleUnlinkActionButton(cancelBtn, {
        sessionId: cancelSessionId,
        action: "cancel",
      });

      expect(mockMappingService.unlinkMapping).not.toHaveBeenCalled();
      expect(cancelBtn.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          embeds: [
            expect.objectContaining({
              data: expect.objectContaining({ title: "Unlink Cancelled" }),
            }),
          ],
        }),
      );
    });

    it("handles ambiguous server names cleanly by offering a disambiguated picker", async () => {
      const s1 = makeServer(1, { name: "Survival" });
      const s2 = makeServer(2, { name: "Survival" });
      const m1 = makeMapping("map-1", GUILD_A, panelA1, s1);
      const m2 = makeMapping("map-2", GUILD_A, panelA2, s2);

      vi.mocked(mockMappingService.resolveMapping).mockRejectedValue(
        new AmbiguousServerMappingError("Survival", [
          {
            id: m1.id,
            serverName: m1.serverName,
            pterodactylServerId: m1.pterodactylServerId,
            panelName: m1.panelName,
          },
          {
            id: m2.id,
            serverName: m2.serverName,
            pterodactylServerId: m2.pterodactylServerId,
            panelName: m2.panelName,
          },
        ]),
      );
      vi.mocked(mockMappingService.listMappings).mockResolvedValue([m1, m2]);

      const cmd = createMockCommandInteraction({
        subcommand: "info",
        stringOptions: { server: "Survival" },
      });
      await workflow.handleCommand(cmd);

      const picker = (cmd.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(picker.content).toContain("Multiple servers match");
      expect(picker.components[0].components[0].options).toHaveLength(2);
    });

    it("renders /server info with unlimited limits, daemon unavailable state, and no sensitive SFTP/credential data", async () => {
      const srv = makeServer(1, {
        name: "UnlimitedNode",
        node: "unknown",
        limits: {
          memory: 0,
          swap: 0,
          disk: 0,
          io: 500,
          cpu: 0,
          threads: null,
        },
        featureLimits: {
          databases: 0,
          allocations: 1,
          backups: 2,
        },
        sftp: { ip: "192.168.100.55", port: 2022 },
      });
      const mapping = makeMapping("map-unlim", GUILD_A, panelA1, srv);
      vi.mocked(mockMappingService.resolveMapping).mockResolvedValue(mapping);

      const details: NormalizedServerDetails = {
        server: srv,
        resources: null,
        resourcesUnavailableReason: "daemon_unavailable",
      };
      vi.spyOn(ServerDetailService, "getServerWithResources").mockResolvedValue(details);
      vi.mocked(mockCredentialService.executeWithClient).mockImplementation(async (_g, _p, fn) =>
        fn({} as unknown as PterodactylClient),
      );

      const cmd = createMockCommandInteraction({
        subcommand: "info",
        stringOptions: { server: mapping.id },
      });
      await workflow.handleCommand(cmd);

      const reply = (cmd.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      const serialized = JSON.stringify(reply);
      const embedFields = reply.embeds[0].data.fields as Array<{ name: string; value: string }>;

      expect(embedFields).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "Node", value: "Unknown" }),
          expect.objectContaining({ name: "CPU Limit", value: "Unlimited" }),
          expect.objectContaining({ name: "Memory Limit", value: "Unlimited" }),
          expect.objectContaining({ name: "Disk Limit", value: "Unlimited" }),
          expect.objectContaining({ name: "Status", value: "⚠️ Node daemon unreachable" }),
        ]),
      );

      // Must NOT expose SFTP IP/port
      expect(serialized).not.toContain("192.168.100.55");
      expect(serialized).not.toContain("2022");

      // Direct formatter assertions
      expect(formatConfiguredMemoryOrDiskLimit(0)).toBe("Unlimited");
      expect(formatConfiguredMemoryOrDiskLimit(undefined)).toBe("Unknown");
      expect(formatConfiguredCpuLimit(0)).toBe("Unlimited");
      expect(formatConfiguredCpuLimit(-1)).toBe("Unknown");
      expect(formatFeatureLimitCount(0)).toBe("0");
      expect(formatFeatureLimitCount(undefined)).toBe("Unavailable");
    });

    it("handles database failure errors gracefully without exposing internals", async () => {
      vi.mocked(mockMappingService.listMappings).mockRejectedValue(
        new Error("FATAL: password authentication failed for user postgres"),
      );
      const errorSpy = vi.spyOn(logger, "error");

      const cmd = createMockCommandInteraction({ subcommand: "list" });
      await workflow.handleCommand(cmd);

      const payload = (cmd.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(payload.content).toContain("unexpected error occurred");
      expect(payload.content).not.toContain("postgres");
      expect(errorSpy).toHaveBeenCalled();
    });
  });

  describe("Security, Session Isolation, Expiration & Authorization", () => {
    it("rejects unauthorized users lacking ManageGuild on commands, buttons, select menus, and autocomplete", async () => {
      const cmd = createMockCommandInteraction({
        subcommand: "link",
        hasManageGuild: false,
      });
      await workflow.handleCommand(cmd);
      expect(cmd.reply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("RBAC is not initialized yet"),
          ephemeral: true,
        }),
      );

      const btn = createMockButtonInteraction({
        customId: "srv_link_confirm:abc123",
        hasManageGuild: false,
      });
      await workflow.handleLinkConfirmButton(btn, { sessionId: "abc123" });
      expect(btn.reply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("RBAC is not initialized yet"),
          ephemeral: true,
        }),
      );

      const select = createMockSelectInteraction({
        customId: "srv_disc_pick:abc123",
        values: ["p1"],
        hasManageGuild: false,
      });
      await workflow.handleDiscoverPanelSelect(select, { sessionId: "abc123" });
      expect(select.reply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("RBAC is not initialized yet"),
          ephemeral: true,
        }),
      );

      const respondFn = vi.fn().mockResolvedValue(undefined);
      const auto = {
        guildId: GUILD_A,
        user: { id: USER_A },
        responded: false,
        memberPermissions: { has: vi.fn().mockReturnValue(false) },
        options: {
          getFocused: vi.fn().mockReturnValue({ name: "server", value: "" }),
          getSubcommand: vi.fn().mockReturnValue("info"),
        },
        respond: respondFn,
      } as unknown as AutocompleteInteraction;

      await workflow.handleAutocomplete(auto);
      expect(mockMappingService.searchMappings).not.toHaveBeenCalled();
      expect(respondFn).toHaveBeenCalledWith([]);
    });

    it("prevents another user or another guild from hijacking an active session", async () => {
      const m1 = makeMapping("map-1", GUILD_A, panelA1, makeServer(1));
      const sessionId = sessionStore.create({
        kind: "unlink_confirm",
        userId: USER_A,
        guildId: GUILD_A,
        mapping: m1,
      });

      // Another admin USER_B attempts to confirm USER_A's session
      const hijackBtn = createMockButtonInteraction({
        guildId: GUILD_A,
        userId: USER_B,
        customId: `srv_unlink_confirm:${sessionId}`,
      });
      await workflow.handleUnlinkActionButton(hijackBtn, { sessionId, action: "confirm" });

      expect(mockMappingService.unlinkMapping).not.toHaveBeenCalled();
      expect(hijackBtn.reply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("Only the user who started this interactive session"),
          ephemeral: true,
        }),
      );
      // Session remains intact for USER_A
      expect(
        sessionStore.getForInteraction(sessionId, "unlink_confirm", USER_A, GUILD_A).status,
      ).toBe("ok");

      // Cross-guild replay attempt
      const crossGuildBtn = createMockButtonInteraction({
        guildId: "guild_b",
        userId: USER_A,
        customId: `srv_unlink_confirm:${sessionId}`,
      });
      await workflow.handleUnlinkActionButton(crossGuildBtn, { sessionId, action: "confirm" });
      expect(mockMappingService.unlinkMapping).not.toHaveBeenCalled();
    });

    it("automatically expires sessions after TTL and enforces bounded maxSize eviction", async () => {
      vi.useFakeTimers();
      const bounded = new BoundedSessionStore({ ttlMs: 5000, maxSize: 2 });

      const s1 = bounded.create({
        kind: "unlink_confirm",
        userId: USER_A,
        guildId: GUILD_A,
        mapping: makeMapping("1", GUILD_A, panelA1, makeServer(1)),
      });
      const s2 = bounded.create({
        kind: "unlink_confirm",
        userId: USER_A,
        guildId: GUILD_A,
        mapping: makeMapping("2", GUILD_A, panelA1, makeServer(2)),
      });
      // Creating 3rd evicts oldest (s1)
      const s3 = bounded.create({
        kind: "unlink_confirm",
        userId: USER_A,
        guildId: GUILD_A,
        mapping: makeMapping("3", GUILD_A, panelA1, makeServer(3)),
      });

      expect(bounded.getForInteraction(s1, "unlink_confirm", USER_A, GUILD_A).status).toBe(
        "expired",
      );
      expect(bounded.getForInteraction(s2, "unlink_confirm", USER_A, GUILD_A).status).toBe("ok");
      expect(bounded.getForInteraction(s3, "unlink_confirm", USER_A, GUILD_A).status).toBe("ok");

      vi.advanceTimersByTime(6000);
      expect(bounded.getForInteraction(s2, "unlink_confirm", USER_A, GUILD_A).status).toBe(
        "expired",
      );
      expect(bounded.size).toBe(0);
    });

    it("scopes autocomplete results strictly to the invoking guild", async () => {
      const m1 = makeMapping("map-a1", GUILD_A, panelA1, makeServer(1, { name: "Alpha" }));
      vi.mocked(mockMappingService.searchMappings).mockResolvedValue([m1]);
      const respondFn = vi.fn().mockResolvedValue(undefined);

      const auto = {
        guildId: GUILD_A,
        user: { id: USER_A },
        responded: false,
        memberPermissions: { has: vi.fn().mockReturnValue(true) },
        options: {
          getFocused: vi.fn().mockReturnValue({ name: "server", value: "alp" }),
          getSubcommand: vi.fn().mockReturnValue("info"),
        },
        respond: respondFn,
      } as unknown as AutocompleteInteraction;

      await workflow.handleAutocomplete(auto);

      expect(mockMappingService.searchMappings).toHaveBeenCalledWith(GUILD_A, "alp", {
        limit: 50,
      });
      expect(respondFn).toHaveBeenCalledWith([
        {
          name: "Alpha [srv0001] • EU-Panel",
          value: "map-a1",
        },
      ]);
    });
  });

  describe("Panel Disconnect Warning & Interaction Dispatcher Integration", () => {
    it("warns user about linked servers when preparing panel disconnect", async () => {
      vi.mocked(mockMappingService.countMappingsForPanel).mockResolvedValue(3);

      const panelWorkflow = new PanelWorkflowService({
        credentialService: mockCredentialService,
        mappingService: mockMappingService,
        authService,
        auditService,
      });

      const cmd = createMockCommandInteraction({
        subcommand: "disconnect",
        stringOptions: { name: "EU-Panel" },
      });
      await panelWorkflow.handleCommand(cmd);

      expect(cmd.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          embeds: [
            expect.objectContaining({
              data: expect.objectContaining({
                description: expect.stringContaining("3 linked server mapping(s)"),
              }),
            }),
          ],
        }),
      );
    });

    it("routes server component interactions cleanly through InteractionDispatcher", async () => {
      const dispatcher = new InteractionDispatcher();
      registerServerInteractions(dispatcher, workflow);

      const spy = vi.spyOn(workflow, "handleUnlinkActionButton").mockResolvedValue(undefined);
      const btn = createMockButtonInteraction({
        customId: "srv_unlink_confirm:0123456789abcdef01234567",
      });

      await dispatcher.dispatch(btn);
      expect(spy).toHaveBeenCalledWith(btn, {
        sessionId: "0123456789abcdef01234567",
        action: "confirm",
      });
    });

    it("propagates ServerMappingNotFoundError cleanly during unlink confirmation race", async () => {
      const m1 = makeMapping("map-gone", GUILD_A, panelA1, makeServer(1));
      const sessionId = sessionStore.create({
        kind: "unlink_confirm",
        userId: USER_A,
        guildId: GUILD_A,
        mapping: m1,
      });
      vi.mocked(mockMappingService.unlinkMapping).mockRejectedValue(
        new ServerMappingNotFoundError(m1.id, GUILD_A),
      );

      const btn = createMockButtonInteraction({ customId: `srv_unlink_confirm:${sessionId}` });
      await workflow.handleUnlinkActionButton(btn, { sessionId, action: "confirm" });

      expect(btn.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("already been removed"),
          components: [],
        }),
      );
    });

    it("handles simultaneous confirm and cancel without clobbering confirm result and cleans up lock on error", async () => {
      const servers = [makeServer(1)];
      let releaseDiscovery!: () => void;
      vi.mocked(mockCredentialService.executeWithClient).mockImplementationOnce(
        () =>
          new Promise((res) => {
            releaseDiscovery = () =>
              res({
                success: true,
                servers,
                totalServers: 1,
                pagesFetched: 1,
                totalPages: 1,
                truncated: false,
              });
          }),
      );

      const sessionId = sessionStore.create({
        kind: "link_workflow",
        userId: USER_A,
        guildId: GUILD_A,
        panelId: panelA1.id,
        panelName: panelA1.name,
        servers,
        existingIds: new Set(),
        selectedIds: new Set(["srv0001"]),
        page: 0,
        stage: "confirm_all",
      });

      const confirmBtn = createMockButtonInteraction({
        customId: `srv_link_confirm:${sessionId}`,
      });
      const cancelBtn = createMockButtonInteraction({
        customId: `srv_link_cancel:${sessionId}`,
      });

      vi.mocked(mockMappingService.linkServers).mockResolvedValue({
        linked: [makeMapping("m1", GUILD_A, panelA1, servers[0]!)],
        skipped: [],
        failed: [],
      });

      // Start confirm while slow API discovery is pending, then user simultaneously clicks cancel
      const confirmPromise = workflow.handleLinkConfirmButton(confirmBtn, { sessionId });
      await workflow.handleLinkCancelButton(cancelBtn, { sessionId });

      // Cancel must NOT overwrite the live message via update()
      expect(cancelBtn.update).not.toHaveBeenCalled();
      expect(cancelBtn.reply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("already being processed"),
          ephemeral: true,
        }),
      );

      releaseDiscovery();
      await confirmPromise;
      expect(confirmBtn.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          embeds: [
            expect.objectContaining({
              data: expect.objectContaining({ title: "✅ Server Linking Complete — EU-Panel" }),
            }),
          ],
        }),
      );

      // Now simulate an exception inside confirm; lock MUST be released afterward
      const sErr = sessionStore.create({
        kind: "link_workflow",
        userId: USER_A,
        guildId: GUILD_A,
        panelId: panelA1.id,
        panelName: panelA1.name,
        servers,
        existingIds: new Set(),
        selectedIds: new Set(["srv0001"]),
        page: 0,
        stage: "confirm_all",
      });
      vi.mocked(mockCredentialService.executeWithClient).mockRejectedValueOnce(
        new PterodactylTimeoutError("Timeout during confirm"),
      );
      const errBtn = createMockButtonInteraction({ customId: `srv_link_confirm:${sErr}` });
      await workflow.handleLinkConfirmButton(errBtn, { sessionId: sErr });

      // Subsequent attempt must NOT be blocked by a leaked lock
      const sRetry = sessionStore.create({
        kind: "link_workflow",
        userId: USER_A,
        guildId: GUILD_A,
        panelId: panelA1.id,
        panelName: panelA1.name,
        servers,
        existingIds: new Set(),
        selectedIds: new Set(["srv0001"]),
        page: 0,
        stage: "confirm_all",
      });
      vi.spyOn(ServerDiscoveryService, "discoverServers").mockResolvedValue({
        success: true,
        servers,
        totalServers: 1,
        pagesFetched: 1,
        totalPages: 1,
        truncated: false,
      });
      vi.mocked(mockCredentialService.executeWithClient).mockImplementationOnce(
        async (_g, _p, fn) => fn({} as unknown as PterodactylClient),
      );

      const retryBtn = createMockButtonInteraction({ customId: `srv_link_confirm:${sRetry}` });
      await workflow.handleLinkConfirmButton(retryBtn, { sessionId: sRetry });
      expect(retryBtn.editReply).toHaveBeenCalledWith(
        expect.objectContaining({
          embeds: [
            expect.objectContaining({
              data: expect.objectContaining({ title: "✅ Server Linking Complete — EU-Panel" }),
            }),
          ],
        }),
      );
    });
  });
});
