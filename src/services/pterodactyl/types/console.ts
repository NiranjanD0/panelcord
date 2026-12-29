import { PterodactylValidationError } from "../errors/index.js";

export const MAX_CONSOLE_COMMAND_LENGTH = 2000;

export interface PterodactylWebsocketDetails {
  token: string;
  socket: string;
}

export interface PterodactylWebsocketResponse {
  data: PterodactylWebsocketDetails;
}

/**
 * Validates a Pterodactyl game-server console command before transmission to
 * POST /api/client/servers/{server}/command.
 *
 * Preserves valid game-server command syntax while rejecting empty payloads,
 * multiline batches (\r/\n), NUL bytes, ANSI escapes, and ASCII control characters.
 */
export function validateConsoleCommand(rawCommand: string): string {
  if (typeof rawCommand !== "string") {
    throw new PterodactylValidationError("Console command must be a string.");
  }

  // Reject multiline batches and control characters (CR, LF, NUL, TAB, ESC, 0x00-0x1F, 0x7F)
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1F\x7F]/.test(rawCommand)) {
    throw new PterodactylValidationError(
      "Console commands must be single-line and cannot contain control characters or escape sequences.",
    );
  }

  const trimmed = rawCommand.trim();
  if (trimmed.length === 0) {
    throw new PterodactylValidationError("Console command cannot be empty.");
  }

  if (trimmed.length > MAX_CONSOLE_COMMAND_LENGTH) {
    throw new PterodactylValidationError(
      `Console command exceeds maximum length of ${MAX_CONSOLE_COMMAND_LENGTH} characters.`,
    );
  }

  return trimmed;
}
