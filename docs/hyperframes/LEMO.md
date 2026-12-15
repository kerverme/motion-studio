# Lemo Motion and HyperFrames

**Keep Legacy as the default.** Hybrid can add a short, timed attention cue to an approved shot. It requires extra decoding, encoding, verification and private storage. The synthetic comparison checks compatibility and measures that additional work. It cannot establish whether a generated scene tells the story better.

## Renderer choices

| Path | How it handles an existing scene | Status |
|---|---|---|
| Legacy | Private executor captures the original HTML and Canvas 2D scene. FFmpeg joins the shots and burns Thai captions. | Existing default |
| Direct HyperFrames | Would need an isolated translator for the Lemo `window.READY`, `window.render(t)`, MotionText, receipt and asset contracts. | No selectable renderer. Sending generated HTML into a worker with account credentials is unsafe. |
| Hybrid | The existing executor captures the original scene. A local FFmpeg pass adds a transparent overlay captured with pinned HyperFrames Core during the build. | Staging only, behind `HF_LEMO_ENABLED` |

The renderer sees the original timeline. The assistant writing the story and the scene author keep the OpenAI, Claude or Gemini selections, reasoning effort, style and character reference data. A selected scene is identified by the approved `creative.selection.plan.scenes[].seg`. Existing drafts and jobs without an accent follow the original execution and reservation path.

### What is animated

* A data cue traces the left edge. A focus cue briefly marks the corners around a reveal. A cinematic cue adds light and drifting particles. The HyperFrames build captures CSS animation on a transparent 540×960 frame for 45 frames. The worker scales and composites the result at 1080×1920. Shots shorter than 1.5 seconds compress the cue inside the original frame count.
* The existing scene owns character drawing, typography, charts, camera, perspective, subject motion and the precise position of every prop. The renderer still joins on the approved cut, match cut and dissolve boundaries. Kanit subtitles are burned after the cue, followed by the original mix and mux.
* The [upstream capability and licensing review](UPSTREAM.md) covers the isolated HTML, CSS, GSAP, Canvas, WebGL, shader, blur and CLI probes. None of the 41 adapted styles acquires native 3D geometry, shader support or an editable browser timeline through a pixel overlay. Keeping original edges, typography and matched handoffs takes precedence over another camera transform or blur.

## Approval, progress and failure recovery

1. Enable `HF_LEMO_ENABLED=true` on the staging API and Lemo worker only after building the trusted plate bank and supplying current rate evidence. The server binds the version, effect, shot and reason to the reviewed quote. A signed compute allocation must cover both halves of the existing Lemo split. One half pays for the original scene executor, the second bounds final composition including the optional cue. HyperFrames OSS license fee is USD 0 or THB 0 at 34 THB/USD. Infrastructure and storage charges remain pending until measured or reconciled.
2. Before any paid generation, [the Lemo entry point](../../lemo-worker/lemo_worker/render.py) checks the feature flag, approved plan, revision, allocation, effect bank, font availability and membership of the selected shot. The existing private renderer, source, scene identity, voice, timeline, compute receipt and `LEMO_RENDER` remain unchanged.
3. For Hybrid only, [the adapter](../../lemo-worker/lemo_worker/hf_lemo.py) binds the actual input SHA-256 values to the local composition request. It compares each source against its recorded asset hash when present, including during a caption-only repair. A single silent H.264 video, 1080×1920 at 30 fps, is required. The sandbox rounds up each duration, while the final timeline rounds absolute frame boundaries. A clip may therefore contain one extra frame for the existing join to trim. The effect pass must preserve the source count exactly.
4. The worker checks decoded frames for missing exposures and all-black pictures before and after composition. Local media subprocesses run under a minimal environment, with fixed argument arrays, bounded time and file-only MOV/MP4 inputs. No HTML, scripts, reference URLs, draft text or model calls are passed to the HyperFrames player at job time. The worker records progress and checks lease ownership before saving. Verified derivative hashes and storage keys are checkpointed separately in `LEMO_HYPERFRAMES`.
5. The [ledger](../../worker/motion_worker/creative_ledger.py) holds one local FFmpeg reservation per approved composition. After a local failure a retry reuses the reservation. If a worker exits abruptly, only a new active lease for this exact operation can reclaim the started row. The old lease cannot settle it. The API permits a previously approved repair to resume that exact released local reservation. A changed digest, an uncertain executor or a new paid request retains its ordinary guard.
   * For a cancelled job, [inspection](../../lemo-worker/lemo_worker/recovery.py) verifies all stored inputs and recomputes the exact original composition digest. A matching local hold can be named in a repair quote. Inspection keeps the cancellation and the reservation intact. After a fresh owner approval, only the same local operation may reuse that hold. An outstanding external request still blocks this path.
