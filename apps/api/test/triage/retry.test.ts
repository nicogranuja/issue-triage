import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { DatabaseHandle } from '../../src/db/client.js';
import { writeBackUntouched } from '../../src/review/queries.js';
import { undoReview } from '../../src/review/service.js';
import {
  issues,
  repositories,
  reviews,
  triageJobs,
  triageSuggestions,
} from '../../src/db/schema.js';
import {
  claimJob,
  completeJob,
  enqueueTriageJob,
  enqueueWriteBackJob,
  failJob,
  type ClaimedJob,
} from '../../src/triage/queue.js';
import { describeRetry, parseJobsArgs, retryFailedJobs } from '../../src/triage/retry.js';
import { createMigratedTestDatabase } from '../helpers/database.js';
import { seedIssue, seedRepository, seedReview, seedSuggestion } from '../helpers/seed.js';

const claimOptions = { workerId: 'test-worker', leaseMs: 60_000 };

describe('retryFailedJobs', () => {
  let database: DatabaseHandle;
  const db = () => database.db;

  beforeAll(async () => {
    database = await createMigratedTestDatabase();
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await db().execute(
      sql`truncate ${triageJobs}, ${reviews}, ${triageSuggestions}, ${issues}, ${repositories} restart identity cascade`,
    );
  });

  async function newIssue(): Promise<number> {
    const repository = await seedRepository(db());
    return (await seedIssue(db(), repository.id)).id;
  }

  async function claim(kind: 'triage' | 'write_back' = 'triage'): Promise<ClaimedJob> {
    const job = await claimJob(db(), { ...claimOptions, kinds: [kind] });
    if (!job) {
      throw new Error('nothing to claim');
    }
    return job;
  }

  /** Enqueues a triage job for the issue, claims it, and fails it. */
  async function failedTriageJob(issueId: number): Promise<ClaimedJob> {
    await enqueueTriageJob(db(), issueId);
    const job = await claim();
    expect(await failJob(db(), job, 'Anthropic API key is missing')).toBe(true);
    return job;
  }

  async function row(jobId: number) {
    const [found] = await db().select().from(triageJobs).where(eq(triageJobs.id, jobId));
    if (!found) {
      throw new Error(`no job ${jobId}`);
    }
    return found;
  }

  it('resets failed jobs to pending with a fresh attempt budget, due now', async () => {
    const job = await failedTriageJob(await newIssue());
    await db().update(triageJobs).set({ attempts: 5 }).where(eq(triageJobs.id, job.jobId));

    const result = await retryFailedJobs(db(), { kind: 'triage' });

    expect(result).toEqual({
      kind: 'triage',
      dryRun: false,
      failed: 1,
      reset: 1,
      superseded: 0,
      resetJobIds: [job.jobId],
    });
    const reset = await row(job.jobId);
    expect(reset).toMatchObject({
      status: 'pending',
      attempts: 0,
      leaseToken: null,
      lockedUntil: null,
      finishedAt: null,
    });
    // Still marked as once claimed.
    expect(reset.lockedBy).toBe('test-worker');
    // Due now, so the next claim takes it.
    expect((await claim()).jobId).toBe(job.jobId);
  });

  it('never touches pending, running, succeeded, or cancelled jobs', async () => {
    const [running, done, waiting] = [await newIssue(), await newIssue(), await newIssue()];
    await enqueueTriageJob(db(), done);
    expect(await completeJob(db(), await claim())).toBe(true);
    await enqueueTriageJob(db(), running);
    const runningJob = await claim();
    await enqueueTriageJob(db(), waiting);
    const before = await db().select().from(triageJobs).orderBy(triageJobs.id);

    expect(await retryFailedJobs(db(), { kind: 'triage' })).toMatchObject({ failed: 0, reset: 0 });

    expect(await db().select().from(triageJobs).orderBy(triageJobs.id)).toEqual(before);
    // The running job keeps its lease and can still finish.
    expect(await completeJob(db(), runningJob)).toBe(true);
  });

  it('leaves a failed triage job alone when the issue has a newer job', async () => {
    const twiceFailed = await newIssue();
    const first = await failedTriageJob(twiceFailed);
    const second = await failedTriageJob(twiceFailed);

    const pendingNewer = await newIssue();
    const oldFailure = await failedTriageJob(pendingNewer);
    await enqueueTriageJob(db(), pendingNewer);

    const result = await retryFailedJobs(db(), { kind: 'triage' });

    expect(result).toMatchObject({ failed: 3, reset: 1, superseded: 2 });
    expect(result.resetJobIds).toEqual([second.jobId]);
    expect((await row(oldFailure.jobId)).status).toBe('failed');
    expect((await row(first.jobId)).status).toBe('failed');
  });

  it('only resets jobs that failed since --since', async () => {
    const old = await failedTriageJob(await newIssue());
    await db()
      .update(triageJobs)
      .set({ finishedAt: new Date('2026-01-01T00:00:00Z') })
      .where(eq(triageJobs.id, old.jobId));
    const recent = await failedTriageJob(await newIssue());

    const result = await retryFailedJobs(db(), {
      kind: 'triage',
      since: new Date('2026-06-01T00:00:00Z'),
    });

    expect(result).toMatchObject({ failed: 1, reset: 1, resetJobIds: [recent.jobId] });
    expect((await row(old.jobId)).status).toBe('failed');
  });

  it('changes nothing in dry-run mode', async () => {
    const job = await failedTriageJob(await newIssue());
    const before = await row(job.jobId);

    const result = await retryFailedJobs(db(), { kind: 'triage', dryRun: true });

    expect(result).toMatchObject({ dryRun: true, failed: 1, reset: 1, resetJobIds: [job.jobId] });
    expect(describeRetry(result)).toBe(
      `[dry run] triage: 1 failed, would reset 1 to pending (job ids: ${job.jobId}), 0 left alone (superseded by a newer job)`,
    );
    expect(await row(job.jobId)).toEqual(before);
  });

  it('resets write-back jobs only with --kind write-back', async () => {
    const issueId = await newIssue();
    const suggestion = await seedSuggestion(db(), issueId);
    const review = await seedReview(db(), suggestion.id);
    await enqueueWriteBackJob(db(), { issueId, reviewId: review.id, delayMs: 0 });
    const writeBack = await claim('write_back');
    await failJob(db(), writeBack, 'GitHub returned 401');
    const triage = await failedTriageJob(await newIssue());

    expect(await retryFailedJobs(db(), { kind: 'write_back' })).toMatchObject({
      failed: 1,
      reset: 1,
      resetJobIds: [writeBack.jobId],
    });
    expect((await row(triage.jobId)).status).toBe('failed');
    expect((await row(writeBack.jobId)).status).toBe('pending');
    // It may have changed labels before it failed, so it still counts as started: no undo.
    expect(writeBackUntouched(await row(writeBack.jobId))).toBe(false);
    await expect(undoReview(db(), suggestion.id)).rejects.toMatchObject({
      code: 'write_back_started',
    });
  });

  it('keeps the old lease fenced off: only the next claim can finish the job', async () => {
    const failed = await failedTriageJob(await newIssue());
    await retryFailedJobs(db(), { kind: 'triage' });

    // The worker that failed the job (or any stale one) can't write to it any more.
    expect(await completeJob(db(), failed)).toBe(false);
    expect(await failJob(db(), failed, 'late')).toBe(false);
    const next = await claim();
    expect(next.jobId).toBe(failed.jobId);
    expect(next.leaseToken).not.toBe(failed.leaseToken);
    expect(next.attempts).toBe(1);
    expect(await completeJob(db(), next)).toBe(true);
  });

  it('resets each job once when two retries run at the same time', async () => {
    const jobs = [await failedTriageJob(await newIssue()), await failedTriageJob(await newIssue())];

    const results = await Promise.all([
      retryFailedJobs(db(), { kind: 'triage' }),
      retryFailedJobs(db(), { kind: 'triage' }),
    ]);

    expect(results.reduce((sum, result) => sum + result.reset, 0)).toBe(jobs.length);
    // A second run finds nothing left to reset.
    expect(await retryFailedJobs(db(), { kind: 'triage' })).toMatchObject({ failed: 0, reset: 0 });
  });
});

