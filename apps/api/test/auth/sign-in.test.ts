import { reviewResponseSchema, sessionResponseSchema } from '@issue-triage/shared';
import { sql } from 'drizzle-orm';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { LOGIN_COOKIE, SESSION_COOKIE } from '../../src/auth/routes.js';
import { hashId } from '../../src/auth/sessions.js';
import type { DatabaseHandle } from '../../src/db/client.js';
import {
  issues,
  oauthLogins,
  repositories,
  reviews,
  sessions,
  triageJobs,
  triageSuggestions,
} from '../../src/db/schema.js';
import { createLogger } from '../../src/logging.js';
import { createTestApp } from '../helpers/app.js';
import { createMigratedTestDatabase, queryRows } from '../helpers/database.js';
import { seedIssue, seedRepository, seedSuggestion } from '../helpers/seed.js';

// Placeholders only: nothing here is a real credential, and nothing calls GitHub.
const OAUTH_ENV = {
  GITHUB_OAUTH_CLIENT_ID: 'placeholder-client-id',
  GITHUB_OAUTH_CLIENT_SECRET: 'placeholder-client-secret',
  GITHUB_OAUTH_CALLBACK_URL: 'https://triage.example.com/auth/callback',
  SESSION_SECRET: 'placeholder-session-secret-0123456789abcdef',
  REVIEW_REPOSITORY: 'octo-org/widgets',
};

interface FakeUser {
  id: number;
  login: string;
  permissions: Record<string, boolean>;
}

const USERS: Record<string, FakeUser> = {
  alice: { id: 101, login: 'alice', permissions: { admin: false, push: true, pull: true } },
  // Signs in only in the cache test, so no earlier test has cached her check.
  carol: { id: 103, login: 'carol', permissions: { admin: false, triage: true, pull: true } },
  mallory: { id: 102, login: 'mallory', permissions: { admin: false, push: false, pull: true } },
};

/** GitHub's token endpoint and API, faked: code `code-<name>` signs in user `<name>`. */
class FakeGitHub {
  calls: string[] = [];
  tokenRequests: URLSearchParams[] = [];

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    this.calls.push(`${init?.method ?? 'GET'} ${url.host}${url.pathname}`);
    if (url.toString() === 'https://github.com/login/oauth/access_token') {
      const body = new URLSearchParams(init?.body as string);
      this.tokenRequests.push(body);
      const name = /^code-(\w+)$/.exec(body.get('code') ?? '')?.[1];
      return name && USERS[name]
        ? Response.json({ access_token: `gho_faketoken_${name}`, token_type: 'bearer' })
        : Response.json({ error: 'bad_verification_code' });
    }
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const user = USERS[/^Bearer gho_faketoken_(\w+)$/.exec(auth)?.[1] ?? ''];
    if (!user) {
      return Response.json({ message: 'Bad credentials' }, { status: 401 });
    }
    if (url.pathname === '/user') {
      return Response.json({ id: user.id, login: user.login });
    }
    if (url.pathname === '/repos/octo-org/widgets') {
      return Response.json({ full_name: 'octo-org/widgets', permissions: user.permissions });
    }
    return Response.json({ message: 'Not Found' }, { status: 404 });
  };
}

function must<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Error('expected a value');
  }
  return value;
}

function cookie(response: LightMyRequestResponse, name: string) {
  return response.cookies.find((c) => c.name === name);
}

