# Retiring the old trend service `jev-trend-research`

**สรุป:** Jev คือระบบค้นเทรนด์รุ่นแรก หยุดทำงานตั้งแต่ 14 ธ.ค. 2026 และลบออกจาก Railway แล้วเมื่อ 27 ธ.ค. 2026
งานค้นเทรนด์ทั้งหมดทำโดย `alexandria-trend-research` ไม่มีข้อมูลใน Postgres หรือ Notion ถูกลบ **ไม่มีอะไรต้องทำต่อ**

## สิ่งที่ทำแล้วเมื่อ 27 ธ.ค. 2026

1. ลบโค้ด `trend-worker/` (PR #38) และลบบริการ `jev-trend-research` บน Railway
2. Deploy `alexandria-trend-research` ซ้ำด้วย commit เดิม (`cc32ba4`, deployment `d172e200`) เพื่อพิสูจน์ว่าไม่ได้ยืมค่าจาก Jev
   ผลคือฐานข้อมูล โมเดล Firecrawl และ Notion พร้อมครบ
3. ปิด PR #1 โดยไม่ merge และเก็บ branch `feat/jev-trend-research` ไว้

**เงื่อนไขเดิมข้อหนึ่งยังไม่เกิดขึ้น:** แผนเดือน พ.ย. ให้เก็บ Jev ไว้จนกว่า Alexandria จะส่งเทรนด์จาก TikTok หรือ
Instagram เข้า Notion ได้จริงหนึ่งครั้ง วันนี้หน้าเว็บค้นจากเว็บอย่างเดียว จึงยังไม่มีครั้งนั้น แต่การเก็บ Jev ไว้ไม่ช่วย
เพราะในการทดสอบทุกครั้งที่บันทึกไว้ Jev ก็ดึงโพสต์ไม่ได้เลย

## Why nothing needed it

Checked on 2026-12-27 before the removal, in the code of the production base `9cf00c7` and read-only in Railway.

- **It was not running.** Its last deployment, `631e3fe9` of commit `8d54428`, crashed on 2026-12-14 at 15:43 UTC, when
  it could not look up the address of the database, and used no CPU after that. The service had no volume and no domain.
- **It had no work left.** It looked for a waiting job every 15 seconds and logged `research_started` before each one.
  Railway still had its log from 2026-11-27 on, and there was no such line in it. Nothing adds jobs to its queue any
  more: the page creates Alexandria jobs only (`api/src/trends/routes.ts`).
- **Nothing talked to it.** In the last seven days no service had looked up its address or opened a connection to it.
- **Alexandria works without it.** Every search on the page after the crash (15, 17 and 18 December) ended as `done`
  with five results, and after its release on 25 December the worker reported itself ready, Notion included.
- **No code needed it.** `trend-worker/` imported modules from `api/src`, never the other way round. The API and
  Alexandria use all of these modules, so they stay, and so do the migrations.

Looking at the variables of another service shows secret values, so it was not checked beforehand whether one of them
referred to Jev's. The deployment of Alexandria after the removal answers it: its database address, OpenAI key, Notion
token and Notion database ID work without Jev. Only `TREND_DAILY_BUDGET_USD` does not show in the log. If it came from
Jev, the code now allows its default of 2 USD a day: set it on `alexandria-trend-research` if searches stop with
`Research daily cost budget reached`.

The plan of November ([ALEXANDRIA-MIGRATION.md](ALEXANDRIA-MIGRATION.md)) kept Jev until Alexandria had brought one real
TikTok or Instagram trend into Notion. That is still open, because the page only starts searches of the web
(`web_top5`). Jev was no help with it: in its recorded tests of 14 and 15 November TikTok asked for a login, Instagram
refused the page, and it collected no post.

## Why it must not run again

Its code is from November, but the database and the Notion pages are those that Alexandria uses today:

- It writes a YouTube source to Notion as "Instagram", and leaves the provider and cost fields of a new page empty.
- It marks every run without a sign of life for 12 minutes as failed, Alexandria's runs included.
- It holds the lock that Alexandria needs (`424249`) for up to ten minutes per search.

The lock itself stays: it keeps two Alexandria containers apart while a redeploy replaces one with the other.

## What stays

- **Postgres and Notion:** every table, row and page. No table belongs to Jev alone. Its own rows are the runs without
  a row in `trend_alexandria_jobs`, and the sources without `provider_name`.
- **Keys:** other services have an OpenAI key and a Notion token too. Do not revoke one because of this retirement.
- **Code:** `8d54428` is part of the history of the production base, and GitHub keeps the commits of a closed pull
  request.

## If something goes wrong

- **Alexandria fails:** roll back to its previous deployment, which restores its variables too. Jev cannot stand
  in, because the page creates Alexandria jobs only and Jev never takes those.
- **The code is needed again:** `git revert -m 1 7b3b9c8` brings `trend-worker/` back. That changes no service.
- **The old worker itself is needed again:** the faults above come back with it, and the page cannot use it. Stop
  Alexandria first, which ends trend search. Create a service from commit `8d54428` with root `/` and
  `trend-worker/Dockerfile`; the production base no longer builds it. Leave `TREND_RESEARCH_SCHEDULE_ENABLED` and
  `TREND_BOOTSTRAP_TESTS_JSON` unset, because both start paid searches. Its other variables were `DATABASE_URL`,
  `NODE_ENV`, `NOTION_TOKEN`, `NOTION_TREND_DATABASE_ID`, `OPENAI_API_KEY`, `PORT`, `TREND_CHROMIUM_NO_SANDBOX`,
  `TREND_DAILY_BUDGET_USD`, `TREND_MAX_STEPS`, `TREND_TIMEOUT_MS`, `TREND_VERIFIED_PLATFORMS` and `TZ`.

## Optional: ask the database

The log already shows that no job was left. This asks the tables. It only reads: paste it into `psql`, for example
after `railway connect Postgres`.

```sql
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '15s';
WITH jev AS (
  SELECT * FROM trend_research_runs r
  WHERE NOT EXISTS (SELECT 1 FROM trend_alexandria_jobs j WHERE j.run_id = r.id)
)
SELECT 'Jev jobs waiting or running (expected: 0)' AS question, count(*)::text AS answer
FROM jev WHERE status IN ('queued', 'running')
UNION ALL
SELECT 'Newest Jev job (expected: before the crash of 2026-12-14)', COALESCE(max(created_at)::text, 'none') FROM jev
UNION ALL
SELECT 'Jev jobs kept as history', count(*)::text FROM jev;
ROLLBACK;
```

If jobs are still waiting, leave them: nothing takes them any more. Do not copy them into `trend_alexandria_jobs`,
because that starts paid searches.
