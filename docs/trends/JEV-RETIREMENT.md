# Retiring the legacy `jev-trend-research` service

**สรุป:** บริการ Jev เดิมหยุดทำงาน (CRASHED) ตั้งแต่ 14 ธ.ค. 2026 และไม่มีเส้นทางใน production ใช้งานแล้ว
งานค้นเทรนด์ทั้งหมดทำโดย `alexandria-trend-research` เอกสารนี้คือขั้นตอนที่เจ้าของทำเองตามลำดับ
ไม่มีการลบตาราง แถวข้อมูล หรือ Notion และห้าม restart/redeploy บริการ Jev

Prepared 2026-12-16 against production base `0dd9e1b`. "Verified" items cite a file and line
(in `0dd9e1b` unless another commit is named) or a read-only Railway call made that day.
"Inference" items are reasoning that was not observed directly.

## Why retire

Verified:

- Railway `jev-trend-research` (service `5d5e1bc3-42f9-429c-b86c-84b983abaa2d`) builds
  `trend-worker/Dockerfile` from branch `feat/jev-trend-research` at `8d54428`. Its only active
  deployment `631e3fe9-f818-4482-94c7-97df45531817` is CRASHED, 0 of 1 replicas running, since
  2026-12-14 15:43:51 UTC. Last log lines: `startup_failed` (`fetch failed`) and
  `Error: getaddrinfo EAI_AGAIN postgres.railway.internal` raised from `tick`
  (`trend-worker/src/index.ts:21`). It had crashed and restarted once before
  (2026-12-12 16:12, `worker_ready` at 16:14:27 UTC). No log lines were returned between
  16:15 on 2026-12-12 and the final crash, so it did no research in that window. No log lines
  were returned for earlier dates (retention), so earlier activity is not visible.
- The service has no volume, no domain and no TCP proxy.
- `alexandria-trend-research` (service `1e357e16-5f6d-427c-813c-811d8739ddf6`) is Online, built
  from `codex/prompt-ab-sol-20261114` at `fc172d6` (root `/api`, `Dockerfile.research`), active
  deployment `863c1229` since 2026-12-03. Its logs show `research_worker_ready` (Notion ready, model
  verified) on 2026-12-12 and runs finishing `done` on 2026-12-14 and 2026-12-15 03:28 UTC.
  `api/src/trends/` and `api/Dockerfile.research` are identical in `fc172d6` and `0dd9e1b`.
- The API only creates Alexandria runs: `api/src/trends/routes.ts:120` inserts the run as
  `running` together with a `trend_alexandria_jobs` row (`routes.ts:124`), and the engine is fixed
  to `alexandria` (`routes.ts:9`). Only Jev's scheduler (`trend-worker/src/index.ts:30-34`), its
  bootstrap list (`index.ts:55-56`) and the PR #1-era UI (`manual:` keys, `api/src/trends/routes.ts:25-26`
  in `8d54428`) created `queued` runs, which only Jev consumes (`index.ts:35`).
- Jev and Alexandria compete for the same advisory lock 424249 (`trend-worker/src/index.ts:25`,
  `api/src/trends/worker.ts:43`). While Jev holds it, Alexandria skips its tick; a Jev run may last
  up to `TREND_TIMEOUT_MS` (default 360 s, at most 600 s, `trend-worker/src/adapter.ts:22`).
- Jev's reaper (`trend-worker/src/index.ts:28`) marks every `trend_research_runs` row with
  `status='running'` and a heartbeat older than 12 minutes as `failed`. It does not exclude
  Alexandria runs. The retry route sets an Alexandria run back to `running` without refreshing
  `heartbeat_at` (`api/src/trends/routes.ts:153`), so a running Jev can fail a run the owner has
  just resumed, leaving `trend_research_runs.status` out of step with `trend_alexandria_jobs.state`.
- The migration plan already called for this: `docs/trends/ALEXANDRIA-MIGRATION.md:9`.

Inference: restarting Jev would bring back only these conflicts; it adds no capability that
Alexandria lacks for the current UI, which reads only Alexandria jobs.

## Dependencies on `trend-worker/`

Verified, nothing outside `trend-worker/` needs it:

- No file outside `trend-worker/` mentions `trend-worker`, `jev` or `socai` except documentation
  (`docs/trends/*.md`). The matches in `api/src/*style-previews.json` and `api/package-lock.json`
  are inside base64 data.
