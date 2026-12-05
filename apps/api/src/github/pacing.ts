/**
 * Spacing between GitHub's mutating requests.
 *
 * GitHub's REST API best practices ask integrations making many `POST`, `PATCH`, `PUT`, or
 * `DELETE` requests to "wait at least one second between each request", and to make requests
 * serially rather than concurrently, to stay clear of the secondary rate limits:
 * https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api
 *
 * A `WritePacer` runs the writes given to it one at a time, each starting at least
 * `minIntervalMs` after the previous one finished. Reads don't go through it.
 */

/** GitHub's recommendation: at least one second between mutating requests. */
export const DEFAULT_WRITE_INTERVAL_MS = 1000;

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error('Aborted', { cause: reason });
}

/** Waits for `promise`, or rejects as soon as `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

function delay(ms: number): Promise<void> {
  return ms > 0
    ? new Promise((resolve) => {
        setTimeout(resolve, ms);
      })
    : Promise.resolve();
}

export class WritePacer {
  readonly minIntervalMs: number;
  readonly #now: () => number;
  /** Settles when the last write handed to this pacer has finished (or given up its turn). */
  #tail: Promise<void> = Promise.resolve();
  #lastFinished = Number.NEGATIVE_INFINITY;

  constructor(minIntervalMs: number = DEFAULT_WRITE_INTERVAL_MS, now: () => number = Date.now) {
    this.minIntervalMs = Math.max(0, minIntervalMs);
    this.#now = now;
  }

  /**
   * Runs `write` once every earlier write has finished and the gap has passed. If `signal`
   * aborts while it waits, it rejects with the signal's reason and `write` never runs; the writes
   * queued behind it keep their order and spacing.
   */
  async run<T>(write: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const previous = this.#tail;
    let release!: () => void;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    try {
      await untilAborted(
        previous.then(() => delay(this.#lastFinished + this.minIntervalMs - this.#now())),
        signal,
      );
      started = true;
      return await write();
    } finally {
      if (started) {
        this.#lastFinished = this.#now();
        release();
      } else {
        // Gave up while waiting: hand the turn on only once the write ahead has finished, so the
        // next one still waits for it (and then for the gap after it).
        void previous.then(release);
      }
    }
  }
}
