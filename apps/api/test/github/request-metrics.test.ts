import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { GitHubClient } from '../../src/github/client.js';

const reader = new PeriodicExportingMetricReader({
  exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
  exportIntervalMillis: 3_600_000,
});
const meterProvider = new MeterProvider({ readers: [reader] });

/** `status_class` of every recorded GitHub request, with its count. */
async function statusClasses(): Promise<Record<string, number>> {
  const { resourceMetrics, errors } = await reader.collect();
  expect(errors).toEqual([]);
  const counts: Record<string, number> = {};
  for (const scope of resourceMetrics.scopeMetrics) {
    for (const metric of scope.metrics) {
      if (metric.descriptor.name !== 'issue_triage.github.requests') {
        continue;
      }
      for (const point of metric.dataPoints) {
        counts[String(point.attributes.status_class)] = point.value as number;
      }
    }
  }
  return counts;
}

/** A fetch that never answers on its own, and rejects with the signal's reason on abort. */
const hangingFetch = ((_input: string | URL | Request, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      reject(init.signal?.reason as Error);
    });
  })) as typeof globalThis.fetch;

describe('GitHub request metrics', () => {
  beforeAll(() => {
    metrics.setGlobalMeterProvider(meterProvider);
  });

  afterAll(async () => {
    metrics.disable();
    await meterProvider.shutdown();
  });

  it('counts a caller abort as aborted, a timeout as timeout, a dropped socket as network_error', async () => {
    const controller = new AbortController();
    const aborted = new GitHubClient({ fetch: hangingFetch })
      .getIssue('lumen-labs', 'lumen', 42, { signal: controller.signal })
      .catch((error: unknown) => error);
    controller.abort(new Error('worker is shutting down'));
    expect(await aborted).toEqual(new Error('worker is shutting down'));

    await new GitHubClient({ fetch: hangingFetch, timeoutMs: 10 })
      .getIssue('lumen-labs', 'lumen', 42)
      .catch(() => undefined);

    const dropped = (() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch;
    await new GitHubClient({ fetch: dropped })
      .getIssue('lumen-labs', 'lumen', 42)
      .catch(() => undefined);

    expect(await statusClasses()).toEqual({ aborted: 1, timeout: 1, network_error: 1 });
  });
});
