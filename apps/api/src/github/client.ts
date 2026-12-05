import { z } from 'zod';

import { LOG_MESSAGE } from '../logging.js';
import type { GITHUB_OPERATIONS, STATUS_CLASSES } from '../telemetry/metrics.js';
import { record } from '../telemetry/metrics.js';
import { inSpan, SpanKind } from '../telemetry/tracing.js';
import { WritePacer } from './pacing.js';

type Operation = (typeof GITHUB_OPERATIONS)[number];
type StatusClass = (typeof STATUS_CLASSES)[number];

/** Path templates per operation, for spans: the real path holds repository and label names. */
const URL_TEMPLATES: Record<Operation, string> = {
  list_labels: '/repos/{owner}/{repo}/labels',
  get_issue: '/repos/{owner}/{repo}/issues/{issue_number}',
  list_label_events: '/repos/{owner}/{repo}/issues/{issue_number}/events',
  add_labels: '/repos/{owner}/{repo}/issues/{issue_number}/labels',
  remove_label: '/repos/{owner}/{repo}/issues/{issue_number}/labels/{name}',
};

function statusClass(status: number): StatusClass {
  return status >= 500 ? '5xx' : status >= 400 ? '4xx' : status >= 300 ? '3xx' : '2xx';
}

/**
 * A small client for the parts of the GitHub REST API this app uses: reading a repository's
 * labels, and reading and changing an issue's labels. Hand-written rather than Octokit to stay
 * small and to make the safety rules explicit:
 *
 * - The token is only ever sent to `baseUrl`'s origin: redirects are not followed, and
 *   pagination links pointing anywhere else are refused.
 * - Owner and repository names are checked before they go into a URL path, and label names are
 *   encoded as a single path segment, so a crafted name cannot point the request at a
 *   different endpoint.
 * - Errors say whether retrying can help, and how long GitHub asked us to wait.
 */

export const DEFAULT_GITHUB_API_URL = 'https://api.github.com';

/** A label as defined in a repository. */
export interface GitHubLabel {
  name: string;
  description: string | null;
  color: string;
}

export class GitHubApiError extends Error {
  override readonly name = 'GitHubApiError';
  /**
   * The message without GitHub's own explanation or a network error's text, which can quote what
   * was sent: what logs may show.
   */
  readonly [LOG_MESSAGE]: string;
  /** HTTP status, or null when no response arrived. */
  readonly status: number | null;
  /** Whether the same request could succeed later (rate limits, outages, timeouts). */
  readonly retryable: boolean;
  /** How long GitHub asked us to wait before retrying, when it said. */
  readonly retryAfterMs: number | undefined;

