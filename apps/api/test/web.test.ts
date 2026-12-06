import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { DatabaseHandle } from '../src/db/client.js';
import { createTestApp } from './helpers/app.js';
import { createTestDatabase } from './helpers/database.js';

describe('serving the web app (WEB_DIST_DIR)', () => {
  let database: DatabaseHandle;
  let app: FastifyInstance;
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'issue-triage-web-'));
    const dist = path.join(root, 'dist');
    await mkdir(path.join(dist, 'assets'), { recursive: true });
    await writeFile(path.join(dist, 'index.html'), '<!doctype html><title>Triage</title>');
    await writeFile(path.join(dist, 'assets', 'index-abc123.js'), 'console.log(1)');
    await writeFile(path.join(dist, 'assets', 'notes.unknown'), 'not served');
    // Beside the build, not in it.
    await writeFile(path.join(root, 'secret.txt'), 'outside');
    database = await createTestDatabase();
    app = await createTestApp(database, { WEB_DIST_DIR: dist });
  });

  afterAll(async () => {
    await app.close();
    await database.close();
    await rm(root, { recursive: true, force: true });
  });

  it('serves index.html at / without caching it', async () => {
    const response = await app.inject({ method: 'GET', url: '/' });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('<title>Triage</title>');
    expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(response.headers['cache-control']).toBe('no-cache');
    expect(response.headers['content-security-policy']).toBe("frame-ancestors 'none'");
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });

  it('serves hashed assets as immutable', async () => {
    const response = await app.inject({ method: 'GET', url: '/assets/index-abc123.js' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it('serves only files from the build, with known types', async () => {
    for (const url of [
      '/secret.txt',
      '/../secret.txt',
      '/assets/../../secret.txt',
      '/%2e%2e/secret.txt',
      '/assets/notes.unknown',
      '/missing.js',
    ]) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode, url).toBe(404);
      expect(response.body, url).not.toContain('outside');
    }
  });

  it('keeps the Host check in front of the files', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/',
      headers: { host: 'rebound.example' },
    });

    expect(response.statusCode).toBe(421);
  });

  it('leaves the API routes alone', async () => {
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
  });
});

describe('without WEB_DIST_DIR', () => {
  it('serves no web app', async () => {
    const database = await createTestDatabase();
    const app = await createTestApp(database);
    try {
      expect((await app.inject({ method: 'GET', url: '/' })).statusCode).toBe(404);
    } finally {
      await app.close();
      await database.close();
    }
  });
});
