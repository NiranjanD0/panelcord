import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  ChannelType,
  Collection,
  PermissionFlagsBits,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type RoleSelectMenuInteraction,
} from "discord.js";
import { AuthorizationService } from "../src/services/authorizationService.js";
import { AuditService } from "../src/services/auditService.js";
import { PermissionWorkflowService } from "../src/services/permissionWorkflowService.js";
import { AuditWorkflowService } from "../src/services/auditWorkflowService.js";
import { ServerWorkflowService } from "../src/services/serverWorkflowService.js";
import {
  ServerMappingService,
  type ServerMappingWithPanel,
} from "../src/services/serverMappingService.js";
import { ServerPowerService } from "../src/services/serverPowerService.js";
import { PanelCredentialService } from "../src/services/pterodactyl/panelCredentialService.js";
import { PanelWorkflowService } from "../src/services/panelWorkflowService.js";
import { PanelConnectionService } from "../src/services/pterodactyl/connectionService.js";
import { PERMISSION_ACTIONS } from "../src/services/permissions/types.js";
import { createInMemoryRbacPrisma } from "./helpers/inMemoryRbacPrisma.js";

function makeMember(
  userId: string,
  roleIds: string[],
  opts?: { isAdmin?: boolean; isManageGuild?: boolean },
) {
  const roleCache = new Collection<string, { id: string }>(roleIds.map((id) => [id, { id }]));
  return {
    id: userId,
    roles: { cache: roleCache },
    permissions: {
      has: vi.fn((perm) => {
        if (perm === PermissionFlagsBits.Administrator) return Boolean(opts?.isAdmin);
        if (perm === PermissionFlagsBits.ManageGuild) return Boolean(opts?.isManageGuild);
        return false;
      }),
    },
  };
}

function makeInteraction(opts: {
  guildId?: string;
  userId: string;
  ownerId?: string;
  roleIds?: string[];
  isAdmin?: boolean;
  isManageGuild?: boolean;
  subcommand?: string;
  strings?: Record<string, string | null>;
  integers?: Record<string, number | null>;
  booleans?: Record<string, boolean | null>;
  roles?: Record<string, { id: string } | null>;
  users?: Record<string, { id: string } | null>;
  channel?: unknown;
  customId?: string;
  values?: string[];
  guildRoles?: string[];
  memberCache?: Map<string, ReturnType<typeof makeMember>>;
}) {
  const guildId = opts.guildId ?? "guild-1";
  const ownerId = opts.ownerId ?? "owner-1";
  const member = makeMember(opts.userId, opts.roleIds ?? [], {
    isAdmin: opts.isAdmin,
    isManageGuild: opts.isManageGuild,
  });

  const guildRoleCache = new Collection<string, { id: string }>(
    (opts.guildRoles ?? ["role-admin", "role-op", "role-viewer"]).map((id) => [id, { id }]),
  );

  const memberCache = opts.memberCache ?? new Collection<string, ReturnType<typeof makeMember>>();
  if (memberCache instanceof Collection && !memberCache.has(opts.userId)) {
    memberCache.set(opts.userId, member);
  }

  const mock = {
    guildId,
    user: { id: opts.userId },
    member,
    memberPermissions: member.permissions,
    guild: {
      ownerId,
      roles: { cache: guildRoleCache },
      members: {
        cache: memberCache,
        fetch: vi.fn(async (id: string) => {
          const found = memberCache.get(id);
          if (!found) throw new Error("Unknown Member");
          return found;
        }),
        me: { id: "bot-id" },
      },
    },
    customId: opts.customId ?? "",
    values: opts.values ?? [],
    isChatInputCommand: () => !opts.customId && opts.values === undefined,
    isButton: () => Boolean(opts.customId) && opts.values === undefined,
    isRoleSelectMenu: () => opts.values !== undefined,
    isStringSelectMenu: () => opts.values !== undefined,
    isAnySelectMenu: () => opts.values !== undefined,
    options: {
      getSubcommand: vi.fn().mockReturnValue(opts.subcommand ?? "list"),
      getString: vi.fn((k: string) => opts.strings?.[k] ?? null),
      getInteger: vi.fn((k: string) => opts.integers?.[k] ?? null),
      getBoolean: vi.fn((k: string) => opts.booleans?.[k] ?? null),
      getRole: vi.fn((k: string) => opts.roles?.[k] ?? null),
      getUser: vi.fn((k: string) => opts.users?.[k] ?? null),
      getChannel: vi.fn().mockReturnValue(opts.channel ?? null),
      getFocused: vi.fn().mockReturnValue({ name: "server", value: "" }),
    },
    reply: vi.fn().mockImplementation(async () => {
      mock.replied = true;
    }),
    deferReply: vi.fn().mockImplementation(async () => {
      mock.deferred = true;
    }),
    deferUpdate: vi.fn().mockImplementation(async () => {
      mock.deferred = true;
    }),
    update: vi.fn().mockImplementation(async () => {
      mock.replied = true;
    }),
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    respond: vi.fn().mockResolvedValue(undefined),
    replied: false,
    deferred: false,
  };

  return mock;
}

