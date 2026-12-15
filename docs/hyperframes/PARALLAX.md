# Parallax 2.5D and HyperFrames

**Keep Legacy as the default.** Hybrid can put a short, approved light, dust or framing cue into an existing shot. It adds processing and a second set of cached outputs. The local native study reproduces one camera move with subpixel alignment, at a much higher resource cost. No evidence here supports a speed improvement, savings on infrastructure or switching all scenes to a browser.

## Boundaries and recovery

The first audit covered production code at `65cdb17`. The subsequent [adaptive depth change](https://github.com/kerverme/motion-studio/pull/29) at `0dd9e1b` independently expanded the worker's valid plans from 3–6 to 3–12 planes. The integrated branch retains that change. The lab supplies its own connected masks. It cannot certify an account's actual image separation quality.

1. Keep the chosen writer, reasoning effort, script, art director, scene count, timing and approved far-to-near descriptions. Existing Auto depth selection uses the storyboard. Routine shots benefit from 3–4 planes. Add a separate foreground and midground for 5–6 when there is visible depth. For 7–12 inspect each silhouette, occluded background and the additional estimate first. Auto caps ordinary shots at eight and permits up to twelve on openings, reveals and climaxes. Manual choices keep their existing bounds.
2. Check the package digest and approval, then validate the signed Hybrid plan, flag, rate reservation, segment IDs and 1080×1920/30 format before generating audio or artwork. Missing or stale approval, rate, bank or a disabled feature must stop the job. A pre-existing Legacy package needs no HyperFrames plan or bank.
3. Generate narration, aligned words and the keyword clock as before. Preserve reference hashes, Nano Banana 3 (`gemini-nano-banana-3`), contour hints, composition checks and alpha QA. A verified packed split is limited to 3–6 outputs. Larger approved plans use one plate and separate foreground calls through the original ledger. The new stage has no image, voice, LLM or video provider API.
4. Legacy produces a silent H.264 shot. The existing `parallax-render-v1` cache identity and seed depend on the draft, layer hashes, geometry, effects, timing, resolution, intensity, cue and repair variant. A transition change can reuse that shot. Camera or atmospheric changes can rerender the same registered planes. The approved image inputs stay unchanged.
5. The optional pass applies a build-time, version-pinned transparent plate to the selected shot. The `parallax-hybrid-v1` cache key includes the original signature, approved plan, runtime and template digests. Check the frame count, rate and dimensions and decode the actual enhanced file before saving first, middle and last previews. Preserve the original final foreground matte for occlusion. `PX_SHOTS`, `PX_QA` and the delivery provenance record the selected look. The bank contains no customer assets or model-generated HTML.
6. Keep Studio's frame-conserving joins, J/L cuts, Kanit subtitles, editable overlays, audio mix and encoded-file QA. Titles and subtitles are composed after the accent. Private Drive delivery still verifies checksums before handing off to Ready. No trial in this report uploads a clip or posts it.

A timeout in the extra pass leaves the completed Legacy shot available for the same approved retry. The retry checks all five cached objects by SHA-256. A changed template reuses the Legacy shot and creates a separate derivative. Failed enhancements propagate an error. No automatic provider switch, regeneration of missing paid assets or replacement by a Legacy clip occurs. Preserve the ledger, reservations, receipts, approval and cache whenever an outcome is uncertain.

## Effect ownership

| Requirement | Path retained or evaluated |
|---|---|
| Perspective, push/pull, pan, tilt, truck, dolly, orbit, depth and independent motion | Studio's homographies, common overscan and cue timing stay authoritative. The native study feeds the same matrices to CSS transforms and seeks them with the pinned HyperFrames player. |
| Depth of field and occlusion | Keep the focus pass and premultiplied foreground matte. A single flattened accent cannot reconstruct a moving depth mask. |
| Fog, smoke, rain, dust, snow, embers, rays and water | Keep deterministic procedural weather. The optional cinematic plate adds a warm beam and drifting particles for up to 1.5 seconds, masked away from the caption area. |
| Framing and data highlights | Use the approved focus corners or reading guide. Never add numbers or annotations to a scene from a guessed value. |
| Cinematic joins and blur | Keep the native temporal handles and directional blur on whip transitions. Browser motion blur, physically based moving shadows and cross-plane relighting remain unqualified. A light direction or shadow receiver cannot be recovered reliably from a flattened scene. |

## Layer scaling

All media was synthetic and local. We used one registered 756×1344 paper-cut sunset from `parallax_fixture.py`. The original six planes represent sky/water, mountains, village, boats, birds and reeds. For four, merge adjacent planes by alpha compositing. For eight, split banks and reeds into connected islands. For ten, separate flocks as well. For twelve, separate additional clouds and boats. The sum of alpha masks in each split must equal the original alpha exactly. The 12-plane case still has only a few pixels in some foreground details. Asset complexity and covered area matter independently of count.

Every paired trial used the same PNGs, cue at 40%, push, water, seed 37 and 30 frames of 1080×1920 silent H.264 at 30 fps. Each cold run validated the main and masks, encoded first/middle/last images plus a matte, and checked every presentation timestamp. Hybrid additionally applied the cinematic plate and decoded the derivative to regenerate samples. Inputs were cached, shot and derivative caches were cold. Times exclude painting, narration, upload and setup of the artwork. The short clips emphasize startup costs. The clock, process-tree RSS and scratch samples reflect a shared Linux host limited to four CPUs, with other tests running. RSS sums resident pages and may count shared pages multiple times. Intervals of 200 ms may miss short peaks. No Railway throughput or bill can be inferred.

Measurements below give the median of three runs with min–max in parentheses. The paired order reverses in round two. All 30 Legacy/Hybrid shots passed on the rebased branch with the full 3–12 validator. No masks were empty and no composite warnings were emitted. Repeated H.264 hashes were stable for each configuration. Measurements include the monitoring overhead.

| Planes | Legacy wall s | Hybrid wall s | Legacy CPU s | Hybrid CPU s | Median CPU change |
|---:|---:|---:|---:|---:|---:|
| 4 | 8.85 (8.12–9.47) | 16.99 (16.15–17.52) | 3.41 (3.41–3.80) | 6.56 (5.55–8.03) | +92.4% |
| 6 | 9.37 (7.52–15.68) | 17.16 (10.52–21.89) | 3.61 (3.49–5.63) | 6.68 (5.72–8.37) | +85.0% |
| 8 | 9.45 (8.91–9.74) | 16.41 (12.68–18.65) | 3.48 (3.21–3.63) | 5.72 (5.37–5.74) | +64.4% |
| 10 | 8.30 (8.25–13.51) | 13.23 (10.30–15.42) | 3.36 (2.68–3.59) | 5.31 (5.27–6.12) | +58.0% |
| 12 | 8.55 (7.87–9.70) | 16.91 (11.99–20.52) | 3.15 (2.80–3.54) | 6.28 (5.89–6.32) | +99.4% |

Within a cell, Legacy precedes Hybrid. RSS and scratch are the maximum observed across the three runs. The composite MAE is measured in 8-bit values against the single reference before motion.

| Planes | Input bytes incl. main | MAE | Smallest visible plane | RSS MiB | Scratch MiB | MP4 bytes |
|---:|---:|---:|---:|---:|---:|---:|
| 4 | 712951 | 0.005 | 1.999% | 370.89 / 497.06 | 2.46 / 5.16 | 350046 / 407411 |
| 6 | 882557 | 0.007 | 0.126% | 381.34 / 448.96 | 2.44 / 5.09 | 329774 / 390253 |
| 8 | 927032 | 0.007 | 0.126% | 400.31 / 462.3 | 2.39 / 5.04 | 310512 / 380523 |
| 10 | 962890 | 0.007 | 0.023% | 416.23 / 449.31 | 2.38 / 5.02 | 300031 / 380867 |
| 12 | 998484 | 0.007 | 0.023% | 436.46 / 472.69 | 2.38 / 5.01 | 296735 / 378869 |

## Native layer experiment

The offline-only `hf_parallax_native.py` test supplies synthetic PNGs and finite numeric matrices to a fixed page with default-deny CSP, blocked network requests and a minimal subprocess environment. It checks the runtime digest. Each `renderSeek` must reach the expected CSS matrix for every plane within 0.01. The browser performs depth compositing. Studio retains geometry, water, matte export, FFmpeg and QA. The first, middle and final raw frames are compared against the same transforms in OpenCV before water or encoding. Differences measure raster agreement, not viewer preference or model quality.

The three-run timing series at 4, 6, 8 and 10 planes began on the earlier worker. For 8 and 10, the lab temporarily lifted only its old count bound. The rebased worker then repeated all four configurations under the real #29 limit and produced identical MP4 hashes. The twelve-plane triple used the new validator throughout. The current harness always uses the production validator. The initial host lacked the kernel child-process list, so the RSS column uses the separate parent-PID scan on the rebased run, including Chromium. Peak resident memory is approximate. CPU measurements in these series include different monitoring overhead.

| Planes | Wall s | CPU s | RSS MiB | Scratch MiB | First / middle / last MAE | MP4 bytes |
|---:|---:|---:|---:|---:|---:|---:|
| 4 | 47.51 (36.42–52.28) | 8.81 (7.55–11.01) | 983.69 | 16.3 | 0.1752 / 0.1743 / 0.1798 | 352909 |
| 6 | 44.87 (42.15–47.93) | 8.54 (7.98–9.50) | 1056.51 | 16.34 | 0.1875 / 0.1875 / 0.1965 | 334246 |
| 8 | 56.42 (51.77–58.54) | 9.17 (9.16–9.69) | 1167.68 | 16.34 | 0.1787 / 0.1828 / 0.1902 | 316130 |
| 10 | 68.45 (64.71–72.24) | 9.31 (8.94–9.66) | 1212.34 | 16.33 | 0.1795 / 0.1829 / 0.1879 | 306713 |
| 12 | 69.92 (69.80–72.44) | 13.77 (13.10–15.43) | 1456.54 | 16.32 | 0.1864 / 0.182 / 0.1887 | 299261 |

This test runs a single push on one portrait artwork. It does not implement native rack focus, reuse a persistent browser profile, execute arbitrary scene code or qualify a browser for the production service. The CPU measurement includes temporary PNG capture and the three reference comparisons. Keep this option out of the renderer selector.

## Audio, captions and cost

The five-second fixture uses a camera push into a paper boat at sunset, four planes, the Thai line “เคยเห็นดาวที่ลอยอยู่กลางสายน้ำไหม”, a chime on “ดาว” at 0.918 s, river ambience, an original instrumental bed and synthetic eSpeak NG Thai. Both delivered files have 150 frames, 5.000 s H.264 and 5.000 s AAC, integrated loudness −14.49 LUFS, true peak −2.04 dBTP, matching SRT bytes and matching AAC stream digest `29521da3c86788cf937a62a635598af9ff14ee78806ef43f77a428c01fe5d0b5`. This paired run produced 1,088,259 bytes for Legacy and 1,395,654 bytes for Hybrid (+28.2%). Separate cold-run measurements and the independent review use their own encoded files. The sample excludes remote speech, image generation and publication.

The [independent blind score](qa/parallax/SCORE.md) found a one-point depth advantage at the star cue, with slightly softer outlines. Inspect the [cue frames](qa/parallax/cue.jpg) and [side-by-side video](perf/parallax-AB.mp4). Both caption lines stay within their backing. Browser playback dropped frames under load even though both encoded files decoded completely. This single uncut sample cannot establish transition or character continuity.

These local tests submitted zero paid provider requests. HyperFrames OSS license fee and trial provider spend were each USD 0 / THB 0. Machine, storage and transfer charges remain unknown. The test authorization amount is synthetic. Use the approved compute estimate and the [existing line-item cost policy](../parallax/COSTS.md) for a real job. Layer count and image tier affect provider cost. Reusing the same normalized assets for a camera, transition or plate edit adds no new image units. Never count a reserved amount as a confirmed charge.

For scale, the [15 December 2026 display-rate snapshot](../parallax/COSTS.md) provides these **illustrative image output subtotals only**. Each row assumes one new main plus all its separate layers, at USD 0.0336 per 1K output or USD 0.0504 per 2K output, with the Studio conversion of THB 34 per USD. The actual approval also accounts for token ceilings, references, model, audio, effects, cache and other work. No numbers below describe a live charge or an authorization.

| Plane count | New outputs | 1K USD / THB | 2K USD / THB |
|---:|---:|---:|---:|
| 4 | 5 | 0.1680 / 5.71 | 0.2520 / 8.57 |
| 6 | 7 | 0.2352 / 8.00 | 0.3528 / 12.00 |
| 8 | 9 | 0.3024 / 10.28 | 0.4536 / 15.42 |
| 10 | 11 | 0.3696 / 12.57 | 0.5544 / 18.85 |
| 12 | 13 | 0.4368 / 14.85 | 0.6552 / 22.28 |

## Reproduce and roll back

The seven integration checks cover approval and rate rejection, flags, selection, cached audio, a timed-out derivative, reuse of the exact original and matte, failed frame-count checks, camera edits, transition-only edits and the 12-plane limit. All seven and the 32 existing checks for images, renderer and audio passed across scoped worker runs.

Use the pinned worker dependencies, FFmpeg with libass, `espeakng-loader==0.2.4` in the test environment, and the verified plate bank. The optional native study additionally requires the locked Playwright Core package, pinned vendor runtime and sandboxed Chromium in the isolated lab. From the repository root run

```sh
export PYTHONPATH=lemo-worker:worker:lemo-worker/tests
export OPENBLAS_NUM_THREADS=1
python -m unittest -v test_hf_parallax test_parallax_renderer test_parallax_audio test_parallax_images
out=$(mktemp -d)
HF_PARALLAX_ENABLED=true python lemo-worker/tests/hf_parallax_sample.py "$out"
python lemo-worker/tests/hf_parallax_layers.py --mode both --rounds 3
python lemo-worker/tests/hf_parallax_layers.py --mode native --rounds 3
```

The sample's default pair exercises a warm original shot on the second pass. For a cold comparison use `--legacy-only` and `--hybrid-only` in separate output directories. The native browser requires a sandbox-capable lab by default. This cloud runner used the explicit local trusted-fixture setting with synthetic inputs only. Never enable the local sandbox exception in a deployed service.

Keep `HF_PARALLAX_ENABLED` off by default. Stage only after the approved plate bank is installed on `lemo-worker` and a reviewed rate is configured on `motion-api`. Roll back by disabling new Hybrid approvals on the API, draining or holding approved jobs, then disabling the worker flag. Restore the original verified bank for an approved retry. Changing a saved plan requires fresh approval. Keep all objects, source hashes and receipts. No migration or cache deletion is needed.