  constructor(
    message: string,
    status: number | null,
    retryable: boolean,
    retryAfterMs?: number,
    /** Text from GitHub's response or the network error, appended to the message. */
    detail?: string,
  ) {
    super(detail === undefined ? message : `${message}${detail}`);
    this[LOG_MESSAGE] = message;
    this.status = status;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

/** The parts of an issue the write-back needs. */
export interface GitHubIssue {
  number: number;
  state: 'open' | 'closed';
  labels: string[];
  /** When anything about the issue last changed, by GitHub's clock. */
  updatedAt: Date;
}

/** A label put on or taken off an issue, from the issue's event history. */
export interface LabelEvent {
  event: 'labeled' | 'unlabeled';
  label: string;
  createdAt: Date;
}

export interface GitHubClientOptions {
  /**
   * A token with access to the repositories' issues: read to triage, write to apply reviews.
   * Unauthenticated when omitted (reads of public repositories only).
   */
  token?: string | undefined;
  baseUrl?: string;
  /** Per-request timeout. */
  timeoutMs?: number;
  /** Upper bound on pages fetched for one listing. */
  maxPages?: number;
  fetch?: typeof fetch;
  /** Clock used to turn `X-RateLimit-Reset` into a delay. */
  now?: () => number;
  /**
   * Spaces out this client's writes (label adds and removes); reads are never delayed. Share one
   * pacer per process. Defaults to a new one with GitHub's recommended one-second gap.
   */
  writePacer?: WritePacer;
}

const labelsSchema = z.array(
  z.object({
    name: z.string().min(1),
    description: z
      .string()
      .nullish()
      .transform((value) => value ?? null),
    color: z.string(),
  }),
);

const issueSchema = z.object({
  number: z.number().int(),
  state: z.enum(['open', 'closed']),
  labels: z.array(z.object({ name: z.string() })),
  updated_at: z.iso.datetime({ offset: true }),
});

/** Issue events. Only label events are kept; the other kinds have other shapes. */
const issueEventsSchema = z.array(
  z.looseObject({
    event: z.string(),
    created_at: z.iso.datetime({ offset: true }),
    label: z.object({ name: z.string() }).nullish(),
  }),
);

/** GitHub's error body: a message, sometimes with field errors (422). */
const errorBodySchema = z.object({
  message: z.string().optional(),
  errors: z
    .array(
      z.union([
        z.object({ message: z.string().optional(), code: z.string().optional() }),
        z.string(),
      ]),
    )
    .optional(),
});

/** Longest piece of a GitHub error message kept, so errors stay one readable line. */
const MAX_GITHUB_MESSAGE = 200;

// Owner and repository names as GitHub allows them. `.` and `..` would be resolved as path
// segments by URL parsing, so they are rejected outright.
const NAME_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/;

function checkName(kind: string, value: string): string {
  if (!NAME_PATTERN.test(value) || value === '.' || value === '..') {
    throw new GitHubApiError(
      `Invalid ${kind} name`,
      null,
      false,
      undefined,
      `: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/**
 * Encodes a label name as one URL path segment. URL parsing resolves `.` and `..` segments (and
 * their percent-encoded forms, `%2e`), so those two names cannot be sent in a path at all.
 */
export function encodeLabelSegment(name: string): string {
  if (name === '.' || name === '..') {
    throw new GitHubApiError(
      `Label name ${JSON.stringify(name)} cannot be used in a URL`,
      null,
      false,
    );
  }
  return encodeURIComponent(name);
}

function checkIssueNumber(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new GitHubApiError(`Invalid issue number: ${value}`, null, false);
  }
  return value;
}

/** Finds the URL with this relation (`next`, `prev`, `last`) in a `Link` header. */
function linkTo(header: string | null, rel: string): string | null {
  if (!header) {
    return null;
  }
  for (const part of header.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="([^"]+)"/.exec(part);
    if (match?.[2]?.split(' ').includes(rel)) {
      return match[1] ?? null;
    }
  }
  return null;
}

/** Whether a page link points at page 1 (a URL without a page number is page 1 too). */
function isFirstPage(link: string | null): boolean {
  if (link === null) {
    return true;
  }
  const page = new URL(link).searchParams.get('page');
  return page === null || page === '1';
}

function nextLink(header: string | null): string | null {
  return linkTo(header, 'next');
}

export class GitHubClient {
  readonly #token: string | undefined;
  readonly #baseUrl: URL;
  readonly #timeoutMs: number;
  readonly #maxPages: number;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #writePacer: WritePacer;

  constructor(options: GitHubClientOptions = {}) {
    this.#token = options.token;
    this.#baseUrl = new URL(options.baseUrl ?? DEFAULT_GITHUB_API_URL);
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#maxPages = options.maxPages ?? 10;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
    this.#writePacer = options.writePacer ?? new WritePacer();
  }

  /** Lists every label defined in a repository, following pagination. */
  async listLabels(
    owner: string,
    repo: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<GitHubLabel[]> {
    const path = `repos/${checkName('owner', owner)}/${checkName('repository', repo)}/labels`;
    let url: URL | null = new URL(path, this.#baseUrl);
    url.searchParams.set('per_page', '100');

    const labels: GitHubLabel[] = [];
    for (let page = 1; url; page += 1) {
      if (page > this.#maxPages) {
        throw new GitHubApiError(
          `${owner}/${repo} has more than ${this.#maxPages * 100} labels`,
          null,
          false,
        );
      }
      const response = await this.#request('list_labels', 'GET', url, options.signal);
      const parsed = labelsSchema.safeParse(await this.#json(response, 'GET', url));
      if (!parsed.success) {
        throw new GitHubApiError(
          `Unexpected response from GET ${url.pathname}`,
          response.status,
          false,
          undefined,
          `: ${z.prettifyError(parsed.error)}`,
        );
      }
      labels.push(...parsed.data);
      url = this.#sameOrigin(nextLink(response.headers.get('link')));
    }
    return labels;
  }

  /** Reads an issue's state and current labels. */
  async getIssue(
    owner: string,
    repo: string,
    issueNumber: number,
    options: { signal?: AbortSignal } = {},
  ): Promise<GitHubIssue> {
    const url = this.#issueUrl(owner, repo, issueNumber, '');
    const response = await this.#request('get_issue', 'GET', url, options.signal);
    const parsed = issueSchema.safeParse(await this.#json(response, 'GET', url));
    if (!parsed.success) {
      throw new GitHubApiError(
        `Unexpected response from GET ${url.pathname}`,
        response.status,
        false,
        undefined,
        `: ${z.prettifyError(parsed.error)}`,
      );
    }
    const { number, state, labels, updated_at: updatedAt } = parsed.data;
    return {
      number,
      state,
      labels: labels.map((label) => label.name),
      updatedAt: new Date(updatedAt),
    };
  }

  /**
   * Lists the labels put on and taken off an issue at or after `since` (every one without it),
   * oldest first. GitHub keeps these in the issue's event history whoever made the change (a
   * person, an app, or this app's own write-back).
   *
   * GitHub lists events oldest first, so a busy issue's recent changes are on its last pages. After
   * the first page, this jumps to the `rel="last"` page and walks back through `rel="prev"` until a
   * page reaches back past `since`: an issue with thousands of events costs a page or two, not a
   * read of its whole history. The page limit counts only pages read; reaching it means more than
   * that many events since `since`, which fails rather than answering from a partial history.
   */
  async listLabelEvents(
    owner: string,
    repo: string,
    issueNumber: number,
    options: { since?: Date; signal?: AbortSignal } = {},
  ): Promise<LabelEvent[]> {
    const since = options.since?.getTime() ?? Number.NEGATIVE_INFINITY;
    const first = this.#issueUrl(owner, repo, issueNumber, '/events');
    first.searchParams.set('per_page', '100');

    const events: LabelEvent[] = [];
    const read = async (url: URL) => {
      const response = await this.#request('list_label_events', 'GET', url, options.signal);
      const parsed = issueEventsSchema.safeParse(await this.#json(response, 'GET', url));
      if (!parsed.success) {
        throw new GitHubApiError(
          `Unexpected response from GET ${url.pathname}`,
          response.status,
          false,
          undefined,
          `: ${z.prettifyError(parsed.error)}`,
        );
      }
      let oldest = Number.POSITIVE_INFINITY;
      let newest = Number.NEGATIVE_INFINITY;
      for (const entry of parsed.data) {
        const createdAt = new Date(entry.created_at);
        oldest = Math.min(oldest, createdAt.getTime());
        newest = Math.max(newest, createdAt.getTime());
        if (
          (entry.event === 'labeled' || entry.event === 'unlabeled') &&
          entry.label &&
          createdAt.getTime() >= since
        ) {
          events.push({ event: entry.event, label: entry.label.name, createdAt });
        }
      }
      return { link: response.headers.get('link'), oldest, newest };
    };

    const firstPage = await read(first);
    // Walk back from the last page; if GitHub ever leaves `last` out, walk forward instead.
    const last = linkTo(firstPage.link, 'last');
    const rel = last === null ? 'next' : 'prev';
    let url = this.#sameOrigin(last ?? nextLink(firstPage.link));
    for (let page = 2; url; page += 1) {
      if (page > this.#maxPages) {
        throw new GitHubApiError(
          `Issue ${issueNumber} in ${owner}/${repo} has too many events to check: more than ${this.#maxPages} pages`,
          null,
          false,
        );
      }
      const { link, oldest } = await read(url);
      if (rel === 'prev' && oldest < firstPage.newest) {
        // Stopping early is only right if pages run oldest first; never guess otherwise.
        throw new GitHubApiError(
          `Events of issue ${issueNumber} in ${owner}/${repo} are not listed oldest first`,
          null,
          false,
        );
      }
      const following = linkTo(link, rel);
      if (rel === 'prev' && (oldest < since || isFirstPage(following))) {
        // Earlier pages are older still, and the first page has been read already.
        break;
      }
      url = this.#sameOrigin(following);
    }
    return events.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  /**
   * Adds labels to an issue, keeping the ones it has. Adding a label the issue already has is a
   * no-op, so this is safe to repeat. GitHub creates any label the repository doesn't have, so
   * callers must only pass labels they have just seen in the repository's label set.
   */
  async addLabels(
    owner: string,
    repo: string,
    issueNumber: number,
    labels: readonly string[],
    options: { signal?: AbortSignal } = {},
  ): Promise<void> {
    const url = this.#issueUrl(owner, repo, issueNumber, '/labels');
    await this.#request('add_labels', 'POST', url, options.signal, { labels });
  }

  /**
   * Removes a label from an issue. Returns false when the issue didn't have it (GitHub answers
   * 404), so a repeated removal is a no-op rather than an error. Callers should check the issue
   * exists first, since a missing issue is also a 404.
   */
  async removeLabel(
    owner: string,
    repo: string,
    issueNumber: number,
    label: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<boolean> {
    const url = this.#issueUrl(owner, repo, issueNumber, `/labels/${encodeLabelSegment(label)}`);
    try {
      await this.#request('remove_label', 'DELETE', url, options.signal);
      return true;
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) {
        return false;
      }
      throw error;
    }
  }

  #issueUrl(owner: string, repo: string, issueNumber: number, suffix: string): URL {
    const path = `repos/${checkName('owner', owner)}/${checkName('repository', repo)}/issues/${checkIssueNumber(issueNumber)}${suffix}`;
    return new URL(path, this.#baseUrl);
  }

  #sameOrigin(link: string | null): URL | null {
    if (link === null) {
      return null;
    }
    const url = new URL(link);
    if (url.origin !== this.#baseUrl.origin) {
      // Following it would send the token to another host.
      throw new GitHubApiError(
        `Refusing to follow a pagination link to ${url.origin}`,
        null,
        false,
      );
    }
    return url;
  }

  /** One request. Writes wait their turn in the write pacer first; reads go straight out. */
  #request(
    operation: Operation,
    method: 'GET' | 'POST' | 'DELETE',
    url: URL,
    signal: AbortSignal | undefined,
    body?: unknown,
  ): Promise<Response> {
    if (method !== 'GET') {
      // Paced outside the span, so the span and the duration metric time only the request.
      return this.#writePacer.run(
        () => this.#tracedRequest(operation, method, url, signal, body),
        signal,
      );
    }
    return this.#tracedRequest(operation, method, url, signal, body);
  }

  /**
   * One request, in a client span, counted with its duration by status class. The span records the
   * method, the path template, and the status: never the path itself (it holds repository and
   * label names), the query, a header, or a body.
   */
  #tracedRequest(
    operation: Operation,
    method: 'GET' | 'POST' | 'DELETE',
    url: URL,
    signal: AbortSignal | undefined,
    body?: unknown,
  ): Promise<Response> {
    const template = URL_TEMPLATES[operation];
    const attributes = {
      'http.request.method': method,
      'url.template': template,
      'server.address': this.#baseUrl.hostname,
      'github.operation': operation,
    };
    return inSpan(
      `${method} ${template}`,
      attributes,
      async (span) => {
        const started = performance.now();
        const outcome: { status: StatusClass } = { status: 'network_error' };
        try {
          return await this.#send(method, url, signal, body, (code) => {
            if (typeof code === 'number') {
              span.setAttribute('http.response.status_code', code);
            }
            outcome.status = typeof code === 'number' ? statusClass(code) : code;
          });
        } finally {
          const labels = { operation, 'http.request.method': method, status_class: outcome.status };
          record('githubRequests', labels);
          record('githubDuration', labels, (performance.now() - started) / 1000);
        }
      },
      SpanKind.CLIENT,
    );
  }

  async #send(
    method: 'GET' | 'POST' | 'DELETE',
    url: URL,
    signal: AbortSignal | undefined,
    body: unknown,
    /** The response's status, or why none arrived. */
    onStatus: (status: number | 'aborted' | 'timeout' | 'network_error') => void,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'user-agent': 'issue-triage',
      'x-github-api-version': '2022-11-28',
    };
    if (this.#token) {
      headers.authorization = `Bearer ${this.#token}`;
    }
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    const timeout = AbortSignal.timeout(this.#timeoutMs);

    let response: Response;
    try {
      response = await this.#fetch(url, {
        method,
        headers,
        ...(body !== undefined && { body: JSON.stringify(body) }),
        redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      if (signal?.aborted) {
        // The caller gave up (for example, the worker is shutting down): not a GitHub problem,
        // and counted apart from network errors so it doesn't look like one.
        onStatus('aborted');
        throw error;
      }
      onStatus(timeout.aborted ? 'timeout' : 'network_error');
      if (timeout.aborted) {
        throw new GitHubApiError(
          `${method} ${url.pathname} failed: timed out after ${this.#timeoutMs} ms`,
          null,
          true,
        );
      }
      throw new GitHubApiError(
        `${method} ${url.pathname} failed`,
        null,
        true,
        undefined,
        `: ${String(error)}`,
      );
    }

    onStatus(response.status);
    if (response.ok) {
      return response;
    }
    throw this.#errorFor(method, url, response, await this.#errorMessage(response));
  }

  async #json(response: Response, method: string, url: URL): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      throw new GitHubApiError(
        `${method} ${url.pathname} returned invalid JSON`,
        response.status,
        true,
      );
    }
  }

  /** GitHub's explanation of an error, from its JSON body, shortened to one line. */
  async #errorMessage(response: Response): Promise<string | null> {
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return null;
    }
    const parsed = errorBodySchema.safeParse(body);
    if (!parsed.success) {
      return null;
    }
    const details = (parsed.data.errors ?? [])
      .map((error) => (typeof error === 'string' ? error : (error.message ?? error.code)))
      .filter((detail) => detail !== undefined);
    const message = [parsed.data.message, ...details].filter(Boolean).join(': ');
    const oneLine = message.replace(/\s+/g, ' ').trim();
    if (oneLine === '') {
      return null;
    }
    return oneLine.length > MAX_GITHUB_MESSAGE
      ? `${oneLine.slice(0, MAX_GITHUB_MESSAGE)}…`
      : oneLine;
  }

  #errorFor(
    method: string,
    url: URL,
    response: Response,
    githubMessage: string | null,
  ): GitHubApiError {
    const { status, headers } = response;
    const what = `${method} ${url.pathname} returned ${status}`;
    const quoted = githubMessage ? ` (GitHub: ${githubMessage})` : undefined;

    // Secondary rate limits send Retry-After; primary ones exhaust X-RateLimit-Remaining.
    const retryAfter = Number(headers.get('retry-after'));
    if ((status === 403 || status === 429) && retryAfter > 0) {
      return new GitHubApiError(`${what}: rate limited`, status, true, retryAfter * 1000);
    }
    if ((status === 403 || status === 429) && headers.get('x-ratelimit-remaining') === '0') {
      const resetSeconds = Number(headers.get('x-ratelimit-reset'));
      const waitMs = resetSeconds > 0 ? Math.max(0, resetSeconds * 1000 - this.#now()) : undefined;
      return new GitHubApiError(`${what}: rate limit exhausted`, status, true, waitMs);
    }
    // A secondary rate limit can also come without either header; GitHub says to wait at
    // least a minute then. Mutations (like adding labels) are the usual trigger.
    if (
      (status === 403 || status === 429) &&
      /secondary rate limit|abuse/i.test(githubMessage ?? '')
    ) {
      return new GitHubApiError(`${what}: secondary rate limit`, status, true, 60_000);
    }
    if (status >= 300 && status < 400) {
      return new GitHubApiError(`${what}: redirects are not followed`, status, false);
    }
    if (status === 401) {
      return new GitHubApiError(`${what}: check GITHUB_TOKEN`, status, false);
    }
    if (status === 403) {
      const need = method === 'GET' ? 'read' : 'write';
      return new GitHubApiError(
        `${what}: forbidden; GITHUB_TOKEN needs Issues ${need} access to this repository, which must not be archived`,
        status,
        false,
        undefined,
        quoted,
      );
    }
    if (status === 404) {
      return new GitHubApiError(
        `${what}: not found, or the token cannot see it`,
        status,
        false,
        undefined,
        quoted,
      );
    }
    if (status === 410) {
      return new GitHubApiError(
        `${what}: gone (issues may be disabled)`,
        status,
        false,
        undefined,
        quoted,
      );
    }
    if (status === 422) {
      return new GitHubApiError(
        `${what}: GitHub rejected the change`,
        status,
        false,
        undefined,
        quoted,
      );
    }
    return new GitHubApiError(what, status, status === 429 || status >= 500, undefined, quoted);
  }
}
