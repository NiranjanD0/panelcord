import { PanelCredentialService } from "./pterodactyl/panelCredentialService.js";
import { ServerDetailService } from "./pterodactyl/serverDetailService.js";
import { validatePowerSignal } from "./pterodactyl/endpoints/servers.js";
import { ServerMappingService, type ServerMappingWithPanel } from "./serverMappingService.js";
import type {
  NormalizedServer,
  NormalizedServerDetails,
  PowerSignal,
} from "./pterodactyl/types/index.js";
import {
  PterodactylError,
  PterodactylNetworkError,
  PterodactylServerError,
  PterodactylTimeoutError,
  PterodactylValidationError,
} from "./pterodactyl/errors/index.js";
import { logger } from "../utils/logger.js";
import { domainEvents } from "./domainEvents.js";

export interface ActivePowerLockInfo {
  guildId: string;
  mappingId: string;
  signal: PowerSignal;
  startedAt: number;
}

export type PowerActionOutcome =
  | "accepted"
  | "already_in_state"
  | "incompatible_state"
  | "blocked_lifecycle"
  | "daemon_unavailable"
  | "insufficient_permissions"
  | "conflict"
  | "uncertain"
  | "confirmation_required";

export interface PowerActionResult {
  outcome: PowerActionOutcome;
  signal: PowerSignal;
  mapping: ServerMappingWithPanel;
  previousState?: string;
  conflictingSignal?: PowerSignal;
  message: string;
}

export interface ServerInspectionResult {
  mapping: ServerMappingWithPanel;
  details: NormalizedServerDetails;
  observedAt: Date;
}

export interface ServerPowerServiceOptions {
  credentialService?: PanelCredentialService;
  mappingService?: ServerMappingService;
}

const MAX_ACTIVE_LOCK_ENTRIES = 1000;

const SIGNAL_TO_REQUIRED_PERMISSION: Record<PowerSignal, string> = {
  start: "control.start",
  stop: "control.stop",
  restart: "control.restart",
  kill: "control.stop",
};

/**
 * Coordinates Pterodactyl server inspection and power operations with guild isolation,
 * state eligibility checks, process-local conflict locking, and unambiguous error semantics.
 */
export class ServerPowerService {
  private readonly credentialService: PanelCredentialService;
  private readonly mappingService: ServerMappingService;
  private readonly activeLocks = new Map<string, ActivePowerLockInfo>();

  constructor(options?: ServerPowerServiceOptions) {
    this.credentialService = options?.credentialService ?? new PanelCredentialService();
    this.mappingService = options?.mappingService ?? new ServerMappingService();
  }

  /**
   * Computes lock keys for the underlying server. Locking by both normalized panel origin +
   * server UUID and panelConnectionId + short identifier ensures duplicate mappings referencing
   * the same underlying server cannot execute conflicting operations simultaneously within
   * the current bot process.
   */
  private getServerLockKeys(mapping: ServerMappingWithPanel): string[] {
    const keys: string[] = [
      `conn:${mapping.panelConnectionId}:${mapping.pterodactylServerId.toLowerCase()}`,
    ];

    if (mapping.panelUrl && mapping.pterodactylUuid) {
      try {
        const origin = new URL(mapping.panelUrl).origin.toLowerCase();
        keys.push(`origin:${origin}:${mapping.pterodactylUuid.toLowerCase()}`);
      } catch {
        // Fallback when panelUrl is non-standard in minimal fixtures
      }
    }

    return keys;
  }

  private acquireServerLock(
    mapping: ServerMappingWithPanel,
    signal: PowerSignal,
  ): { acquired: true; keys: string[] } | { acquired: false; conflicting: ActivePowerLockInfo } {
    const keys = this.getServerLockKeys(mapping);

    for (const key of keys) {
      const existing = this.activeLocks.get(key);
      if (existing) {
        return { acquired: false, conflicting: existing };
      }
    }

    if (this.activeLocks.size >= MAX_ACTIVE_LOCK_ENTRIES) {
      const oldestKey = this.activeLocks.keys().next().value;
      if (oldestKey !== undefined) {
        this.activeLocks.delete(oldestKey);
      }
    }

    const lockInfo: ActivePowerLockInfo = {
      guildId: mapping.guildId,
      mappingId: mapping.id,
      signal,
      startedAt: Date.now(),
    };

    for (const key of keys) {
      this.activeLocks.set(key, lockInfo);
    }

    return { acquired: true, keys };
  }