6. A restart verifies a checkpointed derivative against its stored hash before joining it. A caption-only repair can reuse an existing derivative. Missing or altered files stop the operation. A typography change requiring fresh rendering needs a separate approval. Disabling the flag prevents new Hybrid work. Preserve the original package and checkpoints. Restore the reviewed version and verified bank to resume, or review a separate Legacy revision before changing the output.

### Quality checks and limitations

Before scene authoring, Hybrid validates shot order, join boundaries, the 40-second sandbox limit and the subtitle layout. MotionText loads bundled Thai fonts and constrains glyph ink, word wrapping, zoom and the subtitle reserve. Existing sandbox checks catch browser errors, startup timeout, unavailable assets and failed encodes. The Hybrid validator checks decoded image presence on every frame. A completely black creative frame also trips this conservative guard. Partial dark backgrounds are allowed.

The fixture checks the headline, body, label, safe margins, subject, chart, moving lamp and background motif. The comparative test measures the retained ink of each text band and motion over every frame. This does not detect every overlap, occlusion, wrong claim or spelling error in arbitrary artwork. Inspect the actual clip, especially long labels close to the edges or a bright title under a light effect, before rollout.

## Compatibility and timing experiment

The [catalog snapshot](../lemo/visual-audit/catalog.json) contains 99 style IDs in 15 categories. These map to 58 native Canvas 2D directions and 41 existing 2D adaptations. The offline harness checks each owner-authorized style guide against its pinned hash, captures the mocked provider request and feeds only the repository's [trusted probe](../../lemo-worker/audit/shot.html) into the existing Chromium capture code. No private style guide or provider response is shipped with the results.

The test varies palette and motif by style while keeping the Thai headline, body, label, stylized host, lamp and chart constant. Each style is sampled over nine frames and one representative per category has three additional 30-frame runs. The probes use the original Classic-compatible Kanit rendering, legacy Canvas capture and a real HyperFrames plate for the Hybrid arm. They test the rendered interchange format. They do not assess the quality of 99 newly generated videos.

The four-shot [join fixture](../../lemo-worker/audit/joins.py) exercises a dissolve at frame 42, hard cut at 85 and match cut at 93. Its nominal length is 4.54 seconds, rounded to 136 video frames. It uses local English speech, Thai karaoke and two 1.9 kHz audio cues. The two arms use the same saved shots and audio. The Hybrid quote selects the opening data shot. See [performance results](PERFORMANCE.md) and [independent review](QA.md) for the A/B evidence.

The [blind comparison](perf/lemo-AB.mp4) scored both clips at **33/45**. The difference was 0%. The guide did not clarify a chart positioned across the screen. This one fixture supports keeping Legacy as the default.

### Measured compatibility

All **99/99** short probes and **45/45** longer samples completed the Hybrid pass, covering 2,241 source frames and the same number of output frames. All 15 representatives repeated the exact source and derivative SHA-256 digests across their three longer runs. The tested motion plates were rendered from the pinned Core player and reused locally. Each style was assigned one cue based on category. This does not exercise every possible cue on every artwork.

[99 middle frames in catalog order](lemo/styles.webp) · [15 paired samples, Legacy left and Hybrid right](lemo/categories.webp) · [All timings and hashes](lemo/styles.json)