describe('parseJobsArgs', () => {
  it('parses the retry command', () => {
    expect(parseJobsArgs(['retry', '--kind', 'write-back'])).toEqual({
      kind: 'write_back',
      since: undefined,
      dryRun: false,
    });
    expect(
      parseJobsArgs(['retry', '--kind', 'triage', '--since', '2026-12-01T09:00:00Z', '--dry-run']),
    ).toEqual({ kind: 'triage', since: new Date('2026-12-01T09:00:00Z'), dryRun: true });
    expect(parseJobsArgs(['retry', '--kind=triage', '--since=2026-12-01']).since).toEqual(
      new Date('2026-12-01T00:00:00Z'),
    );
  });

  it('refuses anything else, with the usage', () => {
    expect(() => parseJobsArgs([])).toThrow(/Usage/);
    expect(() => parseJobsArgs(['purge', '--kind', 'triage'])).toThrow(/Usage/);
    expect(() => parseJobsArgs(['retry'])).toThrow(/--kind/);
    expect(() => parseJobsArgs(['retry', '--kind', 'write_back'])).toThrow(/--kind/);
    expect(() => parseJobsArgs(['retry', '--kind', 'triage', '--since', 'yesterday'])).toThrow(
      /--since/,
    );
    // No offset: ambiguous.
    expect(() =>
      parseJobsArgs(['retry', '--kind', 'triage', '--since', '2026-12-01T09:00']),
    ).toThrow(/--since/);
    expect(() => parseJobsArgs(['retry', '--kind', 'triage', '--force'])).toThrow();
  });
});
