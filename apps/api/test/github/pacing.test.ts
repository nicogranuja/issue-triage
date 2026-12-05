import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GitHubClient } from '../../src/github/client.js';
import { DEFAULT_WRITE_INTERVAL_MS, WritePacer } from '../../src/github/pacing.js';

const ISSUE = {
  number: 42,
  state: 'open',
  labels: [],
  updated_at: '2026-11-01T12:00:00Z',
};

/** A fetch that answers at once and records each request's method and time. */
function recordingFetch() {
  const calls: { method: string; at: number }[] = [];
  const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ method, at: Date.now() });
    return method === 'DELETE'
      ? new Response(null, { status: 200 })
      : new Response(JSON.stringify(method === 'GET' ? ISSUE : []), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

describe('GitHub write pacing', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-05T12:00:00Z') });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("defaults to GitHub's one second between writes", () => {
    expect(DEFAULT_WRITE_INTERVAL_MS).toBe(1000);
    expect(new WritePacer().minIntervalMs).toBe(1000);
  });

  it('sends label writes one at a time, a full gap apart, and never delays reads', async () => {
    const { fetch, calls } = recordingFetch();
    const client = new GitHubClient({ fetch, writePacer: new WritePacer(1000) });
    const start = Date.now();

    const writes = Promise.all([
      client.addLabels('lumen-labs', 'lumen', 42, ['bug']),
      client.removeLabel('lumen-labs', 'lumen', 42, 'triage'),
      client.addLabels('lumen-labs', 'lumen', 43, ['docs']),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.map((call) => call.method)).toEqual(['POST']);

    // A read in the middle of the queue goes straight out.
    await client.getIssue('lumen-labs', 'lumen', 42);
    expect(calls.map((call) => call.method)).toEqual(['POST', 'GET']);

    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.map((call) => call.method)).toEqual(['POST', 'GET', 'DELETE']);
    await vi.advanceTimersByTimeAsync(1000);
    await writes;

    expect(calls.filter((call) => call.method !== 'GET').map((call) => call.at - start)).toEqual([
      0, 1000, 2000,
    ]);
  });

  it('shares one pacer between clients, and sends a write at once after a quiet spell', async () => {
    const pacer = new WritePacer(500);
    const first = recordingFetch();
    const second = recordingFetch();
    const a = new GitHubClient({ fetch: first.fetch, writePacer: pacer });
    const b = new GitHubClient({ fetch: second.fetch, writePacer: pacer });

    await a.addLabels('lumen-labs', 'lumen', 1, ['bug']);
    const paced = b.addLabels('lumen-labs', 'lumen', 2, ['bug']);
    await vi.advanceTimersByTimeAsync(499);
    expect(second.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await paced;
    expect(second.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(10_000);
    const before = second.calls.length;
    await b.addLabels('lumen-labs', 'lumen', 3, ['bug']);
    expect(second.calls).toHaveLength(before + 1);
  });

  it('gives up its turn when aborted while waiting, keeping the others spaced', async () => {
    const { fetch, calls } = recordingFetch();
    const client = new GitHubClient({ fetch, writePacer: new WritePacer(1000) });
    const start = Date.now();
    const controller = new AbortController();

    const first = client.addLabels('lumen-labs', 'lumen', 1, ['bug']);
    const aborted = client.addLabels('lumen-labs', 'lumen', 2, ['bug'], {
      signal: controller.signal,
    });
    const third = client.addLabels('lumen-labs', 'lumen', 3, ['bug']);
    const abortedResult = aborted.then(
      () => 'resolved',
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(100);
    controller.abort(new Error('worker is shutting down'));

    expect(await abortedResult).toEqual(new Error('worker is shutting down'));
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.all([first, third]);
    expect(calls.map((call) => call.at - start)).toEqual([0, 1000]);
  });

  it('runs writes back to back with a zero interval', async () => {
    const { fetch, calls } = recordingFetch();
    const client = new GitHubClient({ fetch, writePacer: new WritePacer(0) });

    await Promise.all([
      client.addLabels('lumen-labs', 'lumen', 1, ['bug']),
      client.addLabels('lumen-labs', 'lumen', 2, ['bug']),
    ]);
    expect(calls).toHaveLength(2);
  });
});