Independent inspection of both sheets found a second ghosted figure in both `silhouette-rhythm` frames. The probe draws this silhouette in the original scene. The cinematic beam reduced face contrast in `paper-lantern` and `firefly-pointillism`. The data cue remained separated from the bars. Review those placements and preserve the original shot where an accent competes with the subject.

Each source was checked at 1080×1920. For consistent comparisons, both outputs were reduced to 180×320 and every frame was measured. The white text masks select original pixels above 210 in all three RGB channels and require at least 95% to remain above 185 in each text band. Minimum observed retention was 100%. The lower caption reserve had zero observed mean absolute RGB change (limit 5/255). Minimum mean change between adjacent frames in the lamp and chart area was 1.295/255 (threshold 0.01). These fixed masks can miss localized occlusion or degradation of individual glyphs.

Each category representative has three 1-second, 30-frame trials. The table shows median seconds and the observed range. Legacy timing covers Chromium, the fixed Canvas shot and the sandbox capture harness with FFmpeg. The added pass covers two local pixel checks, the overlay encode and a mocked checkpoint write. Reads for the separate visual comparison are excluded. CPU seconds cover child processes in the added pass. The file size is additional private storage for the derivative, with the original retained.

Across the 45 longer samples, the median added wall time was **1.58 s**, child CPU was **1.74 s**, and the derivative occupied **195 KiB**. Relative to its own capture time the median extra work was **14.0%**. The two phases ran in sequence on a shared 4-vCPU host under different contention. The extra-work ratio describes these probes only. Use the complete film trials for rollout decisions. No cloud unit price or bill is inferred from these timings.

| Category | IDs | Representative | Legacy s | Added wall s | Added CPU s | Added KiB |
|---|---:|---|---:|---:|---:|---:|
| Edit & Documentary | 8 | visual-investigation | 5.52 (4.01–6.34) | 2.10 (1.63–2.82) | 1.70 | 104 |
| Painting & Illustration | 5 | urban-sketch | 9.80 (7.89–12.58) | 1.86 (1.58–1.87) | 1.65 | 137 |
| Sketch & Board | 7 | whiteboard | 13.89 (12.68–14.21) | 2.59 (2.14–3.09) | 1.72 | 98 |
| Traditional Crafts | 7 | paper-lantern | 23.69 (22.09–24.20) | 1.70 (1.08–1.97) | 2.55 | 424 |
| Print & Printmaking | 8 | risograph | 17.22 (17.19–17.90) | 1.09 (1.08–1.50) | 1.64 | 233 |
| Graphic & Type | 8 | silhouette-rhythm | 15.68 (15.56–19.56) | 1.69 (1.51–2.27) | 1.76 | 155 |
| Line Diagrams | 8 | teardown | 14.77 (13.74–16.16) | 1.87 (1.71–2.34) | 1.64 | 115 |
| Cartoons | 6 | manga-panels | 12.69 (11.59–15.34) | 1.15 (1.01–2.05) | 1.55 | 296 |
| Games | 4 | pixel-rpg | 16.51 (14.70–18.76) | 1.40 (1.24–1.61) | 1.59 | 152 |
| Film & Tape | 5 | ascii-crt | 9.19 (8.43–11.53) | 2.10 (1.63–2.11) | 2.34 | 983 |
| Screens & Interfaces | 6 | hologram-hud | 9.98 (8.78–10.50) | 1.48 (1.38–1.51) | 1.77 | 195 |
| Light & Lines | 5 | firefly-pointillism | 10.22 (9.60–13.63) | 1.61 (1.50–1.90) | 2.09 | 497 |
| 3D & Miniature | 8 | isometric-picture-book | 9.22 (4.53–9.53) | 1.00 (0.97–1.28) | 1.80 | 308 |
| Instruments & Evidence | 8 | satellite-briefing | 9.16 (6.41–9.38) | 0.88 (0.87–1.04) | 1.46 | 183 |
| Data & Maps | 6 | pip-simulation | 7.41 (5.92–8.96) | 0.85 (0.84–0.94) | 1.43 | 222 |

