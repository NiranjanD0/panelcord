import { PermissionFlagsBits, type BaseInteraction } from "discord.js";
import { prisma as defaultPrisma } from "../database/index.js";
import type { PrismaClient } from "../database/generated/client.js";
import { logger } from "../utils/logger.js";
import { domainEvents } from "./domainEvents.js";
import {
  PERMISSION_ACTIONS,
  PERMISSION_LEVEL_PRIORITY,
  ALL_PERMISSION_ACTIONS,
  getActionsForLevel,
  isKnownPermissionAction,
  levelIncludesAction,
  type AuthorizationContext,
  type AuthorizationDecision,
  type OverrideTargetType,
  type PanelCordPermissionLevel,
  type PermissionAction,
  type PermissionOverrideEffect,
} from "./permissions/types.js";

export const GUILD_SCOPE_KEY = "guild";

export class PermissionConfigurationError extends Error {
  public readonly userMessage: string;

  constructor(userMessage: string, technicalMessage?: string) {
    super(technicalMessage ?? userMessage);
    this.name = "PermissionConfigurationError";
    this.userMessage = userMessage;
  }
}

export class PermissionDeniedError extends Error {
  public readonly decision: AuthorizationDecision;

  constructor(decision: AuthorizationDecision) {
    super(decision.reason);
    this.name = "PermissionDeniedError";
    this.decision = decision;
  }
}

