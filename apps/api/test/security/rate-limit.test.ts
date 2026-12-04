import { count } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { saveLogin } from '../../src/auth/sessions.js';
import type { DatabaseHandle } from '../../src/db/client.js';
import { oauthLogins } from '../../src/db/schema.js';
import { clientKey, RateLimiter } from '../../src/security/rate-limit.js';
import { createTestApp, deliver } from '../helpers/app.js';
import { createMigratedTestDatabase } from '../helpers/database.js';

// Placeholders only.
const OAUTH_ENV = {
  GITHUB_OAUTH_CLIENT_ID: 'placeholder-client-id',
  GITHUB_OAUTH_CLIENT_SECRET: 'placeholder-client-secret',
  GITHUB_OAUTH_CALLBACK_URL: 'https://triage.example.com/auth/callback',
  SESSION_SECRET: 'placeholder-session-secret-0123456789abcdef',
  REVIEW_REPOSITORY: 'octo-org/widgets',
  ALLOWED_HOSTS: 'localhost:80',
};
const SMALL = { max: 3, windowMs: 60_000 };

describe('RateLimiter', () => {
  it('allows max per window, then says how long to wait, then resets', () => {
    let now = 0;
    const limiter = new RateLimiter({ max: 2, windowMs: 10_000 }, () => now);
    expect([limiter.hit('a'), limiter.hit('a'), limiter.hit('b')]).toEqual([0, 0, 0]);
    expect(limiter.hit('a')).toBe(10);
    now = 9_001;
    expect(limiter.hit('a')).toBe(1);
    now = 10_000;
    expect(limiter.hit('a')).toBe(0);
  });

  it('puts keys beyond its memory cap into one shared bucket', () => {
    const now = 0;
    const limiter = new RateLimiter({ max: 1, windowMs: 1000 }, () => now);
    for (let i = 0; i < 10_000; i += 1) {
      limiter.hit(`key-${i}`);
    }
    // Fresh keys now share the overflow bucket: the first is allowed, the next is not.
    expect(limiter.hit('fresh-1')).toBe(0);
    expect(limiter.hit('fresh-2')).toBe(1);
  });
});

describe('clientKey', () => {
  it('keys IPv4 by address and IPv4-mapped IPv6 as the IPv4 address', () => {
    expect(clientKey('203.0.113.7')).toBe('203.0.113.7');
    expect(clientKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(clientKey('::FFFF:203.0.113.7')).toBe('203.0.113.7');
  });

  it('keys IPv6 by its /64, whatever the spelling', () => {
    const key = clientKey('2001:db8:1:2::1');
    expect(key).toBe('2001:db8:1:2::/64');
    for (const same of [
      '2001:db8:1:2:ffff:ffff:ffff:ffff',
      '2001:0db8:0001:0002:0000:0000:0000:0009',
      '2001:DB8:1:2::abcd',
      '2001:db8:1:2::1%eth0',
    ]) {
      expect(clientKey(same), same).toBe(key);
    }
    expect(clientKey('2001:db8:1:3::1')).not.toBe(key);
    expect(clientKey('::1')).toBe('0:0:0:0::/64');
  });
});

describe('rate limits on the API', () => {
  let database: DatabaseHandle;

  beforeAll(async () => {
    database = await createMigratedTestDatabase();
  });

  afterAll(async () => {
    await database.close();
  });

  async function withApp(
    env: Record<string, string>,
    run: (app: FastifyInstance) => Promise<void>,
  ): Promise<void> {
    const app = await createTestApp(database, env, {
      rateLimits: { login: SMALL, review: SMALL, webhook: SMALL },
    });
    try {
      await run(app);
    } finally {
      await app.close();
    }
  }

  it('limits /auth/login per client with 429 and Retry-After, keyed by socket address', async () => {
    await withApp(OAUTH_ENV, async (app) => {
      const login = (remoteAddress: string, headers: Record<string, string> = {}) =>
        app.inject({ method: 'GET', url: '/auth/login', remoteAddress, headers });
      for (let i = 0; i < 3; i += 1) {
        // A different X-Forwarded-For each time changes nothing: it isn't trusted.
        expect((await login('198.51.100.1', { 'x-forwarded-for': `10.0.0.${i}` })).statusCode).toBe(
          302,
        );
      }
      const limited = await login('198.51.100.1', { 'x-forwarded-for': '10.9.9.9' });
      expect(limited.statusCode).toBe(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect(limited.headers['set-cookie']).toBeUndefined();
      // Other clients are unaffected; another address in the same IPv6 /64 is not another client.
      expect((await login('198.51.100.2')).statusCode).toBe(302);
      for (let i = 0; i < 3; i += 1) {
        expect((await login(`2001:db8::${i + 1}`)).statusCode).toBe(302);
      }
      expect((await login('2001:db8::ffff')).statusCode).toBe(429);
    });
  });

  it('caps the sign-ins in flight and deletes expired ones', async () => {
    await database.db.delete(oauthLogins);
    const now = new Date();
    const pending = { state: 's', codeVerifier: 'v' };
    expect(await saveLogin(database.db, pending, now, 2)).not.toBeNull();
    expect(await saveLogin(database.db, pending, now, 2)).not.toBeNull();
    expect(await saveLogin(database.db, pending, now, 2)).toBeNull();
    // Ten minutes later both have expired: they are deleted and a new one fits.
    const later = new Date(now.getTime() + 10 * 60 * 1000);
    expect(await saveLogin(database.db, pending, later, 2)).not.toBeNull();
    const [rows] = await database.db.select({ count: count() }).from(oauthLogins);
    expect(rows?.count).toBe(1);
    await database.db.delete(oauthLogins);
  });

  it('limits the review API per signed-in reviewer, and per client without one', async () => {
    await withApp({}, async (app) => {
      // Dev mode: every request from this machine is the `local` reviewer.
      for (let i = 0; i < 3; i += 1) {
        expect((await app.inject({ method: 'GET', url: '/api/repositories' })).statusCode).toBe(
          200,
        );
      }
      const limited = await app.inject({ method: 'GET', url: '/api/repositories' });
      expect(limited.statusCode).toBe(429);
      expect(limited.headers['retry-after']).toBeDefined();
      // Refused callers (not on this machine in dev mode) have their own per-client budget.
      const outside = (address: string) =>
        app.inject({ method: 'GET', url: '/api/repositories', remoteAddress: address });
      for (let i = 0; i < 3; i += 1) {
        expect((await outside('203.0.113.9')).statusCode).toBe(401);
      }
      expect((await outside('203.0.113.9')).statusCode).toBe(429);
    });
  });

  it('limits the webhook per client before checking the signature', async () => {
    await withApp({}, async (app) => {
      for (let i = 0; i < 3; i += 1) {
        const bad = await deliver(app, { event: 'ping', payload: {}, signature: 'sha256=00' });
        expect(bad.statusCode).toBe(401);
      }
      const limited = await deliver(app, { event: 'ping', payload: { zen: 'hi' } });
      expect(limited.statusCode).toBe(429);
      expect(limited.headers['retry-after']).toBeDefined();
    });
  });
});