<details>
<summary>All 99 style IDs and the nine-frame checks</summary>

The index follows the contact sheet from left to right, nine styles per row. Each motif is a synthetic visual probe. The technology column refers to the current Lemo treatment.

| # | Style | Technology | Motif | Cue | Output frames |
|---:|---|---|---|---|---:|
| 1 | caption-news | Canvas 2D | ribbon | focus | 9/9 |
| 2 | newsreel | Adapted 2D | film | focus | 9/9 |
| 3 | countdown | Canvas 2D | dial | focus | 9/9 |
| 4 | city-symphony | Canvas 2D | sky | focus | 9/9 |
| 5 | visual-investigation | Adapted 2D | links | focus | 9/9 |
| 6 | kino-montage | Adapted 2D | wedge | focus | 9/9 |
| 7 | telestrator | Canvas 2D | rings | focus | 9/9 |
| 8 | news-package | Adapted 2D | ribbon | focus | 9/9 |
| 9 | crayon-book | Adapted 2D | hatch | focus | 9/9 |
| 10 | watercolor | Canvas 2D | wash | focus | 9/9 |
| 11 | impasto | Adapted 2D | paint | focus | 9/9 |
| 12 | urban-sketch | Adapted 2D | sky | focus | 9/9 |
| 13 | colored-pencil | Adapted 2D | hatch | focus | 9/9 |
| 14 | one-line | Canvas 2D | wave | focus | 9/9 |
| 15 | whiteboard | Canvas 2D | links | focus | 9/9 |
| 16 | chalkboard | Adapted 2D | hatch | focus | 9/9 |
| 17 | sketchnote | Canvas 2D | rings | focus | 9/9 |
| 18 | stick-explainer | Canvas 2D | links | focus | 9/9 |
| 19 | ipad-sketch | Canvas 2D | paint | focus | 9/9 |
| 20 | marker-paper | Canvas 2D | hatch | focus | 9/9 |
| 21 | ink-wash | Adapted 2D | wash | cinematic | 9/9 |
| 22 | shadow-puppet | Adapted 2D | sky | cinematic | 9/9 |
| 23 | ukiyoe | Canvas 2D | wave | cinematic | 9/9 |
| 24 | papercut-red | Canvas 2D | wedge | cinematic | 9/9 |
| 25 | paper-lantern | Canvas 2D | wash | cinematic | 9/9 |
| 26 | stained-glass | Adapted 2D | tiles | cinematic | 9/9 |
| 27 | gilded-illumination | Canvas 2D | dial | cinematic | 9/9 |
| 28 | risograph | Adapted 2D | dots | focus | 9/9 |
| 29 | halftone-dossier | Canvas 2D | dots | focus | 9/9 |
| 30 | woodcut | Adapted 2D | hatch | focus | 9/9 |
| 31 | engraving | Canvas 2D | hatch | focus | 9/9 |
| 32 | silkscreen-poster | Canvas 2D | wedge | focus | 9/9 |
| 33 | printed-long-take | Adapted 2D | hatch | focus | 9/9 |
| 34 | pop-art | Adapted 2D | dots | focus | 9/9 |
| 35 | vintage-collage | Canvas 2D | tiles | focus | 9/9 |
| 36 | swiss-motion | Canvas 2D | ribbon | data | 9/9 |
| 37 | spy-titles | Canvas 2D | rings | data | 9/9 |
| 38 | art-deco | Canvas 2D | dial | data | 9/9 |
| 39 | pictogram-motion | Canvas 2D | dots | data | 9/9 |
| 40 | bauhaus-shapes | Canvas 2D | tiles | data | 9/9 |
| 41 | flat-space-explainer | Canvas 2D | rings | data | 9/9 |
| 42 | text-flash-cuts | Adapted 2D | ribbon | data | 9/9 |
| 43 | silhouette-rhythm | Canvas 2D | sky | data | 9/9 |
| 44 | blueprint | Adapted 2D | grid | data | 9/9 |
| 45 | iso-infographic | Canvas 2D | iso | data | 9/9 |
| 46 | teardown | Adapted 2D | iso | data | 9/9 |
| 47 | hardcore-info | Canvas 2D | grid | data | 9/9 |
| 48 | precise-mechanism | Canvas 2D | dial | data | 9/9 |
| 49 | instruction-manual | Canvas 2D | links | data | 9/9 |
| 50 | pen-plotter | Canvas 2D | wave | data | 9/9 |
| 51 | assembly-line-diagram | Canvas 2D | links | data | 9/9 |
| 52 | rubber-hose | Canvas 2D | rings | focus | 9/9 |
| 53 | cel-anime-80s | Adapted 2D | rays | focus | 9/9 |
| 54 | scifi-toon | Canvas 2D | rings | focus | 9/9 |
| 55 | midcentury-toon | Canvas 2D | wedge | focus | 9/9 |
| 56 | comic-history | Adapted 2D | tiles | focus | 9/9 |
| 57 | manga-panels | Adapted 2D | rays | focus | 9/9 |
| 58 | pixel-rpg | Canvas 2D | pixels | focus | 9/9 |
| 59 | hd-2d | Canvas 2D | pixels | focus | 9/9 |
| 60 | microgame | Adapted 2D | pixels | focus | 9/9 |
| 61 | game-show | Canvas 2D | dots | focus | 9/9 |
| 62 | ascii-crt | Adapted 2D | grid | cinematic | 9/9 |
| 63 | silent-film | Adapted 2D | film | cinematic | 9/9 |
| 64 | backrooms | Canvas 2D | sky | cinematic | 9/9 |
| 65 | scratch-film | Canvas 2D | hatch | cinematic | 9/9 |
| 66 | double-exposure | Adapted 2D | wash | cinematic | 9/9 |
| 67 | dark-keynote | Canvas 2D | wash | data | 9/9 |
| 68 | living-screencast | Canvas 2D | grid | data | 9/9 |
| 69 | hologram-hud | Canvas 2D | dial | data | 9/9 |
| 70 | desktop-flythrough | Adapted 2D | iso | data | 9/9 |
| 71 | spreadsheet | Canvas 2D | grid | data | 9/9 |
| 72 | one-bit-dither | Canvas 2D | dots | data | 9/9 |
| 73 | circuit-board | Canvas 2D | links | cinematic | 9/9 |
| 74 | firefly-pointillism | Canvas 2D | dots | cinematic | 9/9 |
| 75 | flow-field | Adapted 2D | wave | cinematic | 9/9 |
| 76 | oscilloscope-math | Canvas 2D | wave | cinematic | 9/9 |
| 77 | neon-tubes | Canvas 2D | rings | cinematic | 9/9 |
| 78 | brick-toy | Adapted 2D | iso | cinematic | 9/9 |
| 79 | paper-popup | Adapted 2D | iso | cinematic | 9/9 |
| 80 | tilt-shift | Adapted 2D | sky | cinematic | 9/9 |
| 81 | lowpoly-island | Adapted 2D | tiles | cinematic | 9/9 |
| 82 | glass-product | Adapted 2D | wash | cinematic | 9/9 |
| 83 | memphis-diorama | Adapted 2D | iso | cinematic | 9/9 |
| 84 | isometric-picture-book | Adapted 2D | iso | cinematic | 9/9 |
| 85 | crayon-world | Adapted 2D | paint | cinematic | 9/9 |
| 86 | satellite-briefing | Adapted 2D | grid | data | 9/9 |
| 87 | briefing-board | Canvas 2D | links | data | 9/9 |
| 88 | lidar-survey | Canvas 2D | dots | data | 9/9 |
| 89 | microscope | Canvas 2D | wash | data | 9/9 |
| 90 | archive-lighttable | Canvas 2D | film | data | 9/9 |
| 91 | security-xray | Adapted 2D | iso | data | 9/9 |
| 92 | dark-documentary | Adapted 2D | dial | data | 9/9 |
| 93 | thermal-camera | Canvas 2D | wash | data | 9/9 |
| 94 | dataviz | Canvas 2D | grid | data | 9/9 |
| 95 | white-model | Canvas 2D | iso | data | 9/9 |
| 96 | data-physical | Canvas 2D | iso | data | 9/9 |
| 97 | transit-map | Adapted 2D | links | data | 9/9 |
| 98 | map-explainer | Canvas 2D | wave | data | 9/9 |
| 99 | pip-simulation | Adapted 2D | wash | data | 9/9 |

