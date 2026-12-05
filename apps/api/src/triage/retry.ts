import { parseArgs } from 'node:util';

import type { JobKind } from '@issue-triage/shared';
import { and, asc, eq, gt, gte, inArray, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import type { Database } from '../db/client.js';
import { triageJobs } from '../db/schema.js';

export interface RetryFailedOptions {
  kind: JobKind;
  /** Only jobs that failed at or after this time. */
  since?: Date | undefined;
  /** Count what would be reset, and change nothing. */
  dryRun?: boolean | undefined;
}

export interface RetryFailedResult {
  kind: JobKind;
  dryRun: boolean;
  /** Failed jobs of this kind (since `since`). */
  failed: number;
  /** Jobs reset to pending, or that would be with `dryRun`. */
  reset: number;
  /** Failed triage jobs left alone because a newer job for the same issue exists. */
  superseded: number;
  resetJobIds: number[];
}

/**
 * Puts failed jobs back in the queue: status `pending`, a fresh attempt budget, due now. For the
 * operator, once the cause (a bad credential, a GitHub outage) is fixed.
 *
 * It only ever touches `failed` rows, never `pending`, `running`, `succeeded`, or `cancelled`
 * ones. A failed row holds no lease (`failJob` releases it, and the
 * triage_jobs_running_has_lease check enforces that only running rows have one), so no worker can
 * still be acting on it: the worker that failed it presented its lease token to do so, and any
 * worker that lost the lease earlier finds the token gone. The reset clears the lease columns
 * again for good measure, and the next claim mints a new token, which is the fence for the new
 * run. `locked_by` is left as it is, so a retried write-back still counts as started and can't
 * be undone (see `writeBackUntouched`).
 *
 * One transaction: the candidate rows are locked with `for update`, and the update re-checks
 * `status = 'failed'`, so two operators running this at once can't reset a job twice (the second
 * waits for the first's lock, then finds the row pending and skips it).
 *
 * A failed triage job is only reset when it is the issue's newest triage job. Otherwise a newer
 * job has already run, is running, or is waiting (and the one-pending-job-per-issue index would
 * refuse a second), or the issue was closed and its jobs cancelled. Write-back jobs are one per
 * review; one whose review has been followed by a newer review cancels itself when it runs.
 */
export async function retryFailedJobs(
  db: Database,
  { kind, since, dryRun = false }: RetryFailedOptions,
): Promise<RetryFailedResult> {
  return db.transaction(async (tx) => {
    const newer = alias(triageJobs, 'newer');
    const supersededBy =
      kind === 'triage'
        ? sql<boolean>`exists (${tx
            .select({ id: newer.id })
            .from(newer)
            .where(
              and(
                eq(newer.issueId, triageJobs.issueId),
                eq(newer.kind, 'triage'),
                or(gt(newer.id, triageJobs.id), inArray(newer.status, ['pending', 'running'])),
              ),
            )})`
        : sql<boolean>`false`;
    const failed = await tx
      .select({ id: triageJobs.id, superseded: supersededBy })
      .from(triageJobs)
      .where(
        and(
          eq(triageJobs.kind, kind),
          eq(triageJobs.status, 'failed'),
          since ? gte(triageJobs.finishedAt, since) : undefined,
        ),
      )
      .orderBy(asc(triageJobs.id))
      .for('update', { of: triageJobs });

    const candidates = failed.filter((job) => !job.superseded).map((job) => job.id);
    let resetJobIds = candidates;
    if (!dryRun && candidates.length > 0) {
      const updated = await tx
        .update(triageJobs)
        .set({
          status: 'pending',
          attempts: 0,
          runAfter: sql`now()`,
          leaseToken: null,
          lockedUntil: null,
          // Kept: `locked_by` set is how undo knows a write-back was ever claimed, and so may
          // have changed labels on GitHub. Cleared along with `attempts`, the reset job would
          // look untouched and the reviewer could undo a review that is partly applied.
          finishedAt: null,
          updatedAt: sql`now()`,
        })
        .where(and(inArray(triageJobs.id, candidates), eq(triageJobs.status, 'failed')))
        .returning({ id: triageJobs.id });
      resetJobIds = updated.map((job) => job.id).sort((a, b) => a - b);
    }
    return {
      kind,
      dryRun,
      failed: failed.length,
      reset: resetJobIds.length,
      superseded: failed.length - candidates.length,
      resetJobIds,
    };
  });
}

export const JOBS_USAGE =
  'Usage: npm run jobs -- retry --kind triage|write-back [--since <ISO 8601 time>] [--dry-run]';

/** Parses `jobs` CLI arguments. Throws an Error with the usage on anything unexpected. */
export function parseJobsArgs(argv: readonly string[]): RetryFailedOptions {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      kind: { type: 'string' },
      since: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
  });
  if (positionals.length !== 1 || positionals[0] !== 'retry') {
    throw new Error(JOBS_USAGE);
  }
  const kinds: Record<string, JobKind> = { triage: 'triage', 'write-back': 'write_back' };
  const kind = values.kind === undefined ? undefined : kinds[values.kind];
  if (kind === undefined) {
    throw new Error(`--kind must be triage or write-back\n${JOBS_USAGE}`);
  }
  let since: Date | undefined;
  if (values.since !== undefined) {
    // An offset is required, so "since 09:00" can't silently mean the machine's local time.
    const iso = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;
    since = new Date(values.since);
    if (!iso.test(values.since) || Number.isNaN(since.getTime())) {
      throw new Error(`--since must be an ISO 8601 date or time with an offset\n${JOBS_USAGE}`);
    }
  }
  return { kind, since, dryRun: values['dry-run'] };
}

/** One line for the operator. */
export function describeRetry(result: RetryFailedResult): string {
  const kind = result.kind === 'write_back' ? 'write-back' : 'triage';
  const verb = result.dryRun ? 'would reset' : 'reset';
  const ids = result.resetJobIds.length > 0 ? ` (job ids: ${result.resetJobIds.join(', ')})` : '';
  return (
    `${result.dryRun ? '[dry run] ' : ''}${kind}: ${result.failed} failed, ${verb} ` +
    `${result.reset} to pending${ids}, ${result.superseded} left alone (superseded by a newer job)`
  );
}
