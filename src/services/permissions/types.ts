/**
 * Built-in PanelCord permission role levels.
 */
export type PanelCordPermissionLevel = "ADMIN" | "OPERATOR" | "VIEWER";

/**
 * Granular permission actions enforced by AuthorizationService.
 * Unknown or unregistered actions fail closed.
 * Namespaced intentionally so future features (dashboard, monitoring, console, notifications)
 * can be added to the registry without rewriting authorization evaluation.
 */
export const PERMISSION_ACTIONS = {
  PANEL_MANAGE: "panel.manage",
  PANEL_VIEW: "panel.view",
  PANEL_STATUS: "panel.status",
  PANEL_SETTINGS: "panel.settings",
  SERVER_DISCOVER: "server.discover",
  SERVER_LINK: "server.link",
  SERVER_UNLINK: "server.unlink",
  SERVER_VIEW: "server.view",
  SERVER_INFO: "server.info",
  SERVER_STATUS: "server.status",
  SERVER_RESOURCES: "server.resources",
  SERVER_POWER_START: "server.power.start",
  SERVER_POWER_STOP: "server.power.stop",
  SERVER_POWER_RESTART: "server.power.restart",
  SERVER_POWER_KILL: "server.power.kill",
  PERMISSIONS_MANAGE: "permissions.manage",
  AUDIT_VIEW: "audit.view",
  AUDIT_MANAGE: "audit.manage",
  DASHBOARD_MANAGE: "dashboard.manage",
  DASHBOARD_VIEW: "dashboard.view",
  DASHBOARD_REFRESH: "dashboard.refresh",
  DASHBOARD_SELECT_SERVER: "dashboard.select_server",
  MONITOR_VIEW: "monitor.view",
  MONITOR_MANAGE: "monitor.manage",
  ALERTS_VIEW: "alerts.view",
  ALERTS_MANAGE: "alerts.manage",
  CONSOLE_COMMAND: "console.command",
  CONSOLE_LOGS: "console.logs",
} as const;

export type PermissionAction = (typeof PERMISSION_ACTIONS)[keyof typeof PERMISSION_ACTIONS];

export type OverrideTargetType = "ROLE" | "USER";
export type PermissionOverrideEffect = "GRANT" | "DENY";

export interface PermissionDefinition {
  readonly action: PermissionAction;
  readonly category:
    | "panel"
    | "server"
    | "power"
    | "permissions"
    | "audit"
    | "dashboard"
    | "monitoring"
    | "alerts"
    | "console";
  readonly description: string;
  readonly sensitive: boolean;
  readonly defaultLevels: readonly PanelCordPermissionLevel[];
}

