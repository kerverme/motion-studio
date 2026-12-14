# Independent Parallax checks

14 December 2026 · Development branch based on `c7e956b` · Offline, synthetic and mocked inputs

## Scope and verdict

The local planner, review UI, renderer, audio assembly and targeted regressions passed the checks below. No production calls, live provider generation, cloud uploads or social publication were performed in this review. Keep production generation disabled until the staging smoke test and separately authorized provider evaluation have passed.

## Independent runs

| Surface | Observed result | Scope |
| --- | --- | --- |
| API and workflow | 93 passed | Classic, existing Text to Video and video helpers, Lemo model choices and planning, Studio flow and Parallax boards |
| Additional API checks | 11 passed, 1 skipped | Creative settings, Studio removal, Parallax planning with PGlite, quotes and selective reuse. The separate real PostgreSQL worker fixture was excluded from this independent run. |
| Parallax Python | 29 passed | Mocked provider refusals, timeouts, missing and malformed images, registration, alpha, real rendering, camera, effects, transitions, captions, timing, mix and encode |
| Classic browser | 25 passed | Existing model and effort controls, saved review, terminal status, duplicate submission and recovery |
| Lemo browser | Desktop and mobile passed | One mocked production approval, repair approval and retry per run. Zero paid calls. |
| Text to Video browser | 8 passed | Existing route selection, failed metadata, budgets, scene history, approval deduplication, native audio and silent plans |
| Parallax browser | Desktop and mobile passed | Configuration, storyboard, budget, refresh, repair and approval response loss |

Browser runs used Chromium 158 with Playwright. For the existing Text to Video script, the in-memory launcher used Chromium and playwright-core because Firefox was unavailable. Its assertions were unchanged. Mobile means a simulated viewport. No physical iPhone, Safari or Firefox coverage is claimed.

I inspected configuration, review and production screenshots at 1440 × 1100 and 390 × 844. The two red brain labels were distinct. The drawing effort remained visible in linked mode. The review showed Thai narration and per-scene details, and the mock progress drawer showed the active scene, counts and a progress bar.

## Cost and recovery

A separate quote exercise used six scenes with three layers each, both packed and individual outputs, and simulated spending limits. It counted 24 new images. Missing rates, insufficient budget and an unresolved receipt blocked fresh approval. Changing the image rate invalidated the reviewed revision. Complete receipts yielded zero additional spend for camera edits or render-only work. A single layer repair requested one image. A narration repair requested only the selected narration. Replacing a main image also invalidated its dependent layers.

An isolated PGlite run applied the API migrations and exercised the actual routes with local readiness stubs. Approval without confirmation returned 409. Two confirmed submissions returned the same job. Cancel succeeded. An uncertain receipt blocked resume and repair with 409. During a simulated rate-limit cooldown, the server rejected both actions. Once the cooldown expired, painting repair returned a fresh quote without a new job or approval.

Four issues were identified, fixed and independently retested during review.

- The zero-spend quote now returns positive zero.
- An edited depth ratio of 3,000 to 1 is rejected at board validation before paid work, in line with the renderer's 100 to 1 limit.
- Removing the image rates or changing them after cancellation now blocks resume with 409. Restoring approved rates allowed the same job to resume.
- A persisted reconciliation hold now becomes resumable after the last uncertain receipt is resolved. The fixture explicitly recorded a verified refusal with zero cost and retired that call key. Production requires equivalent evidence before any such state change.

## Encoded fixture checks

I decoded the 30- and 60-second files at 30 fps identified in [the benchmark](BENCHMARK.md) and matched their SHA-256 values. The audio module changed after the benchmark source snapshot, so these results apply to those exact fixture files. Both carried H.264 at 1080 × 1920 and AAC at 44.1 kHz. Measured video and audio durations matched exactly. Each presentation timestamp was within one microsecond of its frame index divided by 30.

| Length | Frames | Thai SRT cues | Decoded integrated loudness | True peak |
| --- | ---: | ---: | ---: | ---: |
| 30 s | 900 | 11 | −14.7 LUFS | −2.0 dBTP |
| 60 s | 1,800 | 22 | −14.7 LUFS | −2.0 dBTP |

FFmpeg 7.1.6 blackdetect found no black interval of 50 ms at a pixel threshold of 0.05. Freezedetect found no interval of 1.4 seconds at −60 dB. SRT cues had positive lengths, were time ordered and stayed inside each clip. Contact sheets showed a consistent boat, layered foreground, readable Thai subtitles and blended transition frames. These checks cannot establish subjective smoothness for every transition. The fixtures use local illustration, synthetic sound and offline Thai speech. They provide no evidence of Gemini character fidelity or ElevenLabs pronunciation.

## Reproduction

Use the pinned worker environment and an isolated checkout with the API dependencies installed. The commands below use the repository root and a local Chromium executable. Keep production credentials and service endpoints out of the test environment.

```bash
(
  cd api
  node --no-opt --import tsx --test --test-concurrency=2 src/{text-video,classic-*,video-*,parallax-board,lemo-scene-models,lemo-planning,studio-flow}.test.ts
  env -u LEMO_TEST_DATABASE_URL node --no-opt --import tsx --test --test-concurrency=1 src/{parallax-board-flow,parallax-routes,creative,studio-removal}.test.ts
  node tests/classic-confirm.browser.cjs
  node tests/parallax.browser.cjs
)
LEMO_CHROMIUM="$CHROME_BIN" LEMO_UI_MOBILE=0 node lemo-worker/tests/ui_smoke.cjs
LEMO_CHROMIUM="$CHROME_BIN" LEMO_UI_MOBILE=1 node lemo-worker/tests/ui_smoke.cjs
PYTHONPATH=lemo-worker:worker python -m unittest discover -s lemo-worker/tests -p 'test_parallax*.py'
```

## Remaining release checks

- Repeat the [maintainer PostgreSQL exercise](RELEASE.md#reproduce-the-queue-test) on a staging build. Local evidence added after independent review covers lease expiry, cancellation, an invalid Drive receipt, redelivery with no new generation, and a one-layer repair. The external systems were simulated.
- Test an authorized private Drive destination for interruption, re-upload, permissions and saved links. Confirm zero social posts.
- Verify the exact staging build and models with approved caps. Obtain a separate owner-approved quote before testing paid painting, narration, image generation or music. Check actual bills, visual continuity and Thai timing before production rollout.
