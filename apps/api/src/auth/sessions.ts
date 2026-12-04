/**
 * Server-side storage for sign-ins in progress and signed-in sessions.
 *
 * The browser holds a random 32-byte id (in a signed cookie); the database holds only its
 * SHA-256, so neither a database dump nor a log line with a row in it can be replayed as a
 * cookie. Ids are never logged.
 */
import { createHash, randomBytes } from 'node:crypto';

import { and, count, eq, gt, lt, lte } from 'drizzle-orm';

import type { Database } from '../db/client.js';
import { oauthLogins, sessions } from '../db/schema.js';

/** How long a sign-in may take between `/auth/login` and the callback. */
export const LOGIN_TTL_MS = 10 * 60 * 1000;

export function newId(): string {
  return randomBytes(32).toString('base64url');
}

export function hashId(id: string): string {
  return createHash('sha256').update(id).digest('hex');
}

/**
 * Sign-ins in flight at once, across all clients. Beyond it `/auth/login` answers 429 until
 * some expire, so the table can't grow without bound whatever the per-client limit lets through.
 */
export const MAX_PENDING_LOGINS = 1000;

/**
 * Stores a sign-in in progress and returns its id, or null when `maxPending` are in flight.
 * Expired rows are deleted first.
 */
export async function saveLogin(
  db: Database,
  login: { state: string; codeVerifier: string },
  now = new Date(),
  maxPending = MAX_PENDING_LOGINS,
): Promise<string | null> {
  const id = newId();
  return db.transaction(async (tx) => {
    await tx.delete(oauthLogins).where(lte(oauthLogins.expiresAt, now));
    const [pending] = await tx.select({ count: count() }).from(oauthLogins);
    if ((pending?.count ?? 0) >= maxPending) {
      return null;
    }
    await tx.insert(oauthLogins).values({
      idHash: hashId(id),
      state: login.state,
      codeVerifier: login.codeVerifier,
      expiresAt: new Date(now.getTime() + LOGIN_TTL_MS),
    });
    return id;
  });
}

/** Takes a sign-in in progress: it can be used once, and not after it expires. */
export async function takeLogin(
  db: Database,
  id: string,
  now = new Date(),
): Promise<{ state: string; codeVerifier: string } | null> {
  const [row] = await db
    .delete(oauthLogins)
    .where(eq(oauthLogins.idHash, hashId(id)))
    .returning({
      state: oauthLogins.state,
      codeVerifier: oauthLogins.codeVerifier,
      expiresAt: oauthLogins.expiresAt,
    });
  if (!row || row.expiresAt <= now) {
    return null;
  }
  return { state: row.state, codeVerifier: row.codeVerifier };
}

export interface SessionUser {
  githubUserId: number;
  githubLogin: string;
  canReview: boolean;
}

/**
 * Starts a session with a brand-new id. The session the browser had before (if any) is deleted,
 * so signing in always rotates the id: one planted before sign-in is worthless after it.
 */
export async function createSession(
  db: Database,
  user: SessionUser,
  { ttlMs, previousId }: { ttlMs: number; previousId: string | null },
  now = new Date(),
): Promise<string> {
  const id = newId();
  await db.transaction(async (tx) => {
    if (previousId) {
      await tx.delete(sessions).where(eq(sessions.idHash, hashId(previousId)));
    }
    // Housekeeping: expired rows are useless, so each sign-in clears them.
    await tx.delete(sessions).where(lt(sessions.expiresAt, now));
    await tx.delete(oauthLogins).where(lt(oauthLogins.expiresAt, now));
    await tx.insert(sessions).values({
      idHash: hashId(id),
      ...user,
      createdAt: now,
      expiresAt: new Date(now.getTime() + ttlMs),
    });
  });
  return id;
}

export async function findSession(
  db: Database,
  id: string,
  now = new Date(),
): Promise<SessionUser | null> {
  const [row] = await db
    .select({
      githubUserId: sessions.githubUserId,
      githubLogin: sessions.githubLogin,
      canReview: sessions.canReview,
    })
    .from(sessions)
    .where(and(eq(sessions.idHash, hashId(id)), gt(sessions.expiresAt, now)));
  return row ?? null;
}

export async function deleteSession(db: Database, id: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.idHash, hashId(id)));
}

/**
 * A short-lived cache of collaborator checks, by GitHub user id, so signing in again (another
 * tab, an expired session) within a few minutes doesn't ask GitHub again.
 */
export class AccessCache {
  private readonly entries = new Map<number, { canReview: boolean; until: number }>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(ttlMs = 5 * 60 * 1000, maxEntries = 1000) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }

  get(userId: number, now = Date.now()): boolean | undefined {
    const entry = this.entries.get(userId);
    if (!entry || entry.until <= now) {
      this.entries.delete(userId);
      return undefined;
    }
    return entry.canReview;
  }

  set(userId: number, canReview: boolean, now = Date.now()): void {
    if (this.entries.size >= this.maxEntries) {
      this.entries.clear();
    }
    this.entries.set(userId, { canReview, until: now + this.ttlMs });
  }
}
