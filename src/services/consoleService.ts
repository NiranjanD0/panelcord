import { PanelCredentialService } from "./pterodactyl/panelCredentialService.js";
import { ServerDetailService } from "./pterodactyl/serverDetailService.js";
import { ServerMappingService, type ServerMappingWithPanel } from "./serverMappingService.js";
import { ServerPowerService, serverPowerService } from "./serverPowerService.js";
import {
  PterodactylError,
  PterodactylNetworkError,
  PterodactylServerError,
  PterodactylTimeoutError,
  PterodactylUrlError,
} from "./pterodactyl/errors/index.js";
import { validateConsoleCommand } from "./pterodactyl/types/index.js";
import {
  validateAndResolveWebsocketUrl,
  type DnsLookupFn,
} from "./pterodactyl/websocketSecurity.js";
import {
  DEFAULT_CONSOLE_LOG_LINES,
  MAX_CONSOLE_RAW_BYTES,
  formatConsoleLogOutput,
  type FormattedConsoleLogs,
} from "./consoleFormatting.js";
import { domainEvents } from "./domainEvents.js";
import { logger } from "../utils/logger.js";

export interface MinimalWebsocket {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebsocketFactory = (
  url: string,
  options?: { headers?: Record<string, string> },
) => MinimalWebsocket;

export type ConsoleCommandOutcome =
  | "accepted"
  | "incompatible_state"
  | "blocked_lifecycle"
  | "daemon_unavailable"
  | "insufficient_permissions"
  | "conflict"
  | "cooldown"
  | "uncertain";

export interface ConsoleCommandResult {
  readonly outcome: ConsoleCommandOutcome;
  readonly mapping: ServerMappingWithPanel;
  readonly message: string;
}

export type ConsoleLogsOutcome =
  | "retrieved"
  | "empty"
  | "incompatible_state"
  | "blocked_lifecycle"
  | "daemon_unavailable"
  | "insufficient_permissions"
  | "conflict"
  | "cooldown"
  | "ws_error";

export interface ConsoleLogsResult {
  readonly outcome: ConsoleLogsOutcome;
  readonly mapping: ServerMappingWithPanel;
  readonly logs?: FormattedConsoleLogs;
  readonly message: string;
}

export interface ConsoleServiceOptions {
  credentialService?: PanelCredentialService;
  mappingService?: ServerMappingService;
  powerService?: ServerPowerService;
  websocketFactory?: WebsocketFactory;
  dnsLookup?: DnsLookupFn;
  commandCooldownMs?: number;
  logsCooldownMs?: number;
  maxConcurrentGlobal?: number;
  maxConcurrentPerPanel?: number;
  maxWsGlobal?: number;
  maxWsPerPanel?: number;
  wsConnectTimeoutMs?: number;
  wsTotalTimeoutMs?: number;
  wsIdleSettleMs?: number;
  wsEmptyWaitMs?: number;
  maxFrameBytes?: number;
  maxTotalWsBytes?: number;
}

const MAX_FRAME_BYTES_DEFAULT = 64 * 1024;
const MAX_COOLDOWN_ENTRIES = 2000;

function defaultWebsocketFactory(
  url: string,
  options?: { headers?: Record<string, string> },
): MinimalWebsocket {
  // Node.js 22+ global WebSocket (undici) accepts WebSocketInit options with headers cleanly
  return new (
    globalThis.WebSocket as unknown as new (
      url: string,
      opts?: { headers?: Record<string, string> },
    ) => MinimalWebsocket
  )(url, options);
}

/**
 * Coordinates secure, bounded, process-local Pterodactyl console command execution
 * (`POST /api/client/servers/{server}/command`) and on-demand short-lived Wings WebSocket
 * recent-log retrieval (`send logs`). Never stores raw commands or raw console output.
 */
export class ConsoleService {
  private readonly credentialService: PanelCredentialService;
  private readonly mappingService: ServerMappingService;
  private readonly powerService: ServerPowerService;
  private readonly websocketFactory: WebsocketFactory;
  private readonly dnsLookup?: DnsLookupFn;

