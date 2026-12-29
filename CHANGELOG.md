# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.15.0] - 2026-12-30

### Added

- **Console Command Execution & Bounded Recent Logs (`src/commands/console.ts`, `src/services/consoleService.ts`, `src/services/consoleWorkflowService.ts`, `src/services/consoleFormatting.ts`)**:
  - Implemented `/console command [server] [command]` targeting `POST /api/client/servers/{server}/command` (`{ command }`, expecting HTTP 204 acceptance) with strict single-line control-character/length validation, non-retry safety (`retryUnsafeMethods: false`), explicit uncertain timeout classification, and ephemeral confirmations.
  - Implemented `/console logs [server] [lines]` using `GET /api/client/servers/{server}/websocket` + short-lived on-demand Wings WebSocket (`auth` -> `auth success` -> `send logs` -> `console output`) with immediate close after bounded retrieval (50 default lines, 200 max, 256 KiB raw frame cap).
  - Implemented ANSI/control stripping, Markdown code-block breakout sanitization, `@everyone`/`@here`/ID mention neutralization, known secret/token redaction, and in-memory `.txt` attachment fallback when output exceeds inline limits.
- **WebSocket & Network SSRF Hardening (`src/services/pterodactyl/websocketSecurity.ts`, `src/services/pterodactyl/security.ts`, `src/services/pterodactyl/endpoints/servers.ts`)**:
  - Added `validateAndResolveWebsocketUrl` verifying `wss://` (allowing `ws://` only alongside `allowPrivateNetworks` + HTTP panels), blocking embedded credentials/CRLF, resolving DNS records upfront to reject private/loopback/link-local/metadata destinations, never forwarding Panel API keys to Wings, and scrubbing temporary WebSocket JWTs from errors.
  - Hardened `isBlockedHost` with IPv4-mapped IPv6 dotted/hex unwrapping (`::ffff:...`), `0.0.0.0/8`, and full `fe80::/10` link-local matching.
- **Console RBAC, Audit & Concurrency Controls (`src/services/permissions/types.ts`, `src/services/auditService.ts`, `src/index.ts`)**:
  - Added `console.command` and `console.logs` permissions (enabled by default for `ADMIN` and `OPERATOR`, denied by default for `VIEWER`).
  - Added global/per-panel/per-server WebSocket and command concurrency caps, per-user cooldowns, duplicate interaction guards, graceful WebSocket cancellation on shutdown, and fail-closed two-phase audit logging (never storing raw command strings, arguments, JWTs, or console log output).
- **Phase 03 Integration Tests & Stress Verification (`tests/consoleService.test.ts`, `tests/integrationPhase3E2E.test.ts`)**:
  - Added full end-to-end Workflows A–G integration coverage and a deterministic multi-guild/multi-panel stress suite verifying global/per-panel/WebSocket bounds and clean shutdown.

### Security & Integration Audit Fixes

- **Unified Process-Local Power & Console Operation Locking (`src/services/serverPowerService.ts`, `src/services/serverWorkflowService.ts`, `src/services/dashboardService.ts`, `src/services/dashboardWorkflowService.ts`, `src/services/consoleService.ts`)**:
  - Shared `serverPowerService` singleton across `/server`, `/dashboard`, and `/console` workflows (preserving DI overrides for isolated tests) and added `getActiveLock()` coordination so in-flight power transitions cleanly block conflicting console command/log requests.
- **Logger Redaction Hardening (`src/utils/logger.ts`)**:
  - Added `wsToken`, `jwt`, `*.wsToken`, and `*.jwt` to Pino's redaction path list.

## [0.14.0] - 2026-12-30

### Added

- **Database Schema & Migration (`prisma/schema.prisma`, `prisma/migrations/20261230050000_add_monitoring_and_alerts/migration.sql`)**:
  - Added `GuildMonitoringConfig`, `MonitoringSubscription`, `AlertConfig`, and `AlertState` with composite guild-owned foreign keys to `ServerMapping(id, guildId) ON DELETE CASCADE`, SQL `CHECK` constraints on bounded polling intervals and alert thresholds, and unique guild/scope invariants.
- **Centralized Adaptive Monitoring & Shared Telemetry Cache (`src/services/monitoringSchedulerService.ts`, `src/services/telemetryCacheService.ts`)**:
  - Implemented a single centralized jittered scheduler adapting polling intervals across `starting`/`stopping` (20s), active running (30s), idle running (60s), offline (120s), suspended (300s), metadata refresh (300s), and unreachable exponential backoff respecting upstream `Retry-After` delays.
  - Added `TelemetryCacheService` (bounded LRU, strict `(guildId, panelConnectionId, serverMappingId)` scoping, valid counter-delta RX/TX rate calculation ignoring resets/missing counters, and stale-marked last-known metric preservation).
  - Deduplicated polling across active dashboards and monitoring subscriptions and decoupled message edit cadence (`dashboardEditSec` default 45s) while prioritizing updates after accepted power actions.
- **Lifecycle & Threshold Alerting and Bounded Delivery (`src/services/alertService.ts`, `src/services/notificationDeliveryService.ts`)**:
  - Implemented initial-observation suppression, power-signal correlation (`stop`/`restart`/`kill`) to distinguish intentional stops from unexpected shutdowns, unreachable vs offline separation, sustained CPU allocation vs unlimited raw/MiB thresholds, hysteresis recovery, and persisted deduplication/cooldown state.
  - Built bounded queue-isolated `NotificationDeliveryService` with destination channel privacy/permission revalidation, strict `allowedMentions` role filtering, and non-recursive failure recording.
- **Slash Commands & RBAC Extensions (`src/commands/monitor.ts`, `src/commands/alerts.ts`, `src/services/monitoringWorkflowService.ts`, `src/services/alertWorkflowService.ts`, `src/services/permissions/types.ts`)**:
  - Implemented `/monitor setup|enable|disable|status|settings|list` and `/alerts setup|list|settings|enable|disable|test` with autocomplete filtered by `server.view` access and full audit logging.
  - Added `monitor.view`, `monitor.manage`, `alerts.view`, and `alerts.manage` RBAC permissions and allowlisted audit metadata keys.

