import { PRIORITIES, type PriorityLabels } from '@issue-triage/shared';
import { z } from 'zod';

import { DEFAULT_WRITE_INTERVAL_MS } from './github/pacing.js';
import { LOG_MESSAGE } from './logging.js';
import { allowedHosts } from './security/hosts.js';
import { PROMPT_VERSION, PROMPT_VERSIONS, type PromptVersion } from './triage/prompt.js';
import {
  TRIAGE_EFFORTS,
  TRIAGE_PROVIDERS,
  type TriageEffort,
  type TriageProvider,
} from './triage/model.js';

export const WRITE_BACK_MODES = ['github', 'dry-run'] as const;
export type WriteBackMode = (typeof WRITE_BACK_MODES)[number];

/** `PRIORITY_LABELS`: a JSON object from priority to the label that stands for it on GitHub. */
export const priorityLabelsSchema = z
  .string()
  .transform((value, ctx) => {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      ctx.addIssue({ code: 'custom', message: 'must be a JSON object, like {"high":"P1"}' });
      return z.NEVER;
    }
  })
  .pipe(z.partialRecord(z.enum(PRIORITIES), z.string().trim().min(1).max(100)))
  .refine(
    (labels) => {
      const names = Object.values(labels);
      return new Set(names.map((name) => name.toLowerCase())).size === names.length;
    },
    { error: 'maps two priorities to the same label' },
  );

const databaseEnvSchema = z.object({
  /** When set, connect to this Postgres server. When unset, use an embedded PGlite database. */
  DATABASE_URL: z
    .url({ protocol: /^postgres(ql)?$/, error: 'must be a postgres:// URL' })
    .optional(),
  /** Where PGlite keeps its files. `memory://` keeps everything in memory. */
  PGLITE_DATA_DIR: z.string().min(1).default('.data/pglite'),
});

/**
 * What the triage worker needs. Provider credentials are deliberately absent: the Anthropic SDK
 * reads `ANTHROPIC_API_KEY` itself, and the Bedrock client uses the standard AWS credential
 * chain, so secrets never pass through this object (or anything that might log it).
 */
const processEnvSchema = databaseEnvSchema
  .extend({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    /** Read access to repository labels. Optional: public repositories work without it. */
    GITHUB_TOKEN: z.string().min(1).optional(),
    /**
     * Minimum gap between this process's GitHub writes (label adds and removes). GitHub asks for
     * at least a second between mutating requests; reads are not paced.
     */
    GITHUB_WRITE_INTERVAL_MS: z.coerce
      .number()
      .int()
      .min(0)
      .max(60_000)
      .default(DEFAULT_WRITE_INTERVAL_MS),
    TRIAGE_PROVIDER: z.enum(TRIAGE_PROVIDERS),
    /** Overrides the provider's default model id. */
    TRIAGE_MODEL: z.string().min(1).optional(),
    TRIAGE_EFFORT: z.enum(TRIAGE_EFFORTS).default('medium'),
    /** Which prompt version triage uses (see `triage/prompt.ts`). */
    TRIAGE_PROMPT_VERSION: z.enum(PROMPT_VERSIONS).default(PROMPT_VERSION),
    /** Per request to the model; the SDK retries timeouts, within the job's overall deadline. */
    TRIAGE_MODEL_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(60_000),
    /** Concurrent jobs in this process. 0 runs no worker here (for example, API-only servers). */
    TRIAGE_WORKER_CONCURRENCY: z.coerce.number().int().min(0).max(32).default(1),
    TRIAGE_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
    /**
     * `github` applies reviews to GitHub; `dry-run` only works out the change, from the labels
     * stored here, and records it without calling GitHub (local development, demos).
     */
    WRITE_BACK_MODE: z.enum(WRITE_BACK_MODES).default('github'),
    AWS_REGION: z.string().min(1).optional(),
    AWS_DEFAULT_REGION: z.string().min(1).optional(),
  })
  .superRefine((env, ctx) => {
    if (env.TRIAGE_PROVIDER === 'bedrock' && !(env.AWS_REGION ?? env.AWS_DEFAULT_REGION)) {
      ctx.addIssue({
        code: 'custom',
        path: ['AWS_REGION'],
        message: 'is required when TRIAGE_PROVIDER=bedrock',
      });
    }
    if (env.TRIAGE_PROVIDER === 'fake' && env.NODE_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['TRIAGE_PROVIDER'],
        message: 'fake is for tests and local development, not production',
      });
    }
  });

