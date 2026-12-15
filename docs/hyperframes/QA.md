# Independent QA of HyperFrames 0.10.45

**Keep Legacy as the default in all three modes.** On one blinded sample per feature, the only improvement was a stronger sense of depth in Parallax. The added effect distracted from the Classic title and did little for the Lemo chart. Keep the opt-in Hybrid path behind its own staging flag until the cost, real-device and deployment checks below are complete.

## Visual comparison

A separate engineer randomized A and B for each feature and provided anonymous full-size MP4s. I recorded the [protocol](qa/protocol.md) and evaluated the clips before seeing the key or performance data. The three scorecard SHA-256 values, all six source file hashes and decoded audio digests matched the [unblinding record](perf/pairs.json). The nine criteria cover design, motion, story, depth, readability, character, continuity, transitions and A/V timing. Each applicable criterion contributes one to five points. The single-shot Parallax clip has no character or cut to rate.

| Side-by-side video, A left | Legacy | Hybrid | Relative change | Deciding observation |
|---|---|---|---:|---|
| [Classic](perf/classic-AB.mp4) | A · 33/45 | B · 32/45 | −3.03% | Gold corners compete with the white sunburst. Both keep the same cat, title and subtitle. [Scores](qa/classic/SCORE.md) |
| [Lemo](perf/lemo-AB.mp4) | A · 33/45 | B · 33/45 | 0% | The light follows the opening cue but travels along the far edge of the chart. The presenter and typography remain stable. [Scores](qa/lemo/SCORE.md) |
| [Parallax](perf/parallax-AB.mp4) | B · 30/35 | A · 31/35 | +3.33% | Flecks of light at the star cue help separate the nearest plane from the mountains. The silhouette loses a little contrast. [Scores](qa/parallax/SCORE.md) |

Each percentage is the difference divided by that clip’s Legacy score. A single evaluator and a one-point change on an ordinal scale cannot establish audience preference or the quality of future AI-generated assets. Native browser experiments have no blind score. They are outside the selectable renderer paths.

![Thai titles, script and image details at the same frame in each original pair](qa/comparison.jpg)

## Frame checks

The six [originals](perf/original/) decoded to **812 of 812 frames** at 1080×1920, 30 fps, H.264 with AAC. Maximum presentation timestamp deviation from the nominal clock was 0.00033 ms at FFprobe precision. No frame met the black or low-variance threshold. No successive frames had a mean absolute luma difference below 0.01 at 90×160. Visual review used each scene’s first, middle and last frames, three frames on either side of every edit and additional cue frames.

| Decode report | Scene samples | Cut and cue samples | Check or concern |
|---|---|---|---|
| [Classic · 120 frames per clip](qa/classic/decode.json) | [1](qa/classic/scene-1.jpg) · [2](qa/classic/scene-2.jpg) | [60](qa/classic/cut-60.jpg) · [63–67](qa/classic/iris63-67.jpg) | In both, the iris clips the old heading briefly around 64. The new subtitle leads the change by a frame. Review the original transition if using this timing in production. |
| [Lemo · 136 frames](qa/lemo/decode.json) | [1](qa/lemo/scene-1.jpg) · [2](qa/lemo/scene-2.jpg) · [3](qa/lemo/scene-3.jpg) · [4](qa/lemo/scene-4.jpg) | [Dissolve 42](qa/lemo/cut-42.jpg) · [cut 85](qa/lemo/cut-85.jpg) · [match 93](qa/lemo/cut-93.jpg) | The third Thai caption, แล้ว, lasts only eight frames (0.267 s) in both versions. Its short reading time warrants review. |
| [Parallax · 150 frames](qa/parallax/decode.json) | [1](qa/parallax/scene-1.jpg) | [Highlight and chime](qa/parallax/cue.jpg) | Both maintain the boat, sky and two-line Thai caption through one camera push. The highlighted word advances at frame 28 (0.933 s), within a frame of the 0.918 s cue. |

Decoded PCM, sample rate, channel count and audio timestamps match within each pair. Audio ends with the video in Classic and Parallax. Both Lemo audio tracks extend 6.7 ms past the video. Classic uses tones, Lemo has synthetic English narration and Parallax uses synthetic Thai. These checks cover markers and timing. Voice quality, lip sync and real Thai speech need a separate listening review.

## Playback

Headless Chromium 156.0.8078.79 played each original at 1× through a muted 360×640 video element. The first run contributed to the blinded assessment. Two repeat runs after unblinding checked the same files with alternating A/B order. All **18 of 18** reached the end with zero stall events. The browser reported 100 dropped frames across 2,436 expected presentations on this shared machine. Browser presentation and callbacks are sensitive to load. Check a physical phone under controlled conditions before making a smoothness claim.

| Initial playback strips | Dropped A, three trials | Dropped B, three trials | Median dropped A / B |
|---|---|---|---|
| Classic [A](qa/classic/play-A.jpg) · [B](qa/classic/play-B.jpg) | 8, 2, 9 | 1, 2, 6 | 8 / 2 |
| Lemo [A](qa/lemo/play-A.jpg) · [B](qa/lemo/play-B.jpg) | 12, 6, 7 | 15, 2, 6 | 7 / 6 |
| Parallax [A](qa/parallax/play-A.jpg) · [B](qa/parallax/play-B.jpg) | 4, 2, 5 | 9, 1, 3 | 4 / 3 |

The first run’s JSON sits beside each strip. [Repeat observations](qa/playback-repeat.json) include the media SHA-256, presentation callbacks, browser elapsed time including startup, sampling times and dropped frames. The [performance report](PERFORMANCE.md) separates render and assembly time from playback and details the intermittent Classic mux truncation found in a separate recovery run.

