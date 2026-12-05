import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Database, DatabaseHandle } from '../src/db/client.js';
import { healthRoutes } from '../src/routes/health.js';
import { createTestApp } from './helpers/app.js';
import { createTestDatabase } from './helpers/database.js';

describe('GET /healthz and /readyz', () => {
  let database: DatabaseHandle;
  let app: FastifyInstance;

  beforeAll(async () => {
    database = await createTestDatabase();
    app = await createTestApp(database);
  });

  afterAll(async () => {
    await app.close();
    await database.close();
  });

  it('reports the process is up', async () => {
    const response = await app.inject({ method: 'GET', url: '/healthz' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
  });

  it('reports ready when the database answers', async () => {
    const response = await app.inject({ method: 'GET', url: '/readyz' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ready' });
    expect(response.headers['cache-control']).toBe('no-store');
  });
});

describe('GET /readyz when the database is down', () => {
  async function appWith(db: Partial<Database>, readinessTimeoutMs = 50) {
    const app = Fastify();
    await app.register(healthRoutes, { db: db as Database, readinessTimeoutMs });
    return app;
  }

  it('answers 503 without the error when the query fails', async () => {
    const app = await appWith({
      execute: () => Promise.reject(new Error('connect ECONNREFUSED 10.0.0.5:5432')) as never,
    });
    const response = await app.inject({ method: 'GET', url: '/readyz' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'unavailable' });
    expect(response.body).not.toMatch(/ECONNREFUSED|5432/);
    // Liveness doesn't depend on the database.
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    await app.close();
  });

  it('answers 503 when the database is slower than the deadline', async () => {
    const app = await appWith({ execute: () => new Promise(() => undefined) as never }, 20);
    const started = Date.now();
    const response = await app.inject({ method: 'GET', url: '/readyz' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'unavailable' });
    expect(Date.now() - started).toBeLessThan(2000);
    await app.close();
  });

  it('answers 503 once the real database is closed', async () => {
    const closed = await createTestDatabase();
    await closed.close();
    const app = await appWith(closed.db, 500);

    expect((await app.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(503);
    await app.close();
  });
});
