# HyperFrames in Motion Studio

**ข้อเสนอสำหรับเจ้าของระบบ** ให้คง Legacy เป็นค่าเริ่มต้นทั้งสามโหมด และจำกัด Hybrid ไว้ในสภาพแวดล้อมทดสอบ ผลที่เห็นชัดที่สุดคือแสงช่วยเสริมมิติให้ช็อตเปิดของ Parallax ในคลิปตัวอย่างหนึ่งเรื่อง ค่าเครื่องเพิ่มทุกโหมด จึงยังไม่มีเหตุผลเพียงพอให้เปลี่ยนตัวเรนเดอร์หลัก

[Production baseline](BEFORE.md) · [Upstream and licenses](UPSTREAM.md) · [Independent QA](QA.md) · [Security](SECURITY.md) · [Test log](TESTS.md) · [Release and rollback](STAGING.md)

## Watch and compare

[Side-by-side frames](qa/comparison.jpg) · [Benchmark methods and costs](PERFORMANCE.md) · [All medians, ranges and charts](perf/TABLES.md) · [Raw data](perf/measurements.jsonl)

| Feature and evidence | Blind score, Legacy → Hybrid | CPU | Wall time | Illustrative cost, USD → USD | THB → THB | Decision |
|---|---|---:|---:|---|---|---|
| [Classic](CLASSIC.md) · [4 s video](perf/classic-AB.mp4) | 33 → 32 /45 (−3.0%) | +45.5% | +58.7% | 0.0001265 → 0.0001581 | 0.00430 → 0.00537 | Legacy. The corners compete with the heading. |
| [Lemo](LEMO.md) · [4.53 s video](perf/lemo-AB.mp4) | 33 → 33 /45 | +3.8% | +7.6% | 0.0002708 → 0.0002828 | 0.00921 → 0.00962 | Legacy. A fixed trace cannot follow every chart. |
| [Parallax](PARALLAX.md) · [5 s video](perf/parallax-AB.mp4) | 30 → 31 /35 (+3.3%) | +18.6% | −10.5% | 0.0003671 → 0.0004186 | 0.01248 → 0.01423 | Legacy. Consider a deliberate light cue on a reveal after reviewing the face. |

Classic and Lemo show Legacy on the left. Parallax shows Hybrid on the left. Each row is one synthetic story with matching audio and inputs. One independent agent froze scores before unblinding. The percentages describe the change in rubric points. CPU and elapsed time use three local trials per path on a busy host. The Parallax timing distributions overlap. These measurements cannot establish a speedup or real AI image quality. Cost is a scenario for local CPU, RAM, one delivery and a month of storage at 34 THB/USD. The increase was 24.9%, 4.4% and 14.0%, respectively. Actual invoices and total production cost remain unknown.

![Selected frames from the three short pairs](qa/comparison.jpg)

## Architecture and trust boundary

```text
Isolated builder, no account or input assets
  lockfiles → verify archive + runtime → fixed HTML/CSS → Core 0.10.45
            → exact seeks → 45 transparent frames → immutable MOV bank

Studio → existing storyboard with optional scene cue → server estimate
       → owner approval + revision + cost → existing queue and ledger
              ↓ media preflight, matching policy and package
       ┌ Classic → Pillow with Thai text
       ├ Lemo → existing private scene sandbox
       └ Parallax → existing image and layer generation → camera
              ↓ silent H.264 at 1080×1920, 30 fps
    Legacy → original scene            Hybrid → approved shot + plate → verified derivative
              ↓ original joins, captions where applicable, soundtrack and checks
       existing private storage, delivery, Ready and cost report
```

* [Studio plan and receipt](../../api/src/hyperframes.ts) carry the exact feature, version, storyboard and shot IDs, effect, reason, transition, duration cap, dimensions, fps, owner of captions, timing and audio, runtime and capture digests. The caller supplies the verified local path and frame count from the existing timeline. Progress and stop checks stay with the worker. Signed estimates never enter the paid image or voice key.
* [Shared media adapter](../../worker/motion_worker/hyperframes.py) checks the flag, authorization, budget, allowlist, pinned bytes, input and output. A two-thread FFmpeg pass uses a restricted environment, a distinct temporary destination, an atomic replacement and the original frame count. A changed recipe invalidates old approval. Missing files, a mismatched plan or an unavailable worker stop the job. An enhancement cannot trigger a new upstream generation by itself.
* [Classic](../../worker/motion_worker/hf_classic.py) saves the rendered inputs for the same job. [Lemo](../../lemo-worker/lemo_worker/hf_lemo.py) checks the original scene objects and reuses the dedicated local composition reservation. [Parallax](../../lemo-worker/lemo_worker/parallax/production.py) retains the full source and checks five cached files before restoring a shot. A camera-only revision keeps provider keys. A completed local pass has a distinct checkpoint. Editing into another job carries that estimate into the cumulative cap once. A restored derivative adds no new local estimate.
* No registry component, uploaded HTML, AI scene program, external shader, third-party font or model request enters the builder. The direct Core browser and CLI paths are offline experiments in [Upstream](UPSTREAM.md), [Lemo](LEMO.md) and [Parallax](PARALLAX.md). Direct backward seek needs a Canvas reset and replay. Native Parallax also loses visual fidelity and uses more memory. No native or automatic renderer is offered to users.

## Shared effect decisions

One optional cue uses the existing model call. The instruction asks for narrative purpose, visual complexity, emotion, camera, speech and sound cues, continuity, available assets, platform and cost. An eligible cue targets one existing scene, for at most 45 frames. If a valid hint is absent, the quote explains the deterministic reveal, hook or first-shot choice. A dust, ray or fog shot suggests cinematic light. Review the actual reason and price before committing. The model cannot turn on a renderer or buy assets. The Parallax board retains control of 3–4 standard, 5–6 cinematic or motivated 7–12 plane hero compositions, subject to budget and QA.

| Area | Decision |
|---|---|
| Typography, captions, karaoke and emphasis | Keep Thai shaping, layouts and timing in Studio. The `focus` overlay draws short corner marks around the subject area. |
| Infographics, charts, counters, maps, SVG and data animation | `data` draws a left-margin guide. Existing content provides every value, label and path. |
| Lighting, particles, weather and cinematic overlays | `cinematic` animates light and drifting specks. Parallax retains its depth-dependent weather and occlusion. |
| Camera, character animation, 3D and Parallax | Keep the existing seed, motion plan, masks, camera and layer fidelity. Inspect the [4–12 plane study](PARALLAX.md). |
| Transitions, motion blur and shaders | Keep approved joins and frame counts. GPU support, shader rights and temporal sampling remain outside this release. |

[99 style probes](lemo/styles.webp) · [15 category comparisons](lemo/categories.webp) · [Style measurements](lemo/styles.json) · [Clock study](lemo/clock.json)

## Product and billing

Desktop and phone use the existing create, review and job screens. Advanced renderer settings appear only where enabled. Legacy stays selected, including on engine changes. [Desktop selection](ui/desktop-create.webp) · [Desktop price](ui/desktop-quote.webp) · [Phone selection](ui/iphone-create.webp) · [Phone price](ui/iphone-quote.webp).

The owner sees the selected shot, effect, reason, release, price basis and status. The existing cost report separates planning and research, model work, pictures and layers, voice, music, SFX, compute, storage and repair receipts where available. The OSS fee is USD 0. Infrastructure is estimated separately. Missing information remains pending and partial totals include only known lines. A missing, invalid or expired Hybrid estimate blocks submission. Quote changes require fresh review. Existing approved jobs retain their snapshot. There is no automatic fallback, release, publishing step or provider change in this review.
