import { describe, expect, it } from 'vitest';

import { ConfigError, loadConfig, loadProcessConfig } from '../src/config.js';

const required = {
  GITHUB_WEBHOOK_SECRET: 'test-webhook-secret-0123456789',
  TRIAGE_PROVIDER: 'anthropic',
};

const oauth = {
  GITHUB_OAUTH_CLIENT_ID: 'placeholder-client-id',
  GITHUB_OAUTH_CLIENT_SECRET: 'placeholder-client-secret',
  GITHUB_OAUTH_CALLBACK_URL: 'https://triage.example.com/auth/callback',
  SESSION_SECRET: 'placeholder-session-secret-0123456789abcdef',
  REVIEW_REPOSITORY: 'octo-org/widgets',
};

describe('loadConfig: GitHub sign-in', () => {
  it('turns sign-in on when every setting is present, with no scopes by default', () => {
    expect(loadConfig({ ...required, ...oauth }).auth).toEqual({
      mode: 'github',
      clientId: oauth.GITHUB_OAUTH_CLIENT_ID,
      clientSecret: oauth.GITHUB_OAUTH_CLIENT_SECRET,
      callbackUrl: oauth.GITHUB_OAUTH_CALLBACK_URL,
      sessionSecret: oauth.SESSION_SECRET,
      repository: { owner: 'octo-org', name: 'widgets' },
      scopes: [],
      sessionTtlMs: 8 * 60 * 60 * 1000,
      secureCookies: true,
    });
  });

  it('is all or none, naming the missing settings but never the values', () => {
    const partial: Record<string, string> = { ...oauth };
    delete partial.SESSION_SECRET;
    let message = '';
    try {
      loadConfig({ ...required, ...partial });
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      message = (error as Error).message;
    }
    expect(message).toMatch(/SESSION_SECRET/);
    expect(message).not.toMatch(/placeholder/);
  });

  it('is required in production', () => {
    expect(() => loadConfig({ ...required, NODE_ENV: 'production' })).toThrow(
      /GitHub sign-in is required in production/,
    );
    expect(loadConfig({ ...required, ...oauth, NODE_ENV: 'production' }).auth.mode).toBe('github');
  });

  it('allows plain http and insecure cookies only on localhost', () => {
    const local = loadConfig({
      ...required,
      ...oauth,
      GITHUB_OAUTH_CALLBACK_URL: 'http://localhost:5173/auth/callback',
    }).auth;
    expect(local.mode === 'github' && local.secureCookies).toBe(false);
    expect(() =>
      loadConfig({
        ...required,
        ...oauth,
        GITHUB_OAUTH_CALLBACK_URL: 'http://triage.example.com/auth/callback',
      }),
    ).toThrow(/must be https unless it is on localhost/);
    expect(() =>
      loadConfig({
        ...required,
        ...oauth,
        GITHUB_OAUTH_CALLBACK_URL: 'https://triage.example.com/elsewhere',
      }),
    ).toThrow(/must end in \/auth\/callback/);
  });

  it('parses configurable scopes and rejects odd ones', () => {
    const auth = loadConfig({ ...required, ...oauth, GITHUB_OAUTH_SCOPES: 'repo, read:org' }).auth;
    expect(auth.mode === 'github' && auth.scopes).toEqual(['repo', 'read:org']);
    expect(() => loadConfig({ ...required, ...oauth, GITHUB_OAUTH_SCOPES: 'repo&x=1' })).toThrow(
      /GITHUB_OAUTH_SCOPES/,
    );
  });

  it('rejects a short session secret and a malformed repository', () => {
    expect(() => loadConfig({ ...required, ...oauth, SESSION_SECRET: 'short' })).toThrow(
      /SESSION_SECRET/,
    );
    expect(() => loadConfig({ ...required, ...oauth, REVIEW_REPOSITORY: 'widgets' })).toThrow(
      /REVIEW_REPOSITORY/,
    );
  });
});

