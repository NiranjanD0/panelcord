import { describe, expect, it, beforeEach } from "vitest";
import type { PrismaClient } from "../src/database/generated/client.ts";
import {
  AuthorizationService,
  PermissionConfigurationError,
  PermissionDeniedError,
  type AuthorizationEvaluationContext,
} from "../src/services/authorizationService.js";
import {
  ALL_PERMISSION_ACTIONS,
  PERMISSION_ACTIONS,
  getActionsForLevel,
} from "../src/services/permissions/types.js";
import { createInMemoryRbacPrisma } from "./helpers/inMemoryRbacPrisma.js";

describe("AuthorizationService & RBAC Precedence (Phase 03.5)", () => {
  const GUILD_A = "guild-a";
  const GUILD_B = "guild-b";
  const OWNER_ID = "user-owner";
  const ADMIN_ID = "user-admin";
  const OP_ID = "user-op";
  const VIEWER_ID = "user-viewer";
  const OUTSIDER_ID = "user-outsider";

  const ROLE_ADMIN = "role-admin";
  const ROLE_OP = "role-op";
  const ROLE_VIEWER = "role-viewer";

  const SRV_1 = "srv-map-1";
  const SRV_2 = "srv-map-2";
  const SRV_B = "srv-map-guild-b";

  let db: ReturnType<typeof createInMemoryRbacPrisma>;
  let authService: AuthorizationService;

  const ownerCtx = (
    overrides?: Partial<AuthorizationEvaluationContext>,
  ): AuthorizationEvaluationContext => ({
    guildId: GUILD_A,
    userId: OWNER_ID,
    roleIds: [],
    guildOwnerId: OWNER_ID,
    hasDiscordAdministrator: true,
    hasDiscordManageGuild: true,
    ...overrides,
  });

  const adminCtx = (
    overrides?: Partial<AuthorizationEvaluationContext>,
  ): AuthorizationEvaluationContext => ({
    guildId: GUILD_A,
    userId: ADMIN_ID,
    roleIds: [ROLE_ADMIN],
    guildOwnerId: OWNER_ID,
    hasDiscordAdministrator: false,
    hasDiscordManageGuild: false,
    ...overrides,
  });

  beforeEach(() => {
    db = createInMemoryRbacPrisma();
    db.seedServerMapping({ id: SRV_1, guildId: GUILD_A, serverName: "Alpha" });
    db.seedServerMapping({ id: SRV_2, guildId: GUILD_A, serverName: "Beta" });
    db.seedServerMapping({ id: SRV_B, guildId: GUILD_B, serverName: "OtherGuild" });
    authService = new AuthorizationService({ prismaClient: db.prisma });
  });

  describe("Bootstrap and Post-Setup Lockout of Implicit ManageGuild", () => {
    it("allows ManageGuild and Guild Owner during uninitialized bootstrap, but denies unprivileged members", async () => {
      const manageGuildDecision = await authService.authorize(
        {
          guildId: GUILD_A,
          userId: "manager-1",
          roleIds: [],
          guildOwnerId: OWNER_ID,
          hasDiscordManageGuild: true,
        },
        PERMISSION_ACTIONS.PANEL_MANAGE,
      );
      expect(manageGuildDecision.allowed).toBe(true);
      expect(manageGuildDecision.source).toBe("bootstrap_manage_guild");

      const regularMemberDecision = await authService.authorize(
        {
          guildId: GUILD_A,
          userId: OUTSIDER_ID,
          roleIds: [],
          guildOwnerId: OWNER_ID,
          hasDiscordManageGuild: false,
        },
        PERMISSION_ACTIONS.SERVER_VIEW,
      );
      expect(regularMemberDecision.allowed).toBe(false);
    });

    it("stops trusting ManageGuild immediately after /permissions setup initializes RBAC", async () => {
      await authService.setupGuild({
        guildId: GUILD_A,
        actorId: OWNER_ID,
        context: ownerCtx(),
        adminRoleId: ROLE_ADMIN,
        operatorRoleId: ROLE_OP,
        viewerRoleId: ROLE_VIEWER,
      });

      const manageGuildOnlyUser: AuthorizationEvaluationContext = {
        guildId: GUILD_A,
        userId: "legacy-manager",
        roleIds: [],
        guildOwnerId: OWNER_ID,
        hasDiscordManageGuild: true,
        hasDiscordAdministrator: false,
      };

      for (const action of [
        PERMISSION_ACTIONS.PANEL_MANAGE,
        PERMISSION_ACTIONS.SERVER_VIEW,
        PERMISSION_ACTIONS.PERMISSIONS_MANAGE,
        PERMISSION_ACTIONS.AUDIT_VIEW,
      ]) {
        const decision = await authService.authorize(manageGuildOnlyUser, action);
        expect(decision.allowed).toBe(false);
        expect(decision.rbacInitialized).toBe(true);
      }
    });
  });

  describe("Built-In Role Matrices & Unknown Actions", () => {
    beforeEach(async () => {
      await authService.setupGuild({
        guildId: GUILD_A,
        actorId: OWNER_ID,
        context: ownerCtx(),
        adminRoleId: ROLE_ADMIN,
        operatorRoleId: ROLE_OP,
        viewerRoleId: ROLE_VIEWER,
      });
    });

    it("grants ADMIN all registered actions, OPERATOR view+start/stop/restart without kill/panel/config, and VIEWER read-only", async () => {
      const adminSummary = await authService.inspectEffectivePermissions(adminCtx());
      expect(adminSummary.allowedActions).toEqual(ALL_PERMISSION_ACTIONS);

      const opSummary = await authService.inspectEffectivePermissions({
        guildId: GUILD_A,
        userId: OP_ID,
        roleIds: [ROLE_OP],
        guildOwnerId: OWNER_ID,
      });
      expect(opSummary.allowedActions.sort()).toEqual(
        [
          PERMISSION_ACTIONS.SERVER_VIEW,
          PERMISSION_ACTIONS.SERVER_INFO,
          PERMISSION_ACTIONS.SERVER_STATUS,
          PERMISSION_ACTIONS.SERVER_RESOURCES,
          PERMISSION_ACTIONS.SERVER_POWER_START,
          PERMISSION_ACTIONS.SERVER_POWER_STOP,
          PERMISSION_ACTIONS.SERVER_POWER_RESTART,
          PERMISSION_ACTIONS.DASHBOARD_VIEW,
          PERMISSION_ACTIONS.DASHBOARD_REFRESH,
          PERMISSION_ACTIONS.DASHBOARD_SELECT_SERVER,
          PERMISSION_ACTIONS.MONITOR_VIEW,
          PERMISSION_ACTIONS.ALERTS_VIEW,
          PERMISSION_ACTIONS.CONSOLE_COMMAND,
          PERMISSION_ACTIONS.CONSOLE_LOGS,
        ].sort(),
      );
      expect(opSummary.deniedActions).toContain(PERMISSION_ACTIONS.SERVER_POWER_KILL);
      expect(opSummary.deniedActions).toContain(PERMISSION_ACTIONS.PANEL_MANAGE);
      expect(opSummary.deniedActions).toContain(PERMISSION_ACTIONS.PERMISSIONS_MANAGE);
      expect(opSummary.deniedActions).toContain(PERMISSION_ACTIONS.AUDIT_MANAGE);
      expect(opSummary.deniedActions).toContain(PERMISSION_ACTIONS.DASHBOARD_MANAGE);
      expect(opSummary.deniedActions).toContain(PERMISSION_ACTIONS.MONITOR_MANAGE);
      expect(opSummary.deniedActions).toContain(PERMISSION_ACTIONS.ALERTS_MANAGE);

      const viewerSummary = await authService.inspectEffectivePermissions({
        guildId: GUILD_A,
        userId: VIEWER_ID,
        roleIds: [ROLE_VIEWER],
        guildOwnerId: OWNER_ID,
      });
      expect(viewerSummary.allowedActions.sort()).toEqual(
        [
          PERMISSION_ACTIONS.SERVER_VIEW,
          PERMISSION_ACTIONS.SERVER_INFO,
          PERMISSION_ACTIONS.SERVER_STATUS,
          PERMISSION_ACTIONS.SERVER_RESOURCES,
          PERMISSION_ACTIONS.DASHBOARD_VIEW,
          PERMISSION_ACTIONS.DASHBOARD_REFRESH,
          PERMISSION_ACTIONS.DASHBOARD_SELECT_SERVER,
          PERMISSION_ACTIONS.MONITOR_VIEW,
          PERMISSION_ACTIONS.ALERTS_VIEW,
        ].sort(),
      );
      expect(viewerSummary.deniedActions).toContain(PERMISSION_ACTIONS.CONSOLE_COMMAND);
      expect(viewerSummary.deniedActions).toContain(PERMISSION_ACTIONS.CONSOLE_LOGS);
    });

    it("fails closed on unknown/unregistered permission actions and missing contexts", async () => {
      const unknown = await authService.authorize(adminCtx(), "server.console.exec");
      expect(unknown.allowed).toBe(false);
      expect(unknown.source).toBe("unknown_action");

      const missing = await authService.authorize(null, PERMISSION_ACTIONS.SERVER_VIEW);
      expect(missing.allowed).toBe(false);
      expect(missing.source).toBe("missing_context");
    });

    it("selects highest effective level when user holds multiple Discord roles", async () => {
      const multiRole = await authService.authorize(
        {
          guildId: GUILD_A,
          userId: OP_ID,
          roleIds: [ROLE_VIEWER, ROLE_OP],
          guildOwnerId: OWNER_ID,
        },
        PERMISSION_ACTIONS.SERVER_POWER_RESTART,
      );
      expect(multiRole.allowed).toBe(true);
      expect(multiRole.effectiveLevel).toBe("OPERATOR");
    });

    it("handles dynamic Discord role membership changes immediately on subsequent calls", async () => {
      const before = await authService.authorize(
        { guildId: GUILD_A, userId: "user-x", roleIds: [ROLE_OP], guildOwnerId: OWNER_ID },
        PERMISSION_ACTIONS.SERVER_POWER_START,
      );
      expect(before.allowed).toBe(true);

      // Role removed in Discord -> live roleIds no longer contain ROLE_OP
      const after = await authService.authorize(
        { guildId: GUILD_A, userId: "user-x", roleIds: [], guildOwnerId: OWNER_ID },
        PERMISSION_ACTIONS.SERVER_POWER_START,
      );
      expect(after.allowed).toBe(false);
    });
  });

  describe("Deterministic Precedence & Server Scoping", () => {
    beforeEach(async () => {
      await authService.setupGuild({
        guildId: GUILD_A,
        actorId: OWNER_ID,
        context: ownerCtx(),
        adminRoleId: ROLE_ADMIN,
        operatorRoleId: ROLE_OP,
        viewerRoleId: ROLE_VIEWER,
      });
    });

    it("enforces explicit DENY over GRANT and role defaults, and server scope precedence cleanly", async () => {
      // Allow OPERATOR to kill specifically on SRV_1, while explicitly denying USER on SRV_2
      await authService.setPermissionOverride({
        guildId: GUILD_A,
        actorId: ADMIN_ID,
        context: adminCtx(),
        targetType: "ROLE",
        targetId: ROLE_OP,
        action: PERMISSION_ACTIONS.SERVER_POWER_KILL,
        effect: "GRANT",
        serverMappingId: SRV_1,
      });

      const opKillSrv1 = await authService.authorize(
        { guildId: GUILD_A, userId: OP_ID, roleIds: [ROLE_OP], serverMappingId: SRV_1 },
        PERMISSION_ACTIONS.SERVER_POWER_KILL,
      );
      expect(opKillSrv1.allowed).toBe(true);
      expect(opKillSrv1.source).toBe("server_explicit_grant");

      // Server-specific grant NEVER leaks to unrelated SRV_2
      const opKillSrv2 = await authService.authorize(
        { guildId: GUILD_A, userId: OP_ID, roleIds: [ROLE_OP], serverMappingId: SRV_2 },
        PERMISSION_ACTIONS.SERVER_POWER_KILL,
      );
      expect(opKillSrv2.allowed).toBe(false);

      // Explicit USER DENY within the same scope beats ROLE GRANT
      await authService.setPermissionOverride({
        guildId: GUILD_A,
        actorId: ADMIN_ID,
        context: adminCtx(),
        targetType: "USER",
        targetId: OP_ID,
        action: PERMISSION_ACTIONS.SERVER_POWER_KILL,
        effect: "DENY",
        serverMappingId: SRV_1,
      });

      const deniedUser = await authService.authorize(
        { guildId: GUILD_A, userId: OP_ID, roleIds: [ROLE_OP], serverMappingId: SRV_1 },
        PERMISSION_ACTIONS.SERVER_POWER_KILL,
      );
      expect(deniedUser.allowed).toBe(false);
      expect(deniedUser.source).toBe("server_explicit_deny");

      // Explicit guild-wide DENY blocks even ADMIN role defaults
      await authService.setPermissionOverride({
        guildId: GUILD_A,
        actorId: OWNER_ID,
        context: ownerCtx(),
        targetType: "USER",
        targetId: ADMIN_ID,
        action: PERMISSION_ACTIONS.SERVER_POWER_KILL,
        effect: "DENY",
      });
      const deniedAdmin = await authService.authorize(
        adminCtx({ serverMappingId: SRV_2 }),
        PERMISSION_ACTIONS.SERVER_POWER_KILL,
      );
      expect(deniedAdmin.allowed).toBe(false);
      expect(deniedAdmin.source).toBe("guild_explicit_deny");

      // Regression (Phase 03.6 Section 2): guild-wide explicit DENY overrides even server-specific explicit GRANT
      await authService.setPermissionOverride({
        guildId: GUILD_A,
        actorId: OWNER_ID,
        context: ownerCtx(),
        targetType: "ROLE",
        targetId: ROLE_VIEWER,
        action: PERMISSION_ACTIONS.SERVER_POWER_RESTART,
        effect: "GRANT",
        serverMappingId: SRV_1,
      });
      await authService.setPermissionOverride({
        guildId: GUILD_A,
        actorId: OWNER_ID,
        context: ownerCtx(),
        targetType: "USER",
        targetId: VIEWER_ID,
        action: PERMISSION_ACTIONS.SERVER_POWER_RESTART,
        effect: "DENY",
      });
      const deniedAcrossScopes = await authService.authorize(
        { guildId: GUILD_A, userId: VIEWER_ID, roleIds: [ROLE_VIEWER], serverMappingId: SRV_1 },
        PERMISSION_ACTIONS.SERVER_POWER_RESTART,
      );
      expect(deniedAcrossScopes.allowed).toBe(false);
      expect(deniedAcrossScopes.source).toBe("guild_explicit_deny");
    });

    it("evaluates server-specific role assignments strictly on that server and prevents cross-guild access", async () => {
      const SRV_ROLE = "role-srv1-op";
      await authService.assignRole({
        guildId: GUILD_A,
        actorId: ADMIN_ID,
        context: adminCtx(),
        roleId: SRV_ROLE,
        level: "OPERATOR",
        serverMappingId: SRV_1,
      });

      const userCtxBase: AuthorizationEvaluationContext = {
        guildId: GUILD_A,
        userId: "scoped-user",
        roleIds: [SRV_ROLE],
        guildOwnerId: OWNER_ID,
      };

      const filtered = await authService.filterAuthorizedServerIds(
        userCtxBase,
        PERMISSION_ACTIONS.SERVER_POWER_START,
        [SRV_1, SRV_2],
      );
      expect(filtered.hasGuildWideAccess).toBe(false);
      expect(Array.from(filtered.authorizedServerIds)).toEqual([SRV_1]);
      expect(
        await authService.mayAccessAnyServerInGuild(
          userCtxBase,
          PERMISSION_ACTIONS.SERVER_POWER_START,
        ),
      ).toBe(true);
      expect(
        await authService.mayAccessAnyServerInGuild(
          userCtxBase,
          PERMISSION_ACTIONS.SERVER_POWER_KILL,
        ),
      ).toBe(false);

      // Cannot assign a server mapping belonging to Guild B under Guild A
      await expect(
        authService.assignRole({
          guildId: GUILD_A,
          actorId: ADMIN_ID,
          context: adminCtx(),
          roleId: SRV_ROLE,
          level: "VIEWER",
          serverMappingId: SRV_B,
        }),
      ).rejects.toThrow(PermissionConfigurationError);
    });
  });

  describe("Anti-Lockout, Recovery & Anti-Privilege-Escalation Guards", () => {
    beforeEach(async () => {
      await authService.setupGuild({
        guildId: GUILD_A,
        actorId: OWNER_ID,
        context: ownerCtx(),
        adminRoleId: ROLE_ADMIN,
        operatorRoleId: ROLE_OP,
        viewerRoleId: ROLE_VIEWER,
      });
    });

    it("prevents non-owner admins from revoking or downgrading the sole guild-wide Admin role, while owner recovery remains available", async () => {
      await expect(
        authService.revokeRoleAssignment({
          guildId: GUILD_A,
          actorId: ADMIN_ID,
          context: adminCtx(),
          roleId: ROLE_ADMIN,
        }),
      ).rejects.toThrow(/last guild-wide Admin/);

      await expect(
        authService.assignRole({
          guildId: GUILD_A,
          actorId: ADMIN_ID,
          context: adminCtx(),
          roleId: ROLE_ADMIN,
          level: "OPERATOR",
        }),
      ).rejects.toThrow(/only remaining guild-wide Admin/);

      // Guild owner CAN recover / revoke even with no Admin roles left
      const ownerRevoke = await authService.revokeRoleAssignment({
        guildId: GUILD_A,
        actorId: OWNER_ID,
        context: ownerCtx(),
        roleId: ROLE_ADMIN,
      });
      expect(ownerRevoke.removed).toBe(true);

      const ownerRecovery = await authService.authorize(
        ownerCtx({ roleIds: [] }),
        PERMISSION_ACTIONS.PERMISSIONS_MANAGE,
      );
      expect(ownerRecovery.allowed).toBe(true);
      expect(ownerRecovery.source).toBe("guild_owner_recovery");
    });

    it("activates Discord Administrator lockout recovery ONLY when all active Admin roles are missing/deleted", async () => {
      // While ROLE_ADMIN exists in activeGuildRoleIds, a non-PanelCord Discord Administrator is DENIED
      const blockedAdmin = await authService.authorize(
        {
          guildId: GUILD_A,
          userId: "discord-admin-other",
          roleIds: [],
          guildOwnerId: OWNER_ID,
          hasDiscordAdministrator: true,
          activeGuildRoleIds: new Set([ROLE_ADMIN, ROLE_OP]),
        },
        PERMISSION_ACTIONS.PERMISSIONS_MANAGE,
      );
      expect(blockedAdmin.allowed).toBe(false);

      // Simulate ROLE_ADMIN having been deleted from Discord -> activeGuildRoleIds no longer has ROLE_ADMIN
      const recoveryAdmin = await authService.authorize(
        {
          guildId: GUILD_A,
          userId: "discord-admin-other",
          roleIds: [],
          guildOwnerId: OWNER_ID,
          hasDiscordAdministrator: true,
          activeGuildRoleIds: new Set([ROLE_OP]),
        },
        PERMISSION_ACTIONS.PERMISSIONS_MANAGE,
      );
      expect(recoveryAdmin.allowed).toBe(true);
      expect(recoveryAdmin.source).toBe("lockout_discord_admin_recovery");
    });

    it("prevents operators, viewers, and delegated admins from escalating privileges beyond their scope", async () => {
      // Operator cannot assign roles
      await expect(
        authService.assignRole({
          guildId: GUILD_A,
          actorId: OP_ID,
          context: { guildId: GUILD_A, userId: OP_ID, roleIds: [ROLE_OP], guildOwnerId: OWNER_ID },
          roleId: ROLE_OP,
          level: "ADMIN",
        }),
      ).rejects.toThrow(PermissionDeniedError);

      // Delegate permissions.manage to ROLE_OP ONLY — Operator STILL must not grant server.power.kill or ADMIN
      await authService.setPermissionOverride({
        guildId: GUILD_A,
        actorId: OWNER_ID,
        context: ownerCtx(),
        targetType: "ROLE",
        targetId: ROLE_OP,
        action: PERMISSION_ACTIONS.PERMISSIONS_MANAGE,
        effect: "GRANT",
      });

      const delegatedCtx: AuthorizationEvaluationContext = {
        guildId: GUILD_A,
        userId: OP_ID,
        roleIds: [ROLE_OP],
        guildOwnerId: OWNER_ID,
      };

      await expect(
        authService.setPermissionOverride({
          guildId: GUILD_A,
          actorId: OP_ID,
          context: delegatedCtx,
          targetType: "USER",
          targetId: OP_ID,
          action: PERMISSION_ACTIONS.SERVER_POWER_KILL,
          effect: "GRANT",
        }),
      ).rejects.toThrow(/do not allow it/);

      await expect(
        authService.assignRole({
          guildId: GUILD_A,
          actorId: OP_ID,
          context: delegatedCtx,
          roleId: ROLE_OP,
          level: "ADMIN",
        }),
      ).rejects.toThrow(/do not include/);

      // Delegated admin on SRV_1 only cannot modify guild-wide or SRV_2 permissions
      const SRV1_DELEGATE_ROLE = "role-srv1-admin";
      await authService.assignRole({
        guildId: GUILD_A,
        actorId: OWNER_ID,
        context: ownerCtx(),
        roleId: SRV1_DELEGATE_ROLE,
        level: "ADMIN",
        serverMappingId: SRV_1,
      });

      await expect(
        authService.assignRole({
          guildId: GUILD_A,
          actorId: "srv1-admin",
          context: { guildId: GUILD_A, userId: "srv1-admin", roleIds: [SRV1_DELEGATE_ROLE] },
          roleId: ROLE_VIEWER,
          level: "OPERATOR",
          serverMappingId: SRV_2,
        }),
      ).rejects.toThrow(PermissionDeniedError);

      // Admin with personal explicit DENY on server.power.restart cannot clear their own DENY
      await authService.setPermissionOverride({
        guildId: GUILD_A,
        actorId: OWNER_ID,
        context: ownerCtx(),
        targetType: "USER",
        targetId: ADMIN_ID,
        action: PERMISSION_ACTIONS.SERVER_POWER_RESTART,
        effect: "DENY",
      });

      await expect(
        authService.clearPermissionOverride({
          guildId: GUILD_A,
          actorId: ADMIN_ID,
          context: adminCtx(),
          targetType: "USER",
          targetId: ADMIN_ID,
          action: PERMISSION_ACTIONS.SERVER_POWER_RESTART,
        }),
      ).rejects.toThrow(/explicit denial/);

      // Regression: delegated permissions.manage holder cannot escalate via setupGuild or disable recovery
      await expect(
        authService.setupGuild({
          guildId: GUILD_A,
          actorId: OP_ID,
          context: delegatedCtx,
          adminRoleId: ROLE_OP,
        }),
      ).rejects.toThrow(/during setup/);

      await expect(
        authService.setupGuild({
          guildId: GUILD_A,
          actorId: ADMIN_ID,
          context: adminCtx(),
          recoveryEnabled: false,
        }),
      ).rejects.toThrow(/disable lockout recovery/);
    });

    it("fails closed when the database throws during authorization", async () => {
      const brokenPrisma = {
        guildPermissionConfig: {
          findUnique: async () => {
            throw new Error("DB connection lost");
          },
        },
        guildRoleAssignment: { findMany: async () => [] },
        permissionOverride: { findMany: async () => [] },
      } as unknown as PrismaClient;

      const brokenAuth = new AuthorizationService({ prismaClient: brokenPrisma });
      const decision = await brokenAuth.authorize(adminCtx(), PERMISSION_ACTIONS.SERVER_VIEW);
      expect(decision.allowed).toBe(false);
      expect(decision.source).toBe("database_unavailable");
      expect(getActionsForLevel("ADMIN").length).toBe(ALL_PERMISSION_ACTIONS.length);
    });
  });
});
