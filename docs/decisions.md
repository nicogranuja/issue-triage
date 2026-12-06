# Design decisions

Short records of the decisions that shape issue-triage, each with its context, the decision, the
alternatives considered, and the consequences, the bad ones included. The
[README](../README.md#architecture) shows how the parts fit.

## 1. Structured output restricted to the repository's labels, then checked again

**Context.** A model asked for labels in free text invents plausible ones (`bug-report`,
`ui`), and GitHub creates any label you add that doesn't exist. Issue text is untrusted and can
ask for anything.

**Decision.** Each triage request uses structured output whose label field is an enum of the
repository's own labels, and duplicates may only name the candidates that were sent. The answer
is validated again with Zod (labels in the set, duplicates among the candidates, values in
range); invalid output gets one corrective turn with the list of problems, then the job fails.
The model has no tools, and nothing reaches GitHub without a reviewer.

**Alternatives.** Free-text labels mapped afterwards by string similarity: tolerant, but a wrong
mapping looks like a confident answer. Trusting the schema alone: the re-check costs nothing and
covers a provider or SDK that doesn't enforce it.

**Consequences.** A suggestion can't hold a label the repository doesn't have. The enum grows with
the label set, so a repository with hundreds of labels makes a larger request. Injection can
still pick the wrong labels from the allowed set; the eval set measures that ("obeyed"), and the
reviewer is the last check. The write-back re-checks labels against GitHub too, since one can be
deleted between triage and review.

## 2. A Postgres job queue with `SKIP LOCKED`, leases, and fencing tokens

**Context.** Webhooks must be acknowledged quickly, and model calls take seconds and fail in
ordinary ways (rate limits, timeouts). A job must never exist without the data it describes, or
the reverse.

**Decision.** One Postgres table holds every job (`triage` and `write_back`). The webhook handler
stores the issue and its job in one transaction. Workers claim with `FOR UPDATE SKIP LOCKED` and
take a lease that outlasts the run's deadline; each claim gets a fencing token, and a result is
saved only if the token still matches. Retryable failures back off exponentially with jitter
(honoring `Retry-After`); authentication, unknown-model, invalid-output, and missing-credential
errors fail at once. `npm run jobs -- retry` requeues failed jobs.

**Alternatives.** A broker (Redis, SQS): another service to run, and no transaction shared with
the data. A workflow engine: a good fit for long multi-step work, but heavy for two job kinds of a
few seconds each.

**Consequences.** Jobs commit atomically with their data, and a crashed worker's jobs come back
when the lease expires, while a late worker can't overwrite the next one's result. Polling adds
latency (fine here), and throughput is bounded by one table, far above what triage needs. The
queue's semantics are this code's to get right, so they are tested on real Postgres in CI.

## 3. Write-back through an outbox, as a diff, with snapshot cut-offs

**Context.** A review has to reach GitHub exactly as decided, survive crashes and retries, allow
an undo, and never undo what a maintainer changed on GitHub in the meantime.

**Decision.** The review and its write-back job are inserted in one transaction (an outbox). The
job waits for the undo window (`WRITE_BACK_DELAY_MS`), then works from a stored change (labels to
add and to remove, worked out when the reviewer decided): it re-reads the repository's labels and
the issue's, adds what's missing, and removes only what the reviewer unticked and the issue still
has. A label someone changed on GitHub after a cut-off is left as they set it. The cut-off is the
earliest of the issue version the review was based on (GitHub's `updated_at`, as the reviewer saw
it and as stored here; a client value is clamped to [creation, stored version]) and the review
time minus 5 seconds of clock skew. Label events are read newest first from GitHub's last page,
back to the cut-off.

**Alternatives.** Calling GitHub from the review request: a crash or a rate limit between the two
loses the decision. `PUT` of a computed label set: idempotent, but it erases labels added on
GitHub between the read and the write.

**Consequences.** A decision can't be lost, a job can run twice harmlessly, and an older pending
write-back is cancelled by a newer review. The cost is more GitHub reads per write, and a
maintainer's change within 5 seconds before a review wins over the review. Out-of-order pages or
the page cap fail the job instead of guessing.

## 4. Logging by allowlist, failing closed

**Context.** Errors carry content: a database driver error holds the SQL parameters (issue text),
a validation error holds model output, and HTTP client errors can hold headers. A log line is
copied to places with weaker access control than the database.

**Decision.** One logger factory with an error serializer that keeps an allowlist: the error's
class, a code, an HTTP status, a request id, whether it is retryable, and the stack frames. The
message is kept only when the code that threw the error marks it safe with a private symbol (a
symbol can't come from parsed JSON or a third-party error). Everything else, such as other
properties, headers, bodies, and SQL with its parameters, is dropped. Canary tests push real Postgres, SDK, and GitHub errors through it; they fail on plain
pino. Webhook validation logs carry paths and codes, never values, and `/auth/` URLs are logged
without their query string.

**Alternatives.** Redacting known paths (pino's `redact`): it misses whatever nobody listed, so it
fails open. Logging less: it doesn't make the errors that are logged safe.

**Consequences.** Logs are safe by default, but a new error type logs only its class until its
message is marked safe, so debugging sometimes needs a reproduction rather than a log line.

## 5. Evals that only claim what has been run

**Context.** An eval harness invites quality numbers, and a number from a fake model or an
unvalidated judge looks just like a real one. Real runs cost money and must never be started by
CI or by an AI coding agent with someone else's credentials.

**Decision.** CI runs the harness on the fake provider and the fake judge only, as a smoke test of
the plumbing. A real provider or judge needs `EVAL_REAL_CALLS=1` and a key, and is refused under
Vitest, in CI, and in an AI coding agent's session (`CLAUDECODE`); Bedrock needs a second opt-in.
Reports put the fixtures' figures beside oracle, keyword, and null baselines, count unanswered
cases as wrong in the strict figures, and carry an illustrative-only banner. The summary judge has
a fixed model, a rubric with anchors, and no access to the reference or the model under test; its
18-item calibration set was scored by an AI agent applying the anchors, and the report says so.
Comparisons use a seeded paired bootstrap and flag small samples instead of calling a difference
significant.

**Alternatives.** Running real evals in CI: costly, flaky, and a credential in CI. Publishing a
first real run: one run on 47 hand-written cases would read as a benchmark it isn't.

**Consequences.** No quality results are published, and the README says so. The harness, metrics,
judge, and comparison are tested, but whether the triage is good on real repositories is
unmeasured until someone runs it with their own key.

## 6. Sessions and least-privilege GitHub sign-in

**Context.** Reviews change labels on real repositories, so the review API needs to know who is
reviewing and that they may triage there, without holding broad GitHub tokens.

**Decision.** GitHub OAuth with `state` and PKCE (S256) behind a signed, one-time, 10-minute
pre-session cookie. Access comes from `GET /repos/{owner}/{repo}`'s `permissions` read with the
user's own token (triage or more on `REVIEW_REPOSITORY`), which needs no scope for a public
repository; the token is used for that and dropped. Sessions get a new id at every sign-in, and
the database stores only SHA-256 hashes of cookie ids; cookies are signed, `HttpOnly`,
`SameSite=Lax`, and `Secure` off localhost. Changes are JSON only and checked with
`Sec-Fetch-Site`/`Origin`; a `Host` allowlist answers 421 to anything else (DNS rebinding);
sign-in, the review API, and webhooks are rate-limited. Production refuses to start without
sign-in, and dev mode serves only loopback.

**Alternatives.** The collaborators endpoint: it needs `repo` and `read:org` even for a public
repository. Storing the user's token to re-check access: more power held for longer. JWTs:
can't be revoked at sign-out.

**Consequences.** Access is checked at sign-in only, so a removed collaborator keeps access until
the session expires (at most `SESSION_TTL_HOURS`). One `REVIEW_REPOSITORY` governs every
repository the app triages. Rate limits are per process, so behind several replicas or a proxy
they are per replica.

## 7. Telemetry that carries no content

**Context.** Traces and metrics leave the process for collectors and dashboards, and GenAI
instrumentation commonly records prompts and completions.

**Decision.** OpenTelemetry is off unless `OTEL_*` is set. The Anthropic and Bedrock clients are
pinned to `metadata_only` spans. Our spans (`triage.job`, `triage.write_back`, `chat <model>`,
GitHub calls named by path template) carry ids, models, token counts, and outcomes. Metrics are
declared in one place with their allowed label values; error types are class names from an
allowlist. Prometheus `/metrics` binds to loopback by default. An end-to-end test runs webhook →
triage → review → write-back and checks the span tree against canaries (issue text, model
output, a token, the webhook secret); the Grafana dashboard has a test that fails if it queries a
metric or label the code doesn't emit.

**Alternatives.** Recording content for debugging: useful, but it turns every trace backend into a
store of issue text and model output.

**Consequences.** Traces say what happened and how long it took, not what was said; debugging a
bad suggestion means reading it in the app. Bounded labels keep cardinality flat.

## 8. One image, with the review UI served by the API

**Context.** The UI calls `/api` and `/auth` on its own origin: the session cookie, the `Host`
check, and the cross-site check all assume one origin.

**Decision.** One image for every role, picked by the command: the API (which also serves the UI's
static build from `WEB_DIST_DIR`), the worker, and migrations. Each built file gets its own route,
listed at startup, so only files from the build can be reached. The image runs as UID 1000 with
production dependencies only and production defaults (sign-in required, the fake model refused).

**Alternatives.** A separate static server or CDN in front: another origin or a proxy to configure
for cookies and `Host`, with no gain at this size. An image per role: more to build for the same
code.

**Consequences.** One thing to build, scan, and deploy. The API process also serves static files,
which a CDN would do better at scale. Dev mode inside a container sees a browser on the host as
another machine, so trying the UI in a container needs sign-in.
