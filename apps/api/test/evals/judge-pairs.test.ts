import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { JudgeError, NO_JUDGE_USAGE } from '../../evals/judge.js';
import { judgePairs, pairCacheKey, type PairItem } from '../../evals/judging.js';
import { FakePairwiseJudge, type PairwiseJudge } from '../../evals/pairwise.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'issue-triage-pairs-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function pairs(count: number): PairItem[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `lumen-labs/lumen/case-${i}#0`,
    issue: { title: `Export crash ${i}`, body: 'Exporting a 200-page note crashes the app.' },
    keyPoints: ['PDF export crashes', 'Large notes'],
    left: `Exporting a 200-page note to PDF crashes the app (${i}).`,
    right: `Something unrelated (${i}).`,
  }));
}

/** Counts calls and the most in flight at once; each call waits a tick before answering. */
function countingJudge(fail?: (input: { a: string }) => Error | null) {
  const stats = { calls: 0, inFlight: 0, maxInFlight: 0 };
  const judge: PairwiseJudge = {
    modelId: 'counting-judge',
    promptVersion: 'pairwise-v1',
    async prefer(input) {
      stats.calls += 1;
      stats.inFlight += 1;
      stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      stats.inFlight -= 1;
      const error = fail?.(input) ?? null;
      if (error) {
        throw error;
      }
      return { preferred: 'A', rationale: 'r', usage: NO_JUDGE_USAGE };
    },
  };
  return { judge, stats };
}

describe('judgePairs', () => {
  it('caches pair verdicts, so a second run asks the judge nothing', async () => {
    const cacheDir = tempDir();
    const { judge, stats } = countingJudge();
    const items = pairs(3);

    const first = await judgePairs({ items, judge, effort: 'high', cacheDir });
    expect(stats.calls).toBe(6);
    expect(first.results.map((r) => r.cached)).toEqual([false, false, false]);
    expect(readdirSync(cacheDir)).toHaveLength(3);

    const second = await judgePairs({ items, judge, effort: 'high', cacheDir });
    expect(stats.calls).toBe(6);
    expect(second.results.map((r) => r.cached)).toEqual([true, true, true]);
    expect(second.results.map((r) => r.outcome)).toEqual(first.results.map((r) => r.outcome));
    expect(second.results.map((r) => r.id)).toEqual(items.map((item) => item.id));
  });

  it('misses the cache when the judge, its effort, or the pair changes', () => {
    const [item] = pairs(1);
    if (!item) {
      throw new Error('no pair');
    }
    const fake = new FakePairwiseJudge();
    const judge = { modelId: fake.modelId, promptVersion: fake.promptVersion };
    const key = pairCacheKey(judge, null, item);
    expect(pairCacheKey(judge, null, item)).toBe(key);
    expect(pairCacheKey({ ...judge, modelId: 'other' }, null, item)).not.toBe(key);
    expect(pairCacheKey({ ...judge, promptVersion: 'pairwise-v2' }, null, item)).not.toBe(key);
    expect(pairCacheKey(judge, 'high', item)).not.toBe(key);
    // Swapping the sides is a different question (the verdict says left or right).
    expect(pairCacheKey(judge, null, { ...item, left: item.right, right: item.left })).not.toBe(
      key,
    );
  });

  it('caches a judge failure but not an infrastructure error', async () => {
    const cacheDir = tempDir();
    const [bad, flaky] = pairs(2);
    if (!bad || !flaky) {
      throw new Error('no pairs');
    }
    let outage = true;
    const { judge, stats } = countingJudge((input) => {
      if (input.a === bad.left || input.a === bad.right) {
        return new JudgeError('The judge reply fails the schema', NO_JUDGE_USAGE);
      }
      return outage ? new Error('529 overloaded') : null;
    });

    const first = await judgePairs({ items: [bad, flaky], judge, effort: 'high', cacheDir });
    expect(first.results.map((r) => [r.id, r.cached, r.outcome.status])).toEqual([
      [bad.id, false, 'failed'],
    ]);
    expect(first.errors.map((e) => e.id)).toEqual([flaky.id]);

    outage = false;
    const callsBefore = stats.calls;
    const second = await judgePairs({ items: [bad, flaky], judge, effort: 'high', cacheDir });
    expect(second.errors).toEqual([]);
    expect(second.results.map((r) => [r.id, r.cached, r.outcome.status])).toEqual([
      [bad.id, true, 'failed'],
      [flaky.id, false, 'judged'],
    ]);
    // Only the flaky pair was asked again, in both orders.
    expect(stats.calls - callsBefore).toBe(2);
  });

  it('judges up to --concurrency pairs at once, keeping the input order', async () => {
    const serial = countingJudge();
    await judgePairs({ items: pairs(5), judge: serial.judge, effort: null, concurrency: 1 });
    expect(serial.stats.maxInFlight).toBe(1);

    const parallel = countingJudge();
    const items = pairs(5);
    const run = await judgePairs({ items, judge: parallel.judge, effort: null, concurrency: 3 });
    expect(parallel.stats.maxInFlight).toBe(3);
    expect(run.results.map((r) => r.id)).toEqual(items.map((item) => item.id));
  });
});