### Security & Reliability Fixes

- **Proactive Dashboard Privacy Enforcement (`src/services/dashboardService.ts`, `src/events/dashboardPrivacySync.ts`, `src/services/domainEvents.ts`)**:
  - Removed timestamps from `DashboardService` content-hash deduplication so timestamp advances alone do not cause redundant Discord message edits, and added concurrent server-selection overwrite guards before message updates.
  - Strengthened `validateChannelAndAudienceSafety` to check explicit `USER DENY` overrides, combined role permissions on cached members, and Discord `Administrator` channel visibility bypasses, with best-effort owner fallback notice if redaction fails without an audit channel.
  - Added reactive Discord gateway listeners (`channelUpdate`, `channelDelete`, `guildRoleUpdate`, `guildRoleDelete`, `guildMemberUpdate`), immediate domain-event revalidation on RBAC/unlink/panel-disconnect changes, and bounded periodic reconciliation in the monitoring scheduler.

## [0.13.0] - 2026-12-30

### Added

- **Persistent Interactive Dashboards (`prisma/schema.prisma`, `prisma/migrations/20261230040000_add_dashboards/migration.sql`, `src/services/dashboardService.ts`)**:
  - Added `Dashboard` model (`DashboardStatus` enum: `ACTIVE`, `UNAVAILABLE`, `STALE`, `NEEDS_RECOVERY`), PostgreSQL 15+ column-scoped `ON DELETE SET NULL ("server_mapping_id")` composite foreign key to `ServerMapping`, and unique guild/name and channel/message constraints.
  - Implemented `DashboardService` supporting private channel creation (`@everyone` denied `ViewChannel`), existing channel visibility & RBAC compatibility validation, state-aware embeds/buttons (`start`, `stop`, `restart`, `kill`, `refresh`, `select server`), content-hash deduplication (`skipEditIfUnchanged`), concurrent refresh coalescing, restart message recovery (`recoverDashboardsOnStartup`), automatic redaction on unlinked/unauthorized/public dashboards, and safe removal preserving user-created channels.
- **Dashboard Commands & Persistent Controls (`src/commands/dashboard.ts`, `src/services/dashboardWorkflowService.ts`, `src/events/ready.ts`)**:
  - Implemented `/dashboard setup`, `/dashboard list`, `/dashboard refresh`, `/dashboard settings`, and `/dashboard remove`.
  - Added persistent customId routing (`dash:act:...`, `dash:ref:...`, `dash:pick:...`) that survives bot restarts, enforces live runtime RBAC on every click, requires user-bound kill confirmation, filters shared `Switch Server` selectors by both caller and audience permissions, and records audit trails.
- **RBAC & Audit Dashboard Extensions (`src/services/permissions/types.ts`, `src/services/auditService.ts`)**:
  - Added `dashboard.manage`, `dashboard.view`, `dashboard.refresh`, and `dashboard.select_server` actions and allowlisted dashboard audit metadata fields.

### Fixed

- **Repository-Wide TypeScript & Precedence Remediation**:
  - Resolved all remaining strict `tsc --noEmit` errors across `src/` and `tests/` (`RespondingInteraction.editReply`, Zod v4 `issues`, Prisma generated `.js` specifier resolution, `serverWorkflowService` `PowerActionResult.outcome` audit mapping, `serverPowerService` tracker narrowing).
  - Updated `evaluatePermissionDecision` precedence so guild-wide explicit `DENY` overrides server-specific explicit `GRANT` while preserving guild owner and Discord Administrator lockout recovery.
- **Post-Implementation Dashboard Audit Fixes**:
  - Ordered `createDashboard` pending audit intent before private channel creation so audit outages fail closed before Discord API calls.
  - Serialized `switchDashboardServer` and `updateDashboardSettings` against in-flight refreshes (`inFlightMutations` + awaiting active refresh).
  - Added fallback message deletion and `FAILED` audit notification when missing bot permissions prevent redacting an unsafe dashboard message.
  - Enforced server-scoped `dashboard.manage` support on `/dashboard remove` and settings interactive callbacks.

## [0.12.0] - 2026-12-30

### Added

- **Granular Role-Based Access Control (`src/services/permissions/types.ts`, `src/services/authorizationService.ts`)**:
  - Added deny-by-default RBAC with three built-in role levels (`ADMIN`, `OPERATOR`, `VIEWER`) and 18 registered permission actions across panels, servers, power control, RBAC configuration, and audit management.
  - Supported guild-wide and server-specific Discord role assignments and individual role/user `GRANT`/`DENY` overrides with deterministic precedence (server explicit `DENY` > server explicit `GRANT` > guild explicit `DENY` > server role level > guild explicit `GRANT` > guild role level > deny-by-default).
  - Implemented guild owner recovery, Discord `Administrator` emergency lockout recovery (when enabled and zero active guild-wide Admins remain), anti-lockout role guards, and anti-escalation delegation checks, while disabling implicit `ManageGuild` access once RBAC is initialized.
- **Persistent Activity Auditing (`src/services/auditService.ts`, `prisma/schema.prisma`, `prisma/migrations/20261230030000_add_rbac_and_audit/migration.sql`)**:
  - Added `GuildPermissionConfig`, `GuildRoleAssignment`, `PermissionOverride`, `AuditConfig`, and `AuditEvent` models with composite guild foreign keys on RBAC mappings and FK-free historical retention on audit records.
  - Implemented two-phase `PENDING` intent + outcome auditing (`ACCEPTED`, `CONFIRMED`, `REJECTED`, `FAILED`, `UNCERTAIN`) with fail-closed pre-mutation persistence, allowlisted metadata sanitization, mention neutralization, bounded retention cleanup, and optional non-blocking Discord audit channel embeds.
