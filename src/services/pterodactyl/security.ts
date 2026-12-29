import { PterodactylUrlError } from "./errors/index.js";

// Cloud metadata IPs and hostnames that must NEVER be accessed
const BLOCKED_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "169.254.169.254",
  "169.254.170.2",
  "fd00:ec2::254",
]);

/**
 * Checks if an IP or hostname is a cloud metadata, link-local, invalid broadcast,
 * or private/loopback network address.
 *
 * Security Posture:
 * - Cloud metadata (169.254.169.254, metadata.google.internal, fd00:ec2::254, etc.),
 *   link-local (169.254.0.0/16, fe80::/10), and broadcast (0.0.0.0, 255.255.255.255)
 *   are UNCONDITIONALLY blocked at all times.
 * - Private networks (RFC 1918 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, loopback 127.0.0.0/8,
 *   localhost, ::1, and IPv6 unique local fc00::/7) are BLOCKED BY DEFAULT (default-deny)
 *   to protect multi-tenant centrally hosted bots from SSRF attacks against internal services.
 * - Legitimate self-hosted home-lab deployments can opt in to private network access
 *   by explicitly setting `allowPrivateNetworks: true`.
 */
export function isBlockedHost(
  hostname: string,
  options?: { allowPrivateNetworks?: boolean },
): boolean {
  let cleanHost = hostname
    .toLowerCase()
    .trim()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");

  // Unwrap IPv4-mapped IPv6 dotted-quad form (::ffff:127.0.0.1 / ::ffff:169.254.169.254)
  if (cleanHost.startsWith("::ffff:") && cleanHost.includes(".")) {
    cleanHost = cleanHost.slice("::ffff:".length);
  }

  // Unwrap IPv4-mapped IPv6 hex form (::ffff:7f00:1 / ::ffff:a9fe:a9fe)
  const mappedHex = cleanHost.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex && mappedHex[1] && mappedHex[2]) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    cleanHost = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }

  // 1. Direct Cloud Metadata match (NEVER ALLOWED)
  if (BLOCKED_HOSTNAMES.has(cleanHost)) {
    return true;
  }

  // 2. Unspecified / Broadcast / This-network addresses (NEVER ALLOWED)
  if (
    cleanHost === "0.0.0.0" ||
    cleanHost.startsWith("0.") ||
    cleanHost === "::" ||
    cleanHost === "255.255.255.255"
  ) {
    return true;
  }

  // 3. IPv4 Link-Local / Cloud Metadata range (169.254.0.0/16) (NEVER ALLOWED)
  if (cleanHost.startsWith("169.254.")) {
    return true;
  }

  // 4. IPv6 Link-Local (fe80::/10 => fe80..febf) and Multicast (ff00::/8) (NEVER ALLOWED)
  if (/^fe[89ab][0-9a-f]:/.test(cleanHost) || cleanHost.startsWith("ff")) {
    return true;
  }

  // 5. Private networks and loopback: DEFAULT-DENY
  // Only permitted if allowPrivateNetworks is explicitly set to true.
  const allowPrivate = options?.allowPrivateNetworks === true;
  if (!allowPrivate) {
    // Loopback
    if (cleanHost === "localhost" || cleanHost.startsWith("127.") || cleanHost === "::1") {
      return true;
    }

    // RFC 1918 Private IPv4 ranges
    // 10.0.0.0/8
    if (cleanHost.startsWith("10.")) {
      return true;
    }

    // 172.16.0.0/12 (172.16.x.x - 172.31.x.x)
    const match172 = cleanHost.match(/^172\.(\d+)\./);
    if (match172 && match172[1]) {
      const secondOctet = parseInt(match172[1], 10);
      if (secondOctet >= 16 && secondOctet <= 31) {
        return true;
      }
    }

    // 192.168.0.0/16
    if (cleanHost.startsWith("192.168.")) {
      return true;
    }

    // Unique Local IPv6 (fc00::/7 - fc00 to fdff)
    if (cleanHost.startsWith("fc") || cleanHost.startsWith("fd")) {
      return true;
    }
  }

  return false;
}

export interface UrlValidationOptions {
  allowPrivateNetworks?: boolean;
}

/**
 * Validates and normalizes a Pterodactyl panel base URL.
 * Enforces protocol safety, strips credentials, normalizes path, and guards against SSRF.
 */
export function validateAndNormalizePanelUrl(rawUrl: string, options?: UrlValidationOptions): URL {
  if (!rawUrl || typeof rawUrl !== "string") {
    throw new PterodactylUrlError("Panel URL must be a non-empty string.");
  }

  // Disallow CRLF or control characters (header injection protection)
  if (/[\r\n\0\t]/.test(rawUrl)) {
    throw new PterodactylUrlError("Panel URL contains invalid control characters.");
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new PterodactylUrlError(`Invalid panel URL format: "${rawUrl.substring(0, 30)}"`);
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new PterodactylUrlError(
      `Unsupported protocol "${parsed.protocol}". Panel URL must use HTTP or HTTPS.`,
    );
  }

  // Strictly disallow embedded credentials in the URL
  if (parsed.username || parsed.password) {
    throw new PterodactylUrlError("Panel URL must not contain embedded user credentials.");
  }

  if (!parsed.hostname) {
    throw new PterodactylUrlError("Panel URL must include a valid hostname.");
  }

  // Check SSRF blocked host list (cloud metadata, link-local, etc.)
  if (isBlockedHost(parsed.hostname, options)) {
    throw new PterodactylUrlError(
      `Panel URL host "${parsed.hostname}" is blocked for security reasons (reserved/cloud metadata address).`,
    );
  }

  // Strip query and hash
  parsed.search = "";
  parsed.hash = "";

  // Normalize path (strip trailing slashes and accidental /api or /api/client suffixes)
  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname.endsWith("/api/client")) {
    pathname = pathname.slice(0, -"/api/client".length);
  } else if (pathname.endsWith("/api")) {
    pathname = pathname.slice(0, -"/api".length);
  }
  parsed.pathname = pathname;

  return parsed;
}