</details>

## Direct player experiment

[The lab script](../../lemo-worker/audit/hf_clock.py) loads only the checked-in `teardown` probe on a credential-free page. The direct bridge seeks a linear CSS clock with `window.__player.renderSeek(t, {exact:true})`, reads the computed position, derives the frame and calls the fixture's own Canvas renderer at that time. The baseline drives the same canvas directly. The experiment never accepts scene HTML from a job. It uses the pinned player, bundled local fonts, a synthetic in-memory origin and a network-deny policy.

Three alternating runs per arm produced identical SHA-256 values over RGBA pixels for all 30 forward frames at 1080×1920. The CSS clock had a maximum observed error of zero frames. Median page setup plus these 30 draws and pixel hashes was **1.912 s** (1.865–2.208) for the original clock and **2.068 s** (1.876–2.768) for the player clock, an increase of 8.2%. The timings overlap on a shared host. This excludes browser launch, media encoding, network and audio.

**A raw backward seek did fail.** After frames 29 → 15 → 4 → 0, frame 0 changed in all six runs. The fixture retains drawing state between frames, including a change of line cap. The lab resets the canvas and replays from time zero on backward seeks. This restored all 18 backward samples to their forward hashes. Other scripts could retain state outside the canvas. This limits direct, random-access support for arbitrary historic scenes. [Per-run times and hashes](lemo/clock.json)