/** The GitHub sign-in settings: all set (sign-in on) or none (dev mode, the local reviewer). */
export const OAUTH_VARIABLES = [
  'GITHUB_OAUTH_CLIENT_ID',
  'GITHUB_OAUTH_CLIENT_SECRET',
  'GITHUB_OAUTH_CALLBACK_URL',
  'SESSION_SECRET',
  'REVIEW_REPOSITORY',
] as const;

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Whether a URL is on this machine, where cookies can't be `Secure` over plain http. */
export function isLocalUrl(url: URL): boolean {
  return LOOPBACK_HOSTNAMES.has(url.hostname);
}

const serverEnvSchema = processEnvSchema
  .safeExtend({
    GITHUB_OAUTH_CLIENT_ID: z.string().trim().min(1).optional(),
    GITHUB_OAUTH_CLIENT_SECRET: z.string().trim().min(1).optional(),
    /** The callback URL registered on the OAuth app, ending in `/auth/callback`. */
    GITHUB_OAUTH_CALLBACK_URL: z
      .url({ protocol: /^https?$/, error: 'must be an http(s) URL' })
      .refine((value) => new URL(value).pathname === '/auth/callback', {
        error: 'must end in /auth/callback',
      })
      .refine((value) => value.startsWith('https:') || isLocalUrl(new URL(value)), {
        error: 'must be https unless it is on localhost',
      })
      .optional(),
    /** Signs the session cookies. */
    SESSION_SECRET: z.string().min(32, 'must be at least 32 characters').optional(),
    /** Who may review: collaborators with write (or triage) access to this `owner/name`. */
    REVIEW_REPOSITORY: z
      .string()
      .regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/, 'must look like owner/name')
      .optional(),
    /**
     * OAuth scopes to request, separated by spaces or commas. None is enough for a public
     * `REVIEW_REPOSITORY`; a private one needs `repo`.
     */
    GITHUB_OAUTH_SCOPES: z
      .string()
      .default('')
      .transform((value) => value.split(/[\s,]+/).filter(Boolean))
      .pipe(z.array(z.string().regex(/^[a-z:_]{1,40}$/, 'must be GitHub scope names'))),
    /** How long a sign-in lasts. The collaborator check runs again at the next sign-in. */
    SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(24).default(8),
    HOST: z.string().min(1).default('127.0.0.1'),
    /**
     * Extra `Host` header values to accept, comma separated, as `name` or `name:port` (the
     * DNS-rebinding check; see `security/hosts.ts`). The app's own names are always accepted.
     */
    ALLOWED_HOSTS: z
      .string()
      .default('')
      .transform((value) => value.split(/[\s,]+/).filter(Boolean))
      .pipe(
        z.array(
          z
            .string()
            .regex(
              /^([a-z0-9-]+(\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])(:\d{1,5})?$/i,
              'must be host names, optionally with a port',
            ),
        ),
      ),
    PORT: z.coerce.number().int().min(0).max(65_535).default(3000),
    /** Serve the web app's build from this directory (the container image sets it). */
    WEB_DIST_DIR: z.string().min(1).optional(),
    /** Shared secret configured on the GitHub webhook; used to verify `X-Hub-Signature-256`. */
    GITHUB_WEBHOOK_SECRET: z.string().min(16, 'must be at least 16 characters'),
    /** Which label each priority writes to GitHub. Unset: priorities are not written. */
    PRIORITY_LABELS: priorityLabelsSchema.optional(),
    /** How long a review waits before it is written to GitHub: the window for undo. */
    WRITE_BACK_DELAY_MS: z.coerce.number().int().min(0).max(300_000).default(10_000),
    /** Load the demo repositories into an empty database on startup (development only). */
    SEED_DEMO_DATA: z.stringbool().default(false),
  })
  .superRefine((env, ctx) => {
    const missing = OAUTH_VARIABLES.filter((name) => env[name] === undefined);
    if (missing.length > 0 && missing.length < OAUTH_VARIABLES.length) {
      for (const name of missing) {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message: `is required with the other GitHub sign-in settings (${OAUTH_VARIABLES.join(', ')}), or unset them all for dev mode`,
        });
      }
    }
    if (missing.length === OAUTH_VARIABLES.length && env.NODE_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['GITHUB_OAUTH_CLIENT_ID'],
        message: 'GitHub sign-in is required in production (dev mode is for local development)',
      });
    }
    if (env.SEED_DEMO_DATA && env.NODE_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['SEED_DEMO_DATA'],
        message: 'demo data is for local development, not production',
      });
    }
  });

