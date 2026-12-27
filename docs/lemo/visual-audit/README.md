# Lemo visual and model verification

Checked on 13 December 2026. Before editing, Railway reported both [motion-api](https://railway.com/project/d8173477-9d20-43bf-b0a6-692fed643f0f/service/9abaae21-0953-4aa6-a0ba-632e7c3f2fec?id=06b79a5b-1eef-4cc0-a82a-34199eed9040) and [lemo-worker](https://railway.com/project/d8173477-9d20-43bf-b0a6-692fed643f0f/service/a81515b3-b9d6-4215-8938-00b26e1c07cf?id=fcc337b0-749f-43bb-9959-eca5a1d399fd) on `codex/prompt-ab-sol-20261114` at [2764694](https://github.com/kerverme/motion-studio/commit/2764694bf18b9be6b0e7770a49afc678fc228577). This branch has not been deployed. No real generation, paid render, cancellation, approval or production job mutation was performed.

## Style coverage

[99 individual results and 15 annotated contact sheets](results.md) · [Live catalog snapshot](catalog.json) · [Pinned hashes](../../../lemo-worker/upstream-catalog.lock.json)

The authenticated capabilities response at 15:11 UTC supplied 58 native Canvas 2D styles and 41 Canvas 2D adaptations. The snapshot retains their order, category and mode. It excludes previews, guide text and credentials. Each row links to the sheet for its category. Each triptych shows decoded frames 0, 4 and 8, left to right.

| Check | Evidence | Outcome |
|---|---|---|
| Guide and request | Compare the guide SHA-256 to the lock at `3a7132b996be0241c1ea0ab180d519f06e6f10b6`. Capture the Responses body from the worker, including the full guide, shot, event timing, narration, direction, adjacent shot, identity, storyboard, reference description and PNG. | 99 Pass |
| Rendering | Real Chromium 156 capture with the locked Playwright Core 1.63.0 and FFmpeg encoding via `sandbox/render.mjs`, 1080 × 1920, 30 fps. Nine frames per style. Deadline 75 s per fixture. | 99 Pass |
| Visual checks | 297 sampled frames plus motion differences between successive frames. Inspect Thai title, body and label margins, the subtitle band, face, hair, eye, shirt, lamp, chart contrast and motif coverage. | 99 Pass with limitations |

The first review found busy textures competing with chart marks. The updated instruction asks the scene author to mask busy textures locally and retain visible subjects through the handoff. The fixture uses a quiet chart field. Each [probe](../../../lemo-worker/audit/probes.tsv) exercises a specific material, shape or motion cue against one stable host, lamp and chart. For example, the adapted blueprint uses registration lines, glass uses reflection bands and paper uses overlapping folded planes. A 0.3 s probe can catch a startup or layout defect but cannot establish long-scene runtime, authentic style interpretation, character fidelity across independent generations or text correctness beyond this sample. The CRT probe initially called raw `fillText` and was rejected by the trusted typography guard. It now draws only non-text vector cells behind the three MotionText labels. The per-row limitation names the next visual check. Every row still needs generated output for a model-quality verdict.

**Optional paid follow-up, pending approval.** Test `caption-news`, `dataviz`, `rubber-hose`, `blueprint`, `glass-product` and `impasto` with the same brief and reference, once each using `gpt-6.3-astra` at `high`. Check Thai typography, data, character motion, geometric depth, reflections and texture respectively. Proposed ceiling USD 2 per scene and USD 12 in total including isolated render compute. Recheck actual rates and maximum token costs first. Skip any call that cannot be bounded. No retries, voice generation or publishing. An actual quote and approval are required before spending.

## Encoded transitions

[Before MP4](before.mp4) · [After MP4](after.mp4) · [Before frames](before.jpg) · [After frames](after.jpg)

The previous compositor concatenated all clips using their independently rounded-up end times and ignored storyboard exits. In the checked-in baseline the first new shot appeared at frame 43, the hard cut at 86 and the last shot at 95. `-shortest` also allowed the muxer to drop trailing video frames. The baseline frame count can vary with the FFmpeg build. The new composition rounds cumulative times to 30 fps, normalizes timestamps after each join and applies ASS once over the finished sequence. It checks the final video stream with ffprobe. Audio already has its own approved end.

| Outgoing direction | Expected boundary | Observed on the new MP4 |
|---|---|---|
| dissolve | 1.41 s, frame 42 | Four frames on either side. Peak adjacent RGB distance in the top background band fell from 108.45 to 14.49. |
| cut | 2.82 s, frame 85 | Abrupt edit preserved. The next shot is only 0.28 s. |
| match cut | 3.10 s, frame 93 | The same chart, lamp and presenter continue through an unblended join. The scene author aligns anchors using both neighboring directions. There is no automatic object tracking. |

The strips show frames 39–45, 82–88 and 90–96. Dissolves extend edge frames only under the blend, shortening the handles for short shots. If either shot is under six frames, or the direction is unknown, the join is a straight cut. Older jobs keep their previous composition and cache identity. New approvals use `visual_version=2`. Regenerating one scene of a legacy job stays on its original composition version to preserve sibling cache hits.

The baseline has 134 H.264 frames (4.466667 s). The new file has 136 (4.533333 s), within one half-frame of the 4.54 s timeline. Both are 1080 × 1920 at 30 fps with a 4.540 s AAC stream. The harness decodes both files, checks every frame timestamp, rejects blank and repeated frames, compares audio samples and verifies two 1.9 kHz SFX cues and Thai subtitle changes at the edits. Offline English flite speech stands in for the narrator. Thai voice quality and real-model continuity remain unassessed. The after run uses `stage_render` with four saved scene identities and forbids generation and executor calls. Both use the actual mix, karaoke subtitles and mux.

## Independent controls

| Mode | Desktop, Chromium | iPhone 13 profile, WebKit |
|---|---|---|
| ใช้โมเดลเดียวกัน | [Linked](desktop-linked.png) | [Linked](mobile-linked.png) |
| เลือกแยก | [Separate](desktop-separate.png) | [Separate](mobile-separate.png) |

The bold red headings have contrast ratios of 5.98∶1 on the light cards and 4.99∶1 on the dark cards. Screenshots use simulated model availability, including Claude. The Studio planner has OpenAI and Claude adapters. Gemini is available for drawing only. A provider must pass the workflow's live catalog and key checks. Unknown IDs do not inherit a family's levels. Changing the writer for an existing script requires a rewrite. Editing the approved inputs requires a new quote. The pre-approval summary shows both provider, model and effort combinations.

### Exact high-effort options

The live Studio scene model index at 15:11 UTC contained 17 OpenAI and 16 Gemini IDs. Claude was unset. These are the intersections with the implementation's [exact-ID rules](../../../api/src/lemo-effort.ts).

| Workflow | Levels exposed | Model IDs |
|---|---|---|
| Writing and drawing, OpenAI | xhigh and max | `gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-sol`, `gpt-5.6-luna`, `gpt-5.6-terra` |
| Writing and drawing, OpenAI | xhigh only | `gpt-5.5`, `gpt-5.4`, `gpt-5.4-mini`, `gpt-5.4-nano`, `gpt-5.2` |
| Drawing, Gemini | xhigh only | `gemini-4-neon`, `gemini-4-hydrogen` |
| Writing, Gemini | No eligible IDs | No planner adapter |
| Writing and drawing, Claude | No live IDs | Provider not configured at capture time |

When Claude is configured and the account grants model access and the required capabilities, both workflows can expose the following settings.

| Levels | Exact Claude IDs |
|---|---|
| xhigh and max | `claude-fable-5-2`, `claude-mythos-5-2`, `claude-fable-5-1`, `claude-mythos-5-1`, `claude-fable-5`, `claude-mythos-5`, `claude-opus-5-6`, `claude-sonnet-5-6` (both added 23 December 2026), `claude-opus-5-5`, `claude-opus-5`, `claude-opus-4-8`, `claude-opus-4-7`, `claude-sonnet-5-5`, `claude-sonnet-5`, `claude-haiku-5-5` |
| max only | `claude-opus-4-6`, `claude-sonnet-4-6`, `claude-mythos-preview` |

Sources reviewed on 13 December 2026

- [OpenAI model cards](https://developers.openai.com/api/docs/models/) and [Responses reasoning](https://developers.openai.com/api/docs/guides/reasoning). For the two 6.2 IDs the [pinned OpenAI client registry](https://github.com/openai/codex/blob/219674a394f68f29af6b2a10225c5bd176c9b74c/codex-rs/models-manager/models.json) supplies the model-specific levels. The fixed Responses options omit `ultra`. Studio excludes `none` for research-enabled writing. Read-only Models API metadata confirmed those two IDs, without generating text.
- [Gemini thinking levels](https://ai.google.dev/gemini-api/docs/thinking) and [generateContent](https://ai.google.dev/api/generate-content). Drawing sends uppercase `thinkingConfig.thinkingLevel`.
- [Claude effort](https://platform.claude.com/docs/en/build-with-claude/effort) and, for the two 5.6 IDs, the [models overview](https://platform.claude.com/docs/en/models/overview), both read again on 23 December 2026. Both adapters use `output_config.effort`. For Claude and Gemini `auto` omits the parameter. Old OpenAI scene requests retain the saved planner effort or the former medium fallback.

## Test record

[Selected test output and sweep order](test-run.txt)

| Run | Result |
|---|---|
| TypeScript | Pass, no diagnostics |
| API on Node 22.23.5 with disposable PostgreSQL 16.2 databases, PGlite, local UGC heartbeat and browser mocks | 370 passed, 0 skipped |
| Lemo Python suite | 58 passed, including the half-frame boundary regression |
| Existing Python worker suite with full Text to Video assembly | 60 passed |
| Node renderer startup test | 1 passed |
| Local Studio UI | Chromium desktop and WebKit iPhone 13 profile passed. Each run observed one mock production approval and one mock repair approval despite repeated clicks. Zero paid calls. |
| Cancelled repair regression | Seven status inspections, zero provider requests or credits. Reused the 100-frame cover, then assembled the mocked repair with H.264 and AAC. |

The API suite checks create, rewrite, model eligibility, linked mismatches, stale approvals, stored settings, concurrent planner workers and resumed requests. It captures the script requests for OpenAI `gpt-6.3-astra / xhigh` and Claude `claude-sonnet-4-6 / max`. Scene tests intercept OpenAI `gpt-6.2-sol / max`, Claude `claude-sonnet-4-6 / max` and Gemini `gemini-4-neon / XHIGH`. The sweep sends `gpt-6.3-astra / high` to a mocked transport while the script effort is medium. UI tests exercise review, reload, linked selections lost on refresh, unavailable effort, older unpaired drafts, explicit repair, transitions and approval summaries.

### Reproduce locally

Use the [test prerequisites](../README.md) and fresh, isolated test databases. Set the test database URLs for the suites you run. The full run used the planner, Lemo, cancelled Lemo, trends, caption, Re:Video and UGC test databases. Never point these at production. The UI test intercepts Studio routes. The renderer uses the repository harness and trusted local fixtures only. Run in an isolated test environment with Chromium at `/usr/bin/chromium`, FFmpeg and ffprobe (tested with 7.1.5 including libass and flite), DejaVu Sans, Pillow and NumPy. Keep the private, hash-verified guide directory outside the repository. Use the project's approved owner-film settings and set `LEMO_PRIVATE_LIBRARY` to that directory. The helper redirects the harness output into a temporary directory. It does not evaluate model output locally.

```sh
npm --prefix api ci
npm --prefix api run typecheck
npm --prefix lemo-worker/sandbox ci
export PYTHONPATH="$PWD/worker:$PWD/lemo-worker"
export NODE_PATH="$PWD/lemo-worker/sandbox/node_modules"
api/node_modules/.bin/tsx --test --test-concurrency=3 api/src/*.test.ts
python -m unittest discover -s lemo-worker/tests -v
TEXT_VIDEO_FULL_TEST=1 python -m unittest discover -s worker/tests -v
node --test lemo-worker/tests/*test.cjs
LEMO_UI_OUTPUT=/tmp/desktop node lemo-worker/tests/ui_smoke.cjs
LEMO_UI_MOBILE=1 LEMO_UI_WEBKIT=1 LEMO_UI_OUTPUT=/tmp/mobile node lemo-worker/tests/ui_smoke.cjs
export LEMO_FULL_STYLE_CATALOG=true LEMO_STYLE_LIBRARY=owner-films
python lemo-worker/audit/sweep.py docs/lemo/visual-audit/catalog.json /tmp/lemo-styles
python lemo-worker/audit/joins.py /tmp/lemo-edits
```

Use a fresh output directory and append `--only ascii-crt` for a single style. To repeat against an updated catalog, save the authenticated capabilities JSON and pass that file in place of the snapshot. The audit checks exact ID coverage and fails on a missing probe. Review new IDs and their pins before updating the snapshot. The two MP4 files are encoded from scratch. No migration or new key is needed. When approved for release, update the Lemo worker before the API so the worker recognizes the versioned settings on newly approved jobs.
