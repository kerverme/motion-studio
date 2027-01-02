# Motion Studio: shared engineering guide

For everyone who changes this repository: the owner, Codex and Claude. It says how Motion Studio is built, tested,
deployed and kept safe. `README.md` and `docs/` describe the features: read the document of an area before you change
it. Where a document describes the process differently, this guide counts, and any pull request may correct that sentence.
An approval that is written in a document was for that one occasion.

Motion Studio (`studio.cloudbath.co`) is not Re:Video Studio (`video.cloudbath.co`, a repository of its own). Re:Video's
workflow, branch rules and release steps do not apply here, and work here changes nothing there. See
[Other products](#other-products).

## Branches

| Branch | Role |
|---|---|
| `codex/prompt-ab-sol-20261114` | **Production base.** The services are built from it, and every pull request goes into it. |
| `main` | Out of date, but still GitHub's default branch. Choose the production base yourself when you open a pull request. |
| `codex/*`, `claude/*` | Working branches of Codex and of Claude. |
| Every other name | Older branches. Treat an open one as someone else's work. |

- Push only to branches with your own prefix. Another agent's branch gets a review, never a push, a rebase or a repair.
- One topic per branch and pull request. Open pull requests as drafts.
- The owner decides about every merge and deployment. An agent merges, deploys, restarts a service, changes a Railway
  variable or deletes a service or stored data only when the owner asks for exactly that in the current conversation.
- A merge deploys nothing, and the services can run different commits. What runs in production is written in the
  deployments on Railway (one commit per service), not in a branch.

| Area | Who |
|---|---|
| Creative rendering, Lemo, HyperFrames, animation quality, Parallax | Codex |
| Reliability, tests and CI, production safety, independent review | Claude |
| Product decisions, merges, deployments, credentials, paid tests | Owner |

A change to the other agent's area is a pull request of its own, which that agent reviews. A task that the owner gives
you directly counts more than this table.

## Services

Railway project `motion-studio`, environment `production`, one replica of each service.

| Service | Built from | What it does | Log line when it is ready |
|---|---|---|---|
| `motion-api` | `api/Dockerfile`, Node 22 | The page `/app`, the API and the planner | `motion-api listening on` |
| `motion-worker` | `worker/Dockerfile`, Python 3.12 | Every job that `lemo-worker` does not take: Classic (`episode`), Text to Video and UGC (`text_video`), `reverse`, test jobs (`test_tts` is a paid request) | `db + storage ready` |
| `lemo-worker` | `lemo-worker/Dockerfile`, Python 3.12 | Lemo (`lemo`) and Parallax (`lemo_director`). It contains `worker/` as well, so a change there has to be deployed to both workers | `Lemo queue poll succeeded`, only while Lemo is switched on |
| `alexandria-trend-research` | `api/Dockerfile.research`, Node 24 | Trend research | `research_worker_ready` |
| `lemo-render-executor` | `lemo-worker/sandbox/railway-controller.ts` | A Railway Function that starts the isolated sandbox in which Lemo scenes are rendered | |
| `lemo-provider-check-20261112` | not in this repository | A check from November. Nothing here uses it | |
| `Postgres` | PostgreSQL 18 | The one database of all services | |

A commit alone never brings a change of the sandbox into production. The code of the Function is stored in the service,
and the renderer (`lemo-worker/sandbox/render.mjs` with `lemo-worker/vendor/lemo/core/lib.js`) is part of an image that
is built apart and pinned in `LEMO_SANDBOX_IMAGE`.

Work in progress is kept in the Railway bucket `motion-assets`, finished clips in Cloudflare R2, their records in
PostgreSQL and Notion. Google Drive is not used (the owner's decision of 2026-12-18).

Jobs wait in the table `jobs`. A worker takes one for ten minutes (`FOR UPDATE SKIP LOCKED`) and renews that every
minute while it works. After a worker was stopped, its job is taken again when that time is over. It goes on from the
stages that were saved, or stops if the outcome of a paid request is unknown. Two things are different: an interrupted
Parallax trial is not taken again, and trend searches wait in a table of their own (`trend_alexandria_jobs`).

### Deployment

1. Each service is deployed on its own, with the full hash of a commit of the production base. Until the last one is
   done, old and new run side by side. So every change has to work in both directions: old code with the new schema, and
   new code with the old schema.
2. Usual order: `lemo-worker`, `motion-worker`, `motion-api`, `alexandria-trend-research`, and only those that changed.
   A service that has to understand something new goes before the one that writes it. So the new workers run for a while
   without the new migration. Where that is not possible, `alexandria-trend-research` goes first: it applies new
   migrations too, and it writes no jobs for the workers. The pull request gives the order.
3. Deploy or restart a service while none of its work is running. The first four in the table send paid requests, and one
   that is cut off may be paid and lost.
   - The tab กำลังทำ on the page shows the drafts that `motion-api` is writing (the newest 5) and the jobs of Classic,
     Text to Video, Lemo and Parallax (the newest 30, failed ones included).
   - It does not show UGC, `reverse`, test jobs, the Parallax trial, trend searches and what the page requests directly
     (topic suggestions, previews, scripts, captions). The logs show part of it: `claimed job` and then its end in
     `motion-worker`, `research_started` and then `research_finished` or `research_failed` in
     `alexandria-trend-research`. For the rest ask the owner.
   - Look-ups of video model guides show only in their card on the Text to Video page. The next container goes on with
     them and sends nothing twice, but one that is cut off while Firecrawl reads a page for it can read no other page.
4. Switches such as `LEMO_ENABLED` (switched off, it stops Parallax too), `PARALLAX_ENABLED`, `PARALLAX_PRODUCTION`,
   `PARALLAX_CAPS_JSON` and `BUFFER_ENABLED` belong to the owner and are changed apart from the code. A changed variable
   deploys the service again, so point 3 counts for it as well. For Parallax see `docs/parallax/RELEASE.md`.
5. When `motion-api` starts, it imports new files in `api/drafts-inbox/` as drafts. This repository is public, so a new
   file there needs the owner's agreement.

### Migrations

- A new file `api/migrations/NNN_description.sql` gets the highest number of the production base plus one, because the
  files run in the order of their names. Look again before the merge: another pull request may have taken the number.
- Applied files are recorded by name in `schema_migrations`. Never change, rename or delete one, and write no down
  migrations.
- `motion-api` and `alexandria-trend-research` apply new files when they start, whichever comes first: under advisory
  lock 424242, one transaction per file (so `CREATE INDEX CONCURRENTLY` is not possible). When a file fails, the new
  version does not start and the old one keeps running.
- Only add or allow more: tables, indexes, columns that are nullable or have a default (with `IF NOT EXISTS`), one more
  value in a `CHECK`. What a deployed service still reads is removed in two releases: first nothing reads it any more,
  then it is dropped.
- No long locks on `jobs` and no rewrite of a large table.
- The workers need no restart afterwards. They use no server-side prepared statements (`prepare_threshold=None` in
  `worker/motion_worker/db.py`); keep it that way.
- No agent runs SQL against production. Use Railway's logs and metrics. A correction of data is a reviewed script that
  the owner runs.

## Tests

`.github/workflows/ci.yml` runs every test file, with the variables and databases each one needs, on every pull request
and after every merge into the production base: types and API tests, both workers, the suites with PostgreSQL, the real
`motion-api` killed and restarted during paid requests, and the page in browsers. It takes about seven minutes. In a pull
request, a newer push stops the run of the older one.

**No test contacts a paid provider or production.** Tests use local stand-ins for the providers and local databases, and
the suites refuse a database that does not have the `*_test` name they expect.

Unit tests (`api/src/*.test.ts`) and the Python tests of the workers are found by their folder. A browser or integration
test, a suite with a database of its own and a variable that switches tests on need a step in `ci.yml`; without it
`scripts/ci/every-test-has-a-job.sh` fails. It knows such a variable by the end of its name, so name a new one like the
existing ones (`…_TEST_DATABASE_URL`, `…_TEST_BROWSER`). `scripts/ci/no-skips.sh` fails when a suite left a test out.

The image of lemo-worker has ffmpeg 7.1, Ubuntu 24.04 has 6.1, and a command can give other results. CI takes ffmpeg out of
that image and puts it in `/usr/bin` (`scripts/ci/image-ffmpeg.sh`). Locally, for a change that touches pictures or sound, with
Docker: `folder=$(scripts/ci/image-ffmpeg.sh /tmp/image) && export PATH="$folder:$PATH"`. The scene renderer of Parallax still
takes the one in `/usr/bin` then. `worker/Dockerfile` does not pin its base, so the version in that image can change by itself.

Locally, from the root of the repository. Tests that need a database, a browser or a long render skip themselves here:

```bash
# Go on only when this succeeds. Otherwise it names the provider keys and database addresses to unset
scripts/ci/assert-no-provider-keys.sh && scripts/ci/every-test-has-a-job.sh

# API: Node 22. The Buffer tests need about three minutes
(cd api && npm ci && npm run typecheck && node --import tsx --test --test-concurrency=4 src/*.test.ts)

# Workers, after the API line because some tests start its code: Python 3.12, ffmpeg, fonts-noto-core, libraqm0, libcairo2
python3.12 -m venv /tmp/venv-worker && /tmp/venv-worker/bin/pip install -q -r worker/requirements.txt pytest==8.4.2
(cd worker && /tmp/venv-worker/bin/python -m pytest -q tests)
python3.12 -m venv /tmp/venv-lemo && /tmp/venv-lemo/bin/pip install -q --only-binary=:all: -r lemo-worker/requirements.txt pytest==8.4.2
PYTHONPATH="$PWD/worker:$PWD/lemo-worker" /tmp/venv-lemo/bin/python -m pytest -q lemo-worker/tests
```

For every other suite, copy its step from `ci.yml`. An example with PostgreSQL at 127.0.0.1:5432 (password in
`PGPASSWORD`; `TEST_PGHOST`, `TEST_PGPORT` and `TEST_PGUSER` choose another local server), and one with a browser:

```bash
scripts/ci/reset-test-db.sh --migrate lemo_test
(cd api && LEMO_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/lemo_test \
  node --import tsx --test --test-concurrency=1 src/lemo-repair-pg.test.ts)

# playwright and playwright-core on NODE_PATH as in ci.yml, CHROME_BIN = a Chromium headless shell
(cd api && node tests/classic-confirm.browser.cjs)
```

- A bug fix comes with a test that fails without it.
- Never skip, delete or loosen a test to get green. When behaviour changed on purpose, change the test in the same pull
  request and say why.
- A change to the page is looked at in a browser, at desktop and at mobile width.

## The page

- Texts and errors are Thai. They say what happened and what the owner can do next; the raw error goes to the log.
- What nobody has confirmed yet, such as a price or usage rights, is shown in red, with a tick box right there by which
  the owner accepts it (the owner's wish of 2026-12-18).

## Paid requests

OpenAI, Anthropic, Gemini, ElevenLabs, fal and Firecrawl cost the owner money.

1. **Approval first.** Paid work starts only when the owner starts or approves it. A production has a fixed maximum, a
   draft has one if the owner sets it, and nothing raises a maximum by itself. Nothing in `motion-api` starts paid work
   without the owner. Add no such thing without the owner's agreement.
2. **Reserve before sending.** The ledger row is written before the request: `creative_calls` with
   `UNIQUE(job_id, call_key)` and a `request_hash`, or the feature's own table. Another attempt uses the same key.
3. **A change of the request is for new jobs only.** Key and hash are made from the content of the request. With other
   content, a job that has already started pays a second time or stops. So it keeps the content it began with, as with
   `DELIVERIES` in `lemo-worker/lemo_worker/coding.py`.
4. **No clear answer means it may be paid, so it is not sent again.** After a timeout, a broken connection or a server
   error, mark the call `uncertain` (`unknown` in some tables) and stop. The work goes on when the result is read with
   the provider's saved ID, or when the owner accepts the possible loss. Only an answer that surely cost nothing (a
   refusal, or "busy" such as HTTP 429) can be followed by another attempt. Which answers these are is written in the
   code for each feature and provider, for example `REFUSED` and `BUSY` in `lemo-worker/lemo_worker/scene_providers.py`.
   Do not copy them to another one, and add none without the provider's documentation. Publishing follows the same rule:
   no second post after an unclear answer.
5. **A result that cannot be used was paid for all the same.** Save it as finished, with its cost. Another request needs
   an approval that includes it: the present one, as for the second attempt at a Lemo scene, or a new one of the owner.
6. **Not sent means not paid.** A failure before the request leaves (cancelled, invalid, a failed GET) is not recorded
   as unknown.
7. Budget checks count a reservation in full until the real cost is known.
8. **Save what was paid for.** An answer exists only in memory until it is saved. `savePaid` and `patient` in
   `api/src/database.ts` and `DB` in `worker/motion_worker/db.py` wait for a database that is away. They may run a
   statement twice, so the second run must change nothing more (no `x = x + cost`).
9. **Nothing paid from tests, CI, health checks or agent sessions.** That includes requests to Buffer: they use up the
   quota that the owner needs for publishing. A real paid test needs the owner's approval of that test and its cost in
   the current conversation.
10. A new paid integration follows these rules and has a test which shows that a timeout after the request leads to
    exactly one request, however often the job is repeated.

## After a deployment

- The deployment has the expected commit and succeeded, its log shows the line from the table above, and no error
  repeats. For `motion-api` also `GET /health` and the number of 5xx answers.
- `database is away, waiting` followed by `database is back after` is a restart of PostgreSQL. The services wait for up
  to 30 minutes by themselves.
- Check with read-only requests and existing jobs. No paid job is started to test production.

To go back:

- Deploy the last good commit of that service again. Railway's own *Rollback* is offered for recent deployments only, and
  it brings back the variables of that time as well.
- Several services go back in the reverse order of the deployment. The database stays as it is: migrations only add, so
  the previous code runs on the new schema.
- The previous code ignores what it does not know, for example the maximum of a draft. So first stop new work that uses
  the new version, and let the drafts and jobs that began with it end, or cancel them. The document of the feature says
  more, for example part 5 of `docs/classic/BRAINS.md`.
- Keep ledger rows, buckets and volumes. A job with a paid request of unknown outcome is not queued again before that
  request is settled.

## Secrets

- **This repository is public.** Anyone can read the code, pull requests, comments and CI logs. No secret, no signed
  address, no personal data, no unpublished work of the owner and none of Lemo's private style documents goes in there,
  also not in a screenshot.
- Never print, log or paste the value of a secret. Write the name of the variable, and use tools that show names only.
- Only the owner changes credentials. Say which variable of which service is needed. `MOTION_REVERSE_STORAGE_KEY` is never
  replaced: the files that were encrypted with it could not be read any more.

## Other products

Four contracts connect Motion Studio with other products. A change to one of them needs the matching change on the other
side, and the owner coordinates both.

1. **Re:Video, reverse bridge:** Re:Video's server calls the routes under `/app/api/reverse` with the header
   `x-reverse-bridge-token` (`api/src/reverse.ts`). Motion Studio owns the state of the `reverse` jobs.
2. **Re:Video, finished clips:** the page takes finished MP4s from Re:Video for publishing (`api/src/revideo.ts`,
   migration 047), through Re:Video's page `motion-picker.html` and the routes under `/integrations/revideo/imports/`.
3. **Community website:** it sends the winning topics to `/api/community/winners` (`docs/community-api.md`). Each one
   waits until the owner orders its draft and accepts a maximum for it.
4. **Workforce:** an outside caller with a token of its own that expires. It reads drafts, prices, and the state and
   files of jobs, asks for quotes, creates UGC drafts and copies Text to Video drafts. `api/src/workforce-access.ts`
   lists its routes.

## Pull requests

A pull request is ready for the owner's decision when it contains the current production base, CI is green on its last
commit, someone who did not write it has reviewed it, and its text is up to date. The text:

```
## Owner experience
What changes for the owner, in plain words (Thai is fine).

## Verification
Which commands ran, with which result, and what was not checked and why.

## Rollout
Which services to deploy and in which order, migrations, switches, and how to go back.
```