describe('loadConfig', () => {
  it('applies defaults and uses PGlite when DATABASE_URL is unset', () => {
    expect(loadConfig(required)).toEqual({
      nodeEnv: 'development',
      server: {
        host: '127.0.0.1',
        port: 3000,
        allowedHosts: ['localhost:3000', '127.0.0.1:3000', '[::1]:3000'],
      },
      logLevel: 'info',
      database: { driver: 'pglite', dataDir: '.data/pglite' },
      github: { writeIntervalMs: 1000, webhookSecret: required.GITHUB_WEBHOOK_SECRET },
      triage: {
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        effort: 'medium',
        promptVersion: 'triage-v1',
        modelTimeoutMs: 60_000,
      },
      worker: { concurrency: 1, maxAttempts: 5, writeBackMode: 'github' },
      review: { priorityLabels: {}, writeBackDelayMs: 10_000 },
      auth: { mode: 'dev' },
      seedDemoData: false,
    });
  });

  it('reads the priority labels as a JSON object', () => {
    const config = loadConfig({
      ...required,
      PRIORITY_LABELS: '{"urgent":"P0","high":" P1 "}',
    });
    expect(config.review.priorityLabels).toEqual({ urgent: 'P0', high: 'P1' });
  });

  it('rejects priority labels that are not a map from known priorities to distinct labels', () => {
    for (const value of [
      'P1',
      '["P1"]',
      '{"critical":"P0"}',
      '{"high":""}',
      '{"high":"P1","low":"p1"}',
    ]) {
      expect(() => loadConfig({ ...required, PRIORITY_LABELS: value }), value).toThrow(
        /PRIORITY_LABELS/,
      );
    }
  });

  it('configures the write-back delay and mode', () => {
    const config = loadConfig({
      ...required,
      WRITE_BACK_DELAY_MS: '0',
      WRITE_BACK_MODE: 'dry-run',
    });
    expect(config.review.writeBackDelayMs).toBe(0);
    expect(config.worker.writeBackMode).toBe('dry-run');
    expect(() => loadConfig({ ...required, WRITE_BACK_MODE: 'yes' })).toThrow(/WRITE_BACK_MODE/);
  });

  it('seeds demo data only outside production', () => {
    expect(loadConfig({ ...required, SEED_DEMO_DATA: 'true' }).seedDemoData).toBe(true);
    expect(() =>
      loadConfig({ ...required, SEED_DEMO_DATA: 'true', NODE_ENV: 'production' }),
    ).toThrow(/SEED_DEMO_DATA/);
  });

  it('uses Postgres when DATABASE_URL is set', () => {
    const config = loadConfig({
      ...required,
      DATABASE_URL: 'postgres://app:secret@db.internal:5432/triage',
    });
    expect(config.database).toEqual({
      driver: 'postgres',
      url: 'postgres://app:secret@db.internal:5432/triage',
    });
  });

  it('treats empty values as unset', () => {
    const config = loadConfig({ ...required, DATABASE_URL: '', PORT: '', TRIAGE_MODEL: '' });
    expect(config.database.driver).toBe('pglite');
    expect(config.server.port).toBe(3000);
    expect(config.triage.model).toBe('claude-opus-5-5');
  });

  it('requires a webhook secret of reasonable length', () => {
    expect(() => loadConfig({ TRIAGE_PROVIDER: 'fake' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...required, GITHUB_WEBHOOK_SECRET: 'short' })).toThrow(
      /GITHUB_WEBHOOK_SECRET/,
    );
  });

  it('rejects a non-Postgres DATABASE_URL', () => {
    const env = { ...required, DATABASE_URL: 'mysql://localhost/triage' };
    expect(() => loadConfig(env)).toThrow(/DATABASE_URL/);
  });

  it('rejects an out-of-range PORT', () => {
    expect(() => loadConfig({ ...required, PORT: '70000' })).toThrow(/PORT/);
  });

  it('passes the GitHub token through when set', () => {
    expect(loadConfig({ ...required, GITHUB_TOKEN: 'ghp_example' }).github).toEqual({
      token: 'ghp_example',
      writeIntervalMs: 1000,
      webhookSecret: required.GITHUB_WEBHOOK_SECRET,
    });
  });
});

