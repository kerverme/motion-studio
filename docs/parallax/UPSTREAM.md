# Perspective renderer and upstream audit

Reviewed on 2026-12-14 for the Motion Studio Parallax worker.

## Provenance

- [maobao-ai/banana3-25d-parallax](https://github.com/maobao-ai/banana3-25d-parallax/tree/1d1703239fdd2c8043165a8511d57bc57abcf0e8), commit `1d1703239fdd2c8043165a8511d57bc57abcf0e8`
- The original `scripts/render_25d_parallax.py` has SHA-256 `ba1c9ec39239b2e90b8f8727d17779fcf40503daf618cc43c1e4696b299e1cb5`.
- [MIT license and copyright](../../lemo-worker/lemo_worker/parallax/LICENSE.maobao-ai) copied verbatim from this revision. The renderer adapts the upstream X/Y rotations and camera-space perspective projection. No third-party artwork is bundled.

The engineering checkout was cloned separately. The release uses only the reviewed local adaptation. The upstream repository, Antigravity and a remote agent session have no role in the deployed rendering path.

## Boundary review

| Inspected files | Findings and decision |
| --- | --- |
| Both READMEs, SKILL.md and references/prompting-and-depth-guide.md | The workflow performs depth analysis and decomposition through an agent tool. The repository itself contains no Google image API client. The notes about far-to-near planes, coverage, inpainting and pixel lock inform the workflow. Its 60 fps loop and three simultaneous image calls are examples. They confer no API entitlement. |
| requirements.txt | Unbounded lower constraints on Pillow, NumPy and GUI OpenCV. Use a separate set of Linux wheels pinned for the existing Lemo container. |
| scripts/init_task.py | CLI paths include an unchecked timestamp and base directory. Automatic cropping can shift alignment. Excluded this script. All layers must match the source canvas. |
| scripts/verify_layers.py | The order argument controls file reads and the verifier rescales mismatched canvases. Warnings allow a transparent plate or an empty subject to escape meaningful checks. Reimplemented the checks on registered files. |
| scripts/render_25d_parallax.py | Uses a subprocess argument array, no shell. Its JSON can select paths and encoding parameters. Inputs can allocate arbitrary-sized arrays. Its stderr pipe can stall if left undrained, and independent RGB and alpha filtering can reveal matte edges. Reused only the projection math and replaced the surrounding I/O, resource policy and compositing. |
| Network and executable code | The three upstream scripts contained no network clients or dynamic code execution. FFmpeg is the only child executable in the upstream renderer. The new renderer also uses fixed FFmpeg arguments and streams raw frames without network input. |

## Upstream fixture verification

All three reviewed upstream scripts ran locally with a synthetic four-plane drawing and no provider credentials. The original initializer cropped a flat-color 180×320 design to 123×193 even though the edges were part of the intended plate. The upstream alpha verifier passed the original 180×320 planes in this mismatched workspace. This is why the new renderer checks every layer against the main canvas and skips automatic cropping. The upstream encoder produced a silent 180×320 H.264 file, confirmed by ffprobe at 60 fps and 60 frames.

A separate projection comparison evaluated four depths, 13 camera presets and nine points in time using the pin above. With equal focal length, normalized positions and unit zoom, and no added object motion, all 468 projections agreed at the corners and center to within 0.001 pixel. The worst absolute coordinate difference was 0.000124 pixel rounded up. This comparison covers the camera transform before the new common overscan crop.

## Rendering and QA

The camera uses focal length proportional to the output width. Each plane starts at the requested Z divided by the nearest depth, then gets its own bounded anchor motion. The camera transform projects all four corners. Every frame contributes to the same overscan factor computed from the enclosing half-planes, including a two-pixel margin. An unsafe projection or a required zoom above 1.5 fails before encoding. Keeping one crop throughout the shot prevents unwanted zoom pulses.

Thirty or sixty frames per second come from the timeline caller. A scene can run for up to 60 seconds. A shot has 3–12 registered planes, a fully opaque plate, and transparent midground and foreground images. The caller owns the private paths. Scene metadata cannot set filenames. PNG reads reject traversal components, symlink leaves and nonregular files, check file length and chunk CRCs, and discard ancillary metadata before OpenCV decode. The decoder accepts nonanimated 8-bit RGB or RGBA, at most 24 MiB per image, 3,072 pixels on either axis and 5 megapixels. Portrait ratio tolerance is 3%. Canvas mismatches, alpha failures, exact duplicate planes and invalid depth order stop the scene.

The composite uses premultiplied colors before resizing, filtering and projection. QA records SHA-256, bounds, coverage, a same-size reference composite and mismatch metrics. Fail thresholds are provisional engineering limits for fixture testing. Average absolute channel error over 25/255, more than 12% of pixels differing by over 72 in any channel, or more than 45% severe errors in one visible region will block rendering. A composite failure names the visible layer holding most of the severe pixels (`most in l3 62%`; `l1` means a wrong plate or source content no cutout covers) and publishes the failed composite as a review asset marked `failed`, so the owner can compare it with the main image and price a repair of that layer. Resuming with the same layers re-runs this free check and fails the same way. Edge strips, suspiciously exact foreground duplicates in the inpainted plate, hard mattes and possible halos are review warnings. Human review still needs to judge style, facial identity, anatomy, shadows, occlusion, missing objects, fine halos and the plausibility of inpainting. These checks cannot recover hidden 3D geometry.

The encoder receives one BGR frame at a time. OpenCV uses one thread and x264 uses two threads. Only transforms for the scene, source planes, bounded effects buffers and working frames stay in memory. The worker writes the first, middle and last frame and an RGBA foreground for transitions. A 20-minute per-encoder watchdog, private temporary output directory and atomic MP4 replacement guard incomplete encodes. The worker must discard the temporary job directory after preserving durable checkpoints.

## Isolated dependency review

The original standalone worker dependencies remain unchanged. A direct-pin scan of those requirements plus OpenCV reported 90 advisory entries across five packages. Counts include aliases and do not establish exploitability. The Lemo image now uses [its own requirements](../../lemo-worker/requirements.txt), including transitive dependencies and headless OpenCV. It no longer installs reverse-only cryptography or jsonschema dependencies. The revised set upgrades Pillow, Requests, CairoSVG and FontTools. In the local Python 3.12 environment, pip-audit 2.10.1 using the PyPI advisory service found zero known advisories across all 28 revised Python pins. The audit does not cover operating system packages or native libraries bundled with wheels. Scan the built container before enabling production. Existing pins in other services require a separate maintenance review.

Run from the repository root in an isolated environment with FFmpeg and ffprobe on PATH.

```sh
python3.12 -m venv /tmp/parallax-worker
/tmp/parallax-worker/bin/python -m pip install --only-binary=:all: -r lemo-worker/requirements.txt
pip-audit --no-deps --disable-pip -r lemo-worker/requirements.txt
PYTHONPATH=lemo-worker:worker /tmp/parallax-worker/bin/python -m unittest discover -s lemo-worker/tests -p test_parallax_renderer.py -v
```

The renderer suite covers real H.264 footage with 756×1344 and 1530×2720 inputs, 1080×1920 output, 3–6 and 12 planes, 30 and 60 fps, foreground files, all camera and effect presets, depth-dependent displacement, hidden-color contamination, failures and seeded repeatability. Separate tests for 58 pre-existing Lemo cases passed against the isolated environment and disposable PostgreSQL databases. The cancelled-job test used the same TS server via `node --no-opt --import tsx` because its default launcher could not create a local Unix socket. An existing warning about an unclosed timeline JSON handle remains outside the new renderer. The local checks do not attest a Railway build, resource quota or provider-generated asset quality.