- **Discord `/permissions` and `/audit` Command Groups (`src/commands/permissions.ts`, `src/commands/audit.ts`, `src/services/permissionWorkflowService.ts`, `src/services/auditWorkflowService.ts`)**:
  - Implemented `/permissions setup|grant|revoke|list|check|reset` with role pickers and destructive confirmation buttons.
  - Implemented `/audit list|settings|channel|retention` with paginated filtered history, channel permission validation, and bounded retention configuration (`1–365` days, `100–50000` events).
- **Workflow Integration (`src/commands/server.ts`, `src/services/panelWorkflowService.ts`, `src/services/serverWorkflowService.ts`)**:
  - Integrated centralized `AuthorizationService` and `AuditService` across all `/panel` and `/server` commands, component interactions, and autocomplete handlers, filtering `/server list`, pickers, and autocomplete per effective user access.

### Fixed (Post-Implementation Audit)

- Prevented delegated `permissions.manage` holders from escalating privileges or disabling lockout recovery through `/permissions setup` without holding all assigned role permissions.
- Updated `AuditService.enforceRetention` to prune overflow events in bounded chunks of 500 rather than stopping after the first 500 rows.
- Re-filtered cached mappings during open `/server list` and `/server` picker pagination clicks so live permission revocations apply immediately.
- Removed `hasGuildWideAccess` short-circuit in `filterAuthorizedMappings` and server autocomplete so server-specific `DENY` overrides never leak denied servers to guild-wide role holders.
- Added initiator verification (when message interaction metadata is present) and per-connection disconnect locking to `/panel disconnect` confirmations.

## [0.11.0] - 2026-12-30

### Added

- **Pterodactyl Power Endpoint (`src/services/pterodactyl/endpoints/servers.ts`, `src/services/pterodactyl/types/server.ts`)**:
  - Added typed `sendPowerSignal(serverIdentifier, signal)` targeting `POST /api/client/servers/{server}/power` for `start`, `stop`, `restart`, and `kill` signals.
  - Enforced server identifier & signal validation and strictly disabled unsafe POST retries (`retryUnsafeMethods: false`).
- **Server Power & Telemetry Service (`src/services/serverPowerService.ts`, `src/services/pterodactyl/serverDetailService.ts`)**:
  - Implemented `ServerPowerService` handling guild-scoped server inspection (`inspectServer`), kill eligibility pre-checks (`checkKillEligibility`), and state-validated power execution (`executePowerAction`).
  - Added process-local conflict locking across both connection+identifier and normalized panel-origin+UUID keys to prevent simultaneous conflicting power actions even across duplicate mappings.
  - Distinguished request acceptance from live server state changes, pre-check failures from ambiguous POST dispatch failures (`outcome: "uncertain"`), and missing/malformed metrics (`missingMetrics`) from true zero metrics.
- **Discord Server Management Commands (`src/commands/server.ts`, `src/services/serverWorkflowService.ts`)**:
  - Implemented `/server status`, `/server resources`, `/server start`, `/server stop`, `/server restart`, and `/server kill` reusing `ServerMappingService` selection, autocomplete, and ambiguous-name disambiguation.
  - Added explicit Discord button confirmation for `/server kill` with data-loss warning, user/guild/session binding, permission & mapping revalidation on confirmation, replay protection, and cancellation support.

## [0.10.1] - 2026-12-30

### Fixed

- **Database Tenant Composite Foreign Key (`prisma/schema.prisma`, `prisma/migrations/20261230020000_add_server_mappings/migration.sql`)**:
  - Enforced composite unique key `@@unique([id, guildId])` on `PanelConnection` and composite foreign key `(panel_connection_id, guild_id) -> panel_connections(id, guild_id)` on `ServerMapping` so database constraints prevent cross-guild server mappings at the PostgreSQL layer.
- **Prisma Constraint Violation Accuracy (`src/services/serverMappingService.ts`)**:
  - Hardened `linkServers` to verify concurrent `(panelConnectionId, pterodactylServerId)` collisions before classifying `P2002` as `skipped` (preventing UUID conflicts from being masked), tracked in-batch UUID duplicates, and mapped `P2003` foreign-key failures during concurrent panel disconnects to `PanelConnectionNotFoundError`.
- **Simultaneous Session Click Isolation (`src/services/serverWorkflowService.ts`)**:
  - Updated `BoundedSessionStore.consume` to mark consumed sessions (`already_consumed`) so simultaneous confirmation and cancellation clicks return an ephemeral notice rather than clearing or overwriting an active linking message.

## [0.10.0] - 2026-12-30

### Added

- **Persistent Server Mappings (`prisma/schema.prisma`, `prisma/migrations/20261230020000_add_server_mappings/migration.sql`)**:
  - Added `ServerMapping` Prisma model storing guild ownership, `panelConnectionId`, `pterodactylServerId`, `pterodactylUuid`, `serverName`, and timestamps without duplicating encrypted credentials.
  - Enforced database-level uniqueness (`@@unique([panelConnectionId, pterodactylServerId])` and `@@unique([panelConnectionId, pterodactylUuid])`), guild indexes, and `PanelConnection` referential integrity (`onDelete: Cascade`).
- **Reusable Server Mapping & Selection Infrastructure (`src/services/serverMappingService.ts`, `src/services/pterodactyl/errors/specific.ts`)**:
  - Implemented `ServerMappingService` providing guild-isolated listing, stable-ID resolution, disambiguated autocomplete search, bulk linking with partial-failure & `P2002` concurrency handling, and safe unlinking.
  - Added typed errors `ServerMappingNotFoundError`, `AmbiguousServerMappingError`, and `DuplicateServerMappingError`.
- **Discord Server Discovery & Linking Commands (`src/commands/server.ts`, `src/services/serverWorkflowService.ts`)**:
  - Implemented `/server discover` reusing `ServerDiscoveryService` with panel autocomplete/select menus and paginated discovery results (no automatic linking).
  - Implemented `/server link` supporting both Link All Accessible Servers (confirmation with counts) and Select Specific Servers (multi-page Discord select menu preserving selections across pages, review step, confirm, and cancel).
  - Implemented `/server list` displaying linked servers with panel filtering and pagination.
  - Implemented `/server unlink` with server autocomplete/disambiguation picker and explicit confirmation without modifying the Pterodactyl server.
  - Implemented `/server info` displaying live status, node, CPU/Memory/Disk/Feature limits (accurately distinguishing Unlimited `0`, Unavailable, and Unknown values) while omitting sensitive SFTP/credential data.
  - Added `BoundedSessionStore` enforcing TTL expiration, bounded memory eviction, single-use confirmation consumption, and user+guild ownership checks.
