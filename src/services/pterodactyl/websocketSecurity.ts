import dns from "node:dns/promises";
import net from "node:net";
import { PterodactylUrlError } from "./errors/index.js";
import { isBlockedHost } from "./security.js";

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export interface WebsocketValidationOptions {
  allowPrivateNetworks?: boolean;
  /** Allows ws:// ONLY when explicitly opted into alongside private/local networks */
  allowInsecureWs?: boolean;
  panelOrigin?: string;
  dnsLookup?: DnsLookupFn;
}

const defaultDnsLookup: DnsLookupFn = (hostname: string) => dns.lookup(hostname, { all: true });

/**
 * Validates and normalizes an upstream Wings WebSocket URL returned by Pterodactyl Panel
 * (`GET /api/client/servers/{server}/websocket`).
 *
 * Security checks:
 * - Rejects control characters, CRLF, and embedded credentials.
 * - Accepts only `wss:` by default (`ws:` permitted only when `allowPrivateNetworks` AND `allowInsecureWs`).
 * - Blocks cloud metadata, link-local, unspecified, IPv4-mapped IPv6, and private-network hosts (unless opted in).
 * - Resolves DNS records before connection and rejects if any resolved address is blocked (DNS rebinding mitigation).
 */
export async function validateAndResolveWebsocketUrl(
  rawSocketUrl: string,
  options?: WebsocketValidationOptions,
): Promise<{ url: URL; resolvedIps: string[] }> {
  if (!rawSocketUrl || typeof rawSocketUrl !== "string") {
    throw new PterodactylUrlError("Upstream WebSocket URL must be a non-empty string.");
  }

  if (/[\r\n\0\t]/.test(rawSocketUrl)) {
    throw new PterodactylUrlError("Upstream WebSocket URL contains invalid control characters.");
  }

  let parsed: URL;
  try {
    parsed = new URL(rawSocketUrl.trim());
  } catch {
    throw new PterodactylUrlError("Upstream WebSocket URL has an invalid format.");
  }

  if (parsed.username || parsed.password) {
    throw new PterodactylUrlError("Upstream WebSocket URL must not embed credentials.");
  }

  const allowWs = options?.allowPrivateNetworks === true && options?.allowInsecureWs === true;
  if (parsed.protocol !== "wss:" && !(allowWs && parsed.protocol === "ws:")) {
    throw new PterodactylUrlError(
      `Unsupported WebSocket protocol "${parsed.protocol}". Secure WebSocket (wss://) is required.`,
    );
  }

  if (!parsed.hostname) {
    throw new PterodactylUrlError("Upstream WebSocket URL must include a valid hostname.");
  }

  if (isBlockedHost(parsed.hostname, { allowPrivateNetworks: options?.allowPrivateNetworks })) {
    throw new PterodactylUrlError(
      `Upstream WebSocket host "${parsed.hostname}" is blocked by network SSRF policy.`,
    );
  }

  const cleanHost = parsed.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(cleanHost) !== 0) {
    return { url: parsed, resolvedIps: [cleanHost] };
  }

  // Resolve DNS prior to WebSocket connection to detect DNS records pointing at blocked internal/metadata ranges.
  // Residual limit: Node's built-in WebSocket resolves DNS independently on socket dial; host firewall egress rules remain recommended.
  const lookup = options?.dnsLookup ?? defaultDnsLookup;
  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookup(cleanHost);
  } catch {
    throw new PterodactylUrlError(
      `Failed to resolve upstream WebSocket host "${cleanHost}" safely.`,
    );
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new PterodactylUrlError(
      `Upstream WebSocket host "${cleanHost}" did not resolve to any valid network address.`,
    );
  }

  const resolvedIps: string[] = [];
  for (const record of records) {
    if (
      !record?.address ||
      isBlockedHost(record.address, { allowPrivateNetworks: options?.allowPrivateNetworks })
    ) {
      throw new PterodactylUrlError(
        `Upstream WebSocket host "${cleanHost}" resolved to a blocked network address.`,
      );
    }
    resolvedIps.push(record.address);
  }

  return { url: parsed, resolvedIps };
}
