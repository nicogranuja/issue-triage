import type { HealthResponse, ReadinessResponse } from '@issue-triage/shared';
import { sql } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';

import type { Database } from '../db/client.js';

/** How long the readiness check waits for the database before it answers 503. */
export const DEFAULT_READINESS_TIMEOUT_MS = 2000;

export interface HealthRouteOptions {
  db: Database;
  /** Deadline for the database round trip. Tests pass a small one. */
  readinessTimeoutMs?: number;
}

/** Resolves true if the database answers `select 1` within `timeoutMs`, false otherwise. */
async function databaseAnswers(db: Database, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, timeoutMs);
  });
  const roundTrip = db.execute(sql`select 1`).then(
    () => true,
    () => false,
  );
  try {
    return await Promise.race([roundTrip, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Liveness and readiness checks.
 *
 * - `/healthz` (liveness) answers as long as the process can serve requests; it never touches
 *   the database, so a database outage doesn't get the process restarted.
 * - `/readyz` (readiness) also makes one database round trip with a short deadline: 200 when it
 *   answers, 503 when it fails or is too slow, so a load balancer stops sending traffic. It says
 *   only up or down: never the error, the driver, or how long the query took.
 */
export const healthRoutes: FastifyPluginAsync<HealthRouteOptions> = async (
  app,
  { db, readinessTimeoutMs = DEFAULT_READINESS_TIMEOUT_MS },
) => {
  app.get('/healthz', async (): Promise<HealthResponse> => ({ status: 'ok' }));
  app.get('/readyz', async (_request, reply): Promise<ReadinessResponse> => {
    void reply.header('cache-control', 'no-store');
    if (await databaseAnswers(db, readinessTimeoutMs)) {
      return { status: 'ready' };
    }
    return reply.code(503).send({ status: 'unavailable' });
  });
};