- **Panel Workflow Integration (`src/services/panelWorkflowService.ts`)**:
  - Integrated `ServerMappingService` into `/panel list` (linked server counts) and `/panel disconnect` (explicit warning before disconnecting panels that have linked server mappings).

## [0.9.1] - 2026-11-13

### Fixed

- **Disconnect Button Acknowledgment Safety (`src/services/panelWorkflowService.ts`)**:
  - Added `safeDeferUpdate` call immediately after permission validation in `handleDisconnectButton` to prevent Discord 3-second interaction token timeouts during database operations.
- **Autocomplete Race Condition Protection (`src/services/panelWorkflowService.ts`)**:
  - Guarded autocomplete responses with `interaction.responded` checks and added safe error fallbacks to prevent unhandled rejections on expired or cancelled autocomplete tokens.
- **Subcommand Null-Safety (`src/services/panelWorkflowService.ts`)**:
  - Added `options.getSubcommand(false)` null-safety check in `handleCommand` to provide user-friendly error messages if a raw interaction lacks a subcommand.

## [0.9.0] - 2026-11-13

### Added

- **Discord Panel Connection Workflow (`src/commands/panel.ts`, `src/services/panelWorkflowService.ts`)**:
  - Implemented `/panel connect` slash command that opens an interactive Discord modal dialog collecting connection name, panel URL, and Pterodactyl Client API key.
  - Implemented modal input validation with Zod (`connectModalSchema`), ensuring strict length limits and permitted character sets for connection names.
  - Integrated pre-persistence live authentication and connectivity verification using existing `PanelConnectionService`.
  - Added secure persistence of credentials via `PanelCredentialService` using AES-256-GCM encryption with contextual AAD and unique IVs.
  - Added in-flight concurrency locking to prevent race conditions and duplicate submissions for the same connection name.
  - Implemented `/panel list` command to display all connected panels for the guild with URLs, timestamps, and server mapping status.
  - Implemented `/panel status` command performing live connectivity and authentication verification with detailed error reporting (distinguishing authentication failure, insufficient permissions, panel unreachable, timeout, and URL errors).
  - Implemented `/panel settings` command to inspect connection metadata, ID, encryption key version, and SSRF security status.
  - Implemented `/panel disconnect` command with interactive button confirmation dialog (Confirm/Cancel) before deleting credentials, complete with structured audit logging.
  - Added dynamic autocomplete support for the `name` option in `/panel disconnect`, `/panel status`, and `/panel settings`.
- **Security & Multi-Tenant Isolation**:
  - Enforced Discord `ManageGuild` permission verification across all connection and modification endpoints.
  - Guaranteed zero plaintext storage and zero secret exposure: API keys are never rendered in Discord messages, embeds, logs, or error responses.
  - Preserved multi-tenant SSRF protections restricting private/loopback/RFC1918 address access by default.

## [0.8.1] - 2026-11-13

### Fixed

- **Slash Command Deployment Safety (`src/lib/commandRegistration.ts`)**:
  - Guarded against accidental global slash command deletion by throwing an error when an empty command array is supplied without explicit `allowEmpty: true`.
  - Added Discord snowflake format validation (`/^\d{17,20}$/`) for `clientId` and `guildId`.
- **RegExp State Pollution (`src/interactions/dispatcher.ts`)**:
  - Ensured `customId.lastIndex = 0` is reset prior to `.exec()` matching, preventing handler failure on alternating executions when RegExp routes use `/g` or `/y` flags.
- **Component Update Race Conditions (`src/interactions/responses.ts`)**:
  - Handled Discord error `40060` (Interaction Already Acknowledged) in `safeUpdate` by gracefully falling back to `followUp`.
  - Handled Discord error `10062` (Unknown Interaction) in `safeUpdate` by returning `null` to prevent unhandled rejections on expired tokens.
- **Fail-Safe Interaction Error Handling (`src/interactions/errorHandler.ts`)**:
  - Wrapped `handleInteractionError` in a top-level try/catch block so that unexpected exceptions or Discord API rejections during error reporting cannot trigger unhandled process rejections.
- **Structured Error Serialization (`src/utils/logger.ts`)**:
  - Bound standard Pino error serializers to both `err` and `error` keys so nested error causes and stack traces are properly structured in logs.

### Added

- **Interaction Handler Isolation & Warnings (`src/interactions/dispatcher.ts`)**:
  - Added `clearHandlers()` to reset registered component and modal handlers for test isolation.
  - Added warning log emits when registering duplicate string `customId` handlers.
- **Declarative Deferral for Components (`src/types/interaction.ts`, `src/interactions/dispatcher.ts`)**:
  - Added `defer`, `deferEphemeral`, and `deferUpdate` configuration options to button and select menu handlers.
- **Autocomplete Interaction Routing (`src/types/command.ts`, `src/interactions/dispatcher.ts`)**:
  - Added optional `autocomplete` callback on `Command` and wired interaction dispatching for autocomplete events.

## [0.8.0] - 2026-11-13

### Added

- **Slash Command Registration Infrastructure (`src/lib/commandRegistration.ts`)**:
  - Implemented `validateCommand` and `validateCommands` enforcing Discord slash command specifications (1-32 lowercase characters matching Unicode regex, non-empty descriptions up to 100 characters, duplicate name prevention) using Zod.
  - Implemented `deployCommands` service supporting both development guild-specific and production global deployment via Discord REST API.
  - Refactored `src/scripts/deploy-commands.ts` CLI deployment script to use the centralized, testable `deployCommands` service.