  /**
   * Returns active power lock info if an operation targeting the same server or underlying
   * origin+UUID is currently executing in this process.
   */
  public getActiveLock(mapping: ServerMappingWithPanel): ActivePowerLockInfo | null {
    for (const key of this.getServerLockKeys(mapping)) {
      const existing = this.activeLocks.get(key);
      if (existing) {
        return { ...existing };
      }
    }
    return null;
  }

  private releaseServerLock(keys: string[]): void {
    for (const key of keys) {
      this.activeLocks.delete(key);
    }
  }

  /**
   * Inspects live status, lifecycle flags, and resource utilization for a guild-owned mapping.
   */
  public async inspectServer(guildId: string, mappingId: string): Promise<ServerInspectionResult> {
    const mapping = await this.mappingService.getMapping(guildId, mappingId);

    const details = await this.credentialService.executeWithClient(
      guildId,
      mapping.panelConnectionId,
      (client) => ServerDetailService.getServerWithResources(client, mapping.pterodactylServerId),
    );

    const observedAt = new Date();
    domainEvents.emitServerActivity(guildId, mappingId, observedAt);

    return {
      mapping,
      details,
      observedAt,
    };
  }

  /**
   * Evaluates whether a server is eligible for a kill signal before showing a confirmation prompt,
   * while never dispatching the kill signal itself.
   */
  public async checkKillEligibility(
    guildId: string,
    mappingId: string,
  ): Promise<{
    eligible: boolean;
    mapping: ServerMappingWithPanel;
    result?: PowerActionResult;
    currentState?: string;
  }> {
    const inspection = await this.inspectServer(guildId, mappingId);
    const { mapping, details } = inspection;

    const preCheckBlock = this.evaluatePreCheckEligibility(mapping, details, "kill");
    if (preCheckBlock) {
      return {
        eligible: false,
        mapping,
        result: preCheckBlock,
      };
    }

    return {
      eligible: true,
      mapping,
      currentState: details.resources?.currentState ?? "unknown",
    };
  }

