import {
  AttachmentBuilder,
  EmbedBuilder,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
} from "discord.js";
import { isDatabaseConnected } from "../database/index.js";
import {
  AuthorizationService,
  extractAuthorizationContext,
  sharedAuthService,
} from "./authorizationService.js";
import { AuditPersistenceError, AuditService, sharedAuditService } from "./auditService.js";
import { PERMISSION_ACTIONS } from "./permissions/types.js";
import { ServerMappingService, type ServerMappingWithPanel } from "./serverMappingService.js";
import { ConsoleService, sharedConsoleService } from "./consoleService.js";
import { DEFAULT_CONSOLE_LOG_LINES, MAX_CONSOLE_LOG_LINES } from "./consoleFormatting.js";
import { validateConsoleCommand } from "./pterodactyl/types/index.js";
import {
  PterodactylAuthError,
  PterodactylForbiddenError,
  PterodactylRateLimitError,
  PterodactylTimeoutError,
  PterodactylValidationError,
} from "./pterodactyl/errors/index.js";
import { createErrorPayload, safeDefer, safeReply } from "../interactions/responses.js";

function sanitizeDisplay(value: string, maxLen = 80): string {
  const cleaned = value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[@`*_~|>]/g, "")
    .trim();
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 3)}...`;
}

export interface ConsoleWorkflowServiceOptions {
  authService?: AuthorizationService;
  auditService?: AuditService;
  mappingService?: ServerMappingService;
  consoleService?: ConsoleService;
}

const MAX_SEEN_INTERACTIONS = 1000;

/**
 * Orchestrates Discord `/console command` and `/console logs` workflows with
 * strict ephemeral responses, duplicate-interaction guards, RBAC revalidation,
 * command/log redaction, and two-phase persistent auditing.
 */
export class ConsoleWorkflowService {
  private readonly authService: AuthorizationService;
  private readonly auditService: AuditService;
  private readonly mappingService: ServerMappingService;
  private readonly consoleService: ConsoleService;
  private readonly seenInteractions = new Set<string>();

  constructor(options?: ConsoleWorkflowServiceOptions) {
    this.authService = options?.authService ?? sharedAuthService;
    this.auditService = options?.auditService ?? sharedAuditService;
    this.mappingService = options?.mappingService ?? new ServerMappingService();
    this.consoleService = options?.consoleService ?? sharedConsoleService;
  }

  private trackInteraction(interactionId: string): boolean {
    if (this.seenInteractions.has(interactionId)) {
      return false;
    }
    if (this.seenInteractions.size >= MAX_SEEN_INTERACTIONS) {
      const oldest = this.seenInteractions.values().next().value;
      if (oldest) this.seenInteractions.delete(oldest);
    }
    this.seenInteractions.add(interactionId);
    return true;
  }

  private async auditUnauthorized(
    interaction: ChatInputCommandInteraction,
    action: string,
    serverMappingId?: string | null,
    reason?: string,
  ): Promise<void> {
    if (!interaction.guildId) return;
    await this.auditService
      .recordEvent({
        guildId: interaction.guildId,
        actorId: interaction.user.id,
        action: "authorization.denied",
        outcome: "REJECTED",
        targetServerId: serverMappingId ?? null,
        failureReason: reason ?? `Denied ${action}`,
        metadata: { requestedAction: action, source: "console" },
      })
      .catch(() => {});
  }

  private async resolveAuthorizedMapping(
    interaction: ChatInputCommandInteraction,
    serverInput: string,
    requiredAction:
      typeof PERMISSION_ACTIONS.CONSOLE_COMMAND | typeof PERMISSION_ACTIONS.CONSOLE_LOGS,
  ): Promise<ServerMappingWithPanel | null> {
    const context = extractAuthorizationContext(interaction);
    if (!interaction.guildId || !context) {
      await safeReply(
        interaction,
        createErrorPayload("Console commands can only be run inside a Discord server."),
      );
      return null;
    }

    const mapping = await this.mappingService.resolveMapping(interaction.guildId, serverInput);
    if (!mapping) {
      await safeReply(
        interaction,
        createErrorPayload(
          `No linked server matching "${sanitizeDisplay(serverInput, 60)}" was found in this Discord server.`,
        ),
      );
      return null;
    }

    const viewDecision = await this.authService.authorize(
      { ...context, serverMappingId: mapping.id },
      PERMISSION_ACTIONS.SERVER_VIEW,
    );
    const opDecision = await this.authService.authorize(
      { ...context, serverMappingId: mapping.id },
      requiredAction,
    );

    if (!viewDecision.allowed || !opDecision.allowed) {
      await this.auditUnauthorized(
        interaction,
        requiredAction,
        mapping.id,
        opDecision.allowed ? viewDecision.reason : opDecision.reason,
      );
      await safeReply(
        interaction,
        createErrorPayload(
          `Permission Denied: You are not authorized to run \`${requiredAction}\` on this server.`,
        ),
      );
      return null;
    }

    return mapping;
  }

  public async handleCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const context = extractAuthorizationContext(interaction);
    if (!interaction.guildId || !context) {
      await safeReply(
        interaction,
        createErrorPayload("Console commands can only be run inside a Discord server."),
      );
      return;
    }
    if (!isDatabaseConnected()) {
      await safeReply(
        interaction,
        createErrorPayload(
          "Database Unavailable: Console operations require database connectivity.",
        ),
      );
      return;
    }
    if (!this.trackInteraction(interaction.id)) {
      await safeReply(
        interaction,
        createErrorPayload("Duplicate console interaction submission rejected."),
      );
      return;
    }

    await safeDefer(interaction, { ephemeral: true });

    const serverInput = interaction.options.getString("server", true);
    const rawCommand = interaction.options.getString("command", true);

    const mapping = await this.resolveAuthorizedMapping(
      interaction,
      serverInput,
      PERMISSION_ACTIONS.CONSOLE_COMMAND,
    );
    if (!mapping) return;

    // Validate command syntax/length strictly before creating audit intent or touching the panel
    let validCommand: string;
    try {
      validCommand = validateConsoleCommand(rawCommand);
    } catch (error) {
      await safeReply(
        interaction,
        createErrorPayload(
          error instanceof PterodactylValidationError
            ? error.message
            : "Invalid console command format.",
        ),
      );
      return;
    }

    // Never persist raw console command strings in audit logs or metadata
    let intentId: string;
    try {
      const intent = await this.auditService.recordPendingIntent({
        guildId: interaction.guildId,
        actorId: interaction.user.id,
        action: "console.command",
        targetPanelId: mapping.panelConnectionId,
        targetServerId: mapping.id,
        targetName: mapping.serverName,
        correlationId: interaction.id,
        metadata: { scope: "server" },
      });
      intentId = intent.id;
    } catch (error) {
      if (error instanceof AuditPersistenceError) {
        await safeReply(interaction, createErrorPayload(error.userMessage));
        return;
      }
      await safeReply(
        interaction,
        createErrorPayload("Unable to initialize audit record for console command; aborted."),
      );
      return;
    }

    try {
      const result = await this.consoleService.executeConsoleCommand({
        guildId: interaction.guildId,
        actorId: interaction.user.id,
        mappingId: mapping.id,
        command: validCommand,
      });

      const auditOutcome =
        result.outcome === "accepted"
          ? "ACCEPTED"
          : result.outcome === "uncertain"
            ? "UNCERTAIN"
            : result.outcome === "daemon_unavailable"
              ? "FAILED"
              : "REJECTED";

      await this.auditService
        .finalizeOutcome(intentId, interaction.guildId, {
          outcome: auditOutcome,
          failureReason: result.outcome === "accepted" ? null : result.outcome,
          metadata: { consoleOutcome: result.outcome },
        })
        .catch(() => {});

      const color =
        result.outcome === "accepted"
          ? 0x22c55e
          : result.outcome === "uncertain"
            ? 0xf59e0b
            : 0xef4444;

      const embed = new EmbedBuilder()
        .setTitle(
          result.outcome === "accepted"
            ? `Console Command Accepted — ${sanitizeDisplay(mapping.serverName, 60)}`
            : result.outcome === "uncertain"
              ? `Console Command Uncertain — ${sanitizeDisplay(mapping.serverName, 60)}`
              : `Console Command Not Dispatched — ${sanitizeDisplay(mapping.serverName, 60)}`,
        )
        .setColor(color)
        .setDescription(result.message)
        .addFields(
          { name: "Panel", value: sanitizeDisplay(mapping.panelName, 60), inline: true },
          { name: "Outcome", value: result.outcome, inline: true },
        )
        .setTimestamp();

      await safeReply(interaction, { embeds: [embed], ephemeral: true });
    } catch (error) {
      const safeReason =
        error instanceof PterodactylAuthError
          ? "Invalid or revoked panel API credentials."
          : error instanceof PterodactylForbiddenError
            ? "Panel API account lacks console permission for this server."
            : error instanceof PterodactylRateLimitError
              ? "Pterodactyl panel rate limit exceeded. Please try again later."
              : error instanceof PterodactylTimeoutError
                ? "Timed out communicating with the Pterodactyl panel."
                : "Failed dispatching console command due to panel or daemon error.";

      await this.auditService
        .finalizeOutcome(intentId, interaction.guildId, {
          outcome: "FAILED",
          failureReason: error instanceof Error ? error.name : "ConsoleCommandFailed",
        })
        .catch(() => {});

      await safeReply(interaction, createErrorPayload(safeReason));
    }
  }

  public async handleLogs(interaction: ChatInputCommandInteraction): Promise<void> {
    const context = extractAuthorizationContext(interaction);
    if (!interaction.guildId || !context) {
      await safeReply(
        interaction,
        createErrorPayload("Console commands can only be run inside a Discord server."),
      );
      return;
    }
    if (!isDatabaseConnected()) {
      await safeReply(
        interaction,
        createErrorPayload(
          "Database Unavailable: Console operations require database connectivity.",
        ),
      );
      return;
    }
    if (!this.trackInteraction(interaction.id)) {
      await safeReply(interaction, createErrorPayload("Duplicate console request rejected."));
      return;
    }

    await safeDefer(interaction, { ephemeral: true });

    const serverInput = interaction.options.getString("server", true);
    const requestedLinesRaw = interaction.options.getInteger("lines");
    const requestedLines = Math.max(
      1,
      Math.min(requestedLinesRaw ?? DEFAULT_CONSOLE_LOG_LINES, MAX_CONSOLE_LOG_LINES),
    );

    const mapping = await this.resolveAuthorizedMapping(
      interaction,
      serverInput,
      PERMISSION_ACTIONS.CONSOLE_LOGS,
    );
    if (!mapping) return;

    let intentId: string;
    try {
      const intent = await this.auditService.recordPendingIntent({
        guildId: interaction.guildId,
        actorId: interaction.user.id,
        action: "console.logs",
        targetPanelId: mapping.panelConnectionId,
        targetServerId: mapping.id,
        targetName: mapping.serverName,
        correlationId: interaction.id,
        metadata: { scope: "server", lineCount: requestedLines },
      });
      intentId = intent.id;
    } catch (error) {
      if (error instanceof AuditPersistenceError) {
        await safeReply(interaction, createErrorPayload(error.userMessage));
        return;
      }
      await safeReply(
        interaction,
        createErrorPayload("Unable to initialize audit record for console logs; aborted."),
      );
      return;
    }

    try {
      const result = await this.consoleService.fetchRecentLogs({
        guildId: interaction.guildId,
        actorId: interaction.user.id,
        mappingId: mapping.id,
        lines: requestedLines,
      });

      const auditOutcome =
        result.outcome === "retrieved" || result.outcome === "empty"
          ? "CONFIRMED"
          : result.outcome === "daemon_unavailable" || result.outcome === "ws_error"
            ? "FAILED"
            : "REJECTED";

      await this.auditService
        .finalizeOutcome(intentId, interaction.guildId, {
          outcome: auditOutcome,
          failureReason: auditOutcome === "CONFIRMED" ? null : result.outcome,
          metadata: {
            consoleOutcome: result.outcome,
            lineCount: result.logs?.lineCount ?? 0,
            truncated: Boolean(result.logs?.truncated),
            attachmentUsed: Boolean(result.logs?.useAttachment),
            bytesReturned: result.logs?.bytesReturned ?? 0,
          },
        })
        .catch(() => {});

      if (result.outcome !== "retrieved" || !result.logs) {
        const isInfo = result.outcome === "empty";
        const embed = new EmbedBuilder()
          .setTitle(`Recent Console Logs — ${sanitizeDisplay(mapping.serverName, 60)}`)
          .setColor(isInfo ? 0x64748b : 0xef4444)
          .setDescription(result.message)
          .setTimestamp();
        await safeReply(interaction, { embeds: [embed], ephemeral: true });
        return;
      }

      const logs = result.logs;
      const truncatedNote = logs.truncated
        ? `\n*(Output truncated cleanly to the latest ${logs.lineCount} lines / byte cap.)*`
        : "";
      const disclaimer =
        "\n*Note: Known credential formats are redacted automatically; verify secrets are not logged by game plugins.*";

      if (logs.useAttachment && logs.attachmentBuffer && logs.attachmentFilename) {
        const attachment = new AttachmentBuilder(logs.attachmentBuffer, {
          name: logs.attachmentFilename,
        });
        await safeReply(interaction, {
          content: `📄 **Recent Console Output — ${sanitizeDisplay(mapping.serverName, 60)}** (${logs.lineCount} lines attached)${truncatedNote}${disclaimer}`,
          files: [attachment],
          allowedMentions: { parse: [] },
          ephemeral: true,
        });
        return;
      }

      await safeReply(interaction, {
        content: `🖥️ **Recent Console Output — ${sanitizeDisplay(mapping.serverName, 60)}** (${logs.lineCount} line(s))${truncatedNote}\n${logs.inlineContent}${disclaimer}`,
        allowedMentions: { parse: [] },
        ephemeral: true,
      });
    } catch (error) {
      const safeReason =
        error instanceof PterodactylAuthError
          ? "Invalid or revoked panel API credentials."
          : error instanceof PterodactylForbiddenError
            ? "Panel API account lacks WebSocket log access for this server."
            : error instanceof PterodactylRateLimitError
              ? "Pterodactyl panel rate limit exceeded. Please try again later."
              : error instanceof PterodactylTimeoutError
                ? "Timed out communicating with the Pterodactyl panel."
                : "Failed retrieving recent console logs.";

      await this.auditService
        .finalizeOutcome(intentId, interaction.guildId, {
          outcome: "FAILED",
          failureReason: error instanceof Error ? error.name : "ConsoleLogsFailed",
        })
        .catch(() => {});

      await safeReply(interaction, createErrorPayload(safeReason));
    }
  }

  public async handleAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    const context = extractAuthorizationContext(interaction);
    if (!interaction.guildId || !context || !isDatabaseConnected()) {
      await interaction.respond([]);
      return;
    }

    const subcommand = interaction.options.getSubcommand(false);
    const requiredAction =
      subcommand === "logs" ? PERMISSION_ACTIONS.CONSOLE_LOGS : PERMISSION_ACTIONS.CONSOLE_COMMAND;

    const focused = interaction.options.getFocused(true);
    if (focused.name !== "server") {
      await interaction.respond([]);
      return;
    }

    const mappings = await this.mappingService.searchMappings(
      interaction.guildId,
      String(focused.value ?? ""),
    );
    const viewFilter = await this.authService.filterAuthorizedServerIds(
      context,
      PERMISSION_ACTIONS.SERVER_VIEW,
      mappings.map((m) => m.id),
    );
    const opFilter = await this.authService.filterAuthorizedServerIds(
      context,
      requiredAction,
      mappings.map((m) => m.id),
    );

    const choices = mappings
      .filter(
        (m) => viewFilter.authorizedServerIds.has(m.id) && opFilter.authorizedServerIds.has(m.id),
      )
      .slice(0, 25)
      .map((m) => ({
        name: sanitizeDisplay(`${m.serverName} [${m.pterodactylServerId}] (${m.panelName})`, 100),
        value: m.id,
      }));

    await interaction.respond(choices);
  }
}

export const consoleWorkflowService = new ConsoleWorkflowService();
