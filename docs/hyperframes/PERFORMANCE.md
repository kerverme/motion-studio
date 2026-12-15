# HyperFrames performance and cost review

15 December 2026 · Offline Linux trials from the [audited branch](BEFORE.md) with HyperFrames 0.10.45.

Keep **Legacy** as the default for all three modes. Hybrid adds a local decode, composite and H.264 encode to the selected scene. A cue lasts at most 1.5 seconds, but its current implementation re-encodes the **whole selected shot**. Keep selected shots short. A 120-second monolithic shot is a stress case. A short insert on a 120-second timeline has a very different cost.

[Full tables and graphs](perf/TABLES.md) · [Raw measurements](perf/measurements.jsonl) · [Independent QA](qa/)

## Results and paired video evidence

The split-screen files are half-width viewing copies. Left is A and right is B. The runner randomized the order independently for each feature. The independent reviewer received the two full-size files stripped of chapters, metadata and encoder SEI. PCM hashes must match. Score cards were frozen before sharing the key. Click either score for the original 1080×1920 viewing file. Verify all nine MP4 files with [SHA-256 checksums](perf/SHA256SUMS). Timing and size figures use the original outputs.

| Split-screen clip | Left | Right | Blind score change | Recommendation |
|---|---|---|---|---|
| [Classic · 4 s](perf/classic-AB.mp4) | [Legacy 33/45](perf/original/classic-A.mp4) | [Hybrid 32/45](perf/original/classic-B.mp4) | −3.0% | Keep the cleaner Legacy design. The corner marks distracted from the title. |
| [Lemo · 4.53 s](perf/lemo-AB.mp4) | [Legacy 33/45](perf/original/lemo-A.mp4) | [Hybrid 33/45](perf/original/lemo-B.mp4) | 0% | Keep Legacy. The added guide was too far from the chart to clarify it. |
| [Parallax · 5 s](perf/parallax-AB.mp4) | [Hybrid 31/35](perf/original/parallax-A.mp4) | [Legacy 30/35](perf/original/parallax-B.mp4) | +3.3% | Reserve the light and particle cue for a depth reveal. The crisper Legacy silhouette can suit other shots. |

These percentages compare each Hybrid score with its own Legacy baseline. They describe a single blinded assessment of each fixture. One point on an ordinal rubric cannot establish a general quality gain. [Pair hashes and frozen score cards](perf/pairs.json) link the reviewer’s original files to this comparison.

### Measured trade-offs

![Median resource use, three cold trials per path](perf/cold.svg)

| Feature | Median wall time, Legacy → Hybrid | CPU change | MP4 bytes | Estimated subtotal, USD | Estimated subtotal, THB |
|---|---|---:|---:|---|---|
| Classic | 6.98 → 11.08 s (+58.7%) | +45.5% | +7.5% | 0.0001265 → 0.0001581 | 0.00430 → 0.00537 |
| Lemo | 47.96 → 51.63 s (+7.6%) | +3.8% | +6.2% | 0.0002708 → 0.0002828 | 0.00921 → 0.00962 |
| Parallax | 77.37 → 69.27 s (−10.5%) | +18.6% | +33.7% | 0.0003671 → 0.0004186 | 0.01248 → 0.01423 |

**The projected subtotal covers only local compute, one transfer and one month of storage** under the assumptions below. It increased 24.9% for Classic, 4.4% for Lemo and 14.0% for Parallax. Actual cloud and provider costs for the finished stories remain unknown. Parallax used more CPU despite a shorter wall median. Its wall ranges overlap under heavy concurrent load, so a speed gain is unproven. All three pairs used identical decoded audio. The largest measured audio end difference in the short pairs was 6.7 ms in both Lemo versions.

## What was measured

All pairs use the same fixed story, dimensions, visual inputs, local audio, scene timing and 30 fps cadence. The accent and consequent re-encode are the experimental change. No external generation service supplied a shot, score or voice.

| Short fixture | Matched material | Selected shot |
|---|---|---|
| [Classic](CLASSIC.md) | Two 2 s shots, bouncing cat, Kanit text, iris at 2 s, tone markers at 0.2 and 2 s | Focus on `bye` only |
| [Lemo](LEMO.md) | 136 frames across four shots, fixed Chromium source, Thai typography, offline English Flite voice, two bell cues | Data cue on the first shot only |
| [Parallax](PARALLAX.md) | Five seconds on a river, four planes, one camera push, eSpeak NG Thai, score, water and chime | Cinematic on the single shot |

