-- Read-only pre-retirement check for the legacy `jev-trend-research` service.
-- See docs/trends/JEV-RETIREMENT.md. The owner runs this; agents never run SQL
-- against production.
--
--   psql "<production DATABASE_URL>" -X -v ON_ERROR_STOP=1 -f scripts/ops/jev-retirement-check.sql
--
-- It writes nothing: everything runs inside one READ ONLY transaction that ends
-- with ROLLBACK, and each statement is limited to 15 seconds. It prints no query
-- text and no secrets. Columns used are those created by api/migrations 030, 032
-- and 033 (trend_research_runs has no "engine" column: Alexandria stores it in
-- details->>'engine').
--
-- How runs are told apart (api/src/trends/routes.ts; trend-worker/src/index.ts at commit 8d54428):
--   * Alexandria runs always have a trend_alexandria_jobs row; request_key 'alexandria:...'.
--   * Jev-only runs have no trend_alexandria_jobs row; request_key 'manual:...' (old UI),
--     'schedule:...' (Jev scheduler) or a bootstrap key. Only Jev ever processed them.

BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '2s';

-- 0. Context. Safe to retire: read_only = on and the database is the production one you meant.
SELECT current_database() AS database, now() AS checked_at,
       current_setting('transaction_read_only') AS read_only;

-- 1. Runs by queue, origin and status.
--    Safe to retire: every 'jev_only' row has a terminal status (done/partial/blocked/failed);
--    no 'jev_only' row is 'queued' or 'running'. 'alexandria' rows are Alexandria's own work.
SELECT CASE WHEN j.run_id IS NULL THEN 'jev_only' ELSE 'alexandria' END AS queue,
       CASE WHEN r.request_key LIKE 'alexandria:%' THEN 'alexandria'
            WHEN r.request_key LIKE 'manual:%' THEN 'legacy_ui'
            WHEN r.request_key LIKE 'schedule:%' THEN 'jev_schedule'
            ELSE 'other_or_bootstrap' END AS origin,
       COALESCE(r.details->>'engine', CASE WHEN r.details ? 'jev_status' THEN 'jev' END, '-') AS engine,
       r.status AS run_status, COALESCE(j.state, '-') AS alexandria_state,
       count(*) AS runs, min(r.created_at) AS first_created, max(r.created_at) AS last_created
FROM trend_research_runs r
LEFT JOIN trend_alexandria_jobs j ON j.run_id = r.id
GROUP BY 1, 2, 3, 4, 5
ORDER BY 1 DESC, 2, 4, 5;

-- 2. Jev-only work still pending: queued or running runs with no trend_alexandria_jobs row.
--    Nothing will process these after Jev is gone (Alexandria claims only trend_alexandria_jobs).
--    Safe to retire: 0 rows. If rows appear, do not requeue them into Alexandria; follow
--    "Queued legacy runs" in docs/trends/JEV-RETIREMENT.md.
SELECT r.id, r.request_key, r.status, r.created_at, r.started_at, r.heartbeat_at, r.worker_id,
       r.request->>'platform' AS platform, (r.request->>'probe_only')::boolean AS probe_only
FROM trend_research_runs r
WHERE r.status IN ('queued', 'running')
  AND NOT EXISTS (SELECT 1 FROM trend_alexandria_jobs j WHERE j.run_id = r.id)
ORDER BY r.created_at;

-- 3. Runs marked 'running' whose heartbeat is older than 12 minutes (the Jev reaper's rule,
--    trend-worker/src/index.ts:28 at 8d54428). Jev would mark ALL of these 'failed', including
--    Alexandria runs parked while waiting for an OpenAI response.
--    Safe to retire: no 'jev_only' rows. 'alexandria' rows here are exactly what a restarted
--    Jev would wrongly fail; they are another reason not to restart it.
SELECT CASE WHEN j.run_id IS NULL THEN 'jev_only' ELSE 'alexandria' END AS queue,
       r.id, r.status, COALESCE(j.state, '-') AS alexandria_state, r.heartbeat_at,
       now() - r.heartbeat_at AS heartbeat_age, r.details->>'openai_stage' AS openai_stage
FROM trend_research_runs r
LEFT JOIN trend_alexandria_jobs j ON j.run_id = r.id
WHERE r.status = 'running' AND (r.heartbeat_at IS NULL OR r.heartbeat_at < now() - interval '12 minutes')
ORDER BY r.heartbeat_at NULLS FIRST;