- **Interaction Response Utilities (`src/interactions/responses.ts`)**:
  - Implemented state-aware response helpers: `safeReply`, `safeDefer`, `safeUpdate`, `safeDeferUpdate`, and `safeFollowUp`.
  - Added race condition and duplicate acknowledgement protection (Discord error `40060`).
  - Added silent handling for expired interactions (Discord error `10062`) to prevent unhandled promise rejections when the 3-second acknowledgement deadline is exceeded.
  - Implemented standardized visual response payload formatters: `createErrorPayload`, `createSuccessPayload`, and `createInfoPayload`.
- **Centralized Interaction Error Handling (`src/interactions/errorHandler.ts`)**:
  - Implemented centralized exception handler `handleInteractionError` and `getUserFriendlyErrorMessage`.
  - Guaranteed zero information leakage: internal error messages, database credentials, and stack traces are never exposed to Discord users.
  - Mapped specific error scenarios including `DatabaseUnavailableError` and Discord error `50013` (Missing Permissions).
  - Enriched structured Pino logging with sanitized interaction context (`interactionId`, `userId`, `guildId`, `channelId`, `commandName`/`customId`).
- **Centralized Interaction Dispatcher (`src/interactions/dispatcher.ts`)**:
  - Implemented `InteractionDispatcher` routing slash commands, buttons, select menus (string, user, role, channel, mentionable), and modal submissions.
  - Supported dynamic routing via RegExp patterns with named capture groups forwarded as route parameters.
  - Added safe fallback handling for unknown or inactive interactive components.
  - Maintained full backward compatibility with the existing `interactionManager` export.
  - Streamlined `src/events/interactionCreate.ts` to delegate all interaction routing to `interactionDispatcher.dispatch()`.
- **Automated Test Suite**:
  - Added 48 unit tests across `tests/commandRegistration.test.ts`, `tests/interactionDispatcher.test.ts`, `tests/interactionResponses.test.ts`, and `tests/interactionErrorHandling.test.ts`.

## [0.7.1] - 2026-11-12

### Added

- **Prisma SQL Migration & Environment**:
  - Generated initial Prisma migration `prisma/migrations/20261112204500_init/migration.sql` creating the `panel_connections` table, `guild_id` index, and `(guild_id, name)` unique constraint.
  - Added `migration_lock.toml` for Postgres provider tracking.
  - Updated `docker-compose.yml` to pass `PANELCORD_ENCRYPTION_KEY` to the bot service.
- **End-to-End Integration Test Suite**:
  - Implemented comprehensive automated test suite in `tests/pterodactyl/e2eWorkflow.test.ts` covering Workflows A through E:
    - Workflow A: Panel Connection Lifecycle (URL validation, API key validation, encryption, persistence, sanitized metadata retrieval, panel verification, credential non-exposure).
    - Workflow B: Server Discovery Flow (persisted connection retrieval, in-boundary decryption, multi-page discovery, server normalization, account ownership & permission verification).
    - Workflow C: Server Details & Telemetry (online telemetry, offline/stopped metrics, Wings daemon outage isolation with `resourcesUnavailableReason`, Pterodactyl 0-limit unlimited convention).
    - Workflow D: Multi-Tenant Security & Isolation (cross-guild read/update/delete rejection, scoped querying, AAD tamper detection and ciphertext swapping protection).
    - Workflow E: Resilience & Failure Recovery (HTTP 429 Retry-After parsing and retry recovery, 502/503/504 backoff retries, configurable `retryHttp500` behavior, transient network error retries, `AbortSignal` cancellation non-retry, non-retryable 401/403 protection, safe non-idempotent POST protection).
  - Added `executeWithClient` operational boundary method to `PanelCredentialService`.

### Fixed

- **Accidental Credential Exposure during Object Serialization**:
  - Implemented sanitized `toJSON()` and `[Symbol.for("nodejs.util.inspect.custom")]()` methods on `PterodactylClient` and `CredentialEncryptionService` to prevent leaking API keys or master keys during `JSON.stringify` or `console.log` / `util.inspect`.
- **Logger Redaction Paths**:
  - Expanded `pino` redaction paths in `src/utils/logger.ts` to include `apiKey`, `PANELCORD_ENCRYPTION_KEY`, `encryptedApiKey`, `encryptionIv`, `encryptionAuthTag`, `masterKey`, `headers.Authorization`, and their wildcard variants.
- **Error Cause & Stack Trace Sanitization**:
  - Enhanced `PterodactylError` in `src/services/pterodactyl/errors/base.ts` to sanitize underlying `cause.message`, `cause.stack`, and `this.stack` against `apiKeyToRedact`.
- **Circular Module Dependencies**:
  - Eliminated circular dependencies between `client.ts`, `endpoints/servers.ts`, and `serverDiscoveryService.ts` by introducing `PterodactylHttpClient` interface in `types/common.ts` and moving `validateServerItem` into `endpoints/servers.ts`.
- **Server Discovery Subuser Permissions Normalization**:
  - Fixed `ServerDiscoveryService.discoverServers` to forward Fractal item-level `meta` (`user_permissions`, `is_server_owner`) to `normalizeServer`, ensuring subuser permissions are correctly preserved instead of defaulting to empty arrays.

## [0.7.0] - 2026-11-12

### Added

- **Prisma Database Schema (`PanelConnection`)**:
  - Implemented `PanelConnection` model in `prisma/schema.prisma` with `id`, `guildId`, `name`, `panelUrl`, `encryptedApiKey`, `encryptionIv`, `encryptionAuthTag`, `encryptionKeyVersion`, and timestamps.
  - Enforced `@@unique([guildId, name])` constraint ensuring unique connection names per Discord guild while permitting multiple connections per guild.
  - Indexed `guildId` (`@@index([guildId])`) for fast multi-tenant query performance.
  - Designed schema with forward compatibility for future Pterodactyl server-to-Discord mappings.