describe("Phase 03.5 RBAC & Audit Discord Workflows", () => {
  const GUILD_ID = "guild-1";
  const OWNER_ID = "owner-1";
  const ADMIN_ID = "admin-1";
  const OP_ID = "op-1";
  const VIEWER_ID = "viewer-1";
  const ROLE_ADMIN = "role-admin";
  const ROLE_OP = "role-op";
  const ROLE_VIEWER = "role-viewer";

  let db: ReturnType<typeof createInMemoryRbacPrisma>;
  let authService: AuthorizationService;
  let auditService: AuditService;
  let permWorkflow: PermissionWorkflowService;
  let auditWorkflow: AuditWorkflowService;
  let serverWorkflow: ServerWorkflowService;
  let mockMappingService: ServerMappingService;
  let mockPowerService: ServerPowerService;
  let mapping1: ServerMappingWithPanel;
  let mapping2: ServerMappingWithPanel;

  beforeEach(() => {
    db = createInMemoryRbacPrisma();
    db.seedServerMapping({ id: "map-1", guildId: GUILD_ID, serverName: "Survival" });
    db.seedServerMapping({ id: "map-2", guildId: GUILD_ID, serverName: "Creative" });

    authService = new AuthorizationService({ prismaClient: db.prisma });
    auditService = new AuditService({ prismaClient: db.prisma });

    mapping1 = {
      id: "map-1",
      guildId: GUILD_ID,
      panelConnectionId: "panel-1",
      panelName: "MainPanel",
      panelUrl: "https://panel.example.com",
      pterodactylServerId: "srv001",
      pterodactylUuid: "uuid-1",
      serverName: "Survival",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    mapping2 = {
      id: "map-2",
      guildId: GUILD_ID,
      panelConnectionId: "panel-1",
      panelName: "MainPanel",
      panelUrl: "https://panel.example.com",
      pterodactylServerId: "srv002",
      pterodactylUuid: "uuid-2",
      serverName: "Creative",
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    mockMappingService = {
      listMappings: vi.fn().mockResolvedValue([mapping1, mapping2]),
      getMapping: vi.fn(async (_g, id) => (id === "map-1" ? mapping1 : mapping2)),
      resolveMapping: vi.fn(async (_g, q) =>
        q === "map-1" || q === "Survival" ? mapping1 : mapping2,
      ),
      searchMappings: vi.fn().mockResolvedValue([mapping1, mapping2]),
      linkServers: vi.fn(),
      unlinkMapping: vi.fn().mockResolvedValue(mapping1),
      countMappingsByPanel: vi.fn().mockResolvedValue(new Map()),
      countMappingsForPanel: vi.fn().mockResolvedValue(2),
    } as unknown as ServerMappingService;

    mockPowerService = {
      inspectServer: vi.fn(),
      checkKillEligibility: vi.fn().mockResolvedValue({
        eligible: true,
        mapping: mapping1,
        currentState: "running",
      }),
      executePowerAction: vi.fn().mockResolvedValue({
        outcome: "accepted",
        signal: "start",
        mapping: mapping1,
        previousState: "offline",
        message: "Accepted",
      }),
    } as unknown as ServerPowerService;

    const mockCredentialService = {
      listConnections: vi.fn().mockResolvedValue([]),
      executeWithClient: vi.fn(),
    } as unknown as PanelCredentialService;

    permWorkflow = new PermissionWorkflowService({
      authService,
      auditService,
      mappingService: mockMappingService,
    });
    auditWorkflow = new AuditWorkflowService({
      authService,
      auditService,
      mappingService: mockMappingService,
    });
    serverWorkflow = new ServerWorkflowService({
      credentialService: mockCredentialService,
      mappingService: mockMappingService,
      powerService: mockPowerService,
      authService,
      auditService,
    });
  });

  it("completes interactive /permissions setup, revokes implicit ManageGuild, and enforces /server RBAC + audit trails", async () => {
    // 1. Guild Owner initializes RBAC using direct setup options
    const setupCmd = makeInteraction({
      userId: OWNER_ID,
      subcommand: "setup",
      roles: {
        admin_role: { id: ROLE_ADMIN },
        operator_role: { id: ROLE_OP },
        viewer_role: { id: ROLE_VIEWER },
      },
    });
    await permWorkflow.handleCommand(setupCmd as unknown as ChatInputCommandInteraction);
    expect(setupCmd.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("RBAC Initialized"),
      }),
    );

    // 2. Unmapped ManageGuild user is now DENIED + authorization.denied audited
    const legacyCmd = makeInteraction({
      userId: "legacy-mod",
      isManageGuild: true,
      subcommand: "list",
    });
    await serverWorkflow.handleCommand(legacyCmd as unknown as ChatInputCommandInteraction);
    expect(legacyCmd.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Missing required PanelCord permission"),
      }),
    );
    const deniedEvents = await auditService.listEvents({
      guildId: GUILD_ID,
      action: "authorization.denied",
    });
    expect(deniedEvents.totalCount).toBe(1);

    // 3. Operator CAN /server start (records ACCEPTED, NOT CONFIRMED) and CANNOT /server kill
    const startCmd = makeInteraction({
      userId: OP_ID,
      roleIds: [ROLE_OP],
      subcommand: "start",
      strings: { server: "map-1" },
    });
    await serverWorkflow.handleCommand(startCmd as unknown as ChatInputCommandInteraction);
    expect(mockPowerService.executePowerAction).toHaveBeenCalledWith(
      GUILD_ID,
      "map-1",
      "start",
      expect.any(Object),
    );
    const powerAudits = await auditService.listEvents({
      guildId: GUILD_ID,
      action: "server.power.start",
    });
    expect(powerAudits.events[0]?.outcome).toBe("ACCEPTED");

    const killCmd = makeInteraction({
      userId: OP_ID,
      roleIds: [ROLE_OP],
      subcommand: "kill",
      strings: { server: "map-1" },
    });
    await serverWorkflow.handleCommand(killCmd as unknown as ChatInputCommandInteraction);
    expect(killCmd.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("server.power.kill"),
      }),
    );
  });

  it("blocks active confirmation if permission override is revoked mid-session", async () => {
    await authService.setupGuild({
      guildId: GUILD_ID,
      actorId: OWNER_ID,
      context: { guildId: GUILD_ID, userId: OWNER_ID, roleIds: [], guildOwnerId: OWNER_ID },
      adminRoleId: ROLE_ADMIN,
      operatorRoleId: ROLE_OP,
    });
    await authService.setPermissionOverride({
      guildId: GUILD_ID,
      actorId: ADMIN_ID,
      context: {
        guildId: GUILD_ID,
        userId: ADMIN_ID,
        roleIds: [ROLE_ADMIN],
        guildOwnerId: OWNER_ID,
      },
      targetType: "ROLE",
      targetId: ROLE_OP,
      action: PERMISSION_ACTIONS.SERVER_POWER_KILL,
      effect: "GRANT",
      serverMappingId: "map-1",
    });

    // Operator initiates /server kill and receives confirmation button
    const killCmd = makeInteraction({
      userId: OP_ID,
      roleIds: [ROLE_OP],
      subcommand: "kill",
      strings: { server: "map-1" },
    });
    await serverWorkflow.handleCommand(killCmd as unknown as ChatInputCommandInteraction);
    const replyPayload = (killCmd.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    const confirmId: string = replyPayload.components[0].components[0].data.custom_id;
    const sessionId = confirmId.split(":")[1]!;

    // Admin revokes Operator's kill permission while confirmation is open
    await authService.clearPermissionOverride({
      guildId: GUILD_ID,
      actorId: ADMIN_ID,
      context: {
        guildId: GUILD_ID,
        userId: ADMIN_ID,
        roleIds: [ROLE_ADMIN],
        guildOwnerId: OWNER_ID,
      },
      targetType: "ROLE",
      targetId: ROLE_OP,
      action: PERMISSION_ACTIONS.SERVER_POWER_KILL,
      serverMappingId: "map-1",
    });

    // Operator clicks Confirm Kill -> blocked immediately by live RBAC revalidation
    const confirmBtn = makeInteraction({
      userId: OP_ID,
      roleIds: [ROLE_OP],
      customId: confirmId,
    });
    await serverWorkflow.handleKillActionButton(confirmBtn as unknown as ButtonInteraction, {
      sessionId,
      action: "confirm",
    });
    expect(mockPowerService.executePowerAction).not.toHaveBeenCalled();
    expect(confirmBtn.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Missing required PanelCord permission"),
      }),
    );
  });

  it("filters /server list and autocomplete per server-scoped assignment without leaking unauthorized servers", async () => {
    await authService.setupGuild({
      guildId: GUILD_ID,
      actorId: OWNER_ID,
      context: { guildId: GUILD_ID, userId: OWNER_ID, roleIds: [], guildOwnerId: OWNER_ID },
      adminRoleId: ROLE_ADMIN,
    });
    const SRV1_VIEWER = "role-srv1-viewer";
    await authService.assignRole({
      guildId: GUILD_ID,
      actorId: ADMIN_ID,
      context: {
        guildId: GUILD_ID,
        userId: ADMIN_ID,
        roleIds: [ROLE_ADMIN],
        guildOwnerId: OWNER_ID,
      },
      roleId: SRV1_VIEWER,
      level: "VIEWER",
      serverMappingId: "map-1",
    });

    const listCmd = makeInteraction({
      userId: VIEWER_ID,
      roleIds: [SRV1_VIEWER],
      subcommand: "list",
    });
    await serverWorkflow.handleCommand(listCmd as unknown as ChatInputCommandInteraction);
    const listEmbed = (listCmd.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0].embeds[0];
    expect(listEmbed.data.title).toContain("(1)");
    expect(JSON.stringify(listEmbed.data.fields)).toContain("Survival");
    expect(JSON.stringify(listEmbed.data.fields)).not.toContain("Creative");

    // Autocomplete on /server status shows ONLY map-1, and on /server kill returns []
    const statusAuto = makeInteraction({
      userId: VIEWER_ID,
      roleIds: [SRV1_VIEWER],
      subcommand: "status",
    });
    await serverWorkflow.handleAutocomplete(statusAuto as unknown as AutocompleteInteraction);
    expect(statusAuto.respond).toHaveBeenCalledWith([expect.objectContaining({ value: "map-1" })]);

    const killAuto = makeInteraction({
      userId: VIEWER_ID,
      roleIds: [SRV1_VIEWER],
      subcommand: "kill",
    });
    await serverWorkflow.handleAutocomplete(killAuto as unknown as AutocompleteInteraction);
    expect(killAuto.respond).toHaveBeenCalledWith([]);
  });

  it("supports /permissions role pickers, destructive revoke confirmation, list deleted role display, check, and safe reset", async () => {
    // Interactive setup flow with RoleSelectMenu
    const interactiveSetup = makeInteraction({ userId: OWNER_ID, subcommand: "setup" });
    await permWorkflow.handleCommand(interactiveSetup as unknown as ChatInputCommandInteraction);
    const firstReply = (interactiveSetup.reply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    const adminMenuId: string = firstReply.components[0].components[0].data.custom_id;
    const setupSessionId = adminMenuId.split(":")[2]!;

    const rolePick = makeInteraction({
      userId: OWNER_ID,
      customId: adminMenuId,
      values: [ROLE_ADMIN],
    });
    await permWorkflow.handleSetupRoleSelect(
      rolePick as unknown as RoleSelectMenuInteraction,
      setupSessionId,
      "ADMIN",
    );

    const doneBtn = makeInteraction({
      userId: OWNER_ID,
      customId: `perm:setup_done:${setupSessionId}:confirm`,
    });
    await permWorkflow.handleSetupDoneButton(
      doneBtn as unknown as ButtonInteraction,
      setupSessionId,
      "confirm",
    );
    expect(doneBtn.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("RBAC Initialized") }),
    );

    // Assign role including a deleted role ID ("role-deleted") and inspect /permissions list
    await authService.assignRole({
      guildId: GUILD_ID,
      actorId: ADMIN_ID,
      context: {
        guildId: GUILD_ID,
        userId: ADMIN_ID,
        roleIds: [ROLE_ADMIN],
        guildOwnerId: OWNER_ID,
      },
      roleId: "role-deleted",
      level: "VIEWER",
    });

    const listCmd = makeInteraction({
      userId: ADMIN_ID,
      roleIds: [ROLE_ADMIN],
      subcommand: "list",
      guildRoles: [ROLE_ADMIN, ROLE_OP],
    });
    await permWorkflow.handleCommand(listCmd as unknown as ChatInputCommandInteraction);
    expect(listCmd.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Deleted Role (`role-deleted`)"),
      }),
    );

    // Confirm /permissions revoke on role-deleted
    const revokeCmd = makeInteraction({
      userId: ADMIN_ID,
      roleIds: [ROLE_ADMIN],
      subcommand: "revoke",
      roles: { role: { id: "role-deleted" } },
    });
    await permWorkflow.handleCommand(revokeCmd as unknown as ChatInputCommandInteraction);
    const revokePayload = (revokeCmd.reply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    const yesBtnId: string = revokePayload.components[0].components[0].data.custom_id;
    const permConfirmSession = yesBtnId.split(":")[2]!;

    const confirmBtn = makeInteraction({
      userId: ADMIN_ID,
      roleIds: [ROLE_ADMIN],
      customId: yesBtnId,
    });
    await permWorkflow.handleConfirmButton(
      confirmBtn as unknown as ButtonInteraction,
      permConfirmSession,
      true,
    );
    expect(confirmBtn.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("Role Assignment Revoked") }),
    );

    // Check effective permissions for a live member
    const checkMemberCache = new Collection<string, ReturnType<typeof makeMember>>();
    checkMemberCache.set(OP_ID, makeMember(OP_ID, [ROLE_ADMIN]));
    const checkCmd = makeInteraction({
      userId: ADMIN_ID,
      roleIds: [ROLE_ADMIN],
      subcommand: "check",
      users: { user: { id: OP_ID } },
      memberCache: checkMemberCache,
    });
    await permWorkflow.handleCommand(checkCmd as unknown as ChatInputCommandInteraction);
    expect(checkCmd.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Effective Role Level:** ADMIN"),
      }),
    );

    // Reset (keep_initialized) requires confirmation and preserves RBAC initialized state
    const resetCmd = makeInteraction({
      userId: OWNER_ID,
      roleIds: [ROLE_ADMIN],
      subcommand: "reset",
    });
    await permWorkflow.handleCommand(resetCmd as unknown as ChatInputCommandInteraction);
    const resetPayload = (resetCmd.reply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    const resetYesId: string = resetPayload.components[0].components[0].data.custom_id;
    const resetConfirm = makeInteraction({
      userId: OWNER_ID,
      roleIds: [ROLE_ADMIN],
      customId: resetYesId,
    });
    await permWorkflow.handleConfirmButton(
      resetConfirm as unknown as ButtonInteraction,
      resetYesId.split(":")[2]!,
      true,
    );
    expect(resetConfirm.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Initialized (Owner/Recovery active)"),
      }),
    );
  });

  it("enforces /audit authorization, pagination, channel permission checks, and retention bounds", async () => {
    await authService.setupGuild({
      guildId: GUILD_ID,
      actorId: OWNER_ID,
      context: { guildId: GUILD_ID, userId: OWNER_ID, roleIds: [], guildOwnerId: OWNER_ID },
      adminRoleId: ROLE_ADMIN,
      operatorRoleId: ROLE_OP,
    });

    // Operator cannot access /audit list or /audit retention
    const opAudit = makeInteraction({ userId: OP_ID, roleIds: [ROLE_OP], subcommand: "list" });
    await auditWorkflow.handleCommand(opAudit as unknown as ChatInputCommandInteraction);
    expect(opAudit.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("audit.view") }),
    );

    // Admin validates channel missing EmbedLinks permission cleanly
    const badChannel = {
      id: "chan-bad",
      guildId: GUILD_ID,
      type: ChannelType.GuildText,
      permissionsFor: vi.fn().mockReturnValue({
        has: vi.fn((perm) => perm !== PermissionFlagsBits.EmbedLinks),
      }),
    };
    const channelCmd = makeInteraction({
      userId: ADMIN_ID,
      roleIds: [ROLE_ADMIN],
      subcommand: "channel",
      channel: badChannel,
    });
    await auditWorkflow.handleCommand(channelCmd as unknown as ChatInputCommandInteraction);
    expect(channelCmd.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("Embed Links") }),
    );

    // Admin updates retention and views paginated /audit list
    const retentionCmd = makeInteraction({
      userId: ADMIN_ID,
      roleIds: [ROLE_ADMIN],
      subcommand: "retention",
      integers: { days: 14, max_events: 500 },
    });
    await auditWorkflow.handleCommand(retentionCmd as unknown as ChatInputCommandInteraction);
    expect(retentionCmd.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("14 day(s)") }),
    );

    const listAudit = makeInteraction({
      userId: ADMIN_ID,
      roleIds: [ROLE_ADMIN],
      subcommand: "list",
    });
    await auditWorkflow.handleCommand(listAudit as unknown as ChatInputCommandInteraction);
    expect(listAudit.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        allowedMentions: { parse: [] },
        embeds: [
          expect.objectContaining({
            data: expect.objectContaining({ title: "PanelCord Audit Log" }),
          }),
        ],
      }),
    );
  });

  it("drops revoked servers during open /server list pagination and prevents hijack/concurrent panel disconnect clicks", async () => {
    await authService.setupGuild({
      guildId: GUILD_ID,
      actorId: OWNER_ID,
      context: { guildId: GUILD_ID, userId: OWNER_ID, roleIds: [], guildOwnerId: OWNER_ID },
      adminRoleId: ROLE_ADMIN,
      viewerRoleId: ROLE_VIEWER,
    });

    // Seed 12 servers so /server list creates 2 pages (10 + 2)
    const manyMappings: ServerMappingWithPanel[] = Array.from({ length: 12 }, (_, idx) => {
      const id = `map-page-${idx + 1}`;
      db.seedServerMapping({ id, guildId: GUILD_ID, serverName: `Srv-${idx + 1}` });
      return {
        ...mapping1,
        id,
        pterodactylServerId: `srv${idx + 1}`,
        pterodactylUuid: `uuid-${idx + 1}`,
        serverName: `Srv-${idx + 1}`,
      };
    });
    vi.mocked(mockMappingService.listMappings).mockResolvedValue(manyMappings);

    const openList = makeInteraction({
      userId: VIEWER_ID,
      roleIds: [ROLE_VIEWER],
      subcommand: "list",
    });
    await serverWorkflow.handleCommand(openList as unknown as ChatInputCommandInteraction);
    const listPayload = (openList.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    const nextBtnId: string = listPayload.components[0].components[1].data.custom_id;
    const sessionId = nextBtnId.split(":")[1]!;

    // Deny access to map-page-11 & map-page-12 before Viewer clicks Next
    for (const id of ["map-page-11", "map-page-12"]) {
      await authService.setPermissionOverride({
        guildId: GUILD_ID,
        actorId: ADMIN_ID,
        context: {
          guildId: GUILD_ID,
          userId: ADMIN_ID,
          roleIds: [ROLE_ADMIN],
          guildOwnerId: OWNER_ID,
        },
        targetType: "USER",
        targetId: VIEWER_ID,
        action: PERMISSION_ACTIONS.SERVER_VIEW,
        effect: "DENY",
        serverMappingId: id,
      });
    }

    const nextBtn = makeInteraction({
      userId: VIEWER_ID,
      roleIds: [ROLE_VIEWER],
      customId: nextBtnId,
    });
    await serverWorkflow.handleListPageButton(nextBtn as unknown as ButtonInteraction, {
      sessionId,
      dir: "next",
    });
    const pageUpdate = (nextBtn.editReply as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(pageUpdate.embeds[0].data.title).toContain("(10)");

    // Non-initiator trying to confirm /panel disconnect even with ADMIN role is rejected
    const panelCreds = {
      getConnection: vi.fn().mockResolvedValue({ id: "p1", guildId: GUILD_ID, name: "Main" }),
      deleteConnection: vi.fn().mockResolvedValue(undefined),
    } as unknown as PanelCredentialService;
    const panelWf = new PanelWorkflowService({
      credentialService: panelCreds,
      connectionService: new PanelConnectionService(),
      authService,
      auditService,
    });
    const hijackDisconnect = {
      ...makeInteraction({
        userId: ADMIN_ID,
        roleIds: [ROLE_ADMIN],
        customId: "panel_disconnect_confirm:p1",
      }),
      message: { interactionMetadata: { user: { id: OWNER_ID } } },
    } as unknown as ButtonInteraction;

    await panelWf.handleDisconnectButton(hijackDisconnect, {
      action: "confirm",
      connectionId: "p1",
    });
    expect(panelCreds.deleteConnection).not.toHaveBeenCalled();
  });
});
