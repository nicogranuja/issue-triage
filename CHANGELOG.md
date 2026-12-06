# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-06

The first release.

### Added

- **Webhook ingestion.** `POST /webhooks/github` verifies `X-Hub-Signature-256` (HMAC SHA-256), processes each
  `X-GitHub-Delivery` id at most once, and mirrors `issues` events into Postgres; a new, edited, or reopened issue gets
  a triage job in the same transaction. Deleted and transferred issues are marked removed and their jobs cancelled.
  `label` events mark the repository's cached label set stale.
- **Triage engine.** Claude suggests labels, a priority, likely duplicates, and a summary, each with a confidence and a
  rationale, as structured output whose label field can only hold the repository's own labels. Answers are checked
  again with Zod, with one corrective turn for invalid output. Duplicate candidates come from a TF-IDF pre-filter.
  Providers: the Anthropic API, Amazon Bedrock, and a fake for tests and local use (default model `claude-opus-5-5`,
  effort `medium`). Prompts are versioned in a registry (`TRIAGE_PROMPT_VERSION`), and every suggestion records the
  model, prompt version, effort, tokens, and latency.
- **Postgres job queue** for triage and write-back jobs: `FOR UPDATE SKIP LOCKED` claims, leases with fencing tokens,
  per-run deadlines, and exponential backoff with jitter that honors `Retry-After`. Authentication, unknown-model,
  invalid-output, and missing-credential errors fail at once. A standalone worker (`npm run worker -w @issue-triage/api`) or a worker inside
  the API server; `npm run jobs -- retry` requeues failed jobs (with a dry run).
- **Review UI and API.** A keyboard-driven React queue (`j`/`k`, `a` accept, `e` edit, `r` reject, `u` undo) with a
  label diff, priority, duplicates, rationales, and confidence; optimistic updates with rollback; filters; light and
  dark themes; issue text always rendered as plain text. The API answers 409 with the reason when a suggestion was
  already reviewed, superseded, or its issue closed.
- **Write-back to GitHub** through an outbox: the review and its job are stored in one transaction and applied after
  an undo window (`WRITE_BACK_DELAY_MS`, 10 seconds). Changes are diff-based and idempotent, labels are re-checked
  against the repository's current set, and labels a maintainer changed on GitHub after the review's cut-off are left
  as they set them (newest-first label events from GitHub's last page). Writes are paced at least
  `GITHUB_WRITE_INTERVAL_MS` (1 second) apart per process. `WRITE_BACK_MODE=dry-run` records the change without calling
  GitHub. Priorities are written as labels when `PRIORITY_LABELS` maps them.
- **GitHub sign-in** for reviewers: OAuth with `state` and PKCE (S256); access is triage or more on
  `REVIEW_REPOSITORY`, read with the user's own token, which needs no scope for a public repository; sessions in
  Postgres; `reviewer_login` from the session; a signed-out screen when a session ends mid-review. Without sign-in
  settings, a dev mode serves only this machine as the `local` reviewer.
- **Eval harness** (`npm run eval`) over 47 hand-written fixture cases: label precision, recall, and F1, exact set,
  priority accuracy and within-one, a confusion matrix, duplicate metrics, injection resistance, schema-valid and
  first-try rates, refusal and fallback rates, latency p50/p95, tokens, and cost from a cited pricing table; oracle,
  keyword, and null baselines; a result cache and an errors sidecar. An LLM judge for summaries (`--judge`) with an
  18-item calibration set and judge-agreement figures, a pairwise judge asked in both orders, `eval compare` with a
  seeded paired bootstrap and small-sample warnings, and `eval export-reviews` to build cases from reviewed issues.
- **Observability.** OpenTelemetry traces and metrics, off unless `OTEL_*` is set: OTLP over HTTP or a Prometheus
  `/metrics` endpoint on 127.0.0.1. Spans for triage jobs, model calls (GenAI attributes), write-backs, and GitHub
  calls; metrics with bounded label values; a Grafana dashboard, `deploy/grafana/issue-triage.json`, with a test that
  fails if it queries a metric or label the code doesn't emit.
- **Operations.** `GET /healthz` (liveness) and `GET /readyz` (a database round trip within 2 seconds).
- **Container image.** A multi-stage Dockerfile on `node:24-slim`: one image for the API, which also serves the
  review UI's build (`WEB_DIST_DIR`), the worker, and migrations, running as UID 1000 with production dependencies
  only and OCI labels. CI builds and smoke-tests it against Postgres; it is not published.
- **Docker Compose example** (`deploy/compose/`) for trying the app on one machine, not for production: Postgres,
  migrations, the API, and a worker with the fake model, demo data, and dry-run write-back.
- **Docs.** The README (architecture diagram, configuration, runbook, observability) and
  [design decisions](docs/decisions.md).
- **Tests and CI.** Vitest on PGlite and on real Postgres, component tests, a Playwright end-to-end test, an eval smoke
  run, a migration drift check, and the image job. Tests never call a real model or GitHub.

### Security

- Logs carry no issue text, model output, or secrets: errors are serialized by allowlist, failing closed, with canary
  tests against real Postgres, SDK, and GitHub errors. The Anthropic and Bedrock clients are pinned to metadata-only
  spans, and an end-to-end test checks the span tree for canaries.
- Untrusted issue text is JSON-encoded in the prompt, and the model has no tools; nothing is written to GitHub without
  a reviewer.
- Sign-in: a signed one-time pre-session cookie, a new session id at every sign-in, SHA-256-hashed cookie ids in the
  database, `HttpOnly`/`SameSite=Lax` cookies that are `Secure` off localhost, and the GitHub token never stored.
  Production refuses to start without sign-in, with the fake model, or with demo data.
- A `Host` allowlist answers 421 to other names (DNS rebinding); state changes are JSON only and checked with
  `Sec-Fetch-Site`/`Origin`; per-process rate limits on sign-in, the review API, and webhooks; the review's
  `issueUpdatedAt` is clamped between the issue's creation and its stored version.
- Real model calls in evals and `smoke:triage` need an explicit opt-in and a key, and are refused in tests, in CI, and
  in AI coding agent sessions.
- Every CI action is pinned by commit SHA.

### Known limitations

- **Evals ship with fake-provider CI only, and no quality results are published.** The harness, metrics, judge, and
  comparison are tested on the fake provider and fake judge; no real model or judge has been run for this release.
  The judge's calibration scores were written by an AI agent applying the rubric, not by a person.
- One `REVIEW_REPOSITORY` decides who may review every repository; access is checked at sign-in only, so a removed
  collaborator keeps access until the session expires; any reviewer can undo another's pending review.
- Rate limits are per process, so behind several replicas they apply per replica.
- In a container, dev mode treats a browser on the host as another machine, so the review UI there needs sign-in.

[Unreleased]: https://github.com/nicogranuja/issue-triage/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/nicogranuja/issue-triage/releases/tag/v0.1.0