describe('triage configuration', () => {
  const load = (env: Record<string, string>) => loadProcessConfig(env).triage;

  it('requires a known provider', () => {
    expect(() => loadProcessConfig({})).toThrow(/TRIAGE_PROVIDER/);
    expect(() => load({ TRIAGE_PROVIDER: 'openai' })).toThrow(/TRIAGE_PROVIDER/);
  });

  it('defaults each provider to its current model id', () => {
    expect(load({ TRIAGE_PROVIDER: 'anthropic' }).model).toBe('claude-opus-5-5');
    expect(load({ TRIAGE_PROVIDER: 'bedrock', AWS_REGION: 'us-east-1' }).model).toBe(
      'anthropic.claude-opus-5-5',
    );
    expect(load({ TRIAGE_PROVIDER: 'fake' }).model).toBe('fake-triage-model');
  });

  it('accepts a model override and an effort level', () => {
    expect(
      load({
        TRIAGE_PROVIDER: 'anthropic',
        TRIAGE_MODEL: 'claude-sonnet-5-5',
        TRIAGE_EFFORT: 'low',
      }),
    ).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'low' });
    expect(() => load({ TRIAGE_PROVIDER: 'anthropic', TRIAGE_EFFORT: 'extreme' })).toThrow(
      /TRIAGE_EFFORT/,
    );
  });

  it('accepts only released prompt versions', () => {
    expect(
      load({ TRIAGE_PROVIDER: 'anthropic', TRIAGE_PROMPT_VERSION: 'triage-v1' }).promptVersion,
    ).toBe('triage-v1');
    expect(() => load({ TRIAGE_PROVIDER: 'anthropic', TRIAGE_PROMPT_VERSION: 'v9' })).toThrow(
      /TRIAGE_PROMPT_VERSION/,
    );
  });

  it('requires a region for Bedrock, from AWS_REGION or AWS_DEFAULT_REGION', () => {
    expect(() => load({ TRIAGE_PROVIDER: 'bedrock' })).toThrow(/AWS_REGION/);
    expect(load({ TRIAGE_PROVIDER: 'bedrock', AWS_DEFAULT_REGION: 'eu-west-1' }).awsRegion).toBe(
      'eu-west-1',
    );
  });

  it('refuses the fake provider in production', () => {
    expect(() => load({ TRIAGE_PROVIDER: 'fake', NODE_ENV: 'production' })).toThrow(
      /fake is for tests/,
    );
  });

  it('bounds the model timeout and worker settings', () => {
    const base = { TRIAGE_PROVIDER: 'fake' };
    expect(() => load({ ...base, TRIAGE_MODEL_TIMEOUT_MS: '10' })).toThrow(/TIMEOUT/);
    expect(() => loadProcessConfig({ ...base, TRIAGE_WORKER_CONCURRENCY: '-1' })).toThrow();
    expect(() => loadProcessConfig({ ...base, TRIAGE_MAX_ATTEMPTS: '0' })).toThrow();
    expect(loadProcessConfig({ ...base, TRIAGE_WORKER_CONCURRENCY: '0' }).worker).toEqual({
      concurrency: 0,
      maxAttempts: 5,
      writeBackMode: 'github',
    });
  });

  it('does not need the webhook secret for the standalone worker', () => {
    expect(loadProcessConfig({ TRIAGE_PROVIDER: 'fake' }).github).toEqual({
      writeIntervalMs: 1000,
    });
    expect(
      loadProcessConfig({ TRIAGE_PROVIDER: 'fake', GITHUB_WRITE_INTERVAL_MS: '250' }).github,
    ).toEqual({ writeIntervalMs: 250 });
    for (const value of ['-1', '60001', 'soon']) {
      expect(() =>
        loadProcessConfig({ TRIAGE_PROVIDER: 'fake', GITHUB_WRITE_INTERVAL_MS: value }),
      ).toThrow(/GITHUB_WRITE_INTERVAL_MS/);
    }
  });

  it('keeps provider credentials out of the configuration', () => {
    const config = loadConfig({
      ...required,
      ANTHROPIC_API_KEY: 'sk-ant-not-a-real-key',
      AWS_SECRET_ACCESS_KEY: 'not-a-real-secret',
    });
    expect(JSON.stringify(config)).not.toMatch(/not-a-real/);
  });
});