-- 4. Most recent activity per queue (trend_research_runs has no updated_at column; the latest
--    of its timestamps is used). Also shows whether the Jev scheduler has created anything.
--    Safe to retire: 'jev_only' timestamps all predate the Alexandria cutover (2026-11-15) or the
--    Jev crash (2026-12-14 15:43 UTC), and jev_schedule_last_created is empty or old, which means
--    TREND_RESEARCH_SCHEDULE_ENABLED has been off. 'alexandria' timestamps should be recent.
SELECT CASE WHEN j.run_id IS NULL THEN 'jev_only' ELSE 'alexandria' END AS queue,
       count(*) AS runs,
       max(r.created_at) AS last_created,
       max(GREATEST(r.created_at, r.started_at, r.finished_at, r.heartbeat_at)) AS last_activity,
       max(j.updated_at) AS last_alexandria_job_update,
       max(r.created_at) FILTER (WHERE r.request_key LIKE 'schedule:%') AS jev_schedule_last_created
FROM trend_research_runs r
LEFT JOIN trend_alexandria_jobs j ON j.run_id = r.id
GROUP BY 1
ORDER BY 1 DESC;

-- 5. Paid OpenAI calls recorded for Jev-only runs, by status.
--    A 'started' call with no response_id may have been charged and can never be reconciled
--    automatically (reconcileUsage needs a response id).
--    Safe to retire: uncertain_no_response_id = 0. Otherwise record the call ids in the
--    retirement note and reconcile them by hand against OpenAI usage; never requeue the run.
SELECT c.status, count(*) AS calls,
       count(*) FILTER (WHERE c.response_id IS NULL) AS no_response_id,
       count(*) FILTER (WHERE c.status = 'started' AND c.response_id IS NULL) AS uncertain_no_response_id,
       COALESCE(sum(GREATEST(COALESCE(c.estimated_usd, 0), c.reserved_usd)), 0) AS reserved_or_estimated_usd,
       max(c.created_at) AS last_created
FROM trend_provider_calls c
JOIN trend_research_runs r ON r.id = c.research_run_id
WHERE NOT EXISTS (SELECT 1 FROM trend_alexandria_jobs j WHERE j.run_id = r.id)
GROUP BY c.status
ORDER BY c.status;

-- 6. Who holds the shared consumer lock 424249 right now (pg_try_advisory_lock(bigint) shows up
--    as classid 0, objid 424249, objsubid 1). Session metadata only, no query text.
--    Safe to retire: 0 rows, or 1 granted row from the Alexandria worker while it is mid-tick
--    (it takes the lock every 10 s and releases it after each tick). Jev has 0 running replicas,
--    so it cannot hold it. Run this file two or three times; a holder that persists for many
--    minutes with Alexandria idle needs investigation before retiring.
SELECT l.pid, l.granted, a.application_name, a.client_addr, a.backend_start
FROM pg_locks l
LEFT JOIN pg_stat_activity a ON a.pid = l.pid
WHERE l.locktype = 'advisory'
  AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND l.classid = 0 AND l.objid = 424249 AND l.objsubid = 1;

-- 7. What is preserved. Retirement deletes no rows; record these numbers in the retirement note
--    so a later count can show nothing was lost. Safe to retire: any values (this is a record).
SELECT 'trend_research_runs' AS table_name, count(*) AS total_rows,
       count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM trend_alexandria_jobs j WHERE j.run_id = r.id)) AS jev_only_rows
FROM trend_research_runs r
UNION ALL
SELECT 'trend_sources', count(*), count(*) FILTER (WHERE provider_name IS NULL) FROM trend_sources
UNION ALL
SELECT 'trend_evidence_snapshots', count(*),
       count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM trend_alexandria_jobs j WHERE j.run_id = s.research_run_id))
FROM trend_evidence_snapshots s
UNION ALL
SELECT 'trend_provider_calls', count(*),
       count(*) FILTER (WHERE c.research_run_id IS NOT NULL
                          AND NOT EXISTS (SELECT 1 FROM trend_alexandria_jobs j WHERE j.run_id = c.research_run_id))
FROM trend_provider_calls c
UNION ALL
SELECT 'trend_alexandria_jobs', count(*), 0 FROM trend_alexandria_jobs
UNION ALL
SELECT 'trend_post_observations', count(*), 0 FROM trend_post_observations;
-- In trend_sources, jev_only_rows counts rows without provider_name (written by Jev or never
-- re-verified by Alexandria; the API labels them 'legacy_unverified').

-- 8. Notion synchronisation state of trend_sources. Alexandria keeps syncing rows with
--    notion_synced_at IS NULL every tick, so retiring Jev does not strand them.
--    Safe to retire: create_uncertain = 0 (otherwise reconcile those Notion pages first, as
--    api/src/trends/notion.ts requires, whichever worker created them).
SELECT status,
       count(*) AS sources,
       count(*) FILTER (WHERE notion_page_id IS NOT NULL) AS in_notion,
       count(*) FILTER (WHERE notion_synced_at IS NULL) AS sync_pending,
       count(*) FILTER (WHERE notion_sync_error = 'create_uncertain') AS create_uncertain,
       max(last_checked) AS last_checked
FROM trend_sources
GROUP BY status
ORDER BY status;

ROLLBACK;