  /**
   * Executes a Pterodactyl server power signal after verifying guild ownership, acquiring
   * a process-local server lock, revalidating server state/permissions, and dispatching
   * a non-retried POST /power request.
   */
  public async executePowerAction(
    guildId: string,
    mappingId: string,
    rawSignal: PowerSignal,
    options?: { confirmedKill?: boolean },
  ): Promise<PowerActionResult> {
    const signal = validatePowerSignal(rawSignal);

    // Revalidate guild ownership & mapping existence before taking any lock
    const mapping = await this.mappingService.getMapping(guildId, mappingId);

    if (signal === "kill" && options?.confirmedKill !== true) {
      return {
        outcome: "confirmation_required",
        signal,
        mapping,
        message: "Forceful termination (kill) requires explicit user confirmation.",
      };
    }

    const lockAttempt = this.acquireServerLock(mapping, signal);
    if (!lockAttempt.acquired) {
      return {
        outcome: "conflict",
        signal,
        mapping,
        conflictingSignal: lockAttempt.conflicting.signal,
        message: `A **${lockAttempt.conflicting.signal}** operation is already in progress for this server. Please wait for it to finish.`,
      };
    }

    const dispatchTracker = { phase: "precheck" as "precheck" | "dispatch" };
    let previousState: string | undefined;

    try {
      return await this.credentialService.executeWithClient(
        guildId,
        mapping.panelConnectionId,
        async (client) => {
          // 1. Pre-check current live state & permissions via idempotent GETs
          const details = await ServerDetailService.getServerWithResources(
            client,
            mapping.pterodactylServerId,
          );

          previousState = details.resources?.currentState;

          const blocked = this.evaluatePreCheckEligibility(mapping, details, signal);
          if (blocked) {
            return blocked;
          }

          // 2. Dispatch non-idempotent power signal (never retried automatically)
          dispatchTracker.phase = "dispatch";
          await client.servers.sendPowerSignal(mapping.pterodactylServerId, signal);

          logger.info(
            {
              guildId,
              mappingId: mapping.id,
              panelConnectionId: mapping.panelConnectionId,
              serverIdentifier: mapping.pterodactylServerId,
              signal,
              previousState: previousState ?? "unknown",
              outcome: "accepted",
            },
            "Pterodactyl power signal accepted",
          );

          const acceptedAt = new Date();
          domainEvents.emitServerActivity(guildId, mapping.id, acceptedAt);
          domainEvents.emitServerPowerAccepted(guildId, mapping.id, signal, acceptedAt);

          return {
            outcome: "accepted",
            signal,
            mapping,
            previousState: previousState ?? "unknown",
            message: this.buildAcceptedMessage(mapping.serverName, signal, previousState),
          };
        },
      );
    } catch (error) {
      // If a timeout or network drop occurred AFTER submitting POST /power, we cannot
      // know whether Pterodactyl received and applied it; report ambiguous outcome clearly
      // and NEVER automatically retry.
      if (
        dispatchTracker.phase === "dispatch" &&
        (error instanceof PterodactylTimeoutError ||
          error instanceof PterodactylNetworkError ||
          (error instanceof PterodactylServerError && error.statusCode === 504))
      ) {
        logger.warn(
          {
            error,
            guildId,
            mappingId: mapping.id,
            serverIdentifier: mapping.pterodactylServerId,
            signal,
            outcome: "uncertain",
          },
          "Ambiguous power request outcome after network/timeout during dispatch",
        );

        return {
          outcome: "uncertain",
          signal,
          mapping,
          previousState,
          message:
            `The **${signal}** request lost connection or timed out while communicating with **${mapping.panelName}**. ` +
            `The panel may still have received and started executing the signal. Please run \`/server status\` before trying again.`,
        };
      }

      if (
        error instanceof PterodactylValidationError ||
        (error instanceof PterodactylError &&
          (error.statusCode === 400 || error.statusCode === 409))
      ) {
        const safeDetail =
          error.message.length > 160 ? `${error.message.slice(0, 159)}…` : error.message;
        // Pterodactyl can return 400/409/422 when server state changed concurrently on the panel
        return {
          outcome: "incompatible_state",
          signal,
          mapping,
          previousState,
          message: `The panel rejected the **${signal}** signal for **${mapping.serverName}**: ${safeDetail}`,
        };
      }

      throw error;
    } finally {
      this.releaseServerLock(lockAttempt.keys);
    }
  }

