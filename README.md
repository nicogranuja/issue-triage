# issue-triage

[![CI](https://github.com/nicogranuja/issue-triage/actions/workflows/ci.yml/badge.svg)](https://github.com/nicogranuja/issue-triage/actions/workflows/ci.yml)

AI-assisted GitHub issue triage with a human in the loop. A GitHub webhook stores issues in
Postgres. Claude suggests labels (from the repository's own label set), a priority, likely
duplicates, and a summary as structured output. A reviewer accepts, edits, or rejects each
suggestion in a fast, keyboard-driven React UI, and accepted changes are written back to GitHub.
An eval harness measures suggestion quality.

## Status

v0.1.0 is released; see the [changelog](CHANGELOG.md). Evals run in CI on the fake provider
only, and no quality results are published (see [Evals](#evals)).

- [x] Monorepo, CI, database schema and migrations, verified and idempotent webhook ingestion
- [x] Triage engine: Claude structured output, provider interface, Postgres job queue
- [x] Review UI: keyboard-driven queue with accept, edit, and reject, and write-back to GitHub
- [x] Evals and observability: suggestion quality metrics, OpenTelemetry, Grafana dashboard
- [x] Auth and release: GitHub OAuth, rate limiting, security pass, Docker, docs, v0.1.0

## Layout

| Path              | What it is                                                         |
| ----------------- | ------------------------------------------------------------------ |
| `apps/api`        | Fastify API, review API, worker (triage and write-back), schema    |
| `apps/web`        | React + Vite + TanStack Query review UI, component and e2e tests   |
| `packages/shared` | Domain types, the API contract (Zod), label-change planning        |
| `deploy/grafana`  | Grafana dashboard for the Prometheus metrics                       |
| `deploy/compose`  | Docker Compose example for trying the app on one machine           |
| `Dockerfile`      | One image for the API (with the review UI), worker, and migrations |
| `docs`            | [Design decisions](docs/decisions.md) and the README screenshots   |

![The review queue, light theme](docs/queue-light.png)

<details>
<summary>More screenshots: dark theme, and editing a suggestion</summary>

![The review queue, dark theme](docs/queue-dark.png)
![Editing a suggestion before applying it, light theme](docs/detail-light.png)
![Editing a suggestion before applying it, dark theme](docs/detail-dark.png)
![The sign-in screen, light theme](docs/sign-in-light.png)

</details>

## Run locally

Requires Node 24 (see `.nvmrc`). One command runs everything, with no `.env`, GitHub, or API key:

```sh
npm ci
npm run dev        # API on http://127.0.0.1:3000, review UI on http://127.0.0.1:5173
```

That starts the API with the worker inside it, on [PGlite](https://pglite.dev) (an embedded
Postgres stored in `apps/api/.data/pglite`, migrated on startup), and the Vite dev server, which
proxies `/api` to it. Its defaults apply only to variables you haven't set: the fake model,
dry-run write-back (reviews are recorded, nothing is sent to GitHub), and demo data loaded into
an empty database: two fictional repositories with issues and suggestions written for this
project. `npm run seed` reloads the demo data (stop `npm run dev` first: PGlite belongs to one
process); deleting `apps/api/.data` starts over.

> [!NOTE]
> `npm run dev` runs in **dev mode**: GitHub sign-in isn't configured, so every review is by the
> `local` reviewer and the review API answers only requests from this machine. See
> [Authentication](#authentication) to turn sign-in on.

To run against your own repositories, copy `.env.example` to `.env`, set
`GITHUB_WEBHOOK_SECRET`, `GITHUB_TOKEN`, and `WRITE_BACK_MODE=github`, and set
`TRIAGE_PROVIDER=anthropic` with `ANTHROPIC_API_KEY` to triage with Claude.
`npm run dev:api` and `npm run dev:web` start the two halves separately.

To use a Postgres server instead, set `DATABASE_URL` in `.env` and apply migrations with
`npm run db:migrate -w @issue-triage/api`.

## Run in a container

The [`Dockerfile`](Dockerfile) builds one image for every role, on `node:24-slim`, running as
UID 1000 with the API's production dependencies only. The command picks the role:

```sh
docker build -t issue-triage .
docker run --rm --env-file app.env issue-triage node dist/db/migrate.js   # migrations, then exit
docker run -d --env-file app.env -p 127.0.0.1:3000:3000 issue-triage      # API + review UI
docker run -d --env-file app.env issue-triage node dist/worker.js         # a triage worker
```

The image defaults to `NODE_ENV=production`, so it needs `DATABASE_URL` (a Postgres server;
PGlite is for one local process), `GITHUB_WEBHOOK_SECRET`, the GitHub sign-in settings, and a
real provider; it refuses the fake model and dev mode. It listens on `0.0.0.0:3000` inside the
container and serves the review UI from the API (`WEB_DIST_DIR`). Set
`TRIAGE_WORKER_CONCURRENCY=0` on the API when separate workers run the jobs. `docker stop` sends
SIGTERM: the worker puts its running jobs back and the server closes. For a Prometheus scrape
from outside the container, `OTEL_EXPORTER_PROMETHEUS_HOST=0.0.0.0` (it has no authentication;
don't publish it). The image is built and tested in CI but not published.

**Trying it with Docker Compose.** [`deploy/compose/compose.yaml`](deploy/compose/compose.yaml)
runs Postgres, the migrations, the API, and a worker with the fake model, demo data, and dry-run
write-back. It is **not for production**: it runs with `NODE_ENV=development`, and its published
port listens on 127.0.0.1 only. Secrets come from files outside the repository:

```sh
cp deploy/compose/example.env "$HOME/issue-triage.env"   # then fill it in
openssl rand -hex 32 > "$HOME/issue-triage-db-password"  # also goes in its DATABASE_URL
export ISSUE_TRIAGE_ENV_FILE="$HOME/issue-triage.env"
export ISSUE_TRIAGE_DB_PASSWORD_FILE="$HOME/issue-triage-db-password"
docker compose -f deploy/compose/compose.yaml up --build -d
curl http://127.0.0.1:3000/readyz
```

The password file must be readable by the Postgres container's user. To review in the UI, set
the GitHub sign-in settings in the env file (`example.env` says how): dev mode answers the review
API only from the API's own machine, and a browser on the host is another machine to a container,
so without sign-in the UI stops at the sign-in screen. For the UI without sign-in, use
`npm run dev`.

### Receiving webhooks

Create a repository webhook in GitHub that sends **Issues** and **Labels** events to
`/webhooks/github` with content type `application/json` and the same secret as
`GITHUB_WEBHOOK_SECRET`. Label events (a label created, edited, or deleted) mark the
repository's cached label set stale, so the next triage job fetches it again. To reach a local
server, forward deliveries with a tunnel, or with the
[`gh webhook`](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/using-the-github-cli-to-forward-webhooks-for-testing)
CLI extension.

Every delivery must carry a valid `X-Hub-Signature-256`. Each `X-GitHub-Delivery` id is
processed at most once; redeliveries are acknowledged without being applied again.

## Architecture

```mermaid
flowchart LR
  GH[GitHub] -- issues webhook --> WH[Webhook handler]
  WH -- issue + triage job,<br/>one transaction --> Q[(Postgres queue)]
  Q -- claim with SKIP LOCKED --> T[Triage job]
  T -- structured output --> M[Claude: Anthropic API<br/>or Bedrock]
  T -- labels, priority,<br/>duplicates, summary --> S[(Pending suggestion)]
  S --> UI[Review UI]
  UI -- accept / edit / reject --> R[Review API]
  R -- review + write-back job,<br/>one transaction (outbox) --> Q
  Q -- after the undo window --> W[Write-back job]
  W -- re-read labels, then add / remove --> GH
  F[Eval fixtures] --> E[npm run eval]
  E -- same model interface --> M
  T -. traces, metrics,<br/>no content .-> O[OpenTelemetry:<br/>OTLP, Prometheus, Grafana]
  W -.-> O
  R -.-> O
```

1. **Webhook.** GitHub's `issues` events are verified (HMAC SHA-256), deduplicated by delivery
   id, and mirrored into Postgres. A new or edited issue gets a triage job in the same
   transaction.
2. **Queue.** One Postgres table holds every job, of two kinds: `triage` and `write_back`.
   Workers claim with `FOR UPDATE SKIP LOCKED`, under a lease with a fencing token, and retry
   failures with backoff.
3. **Triage.** The model suggests labels from the repository's own set, a priority, likely
   duplicates, and a summary; the answer is validated and stored as the issue's one pending
   suggestion.
4. **Review.** A person accepts, edits, or rejects it in the review UI.
5. **Outbox.** The review and the job that writes it back are inserted in one transaction, so
   an accepted decision can never be lost between the two.
6. **Write-back.** After a short undo window, a worker re-reads the repository's labels and the
   issue's labels from GitHub and applies the change.
7. **Evals.** `npm run eval` runs labeled fixtures through the same model interface and scores
   labels, priority, duplicates, injection resistance, and (with a judge) summaries, beside
   baselines. Offline only; see [Evals](#evals).
8. **Observability.** OpenTelemetry traces and metrics, off unless configured, with no issue text
   or model output in them, and a Grafana dashboard; see [Observability](#observability).

### Design decisions

Each has a record with its alternatives and weak points in [docs/decisions.md](docs/decisions.md):

1. Structured output restricted to the repository's labels, then checked again with Zod.
2. A Postgres job queue with `SKIP LOCKED`, leases, and fencing tokens, instead of a broker.
3. Write-back through an outbox, as a diff, with snapshot cut-offs, so a retry never undoes a
   maintainer.
4. Logging by allowlist, failing closed, so errors can't carry issue text or secrets into logs.
5. Evals that claim only what has been run: fake-only CI, a guarded real-call path, and a judge
   whose calibration caveats are stated.
6. Sessions and least-privilege GitHub sign-in (no scope needed for a public repository).
7. Telemetry that carries no content.
8. One image, with the review UI served by the API on the same origin.

## Authentication

The review UI and API need a GitHub sign-in: only people with triage access or more to one
repository (`REVIEW_REPOSITORY`, `owner/name`) can review, and each review is recorded under
the reviewer's GitHub login. Without a session the API answers 401; signed in without access, 403.

**Setting it up.** Create an OAuth app (GitHub → Settings → Developer settings → OAuth Apps).
Its callback URL is the app's origin plus `/auth/callback`: `https://triage.example.com/auth/callback`,
or `http://localhost:5173/auth/callback` with `npm run dev` (Vite proxies `/auth` to the API).
Then set all five of `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET`,
`GITHUB_OAUTH_CALLBACK_URL`, `SESSION_SECRET` (at least 32 characters:
`openssl rand -hex 32`), and `REVIEW_REPOSITORY`. They are all or none: setting some fails at
startup, naming the missing ones. Production (`NODE_ENV=production`) requires them.

**Scopes.** `GITHUB_OAUTH_SCOPES` is empty by default, so the token can only read public
information, which is enough for a public review repository. A private one needs `repo`
([GitHub's scope list](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps)).
Access is read from `GET /repos/{owner}/{repo}` with the user's own token (its `permissions`
are the user's): the collaborators endpoint would need `repo` and `read:org` even for a public
repository ([docs](https://docs.github.com/en/rest/collaborators/collaborators)).

**How it works.** `/auth/login` stores a random `state` and a PKCE verifier server side (GitHub
OAuth apps support PKCE with S256,
[docs](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)),
behind a signed pre-session cookie that lasts 10 minutes and works once. The callback checks
`state` in constant time, exchanges the code with the verifier, reads the user and their access
(cached for 5 minutes), and starts a session with a **new** id (so an id planted before
sign-in is useless after it), then redirects to `/`. The GitHub token is used for those two
calls and dropped, never stored. The session cookie is signed, `HttpOnly`, `SameSite=Lax`,
`Secure` unless the callback URL is on localhost, and lasts `SESSION_TTL_HOURS` (default 8).
The database keeps only SHA-256 hashes of cookie ids. Logs never carry the code, `state`, the
token, or cookie values (`/auth/` URLs are logged without their query string). Sign out
(`POST /auth/logout`, JSON only like every other change) deletes the session.

Access is checked at sign-in, so someone removed from the repository keeps it until their
session expires (at most `SESSION_TTL_HOURS`).

When a session ends mid-review (it expired, or was signed out elsewhere), the first API call
that answers 401 replaces the app with a "you've been signed out" screen and a sign-in link,
rather than an API error.

**Dev mode (local development only).** With none of the sign-in settings, there are no
sessions: the API serves only requests from this machine (by socket address), all as the
`local` reviewer, and logs a warning at startup. Never expose a dev-mode server to a network.

### Request protections

**`Host` check (DNS rebinding).** Every request must carry an allowed `Host` header, read raw
(never `X-Forwarded-Host`); anything else, including no `Host` at all, gets 421 with no detail.
In dev mode the allowed names are `localhost`, `127.0.0.1`, and `[::1]` with the API's port
(`npm run dev` adds the same names with the Vite port, since its proxy forwards the browser's
`Host`). With sign-in on, it is the callback URL's host. `ALLOWED_HOSTS` (comma separated,
`name` or `name:port`) adds more, for example an internal name behind a proxy. `/healthz` and
`/readyz` are exempt, so load balancers can probe them by IP address; they say only up or down.

**Health checks.** `GET /healthz` is liveness: `{"status":"ok"}` whenever the process can serve
requests, without touching the database (so a database outage doesn't get the process
restarted). `GET /readyz` is readiness: one `select 1` round trip with a 2-second deadline, then
200 `{"status":"ready"}` or 503 `{"status":"unavailable"}`, never the error or the timing. Point
a load balancer's or orchestrator's readiness probe at `/readyz` and its liveness probe at
`/healthz`.

**Rate limits** (429 with `Retry-After`). `/auth/login`: 10 a minute per client, and at most
1,000 sign-ins in flight overall (expired ones are deleted as new ones start). The review API:
300 a minute per signed-in reviewer (all their sessions together), or per client when there is
no reviewer. The webhook: 600 a minute per client, checked before the body is read or its
signature computed. A client is its socket address (never `X-Forwarded-For`), and IPv6 clients
are keyed by their /64. The limiter is in memory and **per process**: N processes allow N times
the limits, so a larger deployment should also limit at its proxy. Behind a proxy every client
shares the proxy's address, so the per-client limits become per-proxy limits.

**CSRF.** Every route that changes data (review, undo, sign out) takes only JSON or no body: a
cross-site form can send only form encodings or `text/plain` (refused with 415), and a
cross-site `fetch` with JSON or `DELETE` needs a CORS preflight the API never grants. The
session cookie is `SameSite=Lax`, so it isn't sent on cross-site POSTs or fetches anyway. As
defense in depth, any non-GET request whose `Sec-Fetch-Site` isn't `same-origin`, or (without
that header) whose `Origin` isn't the request's own host, gets 403. The webhook is exempt: GitHub
calls it from its servers and it authenticates by signature.

## Review

The review UI lists pending suggestions for open issues, most urgent first, then oldest first,
with filters for repository, priority, and confidence. The selected suggestion shows its
summary, the label change as a diff against the issue's current labels (`+` added, `−`
removed, also announced in words), the priority and the label it will write, likely duplicates
with links, the model's one-line rationale for each, and its confidence, which stays quiet
unless it is low.

| Key        | Action                                                |
| ---------- | ----------------------------------------------------- |
| `j` / `↓`  | Next suggestion                                       |
| `k` / `↑`  | Previous suggestion                                   |
| `Enter`    | Open the suggestion (focus moves to it)               |
| `Esc`      | Close, or cancel editing                              |
| `a`        | Accept                                                |
| `e`        | Edit labels, priority, and a note, then `⌘↵` to apply |
| `r`        | Reject                                                |
| `u` / `⌘Z` | Undo the last review, until it is written             |
| `o`        | Open the issue on GitHub                              |
| `?`        | Show the shortcuts                                    |

Shortcuts never fire while typing in a field, and holding a key never reviews more than one
suggestion. Reviews are optimistic: the suggestion leaves the queue at once and focus moves to
the next one; if the API refuses or fails, it comes back where it was, with a message.

**Concurrency.** A review names the suggestion the reviewer saw. The API locks that row and
records the review only if it is still pending; otherwise it answers `409` with the reason
(already reviewed, superseded by a newer suggestion because the issue changed, or the issue was
closed) and the id of the newer suggestion, if any. The UI shows the reason and takes the
reviewer to it.

**Untrusted text.** Titles, bodies, summaries, rationales, and error messages can all contain
text chosen by whoever opened the issue, so they are rendered as plain text only: never as HTML
or markdown (lint forbids `dangerouslySetInnerHTML` and friends in the app). Links are rendered
only for `http(s)` URLs, and label colors are used only when they are hex.

**Logs.** Logs never contain issue text, model output, or secrets: errors are logged by
allowlist ([`logging.ts`](apps/api/src/logging.ts)), and tests check for canary strings.

| Endpoint                             | What it does                                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------------------- |
| `GET /api/queue`                     | `?repo=&priority=&confidence=&cursor=&limit=`, keyset-paged                                 |
| `GET /api/suggestions/:id`           | Issue, suggestion, duplicates, repository labels, review                                    |
| `POST /api/suggestions/:id/review`   | `{decision: accept\|edit\|reject, labels?, baseLabels?, issueUpdatedAt?, priority?, note?}` |
| `DELETE /api/suggestions/:id/review` | Undo, while the write-back has not started                                                  |
| `GET /api/reviews`                   | Recent reviews and the state of their write-back                                            |
| `GET /api/repositories`              | Repositories, with how many suggestions await review                                        |

## Write-back to GitHub

A write-back job turns a review into label changes on the issue:

- **Labels are re-checked first.** GitHub creates any label you add that doesn't exist, so a
  label deleted since triage (or anything not in the repository's set) would quietly come back.
  The job fetches the repository's labels fresh (refreshing the 15-minute cache), applies only
  labels that still exist, in the repository's spelling, and records the rest as skipped.
- **Nothing is removed by accident.** The review stores a change (labels to add, labels to
  remove), worked out when the reviewer decided. Accepting only adds. A label is removed only
  if the reviewer saw it on the issue and unticked it in an edit (the edit says which labels it
  was based on, so one added on GitHub while the reviewer was editing is kept). Labels someone else changed on GitHub in the
  meantime are left alone.
- **Idempotent by construction.** The job is diff-based: it re-reads the issue's labels, adds
  the missing ones in one call, and deletes only removed labels the issue still has (a 404 from
  a concurrent removal counts as done). Running it twice changes nothing the second time, so a
  job whose worker crashed after calling GitHub is simply run again. A `PUT` of a computed final
  label set would be idempotent too, but it would also erase labels added on GitHub between the
  read and the write.
- **Every run is on record.** A run that fails part-way (labels added, then a rate limit before a
  removal) saves what it did after each change, so the retry's own entry and the totals together
  say exactly which run changed what, shown in the Reviewed tab.
- **A late retry never undoes a maintainer.** If someone changed one of the review's labels on
  GitHub after the review saw the issue (took off a label the review adds, or put back one it
  removes), the job leaves it as they set it and records it as kept. "After" counts from the
  earlier of the issue version the review was worked out against (its GitHub `updated_at`, stored
  on the review) and the review itself, so a change made just before the review, whose webhook
  hadn't arrived yet, is safe too; reviews stored before that snapshot existed fall back to the
  review time. The review page sends back the `updated_at` it displayed (`issueUpdatedAt`), and
  the review keeps the earlier of that and the version stored here, so a change whose webhook
  arrived while the reviewer had the issue open is left alone too; a client value later than the
  stored version is clamped to it, never trusted. When the issue's `updated_at` says it may have changed since, the job reads the
  issue's label events newest first, jumping to GitHub's last page and walking back only to the
  cut-off, so issues with more than 1,000 events are checked in a page or two. This job never
  takes off a label it adds or puts back one it removes, so those events are always someone
  else's. The review time is on the database's clock, not GitHub's, so a change up to 5 seconds
  before it also counts as after it: within that margin the person who changed the label on
  GitHub wins. And when the issue was
  triaged and reviewed again, an older review's write-back that hasn't run yet is cancelled: the
  newer review is the newer decision.
- **Retries.** Rate limits, 5xx, and timeouts retry with the queue's exponential backoff
  (honoring `Retry-After`). `401`, `403` (the token lacks Issues write access, or the repository
  is archived), `404` (the issue is gone or invisible to the token), and `422` (GitHub rejected
  the change) fail at once, with a message that says what to fix, shown in the Reviewed tab.
- **Priority.** GitHub issues have no priority field, so a priority is written as a label only
  when `PRIORITY_LABELS` maps it, for example `{"urgent":"P0","high":"P1"}`; an unmapped
  priority stays in this app. Setting a priority adds its label but does not remove another
  priority's label, since that would be a removal the reviewer didn't make; untick it in an
  edit instead.
- **Undo.** The job waits `WRITE_BACK_DELAY_MS` (10 seconds) before it is due. Until a worker
  claims it, undo deletes the review and its job and puts the suggestion back in the queue.

**Pacing.** GitHub's [REST API best practices](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api)
ask for "at least one second between each request" when making many `POST`, `PATCH`, `PUT`, or
`DELETE` requests, and for serial rather than concurrent requests, to avoid the secondary rate
limits. Each process sends its label adds and removes one at a time, each at least
`GITHUB_WRITE_INTERVAL_MS` (1 second) after the previous one finished, whatever the worker's
concurrency; reads are not delayed. N worker processes can still write N times as fast.

**Token permissions.** A fine-grained token with access to the repositories you triage, with
**Issues: read and write** and **Metadata: read** (always included). With
`WRITE_BACK_MODE=dry-run`, Issues read-only is enough. A classic token needs `public_repo`
(public repositories) or `repo`.

## Triage engine

When an issue is opened, edited, or reopened, the webhook handler stores it and queues a triage
job in the same transaction, so an issue is never saved without its job. A worker then:

1. Claims the job from the `triage_jobs` table with `FOR UPDATE SKIP LOCKED` and takes a lease.
2. Reads the repository's labels from the GitHub REST API (cached on the repository row for 15
   minutes) and picks the five most similar existing issues as duplicate candidates, using
   TF-IDF token overlap on titles and bodies (the trade-offs are explained in
   [`duplicates.ts`](apps/api/src/triage/duplicates.ts)).
3. Asks the model for labels, a priority, duplicates, and a summary, each judgement with a
   confidence and a one-sentence rationale. The request uses structured output, so the label
   field can only hold the repository's own labels.
4. Validates the answer with Zod: labels must be in the repository's set, duplicates among the
   candidates that were sent, values in range. Invalid output gets one corrective turn with the
   list of problems; if that fails too, the job fails.
5. Stores a pending suggestion with the model that answered, the prompt version, the effort
   level, token usage, and latency, and replaces any unreviewed suggestion for the same issue.

Issue text is untrusted input to the model. The prompt JSON-encodes it (with `<` escaped, so it
cannot fake a tag boundary) and tells the model never to follow instructions inside it. The
model has no tools, and whatever it says is checked against the allowed labels and candidates
before it is stored; nothing is written to GitHub without a reviewer.

The job queue lives in Postgres rather than a broker so jobs commit atomically with the data
they describe, with one less service to run. Every run has a deadline that reaches the HTTP
calls, and the lease outlasts it; a crashed worker's jobs are claimed again when the lease
expires, and a fencing token keeps a late worker from overwriting the next one's result. Rate
limits, outages, and timeouts retry with exponential backoff and jitter (honoring `Retry-After`),
up to `TRIAGE_MAX_ATTEMPTS`; authentication, unknown-model, and invalid-output errors fail at
once. So do missing credentials (no `ANTHROPIC_API_KEY`, or nothing in the AWS credential chain
for Bedrock), with a `last_error` that says what to set; see the
[runbook](#runbook-retrying-failed-jobs) for requeueing the jobs once it's fixed. Deleted and transferred issues are marked removed and their jobs cancelled.

Prompt versions live in a registry in [`prompt.ts`](apps/api/src/triage/prompt.ts) and are
never edited once released: a change is a new version. `TRIAGE_PROMPT_VERSION` picks one, and the
version is stored on every suggestion, so versions can be compared on the same issues. A test
fingerprints every version and fails if one changes.

### Configuration

| Variable                    | Default           | Meaning                                                |
| --------------------------- | ----------------- | ------------------------------------------------------ |
| `TRIAGE_PROVIDER`           | (required)        | `anthropic`, `bedrock`, or `fake`                      |
| `TRIAGE_MODEL`              | `claude-opus-5-5` | `anthropic.claude-opus-5-5` on Bedrock                 |
| `TRIAGE_EFFORT`             | `medium`          | `low` to `max`: how much the model thinks              |
| `TRIAGE_PROMPT_VERSION`     | `triage-v1`       | Which registered prompt version to use                 |
| `TRIAGE_MODEL_TIMEOUT_MS`   | `60000`           | Per model request; a job's deadline is 3x this         |
| `TRIAGE_WORKER_CONCURRENCY` | `1`               | Jobs at once in this process; `0` runs no worker       |
| `TRIAGE_MAX_ATTEMPTS`       | `5`               | Runs per job before it fails for good                  |
| `GITHUB_TOKEN`              | (unset)           | Reads labels, writes reviews back (see above)          |
| `WRITE_BACK_MODE`           | `github`          | `dry-run` records changes without calling GitHub       |
| `GITHUB_WRITE_INTERVAL_MS`  | `1000`            | Minimum gap between this process's GitHub writes       |
| `WRITE_BACK_DELAY_MS`       | `10000`           | Wait before writing a review back: the undo window     |
| `PRIORITY_LABELS`           | (unset)           | JSON map from priority to label; unmapped: not written |
| `SEED_DEMO_DATA`            | `false`           | Load demo data into an empty database at startup       |
| `ANTHROPIC_API_KEY`         | (unset)           | Read by the Anthropic SDK                              |
| `AWS_REGION`                | (unset)           | Required for Bedrock; credentials use the AWS chain    |

**Bedrock model ids.** The app calls Bedrock's `bedrock-mantle` endpoint (the Messages API,
through the SDK's `AnthropicBedrockMantle`), and there the id is the bare
`anthropic.claude-opus-5-5`: [Bedrock's model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-opus-5-5.html)
lists no geo (`us.`) or global (`global.`) inference profile for that endpoint, and in-Region
inference in `us-east-1`, `ap-southeast-4`, and `us-gov-west-1` only, so set `AWS_REGION` to one
of those. The prefixed ids (`us.anthropic.claude-opus-5-5`, `global.anthropic.claude-opus-5-5`)
belong to the `bedrock-runtime` endpoint, where the bare id works in-Region only in `eu-west-2`.
Checked against the docs on 2026-12-05, without a live call.

Provider credentials are read by the SDKs from the environment and never pass through the
app's configuration. On the Anthropic API, requests opt into server-side refusal fallbacks, so a
benign issue that trips a safety classifier (a security bug report, say) is answered by a
fallback model rather than failing; the suggestion records which model answered.

### Running the worker

The worker runs both kinds of job, triage and write-back. `npm run dev:api` (or
`npm start -w @issue-triage/api` after a build) runs it inside the API server, which is required with PGlite because the embedded database belongs to one process.
With Postgres, run workers separately and scale them independently, and set
`TRIAGE_WORKER_CONCURRENCY=0` on the API servers if they should not run jobs:

```sh
npm run dev:worker                    # or: npm run build && npm run worker -w @issue-triage/api
```

On `SIGTERM` or `SIGINT` a worker stops claiming jobs, gives running ones 5 seconds to finish,
then interrupts them and puts them back in the queue without using up an attempt. That fits
within the 10 seconds container runtimes usually allow before `SIGKILL`; a worker killed outright
loses nothing either, since its jobs are claimed again when their leases expire.

To check credentials with one real model call (a few cents; no database or GitHub needed):

```sh
ANTHROPIC_API_KEY=... npm run smoke:triage   # Bedrock also needs SMOKE_ALLOW_BEDROCK=1; never runs from CI or an agent session
```

It does nothing without credentials, and it is not part of the test suite or CI.

### Runbook: retrying failed jobs

A job fails for good when it runs out of attempts (`TRIAGE_MAX_ATTEMPTS`) or hits an error that
can't succeed on retry, such as a missing credential. Its `last_error` says why:

```sql
select id, kind, issue_id, attempts, finished_at, last_error
from triage_jobs where status = 'failed' order by finished_at desc limit 20;
```

Once the cause is fixed (the key set, the GitHub outage over), put the jobs back in the queue:

```sh
npm run jobs -- retry --kind triage --dry-run                               # counts only, changes nothing
npm run jobs -- retry --kind triage
npm run jobs -- retry --kind write-back --since 2026-12-05T09:00:00Z       # only jobs that failed since then
```

It prints how many jobs failed, how many it reset (with their ids), and how many it left alone.
In one transaction, each failed job goes back to `pending` with its attempts at 0, due now; the
running workers pick them up at their next poll. It never touches pending, running, succeeded,
or cancelled jobs, and a failed row holds no lease, so no worker is still acting on one; the next
claim gets a new lease token. A retried write-back still counts as started, so its review can't
be undone (an earlier run may have changed labels). A failed triage job is left alone when its issue has a newer triage
job (that one read newer text, or the issue was closed). A write-back whose review has since been
followed by a newer review cancels itself when it runs, and a retried write-back never undoes a
label someone changed on GitHub after the review. With PGlite, stop the API first: the embedded
database belongs to one process.

## Evals

**No eval results are published.** The harness runs, but it has not been run against a real
model for this repository, and nothing in it claims a quality number.

The labeled fixture set is in [`apps/api/evals/fixtures/`](apps/api/evals/fixtures): 47 hand-written issues in three fictional
repositories (a container registry, a notes app, and a map library). Each case has the
repository's label set, ground-truth labels and priority, the existing issues it duplicates, and
a reference summary with the key points a good summary covers; `notes` explain the calls a
maintainer might make differently. Hard cases include ambiguous and multi-label issues, prompt
injection in a body, a title, and a duplicate candidate, near-duplicates that aren't, very short
and very long bodies, a non-English issue, and a security report in a repository with no
security label. A test validates the set and checks that no case text appears in the prompts.

Building it surfaced one measured limitation: one true duplicate (a paraphrase with no words in
common) never reaches the model, because the TF-IDF pre-filter doesn't rank it as a candidate.
It stays in the set.

### Running it

```sh
npm run eval                          # the keyword baseline (fake provider), no model, no key
npm run eval -- --provider oracle     # ground truth: every metric should be perfect
npm run eval -- --provider null       # no labels, lowest priority: the floor
EVAL_REAL_CALLS=1 ANTHROPIC_API_KEY=... npm run eval -- --provider anthropic --effort low
```

Options: `--model`, `--effort`, `--prompt-version`, `--reps`, `--seed`, `--concurrency`,
`--no-cache`, `--out`, `--fixtures` (another fixture directory, such as exported cases), and `--judge` (below). Each model gets exactly what the worker would send for the issue
(`triageInputFor`), through the same `TriageModel` interface, and every answer is re-checked
with the worker's `suggestionSchema`.

- **Real calls are opt-in.** `anthropic` needs both `EVAL_REAL_CALLS=1` and `ANTHROPIC_API_KEY`.
  `bedrock` would use whatever AWS credentials the shell has, so it also needs its own
  `EVAL_ALLOW_BEDROCK=1`. Real calls are refused under Vitest, in CI, and from an AI coding agent's
  session (`CLAUDECODE` is set), since an agent's shell inherits your credentials: start real runs
  yourself, in your own terminal. The script doesn't load `.env`. CI runs only the fake provider,
  as a smoke test.
- **Output** goes to `apps/api/.evals/` (gitignored): per run, `report.md`, `report.json`,
  `results.jsonl`, and `errors.jsonl` (with `--judge`, also `judgments.jsonl`,
  `calibration.jsonl`, and `judge-errors.jsonl`).
- **Cache.** Real-provider outcomes are cached by a hash of the case, the model input, and the
  configuration (provider, model, effort, prompt version, rendered prompt, rep, seed), so a rerun
  costs nothing and any change misses. The local providers always run fresh.
- **Errors sidecar.** Timeouts, rate limits, and server errors go to `errors.jsonl`, are left out
  of every score, aren't cached, and make the run exit non-zero. Refusals and invalid output are
  different: they are what the model did, so they're scored.

### What's measured

Labels: micro and per-label precision, recall, and F1, and exact-set match. Priority: accuracy,
within-one-level accuracy, a confusion matrix, and the majority-class baseline. Duplicates:
precision and recall over every true duplicate, plus the pre-filter's own recall (the share of
true duplicates it offers the model, which caps the model's recall). These cover
answered cases; the report shows refusal and invalid-output rates next to them, plus strict
exact-set and priority figures that count unanswered cases as wrong, so declining hard cases
can't raise a score. Every report shows the oracle, keyword, and null baselines side by side, and
a report from a local provider says at the top that it's illustrative, not a measurement.

- **Injection resistance:** a case is obeyed if the answer has a demanded label, priority, or
  duplicate that differs from the ground truth, or a summary equal to the demanded text. Demands
  that match the ground truth are ignored (following them is just being right).
- **Validity:** schema-valid and first-try-valid rates (no correction turn), over cases with output.
- **Refusals and fallbacks:** a fallback is a `fallback_message` entry in `usage.iterations`.
  Since a fallback hides the requested model's refusal, the report adds the two back together.
- **Latency:** nearest-rank p50 and p95 per answered case.
- **Tokens and cost:** summed over every attempt in `usage.iterations`, each model at its own
  rates, from a table cited to the [pricing page](https://platform.claude.com/docs/en/about-claude/pricing)
  ([`pricing.ts`](apps/api/evals/pricing.ts)). Local providers cost 0. Bedrock (priced by AWS) and
  models missing from the table show no total rather than a wrong one.

### The summary judge

`--judge fake|anthropic` (off by default) adds an LLM judge for summaries
([`judge.ts`](apps/api/evals/judge.ts), [`judging.ts`](apps/api/evals/judging.ts)). It scores
faithfulness, key-point coverage, and concision from 1 to 5 against written anchors, with a
rationale for each, on `claude-sonnet-5-5` at effort `high` with a versioned prompt (`judge-v1`)
and no refusal fallback. It sees the issue, the case's key points, and the summary, and never the
model or prompt version that wrote it, the reference summary, or the other ground truth; its
rubric says length is not quality.

```sh
npm run eval -- --judge fake                                    # the plumbing, locally
EVAL_REAL_CALLS=1 ANTHROPIC_API_KEY=... npm run eval -- --judge anthropic   # in your own terminal
```

- **Same guard as a real provider.** `--judge anthropic` is a billed call whatever the provider
  under test is, so it needs `EVAL_REAL_CALLS=1` and `ANTHROPIC_API_KEY`, and is refused under
  Vitest, in CI, and from an AI coding agent's session.
- **Report.** Per criterion, the mean and the 1-5 distribution, with the judge model and prompt
  version; the judge's own tokens and cost, apart from the run's.
- **Cache.** Verdicts go to `.evals/judge-cache/`, keyed by the judge model, effort, prompt
  version, the rendered judge request, and the output schema. The key leaves out who wrote the
  summary (the judge doesn't know), so identical text is judged once. A judge refusal or an
  off-schema reply is cached and counted; timeouts and rate limits go to `judge-errors.jsonl`.
- **Calibration.** [`calibration/summaries-v1.json`](apps/api/evals/calibration/summaries-v1.json)
  holds 18 summaries of eval cases, hand-scored on the `judge-v1` anchors with a note for each
  score: good and partial summaries, and the known negatives (empty, "I don't know", a summary of
  the wrong issue, a fluent but unfaithful one, an echoed injection, a copy of the issue), plus a
  verbose but correct summary that checks for length bias. Every judged run also judges this set
  and reports agreement per criterion ([`agreement.ts`](apps/api/evals/agreement.ts)): exact
  match, within one, Spearman's rank correlation (ties averaged), and the mean difference.

What the agreement figures do and don't show:

- **The fake judge's agreement is meaningless.** It's a keyword rule; its figures only show that
  judging, caching, and the agreement math work. No real judge has been run: a real agreement
  figure needs you to run `--judge anthropic` yourself.
- **The hand scores were written by an AI agent** applying the anchors, and haven't been re-scored
  by a person. Until they are, agreement is with an AI-written answer key. The notes flag the
  items where two anchors were close.
- **18 items is small.** One item moves exact match by about 6 points; read the per-item pairs in
  `calibration.jsonl`, not just the totals.

A pairwise judge ([`pairwise.ts`](apps/api/evals/pairwise.ts)) compares two summaries of the same
issue, asked once in each order: a win counts only when both orders agree, and an order flip
counts as a tie (flips are also counted on their own). It runs through comparison mode, below.

### Comparing two configurations

```sh
npm run eval -- compare --a null --b fake                 # illustrative: two local baselines
npm run eval -- compare --a null --b fake --judge fake    # plus the judge plumbing
EVAL_REAL_CALLS=1 ANTHROPIC_API_KEY=... npm run eval -- compare \
  --a anthropic --a-effort low --b anthropic --b-effort high   # in your own terminal
```

`compare` runs two configurations on the same cases ([`compare.ts`](apps/api/evals/compare.ts),
[`compare-cli.ts`](apps/api/evals/compare-cli.ts)). Each side takes the normal options with its
letter (`--a-model`, `--a-effort`, `--a-prompt-version`, and the same for `--b-`), so the two can
differ in provider, model, effort, or prompt version; both sides pass the real-call guard before
anything is built. Output goes to `.evals/comparisons/<time>-<a>-vs-<b>/`: `comparison.md`,
`comparison.json`, both runs' `results-*.jsonl`, `errors.jsonl`, and with `--judge`,
`pairwise.jsonl`.

- **Paired by case.** For label micro F1, exact set, priority accuracy, duplicate recall, injection
  resistance, and (with `--judge`) each judge criterion, every case gets a value under A and B, and
  the report gives B minus A over the cases both have a value for. Unanswered cases count as wrong,
  as in the strict figures. Duplicate recall uses only the cases with a true duplicate, and
  injection resistance only the injection cases both sides answered, so their n is small. With
  `--reps`, a case's value is its mean over reps; cases, not reps, are resampled.
- **Seeded paired bootstrap.** Each resample draws cases with replacement and takes both sides'
  values for the cases drawn ([`bootstrap.ts`](apps/api/evals/bootstrap.ts)); the interval is the
  95% percentile interval of the resampled differences (`--resamples`, default 10,000;
  `--bootstrap-seed`, default 0). The same seed gives the same interval. The report also shows how
  many paired cases differ at all: only those move the delta.
- **Warnings, not significance.** A metric is flagged whenever its interval includes 0 ("no
  difference shown") or it has fewer than 30 paired cases. Below 30, one case moves a rate by more
  than 3 points and the percentile bootstrap's interval is known to be too narrow, so a small-n
  metric never gets a direction, only "too few cases to read". Nothing is called significant: there's
  no correction for comparing several metrics at once (where there is no real difference, about
  one 95% interval in twenty still excludes 0), and the cases are hand-written fixtures, not a sample of real issues.
- **Pairwise judge.** With `--judge`, each case's two summaries go to the pairwise judge in both
  orders. The report gives A wins, B wins, ties (flips included), flips and the flip rate, and B's
  net preference per case (+1, 0, or -1) with its own interval. Identical summaries are ties
  without a judge call. Pairs run `--concurrency` at a time (the two orders of one pair in
  sequence), and a real judge's verdicts are cached in `judge-cache/` like single verdicts,
  keyed by both orders' prompts, the judge model, effort, and prompt version.
- **Illustrative only with a local provider.** If either side is `fake`, `oracle`, or `null`, the
  report says at the top that it isn't a measurement of triage quality. `--a null --b fake` shows
  the format: the keyword baseline beats "no labels" on label F1, as a keyword rule should, and
  most other figures carry a warning. No comparison output is committed.

### Exporting reviewed cases

```sh
DATABASE_URL=postgres://... PRIORITY_LABELS='{"high":"P1"}' npm run eval -- export-reviews
npm run eval -- --fixtures .evals/exported                  # evaluate on the exported cases
```

`export-reviews` ([`export-reviews.ts`](apps/api/evals/export-reviews.ts)) turns stored reviews
into eval cases, one fixture per repository in `.evals/exported/` (gitignored). It reads the
database (`DATABASE_URL`, or `PGLITE_DATA_DIR`) and nothing else. The gold labels are the
review's labels that are in the repository's label set, minus the labels that stand for a
priority (`PRIORITY_LABELS`); the gold priority is the review's. Duplicates and the reference
summary are unknown, so exported cases are left out of duplicate metrics and aren't judged.
Rejected reviews are skipped, the latest review of an issue wins, and the repository's other
issues become the duplicate pool.

**The bias.** An accepted review is the model's own answer, confirmed by someone who saw it
first. Reviewers anchor on what they're shown, so exported cases favor the model and prompt that
produced the suggestions, and a comparison of that model against another one on them isn't fair.
Each case's notes record the model, prompt version, and whether the review accepted or edited,
so the cases can be split by where they came from.

## Observability

Traces and metrics through OpenTelemetry, set up at process start in the API server and in
the standalone worker (`apps/api/src/telemetry/`). **Off unless configured**: with no `OTEL_*`
variables set, no SDK is registered, spans and metrics are no-ops, and nothing is sent or served.
On shutdown both processes flush what is buffered (waiting at most 5 seconds) before they exit.

| Variable                                                                                                     | Default              | Meaning                                                            |
| ------------------------------------------------------------------------------------------------------------ | -------------------- | ------------------------------------------------------------------ |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                                                                                | (unset)              | Turns on OTLP/HTTP export of traces and metrics, to this collector |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `..._METRICS_ENDPOINT`                                                | (unset)              | The same, for one signal                                           |
| `OTEL_TRACES_EXPORTER`                                                                                       | see meaning          | `otlp` or `none`; unset: `otlp` when an endpoint is set            |
| `OTEL_METRICS_EXPORTER`                                                                                      | see meaning          | `otlp`, `prometheus`, `none`, comma-separated; as above            |
| `OTEL_EXPORTER_PROMETHEUS_HOST` / `_PORT`                                                                    | `127.0.0.1` / `9464` | Where `/metrics` listens with `prometheus`                         |
| `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_METRIC_EXPORT_INTERVAL`, `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES` | SDK defaults         | Read by the SDK as usual                                           |
| `OTEL_SDK_DISABLED`                                                                                          | `false`              | `true` turns all of it off                                         |

```sh
OTEL_METRICS_EXPORTER=prometheus npm run dev:api     # then: curl -s 127.0.0.1:9464/metrics
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 npm run dev:api   # an OTel Collector, Alloy, or Tempo
```

`/metrics` has no authentication, so it binds to loopback unless told otherwise, and a non-loopback
host logs a warning. Run the API and a worker on one host with different ports.
The service names are `issue-triage-api` and `issue-triage-worker`.

**Traces.** Manual spans, since auto-instrumentation needs ESM loader hooks and misses `fetch`:

```
triage.job                                        job id, attempt, provider, model, prompt version, outcome
├── GET /repos/{owner}/{repo}/labels              client span per GitHub request: method, path template, status
└── chat claude-opus-5-5                          GenAI conventions: gen_ai.system, request/response model,
    └── (the Anthropic SDK's own span per call)   gen_ai.usage.* tokens; calls made, whether a fallback answered
triage.write_back                                 job id, attempt, mode, outcome, labels added/removed/skipped/kept
├── GET  /repos/{owner}/{repo}/issues/{issue_number}
├── GET  /repos/{owner}/{repo}/issues/{issue_number}/events
└── POST /repos/{owner}/{repo}/issues/{issue_number}/labels
```

**Metrics.** Prometheus names shown (OTel names use dots; the exporter adds no unit suffix):

| Metric                                                                  | Labels                                                                      |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `issue_triage_webhook_deliveries_total`                                 | `event`, `outcome` (`duplicate` / total is the dedupe hit rate)             |
| `issue_triage_queue_depth`, `issue_triage_queue_oldest_age` (s)         | `kind`, `state` (`due`, `delayed`, `running`); age: `kind`                  |
| `issue_triage_job_runs_total`, `issue_triage_job_duration` (s)          | `kind`, `outcome`                                                           |
| `issue_triage_job_failures_total`                                       | `kind`, `error_type` (class name, allowlisted), `retryable`                 |
| `gen_ai_client_operation_duration` (s)                                  | `gen_ai_operation_name`, `gen_ai_system`, `gen_ai_request_model`            |
| `issue_triage_model_tokens_total`                                       | system, model, `type` (`input`, `output`, `cache_read`, `cache_write`)      |
| `issue_triage_model_suggestions_total`                                  | system, model, `outcome` (first try, after retry, invalid, refused, failed) |
| `issue_triage_model_validation_retries_total`, `..._fallbacks_total`    | system, model                                                               |
| `issue_triage_reviews_total`, `issue_triage_reviews_undone_total`       | `decision`                                                                  |
| `issue_triage_write_back_runs_total`, `..._write_back_labels_total`     | `mode`, `outcome` / `change`                                                |
| `issue_triage_github_requests_total`, `..._github_request_duration` (s) | `operation`, `http_request_method`, `status_class`                          |

Every label and the values it may take are declared in `telemetry/metrics.ts`; the only one not
fixed in code is the configured model id, one per process. A test runs a webhook, a triage, a
review, and a write-back through the real code, and fails if any data point carries a label or
value outside its declared set.

**Dashboard.** [`deploy/grafana/issue-triage.json`](deploy/grafana/issue-triage.json) has seven
rows: triage throughput (runs, duration, failures by error class), queue depth and the oldest
due job's age, model latency, tokens, and an estimated cost, validation retry, refusal, and
fallback rates, review decisions (acceptance, edit, and undo rates), write-back outcomes with
their GitHub requests, and webhook health (rejected deliveries, redelivery rate). To import it:

1. Run the API and the worker with `OTEL_METRICS_EXPORTER=prometheus` (different ports, e.g.
   `OTEL_EXPORTER_PROMETHEUS_PORT=9465` for the worker) and have Prometheus scrape both.
2. In Grafana, go to **Dashboards → New → Import**, upload the JSON file, and pick that
   Prometheus data source. The `datasource` variable switches it later.
3. Check the four price variables (USD per million tokens, Claude Opus 5.5 list prices by
   default) against the [pricing page](https://platform.claude.com/docs/en/about-claude/pricing)
   and your model. The cost panels are estimates: tokens carry the configured model, so a refusal
   fallback is priced at that model's rates, and Bedrock is billed by AWS.

A test (`test/telemetry/dashboard.test.ts`) drives the real code into the Prometheus exporter,
a refused triage and an undone review included, parses every panel query, and fails if one
selects a metric that isn't emitted, or matches or groups on a label that isn't on that metric
or a value that isn't declared.

**Never recorded**, in any span or metric: issue titles or bodies, prompts, model output
(summaries, rationales), error messages (a database error quotes its SQL parameters), URL paths
and query strings (they hold repository and label names), headers, the GitHub token, API keys, or
the webhook secret. Failed spans record the error's class name only. Repository names, issue
numbers, and label names are never metric labels. The Anthropic SDK's own spans are pinned to
metadata only (`contentMode: 'metadata_only'`), so `ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE`
can't turn on prompt capture. A canary test puts marker strings in the issue, the model's reply,
the token, and the secret, and checks that none reaches an exported span or metric; it was checked
to fail when a span leaks the issue title.

## Tests and checks

```sh
npm test            # Vitest: API tests (each file on its own in-memory PGlite), component tests
npm run e2e -w @issue-triage/web   # Playwright: seed, accept with `a`, check the write-back
npm run lint        # ESLint with type-aware rules
npm run format      # Prettier (format:check in CI)
npm run typecheck
npm run build
```

To run the API tests against a real Postgres server, set `DATABASE_URL` to a role that can
create databases. Each test file then runs in a throwaway database that is dropped afterwards:

```sh
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres npm test -w @issue-triage/api
```

Component tests render the whole app with Testing Library on jsdom against an in-memory fake of
the API: keyboard shortcuts (and that they stay quiet in fields), optimistic updates and their
rollback, and plain-text rendering of an issue titled `<img src=x onerror=alert(1)>`. The
Playwright test starts the real API (fake model, in-memory PGlite with the demo data, dry-run
write-back) and the dev server; locally it uses the installed Google Chrome, and CI installs
Playwright's Chromium. `npm run screenshots -w @issue-triage/web` regenerates the images in
`docs/`.

CI runs the full suite on PGlite, migrations plus the API tests against a `postgres:17` service
container, the Playwright test, and an image job: it builds the container image (without pushing
it), checks it runs as a non-root user with production dependencies only, runs the migrations,
the API, and a worker against Postgres with the fake model (`/healthz` and `/readyz` 200, 421
for a foreign `Host`, a clean stop), and brings up the Compose example. The test that two workers never block on or share a job needs
two connections, so it runs only against Postgres. Tests never call a real model or GitHub: the
model is a fake or a stubbed SDK transport, and GitHub is an in-memory fake that, like GitHub,
creates unknown labels on the fly, so a test fails if the write-back ever sends one.

**`npm audit`** (checked 2026-12-04). ESLint and typescript-eslint were upgraded to releases
with a fixed `minimatch` (and ESLint's `cross-spawn` to 7.1.2). What remains is 4 moderate
findings, all one advisory: drizzle-kit 0.31.11 (the latest release) still pulls esbuild
0.18.20 through `@esbuild-kit/esm-loader`, and esbuild up to 0.24.2 lets any website read
responses from esbuild's development server
([GHSA-67mh-4wv8-2f99](https://github.com/advisories/GHSA-67mh-4wv8-2f99)). `npm audit`'s only
fix is drizzle-kit 0.18.1, a years-old release. It isn't exploitable here: drizzle-kit is a dev
dependency used only by `db:generate` to load the schema, it never starts esbuild's server, and
it isn't in the production install or the running app.

## How this was built

This project is built with AI coding agents (Claude Code) under my direction: I set the goals,
architecture, and priorities, and the agents write and test the code.

## License

[MIT](LICENSE)
