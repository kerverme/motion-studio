# Retiring the old trend service `jev-trend-research`

**สรุป:** Jev คือระบบค้นเทรนด์รุ่นแรก หยุดทำงานตั้งแต่ 14 ธ.ค. 2026 และไม่มีอะไรเรียกใช้แล้ว
งานค้นเทรนด์ทั้งหมดทำโดย `alexandria-trend-research` การเลิกใช้ Jev ไม่ลบข้อมูลใน Postgres หรือ Notion

**ห้ามกด Restart หรือ Redeploy ที่ `jev-trend-research`** เพราะโค้ดเก่าเขียนข้อมูลผิดลง Notion ได้
(ดูหัวข้อ "Why it must not run again")

**เงื่อนไขเดิมข้อหนึ่งยังไม่เกิดขึ้น:** แผนเดือน พ.ย. ให้เก็บ Jev ไว้จนกว่า Alexandria จะส่งเทรนด์จาก TikTok หรือ
Instagram เข้า Notion ได้จริงหนึ่งครั้ง วันนี้หน้าเว็บค้นจากเว็บอย่างเดียว จึงยังไม่มีครั้งนั้น แต่การเก็บ Jev ไว้ไม่ช่วย
เพราะในการทดสอบทุกครั้งที่บันทึกไว้ Jev ก็ดึงโพสต์ไม่ได้เลย

## ขั้นตอนที่เหลือ

สั่ง agent ได้ทีละข้อ เช่น "ลบบริการ jev-trend-research บน Railway"

1. **ลบบริการ `jev-trend-research` บน Railway** ลบแล้วกู้คืนไม่ได้ และตัวแปรของบริการนี้หายไปด้วย
   ฐานข้อมูล ไฟล์ และบริการอื่นไม่ถูกลบ ถ้าลบเองบนหน้าเว็บ ให้อ่านชื่อให้ตรงก่อนยืนยัน
   (Project Settings → Danger มีปุ่มลบทั้งโปรเจกต์อยู่ด้วย)
2. **Deploy `alexandria-trend-research` อีกครั้งด้วย commit เดิม แล้วอ่าน log** เพื่อพิสูจน์ว่าไม่ได้ยืมค่าตัวแปรจาก Jev
   บรรทัด `research_worker_ready` ต้องบอกว่า Notion `ready: true` ถ้าไม่ใช่ ให้ใส่ `NOTION_TREND_DATABASE_ID`
   จาก [OPERATIONS.md](OPERATIONS.md) แล้ว deploy ใหม่ ระหว่างนั้นหน้าค้นเทรนด์ยังใช้ได้
3. **ปิด PR #1 โดยไม่ merge** ใช้ข้อความท้ายเอกสารนี้ และเก็บ branch ไว้ ทำเมื่อไรก็ได้

## Why nothing needs it

Checked on 2026-12-27, in the code of the production base `9cf00c7` and read-only in Railway.

- **It is not running.** Its last deployment, `631e3fe9` of commit `8d54428`, crashed on 2026-12-14 at 15:43 UTC, when
  it could not look up the address of the database, and has used no CPU since. The service has no volume and no domain.
- **It had no work left.** It looked for a waiting job every 15 seconds and logged `research_started` before each one.
  Railway still has its log from 2026-11-27 on, and there is no such line in it. Nothing adds jobs to its queue any
  more: the page creates Alexandria jobs only (`api/src/trends/routes.ts`).
- **Nothing talks to it.** In the last seven days no service looked up its address or opened a connection to it.
- **Alexandria works without it.** Every search on the page after the crash (15, 17 and 18 December) ended as `done`
  with five results, and after its release on 25 December the worker reported itself ready, Notion included.
- **No code needs it.** `trend-worker/` imported modules from `api/src`, never the other way round. The API and
  Alexandria use all of these modules, so they stay, and so do the migrations.

Not checked: whether a variable of another service refers to one of Jev's, because looking shows secret values.
`motion-api` cannot need Jev's keys: its code has used an OpenAI key and a Notion token since 8 November, and Jev was
first deployed on 14 November. `OPERATIONS.md` says that Alexandria's keys refer to `motion-api`. Two more names exist
on Jev and Alexandria but not on `motion-api`: `NOTION_TREND_DATABASE_ID`, which `OPERATIONS.md` records, and
`TREND_DAILY_BUDGET_USD`, without which the code allows 2 USD a day. So no value is lost for good, and step 2 shows
whether the ID was borrowed.

The plan of November ([ALEXANDRIA-MIGRATION.md](ALEXANDRIA-MIGRATION.md)) kept Jev until Alexandria had brought one real
TikTok or Instagram trend into Notion. That is still open, because the page only starts searches of the web
(`web_top5`). Jev is no help with it: in its recorded tests of 14 and 15 November TikTok asked for a login, Instagram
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

- **Step 2, Alexandria does not become ready:** Railway keeps the running container until the new one answers `/health`
  with 200, so the page goes on. The database address or the OpenAI key referred to Jev after all: set it as on
  `motion-api`.
- **Step 2, ready but Notion is not:** `http_status` 401 means the token, so set `NOTION_TOKEN` as on `motion-api`.
  Any other number means the ID.
- **Alexandria fails later:** roll back to its previous deployment, which restores its variables too. Jev cannot stand
  in, because the page creates Alexandria jobs only and Jev never takes those.
- **The code is needed again:** `git revert -m 1` with the merge commit of the pull request that removed it. That
  changes no service.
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

## Comment for closing PR #1

Every commit of PR #1 (`feat/jev-trend-research` into `main`) except the last is in the history of the production base.
The last one, `7c324b2`, only adds the report `docs/trends/RECHECK-2026-11-15.md`.

> Closing without merging. Every commit of this pull request except the last is already in the history of the
> production base `codex/prompt-ab-sol-20261114`. The last one only adds the report
> `docs/trends/RECHECK-2026-11-15.md`, which stays readable here. Trend research runs on `alexandria-trend-research`
> now, and the Jev worker is retired: see `docs/trends/JEV-RETIREMENT.md` in the production base. No table, row or
> Notion page was removed.
>
> ---
> _Generated by [Claude Code](https://claude.ai/code)_