/**
 * Default model per provider. Bedrock goes through the `bedrock-mantle` endpoint (the SDK's
 * `AnthropicBedrockMantle`), which takes the bare `anthropic.` model id: per Bedrock's model card
 * for Claude Opus 5.5, geo (`us.`) and global (`global.`) inference profile ids are "N/A" there,
 * and in-Region inference is offered in us-east-1, ap-southeast-4, and us-gov-west-1. Those
 * prefixed ids are for the `bedrock-runtime` endpoint, which this app doesn't use.
 * https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-opus-5-5.html
 */
export const DEFAULT_TRIAGE_MODELS: Record<TriageProvider, string> = {
  anthropic: 'claude-opus-5-5',
  bedrock: 'anthropic.claude-opus-5-5',
  fake: 'fake-triage-model',
};

export type DatabaseConfig =
  { driver: 'postgres'; url: string } | { driver: 'pglite'; dataDir: string };

export interface TriageConfig {
  provider: TriageProvider;
  model: string;
  effort: TriageEffort;
  promptVersion: PromptVersion;
  modelTimeoutMs: number;
  /** Set when the provider is Bedrock. */
  awsRegion?: string;
}

export interface WorkerConfig {
  /** Jobs run concurrently by this process; 0 means no worker. */
  concurrency: number;
  maxAttempts: number;
  writeBackMode: WriteBackMode;
}

/** Configuration for a process that runs triage jobs: the worker, or the API with a worker. */
export interface ProcessConfig {
  nodeEnv: 'development' | 'test' | 'production';
  logLevel: z.infer<typeof processEnvSchema>['LOG_LEVEL'];
  database: DatabaseConfig;
  triage: TriageConfig;
  worker: WorkerConfig;
  github: { token?: string; writeIntervalMs: number };
}

/**
 * How reviewers are identified. `github`: GitHub sign-in, with sessions. `dev`: no sign-in;
 * every review is by the `local` reviewer, and only requests from this machine are served.
 */
export type AuthConfig =
  | {
      mode: 'github';
      clientId: string;
      clientSecret: string;
      callbackUrl: string;
      sessionSecret: string;
      repository: { owner: string; name: string };
      scopes: string[];
      sessionTtlMs: number;
      /** `Secure` cookies, except when the app runs on localhost over http. */
      secureCookies: boolean;
    }
  | { mode: 'dev' };

/** Validated runtime configuration of the API server. Built once at startup, passed down. */
export interface Config extends ProcessConfig {
  server: {
    host: string;
    port: number;
    /** `Host` header values the API answers (the DNS-rebinding check). */
    allowedHosts: string[];
    /** The web app's build, served at `/` when set. */
    webDistDir?: string;
  };
  github: { token?: string; writeIntervalMs: number; webhookSecret: string };
  review: { priorityLabels: PriorityLabels; writeBackDelayMs: number };
  auth: AuthConfig;
  seedDemoData: boolean;
}

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
  /** Validation messages name the variable and the rule, never the value. */
  get [LOG_MESSAGE](): string {
    return this.message;
  }
}

/**
 * Validates environment variables against a schema. Empty values count as unset, so a blank
 * `KEY=` line in `.env` falls back to the default instead of failing validation.
 */