  private readonly commandCooldownMs: number;
  private readonly logsCooldownMs: number;
  private readonly maxConcurrentGlobal: number;
  private readonly maxConcurrentPerPanel: number;
  private readonly maxWsGlobal: number;
  private readonly maxWsPerPanel: number;
  private readonly wsConnectTimeoutMs: number;
  private readonly wsTotalTimeoutMs: number;
  private readonly wsIdleSettleMs: number;
  private readonly wsEmptyWaitMs: number;
  private readonly maxFrameBytes: number;
  private readonly maxTotalWsBytes: number;

  private activeGlobal = 0;
  private activeWsGlobal = 0;
  private peakWsConcurrent = 0;
  private readonly activePerPanel = new Map<string, number>();
  private readonly activeWsPerPanel = new Map<string, number>();
  private readonly activeServerOps = new Set<string>();
  private readonly userCooldowns = new Map<string, number>();
  private readonly activeControllers = new Set<AbortController>();
  private shuttingDown = false;

  constructor(options?: ConsoleServiceOptions) {
    this.credentialService = options?.credentialService ?? new PanelCredentialService();
    this.mappingService = options?.mappingService ?? new ServerMappingService();
    this.powerService =
      options?.powerService ??
      (!options?.credentialService && !options?.mappingService
        ? serverPowerService
        : new ServerPowerService({
            credentialService: this.credentialService,
            mappingService: this.mappingService,
          }));
    this.websocketFactory = options?.websocketFactory ?? defaultWebsocketFactory;
    this.dnsLookup = options?.dnsLookup;

    this.commandCooldownMs = Math.max(0, options?.commandCooldownMs ?? 1500);
    this.logsCooldownMs = Math.max(0, options?.logsCooldownMs ?? 2000);
    this.maxConcurrentGlobal = Math.max(1, options?.maxConcurrentGlobal ?? 10);
    this.maxConcurrentPerPanel = Math.max(1, options?.maxConcurrentPerPanel ?? 3);
    this.maxWsGlobal = Math.max(1, options?.maxWsGlobal ?? 6);
    this.maxWsPerPanel = Math.max(1, options?.maxWsPerPanel ?? 2);
    this.wsConnectTimeoutMs = Math.max(200, options?.wsConnectTimeoutMs ?? 4000);
    this.wsTotalTimeoutMs = Math.max(500, options?.wsTotalTimeoutMs ?? 8000);
    this.wsIdleSettleMs = Math.max(50, options?.wsIdleSettleMs ?? 400);
    this.wsEmptyWaitMs = Math.max(100, options?.wsEmptyWaitMs ?? 1200);
    this.maxFrameBytes = Math.max(1024, options?.maxFrameBytes ?? MAX_FRAME_BYTES_DEFAULT);
    this.maxTotalWsBytes = Math.max(4096, options?.maxTotalWsBytes ?? MAX_CONSOLE_RAW_BYTES);
  }

  public stop(): void {
    this.shuttingDown = true;
    for (const controller of this.activeControllers) {
      controller.abort(new Error("Bot is shutting down."));
    }
    this.activeControllers.clear();
    this.userCooldowns.clear();
  }

  public start(): void {
    this.shuttingDown = false;
  }

  public getStats(): {
    activeGlobal: number;
    activeWsGlobal: number;
    peakWsConcurrent: number;
  } {
    return {
      activeGlobal: this.activeGlobal,
      activeWsGlobal: this.activeWsGlobal,
      peakWsConcurrent: this.peakWsConcurrent,
    };
  }

  private checkAndUpdateCooldown(key: string, cooldownMs: number): number | null {
    if (cooldownMs <= 0) return null;
    const now = Date.now();
    const until = this.userCooldowns.get(key) ?? 0;
    if (now < until) {
      return Math.ceil((until - now) / 1000);
    }

    if (this.userCooldowns.size >= MAX_COOLDOWN_ENTRIES) {
      const oldest = this.userCooldowns.keys().next().value;
      if (oldest) this.userCooldowns.delete(oldest);
    }
    this.userCooldowns.set(key, now + cooldownMs);
    return null;
  }