## Independent failure and approval tests

These checks ran locally after rebasing onto `0dd9e1b`. The test databases were disposable PostgreSQL 16.2 instances with 51 migrations. They had no production jobs, provider credentials or publishing workers. The following tests passed.

| Evidence | Result |
|---|---|
| [Worker ledger and recovery](../../scripts/hyperframes/qa-ledger.py) · 6 tests | All three worker entry points rejected disabled, altered, stale or underfunded selections. A missing Lemo subtitle font blocked the job. Missing approval, cancellation and budget exhaustion blocked provider callbacks. Two concurrent clients with a mock timeout or interrupted upload produced one uncertain record and one callback. Reopening the ledger reused saved media after a simulated crash. A missing cache object stopped reuse. Classic rejected a changed retry payload. A superseded Lemo lease could not settle the replacement’s local result. |
| [Media boundary](../../scripts/hyperframes/qa-adapter.py) · 4 tests | Missing or changed plates, wrong versions, invalid media and source aliasing failed closed. Partial encoder output after simulated timeout or memory failure and a failed atomic replace preserved the source and the prior destination. A real FFmpeg retry emitted exactly 12 frames. Shared FFmpeg and FFprobe calls received the restricted environment and file protocol. |
| [Existing Lemo sandbox tests](../../lemo-worker/tests/test_sandbox.py) · 6 tests | Archive paths, fixture restrictions, isolated command configuration, resource evidence and the pinned library passed local checks. Live sandbox isolation still needs staging verification. |
| [Parallax API](../../api/src/hf-parallax.test.ts) · 1 test | Missing or changed rates blocked approval. Three concurrent approvals created one job and one persisted package digest. Cancellation, disabled flag and changed rate blocked invalid resumes. A matching resume succeeded exactly once. An unresolved mock narration call blocked recovery. After reconciliation, a camera-only edit reused all simulated provider items and requested fresh approval for the compute estimate. No new provider or publish records appeared. |
| Additional Classic and Lemo Hono route checks | The owner guard rejected unauthenticated rollback. Flag-off or price changes invalidated the old approval. Two concurrent approvals returned HTTP 201 and 200 with one job. Explicit Legacy rollback worked on an unsubmitted draft and was blocked after approval. The test database recorded no provider calls. |

Controlled exceptions simulate browser loss, timeout, out-of-memory and storage faults. This covers saved-state handling. OS-level OOM kills, terminated containers, production bucket faults, real provider billing, regional network behavior and actual Railway concurrency remain unverified.

### Billing and rollback

Synthetic rate checks used USD 0.10 for base compute and USD 0.03 for the extra step. The estimate was USD 0.13 (THB 4.42 at 34 THB/USD), with actual spend pending. A simulated USD 0.08 compute invoice replaced the estimate without double counting. The Parallax camera edit needed only a synthetic USD 0.04 compute estimate (THB 1.36). No paid provider requests were made. The examples exercise arithmetic and approval rules. They are unsuitable as live rates.

For each feature, disable its flag to stop accepting new Hybrid work. Preserve pending approvals, source clips, audio, manifests and existing ledger entries. Returning an unsubmitted draft to Legacy requires a new quote. An already approved job cannot silently switch renderers. Resolve uncertain provider calls before retry. Restore the same verified bank and approved renderer to resume valid work. Check [security boundaries](SECURITY.md), [Classic](CLASSIC.md), [Lemo](LEMO.md) and [Parallax](PARALLAX.md) before staging.

## Reproduction

Use a credential-free local checkout, the approved plate build and a private writable test directory. Install the locked API and capture packages, both workers’ Python dependencies, NumPy, Pillow with `font_size` support, FFmpeg, Chromium, Node and PostgreSQL. Use a non-root OS user. The ledger harness starts its own temporary PostgreSQL instance on a private Unix socket. For the API test set `LEMO_TEST_DATABASE_URL` only to a disposable local database named `lemo_test` with schema-creation permission. The API test skips when the variable is absent.

```sh
export PYTHONPATH="$PWD/worker:$PWD/lemo-worker"
export PG_BIN="$(pg_config --bindir)"
python scripts/hyperframes/qa-ledger.py
python scripts/hyperframes/qa-adapter.py
python lemo-worker/tests/test_sandbox.py -v
api/node_modules/.bin/tsx --test api/src/hf-parallax.test.ts
(cd api && node_modules/.bin/tsc --noEmit)
(cd docs/hyperframes/perf && sha256sum --check SHA256SUMS)

dir=$(mktemp -d)
src=docs/hyperframes/perf/original
python scripts/hyperframes/qa-compare.py "$src/classic-A.mp4" "$src/classic-B.mp4" "$dir/classic" --frames 0 60 120
python scripts/hyperframes/qa-compare.py "$src/lemo-A.mp4" "$src/lemo-B.mp4" "$dir/lemo" --frames 0 42 85 93 136
python scripts/hyperframes/qa-compare.py "$src/parallax-A.mp4" "$src/parallax-B.mp4" "$dir/parallax" --frames 0 150
for file in "$src"/*.mp4
do
  name=$(basename "$file" .mp4)
  node scripts/hyperframes/qa-playback.cjs "$file" "$dir/$name.json" "$dir/$name.jpg"
done
```

A new blind assessment requires a fresh randomization and an assessor who has not seen the key. Replaying the published files verifies this evidence only. No staging or production release is authorized by this report.