- **AES-256-GCM Credential Encryption Service (`CredentialEncryptionService`)**:
  - Implemented `CredentialEncryptionService` in `src/services/pterodactyl/encryptionService.ts` using `node:crypto`.
  - Enforced 32-byte master encryption keys validated from `PANELCORD_ENCRYPTION_KEY` (format `openssl rand -hex 32`).
  - Generated unique 12-byte (96-bit) cryptographically secure random IVs per encryption operation.
  - Implemented 16-byte (128-bit) GCM authentication tag verification on decryption, failing closed on tampered ciphertext or tags.
  - Implemented contextual Additional Authenticated Data (AAD) binding (`panelcord:aad:v1:<guildId>:<connectionId>`), preventing ciphertext swapping across guilds or records without detection.
  - Supported ciphertext key versioning (`encryptionKeyVersion: 1`) for future key rotation compatibility.
  - Strict fail-closed design with guaranteed credential redaction and zero plaintext fallback.
- **Panel Credential Service (`PanelCredentialService`)**:
  - Implemented `PanelCredentialService` in `src/services/pterodactyl/panelCredentialService.ts` providing multi-tenant scoped lifecycle management (`createConnection`, `getConnection`, `listConnections`, `updateConnection`, `deleteConnection`).
  - Enforced mandatory guild scoping on all operations, rejecting cross-guild access attempts.
  - Restricted credential decryption to an explicit internal method (`getDecryptedConnection`).
  - Integrated `verifyBeforeSaving` to prevent storing broken or invalid credentials.
  - Implemented `verifyStoredConnection` and `createClientForConnection` factory, scoping decrypted API keys strictly to execution time without long-lived shared memory caching.
- **Automated Test Suite**:
  - Added 39 automated tests across `tests/pterodactyl/encryptionService.test.ts` and `tests/pterodactyl/panelCredentialService.test.ts` covering encryption round-trips, unique IVs, tampered ciphertexts/tags, AAD mismatches, key length validation, cross-guild isolation, CRUD lifecycle, duplicate name handling, and stored connection verification.

## [0.6.0] - 2026-11-12

### Added

- **Pterodactyl API Resilience & Rate Limit Handling**:
  - Implemented `parseRetryAfter` in `src/services/pterodactyl/resilience/retry.ts` supporting both delay-seconds and HTTP-date formats (RFC 7231 / RFC 9110), respecting server delays with fallback to exponential backoff when missing or malformed.
  - Implemented `calculateBackoff` providing configurable exponential backoff (`baseDelayMs * 2^attempt`) with randomized jitter bounded within [0.5, 1.0] and maximum delay capping (`maxDelayMs`).
  - Implemented `sleep` with cancellable `AbortSignal` support, immediately aborting backoff delays when requested by the caller.
  - Enriched `PterodactylError` hierarchy with `attemptCount`, `retryAfterSeconds`, and `isRetryable`, maintaining credential redaction across all error types.
  - Added specialized error classes `PterodactylAbortError` and `PterodactylQueueFullError`.
- **Request Safety & Method Idempotency**:
  - Restricted automated retries strictly to safe/idempotent HTTP methods (`GET`, `HEAD`, `OPTIONS`) by default.
  - Guarded mutating methods (`POST`, `PUT`, `PATCH`, `DELETE`) against blind retries, ensuring `retryUnsafeMethods: true` is strictly an explicit per-operation decision in `RequestOptions`, never a client-wide default.
  - Automatic retries targeted exclusively at transient failures (HTTP 429, 502, 503, 504, connection drops, and request timeouts). Added configurable `retryHttp500` and `retryableStatusCodes` overrides for panels experiencing transient internal errors.
  - Guarded against early retries when `Retry-After` exceeds `maxDelayMs` via `exceededMaxDelayBehavior: "fail" | "defer"`. The client never retries earlier than the panel requested, failing immediately by default instead of silently retrying early.
- **Per-Panel Concurrency Management**:
  - Implemented `PanelConcurrencyManager` in `src/services/pterodactyl/resilience/concurrency.ts` to manage request concurrency (`maxConcurrent: 5`) and bounded queuing (`maxQueueSize: 100`) isolated per panel origin.
  - Ensures slow or unresponsive panels never block or delay operations targeting other panels.
  - Supports `AbortSignal` cancellation for queued requests, immediately removing them from the pending queue and releasing idle queues from memory without consuming concurrency capacity.
  - Guarantees concurrency slots are freed in `finally` even after exceptions.
- **Panel Connection Service Lifecycle**:
  - Wired `AbortSignal` cancellation through `verifyConnection` and `AccountEndpoint.getAccountDetails`, allowing callers to abort connection testing immediately while preserving fast diagnostics (`maxRetries: 0`) and custom `timeoutMs` handling.
- **Automated Test Suite**:
  - Added 46 automated tests in `tests/pterodactyl/resilience.test.ts` and 18 in `tests/pterodactyl/connectionService.test.ts` covering Retry-After parsing, exponential backoff, jitter distribution, retryable status codes, HTTP 500 configurability, method idempotency, concurrency slot limits, queue exhaustion, idle queue cleanup, cancellation during queueing/sleep, connection timeout/abort, and credential redaction.

## [0.5.1] - 2026-11-12

### Fixed

- **Unlimited Limits Representation**: Accurately represented Pterodactyl's zero-limit convention where `memory: 0` or `disk: 0` indicates unlimited resources. In `NormalizedServerResources`, unlimited memory and disk limits are represented with `memoryLimitBytes: null` and `diskLimitBytes: null` alongside `isMemoryUnlimited: true` and `isDiskUnlimited: true`, preventing unlimited allocations from ever being displayed as "0 B" or causing division-by-zero errors in utilization calculations. Added `formatResourceLimit` and `formatMemoryUsage` helpers (e.g. "500.00 MiB / Unlimited").
- **Strict Owner Permission Verification**: Hardened `normalizeServer` in `src/services/pterodactyl/serverDiscoveryService.ts` to assert that wildcard `["*"]` permissions are assigned strictly when ownership is verified as boolean `true` (`isOwner === true`). Non-owners and subusers without assigned permissions now strictly resolve to an empty array `[]` and can never receive wildcard permissions by default or through ambiguous truthy attributes.
- **Daemon Error Isolation & Propagation**: Hardened `getServerWithResources` in `src/services/pterodactyl/serverDetailService.ts` with `isWingsConnectivityError`. Authentication failures (HTTP 401), permission failures (HTTP 403), validation errors (HTTP 422), rate limits (HTTP 429), and unexpected API/server errors are now strictly re-thrown rather than swallowed into `resourcesUnavailableReason`. Only verified Wings connectivity errors (HTTP 502 Bad Gateway, HTTP 504 Gateway Timeout, `DaemonConnectionException`) or expected container lifecycle states (suspended, installing, transferring) produce `resourcesUnavailableReason`.