  private tryAcquireSlot(
    panelConnectionId: string,
    serverLockKey: string,
    isWs: boolean,
  ): string | null {
    if (this.shuttingDown) {
      return "Bot is shutting down; console operations are disabled.";
    }
    if (this.activeServerOps.has(serverLockKey)) {
      return "Another console operation is already in progress for this server.";
    }
    if (this.activeGlobal >= this.maxConcurrentGlobal) {
      return "Global console request concurrency limit reached. Please retry shortly.";
    }
    const panelOps = this.activePerPanel.get(panelConnectionId) ?? 0;
    if (panelOps >= this.maxConcurrentPerPanel) {
      return "Too many concurrent console requests against this panel.";
    }
    if (isWs) {
      if (this.activeWsGlobal >= this.maxWsGlobal) {
        return "Maximum concurrent log retrieval WebSocket sessions reached. Please retry shortly.";
      }
      const wsPanelOps = this.activeWsPerPanel.get(panelConnectionId) ?? 0;
      if (wsPanelOps >= this.maxWsPerPanel) {
        return "Maximum concurrent log retrieval connections for this panel reached. Please retry shortly.";
      }
      this.activeWsGlobal += 1;
      this.peakWsConcurrent = Math.max(this.peakWsConcurrent, this.activeWsGlobal);
      this.activeWsPerPanel.set(panelConnectionId, wsPanelOps + 1);
    }

    this.activeServerOps.add(serverLockKey);
    this.activeGlobal += 1;
    this.activePerPanel.set(panelConnectionId, panelOps + 1);
    return null;
  }

  private releaseSlot(panelConnectionId: string, serverLockKey: string, isWs: boolean): void {
    this.activeServerOps.delete(serverLockKey);
    this.activeGlobal = Math.max(0, this.activeGlobal - 1);
    const panelNext = (this.activePerPanel.get(panelConnectionId) ?? 1) - 1;
    if (panelNext <= 0) this.activePerPanel.delete(panelConnectionId);
    else this.activePerPanel.set(panelConnectionId, panelNext);

    if (isWs) {
      this.activeWsGlobal = Math.max(0, this.activeWsGlobal - 1);
      const wsNext = (this.activeWsPerPanel.get(panelConnectionId) ?? 1) - 1;
      if (wsNext <= 0) this.activeWsPerPanel.delete(panelConnectionId);
      else this.activeWsPerPanel.set(panelConnectionId, wsNext);
    }
  }

  private hasPermission(permissions: string[], isOwner: boolean, required: string): boolean {
    if (isOwner || permissions.length === 0 || permissions.includes("*")) {
      return true;
    }
    return permissions.includes(required);
  }