describe('GitHub sign-in', () => {
  let database: DatabaseHandle;
  let app: FastifyInstance;
  let github: FakeGitHub;
  const logLines: string[] = [];

  beforeAll(async () => {
    database = await createMigratedTestDatabase();
    github = new FakeGitHub();
    const logger = createLogger(
      { level: 'info' },
      { write: (line: string) => logLines.push(line) },
    );
    app = await createTestApp(database, OAUTH_ENV, {
      githubFetch: github.fetch,
      logger,
      // This suite signs in many times from one address; the limit has its own tests.
      rateLimits: { login: { max: 1000, windowMs: 60_000 } },
    });
  });

  afterAll(async () => {
    await app.close();
    await database.close();
  });

  beforeEach(async () => {
    github.calls = [];
    github.tokenRequests = [];
    await database.db.execute(
      sql`truncate ${sessions}, ${oauthLogins}, ${triageJobs}, ${reviews}, ${triageSuggestions}, ${issues}, ${repositories} restart identity cascade`,
    );
  });

  async function startLogin(cookies: Record<string, string> = {}) {
    const response = await app.inject({ method: 'GET', url: '/auth/login', cookies });
    expect(response.statusCode).toBe(302);
    const location = new URL(String(response.headers.location));
    const loginCookie = cookie(response, LOGIN_COOKIE);
    expect(loginCookie).toBeDefined();
    return {
      location,
      state: location.searchParams.get('state') ?? '',
      loginCookie: must(loginCookie),
    };
  }

  function callback(query: Record<string, string>, cookies: Record<string, string>) {
    return app.inject({
      method: 'GET',
      url: `/auth/callback?${new URLSearchParams(query).toString()}`,
      cookies,
    });
  }

  /** Signs in as a fake user and returns the session cookie's (signed) value. */
  async function signIn(name: string, cookies: Record<string, string> = {}) {
    const { state, loginCookie } = await startLogin(cookies);
    const response = await callback(
      { code: `code-${name}`, state },
      { ...cookies, [LOGIN_COOKIE]: loginCookie.value },
    );
    expect(response.statusCode, response.body).toBe(303);
    expect(response.headers.location).toBe('/');
    const session = cookie(response, SESSION_COOKIE);
    expect(session).toBeDefined();
    return { response, session: must(session).value };
  }

  async function pendingSuggestion() {
    const repo = await seedRepository(database.db, {
      labels: [{ name: 'bug', description: null, color: 'ededed' }],
      labelsFetchedAt: new Date(),
    });
    const issue = await seedIssue(database.db, repo.id, { labels: [] });
    return seedSuggestion(database.db, issue.id, { labels: ['bug'], priority: 'medium' });
  }

  it('sends the browser to GitHub with state, an S256 PKCE challenge, and no scopes', async () => {
    const { location, state, loginCookie } = await startLogin();
    expect(location.origin + location.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(location.searchParams.get('client_id')).toBe('placeholder-client-id');
    expect(location.searchParams.get('redirect_uri')).toBe(OAUTH_ENV.GITHUB_OAUTH_CALLBACK_URL);
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(location.searchParams.has('scope')).toBe(false);
    expect(state).toMatch(/^[\w-]{43}$/);
    expect(loginCookie).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      path: '/auth',
    });
    // The cookie carries a random id, not the state; the table keeps only the id's hash.
    expect(loginCookie.value).not.toContain(state);
    const rows = await queryRows<{ id_hash: string }>(
      database.db,
      sql`select id_hash from oauth_logins`,
    );
    expect(rows).toHaveLength(1);
    expect(loginCookie.value).not.toContain(must(rows[0]).id_hash);
  });

  it('signs a collaborator in with a session cookie: HttpOnly, Secure, SameSite=Lax, short-lived', async () => {
    const { response, session } = await signIn('alice');
    expect(cookie(response, SESSION_COOKIE)).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      path: '/',
      maxAge: 8 * 60 * 60,
    });
    // The pre-session cookie is cleared.
    expect(cookie(response, LOGIN_COOKIE)?.value).toBe('');
    // The token exchange sent the PKCE verifier.
    expect(github.tokenRequests[0]?.get('code_verifier')).toMatch(/^[\w-]{43}$/);

    const me = await app.inject({ url: '/auth/session', cookies: { [SESSION_COOKIE]: session } });
    expect(sessionResponseSchema.parse(me.json())).toEqual({
      mode: 'github',
      login: 'alice',
      canReview: true,
    });
  });

  it('rejects a callback whose state does not match', async () => {
    const { loginCookie } = await startLogin();
    const response = await callback(
      { code: 'code-alice', state: 'not-the-state-this-sign-in-started-with' },
      { [LOGIN_COOKIE]: loginCookie.value },
    );
    expect(response.statusCode).toBe(400);
    expect(cookie(response, SESSION_COOKIE)).toBeUndefined();
    expect(github.calls).toEqual([]);
  });

  it('rejects a callback without the pre-session cookie, or with a forged one', async () => {
    const { state, loginCookie } = await startLogin();
    expect((await callback({ code: 'code-alice', state }, {})).statusCode).toBe(400);
    const unsigned = must(loginCookie.value.split('.')[0]);
    expect(
      (await callback({ code: 'code-alice', state }, { [LOGIN_COOKIE]: unsigned })).statusCode,
    ).toBe(400);
    expect(github.calls).toEqual([]);
  });

  it('rejects an expired sign-in, and a sign-in used twice', async () => {
    const first = await startLogin();
    await database.db.execute(
      sql`update oauth_logins set expires_at = now() - interval '1 second'`,
    );
    const expired = await callback(
      { code: 'code-alice', state: first.state },
      { [LOGIN_COOKIE]: first.loginCookie.value },
    );
    expect(expired.statusCode).toBe(400);

    const second = await startLogin();
    const cookies = { [LOGIN_COOKIE]: second.loginCookie.value };
    expect((await callback({ code: 'code-alice', state: second.state }, cookies)).statusCode).toBe(
      303,
    );
    expect((await callback({ code: 'code-alice', state: second.state }, cookies)).statusCode).toBe(
      400,
    );
  });

  it('answers 401 on the review API without a session, or with an unknown one', async () => {
    const suggestion = await pendingSuggestion();
    for (const cookies of [{}, { [SESSION_COOKIE]: 'forged' }]) {
      const queue = await app.inject({ url: '/api/queue', cookies });
      expect(queue.statusCode).toBe(401);
      const review = await app.inject({
        method: 'POST',
        url: `/api/suggestions/${suggestion.id}/review`,
        payload: { decision: 'accept' },
        cookies,
      });
      expect(review.statusCode).toBe(401);
    }
  });

  it('answers 403 to a signed-in user without triage access', async () => {
    const suggestion = await pendingSuggestion();
    const { session } = await signIn('mallory');
    const cookies = { [SESSION_COOKIE]: session };
    expect((await app.inject({ url: '/api/queue', cookies })).statusCode).toBe(403);
    const review = await app.inject({
      method: 'POST',
      url: `/api/suggestions/${suggestion.id}/review`,
      payload: { decision: 'accept' },
      cookies,
    });
    expect(review.statusCode).toBe(403);
    expect(review.json()).toEqual({ error: 'mallory has no triage access to octo-org/widgets' });
  });

  it('records the review under the signed-in login', async () => {
    const suggestion = await pendingSuggestion();
    const { session } = await signIn('alice');
    const response = await app.inject({
      method: 'POST',
      url: `/api/suggestions/${suggestion.id}/review`,
      payload: { decision: 'accept' },
      cookies: { [SESSION_COOKIE]: session },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(reviewResponseSchema.parse(response.json()).review.reviewerLogin).toBe('alice');
    const rows = await queryRows<{ reviewer_login: string }>(
      database.db,
      sql`select reviewer_login from reviews`,
    );
    expect(rows).toEqual([{ reviewer_login: 'alice' }]);
  });

  it('rotates the session id on sign-in, so an earlier id stops working', async () => {
    const first = await signIn('alice');
    const second = await signIn('alice', { [SESSION_COOKIE]: first.session });
    expect(second.session).not.toBe(first.session);
    expect(
      (await app.inject({ url: '/api/queue', cookies: { [SESSION_COOKIE]: first.session } }))
        .statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ url: '/api/queue', cookies: { [SESSION_COOKIE]: second.session } }))
        .statusCode,
    ).toBe(200);
    expect(await queryRows(database.db, sql`select 1 from sessions`)).toHaveLength(1);
  });

  it('caches the collaborator check briefly', async () => {
    await signIn('carol');
    await signIn('carol');
    expect(github.calls.filter((call) => call.includes('/repos/'))).toHaveLength(1);
  });

  it('logs out: the session is deleted and the cookie cleared', async () => {
    const { session } = await signIn('alice');
    const cookies = { [SESSION_COOKIE]: session };
    // Not JSON: refused, as a cross-site form post would be.
    const form = await app.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: '',
      cookies,
    });
    expect(form.statusCode).toBe(415);

    const response = await app.inject({
      method: 'POST',
      url: '/auth/logout',
      payload: {},
      cookies,
    });
    expect(response.statusCode).toBe(204);
    expect(cookie(response, SESSION_COOKIE)).toMatchObject({
      value: '',
      httpOnly: true,
      path: '/',
    });
    expect((await app.inject({ url: '/api/queue', cookies })).statusCode).toBe(401);
    expect((await app.inject({ url: '/auth/session', cookies })).statusCode).toBe(401);
  });

  it('stores only hashes of cookie ids, and never the GitHub token', async () => {
    const { session } = await signIn('alice');
    const rows = await queryRows<Record<string, unknown>>(database.db, sql`select * from sessions`);
    expect(rows).toHaveLength(1);
    const unsigned = must(session.split('.')[0]);
    expect(must(rows[0]).id_hash).toBe(hashId(unsigned));
    expect(JSON.stringify(rows)).not.toContain(unsigned);
    expect(JSON.stringify(rows)).not.toContain('gho_');
  });

  it('never logs the code, state, token, or cookie values', async () => {
    logLines.length = 0;
    const { state } = await startLogin();
    const { session } = await signIn('alice');
    await callback({ code: 'code-nobody', state }, {});
    const logs = logLines.join('');
    expect(logs).toContain('/auth/callback?[redacted]');
    for (const secret of [
      'code-alice',
      'code-nobody',
      state,
      'gho_',
      must(session.split('.')[0]),
    ]) {
      expect(logs).not.toContain(secret);
    }
  });
});

describe('dev mode (no GitHub sign-in configured)', () => {
  let database: DatabaseHandle;
  let app: FastifyInstance;

  beforeAll(async () => {
    database = await createMigratedTestDatabase();
    app = await createTestApp(database);
  });

  afterAll(async () => {
    await app.close();
    await database.close();
  });

  it('serves this machine as the local reviewer, with no sign-in routes', async () => {
    const me = await app.inject({ url: '/auth/session' });
    expect(me.json()).toEqual({ mode: 'dev', login: 'local', canReview: true });
    expect((await app.inject({ url: '/api/queue' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/auth/login' })).statusCode).toBe(404);
    expect(
      (await app.inject({ method: 'GET', url: '/auth/callback?code=x&state=y' })).statusCode,
    ).toBe(404);
  });

  it('refuses requests from anywhere else', async () => {
    const remote = { remoteAddress: '203.0.113.7' };
    expect((await app.inject({ url: '/api/queue', ...remote })).statusCode).toBe(401);
    expect((await app.inject({ url: '/auth/session', ...remote })).statusCode).toBe(401);
  });
});