## [0.5.0] - 2026-11-12

### Added

- **Server Details & Resource Monitoring Endpoints**:
  - Implemented `getServer` in `src/services/pterodactyl/endpoints/servers.ts` for `GET /api/client/servers/{server}`, retrieving full server configuration metadata, ownership, user permissions, resource limits, and feature limits.
  - Implemented `getServerResources` in `src/services/pterodactyl/endpoints/servers.ts` for `GET /api/client/servers/{server}/resources`, retrieving container process state, CPU utilization percentage, memory usage, disk usage, network RX/TX bytes, and container uptime.
  - Added strict server identifier validation (`validateServerIdentifier`) enforcing alphanumeric, dash, and underscore identifiers (1-64 characters) to guard against path traversal, query injection, and SSRF attacks before network requests are dispatched.
- **Server Detail Service (`ServerDetailService`)**:
  - Implemented `ServerDetailService` in `src/services/pterodactyl/serverDetailService.ts` providing methods `getServerDetails`, `getServerResources`, and `getServerWithResources`.
  - Added `normalizeServerResources` to normalize raw daemon stats, handling nullable/missing metrics, non-finite values, and correlating server limits into byte representations.
  - Handled Pterodactyl's zero-limit convention where `memory: 0`, `disk: 0`, or `cpu: 0` indicates unlimited resources (`isMemoryUnlimited`, `isDiskUnlimited`, `isCpuUnlimited`).
  - Separated server metadata and live container power states, preventing confusion between container process states (`"running"`, `"starting"`, `"stopping"`, `"offline"`) and server lifecycle states (`isSuspended`, `isInstalling`, `isTransferring`).
  - Implemented resilient fallback in `getServerWithResources` when the remote Wings daemon is unreachable (HTTP 502/504 `DaemonConnectionException`), preserving server configuration details while marking resources as unavailable (`resourcesUnavailableReason: "daemon_unavailable"`).
- **Telemetry Formatting Helpers**:
  - Added `formatBytes`, `formatUptime`, and `formatCpu` in `src/services/pterodactyl/types/resources.ts` for clean human-readable representations (binary KiB/MiB/GiB/TiB or decimal KB/MB/GB/TB, readable durations "1d 2h 3m 4s", formatted percentages) without fabricating omitted data.
- **Automated Test Suite**:
  - Added 37 automated tests in `tests/pterodactyl/serverDetails.test.ts` covering server details retrieval, live resource monitoring, zero-limit handling, telemetry unit formatting, path traversal/injection guards, server states (suspended, installing, transferring, offline), daemon connection errors, and permission failures.

## [0.4.1] - 2026-11-12

### Fixed

- **Critical Field Validation in Server Normalization**: Hardened `validateServerItem` in `src/services/pterodactyl/serverDiscoveryService.ts` to strictly assert boolean `server_owner`, limits configuration object with numeric `memory`, `disk`, `cpu`, and feature limits object with numeric `databases`, `allocations`, `backups`. Missing or malformed critical fields now throw `PterodactylInvalidResponseError` instead of silently falling back to misleading defaults (`isOwner: false` or `memory: 0`).
- **Owner vs. Subuser Permission Accuracy**: Explicitly granted wildcard `["*"]` permissions to verified server owners (`server_owner: true`) to reflect Pterodactyl's full implicit owner access model, while preserving explicit assigned permissions for subusers.
- **Relationship Integrity**: Preserved `relationships` directly as returned by Pterodactyl, keeping missing relations as `undefined` rather than an empty object `{}`.
- **Pagination Early Termination Efficiency**: Updated `discoverServers` loop to immediately terminate once `currentPage >= totalPages` or `pagesFetched >= totalPages`, preventing redundant fetch attempts up to `maxPages` (50) when the API indicates a smaller page count.

## [0.4.0] - 2026-11-12

### Added

- **Pterodactyl Server Discovery**:
  - Implemented `ServersEndpoint` in `src/services/pterodactyl/endpoints/servers.ts` for interacting with the `GET /api/client` endpoint.
  - Added strongly-typed raw fractal server data contracts and clean normalized server data model (`NormalizedServer`) in `src/services/pterodactyl/types/server.ts`.
  - Implemented `ServerDiscoveryService` in `src/services/pterodactyl/serverDiscoveryService.ts` for paginated server discovery across Pterodactyl panels.
  - Implemented safe pagination link parsing with `validatePaginationUrl`, enforcing same-origin validation, protocol downgrade protection, blocked-host denial, and cyclic pagination loop detection.
  - Enforced server deduplication preserving deterministic initial ordering, configurable page sizes, and max page caps (`maxPages`).
  - Unit test suite (`tests/pterodactyl/serverDiscovery.test.ts`) with 18 automated tests covering single server responses, multiple servers, empty lists, pagination loops, multi-page retrieval, deduplication, missing optional fields, malformed responses, permission failures, rate limiting, and invalid pagination URLs.

## [0.3.2] - 2026-11-12

### Security

- **Default-Deny Private Network Access**: Inverted default SSRF behavior for `allowPrivateNetworks` from permissive to default-deny. Centrally hosted multi-tenant deployments now strictly block loopback (`127.0.0.0/8`, `localhost`, `::1`), RFC 1918 private IPv4 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), and IPv6 Unique Local (`fc00::/7`) addresses out-of-the-box.
- **Untrusted User Override Prevention**: Enforced that `allowPrivateNetworks` is strictly immutable on `PanelConnectionService` and initialized solely via host environment variable (`PTERODACTYL_ALLOW_PRIVATE_NETWORKS`) or host constructor parameters, preventing untrusted Discord users from overriding SSRF policies.
- **Self-Hosted Opt-In**: Added `PTERODACTYL_ALLOW_PRIVATE_NETWORKS` environment variable configuration and documentation in `.env.example` and `README.md` to allow self-hosted home-lab instances to safely opt in.
- **SSRF Architecture Documentation**: Documented DNS rebinding limitations inherent to Node.js system resolution and outlined required production egress firewall rules (e.g. AWS Security Groups, Calico policies dropping `169.254.169.254` and RFC 1918 egress).