  /**
   * Executes a single-line console command against POST /api/client/servers/{server}/command.
   * Never automatically retries and distinguishes accepted submission from confirmed game execution.
   */
  public async executeConsoleCommand(params: {
    guildId: string;
    actorId: string;
    mappingId: string;
    command: string;
  }): Promise<ConsoleCommandResult> {
    const validCommand = validateConsoleCommand(params.command);
    const mapping = await this.mappingService.getMapping(params.guildId, params.mappingId);

    const activePowerLock = this.powerService.getActiveLock(mapping);
    if (activePowerLock) {
      return {
        outcome: "conflict",
        mapping,
        message: `A **${activePowerLock.signal}** power operation is currently in progress for this server. Wait for it to finish before sending console commands.`,
      };
    }

    const remainingCooldown = this.checkAndUpdateCooldown(
      `cmd:${params.guildId}:${params.actorId}`,
      this.commandCooldownMs,
    );
    if (remainingCooldown !== null) {
      return {
        outcome: "cooldown",
        mapping,
        message: `Please wait ${remainingCooldown}s before sending another console command.`,
      };
    }

    const serverLockKey = `cmd:${mapping.panelConnectionId}:${mapping.pterodactylServerId}`;
    const lockRejection = this.tryAcquireSlot(mapping.panelConnectionId, serverLockKey, false);
    if (lockRejection) {
      return {
        outcome: "conflict",
        mapping,
        message: lockRejection,
      };
    }

    const dispatchTracker = { phase: "precheck" as "precheck" | "dispatch" };
    try {
      return await this.credentialService.executeWithClient(
        params.guildId,
        mapping.panelConnectionId,
        async (client) => {
          const details = await ServerDetailService.getServerWithResources(
            client,
            mapping.pterodactylServerId,
          );
          const { server, resources, resourcesUnavailableReason } = details;

          if (server.isSuspended || resources?.isSuspended) {
            return {
              outcome: "blocked_lifecycle" as const,
              mapping,
              message: `Server **${server.name}** is suspended and cannot accept console commands.`,
            };
          }
          if (server.isInstalling || server.isTransferring) {
            return {
              outcome: "blocked_lifecycle" as const,
              mapping,
              message: `Server **${server.name}** is currently installing or transferring.`,
            };
          }
          if (!resources) {
            return {
              outcome: "daemon_unavailable" as const,
              mapping,
              message: `Daemon telemetry is unavailable for **${server.name}** (${resourcesUnavailableReason ?? "unreachable"}).`,
            };
          }
          if (resources.currentState === "offline" || resources.currentState === "stopped") {
            return {
              outcome: "incompatible_state" as const,
              mapping,
              message: `Server **${server.name}** is currently offline. Start the server before sending console commands.`,
            };
          }
          if (!this.hasPermission(server.permissions, server.isOwner, "control.console")) {
            return {
              outcome: "insufficient_permissions" as const,
              mapping,
              message:
                "The connected Pterodactyl API account lacks `control.console` permission for this server.",
            };
          }

          dispatchTracker.phase = "dispatch";
          await client.servers.sendConsoleCommand(mapping.pterodactylServerId, validCommand);

          const acceptedAt = new Date();
          domainEvents.emitServerActivity(params.guildId, mapping.id, acceptedAt);

          logger.info(
            {
              guildId: params.guildId,
              mappingId: mapping.id,
              panelConnectionId: mapping.panelConnectionId,
              serverIdentifier: mapping.pterodactylServerId,
              outcome: "accepted",
            },
            "Pterodactyl console command accepted by panel",
          );

          return {
            outcome: "accepted" as const,
            mapping,
            message: `Console command accepted by the Pterodactyl panel for **${mapping.serverName}** (dispatch to panel succeeded; server-side execution is not confirmed by HTTP 204).`,
          };
        },
      );
    } catch (error) {
      if (
        dispatchTracker.phase === "dispatch" &&
        (error instanceof PterodactylTimeoutError ||
          error instanceof PterodactylNetworkError ||
          (error instanceof PterodactylServerError && error.statusCode === 504))
      ) {
        logger.warn(
          {
            guildId: params.guildId,
            mappingId: mapping.id,
            serverIdentifier: mapping.pterodactylServerId,
            outcome: "uncertain",
          },
          "Ambiguous console command outcome after timeout/network interruption during dispatch",
        );
        return {
          outcome: "uncertain",
          mapping,
          message: `The request timed out or lost connection while sending the command to **${mapping.serverName}**. It may or may not have executed; inspect \`/console logs\` before repeating.`,
        };
      }

      if (error instanceof PterodactylServerError && error.statusCode === 502) {
        return {
          outcome: "incompatible_state",
          mapping,
          message: `Panel reported **${mapping.serverName}** cannot receive commands right now (server offline or daemon unavailable).`,
        };
      }

      throw error;
    } finally {
      this.releaseSlot(mapping.panelConnectionId, serverLockKey, false);
    }
  }

