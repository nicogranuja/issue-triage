import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import type { Database, Transaction } from '../db/client.js';
import { limitByClient, type RateLimit } from '../security/rate-limit.js';
import type { WEBHOOK_EVENTS } from '../telemetry/metrics.js';
import { record, type WEBHOOK_OUTCOMES } from '../telemetry/metrics.js';
import { claimDelivery } from './deliveries.js';
import { applyIssuesEvent } from './issues.js';
import { applyLabelEvent } from './labels.js';
import {
  isHandledIssueAction,
  isLabelAction,
  issuesEventSchema,
  labelEventSchema,
  readAction,
} from './payloads.js';
import { SIGNATURE_HEADER, verifySignature } from './signature.js';

export interface GithubWebhookOptions {
  db: Database;
  secret: string;
  /** Per client, before the body is read: bad signatures can't make it hash without limit. */
  rateLimit: RateLimit;
}

/** Body of every 2xx webhook response. */
export interface WebhookResponse {
  status: 'processed' | 'ignored' | 'duplicate';
}

const deliveryHeadersSchema = z.object({
  'x-github-delivery': z.string().min(1).max(128),
  'x-github-event': z.string().min(1).max(64),
});

interface HandledDelivery {
  status: WebhookResponse['status'];
  /** Log context describing what was applied. */
  details?: Record<string, unknown> | undefined;
}

/** The `event` label: the events this app handles, and `other` for the rest (bounded). */
function eventLabel(event: string): (typeof WEBHOOK_EVENTS)[number] {
  return event === 'issues' || event === 'label' || event === 'ping' ? event : 'other';
}

function count(
  event: (typeof WEBHOOK_EVENTS)[number],
  outcome: (typeof WEBHOOK_OUTCOMES)[number],
): void {
  record('webhookDeliveries', { event, outcome });
}

/** What to do with a verified delivery, decided before opening a transaction. */
type DeliveryPlan =
  | { kind: 'process'; apply: (tx: Transaction) => Promise<Record<string, unknown>> }
  | { kind: 'ignore' }
  | { kind: 'reject'; error: z.ZodError };

function planDelivery(event: string, action: string | null, payload: unknown): DeliveryPlan {
  if (event === 'issues' && isHandledIssueAction(action)) {
    const parsed = issuesEventSchema.safeParse(payload);
    if (!parsed.success) {
      return { kind: 'reject', error: parsed.error };
    }
    return {
      kind: 'process',
      apply: async (tx) => ({
        issueNumber: parsed.data.issue.number,
        repository: parsed.data.repository.full_name,
        ...(await applyIssuesEvent(tx, parsed.data)),
      }),
    };
  }
  if (event === 'label' && isLabelAction(action)) {
    const parsed = labelEventSchema.safeParse(payload);
    if (!parsed.success) {
      return { kind: 'reject', error: parsed.error };
    }
    return {
      kind: 'process',
      apply: async (tx) => ({
        repository: parsed.data.repository.full_name,
        ...(await applyLabelEvent(tx, parsed.data)),
      }),
    };
  }
  // Everything else (ping, other events, other actions) is acknowledged and recorded.
  return { kind: 'ignore' };
}

/**
 * `POST /webhooks/github`: verifies the signature, deduplicates by delivery id, mirrors issue
 * events into the database, queues issues for triage, and refreshes a repository's labels when
 * they change.
 */
export const githubWebhookRoutes: FastifyPluginAsync<GithubWebhookOptions> = async (
  app,
  { db, secret, rateLimit },
) => {
  // `onRequest` runs before the body is read, so a limited client costs neither the upload nor
  // the HMAC.
  app.addHook('onRequest', limitByClient(rateLimit));

  // The signature covers the exact bytes GitHub sent, so this plugin receives JSON bodies as raw
  // Buffers and parses them only after verifying. Plugin encapsulation keeps other routes on the
  // default parser. Issue payloads stay well under Fastify's default 1 MiB body limit.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => {
    done(null, body);
  });

  app.post('/webhooks/github', async (request, reply) => {
    const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const signature = request.headers[SIGNATURE_HEADER];
    if (!verifySignature(secret, rawBody, typeof signature === 'string' ? signature : undefined)) {
      request.log.warn(
        { signature: signature === undefined ? 'missing' : 'invalid' },
        'rejected webhook: bad signature',
      );
      // Headers aren't trusted before the signature checks out: the event is `unknown`.
      count('unknown', 'bad_signature');
      return reply.code(401).send({ error: 'Invalid or missing signature' });
    }

    const headers = deliveryHeadersSchema.safeParse(request.headers);
    if (!headers.success) {
      count('unknown', 'bad_request');
      return reply.code(400).send({ error: 'Missing X-GitHub-Delivery or X-GitHub-Event header' });
    }
    const deliveryId = headers.data['x-github-delivery'];
    const event = headers.data['x-github-event'];

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      count(eventLabel(event), 'bad_request');
      return reply.code(400).send({ error: 'Body is not valid JSON' });
    }

    const action = readAction(payload);
    const log = request.log.child({ deliveryId, event, action });
    const plan = planDelivery(event, action, payload);
    if (plan.kind === 'reject') {
      // Not recorded as delivered, so GitHub shows the failure and it can be redelivered once
      // the schema is fixed.
      // The path (schema keys and array indexes), the kind of problem, and the expected type:
      // never zod's message, so no current or future message can quote a payload value.
      const problems = plan.error.issues.slice(0, 10).map((issue) => ({
        path: issue.path.map(String).join('.'),
        code: issue.code,
        ...(issue.code === 'invalid_type' && { expected: issue.expected }),
      }));
      log.warn({ problems }, 'rejected webhook: unexpected payload');
      count(eventLabel(event), 'bad_request');
      return reply.code(400).send({ error: `Unexpected ${event} payload` });
    }

    const { status, details } = await db.transaction(async (tx): Promise<HandledDelivery> => {
      const outcome = plan.kind === 'process' ? 'processed' : 'ignored';
      const claimed = await claimDelivery(tx, { deliveryId, event, action, outcome });
      if (!claimed) {
        return { status: 'duplicate' };
      }
      const details = plan.kind === 'process' ? await plan.apply(tx) : undefined;
      return { status: outcome, details };
    });

    // Logged after commit, so a line here means the outcome is durable.
    log.info({ status, ...details }, 'webhook handled');
    count(eventLabel(event), status);
    return reply.code(200).send({ status } satisfies WebhookResponse);
  });
};
