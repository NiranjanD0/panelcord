import crypto from "node:crypto";

export interface ExpirableGuildSession {
  kind: string;
  userId: string;
  guildId: string;
  expiresAt: number;
  consumed?: boolean;
}

export type KeyedSessionLookupResult<
  TSession extends ExpirableGuildSession,
  K extends TSession["kind"],
> =
  | { status: "ok"; session: Extract<TSession, { kind: K }> }
  | { status: "expired" }
  | { status: "already_consumed" }
  | { status: "unauthorized" };

/**
 * Bounded, TTL-expiring, user+guild-scoped in-memory store for interactive Discord flows.
 */
export class BoundedKeyedSessionStore<TSession extends ExpirableGuildSession> {
  private readonly sessions = new Map<string, TSession>();
  private readonly ttlMs: number;
  private readonly maxSize: number;

  constructor(options?: { ttlMs?: number; maxSize?: number }) {
    this.ttlMs = options?.ttlMs ?? 10 * 60 * 1000;
    this.maxSize = options?.maxSize ?? 500;
  }

  public get size(): number {
    this.pruneExpired();
    return this.sessions.size;
  }

  public create<TVariant extends TSession>(data: Omit<TVariant, "expiresAt" | "consumed">): string {
    this.pruneExpired();

    while (this.sessions.size >= this.maxSize) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey !== undefined) {
        this.sessions.delete(oldestKey);
      } else {
        break;
      }
    }

    const sessionId = crypto.randomBytes(12).toString("hex");
    const entry = {
      ...data,
      expiresAt: Date.now() + this.ttlMs,
      consumed: false,
    } as unknown as TSession;

    this.sessions.set(sessionId, entry);
    return sessionId;
  }

  public getForInteraction<K extends TSession["kind"]>(
    sessionId: string,
    expectedKind: K,
    userId: string,
    guildId: string,
  ): KeyedSessionLookupResult<TSession, K> {
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      return { status: "expired" };
    }

    if (Date.now() > entry.expiresAt) {
      this.sessions.delete(sessionId);
      return { status: "expired" };
    }

    if (entry.kind !== expectedKind) {
      return { status: "expired" };
    }

    if (entry.guildId !== guildId || entry.userId !== userId) {
      return { status: "unauthorized" };
    }

    if (entry.consumed) {
      return { status: "already_consumed" };
    }

    return {
      status: "ok",
      session: entry as Extract<TSession, { kind: K }>,
    };
  }

  public consume<K extends TSession["kind"]>(
    sessionId: string,
    expectedKind: K,
    userId: string,
    guildId: string,
  ): KeyedSessionLookupResult<TSession, K> {
    const lookup = this.getForInteraction(sessionId, expectedKind, userId, guildId);
    if (lookup.status !== "ok") {
      return lookup;
    }

    lookup.session.consumed = true;
    this.sessions.delete(sessionId);
    return lookup;
  }

  public delete(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [id, entry] of this.sessions.entries()) {
      if (now > entry.expiresAt) {
        this.sessions.delete(id);
      }
    }
  }
}