  /**
   * Fetches bounded recent console logs using a short-lived, SSRF-checked Wings WebSocket connection
   * authenticated strictly with the temporary JWT token from `GET /api/client/servers/{server}/websocket`.
   */
  public async fetchRecentLogs(params: {
    guildId: string;
    actorId: string;
    mappingId: string;
    lines?: number;
    signal?: AbortSignal;
  }): Promise<ConsoleLogsResult> {
    const requestedLines = Math.max(1, Math.min(params.lines ?? DEFAULT_CONSOLE_LOG_LINES, 200));
    const mapping = await this.mappingService.getMapping(params.guildId, params.mappingId);

    const activePowerLock = this.powerService.getActiveLock(mapping);
    if (activePowerLock) {
      return {
        outcome: "conflict",
        mapping,
        message: `A **${activePowerLock.signal}** power operation is currently in progress for this server. Wait for it to finish before fetching console logs.`,
      };
    }

    const remainingCooldown = this.checkAndUpdateCooldown(
      `logs:${params.guildId}:${params.actorId}`,
      this.logsCooldownMs,
    );
    if (remainingCooldown !== null) {
      return {
        outcome: "cooldown",
        mapping,
        message: `Please wait ${remainingCooldown}s before fetching console logs again.`,
      };
    }

    const serverLockKey = `logs:${mapping.panelConnectionId}:${mapping.pterodactylServerId}`;
    const lockRejection = this.tryAcquireSlot(mapping.panelConnectionId, serverLockKey, true);
    if (lockRejection) {
      return {
        outcome: "conflict",
        mapping,
        message: lockRejection,
      };
    }

    const abortController = new AbortController();
    this.activeControllers.add(abortController);
    const onCallerAbort = () => abortController.abort(params.signal?.reason);
    if (params.signal) {
      if (params.signal.aborted) {
        abortController.abort(params.signal.reason);
      } else {
        params.signal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }

    let ephemeralToken: string | null = null;
    try {
      const prep = await this.credentialService.executeWithClient(
        params.guildId,
        mapping.panelConnectionId,
        async (client) => {
          const details = await ServerDetailService.getServerWithResources(
            client,
            mapping.pterodactylServerId,
          );
          const { server, resources, resourcesUnavailableReason } = details;

          if (server.isSuspended || resources?.isSuspended) {
            return {
              blocked: {
                outcome: "blocked_lifecycle" as const,
                mapping,
                message: `Server **${server.name}** is suspended.`,
              },
            };
          }
          if (server.isInstalling || server.isTransferring) {
            return {
              blocked: {
                outcome: "blocked_lifecycle" as const,
                mapping,
                message: `Server **${server.name}** is installing or transferring.`,
              },
            };
          }
          if (!resources) {
            return {
              blocked: {
                outcome: "daemon_unavailable" as const,
                mapping,
                message: `Daemon unavailable for **${server.name}** (${resourcesUnavailableReason ?? "unreachable"}).`,
              },
            };
          }
          if (resources.currentState === "offline" || resources.currentState === "stopped") {
            return {
              blocked: {
                outcome: "incompatible_state" as const,
                mapping,
                message: `Server **${server.name}** is offline. Pterodactyl Wings only serves recent console output while the server environment is running.`,
              },
            };
          }
          if (!this.hasPermission(server.permissions, server.isOwner, "websocket.connect")) {
            return {
              blocked: {
                outcome: "insufficient_permissions" as const,
                mapping,
                message:
                  "The connected Pterodactyl API account lacks `websocket.connect` permission for this server.",
              },
            };
          }

          const wsDetails = await client.servers.getWebsocketDetails(mapping.pterodactylServerId);

          const validated = await validateAndResolveWebsocketUrl(wsDetails.socket, {
            allowPrivateNetworks: client.allowPrivateNetworks,
            allowInsecureWs: client.allowPrivateNetworks && client.baseUrl.protocol === "http:",
            panelOrigin: client.baseUrl.origin,
            dnsLookup: this.dnsLookup,
          });

          return {
            socketUrl: validated.url.toString(),
            token: wsDetails.token,
            panelOrigin: client.baseUrl.origin,
          };
        },
      );

      if ("blocked" in prep && prep.blocked) {
        return prep.blocked;
      }

      ephemeralToken = prep.token!;
      const rawCapture = await this.collectWingsLogsOnce({
        socketUrl: prep.socketUrl!,
        token: ephemeralToken,
        panelOrigin: prep.panelOrigin!,
        signal: abortController.signal,
      });

      const formatted = formatConsoleLogOutput({
        rawChunks: rawCapture.chunks,
        requestedLines,
        serverIdentifier: mapping.pterodactylServerId,
        truncatedUpstream: rawCapture.truncated,
        extraSecrets: [ephemeralToken],
      });

      domainEvents.emitServerActivity(params.guildId, mapping.id, new Date());

      if (formatted.lineCount === 0) {
        return {
          outcome: "empty",
          mapping,
          logs: formatted,
          message: `No recent console output was returned by Wings for **${mapping.serverName}**.`,
        };
      }

      return {
        outcome: "retrieved",
        mapping,
        logs: formatted,
        message: `Retrieved ${formatted.lineCount} sanitized recent console line(s) for **${mapping.serverName}**.`,
      };
    } catch (error) {
      if (error instanceof PterodactylUrlError) {
        return {
          outcome: "ws_error",
          mapping,
          message: `Blocked unsafe WebSocket endpoint for **${mapping.serverName}**: ${error.message}`,
        };
      }
      if (error instanceof PterodactylError) {
        throw error;
      }
      const rawMsg = error instanceof Error ? error.message : "WebSocket console retrieval failed.";
      const sanitizedMsg = ephemeralToken
        ? rawMsg.split(ephemeralToken).join("[REDACTED]")
        : rawMsg;
      return {
        outcome: "ws_error",
        mapping,
        message: sanitizedMsg,
      };
    } finally {
      if (params.signal) {
        params.signal.removeEventListener("abort", onCallerAbort);
      }
      this.activeControllers.delete(abortController);
      this.releaseSlot(mapping.panelConnectionId, serverLockKey, true);
    }
  }

  private collectWingsLogsOnce(params: {
    socketUrl: string;
    token: string;
    panelOrigin: string;
    signal: AbortSignal;
  }): Promise<{ chunks: string[]; truncated: boolean }> {
    return new Promise((resolve, reject) => {
      if (params.signal.aborted) {
        reject(new Error("Log retrieval cancelled."));
        return;
      }

      let ws: MinimalWebsocket;
      try {
        ws = this.websocketFactory(params.socketUrl, {
          headers: { Origin: params.panelOrigin },
        });
      } catch {
        reject(new Error("Failed opening WebSocket connection to Wings daemon."));
        return;
      }

      let settled = false;
      let authenticated = false;
      let receivedBytes = 0;
      let truncated = false;
      const chunks: string[] = [];

      let totalTimer: NodeJS.Timeout | null = null;
      let connectTimer: NodeJS.Timeout | null = null;
      let settleTimer: NodeJS.Timeout | null = null;

      const cleanup = () => {
        if (totalTimer) clearTimeout(totalTimer);
        if (connectTimer) clearTimeout(connectTimer);
        if (settleTimer) clearTimeout(settleTimer);
        params.signal.removeEventListener("abort", onAbort);
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          if (ws.readyState === 0 || ws.readyState === 1) {
            ws.close(1000, "Done");
          }
        } catch {
          // Ignore close cleanup errors
        }
      };

      const finishResolve = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ chunks, truncated });
      };