export const PERMISSION_REGISTRY: Record<PermissionAction, PermissionDefinition> = {
  [PERMISSION_ACTIONS.PANEL_MANAGE]: {
    action: PERMISSION_ACTIONS.PANEL_MANAGE,
    category: "panel",
    description: "Connect and disconnect Pterodactyl panels",
    sensitive: true,
    defaultLevels: ["ADMIN"],
  },
  [PERMISSION_ACTIONS.PANEL_VIEW]: {
    action: PERMISSION_ACTIONS.PANEL_VIEW,
    category: "panel",
    description: "List connected Pterodactyl panels",
    sensitive: false,
    defaultLevels: ["ADMIN"],
  },
  [PERMISSION_ACTIONS.PANEL_STATUS]: {
    action: PERMISSION_ACTIONS.PANEL_STATUS,
    category: "panel",
    description: "Check live connectivity and authentication status for panels",
    sensitive: false,
    defaultLevels: ["ADMIN"],
  },
  [PERMISSION_ACTIONS.PANEL_SETTINGS]: {
    action: PERMISSION_ACTIONS.PANEL_SETTINGS,
    category: "panel",
    description: "View connection-specific panel settings",
    sensitive: false,
    defaultLevels: ["ADMIN"],
  },
  [PERMISSION_ACTIONS.SERVER_DISCOVER]: {
    action: PERMISSION_ACTIONS.SERVER_DISCOVER,
    category: "server",
    description: "Discover servers on connected Pterodactyl panels",
    sensitive: false,
    defaultLevels: ["ADMIN"],
  },
  [PERMISSION_ACTIONS.SERVER_LINK]: {
    action: PERMISSION_ACTIONS.SERVER_LINK,
    category: "server",
    description: "Link discovered servers to this Discord guild",
    sensitive: true,
    defaultLevels: ["ADMIN"],
  },
  [PERMISSION_ACTIONS.SERVER_UNLINK]: {
    action: PERMISSION_ACTIONS.SERVER_UNLINK,
    category: "server",
    description: "Unlink server mappings from this Discord guild",
    sensitive: true,
    defaultLevels: ["ADMIN"],
  },
  [PERMISSION_ACTIONS.SERVER_VIEW]: {
    action: PERMISSION_ACTIONS.SERVER_VIEW,
    category: "server",
    description: "List linked servers in this Discord guild",
    sensitive: false,
    defaultLevels: ["ADMIN", "OPERATOR", "VIEWER"],
  },
  [PERMISSION_ACTIONS.SERVER_INFO]: {
    action: PERMISSION_ACTIONS.SERVER_INFO,
    category: "server",
    description: "View linked server metadata and configured limits",
    sensitive: false,
    defaultLevels: ["ADMIN", "OPERATOR", "VIEWER"],
  },
  [PERMISSION_ACTIONS.SERVER_STATUS]: {
    action: PERMISSION_ACTIONS.SERVER_STATUS,
    category: "server",
    description: "Inspect live server power and lifecycle state",
    sensitive: false,
    defaultLevels: ["ADMIN", "OPERATOR", "VIEWER"],
  },
  [PERMISSION_ACTIONS.SERVER_RESOURCES]: {
    action: PERMISSION_ACTIONS.SERVER_RESOURCES,
    category: "server",
    description: "Inspect live server CPU, memory, disk and network telemetry",
    sensitive: false,
    defaultLevels: ["ADMIN", "OPERATOR", "VIEWER"],
  },
  [PERMISSION_ACTIONS.SERVER_POWER_START]: {
    action: PERMISSION_ACTIONS.SERVER_POWER_START,
    category: "power",
    description: "Send start power signal to authorized servers",
    sensitive: true,
    defaultLevels: ["ADMIN", "OPERATOR"],
  },
  [PERMISSION_ACTIONS.SERVER_POWER_STOP]: {
    action: PERMISSION_ACTIONS.SERVER_POWER_STOP,
    category: "power",
    description: "Send graceful stop power signal to authorized servers",
    sensitive: true,
    defaultLevels: ["ADMIN", "OPERATOR"],
  },
  [PERMISSION_ACTIONS.SERVER_POWER_RESTART]: {
    action: PERMISSION_ACTIONS.SERVER_POWER_RESTART,
    category: "power",
    description: "Send restart power signal to authorized servers",
    sensitive: true,
    defaultLevels: ["ADMIN", "OPERATOR"],
  },
  [PERMISSION_ACTIONS.SERVER_POWER_KILL]: {
    action: PERMISSION_ACTIONS.SERVER_POWER_KILL,
    category: "power",
    description: "Send forced kill power signal to authorized servers",
    sensitive: true,
    defaultLevels: ["ADMIN"],
  },
  [PERMISSION_ACTIONS.PERMISSIONS_MANAGE]: {
    action: PERMISSION_ACTIONS.PERMISSIONS_MANAGE,
    category: "permissions",
    description: "Configure RBAC roles, overrides and permission resets",
    sensitive: true,
    defaultLevels: ["ADMIN"],
  },
  [PERMISSION_ACTIONS.AUDIT_VIEW]: {
    action: PERMISSION_ACTIONS.AUDIT_VIEW,
    category: "audit",
    description: "View persistent audit logs and settings",
    sensitive: true,
    defaultLevels: ["ADMIN"],
  },
  [PERMISSION_ACTIONS.AUDIT_MANAGE]: {
    action: PERMISSION_ACTIONS.AUDIT_MANAGE,
    category: "audit",
    description: "Configure audit channels and retention policy",
    sensitive: true,
    defaultLevels: ["ADMIN"],
  },
  [PERMISSION_ACTIONS.DASHBOARD_MANAGE]: {
    action: PERMISSION_ACTIONS.DASHBOARD_MANAGE,
    category: "dashboard",
    description: "Create, configure and remove persistent interactive dashboards",
    sensitive: true,
    defaultLevels: ["ADMIN"],
  },
  [PERMISSION_ACTIONS.DASHBOARD_VIEW]: {
    action: PERMISSION_ACTIONS.DASHBOARD_VIEW,
    category: "dashboard",
    description: "List persistent dashboards and view dashboard settings",
    sensitive: false,
    defaultLevels: ["ADMIN", "OPERATOR", "VIEWER"],
  },
  [PERMISSION_ACTIONS.DASHBOARD_REFRESH]: {
    action: PERMISSION_ACTIONS.DASHBOARD_REFRESH,
    category: "dashboard",
    description: "Trigger manual refreshes on authorized dashboards",
    sensitive: false,
    defaultLevels: ["ADMIN", "OPERATOR", "VIEWER"],
  },
  [PERMISSION_ACTIONS.DASHBOARD_SELECT_SERVER]: {
    action: PERMISSION_ACTIONS.DASHBOARD_SELECT_SERVER,
    category: "dashboard",
    description: "Switch displayed servers on interactive dashboards",
    sensitive: false,
    defaultLevels: ["ADMIN", "OPERATOR", "VIEWER"],
  },
  [PERMISSION_ACTIONS.MONITOR_VIEW]: {
    action: PERMISSION_ACTIONS.MONITOR_VIEW,
    category: "monitoring",
    description: "View adaptive monitoring status, subscriptions and interval settings",
    sensitive: false,
    defaultLevels: ["ADMIN", "OPERATOR", "VIEWER"],
  },
  [PERMISSION_ACTIONS.MONITOR_MANAGE]: {
    action: PERMISSION_ACTIONS.MONITOR_MANAGE,
    category: "monitoring",
    description: "Configure, enable and disable server monitoring",
    sensitive: true,
    defaultLevels: ["ADMIN"],
  },
  [PERMISSION_ACTIONS.ALERTS_VIEW]: {
    action: PERMISSION_ACTIONS.ALERTS_VIEW,
    category: "alerts",
    description: "View alert configurations, thresholds and notification channels",
    sensitive: false,
    defaultLevels: ["ADMIN", "OPERATOR", "VIEWER"],
  },
  [PERMISSION_ACTIONS.ALERTS_MANAGE]: {
    action: PERMISSION_ACTIONS.ALERTS_MANAGE,
    category: "alerts",
    description: "Configure alert channels, thresholds, lifecycle toggles and test notifications",
    sensitive: true,
    defaultLevels: ["ADMIN"],
  },
  [PERMISSION_ACTIONS.CONSOLE_COMMAND]: {
    action: PERMISSION_ACTIONS.CONSOLE_COMMAND,
    category: "console",
    description: "Submit console commands to authorized running servers",
    sensitive: true,
    defaultLevels: ["ADMIN", "OPERATOR"],
  },
  [PERMISSION_ACTIONS.CONSOLE_LOGS]: {
    action: PERMISSION_ACTIONS.CONSOLE_LOGS,
    category: "console",
    description: "Retrieve bounded recent console logs for authorized servers",
    sensitive: false,
    defaultLevels: ["ADMIN", "OPERATOR"],
  },
};