- `api/Dockerfile` and `api/Dockerfile.research` copy only the `/api` root (both services use root
  `/api`). `api/tsconfig.json` includes only `src`. `worker/Dockerfile`, `lemo-worker/Dockerfile` and
  `lemo-worker/railway.toml` do not reference it. There is no root `package.json` or workspace list.
  The CI workflow on `claude/ci-pipeline` (`.github/workflows/ci.yml`) never runs
  `trend-worker` tests. `scripts/` has nothing for it. The repository `.dockerignore` has no entry for it.
- The dependency runs one way. `trend-worker` imports `api/src/trends/{store,notion,provider,policy}.ts`
  and `api/src/openai-response.ts` (`trend-worker/src/index.ts:6-8`, `adapter.ts:6-8`,
  `Dockerfile:17-20`). Alexandria and the API use all of these modules
  (`api/src/trends/orchestrator.ts:6-9`, `worker.ts:7-8`, `api/src/topic-suggestions.ts:8`), so they stay.
- Lock 424249 is still taken by Alexandria (`api/src/trends/worker.ts:43,51`). It stays.
- Jev applies migration 030 itself if missing (`trend-worker/src/index.ts:15-19`). `motion-api`
  and Alexandria apply all migrations (`api/src/trends/worker.ts:16-21`). Migrations stay.
