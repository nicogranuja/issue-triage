import {
  queueQuerySchema,
  reviewRequestSchema,
  type ConflictResponse,
  type ErrorResponse,
  type PriorityLabels,
} from '@issue-triage/shared';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';

import type { ResolveReviewer } from '../auth/routes.js';
import type { Database } from '../db/client.js';
import { clientKey, RateLimiter, tooManyRequests, type RateLimit } from '../security/rate-limit.js';
import { record } from '../telemetry/metrics.js';
import {
  getSuggestionDetail,
  InvalidCursorError,
  listQueue,
  listRecentReviews,
  listRepositories,
} from './queries.js';
import {
  ReviewConflictError,
  ReviewNotFoundError,
  submitReview,
  undoReview,
  UnknownLabelsError,
} from './service.js';

export interface ReviewRoutesOptions {
  db: Database;
  priorityLabels: PriorityLabels;
  writeBackDelayMs: number;
  /** Who the reviewer is: a signed-in collaborator, or `local` in dev mode. */
  resolveReviewer: ResolveReviewer;
  /** Per signed-in reviewer; requests without a reviewer are limited per client. */
  rateLimit: RateLimit;
}

const idParamsSchema = z.object({
  id: z.coerce
    .number()
    .int()
    .positive()
    .max(2 ** 53 - 1),
});
const recentQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/** A short description of what failed validation, safe to return to the caller. */
function describeProblems(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => (issue.path.length > 0 ? `${issue.path.join('.')}: ` : '') + issue.message)
    .join('; ');
}

function parse<T extends z.ZodType>(
  schema: T,
  value: unknown,
  reply: FastifyReply,
  what: string,
): z.output<T> | null {
  const result = schema.safeParse(value);
  if (!result.success) {
    void reply.code(400).send({
      error: `Invalid ${what}: ${describeProblems(result.error)}`,
    } satisfies ErrorResponse);
    return null;
  }
  return result.data;
}

function sendReviewError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ReviewConflictError) {
    return reply.code(409).send({
      error: error.message,
      code: error.code,
      currentSuggestionId: error.currentSuggestionId,
    } satisfies ConflictResponse);
  }
  if (error instanceof ReviewNotFoundError) {
    return reply.code(404).send({ error: error.message } satisfies ErrorResponse);
  }
  if (error instanceof UnknownLabelsError) {
    return reply.code(422).send({ error: error.message } satisfies ErrorResponse);
  }
  throw error;
}

/**
 * The review API under `/api`: the queue, one suggestion in detail, and reviews.
 *
 * Every route needs a reviewer: a GitHub session whose user passed the collaborator check (401
 * without a session, 403 without access), or, in dev mode only, a request from this machine.
 * Reviews are recorded under the session's login. Requests that change data must be JSON (or
 * carry no body): a cross-site form can only send form encodings or text/plain, and a
 * cross-site `fetch` with JSON or DELETE needs a CORS preflight this API never grants.
 */
export const reviewRoutes: FastifyPluginAsync<ReviewRoutesOptions> = async (
  app,
  { db, priorityLabels, writeBackDelayMs, resolveReviewer, rateLimit },
) => {
  const reviewers = new WeakMap<object, string>();
  const limiter = new RateLimiter(rateLimit);
  app.addHook('onRequest', async (request, reply) => {
    const result = await resolveReviewer(request);
    // Keyed by the session's GitHub login (all of one reviewer's sessions share it), never by
    // anything the request names; without a reviewer, by client address.
    const retryAfter = limiter.hit(
      result.ok ? `reviewer:${result.login}` : `client:${clientKey(request.ip)}`,
    );
    if (retryAfter > 0) {
      return tooManyRequests(reply, retryAfter);
    }
    if (!result.ok) {
      return reply.code(result.status).send({ error: result.error } satisfies ErrorResponse);
    }
    reviewers.set(request, result.login);
  });
  const reviewerOf = (request: object): string => {
    const login = reviewers.get(request);
    if (login === undefined) {
      throw new Error('The review API ran a route without a reviewer');
    }
    return login;
  };

  app.addHook('preValidation', async (request, reply) => {
    if (request.method !== 'POST') {
      return;
    }
    const type = request.headers['content-type'] ?? '';
    if (!/^application\/json\s*(;|$)/i.test(type)) {
      return reply
        .code(415)
        .send({ error: 'Send the request body as application/json' } satisfies ErrorResponse);
    }
  });

  app.get('/api/queue', async (request, reply) => {
    const query = parse(queueQuerySchema, request.query, reply, 'query');
    if (!query) {
      return reply;
    }
    try {
      return await listQueue(db, query);
    } catch (error) {
      if (error instanceof InvalidCursorError) {
        return reply.code(400).send({ error: error.message } satisfies ErrorResponse);
      }
      throw error;
    }
  });

  app.get('/api/repositories', async () => listRepositories(db));

  app.get('/api/reviews', async (request, reply) => {
    const query = parse(recentQuerySchema, request.query, reply, 'query');
    return query ? listRecentReviews(db, query.limit) : reply;
  });

  app.get('/api/suggestions/:id', async (request, reply) => {
    const params = parse(idParamsSchema, request.params, reply, 'suggestion id');
    if (!params) {
      return reply;
    }
    const detail = await getSuggestionDetail(db, params.id, priorityLabels);
    if (!detail) {
      return reply.code(404).send({ error: `No suggestion ${params.id}` } satisfies ErrorResponse);
    }
    return detail;
  });

  app.post('/api/suggestions/:id/review', async (request, reply) => {
    const params = parse(idParamsSchema, request.params, reply, 'suggestion id');
    const body = params && parse(reviewRequestSchema, request.body, reply, 'review');
    if (!params || !body) {
      return reply;
    }
    try {
      const review = await submitReview(db, params.id, body, {
        priorityLabels,
        writeBackDelayMs,
        reviewerLogin: reviewerOf(request),
      });
      request.log.info(
        { suggestionId: params.id, decision: review.decision, writeBack: review.writeBack?.jobId },
        'suggestion reviewed',
      );
      record('reviews', { decision: review.decision });
      return { review };
    } catch (error) {
      return sendReviewError(reply, error);
    }
  });

  app.delete('/api/suggestions/:id/review', async (request, reply) => {
    const params = parse(idParamsSchema, request.params, reply, 'suggestion id');
    if (!params) {
      return reply;
    }
    try {
      await undoReview(db, params.id);
      request.log.info({ suggestionId: params.id }, 'review undone');
      record('reviewsUndone', {});
      return await reply.code(204).send();
    } catch (error) {
      return sendReviewError(reply, error);
    }
  });
};