1. **Cold media runs** start a fresh process and a fresh scratch directory. Work includes the fixture setup, native rendering, optional overlay, captions and audio where present, mux, and any checks inside that fixture. Three trials per mode alternate order within each pair. Lemo starts with a fresh copy of the same four completed Chromium shot files and voice and bell tracks in every trial. Rendering the four upstream Chromium files is outside its timer, as in the worker when it receives executor results. This keeps the measured composition identical across trials. The fixture restores these local inputs and rejects remote executor or paid calls. Local executable and OS caches can be warm. The worker uses a bank of three precompiled 45-frame ARGB plates, about 31 MiB once per build. Compilation time is outside the clip measurement.
2. **Cached assembly** starts with completed local pictures and aligned PCM. Each feature has paired 30, 60, 90 and 120 second H.264 and AAC files, three runs per duration. The short fixture repeats. The final partial video segment is encoded once while preparing the cache to avoid cutting away reordered frame references. The timed FFmpeg work concatenates the cached video, repeats audio on sample boundaries, encodes AAC and writes a fast-start MP4. This measures reuse, packaging and output growth. The longer timelines do not represent 120 seconds of new story, AI work or independent fresh scene rendering.
3. **Two-worker stress** runs two independent 30-second assemblies from the same immutable cache to different paths. Output hashes must agree. This tests simultaneous FFmpeg processes on one host. Railway queue limits, multiple hosts, object-store latency and admission control still need staging.
4. **Long adapter stress** measures a fresh call to the shared `hf.apply` on one 30, 60, 90 or 120 second silent input built from the Classic fixture. The timer includes process startup, source and plate inspection, compositing, re-encoding and output validation. It excludes source generation, audio mux and the separate decode check. These are additional single trials. They measure the extra work Legacy skips. The adapter accepts 30 fps only, so 60 fps is outside this comparison.
5. **Recovery** injects an adapter timeout after Classic has saved both scene hashes. Three independent retries begin with that same checkpoint in fresh output directories. Each must reuse both sources and the exact soundtrack, composite only the second scene, concatenate and mux. The original draw callback runs once across the entire exercise. A missing worker directory, stale source or expired cloud object has different recovery costs.

## Method and limits

The measurements span development of the feature branch. The initial production audit was at `65cdb17`. During these runs PR #29 landed at `0dd9e1b`, extending valid Parallax layer counts. A [fresh check](perf/recheck.json) after that merge produced byte-identical MP4s in both four-plane modes. The SHA-256 of each output matched all three earlier cold runs for the same mode. The Classic short comparison predates the mux guard identified below. Both modes retained every frame in those timed runs. The repair timings use the final shared guard. The long runs exercise the same capture, effect plate and FFmpeg filter graph. Repeat on the exact staged release and dedicated hardware before setting any rate or throughput limit.

The shared AMD EPYC 9V45 machine exposed five logical CPUs with a four-vCPU quota and 16 GiB memory. Other builds and tests ran concurrently. Python 3.12.14, FFmpeg 7.1.5, Chromium and Playwright Core 1.63.0 were used for the applicable paths. Temporary work was in tmpfs. No dedicated Railway replica was provisioned. Do not interpret the timing intervals as a throughput guarantee. CPU seconds are a better indication of marginal compute here. Each mode has only three cold samples.

Wall time uses a monotonic clock. Linux `wait4` measures user and system CPU of completed processes and their reaped children. Mean cores are CPU seconds divided by elapsed seconds per trial. Sampling approximately every 25 ms plus process traversal and scheduling delay sums RSS in each launched process group, integrates it over time, and records logical bytes under that trial's directory. Shared pages can count multiple times. Peaks between samples, detached subprocesses and files outside the trial directory can be missed. Cache sizes are recorded separately. Scratch includes output bytes and logs. The monitor itself consumes some CPU. Trial-level sample counts are in the raw data.

Probes outside the timer verify H.264, AAC, frame count, exact presentation timestamps and audio end drift within 24 ms. Every distinct cold or cached output hash receives a full video decode with FFmpeg error checking. All three split-screen derivatives also decoded completely and preserved the PCM digest from the corresponding full-resolution pair. Decoded PCM must agree between modes at each duration. These checks constrain container timing. They cannot tell whether a transition reads naturally, a Thai glyph is clear or a spoken word is convincing. See the independent review for those judgments. Pricing and quality of real AI assets, planner latency, queue waits, delivery and end-to-end production time are **unknown**. Synthetic media cannot establish those values.