export interface GuildRoleAssignmentRecord {
  id: string;
  guildId: string;
  roleId: string;
  level: PanelCordPermissionLevel;
  serverMappingId: string | null;
  scopeKey: string;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface PermissionOverrideRecord {
  id: string;
  guildId: string;
  targetType: OverrideTargetType;
  targetId: string;
  action: string;
  effect: PermissionOverrideEffect;
  serverMappingId: string | null;
  scopeKey: string;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface GuildPermissionConfigRecord {
  guildId: string;
  initialized: boolean;
  initializedBy: string;
  recoveryEnabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface GuildPermissionSnapshot {
  config: GuildPermissionConfigRecord | null;
  roleAssignments: GuildRoleAssignmentRecord[];
  permissionOverrides: PermissionOverrideRecord[];
}

export interface AuthorizationEvaluationContext extends AuthorizationContext {
  /** Current Discord role IDs in the guild, used to detect deleted Admin roles for lockout recovery. */
  activeGuildRoleIds?: ReadonlySet<string>;
}

export interface SetupGuildInput {
  guildId: string;
  actorId: string;
  context: AuthorizationEvaluationContext;
  adminRoleId?: string | null;
  operatorRoleId?: string | null;
  viewerRoleId?: string | null;
  recoveryEnabled?: boolean;
}

export interface AssignRoleInput {
  guildId: string;
  actorId: string;
  context: AuthorizationEvaluationContext;
  roleId: string;
  level: PanelCordPermissionLevel;
  serverMappingId?: string | null;
}

export interface RevokeRoleInput {
  guildId: string;
  actorId: string;
  context: AuthorizationEvaluationContext;
  roleId: string;
  serverMappingId?: string | null;
}

export interface SetOverrideInput {
  guildId: string;
  actorId: string;
  context: AuthorizationEvaluationContext;
  targetType: OverrideTargetType;
  targetId: string;
  action: string;
  effect: PermissionOverrideEffect;
  serverMappingId?: string | null;
}

export interface ClearOverrideInput {
  guildId: string;
  actorId: string;
  context: AuthorizationEvaluationContext;
  targetType: OverrideTargetType;
  targetId: string;
  action: string;
  serverMappingId?: string | null;
}

export interface ResetPermissionsInput {
  guildId: string;
  actorId: string;
  context: AuthorizationEvaluationContext;
  fullUninitialize?: boolean;
}

export interface EffectivePermissionsSummary {
  rbacInitialized: boolean;
  recoveryEnabled: boolean;
  isGuildOwner: boolean;
  lockoutRecoveryActive: boolean;
  effectiveLevel: PanelCordPermissionLevel | null;
  allowedActions: PermissionAction[];
  deniedActions: PermissionAction[];
  decisions: Record<PermissionAction, AuthorizationDecision>;
}

export interface AuthorizationServiceOptions {
  prismaClient?: PrismaClient;
}

function normalizeScopeKey(serverMappingId?: string | null): string {
  const trimmed = serverMappingId?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : GUILD_SCOPE_KEY;
}

function extractRoleIdsFromInteraction(interaction: BaseInteraction): string[] {
  const member = interaction.member;
  if (!member) {
    return [];
  }

  const rawRoles = (member as { roles?: unknown }).roles;
  if (!rawRoles) {
    return [];
  }

  if (Array.isArray(rawRoles)) {
    return Array.from(new Set(rawRoles.filter((id): id is string => typeof id === "string")));
  }

  if (typeof rawRoles === "object" && rawRoles !== null && "cache" in rawRoles) {
    const cache = (rawRoles as { cache?: { keys?: () => Iterable<string> } }).cache;
    if (cache && typeof cache.keys === "function") {
      return Array.from(new Set(Array.from(cache.keys())));
    }
  }

  return [];
}

function extractActiveGuildRoleIds(interaction: BaseInteraction): ReadonlySet<string> | undefined {
  const roles = interaction.guild?.roles?.cache;
  if (!roles || typeof roles.keys !== "function") {
    return undefined;
  }
  const keys = Array.from(roles.keys());
  if (keys.length === 0) {
    return undefined;
  }
  return new Set(keys);
}

/**
 * Extracts a fail-closed AuthorizationEvaluationContext directly from a live Discord interaction.
 * Never reads permissions or roles from customIds or client payloads.
 */
export function extractAuthorizationContext(
  interaction: BaseInteraction,
  serverMappingId?: string | null,
): AuthorizationEvaluationContext | null {
  if (!interaction.guildId || !interaction.user?.id) {
    return null;
  }

  const memberPermissions =
    "memberPermissions" in interaction ? interaction.memberPermissions : null;

  return {
    guildId: interaction.guildId,
    userId: interaction.user.id,
    roleIds: extractRoleIdsFromInteraction(interaction),
    guildOwnerId: interaction.guild?.ownerId ?? null,
    hasDiscordAdministrator: Boolean(memberPermissions?.has(PermissionFlagsBits.Administrator)),
    hasDiscordManageGuild: Boolean(memberPermissions?.has(PermissionFlagsBits.ManageGuild)),
    serverMappingId: serverMappingId ?? null,
    activeGuildRoleIds: extractActiveGuildRoleIds(interaction),
  };
}

function getHighestLevelForScope(
  assignments: readonly GuildRoleAssignmentRecord[],
  roleSet: ReadonlySet<string>,
  scopeKey: string,
): PanelCordPermissionLevel | null {
  let highest: PanelCordPermissionLevel | null = null;
  let highestPriority = 0;

  for (const assignment of assignments) {
    if (assignment.scopeKey !== scopeKey) {
      continue;
    }
    if (!roleSet.has(assignment.roleId)) {
      continue;
    }
    const priority = PERMISSION_LEVEL_PRIORITY[assignment.level] ?? 0;
    if (priority > highestPriority) {
      highestPriority = priority;
      highest = assignment.level;
    }
  }

  return highest;
}

function findMatchingOverrideEffect(
  overrides: readonly PermissionOverrideRecord[],
  userId: string,
  roleSet: ReadonlySet<string>,
  action: PermissionAction,
  scopeKey: string,
): PermissionOverrideEffect | null {
  let hasGrant = false;

  for (const override of overrides) {
    if (override.scopeKey !== scopeKey || override.action !== action) {
      continue;
    }
    const matches =
      (override.targetType === "USER" && override.targetId === userId) ||
      (override.targetType === "ROLE" && roleSet.has(override.targetId));

    if (!matches) {
      continue;
    }

    // Explicit denials ALWAYS beat ordinary grants within the same scope.
    if (override.effect === "DENY") {
      return "DENY";
    }
    if (override.effect === "GRANT") {
      hasGrant = true;
    }
  }

  return hasGrant ? "GRANT" : null;
}

/**
 * Checks whether a guild with initialized RBAC currently has zero active guild-wide
 * admin capabilities (either zero guild-wide ADMIN role assignments / permissions.manage grants,
 * or all assigned roles have been deleted from Discord).
 */
export function isGuildInLockoutState(
  snapshot: GuildPermissionSnapshot,
  activeGuildRoleIds?: ReadonlySet<string>,
): boolean {
  if (!snapshot.config || !snapshot.config.initialized) {
    return false;
  }

  const hasLiveRole = (roleId: string): boolean =>
    activeGuildRoleIds === undefined || activeGuildRoleIds.has(roleId);

  const hasGuildAdminRole = snapshot.roleAssignments.some(
    (assignment) =>
      assignment.scopeKey === GUILD_SCOPE_KEY &&
      assignment.level === "ADMIN" &&
      hasLiveRole(assignment.roleId),
  );
  if (hasGuildAdminRole) {
    return false;
  }

  const hasGuildManageGrant = snapshot.permissionOverrides.some((override) => {
    if (
      override.scopeKey !== GUILD_SCOPE_KEY ||
      override.action !== PERMISSION_ACTIONS.PERMISSIONS_MANAGE ||
      override.effect !== "GRANT"
    ) {
      return false;
    }
    return override.targetType === "USER" || hasLiveRole(override.targetId);
  });

  return !hasGuildManageGrant;
}

/**
 * Pure deterministic evaluator implementing PanelCord RBAC precedence.
 *
 * Precedence order when RBAC is initialized:
 * 1. Guild Owner recovery for `permissions.manage` (always allowed to prevent permanent owner lockout).
 * 2. Server-scope explicit DENY (user or role on target server).
 * 3. Server-scope explicit GRANT (user or role on target server).
 * 4. Guild-scope explicit DENY (user or role guild-wide).
 * 5. Server-scope Role Level (ADMIN > OPERATOR > VIEWER on target server).
 * 6. Guild-scope explicit GRANT (user or role guild-wide).
 * 7. Guild-scope Role Level (ADMIN > OPERATOR > VIEWER guild-wide).
 * 8. Lockout recovery for Discord Administrators on `permissions.manage` (only if recoveryEnabled & locked out).
 * 9. Deny-by-default (`ManageGuild` alone never grants access once RBAC is initialized).
 */
export function evaluatePermissionDecision(
  snapshot: GuildPermissionSnapshot,
  context: AuthorizationEvaluationContext | null,
  action: string,
): AuthorizationDecision {
  if (!isKnownPermissionAction(action)) {
    return {
      allowed: false,
      action,
      source: "unknown_action",
      effectiveLevel: null,
      reason: `Unknown permission action "${action}" was rejected fail-closed.`,
      rbacInitialized: Boolean(snapshot.config?.initialized),
    };
  }

  if (!context || !context.guildId || !context.userId) {
    return {
      allowed: false,
      action,
      source: "missing_context",
      effectiveLevel: null,
      reason: "Guild and user identity are required to evaluate permissions.",
      rbacInitialized: Boolean(snapshot.config?.initialized),
    };
  }

  const initialized = Boolean(snapshot.config?.initialized);
  const roleSet = new Set(context.roleIds);
  const isGuildOwner = Boolean(context.guildOwnerId && context.guildOwnerId === context.userId);
  const targetServerId =
    context.serverMappingId && context.serverMappingId.trim().length > 0
      ? context.serverMappingId.trim()
      : null;

  if (!initialized) {
    if (isGuildOwner) {
      return {
        allowed: true,
        action,
        source: "bootstrap_guild_owner",
        effectiveLevel: "ADMIN",
        reason: "Allowed via Discord guild owner bootstrap privilege before RBAC setup.",
        rbacInitialized: false,
      };
    }
    if (context.hasDiscordAdministrator) {
      return {
        allowed: true,
        action,
        source: "bootstrap_discord_admin",
        effectiveLevel: "ADMIN",
        reason: "Allowed via Discord Administrator bootstrap privilege before RBAC setup.",
        rbacInitialized: false,
      };
    }
    if (context.hasDiscordManageGuild) {
      return {
        allowed: true,
        action,
        source: "bootstrap_manage_guild",
        effectiveLevel: "ADMIN",
        reason: "Allowed via Discord Manage Server bootstrap privilege before RBAC setup.",
        rbacInitialized: false,
      };
    }
    return {
      allowed: false,
      action,
      source: "deny_by_default",
      effectiveLevel: null,
      reason:
        "PanelCord RBAC is not initialized yet. Ask a guild administrator or owner to run /permissions setup.",
      rbacInitialized: false,
    };
  }

  const guildRoleLevel = getHighestLevelForScope(
    snapshot.roleAssignments,
    roleSet,
    GUILD_SCOPE_KEY,
  );
  const serverRoleLevel = targetServerId
    ? getHighestLevelForScope(snapshot.roleAssignments, roleSet, targetServerId)
    : null;

  // Higher effective level between server and guild assignments for informational reporting
  const effectiveLevel =
    serverRoleLevel &&
    (!guildRoleLevel ||
      PERMISSION_LEVEL_PRIORITY[serverRoleLevel] >= PERMISSION_LEVEL_PRIORITY[guildRoleLevel])
      ? serverRoleLevel
      : guildRoleLevel;

  // 1. Guild Owner always retains permission-management recovery
  if (action === PERMISSION_ACTIONS.PERMISSIONS_MANAGE && isGuildOwner) {
    return {
      allowed: true,
      action,
      source: "guild_owner_recovery",
      effectiveLevel: effectiveLevel ?? "ADMIN",
      reason: "Allowed via Discord guild owner RBAC recovery guarantee.",
      rbacInitialized: true,
    };
  }

  // 2. Applicable explicit denials (server-specific or guild-wide) ALWAYS override ordinary grants
  const serverOverride = targetServerId
    ? findMatchingOverrideEffect(
        snapshot.permissionOverrides,
        context.userId,
        roleSet,
        action,
        targetServerId,
      )
    : null;

  if (serverOverride === "DENY") {
    return {
      allowed: false,
      action,
      source: "server_explicit_deny",
      effectiveLevel,
      reason: "Denied by an explicit server-specific permission denial.",
      rbacInitialized: true,
    };
  }

  const guildOverride = findMatchingOverrideEffect(
    snapshot.permissionOverrides,
    context.userId,
    roleSet,
    action,
    GUILD_SCOPE_KEY,
  );

  if (guildOverride === "DENY") {
    return {
      allowed: false,
      action,
      source: "guild_explicit_deny",
      effectiveLevel,
      reason: "Denied by an explicit guild-wide permission denial.",
      rbacInitialized: true,
    };
  }

  // 3. Server-specific explicit GRANT
  if (serverOverride === "GRANT") {
    return {
      allowed: true,
      action,
      source: "server_explicit_grant",
      effectiveLevel,
      reason: "Allowed by an explicit server-specific permission grant.",
      rbacInitialized: true,
    };
  }

  // 4. Server-specific role assignment
  if (serverRoleLevel && levelIncludesAction(serverRoleLevel, action)) {
    return {
      allowed: true,
      action,
      source: "server_role_level",
      effectiveLevel: serverRoleLevel,
      reason: `Allowed by server-specific ${serverRoleLevel} role assignment.`,
      rbacInitialized: true,
    };
  }

  // 6. Guild-wide explicit GRANT
  if (guildOverride === "GRANT") {
    return {
      allowed: true,
      action,
      source: "guild_explicit_grant",
      effectiveLevel,
      reason: "Allowed by an explicit guild-wide permission grant.",
      rbacInitialized: true,
    };
  }

  // 7. Guild-wide role assignment
  if (guildRoleLevel && levelIncludesAction(guildRoleLevel, action)) {
    return {
      allowed: true,
      action,
      source: "guild_role_level",
      effectiveLevel: guildRoleLevel,
      reason: `Allowed by guild-wide ${guildRoleLevel} role assignment.`,
      rbacInitialized: true,
    };
  }

  // 8. Lockout recovery for Discord Administrators if configured and all Admin roles are missing/deleted
  if (
    action === PERMISSION_ACTIONS.PERMISSIONS_MANAGE &&
    snapshot.config?.recoveryEnabled &&
    context.hasDiscordAdministrator &&
    isGuildInLockoutState(snapshot, context.activeGuildRoleIds)
  ) {
    return {
      allowed: true,
      action,
      source: "lockout_discord_admin_recovery",
      effectiveLevel: "ADMIN",
      reason:
        "Allowed via emergency Discord Administrator lockout recovery because no active PanelCord Admin role exists.",
      rbacInitialized: true,
    };
  }

  return {
    allowed: false,
    action,
    source: "deny_by_default",
    effectiveLevel,
    reason: `Missing required PanelCord permission (${action}).`,
    rbacInitialized: true,
  };
}

/**
 * Centralized fail-closed AuthorizationService backed by PostgreSQL/Prisma.
 */
export class AuthorizationService {
  private readonly prisma: PrismaClient;

  constructor(options?: AuthorizationServiceOptions) {
    this.prisma = options?.prismaClient ?? defaultPrisma;
  }

  public async getGuildSnapshot(guildId: string): Promise<GuildPermissionSnapshot> {
    const [config, roleAssignments, permissionOverrides] = await Promise.all([
      this.prisma.guildPermissionConfig.findUnique({ where: { guildId } }),
      this.prisma.guildRoleAssignment.findMany({
        where: { guildId },
        orderBy: [{ scopeKey: "asc" }, { level: "asc" }, { createdAt: "asc" }],
      }),
      this.prisma.permissionOverride.findMany({
        where: { guildId },
        orderBy: [{ scopeKey: "asc" }, { action: "asc" }, { createdAt: "asc" }],
      }),
    ]);

    return {
      config: config ?? null,
      roleAssignments: roleAssignments as GuildRoleAssignmentRecord[],
      permissionOverrides: permissionOverrides as PermissionOverrideRecord[],
    };
  }

  /**
   * Authorizes a single permission action for a user/guild context.
   * Fails closed on unknown actions, missing context, or database failures.
   */
  public async authorize(
    context: AuthorizationEvaluationContext | null,
    action: string,
  ): Promise<AuthorizationDecision> {
    if (!isKnownPermissionAction(action)) {
      return {
        allowed: false,
        action,
        source: "unknown_action",
        effectiveLevel: null,
        reason: `Unknown permission action "${action}" was rejected fail-closed.`,
        rbacInitialized: false,
      };
    }

    if (!context || !context.guildId || !context.userId) {
      return {
        allowed: false,
        action,
        source: "missing_context",
        effectiveLevel: null,
        reason: "Guild and user identity are required to evaluate permissions.",
        rbacInitialized: false,
      };
    }

    try {
      const snapshot = await this.getGuildSnapshot(context.guildId);
      return evaluatePermissionDecision(snapshot, context, action);
    } catch (error) {
      logger.error(
        {
          guildId: context.guildId,
          userId: context.userId,
          action,
          err: error,
        },
        "Authorization lookup failed; failing closed.",
      );
      return {
        allowed: false,
        action,
        source: "database_unavailable",
        effectiveLevel: null,
        reason: "Authorization service is currently unavailable. Access denied.",
        rbacInitialized: false,
      };
    }
  }

  /**
   * Checks authorization directly from a Discord interaction without trusting component payloads.
   */
  public async authorizeInteraction(
    interaction: BaseInteraction,
    action: string,
    serverMappingId?: string | null,
  ): Promise<AuthorizationDecision> {
    const context = extractAuthorizationContext(interaction, serverMappingId);
    return this.authorize(context, action);
  }

  /**
   * Given candidate serverMappingIds belonging to a guild, returns the subset authorized
   * for the specified action plus whether the user has any authorization for that action
   * (either guild-wide or on at least one server).
   */
  public async filterAuthorizedServerIds(
    context: AuthorizationEvaluationContext | null,
    action: string,
    candidateServerIds: readonly string[],
  ): Promise<{
    authorizedServerIds: Set<string>;
    hasGuildWideAccess: boolean;
    hasAnyAccess: boolean;
    rbacInitialized: boolean;
    databaseUnavailable: boolean;
  }> {
    if (!isKnownPermissionAction(action) || !context || !context.guildId || !context.userId) {
      return {
        authorizedServerIds: new Set(),
        hasGuildWideAccess: false,
        hasAnyAccess: false,
        rbacInitialized: false,
        databaseUnavailable: false,
      };
    }

    try {
      const snapshot = await this.getGuildSnapshot(context.guildId);
      const guildWideDecision = evaluatePermissionDecision(
        snapshot,
        { ...context, serverMappingId: null },
        action,
      );

      const authorizedServerIds = new Set<string>();
      for (const serverId of candidateServerIds) {
        const decision = evaluatePermissionDecision(
          snapshot,
          { ...context, serverMappingId: serverId },
          action,
        );
        if (decision.allowed) {
          authorizedServerIds.add(serverId);
        }
      }

      return {
        authorizedServerIds,
        hasGuildWideAccess: guildWideDecision.allowed,
        hasAnyAccess: guildWideDecision.allowed || authorizedServerIds.size > 0,
        rbacInitialized: Boolean(snapshot.config?.initialized),
        databaseUnavailable: false,
      };
    } catch (error) {
      logger.error(
        {
          guildId: context.guildId,
          userId: context.userId,
          action,
          err: error,
        },
        "Failed to evaluate authorized server list; failing closed.",
      );
      return {
        authorizedServerIds: new Set(),
        hasGuildWideAccess: false,
        hasAnyAccess: false,
        rbacInitialized: false,
        databaseUnavailable: true,
      };
    }
  }

  /**
   * Fast pre-flight check before executing DB server searches (e.g. autocomplete).
   * Returns true only if the context has guild-wide access OR has any server-scoped
   * role assignment or explicit grant that could authorize `action`.
   */
  public async mayAccessAnyServerInGuild(
    context: AuthorizationEvaluationContext | null,
    action: string,
  ): Promise<boolean> {
    if (!isKnownPermissionAction(action) || !context || !context.guildId || !context.userId) {
      return false;
    }

    try {
      const snapshot = await this.getGuildSnapshot(context.guildId);
      const guildDecision = evaluatePermissionDecision(
        snapshot,
        { ...context, serverMappingId: null },
        action,
      );
      if (guildDecision.allowed) {
        return true;
      }
      if (!snapshot.config?.initialized) {
        return false;
      }

      const roleSet = new Set(context.roleIds);
      const hasServerRoleGrant = snapshot.roleAssignments.some(
        (a) =>
          a.scopeKey !== GUILD_SCOPE_KEY &&
          roleSet.has(a.roleId) &&
          levelIncludesAction(a.level, action),
      );
      if (hasServerRoleGrant) {
        return true;
      }

      const hasServerOverrideGrant = snapshot.permissionOverrides.some(
        (o) =>
          o.scopeKey !== GUILD_SCOPE_KEY &&
          o.action === action &&
          o.effect === "GRANT" &&
          ((o.targetType === "USER" && o.targetId === context.userId) ||
            (o.targetType === "ROLE" && roleSet.has(o.targetId))),
      );

      return hasServerOverrideGrant;
    } catch {
      return false;
    }
  }

  /**
   * Computes a full effective permissions breakdown for a subject context.
   */
  public async inspectEffectivePermissions(
    context: AuthorizationEvaluationContext,
    serverMappingId?: string | null,
  ): Promise<EffectivePermissionsSummary> {
    const snapshot = await this.getGuildSnapshot(context.guildId);
    const evalContext: AuthorizationEvaluationContext = {
      ...context,
      serverMappingId: serverMappingId ?? null,
    };

    const decisions = {} as Record<PermissionAction, AuthorizationDecision>;
    const allowedActions: PermissionAction[] = [];
    const deniedActions: PermissionAction[] = [];

    for (const action of ALL_PERMISSION_ACTIONS) {
      const decision = evaluatePermissionDecision(snapshot, evalContext, action);
      decisions[action] = decision;
      if (decision.allowed) {
        allowedActions.push(action);
      } else {
        deniedActions.push(action);
      }
    }

    const manageDecision = decisions[PERMISSION_ACTIONS.PERMISSIONS_MANAGE];
    const roleSet = new Set(context.roleIds);
    const scopeKey = normalizeScopeKey(serverMappingId);
    const scopedLevel = getHighestLevelForScope(snapshot.roleAssignments, roleSet, scopeKey);
    const guildLevel = getHighestLevelForScope(snapshot.roleAssignments, roleSet, GUILD_SCOPE_KEY);

    const effectiveLevel =
      scopedLevel &&
      (!guildLevel ||
        PERMISSION_LEVEL_PRIORITY[scopedLevel] >= PERMISSION_LEVEL_PRIORITY[guildLevel])
        ? scopedLevel
        : guildLevel;

    return {
      rbacInitialized: Boolean(snapshot.config?.initialized),
      recoveryEnabled: snapshot.config?.recoveryEnabled ?? true,
      isGuildOwner: Boolean(context.guildOwnerId && context.guildOwnerId === context.userId),
      lockoutRecoveryActive:
        manageDecision.source === "lockout_discord_admin_recovery" ||
        (Boolean(snapshot.config?.initialized) &&
          isGuildInLockoutState(snapshot, context.activeGuildRoleIds)),
      effectiveLevel: manageDecision.source === "bootstrap_guild_owner" ? "ADMIN" : effectiveLevel,
      allowedActions,
      deniedActions,
      decisions,
    };
  }

  /**
   * Ensures actor holds permissions.manage in the target scope and prevents privilege escalation.
   */
  private async assertCanMutateScope(
    snapshot: GuildPermissionSnapshot,
    actorContext: AuthorizationEvaluationContext,
    scopeServerMappingId: string | null,
  ): Promise<{ isOwnerOrRecovery: boolean }> {
    if (!actorContext.guildId || !actorContext.userId) {
      throw new PermissionConfigurationError("Missing guild or user context.");
    }

    // Check guild-wide manage first; for server-scoped changes, server-scoped permissions.manage is also accepted.
    const guildManage = evaluatePermissionDecision(
      snapshot,
      { ...actorContext, serverMappingId: null },
      PERMISSION_ACTIONS.PERMISSIONS_MANAGE,
    );

    const scopedManage = scopeServerMappingId
      ? evaluatePermissionDecision(
          snapshot,
          { ...actorContext, serverMappingId: scopeServerMappingId },
          PERMISSION_ACTIONS.PERMISSIONS_MANAGE,
        )
      : guildManage;

    if (!guildManage.allowed && !(scopeServerMappingId && scopedManage.allowed)) {
      throw new PermissionDeniedError(scopedManage);
    }

    const activeDecision = guildManage.allowed ? guildManage : scopedManage;
    const isOwnerOrRecovery =
      activeDecision.source === "guild_owner_recovery" ||
      activeDecision.source === "bootstrap_guild_owner" ||
      activeDecision.source === "lockout_discord_admin_recovery";

    return { isOwnerOrRecovery };
  }

  private async verifyServerMappingInGuild(
    guildId: string,
    serverMappingId: string,
  ): Promise<void> {
    const mapping = await this.prisma.serverMapping.findFirst({
      where: { id: serverMappingId, guildId },
      select: { id: true, guildId: true },
    });
    if (!mapping) {
      throw new PermissionConfigurationError(
        "The selected server mapping does not belong to this Discord guild.",
      );
    }
  }

  public async setupGuild(input: SetupGuildInput): Promise<{
    config: GuildPermissionConfigRecord;
    assignedRoles: GuildRoleAssignmentRecord[];
  }> {
    const snapshot = await this.getGuildSnapshot(input.guildId);
    const { isOwnerOrRecovery } = await this.assertCanMutateScope(snapshot, input.context, null);

    const existingGuildAdmins = snapshot.roleAssignments.filter(
      (a) => a.scopeKey === GUILD_SCOPE_KEY && a.level === "ADMIN",
    );

    const willHaveAdminRole = Boolean(input.adminRoleId) || existingGuildAdmins.length > 0;
    if (!willHaveAdminRole && !isOwnerOrRecovery) {
      throw new PermissionConfigurationError(
        "At least one guild-wide Admin role must be configured so administrators are not locked out.",
      );
    }

    const distinctRoles = [input.adminRoleId, input.operatorRoleId, input.viewerRoleId].filter(
      (id): id is string => Boolean(id),
    );
    if (new Set(distinctRoles).size !== distinctRoles.length) {
      throw new PermissionConfigurationError(
        "Admin, Operator, and Viewer roles must be distinct Discord roles during setup.",
      );
    }

    const assignmentsToSave: Array<{ roleId: string; level: PanelCordPermissionLevel }> = [];
    if (input.adminRoleId) {
      assignmentsToSave.push({ roleId: input.adminRoleId, level: "ADMIN" });
    }
    if (input.operatorRoleId) {
      assignmentsToSave.push({ roleId: input.operatorRoleId, level: "OPERATOR" });
    }
    if (input.viewerRoleId) {
      assignmentsToSave.push({ roleId: input.viewerRoleId, level: "VIEWER" });
    }

    if (!isOwnerOrRecovery) {
      if (input.recoveryEnabled === false) {
        throw new PermissionConfigurationError(
          "Only the Discord guild owner or emergency recovery administrator can disable lockout recovery.",
        );
      }

      for (const item of assignmentsToSave) {
        for (const requiredAction of getActionsForLevel(item.level)) {
          const actorDecision = evaluatePermissionDecision(
            snapshot,
            { ...input.context, serverMappingId: null },
            requiredAction,
          );
          if (!actorDecision.allowed) {
            throw new PermissionConfigurationError(
              `You cannot assign the ${item.level} role during setup because your own permissions do not include "${requiredAction}".`,
            );
          }
        }
      }
    }

    const setupResult = await this.prisma.$transaction(async (tx) => {
      const config = await tx.guildPermissionConfig.upsert({
        where: { guildId: input.guildId },
        update: {
          initialized: true,
          recoveryEnabled: input.recoveryEnabled ?? snapshot.config?.recoveryEnabled ?? true,
        },
        create: {
          guildId: input.guildId,
          initialized: true,
          initializedBy: input.actorId,
          recoveryEnabled: input.recoveryEnabled ?? true,
        },
      });

      const assignedRoles: GuildRoleAssignmentRecord[] = [];
      for (const item of assignmentsToSave) {
        const record = await tx.guildRoleAssignment.upsert({
          where: {
            guildId_roleId_scopeKey: {
              guildId: input.guildId,
              roleId: item.roleId,
              scopeKey: GUILD_SCOPE_KEY,
            },
          },
          update: {
            level: item.level,
            createdBy: input.actorId,
          },
          create: {
            guildId: input.guildId,
            roleId: item.roleId,
            level: item.level,
            serverMappingId: null,
            scopeKey: GUILD_SCOPE_KEY,
            createdBy: input.actorId,
          },
        });
        assignedRoles.push(record as GuildRoleAssignmentRecord);
      }

      return { config: config as GuildPermissionConfigRecord, assignedRoles };
    });

    domainEvents.emitRbacChanged(input.guildId);
    return setupResult;
  }

  public async assignRole(input: AssignRoleInput): Promise<GuildRoleAssignmentRecord> {
    const scopeServerId = input.serverMappingId?.trim() || null;
    const scopeKey = normalizeScopeKey(scopeServerId);

    if (scopeServerId) {
      await this.verifyServerMappingInGuild(input.guildId, scopeServerId);
    }

    const snapshot = await this.getGuildSnapshot(input.guildId);
    if (!snapshot.config?.initialized) {
      throw new PermissionConfigurationError(
        "PanelCord RBAC has not been initialized in this server yet. Run `/permissions setup` first.",
      );
    }

    const { isOwnerOrRecovery } = await this.assertCanMutateScope(
      snapshot,
      input.context,
      scopeServerId,
    );

    if (!isOwnerOrRecovery) {
      const targetActions = getActionsForLevel(input.level);
      for (const requiredAction of targetActions) {
        const actorDecision = evaluatePermissionDecision(
          snapshot,
          { ...input.context, serverMappingId: scopeServerId },
          requiredAction,
        );
        if (!actorDecision.allowed) {
          throw new PermissionConfigurationError(
            `You cannot assign the ${input.level} role in this scope because your own permissions do not include "${requiredAction}".`,
          );
        }
      }

      // Prevent non-owner from downgrading the sole guild-wide ADMIN role
      if (scopeKey === GUILD_SCOPE_KEY && input.level !== "ADMIN") {
        const remainingOtherAdmins = snapshot.roleAssignments.filter(
          (a) => a.scopeKey === GUILD_SCOPE_KEY && a.level === "ADMIN" && a.roleId !== input.roleId,
        );
        const existingIsAdmin = snapshot.roleAssignments.some(
          (a) => a.scopeKey === GUILD_SCOPE_KEY && a.level === "ADMIN" && a.roleId === input.roleId,
        );
        if (existingIsAdmin && remainingOtherAdmins.length === 0) {
          throw new PermissionConfigurationError(
            "Cannot downgrade the only remaining guild-wide Admin role. Assign another Admin role first or ask the guild owner.",
          );
        }
      }
    }

    const record = await this.prisma.guildRoleAssignment.upsert({
      where: {
        guildId_roleId_scopeKey: {
          guildId: input.guildId,
          roleId: input.roleId,
          scopeKey,
        },
      },
      update: {
        level: input.level,
        createdBy: input.actorId,
      },
      create: {
        guildId: input.guildId,
        roleId: input.roleId,
        level: input.level,
        serverMappingId: scopeServerId,
        scopeKey,
        createdBy: input.actorId,
      },
    });

    domainEvents.emitRbacChanged(input.guildId);
    return record as GuildRoleAssignmentRecord;
  }

  public async revokeRoleAssignment(input: RevokeRoleInput): Promise<{ removed: boolean }> {
    const scopeServerId = input.serverMappingId?.trim() || null;
    const scopeKey = normalizeScopeKey(scopeServerId);

    const snapshot = await this.getGuildSnapshot(input.guildId);
    if (!snapshot.config?.initialized) {
      throw new PermissionConfigurationError(
        "PanelCord RBAC has not been initialized in this server yet.",
      );
    }

    const { isOwnerOrRecovery } = await this.assertCanMutateScope(
      snapshot,
      input.context,
      scopeServerId,
    );

    const existing = snapshot.roleAssignments.find(
      (a) => a.roleId === input.roleId && a.scopeKey === scopeKey,
    );
    if (!existing) {
      return { removed: false };
    }

    if (!isOwnerOrRecovery && scopeKey === GUILD_SCOPE_KEY && existing.level === "ADMIN") {
      const remainingOtherAdmins = snapshot.roleAssignments.filter(
        (a) => a.scopeKey === GUILD_SCOPE_KEY && a.level === "ADMIN" && a.roleId !== input.roleId,
      );
      if (remainingOtherAdmins.length === 0) {
        throw new PermissionConfigurationError(
          "Cannot revoke the last guild-wide Admin role assignment without guild owner recovery.",
        );
      }
    }

    const deleted = await this.prisma.guildRoleAssignment.deleteMany({
      where: {
        guildId: input.guildId,
        roleId: input.roleId,
        scopeKey,
      },
    });

    if (deleted.count > 0) {
      domainEvents.emitRbacChanged(input.guildId);
    }

    return { removed: deleted.count > 0 };
  }

  public async setPermissionOverride(input: SetOverrideInput): Promise<PermissionOverrideRecord> {
    if (!isKnownPermissionAction(input.action)) {
      throw new PermissionConfigurationError(`Unknown permission action "${input.action}".`);
    }

    const scopeServerId = input.serverMappingId?.trim() || null;
    const scopeKey = normalizeScopeKey(scopeServerId);

    if (scopeServerId) {
      await this.verifyServerMappingInGuild(input.guildId, scopeServerId);
    }

    const snapshot = await this.getGuildSnapshot(input.guildId);
    if (!snapshot.config?.initialized) {
      throw new PermissionConfigurationError(
        "PanelCord RBAC has not been initialized in this server yet. Run `/permissions setup` first.",
      );
    }

    const { isOwnerOrRecovery } = await this.assertCanMutateScope(
      snapshot,
      input.context,
      scopeServerId,
    );

    if (!isOwnerOrRecovery) {
      if (
        input.effect === "GRANT" &&
        input.targetType === "USER" &&
        input.targetId === input.actorId
      ) {
        const existingSelfDeny = snapshot.permissionOverrides.find(
          (o) =>
            o.targetType === "USER" &&
            o.targetId === input.actorId &&
            o.action === input.action &&
            o.scopeKey === scopeKey &&
            o.effect === "DENY",
        );
        if (existingSelfDeny) {
          throw new PermissionConfigurationError(
            "You cannot overwrite an explicit denial placed on your own account.",
          );
        }
      }

      if (input.effect === "GRANT") {
        const actorDecision = evaluatePermissionDecision(
          snapshot,
          { ...input.context, serverMappingId: scopeServerId },
          input.action,
        );
        if (!actorDecision.allowed) {
          throw new PermissionConfigurationError(
            `You cannot grant "${input.action}" in this scope because your own effective permissions do not allow it.`,
          );
        }
      }
    }

    const record = await this.prisma.permissionOverride.upsert({
      where: {
        guildId_targetType_targetId_action_scopeKey: {
          guildId: input.guildId,
          targetType: input.targetType,
          targetId: input.targetId,
          action: input.action,
          scopeKey,
        },
      },
      update: {
        effect: input.effect,
        createdBy: input.actorId,
      },
      create: {
        guildId: input.guildId,
        targetType: input.targetType,
        targetId: input.targetId,
        action: input.action,
        effect: input.effect,
        serverMappingId: scopeServerId,
        scopeKey,
        createdBy: input.actorId,
      },
    });

    domainEvents.emitRbacChanged(input.guildId);
    return record as PermissionOverrideRecord;
  }

  public async clearPermissionOverride(input: ClearOverrideInput): Promise<{ removed: boolean }> {
    if (!isKnownPermissionAction(input.action)) {
      throw new PermissionConfigurationError(`Unknown permission action "${input.action}".`);
    }

    const scopeServerId = input.serverMappingId?.trim() || null;
    const scopeKey = normalizeScopeKey(scopeServerId);

    const snapshot = await this.getGuildSnapshot(input.guildId);
    if (!snapshot.config?.initialized) {
      throw new PermissionConfigurationError(
        "PanelCord RBAC has not been initialized in this server yet.",
      );
    }

    const { isOwnerOrRecovery } = await this.assertCanMutateScope(
      snapshot,
      input.context,
      scopeServerId,
    );

    const existing = snapshot.permissionOverrides.find(
      (o) =>
        o.targetType === input.targetType &&
        o.targetId === input.targetId &&
        o.action === input.action &&
        o.scopeKey === scopeKey,
    );
    if (!existing) {
      return { removed: false };
    }

    if (
      !isOwnerOrRecovery &&
      existing.effect === "DENY" &&
      ((input.targetType === "USER" && input.targetId === input.actorId) ||
        (input.targetType === "ROLE" && input.context.roleIds.includes(input.targetId)))
    ) {
      throw new PermissionConfigurationError(
        "You cannot remove an explicit denial that applies to your own account.",
      );
    }

    const deleted = await this.prisma.permissionOverride.deleteMany({
      where: {
        guildId: input.guildId,
        targetType: input.targetType,
        targetId: input.targetId,
        action: input.action,
        scopeKey,
      },
    });

    if (deleted.count > 0) {
      domainEvents.emitRbacChanged(input.guildId);
    }

    return { removed: deleted.count > 0 };
  }

  public async resetGuildPermissions(input: ResetPermissionsInput): Promise<{
    clearedAssignments: number;
    clearedOverrides: number;
    keptInitialized: boolean;
  }> {
    const snapshot = await this.getGuildSnapshot(input.guildId);
    const { isOwnerOrRecovery } = await this.assertCanMutateScope(snapshot, input.context, null);

    if (input.fullUninitialize && !isOwnerOrRecovery) {
      throw new PermissionConfigurationError(
        "Only the Discord guild owner or emergency recovery administrator can uninitialize RBAC.",
      );
    }

    const resetResult = await this.prisma.$transaction(async (tx) => {
      const deletedOverrides = await tx.permissionOverride.deleteMany({
        where: { guildId: input.guildId },
      });
      const deletedAssignments = await tx.guildRoleAssignment.deleteMany({
        where: { guildId: input.guildId },
      });

      if (input.fullUninitialize) {
        await tx.guildPermissionConfig.deleteMany({
          where: { guildId: input.guildId },
        });
        return {
          clearedAssignments: deletedAssignments.count,
          clearedOverrides: deletedOverrides.count,
          keptInitialized: false,
        };
      }

      // Preserve initialized=true by default so ManageGuild does not unexpectedly grant admin access after reset;
      // the guild owner and Discord Administrator recovery can still re-configure roles cleanly.
      await tx.guildPermissionConfig.upsert({
        where: { guildId: input.guildId },
        update: {
          initialized: true,
        },
        create: {
          guildId: input.guildId,
          initialized: true,
          initializedBy: input.actorId,
          recoveryEnabled: true,
        },
      });

      return {
        clearedAssignments: deletedAssignments.count,
        clearedOverrides: deletedOverrides.count,
        keptInitialized: true,
      };
    });

    domainEvents.emitRbacChanged(input.guildId);
    return resetResult;
  }
}

export const sharedAuthService = new AuthorizationService();