function parseEnv<T extends z.ZodType>(schema: T, env: NodeJS.ProcessEnv): z.output<T> {
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
  const result = schema.safeParse(present);
  if (!result.success) {
    throw new ConfigError(`Invalid configuration:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

function toDatabaseConfig(env: z.output<typeof databaseEnvSchema>): DatabaseConfig {
  return env.DATABASE_URL
    ? { driver: 'postgres', url: env.DATABASE_URL }
    : { driver: 'pglite', dataDir: env.PGLITE_DATA_DIR };
}

function toProcessConfig(env: z.output<typeof processEnvSchema>): ProcessConfig {
  const awsRegion = env.AWS_REGION ?? env.AWS_DEFAULT_REGION;
  return {
    nodeEnv: env.NODE_ENV,
    logLevel: env.LOG_LEVEL,
    database: toDatabaseConfig(env),
    triage: {
      provider: env.TRIAGE_PROVIDER,
      model: env.TRIAGE_MODEL ?? DEFAULT_TRIAGE_MODELS[env.TRIAGE_PROVIDER],
      effort: env.TRIAGE_EFFORT,
      promptVersion: env.TRIAGE_PROMPT_VERSION,
      modelTimeoutMs: env.TRIAGE_MODEL_TIMEOUT_MS,
      ...(env.TRIAGE_PROVIDER === 'bedrock' && awsRegion && { awsRegion }),
    },
    worker: {
      concurrency: env.TRIAGE_WORKER_CONCURRENCY,
      maxAttempts: env.TRIAGE_MAX_ATTEMPTS,
      writeBackMode: env.WRITE_BACK_MODE,
    },
    github: {
      ...(env.GITHUB_TOKEN && { token: env.GITHUB_TOKEN }),
      writeIntervalMs: env.GITHUB_WRITE_INTERVAL_MS,
    },
  };
}

/** Loads only what the database tooling (migrations) needs. */
export function loadDatabaseConfig(env: NodeJS.ProcessEnv = process.env): DatabaseConfig {
  return toDatabaseConfig(parseEnv(databaseEnvSchema, env));
}

/** Loads the configuration of the standalone worker process. */
export function loadProcessConfig(env: NodeJS.ProcessEnv = process.env): ProcessConfig {
  return toProcessConfig(parseEnv(processEnvSchema, env));
}

/** Loads the configuration of the API server. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = parseEnv(serverEnvSchema, env);
  const base = toProcessConfig(parsed);
  const auth = toAuthConfig(parsed);
  return {
    ...base,
    server: {
      host: parsed.HOST,
      port: parsed.PORT,
      allowedHosts: allowedHosts({
        port: parsed.PORT,
        ...(auth.mode === 'github' && { callbackUrl: auth.callbackUrl }),
        extra: parsed.ALLOWED_HOSTS,
      }),
      ...(parsed.WEB_DIST_DIR && { webDistDir: parsed.WEB_DIST_DIR }),
    },
    github: { ...base.github, webhookSecret: parsed.GITHUB_WEBHOOK_SECRET },
    review: {
      priorityLabels: parsed.PRIORITY_LABELS ?? {},
      writeBackDelayMs: parsed.WRITE_BACK_DELAY_MS,
    },
    auth,
    seedDemoData: parsed.SEED_DEMO_DATA,
  };
}

function toAuthConfig(env: z.output<typeof serverEnvSchema>): AuthConfig {
  const {
    GITHUB_OAUTH_CLIENT_ID: clientId,
    GITHUB_OAUTH_CLIENT_SECRET: clientSecret,
    GITHUB_OAUTH_CALLBACK_URL: callbackUrl,
    SESSION_SECRET: sessionSecret,
    REVIEW_REPOSITORY: repository,
  } = env;
  if (!clientId || !clientSecret || !callbackUrl || !sessionSecret || !repository) {
    return { mode: 'dev' };
  }
  const [owner = '', name = ''] = repository.split('/');
  return {
    mode: 'github',
    clientId,
    clientSecret,
    callbackUrl,
    sessionSecret,
    repository: { owner, name },
    scopes: env.GITHUB_OAUTH_SCOPES,
    sessionTtlMs: env.SESSION_TTL_HOURS * 60 * 60 * 1000,
    secureCookies: !isLocalUrl(new URL(callbackUrl)),
  };
}
