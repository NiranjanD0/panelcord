export const DEFAULT_CONSOLE_LOG_LINES = 50;
export const MAX_CONSOLE_LOG_LINES = 200;
export const MAX_CONSOLE_RAW_BYTES = 256 * 1024;
export const MAX_CONSOLE_OUTPUT_BYTES = 64 * 1024;
export const MAX_INLINE_CONSOLE_CHARS = 1600;

const ANSI_ESCAPE_REGEX =
  // eslint-disable-next-line no-control-regex
  /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))|\x9B[0-?]*[ -/]*[@-~]/g;

// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_REGEX = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

/**
 * Redacts known secret/credential formats plus caller-supplied runtime secrets (e.g. WebSocket JWTs)
 * from console lines. Note: arbitrary application-specific secrets inside game/plugin logs cannot be
 * exhaustively detected by pattern matching alone.
 */
export function redactConsoleSecrets(
  input: string,
  extraSecrets?: readonly (string | undefined | null)[],
): string {
  let out = input;

  if (extraSecrets) {
    for (const secret of extraSecrets) {
      if (secret && secret.length >= 6) {
        out = out.split(secret).join("[REDACTED]");
      }
    }
  }

  // Pterodactyl API keys (Client & Application)
  out = out.replace(/\bptl[ca]_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_PTERO_KEY]");
  // HTTP Bearer / JWT tokens
  out = out.replace(
    /\bBearer\s+[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\b/gi,
    "Bearer [REDACTED_JWT]",
  );
  out = out.replace(
    /\beyJ[A-Za-z0-9\-_]{8,}\.[A-Za-z0-9\-_]{8,}\.[A-Za-z0-9\-_]{8,}\b/g,
    "[REDACTED_JWT]",
  );
  // Embedded URL credentials (https://user:pass@host)
  out = out.replace(/(wss?:\/\/|https?:\/\/)([^:@\s]+):([^@\s]+)@/gi, "$1[REDACTED]:[REDACTED]@");
  // Common env/config secret assignments
  out = out.replace(
    /\b(DISCORD_TOKEN|PANELCORD_ENCRYPTION_KEY|DATABASE_URL|API_KEY|SECRET_KEY|PASSWORD|AUTH_TOKEN)\s*([=:])\s*([^\s'"]+|"[^"]*"|'[^']*')/gi,
    "$1$2[REDACTED]",
  );

  return out;
}

/**
 * Neutralizes Discord mentions and triple-backtick code-block breakouts in inline log output.
 */
export function sanitizeDiscordConsoleText(input: string, neutraliseCodeBlocks: boolean): string {
  let out = input
    .replace(/@everyone/gi, "@\u200beveryone")
    .replace(/@here/gi, "@\u200bhere")
    .replace(/<@([!&]?\d+)>/g, "<@\u200b$1>")
    .replace(/<#(\d+)>/g, "<#\u200b$1>");

  if (neutraliseCodeBlocks) {
    out = out.replace(/`/g, "'\u200b");
  }

  return out;
}

export function sanitizeConsoleLine(
  rawLine: string,
  options?: { extraSecrets?: readonly (string | undefined | null)[] },
): string {
  const withoutAnsi = rawLine.replace(ANSI_ESCAPE_REGEX, "");
  const normalized = withoutAnsi.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const withoutControl = normalized.replace(UNSAFE_CONTROL_REGEX, "");
  return redactConsoleSecrets(withoutControl, options?.extraSecrets);
}

export interface FormattedConsoleLogs {
  readonly lineCount: number;
  readonly totalLinesObserved: number;
  readonly truncated: boolean;
  readonly useAttachment: boolean;
  readonly inlineContent: string;
  readonly attachmentBuffer: Buffer | null;
  readonly attachmentFilename: string | null;
  readonly bytesReturned: number;
}

/**
 * Takes raw log chunks from Wings WebSocket, strips ANSI/control characters, redacts
 * common secret patterns, tail-bounds to `requestedLines` (max 200) and `MAX_CONSOLE_OUTPUT_BYTES`,
 * and picks either an inline safe Discord code block or an in-memory `.txt` Buffer attachment.
 */
export function formatConsoleLogOutput(params: {
  rawChunks: readonly string[];
  requestedLines?: number;
  serverIdentifier: string;
  truncatedUpstream?: boolean;
  extraSecrets?: readonly (string | undefined | null)[];
}): FormattedConsoleLogs {
  const requestedLines = Math.max(
    1,
    Math.min(params.requestedLines ?? DEFAULT_CONSOLE_LOG_LINES, MAX_CONSOLE_LOG_LINES),
  );

  // Split chunks cleanly into individual cleaned lines
  const allLines: string[] = [];
  for (const chunk of params.rawChunks) {
    const clean = sanitizeConsoleLine(chunk, { extraSecrets: params.extraSecrets });
    const parts = clean.split("\n");
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      // Drop trailing empty string left by trailing \n only
      if (i === parts.length - 1 && part.length === 0) {
        continue;
      }
      allLines.push(part);
    }
  }

  let truncated = Boolean(params.truncatedUpstream);
  let selectedLines = allLines;
  if (selectedLines.length > requestedLines) {
    selectedLines = selectedLines.slice(-requestedLines);
    truncated = true;
  }

  // Enforce strict output byte cap starting from most recent lines
  const byteBoundedLines: string[] = [];
  let runningBytes = 0;
  for (let i = selectedLines.length - 1; i >= 0; i--) {
    const line = selectedLines[i]!;
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    if (runningBytes + lineBytes > MAX_CONSOLE_OUTPUT_BYTES) {
      if (byteBoundedLines.length === 0) {
        byteBoundedLines.unshift(line.slice(-(MAX_CONSOLE_OUTPUT_BYTES - 32)));
      }
      truncated = true;
      break;
    }
    byteBoundedLines.unshift(line);
    runningBytes += lineBytes;
  }

  const joinedForAttachment = sanitizeDiscordConsoleText(byteBoundedLines.join("\n"), false);
  const inlineSafe = sanitizeDiscordConsoleText(byteBoundedLines.join("\n"), true);

  if (byteBoundedLines.length === 0) {
    return {
      lineCount: 0,
      totalLinesObserved: allLines.length,
      truncated,
      useAttachment: false,
      inlineContent: "",
      attachmentBuffer: null,
      attachmentFilename: null,
      bytesReturned: 0,
    };
  }

  if (inlineSafe.length <= MAX_INLINE_CONSOLE_CHARS) {
    return {
      lineCount: byteBoundedLines.length,
      totalLinesObserved: allLines.length,
      truncated,
      useAttachment: false,
      inlineContent: `\`\`\`text\n${inlineSafe}\n\`\`\``,
      attachmentBuffer: null,
      attachmentFilename: null,
      bytesReturned: Buffer.byteLength(inlineSafe, "utf8"),
    };
  }

  const safeId = params.serverIdentifier.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "server";
  const header = truncated
    ? `[PanelCord] Truncated recent console output (${byteBoundedLines.length} lines shown)\n\n`
    : `[PanelCord] Recent console output (${byteBoundedLines.length} lines)\n\n`;
  const attachmentText = `${header}${joinedForAttachment}`;
  const buffer = Buffer.from(attachmentText, "utf8");

  return {
    lineCount: byteBoundedLines.length,
    totalLinesObserved: allLines.length,
    truncated,
    useAttachment: true,
    inlineContent: "",
    attachmentBuffer: buffer,
    attachmentFilename: `console-logs-${safeId}.txt`,
    bytesReturned: buffer.byteLength,
  };
}