## Failure analysis

The first recovery experiment caught an intermittent short Classic output. Both source videos contained 60 frames and the WAV had 192,000 samples per channel. The third retry yielded **118 frames instead of 120**. Replaying the exact same H.264 and 4-second WAV through the worker mux 25 times with FFmpeg 7.1.5 reproduced this on 4 runs with `-shortest`. Preserving the full video yielded 120 frames on all 25 runs. See the [raw frame counts](perf/mux.jsonl). Keep the complete video for Hybrid and validate the final duration. An output truncated by two frames can still be playable.

The approval mock in an early Lemo smoke test predated the additional compute estimate. The updated worker rejected that mock before applying an effect. The updated offline fixture supplies the signed estimate and a matching compute allocation. The recorded trials start from matching one-shot requests. Initial rejected and interrupted development checks are outside the timed series.

## Cost model

This is an **illustrative list-rate scenario** for the measured local work. It is separate from the Studio quote, reservation and reconciled receipt. Keep the feature disabled until the owner verifies per-shot estimates under representative staging load. Do not copy the cold totals or synthetic fixture approvals into `HF_ESTIMATES_JSON`.

| Component | Evidence and treatment |
|---|---|
| Research, writing, visual direction, new images, layer decomposition, voiceover, score, SFX | No provider calls in these local runs. Additional provider spend here is USD 0 / THB 0. Actual cost of a new production story remains unknown. Completed or cached calls need no new charge. |
| HyperFrames Open Source | USD 0 / THB 0 license fee |
| Container compute | [Railway list prices](https://docs.railway.com/pricing/plans#resource-usage-pricing) checked 15 December 2026. CPU seconds × 0.000463 / 60 plus sampled GB-seconds of RAM × 0.000231 / 60, in USD. Divide by two per output in simultaneous batches. |
| Transfer | Model one outbound copy of the final MP4 at USD 0.05/GB. Actual network path, validation downloads and egress exemptions are unknown. |
| Storage | Model one month of the final MP4 on [R2 Standard](https://developers.cloudflare.com/r2/pricing/) at USD 0.015/GB-month as of the review date. Recheck rates before rollout. This excludes source archives, replicas, transactions, free-tier effects and storage used by other delivery paths. |
| Currency and subtotal | Use decimal GB for rate calculations. Multiply each modelled USD subtotal by 34 for THB. The tables show medians of individual subtotals, so rounded component medians can differ from the sum. |
| New production, repairs and retries | Actual provider charges, billed cloud resources, plan minimums, idle time and total invoice are pending reconciliation. Repeating an overlay consumes local compute even with fully cached provider outputs. No real repair or production request was made. |

## Reproduce

Use an isolated Linux checkout, no production credentials, a worker Python environment including OpenCV and the fixture-only `espeakng-loader==0.2.4`, FFmpeg with Flite, Chromium, Node and the pinned precompiled effect bank. Install the locked sandbox dependency before going offline. From the repository root run the following with a new results directory.

```sh
npm ci --prefix lemo-worker/sandbox --ignore-scripts --no-audit --no-fund
export PYTHONPATH="$PWD/worker:$PWD/lemo-worker"
export NODE_PATH="$PWD/lemo-worker/sandbox/node_modules"
export CHROME_BIN=/usr/bin/chromium
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1
export TMPDIR=/dev/shm
out=$(mktemp -d)
pairs=$(mktemp -d)
for feature in classic lemo parallax
do
  python scripts/hyperframes/bench.py "$feature" --output "$out" --blind "$pairs" || exit 1
done
python scripts/hyperframes/bench_pass.py classic --output "$out" --blind "$pairs"
python scripts/hyperframes/bench_repair.py > "$out/classic-repair.jsonl"
python scripts/hyperframes/bench_mux.py "$out" "$pairs" > "$out/mux-reproduction.txt"
python scripts/hyperframes/bench_report.py "$out" "$out/report"
```

Share only the contents of `$pairs` with the reviewer until scores are recorded. The mapping, side-by-side files and performance numbers live in `$out`. Use `--quick` for a single cold smoke trial or `--mode legacy` to check the baseline independently. Pass `--retain-long` to `bench.py` to retain the first 30, 60, 90 and 120 second output per mode locally. The repository carries the short pairs and the hashes and metrics for long trials. The full report requires the complete measurement set. The commands run sequentially for reproducibility. The development runs shared CPU with other fixtures and checks.