export const ALL_PERMISSION_ACTIONS: readonly PermissionAction[] =
  Object.values(PERMISSION_ACTIONS);

export const PERMISSION_LEVEL_PRIORITY: Record<PanelCordPermissionLevel, number> = {
  VIEWER: 1,
  OPERATOR: 2,
  ADMIN: 3,
};

export function isKnownPermissionAction(action: string): action is PermissionAction {
  return Object.prototype.hasOwnProperty.call(PERMISSION_REGISTRY, action);
}

export function getActionsForLevel(level: PanelCordPermissionLevel): readonly PermissionAction[] {
  return ALL_PERMISSION_ACTIONS.filter((action) =>
    PERMISSION_REGISTRY[action].defaultLevels.includes(level),
  );
}

export function levelIncludesAction(
  level: PanelCordPermissionLevel,
  action: PermissionAction,
): boolean {
  const def = PERMISSION_REGISTRY[action];
  return def ? def.defaultLevels.includes(level) : false;
}

export type AuthorizationDecisionSource =
  | "unknown_action"
  | "missing_context"
  | "database_unavailable"
  | "bootstrap_guild_owner"
  | "bootstrap_discord_admin"
  | "bootstrap_manage_guild"
  | "guild_owner_recovery"
  | "lockout_discord_admin_recovery"
  | "server_explicit_deny"
  | "server_explicit_grant"
  | "guild_explicit_deny"
  | "server_role_level"
  | "guild_explicit_grant"
  | "guild_role_level"
  | "deny_by_default";

export interface AuthorizationContext {
  guildId: string;
  userId: string;
  roleIds: readonly string[];
  guildOwnerId?: string | null;
  hasDiscordAdministrator?: boolean;
  hasDiscordManageGuild?: boolean;
  serverMappingId?: string | null;
}

export interface AuthorizationDecision {
  allowed: boolean;
  action: string;
  source: AuthorizationDecisionSource;
  effectiveLevel: PanelCordPermissionLevel | null;
  reason: string;
  rbacInitialized: boolean;
}
