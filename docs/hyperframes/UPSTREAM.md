# HyperFrames upstream review and capture contract

Checked on 15 December 2026 UTC. See [the production baseline](BEFORE.md) for the three pipelines and their deployed revisions.

**Decision for staging** — build a small set of original, reusable alpha overlays with the local Core browser runtime. Composite them onto selected, already-rendered scene pixels with FFmpeg. Keep Legacy as the default. The evidence supports a narrow Hybrid trial. It does not establish that an end-to-end renderer replacement improves cost, speed or output quality.

## Release, integrity and reproducibility

GitHub’s [latest stable release API](https://api.github.com/repos/heygen-com/hyperframes/releases/latest) reported [v0.10.45](https://github.com/heygen-com/hyperframes/releases/tag/v0.10.45) at 2026-12-15 01:49:01 UTC, with `draft=false` and `prerelease=false`. The tag resolved to [6753b4b86103da676223967f2f6f3c66e74d46e8](https://github.com/heygen-com/hyperframes/commit/6753b4b86103da676223967f2f6f3c66e74d46e8). Its [changelog](https://github.com/heygen-com/hyperframes/blob/v0.10.45/docs/changelog.mdx) adds a timeline-import schema and includes Studio preview scheduling, CLI edit-check and MOV/WebM output fixes. Motion Studio keeps its own timeline, delivery and recovery formats.

| Item | Verified value |
|---|---|
| Runtime | `@hyperframes/core@0.10.45`, export `./runtime` → `dist/hyperframe.runtime.iife.js` |
| [npm tarball](https://registry.npmjs.org/@hyperframes/core/-/core-0.10.45.tgz) | SHA-256 `1e84bcbf82a106a2d80cc4234e213fc41d7a14a8ecb73bc0c8993aa3c39789b5`. SHA-512 integrity is pinned in [runtime.lock.json](../../worker/hyperframes/runtime.lock.json) |
| Extracted IIFE | 859,997 bytes, SHA-256 `df74fc805247ef14597c257309589c5294b409ce62541b3eb5201c6e6eeca893` |
| Extracted Apache license | SHA-256 `4259155fb06f127687ee7b0a8a3682d45132db0f2da26cbc0b7a2d1e796436b8` |
| Builder browser driver | `playwright-core@1.63.0` in [package-lock.json](../../worker/hyperframes/package-lock.json) |
| Probe tools | Node 24.22.1, Chromium 156.0.8078.79, FFmpeg 7.1.5, `hyperframes@0.10.45` CLI. Environment versions are observations. Pin a reviewed builder image digest before canary. |

The [npm SLSA statement](https://registry.npmjs.org/-/npm/v1/attestations/@hyperframes%2fcore@0.10.45) links the published SHA-512 to the same source commit. [install.py](../../worker/hyperframes/install.py) verifies the compressed bytes before extracting the two named files and verifies the script again. Both extracted files were independently hashed. No dependency resolution, npm CLI, upstream package install, registry lookup, HeyGen account or network fetch belongs in the job path.

For the source check, I rebuilt the runtime from that exact Git tag using its [Bun lock](https://github.com/heygen-com/hyperframes/blob/v0.10.45/bun.lock), [build options](https://github.com/heygen-com/hyperframes/blob/v0.10.45/packages/core/src/inline-scripts/hyperframesRuntime.engine.ts) and [final newline](https://github.com/heygen-com/hyperframes/blob/v0.10.45/packages/core/scripts/build-hyperframes-runtime-artifact.ts). A sparse checkout of `packages/core/src` and `packages/parsers/src` suffices. In a temporary parent directory, install the following exact versions with lifecycle scripts disabled and link `node_modules/@hyperframes/parsers` to the checked-out `packages/parsers`. Run the JS inside the checkout.

```sh
npm install --ignore-scripts --save-exact esbuild@0.28.2 @chenglou/pretext@0.0.5 postcss@8.5.28 nanoid@3.3.18 picocolors@1.1.1 source-map-js@1.2.2 acorn@8.17.0 acorn-walk@8.3.5
```

```js
const result = require('esbuild').buildSync({
  entryPoints: ['packages/core/src/runtime/entry.ts'],
  write: false, bundle: true, platform: 'browser', format: 'iife',
  target: ['es2020'], minify: true, legalComments: 'none',
  define: {console: 'globalThis.console'}, metafile: true
})
const script = result.outputFiles[0].text + '\n'
console.log(Buffer.byteLength(script), require('crypto').createHash('sha256').update(script).digest('hex'))
console.log(Object.entries(Object.values(result.metafile.outputs)[0].inputs)
  .filter(([path, info]) => path.includes('node_modules/') && info.bytesInOutput))
```

The reconstructed artifact matched the published length **and SHA-256**. `npm audit --omit=dev` reported zero known advisories in the reconstruction set (34 dependencies including optionals). Separately, a temporary full install of Core with scripts disabled returned zero advisories across 112 dependencies, 63 verified installed package signatures and 35 verified attestations via `npm audit signatures`. Counts are time- and platform-specific. The full tree includes native image tooling and platform-specific libvips dependencies, which is a reason to extract just the verified script. These checks do not establish the safety of authored HTML, codecs or the operating system.

## Which upstream parts to use

| Surface at the pinned tag | Capability | Motion Studio decision |
|---|---|---|
| [Core](https://github.com/heygen-com/hyperframes/blob/v0.10.45/docs/packages/core.mdx) | HTML composition metadata, timing compiler, frame adapters and browser runtime | Load only the verified script in the isolated asset builder. Trusted CSS animates geometry, light and particles. No authored input crosses this boundary. |
| [Engine](https://github.com/heygen-com/hyperframes/blob/v0.10.45/docs/packages/engine.mdx) | Seek and capture frames at explicit times, extract media, encode | Study its timing contract. The current builder uses a local Playwright page and the Core player directly. The standalone Engine expects a separate page contract with `__hf.seek` and `duration`. |
| [Producer](https://github.com/heygen-com/hyperframes/blob/v0.10.45/docs/packages/producer.mdx) | Full compile, browser capture, FFmpeg encode and audio mix in Node | Smoke-tested through the CLI. Keep the existing Thai alignment, narration, score, SFX, captions, transition timing and mux. A second full-film encode and browser per job would need independent measurements. |
| [Player](https://github.com/heygen-com/hyperframes/blob/v0.10.45/docs/packages/player.mdx) | Embed a seekable web component | Continue to preview private finished media in Studio. A player for arbitrary HTML would require a new trust boundary. |
| [CLI](https://github.com/heygen-com/hyperframes/blob/v0.10.45/docs/developers/cli.mdx) and [Lint](https://github.com/heygen-com/hyperframes/blob/v0.10.45/docs/packages/lint.mdx) | Static checks, browser QA, snapshots, preview and render | Local QA on trusted fixtures only. Bind preview locally, keep credentials out, tear it down after use. |
| [SDK](https://github.com/heygen-com/hyperframes/blob/v0.10.45/docs/sdk/quickstart.mdx) | Query, edit, serialize and persist composition HTML | Out of scope for the editor. Keep the existing storyboard, idempotency, approval, checkpoint and asset contracts. |
| [Registry](https://github.com/heygen-com/hyperframes/blob/v0.10.45/registry/registry.json) and [skills](https://github.com/heygen-com/hyperframes/blob/v0.10.45/docs/guides/skills.mdx) | Examples, blocks, components and instructions for authoring with agents | Reference material only. No runtime registry resolution, agent installation, dynamic plugin updates or third-party snippets. |
| [Shader transitions](https://github.com/heygen-com/hyperframes/blob/v0.10.45/docs/packages/shader-transitions.mdx) | Scene textures and fragment-shader transitions driven by GSAP | Local capability probe only. Keep existing transitions. Require a supported compositor, approved assets, license review and seam QA for any future change. |

### Trust boundary and recovery

1. [capture.cjs](../../worker/hyperframes/capture.cjs) accepts one named effect. Its fixed DOM, CSS and composition metadata come from reviewed source. Block browser networking and service workers. Upstream explicitly warns that generator inputs can execute CSS and JavaScript. Linting offers diagnostics, never isolation. Do not pass generated scenes, prompt strings, HTML, fonts, data URIs or URLs to the builder.
2. Build [the plates](../../worker/hyperframes/build.py) without secrets in an isolated environment. Each transparent 540 × 960 overlay has 45 frames at 30 fps. Preserve the runtime, template and file digests in the manifest. Package the reviewed manifest and files together read-only. Treat image provenance and write permissions as part of the trust boundary. A checksum in a writable manifest alone cannot establish provenance.
3. For an approved Hybrid shot, the [adapter](../../worker/motion_worker/hyperframes.py) composites the selected silent plate over already-rendered H.264 video at 1080 × 1920 and 30 fps. The image budget, actor selection, art model and narrative remain upstream of this edit. Lemo HTML stays inside its existing sandbox. The Classic templates and Parallax layers remain authoritative. Reject missing or incompatible artifacts and keep the source available for recovery. Do not retry paid providers to regenerate a local overlay.
4. The 60 fps tick test below only verifies Core timing. It grants no 60 fps worker or native-renderer support. Recheck script hash, template hash, browser build, fonts, FFmpeg build, overlay digests, visual seams and cost before changing this version.

## Credits and licenses

* The [license](https://github.com/heygen-com/hyperframes/blob/v0.10.45/LICENSE) and [FAQ](https://github.com/heygen-com/hyperframes/blob/v0.10.45/docs/faq.mdx) cover the local framework, CLI and skills under Apache-2.0. The OSS license fee is **USD 0 / THB 0** at 34 THB per USD. Local computation, build storage, worker time, encoding and transfer are separate. Unknown rates remain pending. No Pro subscription or HeyGen account is needed for local capture.
* [Avatar generation](https://github.com/heygen-com/hyperframes/blob/v0.10.45/docs/guides/avatar-presenter.mdx) consumes HeyGen plan or API credits according to sign-in. [Hosted rendering](https://github.com/heygen-com/hyperframes/blob/v0.10.45/docs/deploy/cloud.mdx) uploads a project. [Hosted connectors](https://github.com/heygen-com/hyperframes/blob/v0.10.45/docs/guides/mcp.mdx), HeyGen voice, music, image and video features have separate plan, entitlement or usage rules. Exclude all of these, including any included trial quota. No hosted feature or paid AI call was used for this audit.
* [Audio choices](https://github.com/heygen-com/hyperframes/blob/v0.10.45/docs/guides/voice-and-audio.mdx) include local assets, local synthesis and transcription. Each model, language pack and recording needs separate clearance. No new voices, music, fonts, images or sound libraries ship with the plates. Thai text stays in the existing pipeline using [Kanit under OFL-1.1](../../worker/fonts/OFL-Kanit.txt). Preserve [Lemo private-film conditions](../lemo/LICENSING-SCOPE.md) and [Parallax notices](../../lemo-worker/lemo_worker/parallax/LICENSE.maobao-ai).
* The Core tarball ships an Apache `LICENSE` even though the package manifest omits its SPDX field. Keep that file and the embedded dependency notices below with redistributed runtime copies. Keep attribution and mark modifications where required. Playwright Core is Apache-2.0, with its own `LICENSE` and `NOTICE`. Chromium, FFmpeg, codecs and system fonts retain their individual terms. Keep OS package notices and review any redistribution of a builder image or binary separately.
* [GSAP standard terms](https://gsap.com/standard-license/) include restrictions for visual animation builders. The isolated GSAP probe tested developer-authored code only. No GSAP or GSAP-based registry code ships in this integration.

### Registry screening

I read all **456** entries at catalog revision `c7135c14ef25e7d5f1be39c15ffcf730e4bd7a4488ac01d59b9ecda894b09dcb`, including 8 examples, 210 blocks and 238 components. All listed `registry-item.json` manifests resolved. A static scan across each item’s declared HTML files (473 files total) counted a match once per item. 438 items contained a script tag, 332 referenced an HTTP(S) script, 412 mentioned GSAP, 140 mentioned canvas, 70 referenced Google Fonts hosts and 83 matched shader or GPU terms. Counts overlap. Static matches identify review needs and do not establish actual execution, licensing clearance or vulnerabilities.

40 manifests declared a license field. 36 declared Apache-2.0 AND MIT and one each declared Apache-2.0, OFL-1.1, MIT AND OFL-1.1 and MIT. 416 omitted the field. An absent field alone cannot determine rights to embedded assets. The screening admitted **zero** registry items to the build.

[Upstream credits](https://github.com/heygen-com/hyperframes/blob/v0.10.45/CREDITS.md) leave the origins of six texture assets in `canopy-part-title`, `glass-shard-title` and `frost-sequence-camera-orbit` to be confirmed. Keep those excluded. A map in `north-korea-locked-down` requires visible OpenStreetMap and CARTO credits. Three.js, Clipper, GSAP, embedded fonts and HDR files carry their own conditions. The separate Studio metadata reader uses MPL-2.0 code and the optional Parakeet model has CC BY 4.0 attribution obligations. None is an input to this build.

| Candidate family | Examples reviewed | Gate |
|---|---|---|
| Typography and captions | `kinetic-type-swap`, `caption-highlight`, `lt-clean-bar` | Preserve Thai cluster shaping, caption timing, source font rights and legibility. |
| Charts, counters and infographics | `animated-bar-chart`, `bar-chart-race`, `count-up` | Require evidence-backed values. The original `data` cue only guides the eye. |
| Camera, depth and transitions | `camera-rig-depth-stack`, `parallax-device-dive`, `transitions-3d` | Preserve approved alpha layers and current scene joins. Verify every external script before adoption. |
| Particles, weather, overlays and light | `confetti`, `grain-overlay`, `godrays` | The `godrays` manifest lists WebGPU and separate shader notices. Use the original CSS light and dust cue for the trial. |
| Character and motion blur | `lottie-character-walk`, `motion-blur` | Additional mascot, Lottie or GSAP behavior would require identity, performance and license review. Core has its own optional blur. |

## Local probes and outcomes

All composition inputs for these tests were fixed developer fixtures. During this audit the CLI reported that Chrome could not start with its sandbox on this host and automatically used unsandboxed Chrome. The tests ran with a temporary home, no provider credentials, telemetry and updates disabled, and the preinstalled Chromium. This host therefore cannot certify the browser sandbox. Require an isolated, sandbox-enabled release builder. Never run these commands on model-authored or user-supplied projects.

### Core and graphics

* HTML/CSS test. Install the pinned script into the local Playwright test page after setting static markup. Await `window.__playerReady`, check `typeof window.__player.renderSeek === 'function'` and the expected `getDuration()`. For the CSS-only composition `window.__hf.seek` was undefined. Use `window.__player.renderSeek(frame / fps, {exact: true})`. The `data-no-timeline` root attribute is required for this CLI fixture. Omitting it generated `missing_timeline_registry` and `missing_data_no_timeline`, even though snapshot still wrote files. Treat checks and frame capture as separate gates.
* The CSS and [paused GSAP](https://github.com/heygen-com/hyperframes/blob/v0.10.45/docs/guides/gsap-animation.mdx) 3.15.0 test pages each moved a 24 px white square 300 px in 0.25 s. Seeking `[0, 1/60, 0.1, 0.2, 0.1, 0]` produced x positions `[0, 20, 120, 240, 120, 0]`. PNG digests matched on repeated timestamps across both pages. The Playwright request interceptor and page-error collector observed zero requests and zero errors.
* [Motion blur](https://github.com/heygen-com/hyperframes/blob/v0.10.45/docs/guides/motion-blur.mdx) is opt-in. With `data-motion-blur="on" data-motion-blur-tier="filter"` the measured non-background horizontal bounds at 0.1 s changed from [120,144) to [107,157), with a repeatable PNG after a reverse seek. Filter blur is feasible for this isolated fast mover. It does not establish blur quality on rotating objects, glyphs or real shots. Exclude captions and measure capture cost before use.
* Canvas 2D, WebGL and WebGL2 contexts were available on the local test page. The pinned `@hyperframes/shader-transitions@0.10.45` global build exposed 14 shader names. Both `isHtmlInCanvasCaptureSupported()` and `isPageSideCompositingSupported()` returned false. [Native HTML-in-canvas capture](https://github.com/heygen-com/hyperframes/blob/v0.10.45/docs/guides/html-in-canvas.mdx) and capture-tier blur remain unverified. GPU context availability alone cannot qualify shader transitions.

### CLI preflight and video

Checked `--help` for each command against the installed CLI, then ran it from an isolated scratch directory. `hf` below is the local binary, invoked with a minimal environment. The CLI is a QA tool and stays out of the install and production path. For exact repetition, create a temporary home and use the generated fixture in that directory.

```sh
# Run in a disposable shell.
export TMPDIR="$(mktemp -d)"
export HOME="$TMPDIR" npm_config_cache="$TMPDIR/cache"
cd "$TMPDIR"
npm install --ignore-scripts --no-fund --no-audit --save-exact hyperframes@0.10.45
hf(){ env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" CI=1 DO_NOT_TRACK=1 HF_NO_BROWSER=1 HF_CLI_TELEMETRY_DISABLED=1 HYPERFRAMES_NO_TELEMETRY=1 HYPERFRAMES_NO_UPDATE_CHECK=1 HYPERFRAMES_BROWSER_PATH=/usr/bin/chromium node node_modules/hyperframes/bin/hyperframes.mjs "$@"; }
mkdir -p fixture
cat >fixture/index.html <<'HTML'
<!doctype html>
<html lang="th">
<head>
<meta charset="utf-8">
<title>Motion Studio</title>
<style>
html, body { margin: 0; font-family: sans-serif; }
main { position: relative; width: 360px; height: 640px; background: #112244; color: #fff; overflow: hidden; }
#mark { position: absolute; top: 262px; left: 65px; width: 190px; font-size: 32px; text-align: center; animation: glide 3s ease-in-out both; }
@keyframes glide { 0% {transform:translateX(0)} 100% {transform:translateX(40px)} }
</style>
</head>
<body>
<main data-no-timeline id="main" data-composition-id="main" data-width="360" data-height="640" data-duration="3" data-start="0">
<div id="mark" class="clip" data-track-index="0" data-start="0" data-duration="3">Motion Studio</div>
</main>
</body>
</html>
HTML
hf --version
hf lint fixture --json
hf check fixture --at 0,1.5,2.9 --at-transitions --no-cache --no-browser-gpu --json
hf snapshot fixture --at 0,1.5,2.9 --no-browser-gpu --json
hf preview fixture --foreground --no-open --no-browser-gpu --port=42751
```

* Version 0.10.45. Lint returned zero findings. Non-strict check returned `ok=true` and `browserSkipped=false`. Layout, runtime and contrast had zero errors or warnings. Contrast passed 3/3, craft sampled 24 points. The separate motion pass reported disabled, and no transition boundaries were detected in this fixture. It does not validate seams in completed films.
* Snapshot wrote three distinct PNGs (SHA-256 prefixes `9ff888d470d7`, `0c9f1d835ef2`, `de19e66a0b03`) and a contact sheet. Preview returned HTTP 200 on loopback and was stopped. No external preview or Studio authentication was needed.
* Separately extracted the exact static HTML for `focus`, `data` and `cinematic` from `capture.cjs` SHA-256 `afc81574a14866a473c69560157459169b196022ed9ee0dc1adcc5a63df2a69a`. Each passed `lint` with zero findings. Each passed the same non-strict `check` at 0.2, 0.7 and 1.4 s. All three reported the expected `first_frame_empty` warning and `audio_none` info for a silent plate fading in from transparency. The cinematic plate had 10 additional layout infos, including drifting particles exiting their clipping container. These are transparent overlays. Any empty frame or missing required audio in the **final** film needs independent investigation.
* For a separate audio test, add `<link rel="icon" href="data:,">` in the head and `<audio id="tone" class="clip" src="tone.wav" data-start="0" data-duration="3" data-track-index="1" data-volume="0.35"></audio>` inside the main element before running the following commands. An initial non-blocking 404 on the version without an icon disappeared on this repeat.

```sh
ffmpeg -v error -f lavfi -i sine=frequency=440:duration=3 -ar 48000 -ac 1 fixture/tone.wav
hf lint fixture --json
hf render fixture --fps 30 --quality standard --workers 1 --no-browser-gpu --no-best-effort --output "$TMPDIR/film.mp4"
ffprobe -v error -show_entries stream=codec_name,codec_type,duration,nb_frames,width,height,sample_rate -of json "$TMPDIR/film.mp4"
ffmpeg -i "$TMPDIR/film.mp4" -filter:a volumedetect -f null -
```

Both exports decoded with 90 H.264 frames at 360 × 640, 3.000 s video and 3.000 s of 48 kHz AAC. Mean volume was −30.2 dB, peak −27.1 dB. This is a local browser-to-MP4 and audio smoke test. Thai voice quality, production narration sync and real model-generated assets require separate review. No visual quality or cost comparison may be inferred from this fixture.

## Third-party notices in the verified IIFE

The upstream build removes legal comments. The esbuild output metadata identified the following embedded dependencies, including an 18-byte source-map shim. These package notices accompany the Apache license extracted by the builder.

### @chenglou/pretext 0.0.5

```text
MIT License

Copyright (c) 2026 Pretext contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### postcss 8.5.28

```text
The MIT License (MIT)

Copyright 2013 Andrey Sitnik <andrey@sitnik.es>

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

### picocolors 1.1.1

```text
ISC License

Copyright (c) 2021-2024 Oleksii Raspopov, Kostiantyn Denysov, Anton Verinov

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

### nanoid 3.3.18

```text
The MIT License (MIT)

Copyright 2017 Andrey Sitnik <andrey@sitnik.ru>

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

### source-map-js 1.2.2

```text
Copyright (c) 2009-2011, Mozilla Foundation and contributors
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

* Redistributions of source code must retain the above copyright notice, this
  list of conditions and the following disclaimer.

* Redistributions in binary form must reproduce the above copyright notice,
  this list of conditions and the following disclaimer in the documentation
  and/or other materials provided with the distribution.

* Neither the names of the Mozilla Foundation nor the names of project
  contributors may be used to endorse or promote products derived from this
  software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## Final capture repeatability check

The CLI layout checks above used the earlier capture revision. When repeating clean browser builds, the light and data overlays each produced a different movie digest at least once despite passing the frame-count test. The original light shaft used a pseudo-element. The final [capture script](../../worker/hyperframes/capture.cjs) uses a DOM layer. It requests a single raster thread, avoids threaded animation, asserts every live animation is paused on the exact Core sample time and lets the compositor present before capture. The specific source of the earlier browser variation was not independently isolated.

The final template SHA-256 is `ac753818aac56e30afe0c88d5f6c3b079fc2489043da0490ebf45074e94a82d3`. Five repeat captures of each effect with the timing guard matched the bank used in the blind tests. Two further complete builds with the final template and lockfiles passed [verification](../../worker/hyperframes/verify.py) and matched all three digests byte-for-byte. Each 60-frame verification checks moving frames, a clear tail and three distinct outputs. Build and runtime both enforce the following output pins.

| Transparent MOV | SHA-256 |
|---|---|
| focus | `60ffce4e77ad65e4499ca70227a268cb3a9f03edfa1da526580413859bb9a747` |
| data | `5084301c34eae8615d28c217a97afebb1a78c7b8f6ffe1b1bb8a47e2cdc66823` |
| cinematic | `d3183b2eed7e65e2aa64ab214e3de81c4d681ec9f3c09220679b9be83248f331` |

System Chromium, graphics and FFmpeg versions can change encoded bytes. Keep the verified artifact and check the signed build context before release. See [staging steps](STAGING.md).