  private evaluatePreCheckEligibility(
    mapping: ServerMappingWithPanel,
    details: NormalizedServerDetails,
    signal: PowerSignal,
  ): PowerActionResult | null {
    const { server, resources, resourcesUnavailableReason } = details;

    if (server.isSuspended) {
      return {
        outcome: "blocked_lifecycle",
        signal,
        mapping,
        previousState: "suspended",
        message: `Server **${server.name}** is suspended and cannot receive power commands.`,
      };
    }

    if (server.isInstalling) {
      return {
        outcome: "blocked_lifecycle",
        signal,
        mapping,
        previousState: "installing",
        message: `Server **${server.name}** is currently installing and cannot receive power commands yet.`,
      };
    }

    if (server.isTransferring) {
      return {
        outcome: "blocked_lifecycle",
        signal,
        mapping,
        previousState: "transferring",
        message: `Server **${server.name}** is currently transferring nodes and cannot receive power commands.`,
      };
    }

    if (!this.hasServerPowerPermission(server, signal)) {
      return {
        outcome: "insufficient_permissions",
        signal,
        mapping,
        message: `Your configured Pterodactyl API key lacks the required permission (\`${SIGNAL_TO_REQUIRED_PERMISSION[signal]}\`) to **${signal}** server **${server.name}**.`,
      };
    }

    if (!resources) {
      const reason = resourcesUnavailableReason ?? "daemon_unavailable";
      return {
        outcome: "daemon_unavailable",
        signal,
        mapping,
        previousState: reason,
        message: `Unable to verify live state for **${server.name}** because the Wings node daemon is unavailable (${reason}). The **${signal}** command was not sent.`,
      };
    }

    const state = resources.currentState;

    if (state === "unknown" || resources.missingMetrics?.state) {
      return {
        outcome: "incompatible_state",
        signal,
        mapping,
        previousState: "unknown",
        message: `Current power state for **${server.name}** is unknown. Run \`/server status\` before sending a **${signal}** command.`,
      };
    }

    if (signal === "start") {
      if (state === "running") {
        return {
          outcome: "already_in_state",
          signal,
          mapping,
          previousState: state,
          message: `Server **${server.name}** is already running.`,
        };
      }
      if (state === "starting") {
        return {
          outcome: "already_in_state",
          signal,
          mapping,
          previousState: state,
          message: `Server **${server.name}** is already starting.`,
        };
      }
      if (state === "stopping") {
        return {
          outcome: "incompatible_state",
          signal,
          mapping,
          previousState: state,
          message: `Server **${server.name}** is currently stopping. Wait for it to finish stopping before starting it.`,
        };
      }
    }

    if (signal === "stop") {
      if (state === "offline" || state === "stopped") {
        return {
          outcome: "already_in_state",
          signal,
          mapping,
          previousState: state,
          message: `Server **${server.name}** is already offline.`,
        };
      }
      if (state === "stopping") {
        return {
          outcome: "already_in_state",
          signal,
          mapping,
          previousState: state,
          message: `Server **${server.name}** is already stopping.`,
        };
      }
    }

    if (signal === "restart") {
      if (state === "stopping") {
        return {
          outcome: "incompatible_state",
          signal,
          mapping,
          previousState: state,
          message: `Server **${server.name}** is currently stopping. Wait for shutdown to complete before restarting.`,
        };
      }
    }

    if (signal === "kill") {
      if (state === "offline" || state === "stopped") {
        return {
          outcome: "already_in_state",
          signal,
          mapping,
          previousState: state,
          message: `Server **${server.name}** is already offline; forceful termination is not needed.`,
        };
      }
    }

    return null;
  }

  private hasServerPowerPermission(server: NormalizedServer, signal: PowerSignal): boolean {
    if (server.isOwner) {
      return true;
    }
    if (server.permissions.length === 0) {
      // Upstream omitted meta.user_permissions; let Pterodactyl enforce authorization directly
      return true;
    }
    if (server.permissions.includes("*")) {
      return true;
    }
    return server.permissions.includes(SIGNAL_TO_REQUIRED_PERMISSION[signal]);
  }

  private buildAcceptedMessage(
    serverName: string,
    signal: PowerSignal,
    previousState?: string,
  ): string {
    const stateContext = previousState ? ` (previous state: \`${previousState}\`)` : "";
    switch (signal) {
      case "start":
        return `Power **start** request was accepted for **${serverName}**${stateContext}. Startup may take a moment; use \`/server status\` to confirm when it is running.`;
      case "stop":
        return `Graceful **stop** request was accepted for **${serverName}**${stateContext}. Use \`/server status\` to confirm when it reaches offline.`;
      case "restart":
        return `Power **restart** request was accepted for **${serverName}**${stateContext}. Use \`/server status\` to monitor the restart progress.`;
      case "kill":
        return `Forceful **kill** signal was accepted for **${serverName}**${stateContext}. Use \`/server status\` to confirm the server has terminated.`;
    }
  }
}

export const serverPowerService = new ServerPowerService();
