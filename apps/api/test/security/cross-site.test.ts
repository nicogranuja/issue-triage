import type { FastifyInstance, InjectOptions } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { DatabaseHandle } from '../../src/db/client.js';
import { createTestApp, deliver } from '../helpers/app.js';
import { createMigratedTestDatabase } from '../helpers/database.js';

// Placeholders only.
const OAUTH_ENV = {
  GITHUB_OAUTH_CLIENT_ID: 'placeholder-client-id',
  GITHUB_OAUTH_CLIENT_SECRET: 'placeholder-client-secret',
  GITHUB_OAUTH_CALLBACK_URL: 'https://triage.example.com/auth/callback',
  SESSION_SECRET: 'placeholder-session-secret-0123456789abcdef',
  REVIEW_REPOSITORY: 'octo-org/widgets',
};

/** No suggestion 999 exists: a request that gets past the checks answers 404. */
const REVIEW = { method: 'POST', url: '/api/suggestions/999/review' } as const;
const UNDO = { method: 'DELETE', url: '/api/suggestions/999/review' } as const;
const JSON_BODY = { 'content-type': 'application/json' };

describe('CSRF protections', () => {
  let database: DatabaseHandle;
  let devApp: FastifyInstance;
  let oauthApp: FastifyInstance;

  beforeAll(async () => {
    database = await createMigratedTestDatabase();
    devApp = await createTestApp(database);
    oauthApp = await createTestApp(database, OAUTH_ENV);
  });

  afterAll(async () => {
    await devApp.close();
    await oauthApp.close();
    await database.close();
  });

  const send = (app: FastifyInstance, options: InjectOptions) => app.inject(options);

  it('refuses every body a cross-site form can send, on review and logout', async () => {
    const forms = [
      ['application/x-www-form-urlencoded', 'decision=accept'],
      ['text/plain', '{"decision":"accept"}'],
      [
        'multipart/form-data; boundary=x',
        '--x\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--x--',
      ],
    ] as const;
    for (const [contentType, payload] of forms) {
      const headers = { 'content-type': contentType };
      expect((await send(devApp, { ...REVIEW, headers, payload })).statusCode, contentType).toBe(
        415,
      );
      const logout = await send(oauthApp, {
        method: 'POST',
        url: '/auth/logout',
        headers,
        payload,
      });
      expect(logout.statusCode, contentType).toBe(415);
    }
  });

  it('refuses cross-site and same-site requests by Sec-Fetch-Site, even with JSON', async () => {
    for (const site of ['cross-site', 'same-site', 'none']) {
      const headers = { ...JSON_BODY, 'sec-fetch-site': site };
      for (const route of [REVIEW, UNDO]) {
        const response = await send(devApp, {
          ...route,
          headers,
          payload: '{"decision":"accept"}',
        });
        expect(response.statusCode, `${route.method} ${site}`).toBe(403);
        expect(response.json()).toEqual({ error: 'Cross-site request refused' });
      }
      const logout = await send(oauthApp, {
        method: 'POST',
        url: '/auth/logout',
        headers,
        payload: '{}',
      });
      expect(logout.statusCode, site).toBe(403);
    }
  });

  it('refuses an Origin that is not this host, including null', async () => {
    for (const origin of ['https://evil.example', 'null', 'http://localhost:81', 'not a url']) {
      const response = await send(devApp, {
        ...REVIEW,
        headers: { ...JSON_BODY, origin },
        payload: '{"decision":"accept"}',
      });
      expect(response.statusCode, origin).toBe(403);
    }
  });

  it('lets same-origin requests through to the route', async () => {
    const sameOrigin = {
      ...JSON_BODY,
      'sec-fetch-site': 'same-origin',
      origin: 'http://localhost',
    };
    expect(
      (await send(devApp, { ...REVIEW, headers: sameOrigin, payload: '{"decision":"accept"}' }))
        .statusCode,
    ).toBe(404);
    expect(
      (await send(devApp, { ...UNDO, headers: { origin: 'http://localhost:80' } })).statusCode,
    ).toBe(404);
    // A non-browser caller sends neither header and goes on to authentication as usual.
    expect((await send(devApp, { ...UNDO })).statusCode).toBe(404);
    expect((await send(oauthApp, { ...UNDO })).statusCode).toBe(401);
  });

  it('does not apply to the webhook, which GitHub calls from its servers', async () => {
    const response = await deliver(devApp, {
      event: 'ping',
      payload: { zen: 'hi' },
      headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
    });
    expect(response.statusCode).toBe(200);
  });
});