## Reproduction

Use an isolated checkout, a credential-free QA machine with the pinned dependencies, Chromium, FFmpeg with libass and flite, the worker Python environment, and the trusted bank built per [upstream notes](UPSTREAM.md). Use the existing pinned, authorized style library for the full sweep. Follow the repository's Lemo library and permission configuration. The harness refuses a missing local library. The film comparison needs only the checked-in fixture.

```sh
export TMPDIR="$(mktemp -d)"
export PYTHONPATH="$PWD/worker:$PWD/lemo-worker"
export NODE_PATH="$PWD/lemo-worker/sandbox/node_modules"
export HF_LEMO_ENABLED=true
npm ci --prefix lemo-worker/sandbox --ignore-scripts
python lemo-worker/audit/hf_clock.py > "$TMPDIR/clock.json"
python lemo-worker/audit/hf_sweep.py --film "$TMPDIR/pair"
python lemo-worker/audit/hf_sweep.py --film "$TMPDIR/pair" --reuse
python lemo-worker/audit/hf_sweep.py --prepare "$TMPDIR/probes"
python lemo-worker/audit/hf_sweep.py --measure "$TMPDIR/probes" --out "$TMPDIR/results"
```

The direct study on this host required `HF_TRUSTED_LOCAL_TEST=true` because the Chromium sandbox could not start. Restrict this exception to the isolated, disposable, repository-owned fixture. Never use it to process model output.

Use a private, writable temporary directory and a migrated disposable database named `lemo_test` for the PostgreSQL tests. Set `LEMO_TEST_DATABASE_URL` and `CLASSIC_TEST_DATABASE_URL` to that isolated database only.

```sh
python -m unittest lemo-worker/tests/test_hf_lemo.py lemo-worker/tests/test_ledger.py worker/tests/test_classic_compute_retry.py
cd api
node_modules/.bin/tsx --test --test-concurrency=1 src/hf-retry.test.ts src/lemo-repair-pg.test.ts src/classic-confirmation.test.ts
node_modules/.bin/tsc --noEmit
```