- The `trend-worker/` tree is identical in `8d54428` (deployed), `7c324b2` (PR #1 head) and
  `0dd9e1b` (tree `2f120ca`).

## Database: what Jev writes and what Alexandria shares

No table is written only by Jev, so nothing is dropped. Verified from the code:

| Table / column | Jev (`trend-worker/src/index.ts`, `adapter.ts`) | Alexandria and API |
|---|---|---|
| `trend_research_runs` | inserts `queued` runs (scheduler, bootstrap), claims `queued` → `running`, reaps stale `running`, finishes runs | inserts `running` runs with a job row (`routes.ts:120`), updates them (`run-job.ts`, `routes.ts:153`) |
| `trend_research_runs.browser_actions`, `details->'jev_status'` | **Jev only** (`index.ts:42`) | not written |
| `trend_sources`, `trend_evidence_snapshots` | through shared `store.ts` `saveEvidence`, 7-day expiry, Notion sync columns | same functions (`orchestrator.ts:31`, `worker.ts:46-47`). `provider_name` and the verification columns are written only by Alexandria (`orchestrator.ts:34`) |
| `trend_provider_calls` | through shared `provider.ts` (keys `<run>:discovery`, `:decision-N`, `:assessment`) | same module (`:planner`, `:score`, `:top_five`) plus `topic-suggestions.ts:78-94` |
| `trend_alexandria_*`, `trend_post_observations`, `research_jobs` | not used | Alexandria and API only |
| `schema_migrations` | `030_trend_research.sql` only if missing | all migrations |
| Notion database `NOTION_TREND_DATABASE_ID` | through shared `notion.ts` | same module; Alexandria keeps syncing and expiring (`worker.ts:46-47`) and reconciling usage (`worker.ts:48`) |

Data written only by Jev is therefore rows: runs without a `trend_alexandria_jobs` row, sources
without `provider_name` (the API labels them `legacy_unverified`, `store.ts:25`), and the
`browser_actions` values.

## Environment variables (names only)

Variable names on `jev-trend-research` (Railway service config): `DATABASE_URL`, `NODE_ENV`,
`NOTION_TOKEN`, `NOTION_TREND_DATABASE_ID`, `OPENAI_API_KEY`, `PORT`, `TREND_BOOTSTRAP_TESTS_JSON`,
`TREND_CHROMIUM_NO_SANDBOX`, `TREND_DAILY_BUDGET_USD`, `TREND_MAX_STEPS`,
`TREND_RESEARCH_SCHEDULE_ENABLED`, `TREND_TIMEOUT_MS`, `TREND_VERIFIED_PLATFORMS`, `TZ`.

- Also set on `alexandria-trend-research`, keep them there: `DATABASE_URL`, `NODE_ENV`, `NOTION_TOKEN`,
  `NOTION_TREND_DATABASE_ID`, `OPENAI_API_KEY`, `PORT`, `TREND_DAILY_BUDGET_USD`, `TZ`.
- Also set on `motion-api`, keep them there: `TREND_VERIFIED_PLATFORMS` (read by `routes.ts:9`),
  `TREND_RESEARCH_MODEL`, `NOTION_TOKEN`, `OPENAI_API_KEY`, `DATABASE_URL`.
- Read only by `trend-worker` code: `TREND_BOOTSTRAP_TESTS_JSON`, `TREND_CHROMIUM_NO_SANDBOX`,
  `TREND_MAX_STEPS`, `TREND_RESEARCH_SCHEDULE_ENABLED`, `TREND_TIMEOUT_MS`, plus `TREND_DEFAULT_QUERY`,
  `SOCAI_BIN`, `CHROMIUM_BIN` (code or Dockerfile defaults, not set on the service).

Railway variables belong to a service: removing the Jev service removes only its own copies.
Do not delete, rotate or revoke the shared credentials (OpenAI key, Notion integration token):
Alexandria and `motion-api` use them.

Not verified: whether another service references `${{jev-trend-research.*}}`. Checking needs the
values, which are not read from an agent session. The owner checks this in the Railway dashboard
before removing the service.

## Owner checklist (in order)

1. **Run the read-only check** twice, a few minutes apart, and keep the output:
   `psql "<production DATABASE_URL>" -X -v ON_ERROR_STOP=1 -f scripts/ops/jev-retirement-check.sql`.
   It runs in a `READ ONLY` transaction with a 15 s statement timeout and ends with `ROLLBACK`.
   Each query states what "safe to retire" looks like.
2. **Confirm there is no Jev-only work and the schedule is off.** Query 2 returns no rows (or you
   accept leaving the listed rows as history, see below). Query 4 `jev_schedule_last_created` is
   empty or older than the cutover. Query 5 `uncertain_no_response_id` is 0, or the ids are written
   down for manual reconciliation. Query 8 `create_uncertain` is 0, or those Notion pages are
   reconciled. Optionally check `TREND_RESEARCH_SCHEDULE_ENABLED` in the dashboard.
3. **Make a record.** There is no volume to save. Write down the Query 7 counts, service id
   `5d5e1bc3-…`, deployment `631e3fe9-…`, commit `8d54428` and the variable names above. If you
   want a restore point, take a Railway Postgres backup. Retirement deletes no rows either way.
4. **Stop it for good.** Do not restart or redeploy `jev-trend-research`. It already runs 0
   replicas. Remove the service in Railway (owner action only), after the variable-reference check
   above. Removing it does not touch Postgres, the bucket or any other service. Until it is
   removed, do not push to `feat/jev-trend-research`. Inference: depending on the service's
   auto-deploy setting, which was not checked, a push matching its watch patterns could rebuild
   and start it.
5. **Merge the code-removal pull request** (branch `claude/retire-jev`). No deploy is needed:
   no running service builds `trend-worker/` from the production base. No migrations, flags or
   worker restarts.
6. **Close PR #1** with the comment in the appendix.
7. **Archive the branch as a tag**, then keep or delete the branch:
   `git tag -a archive/jev-trend-research 7c324b2 -m "Retired Jev trend research; deployed commit 8d54428"`
   and `git push origin archive/jev-trend-research`. `7c324b2` (PR #1 head) contains the deployed
   commit `8d54428` and the only file not in the production base, `docs/trends/RECHECK-2026-11-15.md`.
   Delete `feat/jev-trend-research` only after the tag exists and the Railway service is gone.

## What is preserved

- **Postgres:** no table, column, index, trigger, migration or row changes. Jev-only rows stay as history.
- **Notion:** the trend database and every page Jev created stay. Alexandria keeps syncing and expiring rows.
- **Lock 424249** stays in Alexandria (`api/src/trends/worker.ts:43`). After retirement it is the only user.
- **Shared code and settings:** `api/src/trends/*`, `api/src/openai-response.ts`, migrations 029–031,
  the shared variable names and credentials listed above.
- **History:** the Jev code at tag `archive/jev-trend-research` (and in git history). The reports
  `VALIDATION-2026-11-14.md` and `ALEXANDRIA-REPORT-2026-11-15.md` keep their content, with a pointer to this file.

## Rollback and recovery

- **Code removal:** `git revert` of the removal commit restores `trend-worker/`. It changes no
  running service.
- **Bringing Jev back** (only if Alexandria cannot serve and the owner decides): build commit
  `8d54428` (tag `archive/jev-trend-research`) as a service with root `/`, Dockerfile
  `trend-worker/Dockerfile`, the variable names above and 1 replica. Before it starts:
  - keep `TREND_RESEARCH_SCHEDULE_ENABLED` off and `TREND_BOOTSTRAP_TESTS_JSON` empty, or it creates
    paid runs at boot and every 6 hours (`index.ts:30-34`, `55-56`);
  - stop `alexandria-trend-research` while Jev runs, or first change the reaper to skip runs that
    have a `trend_alexandria_jobs` row (a reviewed pull request), because of the reaper and lock
    conflicts above;
  - the image downloads pinned third-party sources (Socai `340b9d7`, `jev-social` `2058ea2`, checked
    by hash); inference: those downloads may no longer be available.
  The schema stays compatible: every migration after 030 is additive.
- **Alexandria meanwhile:** it is a separate service with its own queue (`trend_alexandria_jobs`)
  and image. It already does the expiry, Notion sync and usage reconciliation Jev did
  (`api/src/trends/worker.ts:45-48`). Retiring Jev removes nothing it needs.
- **Queued legacy runs:** after retirement nothing claims `queued` runs without a job row. Leave
  them as history. Do not copy them into `trend_alexandria_jobs`: that would start paid Firecrawl
  and OpenAI work without a new quote. Legacy rows stuck in `running` also stay as they are
  (nothing reaps them any more). If you want them closed, ask for a separate, reviewed data-fix
  script. Never requeue a run that has an uncertain paid call (Query 5).

## Owner-only actions

Running the check on production; reading variable values or references in Railway; taking a
Postgres backup; removing the Railway service; merging; closing PR #1 and posting its comment;
creating and pushing the archive tag; deleting the branch; any data fix for legacy rows; manual
reconciliation of uncertain OpenAI calls. Agents never restart or redeploy Jev.

## Appendix: closing PR #1

PR #1 "Add gated Jev research and evidence-aware Thai topic suggestions" is an open draft from
`feat/jev-trend-research` (`7c324b2`) into `main` with 41 files. Verified 2026-12-16:

- The merge base of `7c324b2` and `0dd9e1b` is `e6ba9ce`. The only commit not in the production
  base is `7c324b2`, which adds one file.
- 10 `trend-worker/` files: identical in the base (removed by this branch on purpose).
- 12 other files are identical in the base: migrations `029`, `030`, `031`,
  `api/src/topic-suggestions.test.ts`, `api/src/trends.test.ts`, `docs/reverse/*.md` (3),
  `docs/trends/VALIDATION-2026-11-14.md`, `docs/trends/production-topic-generator.png`,
  `worker/motion_worker/reverse_progress.py`, `worker/tests/test_prompt_speech_character.py`.
- 18 files exist in the base in later versions that descend from the PR's: `api/src/{general-route.test,
  reverse-prompts.test,reverse-prompts,reverse,studio,topic-suggestions,trend-script.test}.ts`,
  `api/src/trends/{notion,policy,provider,routes,store}.ts`, `api/src/ui.html`,
  `docs/trends/OPERATIONS.md`, `worker/motion_worker/{reverse,reverse_prompt_audio,reverse_prompts}.py`,
  `worker/tests/test_reverse_prompts.py`.
- **Not in the base:** `docs/trends/RECHECK-2026-11-15.md` (an 81-line recheck report). Closing the
  pull request does not delete it; it stays reachable through the branch and the archive tag.

Draft comment (not posted):

> Closing without merging. Everything in this pull request except `docs/trends/RECHECK-2026-11-15.md`
> is already on the production base `codex/prompt-ab-sol-20261114` (identical or in later versions;
> the branches share `e6ba9ce`). Trend research now runs on `alexandria-trend-research`, and the Jev
> worker in `trend-worker/` is being retired: see `docs/trends/JEV-RETIREMENT.md`. The branch is
> kept as tag `archive/jev-trend-research` (`7c324b2`, deployed commit `8d54428`) so the code and the
> recheck report remain available. Database tables, rows and the Notion trend database are unchanged.
>
> ---
> _Generated by [Claude Code](https://claude.ai/code)_