      const finishReject = (message: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        const scrubbed = message.split(params.token).join("[REDACTED]");
        reject(new Error(scrubbed));
      };

      const resetIdleSettle = (delayMs: number) => {
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(() => {
          finishResolve();
        }, delayMs);
        settleTimer.unref?.();
      };

      const onAbort = () => finishReject("Console log retrieval cancelled or aborted.");
      params.signal.addEventListener("abort", onAbort, { once: true });

      connectTimer = setTimeout(() => {
        if (!authenticated) {
          finishReject("Timed out connecting or authenticating with Wings WebSocket.");
        }
      }, this.wsConnectTimeoutMs);
      connectTimer.unref?.();

      totalTimer = setTimeout(() => {
        if (chunks.length > 0) {
          truncated = true;
          finishResolve();
        } else {
          finishReject("Timed out waiting for recent console logs from Wings.");
        }
      }, this.wsTotalTimeoutMs);
      totalTimer.unref?.();

      ws.onopen = () => {
        if (settled) return;
        try {
          // Authenticate immediately using temporary JWT (never send panel API key)
          ws.send(JSON.stringify({ event: "auth", args: [params.token] }));
        } catch {
          finishReject("Failed sending authentication frame to Wings.");
        }
      };

      ws.onmessage = (event) => {
        if (settled) return;
        const rawData = typeof event.data === "string" ? event.data : String(event.data ?? "");
        const frameBytes = Buffer.byteLength(rawData, "utf8");
        if (frameBytes > this.maxFrameBytes) {
          truncated = true;
          if (chunks.length > 0) {
            finishResolve();
          } else {
            finishReject("Wings returned an oversized WebSocket frame exceeding safety bounds.");
          }
          return;
        }

        let parsed: { event?: unknown; args?: unknown };
        try {
          parsed = JSON.parse(rawData) as { event?: unknown; args?: unknown };
        } catch {
          finishReject("Received malformed non-JSON frame from Wings WebSocket.");
          return;
        }

        const eventName = typeof parsed.event === "string" ? parsed.event : "";
        const args = Array.isArray(parsed.args) ? parsed.args : [];

        if (eventName === "auth success") {
          authenticated = true;
          if (connectTimer) {
            clearTimeout(connectTimer);
            connectTimer = null;
          }
          try {
            // Request bounded recent logs once; do NOT stay subscribed permanently
            ws.send(JSON.stringify({ event: "send logs", args: [null] }));
            resetIdleSettle(this.wsEmptyWaitMs);
          } catch {
            finishReject("Failed requesting recent console logs after authentication.");
          }
          return;
        }

        if (
          eventName === "jwt error" ||
          eventName === "token expired" ||
          eventName === "token expiring"
        ) {
          finishReject("Wings rejected or expired temporary WebSocket authentication token.");
          return;
        }

        if (eventName === "daemon error") {
          const detail = typeof args[0] === "string" ? args[0].slice(0, 120) : "Daemon error";
          finishReject(`Wings daemon reported an error while retrieving logs: ${detail}`);
          return;
        }

        if (eventName === "console output" && authenticated) {
          const text = args.filter((item): item is string => typeof item === "string").join("\n");
          if (text.length > 0) {
            const addedBytes = Buffer.byteLength(text, "utf8");
            if (receivedBytes + addedBytes > this.maxTotalWsBytes) {
              const remaining = Math.max(0, this.maxTotalWsBytes - receivedBytes);
              if (remaining > 0) {
                chunks.push(Buffer.from(text, "utf8").subarray(0, remaining).toString("utf8"));
              }
              truncated = true;
              finishResolve();
              return;
            }
            receivedBytes += addedBytes;
            chunks.push(text);
          }
          resetIdleSettle(this.wsIdleSettleMs);
        }
      };

      ws.onerror = () => {
        if (!settled) {
          finishReject("WebSocket transport error while communicating with Wings.");
        }
      };

      ws.onclose = (ev) => {
        if (settled) return;
        if (authenticated && chunks.length > 0) {
          finishResolve();
        } else if (!authenticated) {
          finishReject(
            `Wings closed WebSocket before authentication completed (code ${ev?.code ?? 1006}).`,
          );
        } else {
          finishResolve();
        }
      };
    });
  }
}

export const sharedConsoleService = new ConsoleService();
