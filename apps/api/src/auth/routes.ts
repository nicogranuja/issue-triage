/**
 * GitHub sign-in for the review UI, and who the reviewer of a request is.
 *
 * - `GET /auth/login` starts a sign-in: `state` and the PKCE verifier are stored server side,
 *   keyed by a short-lived, signed pre-session cookie, and the browser goes to GitHub.
 * - `GET /auth/callback` takes that sign-in (once), checks `state`, exchanges the code, asks
 *   GitHub who the user is and whether they can triage the review repository, then starts a
 *   session with a new id and redirects to `/` (a fixed path: nothing in the request picks it).
 * - `POST /auth/logout` deletes the session and clears the cookie.
 * - `GET /auth/session` says who is signed in.
 *
 * Cookies are signed, HttpOnly, SameSite=Lax (sent on the top-level redirect back from GitHub,
 * not on cross-site POSTs or fetches), and Secure unless the app runs on localhost.
 *
 * In dev mode (no sign-in configured) there are no sessions: requests from this machine are the
 * `local` reviewer and anything else is refused.
 */
import cookie from '@fastify/cookie';
import { type ErrorResponse, type SessionResponse } from '@issue-triage/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { AuthConfig } from '../config.js';
import type { Database } from '../db/client.js';
import { limitByClient, tooManyRequests, type RateLimit } from '../security/rate-limit.js';
import { LOCAL_REVIEWER } from '../review/service.js';
import {
  canReviewRepository,
  createAuthorization,
  exchangeCode,
  fetchUser,
  OAuthError,
  stateMatches,
} from './oauth.js';
import {
  AccessCache,
  createSession,
  deleteSession,
  findSession,
  LOGIN_TTL_MS,
  saveLogin,
  takeLogin,
} from './sessions.js';

export const SESSION_COOKIE = 'issue_triage_session';
export const LOGIN_COOKIE = 'issue_triage_login';

type GitHubAuth = Extract<AuthConfig, { mode: 'github' }>;

/** Who is making a request, or why they can't review. */
export type ReviewerResult =
  { ok: true; login: string } | { ok: false; status: 401 | 403; error: string };

export type ResolveReviewer = (request: FastifyRequest) => Promise<ReviewerResult>;

const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export interface AuthOptions {
  auth: AuthConfig;
  db: Database;
  /** GitHub's OAuth and API endpoints are called through this (tests pass a fake). */
  fetchImpl?: typeof fetch;
  githubApiUrl?: string;
  /** `/auth/login`, per client. */
  loginRateLimit: RateLimit;
}

/**
 * Registers the cookie plugin and the `/auth` routes, and returns how the review API finds the
 * reviewer of a request.
 */