## [0.3.1] - 2026-11-12

### Fixed

- **SSRF Protection & Host Validation**: Introduced `isBlockedHost` and `validateAndNormalizePanelUrl` in `src/services/pterodactyl/security.ts` to strictly block cloud metadata services (`169.254.169.254`, `metadata.google.internal`, `fd00:ec2::254`), link-local IPs (`169.254.0.0/16`, `fe80::/10`), and unspecified/broadcast addresses (`0.0.0.0`, `255.255.255.255`, `::`) while safely allowing legitimate self-hosted panels on local/private subnets.
- **Redirect Loop & Max Hop Guards**: Enforced strict maximum redirect limit of 3 hops and implemented visited URL set tracking to detect and terminate redirect loops (e.g. A -> B -> A or self-redirects).
- **Cross-Origin & Credential Sanitization**: Hardened redirect validation to prevent protocol downgrades (HTTPS -> HTTP), port changes, subdomain hops, and embedded credentials (`user:pass@`) in redirect targets.
- **Authentication State Mapping**: Validated and tested strict mapping of HTTP 401 directly to `INVALID_CREDENTIALS` and HTTP 403 strictly to `INSUFFICIENT_PERMISSIONS` (preventing permission errors from ever being misdiagnosed as invalid API keys).

### Added

- Security audit test suite (`tests/pterodactyl/securityAudit.test.ts`) covering 19 distinct attack and edge-case vectors across redirect handling, SSRF defense, and auth state mapping.

## [0.3.0] - 2026-11-12

### Added

- Dedicated `PanelConnectionService` in `src/services/pterodactyl/connectionService.ts` for panel connection verification.
- Supported connection states: `CONNECTED`, `INVALID_CREDENTIALS`, `INSUFFICIENT_PERMISSIONS`, `PANEL_UNREACHABLE`, `TIMEOUT`, `INVALID_PANEL_URL`, `API_ERROR`.
- Account normalization extracting ID, username, email, first name, last name, and language.
- Deterministic redirect protection enforcing same-host origin integrity and preventing cross-origin credential forwarding during redirects.
- Rejection of embedded credentials in panel base URLs (`user:pass@`).
- Unit test suite (`tests/pterodactyl/connectionService.test.ts`) covering all 7 connection states, redirect handling, and credential safety (13 tests).

## [0.2.0] - 2026-11-12

### Added

- Foundational Pterodactyl Client API integration in `src/services/pterodactyl/`.
- `PterodactylClient` transport implementation using native `fetch` with configurable timeouts and Pterodactyl headers.
- Safe panel URL normalization and origin-based SSRF/credential leakage guards.
- Comprehensive typed errors: `PterodactylAuthError` (401), `PterodactylForbiddenError` (403), `PterodactylNotFoundError` (404), `PterodactylValidationError` (422), `PterodactylRateLimitError` (429 with `Retry-After`), `PterodactylServerError` (5xx), `PterodactylNetworkError`, `PterodactylTimeoutError`, `PterodactylInvalidResponseError`, and `PterodactylUrlError`.
- Automatic API key redaction in error messages and error details.
- Account endpoint module (`/api/client/account`) with `getAccountDetails` and `testConnection`.
- Full unit test coverage (22 tests) mocking HTTP requests for all status codes, timeouts, network faults, SSRF guards, and redactions.

## [0.1.1] - 2026-11-12

### Added

- Architectural Decision Record ([ADR 0001](docs/adr/0001-architecture-vanilla-discordjs.md)) documenting the decision to retain modular vanilla `discord.js` v14 over Sapphire Framework.
- `DatabaseUnavailableError` class and connection state tracking (`isDatabaseConnected`, `assertDatabaseAvailable`) in database module.
- Live database health status reporting in `/about` command embed via `BotInfoService`.
- 10-second unref force-exit safety timer for process shutdown handling.

### Changed

- `unhandledRejection` and `uncaughtException` process listeners now initiate graceful shutdown with exit code `1` rather than continuing in an unsafe process state or exiting with code 0.
- Command execution catches `DatabaseUnavailableError` to provide clear user-friendly ephemeral notifications without exposing raw database errors or stack traces.

### Fixed

- Created missing `.dockerignore` to keep development artifacts, sensitive environment files, and `node_modules` out of Docker build contexts.
- Hardened Docker runner image stage permissions with `RUN chown -R node:node /app`.

## [0.1.0] - 2026-11-12

### Added

- Initial project architecture and boilerplate for PanelCord.
- TypeScript strict configuration with ESM support and path aliases.
- Discord.js v14 client initialization, gateway lifecycle, and modular command and event loaders.
- Core slash commands:
  - `/ping`: Measures latency and WebSocket heartbeat.
  - `/about`: System status, uptime, node version, and bot metadata.
- Modular interaction routing system for buttons, modals, and select menus.
- Business logic service layer (`BotInfoService`) decoupled from Discord interactions.
- Structured logging with Pino, including automatic secret redaction and dev pretty-printing.
- Environment variable validation using Zod schemas (`envSchema`).
- Prisma 7 ORM setup with PostgreSQL and dedicated database connection module.
- Slash command deployment script (`pnpm deploy:commands`).
- Graceful shutdown handling for `SIGINT`, `SIGTERM`, `unhandledRejection`, and `uncaughtException`.
- Comprehensive unit test suite with Vitest.
- Code quality tooling with ESLint v10 (flat config) and Prettier.
- Multi-stage `Dockerfile` and `docker-compose.yml` for local containerized development and deployment.
