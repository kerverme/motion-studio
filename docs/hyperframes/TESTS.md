# Local regression and release evidence

15 December 2026 UTC. Compared against `codex/prompt-ab-sol-20261114` after PR #29. This is the local review record. The hosted staging gates in [STAGING.md](STAGING.md) remain open.

| Boundary | Observed result |
|---|---|
| API | `npm run typecheck` passed. 400/400 passed, 0 skipped with PostgreSQL and test switches enabled. The previous 399-test run preceded the extra capture pin test. Repeated the 58 relevant cases after tightening Parallax cumulative estimates, cancellation and recovery. The final capture contract and pricing subset passed 17/17 after updating the template SHA. These counts overlap. |
| Classic and shared worker | 72 tests passed with database, Classic render and 60 s text-to-video fixture enabled. Covers real FFmpeg assembly, original narration reuse, input corruption, lost paid responses, cancellation, lease changes, social delivery guards and legacy renderer behavior. |
| Lemo and Parallax worker | 110 tests passed including active, ambiguous and stopped external work, cancellation, storage restoration, leases, approved reuse of a local FFmpeg reservation, camera edits, 12-layer limits, typography and final MP4 checks. |
| Extra QA | [Six independent ledger cases](../../scripts/hyperframes/qa-ledger.py) on disposable PostgreSQL with 51 migrations, [four adapter fault cases](../../scripts/hyperframes/qa-adapter.py) and SHA-256 verification of all nine published test MP4s. No production database was used. |
| TS → Python | [Three offline adapter checks](../../api/tests/hyperframes.contract.cjs). Server-built quote JSON, mock approval lookup, real media input, actual 30-frame H.264 output and progress. A changed shot, recipe, audio or duration and insufficient compute are rejected. An old package without an opt-in stays on Legacy. All three paths passed three consecutive runs after isolating the fixture JSON input from the FFmpeg subprocess. |
| UI | Classic confirmation suite 26 passes, planner status 2 passes, both flag states in Lemo and Parallax on desktop and mobile. [Advanced controls](../../api/tests/hyperframes.browser.cjs) verified on Chromium desktop, Chromium iPhone emulation and WebKit iPhone emulation. Changing engines resets the choice. Requesting a Legacy revision clears the old Hybrid panel. No new approval or rendering call from previewing an estimate. |
| Playback | Independent blinded agent review of six originals, all 812 encoded frames decoded, matching audio across each pair. Eighteen normal-speed muted headless playbacks ended with no stall. The desktop host dropped 100 of 2,436 frame presentations under load. Phone hardware playback and subjective sound require a follow-up. |
| Lemo coverage | [99 probes and 45 repeated category cases](LEMO.md), 2,241 frames on each side. Coverage uses reviewed fixtures for each rendering class. It does not certify model-generated code or output for every style. |
| Parallax coverage | [30 Legacy and Hybrid layer runs and 15 native studies](PARALLAX.md) across 4, 6, 8, 10 and 12 planes. A 5 s Thai synthetic narration example also passed the existing assembly checks. |
| Performance | [115 retained timed trials](PERFORMANCE.md) include 18 short media runs, 90 cached assemblies, 4 full-duration adapter passes and 3 recovery runs. The longer runs cover 30, 60, 90 and 120 seconds. They exclude research and generation. 60 fps remains gated out of Hybrid. |

## What changed after failures

* **Duration.** The original `-shortest` mux lost two frames in 4 of 25 stress iterations. The precise-duration path retained 120/120 in 25 of 25 attempts. It is scoped to the approved Hybrid path. Production Legacy behavior remains unchanged and the intermittent Legacy truncation is still a risk.
* **Recovery.** An interrupted local Lemo composition could be misidentified as an external request. Automatic recovery remains blocked for unverified external calls. The specific signed local FFmpeg operation can reuse its reservation with the right input hashes, approval and live lease. A cancelled job still requires owner action. Tests cover a late result after cancellation, changed input and a competing worker.
* **Costs.** A Parallax edit previously omitted prior local composition from the cumulative ceiling. The worker now checkpoints a completed local pass. Detaching the job carries its estimate into subsequent quotes, distinct from provider receipts. Restoring the cached derivative adds no new charge. Three simultaneous approvals produced one job. A camera edit reused all provider keys with zero new paid calls.
* **Seek and capture.** The direct Lemo clock test showed stale canvas state on a backward jump. Reset plus replay reproduced all 18 reverse requests. Native remains an experiment. Repeated builds of the transparent cues also exposed occasional differing bytes with Chromium. The final builder uses a DOM light element, verifies paused animation times at each Core seek and waits for frame presentation with a single raster thread. It verifies the pinned MOV digests before replacing any asset. The worker checks the same reviewed bytes. See [reproduction details](UPSTREAM.md).
* **Compatibility.** The base branch gained price formatting and 3–12 layer support during development. We rebased, updated UI assertions to cover the new price text, scrolled lazy previews into view on small screens, and reran the suites. An earlier run crossed the rebase and had interrupted imports. Its results were discarded. The duration and cost results use the scope stated in [PERFORMANCE.md](PERFORMANCE.md).