export async function registerAuth(
  app: FastifyInstance,
  { auth, db, fetchImpl = fetch, githubApiUrl, loginRateLimit }: AuthOptions,
): Promise<ResolveReviewer> {
  if (auth.mode === 'dev') {
    app.get('/auth/session', async (request, reply) =>
      LOOPBACK_IPS.has(request.ip)
        ? ({ mode: 'dev', login: LOCAL_REVIEWER, canReview: true } satisfies SessionResponse)
        : reply.code(401).send({ error: 'Dev mode serves this machine only' }),
    );
    // Dev mode only: no sign-in, so the reviewer is `local`, and only on this machine.
    return async (request) =>
      LOOPBACK_IPS.has(request.ip)
        ? { ok: true, login: LOCAL_REVIEWER }
        : { ok: false, status: 401, error: 'Dev mode serves this machine only' };
  }

  await app.register(cookie, { secret: auth.sessionSecret });
  const access = new AccessCache();
  const sessionId = (request: FastifyRequest): string | null => readCookie(request, SESSION_COOKIE);

  const resolve: ResolveReviewer = async (request) => {
    const id = sessionId(request);
    const session = id && (await findSession(db, id));
    if (!session) {
      return { ok: false, status: 401, error: 'Sign in with GitHub to review' };
    }
    if (!session.canReview) {
      return {
        ok: false,
        status: 403,
        error: `${session.githubLogin} has no triage access to ${auth.repository.owner}/${auth.repository.name}`,
      };
    }
    return { ok: true, login: session.githubLogin };
  };

  // Anyone can start a sign-in, and each stores a row for 10 minutes: limited per client, and
  // the rows in flight are capped overall (`saveLogin`).
  app.get('/auth/login', { onRequest: limitByClient(loginRateLimit) }, async (_request, reply) => {
    const authorization = createAuthorization(
      { clientId: auth.clientId, redirectUri: auth.callbackUrl },
      auth.scopes,
    );
    const loginId = await saveLogin(db, authorization);
    if (!loginId) {
      return tooManyRequests(reply, LOGIN_TTL_MS / 1000);
    }
    void reply.setCookie(LOGIN_COOKIE, loginId, {
      ...cookieOptions(auth),
      path: '/auth',
      maxAge: LOGIN_TTL_MS / 1000,
    });
    return reply.redirect(authorization.url, 302);
  });

  app.get('/auth/callback', async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const loginId = readCookie(request, LOGIN_COOKIE);
    void reply.clearCookie(LOGIN_COOKIE, { ...cookieOptions(auth), path: '/auth' });
    const login = loginId ? await takeLogin(db, loginId) : null;
    if (!login) {
      return fail(reply, 400, 'This sign-in expired or was already used. Sign in again.');
    }
    if (!stateMatches(login.state, query.state)) {
      return fail(reply, 400, 'This sign-in did not start here. Sign in again.');
    }
    if (typeof query.code !== 'string' || query.code === '') {
      return fail(reply, 400, 'GitHub did not complete the sign-in.');
    }

    let user;
    let canReview;
    try {
      const token = await exchangeCode(
        { clientId: auth.clientId, clientSecret: auth.clientSecret, redirectUri: auth.callbackUrl },
        { code: query.code, codeVerifier: login.codeVerifier },
        fetchImpl,
      );
      // The token is used for these two calls and then dropped: it is never stored or logged.
      user = await fetchUser(token, fetchImpl, githubApiUrl);
      canReview = access.get(user.id);
      if (canReview === undefined) {
        canReview = await canReviewRepository(token, auth.repository, fetchImpl, githubApiUrl);
        access.set(user.id, canReview);
      }
    } catch (error) {
      if (error instanceof OAuthError) {
        request.log.warn({ err: error }, 'GitHub sign-in failed');
        return fail(reply, 502, 'GitHub sign-in failed. Try again.');
      }
      throw error;
    }

    const id = await createSession(
      db,
      { githubUserId: user.id, githubLogin: user.login, canReview },
      { ttlMs: auth.sessionTtlMs, previousId: sessionId(request) },
    );
    void reply.setCookie(SESSION_COOKIE, id, {
      ...cookieOptions(auth),
      path: '/',
      maxAge: Math.floor(auth.sessionTtlMs / 1000),
    });
    request.log.info({ githubLogin: user.login, canReview }, 'signed in');
    return reply.redirect('/', 303);
  });

  app.get('/auth/session', async (request, reply) => {
    const id = sessionId(request);
    const session = id && (await findSession(db, id));
    if (!session) {
      return reply.code(401).send({ error: 'Not signed in' } satisfies ErrorResponse);
    }
    return {
      mode: 'github',
      login: session.githubLogin,
      canReview: session.canReview,
    } satisfies SessionResponse;
  });

  // JSON only, like the review API: a cross-site form can't send it, and SameSite=Lax keeps the
  // cookie off cross-site POSTs anyway.
  app.post('/auth/logout', async (request, reply) => {
    if (!/^application\/json\s*(;|$)/i.test(request.headers['content-type'] ?? '')) {
      return reply.code(415).send({ error: 'Send the request body as application/json' });
    }
    const id = sessionId(request);
    if (id) {
      await deleteSession(db, id);
    }
    void reply.clearCookie(SESSION_COOKIE, { ...cookieOptions(auth), path: '/' });
    return reply.code(204).send();
  });

  return resolve;
}

function cookieOptions(auth: GitHubAuth) {
  return { httpOnly: true, secure: auth.secureCookies, sameSite: 'lax', signed: true } as const;
}

/** The value of a signed cookie, or null when it is absent or its signature doesn't check. */
function readCookie(request: FastifyRequest, name: string): string | null {
  const raw = request.cookies[name];
  if (!raw) {
    return null;
  }
  const unsigned = request.unsignCookie(raw);
  return unsigned.valid && unsigned.value ? unsigned.value : null;
}

function fail(reply: FastifyReply, status: number, error: string): FastifyReply {
  return reply.code(status).send({ error } satisfies ErrorResponse);
}
