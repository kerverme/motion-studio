# Motion Studio — shared engineering guide

This is the shared reference for every engineer and coding agent working in this
repository (the owner, Codex and Claude). It describes how Motion Studio is built,
tested, deployed and kept safe. Feature documentation lives in `README.md` and
`docs/`; when this guide and a feature document disagree about *process*, this
guide wins, and the disagreement should be fixed in the same pull request.

Motion Studio (`studio.cloudbath.co`) is a separate product from **Re:Video Studio**
(`video.cloudbath.co`, its own repository). Do not apply Re:Video's workflows,
branch rules, release checklists or conventions here, and do not change the
Re:Video repository from work in this one. See [Re:Video boundary](#revideo-boundary).

## Branches

| Branch | Role |
|---|---|
| `codex/prompt-ab-sol-20261114` | **Production base.** The commit running on Railway comes from this branch. Every pull request targets it. |
| `main` | Stale (far behind the production base). Do not base work on it and do not open pull requests into it. |
| `codex/*` | Codex working branches. |
| `claude/*` | Claude working branches. |
| `feat/*`, `fix/*` | Older owner/agent feature branches. Treat open ones as someone else's work in progress. |

Rules:

- Work only on your own prefix. Never push to, rebase, force-push or "fix up" another
  agent's branch or pull request; leave a review comment instead.
- One focused change per branch and per pull request. Open pull requests as drafts.
- Only the owner merges and deploys. Agents never merge, deploy, restart services,
  change Railway variables or delete services unless the owner asks for that
  specific action in the current task.
- Before relying on "what is in production", confirm it from Railway deployment
  metadata (deployment commit per service), not from a branch name. Services are
  deployed individually and can run different commits.

Ownership:

| Area | Owner |
|---|---|
| Creative rendering pipeline, Lemo engine, HyperFrames, animation quality, Parallax 2.5D | Codex |
| Platform reliability, CI and automated tests, production safety, independent review | Claude |
| Product decisions, merges, deployments, credentials, paid tests | Owner |

Changes that cross an ownership line are proposed in a pull request and reviewed by
the owning side; they are not slipped into an unrelated pull request.

## Services (Railway project `motion-studio`, environment `production`)

| Service | Source | Runtime | Notes |
|---|---|---|---|
| `motion-api` | `api/` (`api/Dockerfile`) | Node 22, Hono, `tsx` | Serves `/app`, `/jobs`, `/health`. **Applies `api/migrations/*.sql` at boot.** Custom domain `studio.cloudbath.co`. |
| `motion-worker` | `worker/` | Python 3.12, FFmpeg | Claims every job kind except `lemo` and `lemo_director`: episode (Classic), text_video, UGC, reverse, test jobs. |
| `lemo-worker` | repo root, `lemo-worker/Dockerfile` | Python 3.12, FFmpeg | Claims `lemo` jobs and Parallax (`lemo_director` with `creative.engine = parallax_25d`). Imports `worker/motion_worker`, so `worker/motion_worker/**` changes redeploy it (`lemo-worker/railway.toml`). |
| `lemo-render-executor` | `lemo-worker/sandbox/railway-controller.ts` | Railway Function | Isolated render sandbox controller. |
| `alexandria-trend-research` | `api/Dockerfile.research` | Node | Trend research worker. |
| `jev-trend-research` | `trend-worker/` (branch `feat/jev-trend-research`) | Node | Legacy, not used by production paths. Do not restart it: its reaper and advisory lock overlap Alexandria. Retirement needs an owner decision. |
| Postgres | Railway Postgres 18 | | Single database shared by all services. |
| `motion-assets` | Railway bucket | | Private artifacts. Final delivery may use Cloudflare R2. |

The job queue is the Postgres `jobs` table (`FOR UPDATE SKIP LOCKED`, 10-minute lease
renewed by a heartbeat). There is one replica per worker.

### Deployment order

The owner deploys each service separately, pinned to a commit.

1. Every change must work in **either order**: the previous worker against the
   new schema, and the new worker against the previous schema. Migrations
   are additive. A worker must not require a column that the same release adds.
2. Default order: `lemo-worker` → `motion-worker` (only if `worker/` changed) →
   `motion-api` (runs the migrations at boot) → other services.
3. After a deploy that adds columns to a table the workers read with `SELECT *`
   or `RETURNING *` (`jobs`, `creative_calls`, `creative_approvals`,
   `creative_cache`, `episodes`, `audio_cache`), restart `motion-worker` and
   `lemo-worker`. psycopg's cached prepared plans fail with
   `cached plan must not change result type` until the connection is replaced. This
   stopped the queue after migration 042 and failed a job attempt after migration 052.
   Remove this step only after the workers stop using server-side prepared
   statements for those queries.
4. Feature flags (`PARALLAX_ENABLED`, `PARALLAX_PRODUCTION`, `PARALLAX_CAPS_JSON`, …)
   are switched separately from code deploys and only by the owner. Parallax
   specifics: `docs/parallax/RELEASE.md`.

### Database migrations

- New file `api/migrations/NNN_description.sql` with the next number. Never edit or
  rename an applied migration, and never write a down migration.
- `motion-api` applies pending files at boot inside an advisory lock (424242), one
  transaction per file, recorded in `schema_migrations`. A failing migration stops
  the API from booting. Keep migrations idempotent (`IF NOT EXISTS`) and short.
  Avoid long table rewrites and locks on `jobs`.
- Additive only: add nullable columns or columns with defaults, new tables, and
  indexes. Removing or renaming anything that a deployed service still reads
  takes two releases: stop reading it, then remove it later.
- Never run SQL against production from an agent session. Investigations use
  Railway logs and metrics. Data fixes are written as reviewed scripts and run by the owner.

## Testing

All tests run against local fakes and disposable databases. **No test may contact
a paid provider or production.** Database suites refuse any database whose name is
not the expected `*_test` name. Never point them at Railway.

The CI workflow (`.github/workflows/ci.yml`) runs everything below. Locally:

```bash
# API: typecheck and regression tests (database suites skip without their URLs)
cd api && npm ci && npm run typecheck
cd api && env -u DATABASE_URL -u OPENAI_API_KEY -u ANTHROPIC_API_KEY node --import tsx --test --test-concurrency=4 src/*.test.ts

# Workers (Python 3.12; install worker/requirements.txt, lemo-worker/requirements.txt and pytest)
cd worker && python -m pytest -q tests
PYTHONPATH="$PWD/worker:$PWD/lemo-worker" python -m pytest -q lemo-worker/tests

# Render controller and browser smoke checks (playwright on NODE_PATH; CHROME_BIN = a Chromium headless shell)
node --test lemo-worker/tests/executor-readiness.test.mjs
cd api && node tests/classic-confirm.browser.cjs && node tests/parallax.browser.cjs
```

PostgreSQL suites need an empty local database with the exact name shown.
`scripts/ci/reset-test-db.sh` recreates one, and with `--migrate` also applies the migrations:

| Variable | Database | Suites |
|---|---|---|
| `LEMO_TEST_DATABASE_URL` | `lemo_test` (pre-migrated for the API suites) | `api/src/lemo-repair-pg`, `parallax-routes`, `parallax-trial`; `lemo-worker/tests/test_ledger.py` |
| `LEMO_CANCEL_TEST_DATABASE_URL` | `lemo_cancelled_test` | `lemo-worker/tests/test_cancelled_recovery.py` |
| `CLASSIC_TEST_DATABASE_URL` | `lemo_test` | `worker/tests/test_classic_compute_retry.py` |
| `UGC_TEST_DATABASE_URL` | `ugc_test` | `api/src/ugc.test.ts` (also set `UGC_TEST_PYTHON`) |
| `REVIDEO_TEST_DATABASE_URL` | `revideo_import_test` | `api/src/revideo.test.ts` |
| `CAPTION_TEST_DATABASE_URL` | `caption_test` | `api/src/social-captions.test.ts` (`CAPTION_TEST_BROWSER=1` adds the browser check) |
| `STUDIO_PLANNER_TEST_DATABASE_URL` | `studio_planner_test` | `api/src/studio-planner-scheduling.test.ts` |
| `TOP_FIVE_TEST_DATABASE_URL` | `trend_search_test` | `api/src/trend-top-five.test.ts` (`TOP_FIVE_TEST_BROWSER=1` adds the browser check) |

Parallax API suites also need `PARALLAX_FIXTURE_PYTHON` pointing at a Python that has
`lemo-worker/requirements.txt` installed.

Expectations for every pull request:

- Run the suites that cover what you changed and report the commands and results in
  the pull request. A bug fix comes with a test that fails without it.
- Do not skip, delete or loosen a failing test to get green. If a test is stale
  because behaviour changed on purpose, update it in the same pull request and
  name the commit that changed the behaviour.
- UI changes: run the relevant `api/tests/*.browser.cjs` or `lemo-worker/tests/ui_smoke.cjs`
  at desktop and mobile widths.

## Paid providers: preventing duplicate and unapproved charges

Providers include OpenAI, Anthropic, Gemini, ElevenLabs, fal, Firecrawl, Buffer
publishing and Railway compute. The rules:

1. **Quote, then explicit owner approval.** Paid work starts only after the owner
   approves a quote that has a hard USD cap (`creative_approvals`, per-feature budgets,
   Firecrawl's 25 credits per research job). There is no silent auto-raise of a cap.
2. **Reserve before you send.** Write the ledger row (`creative_calls` with
   `UNIQUE(job_id, call_key)` and a `request_hash`, or the feature's equivalent) *before*
   the provider request. Reuse the same key on retry, never a new one.
3. **Unknown outcome = no resend.** A timeout, connection reset or 5xx after the request
   left the process means the charge may have happened. Mark the call
   `uncertain`/`unknown`, stop the job for reconciliation, and resume only by *reading*
   (poll with the saved provider id). Never retry a paid POST automatically. Retrying
   on HTTP 429 is allowed only where the existing code already does so.
4. **Not sent = not ambiguous.** Failures raised before the request leaves the process
   (cancellation, validation, preflight GETs) must not be recorded as ambiguous spend.
5. **Budget checks count reservations** until a verified actual cost replaces them.
6. **No paid calls from tests, CI, health checks or agent sessions.** Use the existing
   fakes (`MOTION_FAKE_ELEVEN=1`, local storage, HTTP fixtures). A real paid test needs the
   owner's specific approval of that test and its cost in the current conversation.
7. New paid integrations follow this pattern and include a test that a simulated
   timeout after the request produces exactly one provider request across retries.

## Production verification and rollback

After the owner deploys:

- Check each changed service's deployment status and logs in Railway: boot,
  `migration applied:` lines, queue polling, and no repeated errors over at least one
  poll interval. Check `motion-api` `GET /health` and the HTTP error rate.
- Verify with read-only requests and existing jobs. Do not create paid jobs to
  "test production".
- Watch for: `cached plan must not change result type` (restart the workers), Buffer
  `401/403` (key rejected), `EAI_AGAIN postgres.railway.internal` (DNS blip).

Rollback:

- Redeploy the previous successful deployment of the **same service** in Railway. Do
  not roll back the database. Additive migrations let the previous code run on
  the new schema.
- Keep tables, ledger rows, buckets and volumes. Never requeue a job whose paid call is
  `uncertain`; reconcile it first.
- Before rolling back a worker, stop new work of the affected kind from being created,
  and let running jobs finish or cancel them.

## Security and secrets

- Never print, log, commit or paste secret values (Railway variables, API keys,
  tokens, OAuth secrets). Refer to variables by name only, and use tools that
  show names rather than values.
- Do not modify production credentials. Rotating or replacing a key is an owner action;
  write down which variable on which service needs it.
- Owner-facing UI text and errors are Thai. Show an actionable Thai message, not a raw
  English exception, and keep raw details in logs.

## Re:Video boundary

Re:Video Studio is a separate repository, service and product. Its own documentation,
branch policy and release process apply only there. Motion Studio's integration with
it is limited to two contracts:

1. **Reverse bridge**: Re:Video's server calls Motion API with
   `x-reverse-bridge-token` (`api/src/reverse.ts`). Motion owns the reverse job state,
   which `motion-worker` processes.
2. **Finish-clip import**: Studio imports finished MP4s from Re:Video for posting
   (migration `047_revideo_import.sql`, `api/src/revideo.test.ts`).

A change to either contract needs a matching change and deployment in Re:Video and is
coordinated by the owner. Everything else in this repository is decided here.

## Pull requests

Use this body layout (the existing convention):

```
## Owner experience
What changes for the owner, in plain language (Thai is fine).

## Verification
Exact commands run and their results; what was not verified and why.

## Rollout
Services to deploy and in what order, migrations, flags, restart needs, rollback.
```