## Reproduction

Use a disposable Linux checkout, the API and sandbox lockfiles, Python worker dependencies, FFmpeg with Flite, OpenCV, the repository fonts, Playwright, Chromium, WebKit, PostgreSQL and the [offline bank](STAGING.md). Use no production credentials. The tests create and modify records. Point all test URLs at private, empty test databases only. Set up the following databases before starting.

| Test variables | Local database |
|---|---|
| `LEMO_TEST_DATABASE_URL`, `CLASSIC_TEST_DATABASE_URL` | `lemo_test` on 127.0.0.1 |
| `LEMO_CANCEL_TEST_DATABASE_URL` | `lemo_cancelled_test` |
| `STUDIO_PLANNER_TEST_DATABASE_URL` | `studio_planner_test` |
| `UGC_TEST_DATABASE_URL` | `ugc_test` |
| `TOP_FIVE_TEST_DATABASE_URL` | `trend_search_test` |
| `CAPTION_TEST_DATABASE_URL` | `caption_test` |
| `REVIDEO_TEST_DATABASE_URL` | `revideo_import_test` |

The UGC browser fixture used a local heartbeat in the disposable integrations table, a substitute for a running production worker. The Parallax fixture requires a local TCP URL and the Python executable in `PARALLAX_FIXTURE_PYTHON`. Use an isolated writable folder for trend artifacts and `LEMO_CANCEL_TEST_MP4`. Set `PG_BIN` to the local installation for the standalone ledger checks. Run from repository root.

```sh
export PYTHONPATH="$PWD/worker:$PWD/lemo-worker"
export NODE_PATH="$PWD/lemo-worker/sandbox/node_modules"
export HF_TEST_CLASSIC_RENDER=1 TEXT_VIDEO_FULL_TEST=1 UGC_TEST_BROWSER=1
export LEMO_SANDBOX_IMAGE=sha256:fixture
export PARALLAX_FIXTURE_PYTHON="$(command -v python)"
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
(cd api && npm run typecheck)
python -m unittest discover -s lemo-worker/tests -v
(cd api && node_modules/.bin/tsx --test --test-concurrency=2 src/*.test.ts)
python -m unittest discover -s worker/tests -v
python scripts/hyperframes/qa-ledger.py
python scripts/hyperframes/qa-adapter.py
node api/tests/hyperframes.contract.cjs
node api/tests/classic-confirm.browser.cjs
node api/tests/studio-planner-status.browser.cjs
node api/tests/hyperframes.browser.cjs
HF_WEBKIT=1 node api/tests/hyperframes.browser.cjs
for mode in 0 1
do
  HF_SMOKE=$mode node api/tests/parallax.browser.cjs
  HF_SMOKE=$mode node lemo-worker/tests/ui_smoke.cjs
  HF_SMOKE=$mode LEMO_UI_WEBKIT=1 LEMO_UI_MOBILE=1 node lemo-worker/tests/ui_smoke.cjs
done
(cd docs/hyperframes/perf && sha256sum -c SHA256SUMS)
```

The browser suites use the actual Studio DOM with intercepted API responses. Database tests run the real Hono handlers. External generation, provider prices, storage services, delivery and publishing are simulated. Faults such as memory exhaustion, storage outage and browser loss use controlled failures. No physical phone, live executor, bucket permissions, real invoice, provider-generated story, OS-level OOM kill or production load test is certified here.
