import { connect } from 'node:net';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config.js';
import type { DatabaseHandle } from '../../src/db/client.js';
import { allowedHosts } from '../../src/security/hosts.js';
import { createTestApp } from '../helpers/app.js';
import { createMigratedTestDatabase } from '../helpers/database.js';

// Placeholders only.
const OAUTH_ENV = {
  GITHUB_OAUTH_CLIENT_ID: 'placeholder-client-id',
  GITHUB_OAUTH_CLIENT_SECRET: 'placeholder-client-secret',
  GITHUB_OAUTH_CALLBACK_URL: 'https://triage.example.com/auth/callback',
  SESSION_SECRET: 'placeholder-session-secret-0123456789abcdef',
  REVIEW_REPOSITORY: 'octo-org/widgets',
};
const BASE_ENV = {
  GITHUB_WEBHOOK_SECRET: 'test-webhook-secret-0123456789',
  TRIAGE_PROVIDER: 'fake',
};

describe('allowedHosts', () => {
  it('allows the loopback names with the API port in dev mode', () => {
    expect(loadConfig({ ...BASE_ENV, PORT: '3000' }).server.allowedHosts).toEqual([
      'localhost:3000',
      '127.0.0.1:3000',
      '[::1]:3000',
    ]);
  });

  it('allows only the callback URL host with sign-in on, plus ALLOWED_HOSTS', () => {
    expect(loadConfig({ ...BASE_ENV, ...OAUTH_ENV }).server.allowedHosts).toEqual([
      'triage.example.com',
      'triage.example.com:443',
    ]);
    expect(
      loadConfig({ ...BASE_ENV, ...OAUTH_ENV, ALLOWED_HOSTS: 'Internal.example:8080, other' })
        .server.allowedHosts,
    ).toEqual(['triage.example.com', 'triage.example.com:443', 'internal.example:8080', 'other']);
    expect(
      allowedHosts({ port: 3000, callbackUrl: 'http://localhost:5173/auth/callback', extra: [] }),
    ).toEqual(['localhost:5173']);
  });

  it('refuses malformed ALLOWED_HOSTS entries', () => {
    for (const value of ['https://x.example', 'x.example/path', 'a b@c', '*.example']) {
      expect(() => loadConfig({ ...BASE_ENV, ALLOWED_HOSTS: value })).toThrow(/ALLOWED_HOSTS/);
    }
  });
});

describe('the Host header check', () => {
  let database: DatabaseHandle;
  let devApp: FastifyInstance;
  let oauthApp: FastifyInstance;

  beforeAll(async () => {
    database = await createMigratedTestDatabase();
    devApp = await createTestApp(database, { PORT: '3000', ALLOWED_HOSTS: '' });
    oauthApp = await createTestApp(database, { ...OAUTH_ENV, ALLOWED_HOSTS: '' });
  });

  afterAll(async () => {
    await devApp.close();
    await oauthApp.close();
    await database.close();
  });

  const get = (app: FastifyInstance, url: string, host: string) =>
    app.inject({ method: 'GET', url, headers: { host } });

  it('serves the allowed names in dev mode, in any letter case', async () => {
    for (const host of ['localhost:3000', '127.0.0.1:3000', '[::1]:3000', 'LOCALHOST:3000']) {
      expect((await get(devApp, '/api/repositories', host)).statusCode).toBe(200);
    }
  });

  it('refuses other names, ports, and spellings with 421 and no detail', async () => {
    const refused = [
      'evil.example',
      'evil.example:3000',
      'localhost',
      'localhost:3001',
      'localhost.:3000',
      '127.0.0.1.evil.example:3000',
      '[::ffff:127.0.0.1]:3000',
      '[0:0:0:0:0:0:0:1]:3000',
      '2130706433:3000',
      'localhost:3000@evil.example',
      '',
    ];
    for (const host of refused) {
      const response = await get(devApp, '/api/repositories', host);
      expect(response.statusCode, host).toBe(421);
      expect(response.json()).toEqual({ error: 'Misdirected Request' });
    }
  });

  it('refuses a request with no Host header at all (HTTP/1.0 over a real socket)', async () => {
    const address = await devApp.listen({ host: '127.0.0.1', port: 0 });
    const { port } = new URL(address);
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(port), '127.0.0.1', () => {
        socket.write('GET /api/repositories HTTP/1.0\r\n\r\n');
      });
      let data = '';
      socket.on('data', (chunk: Buffer) => {
        data += chunk.toString();
      });
      socket.on('end', () => {
        resolve(data);
      });
      socket.on('error', reject);
    });
    expect(reply.split('\r\n')[0]).toMatch(/^HTTP\/1\.[01] 421 /);
  });

  it('ignores X-Forwarded-Host', async () => {
    const response = await devApp.inject({
      method: 'GET',
      url: '/api/repositories',
      headers: { host: 'evil.example', 'x-forwarded-host': 'localhost:3000' },
    });
    expect(response.statusCode).toBe(421);
  });

  it('covers unknown routes, the webhook, and sign-in, not only the review API', async () => {
    expect((await get(devApp, '/nope', 'evil.example')).statusCode).toBe(421);
    const webhook = await devApp.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: { host: 'evil.example', 'content-type': 'application/json' },
      payload: '{}',
    });
    expect(webhook.statusCode).toBe(421);
    expect((await get(oauthApp, '/auth/login', 'evil.example')).statusCode).toBe(421);
    expect((await get(oauthApp, '/auth/login', 'localhost:3000')).statusCode).toBe(421);
    expect((await get(oauthApp, '/auth/login', 'triage.example.com')).statusCode).toBe(302);
  });

  it('keeps /healthz and /readyz reachable under any Host, for load balancer probes', async () => {
    const response = await get(devApp, '/healthz', '10.1.2.3:3000');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
    const ready = await get(oauthApp, '/readyz', '10.1.2.3:3000');
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: 'ready' });
    expect((await get(devApp, '/readyz/../api/repositories', 'evil.example')).statusCode).toBe(421);
    // Only the route itself: a look-alike path is still checked.
    expect((await get(devApp, '/healthz/../api/repositories', 'evil.example')).statusCode).toBe(
      421,
    );
  });
});
