# Classic Motion and HyperFrames

**Recommendation** — Keep Legacy as the default. Hybrid adds a short visual cue on a selected shot and costs an extra encode. The synthetic comparison below establishes frame timing and audio compatibility. The effect is subtle at phone size. There is no evidence here for a general quality or speed improvement.

## What runs

The Classic pipeline on production worker commit `00094d6` has the same `pipeline.py` as this integration's base `65cdb17`. Other worker dependencies differ. Review the full worker diff against its deployment before a staging build.

```text
Reviewed script + art → approved audio and aligned words → Classic Pillow render
  → silent H.264 scene files with Kanit, karaoke, progress, iris and series tag
  → optional approved shot(s) → HyperFrames motion plate + FFmpeg → new file
  → original sequence → stream copy → original voice/SFX/music mix → mux
  → QA and remux → existing thumbnail, archive and delivery
```

* Legacy receives no additional render request, approval field or change to its reservation hash. The feature is off by default. Enabling the flag alone leaves existing jobs on their current path.
* Hybrid requires `HF_CLASSIC_ENABLED=true` on the API and motion-worker, the pinned effect bank, the API's current cost settings, and the explicit selection in an approved Classic creative package. The API chooses one accent from the storyboard for the quote. A source segment is identified by `script[].id`, `storyboard[].seg` and the matching timeline ID.
* Before audio and before the render reservation the worker checks the flag, revision, authorized plan and segment IDs. It uses the existing local `classic-render-v1` compute reservation and includes the exact plan in the request hash. No new provider, model call or speech request is introduced. The Open Source license fee is USD 0 (THB 0). Machine time and storage remain separate. Unreconciled infrastructure costs are unknown.
* Only approved silent picture files enter the worker adapter. The browser captures the trusted effect during the separate build. Classic keeps the existing art validator, Kanit fonts, subtitle shapes and word timing. The worker never supplies artwork code, HTML, a URL or draft text to a browser.
* The post-pass writes a distinct local file and verifies a single H.264 High 1080×1920 30 fps video stream with the original frame count, start and MP4 time base before concatenation. `RENDERING.hyperframes` records the plan, enhanced frame count and post-pass wall time. Ledger wall time includes the whole visual render. Avoid adding the two times together.
* During repeated checkpoint tests FFmpeg 7.1.5 sometimes ended a 120-frame clip at 118 frames with `-shortest`. Classic Hybrid uses the exact timeline mix without this cutoff during both render and QA. It verifies the delivered frame count and rejects audio drift over 50 ms. The offline comparison uses the same fixed-duration mux settings in both arms. Production Legacy retains its earlier mux policy.

## Effect choices

| Opportunity | Current decision |
|---|---|
| Character or object reveal | `focus` adds four temporary framing corners on a centered reveal. Check the corners against long headlines. |
| Chart, counter, map, infographic or comparison | `data` draws a left-side reading guide. Numbers, chart geometry and timing stay in the approved scene. |
| Cinematic introduction | `cinematic` adds warm light and particles. Inspect the title against bright backgrounds. |
| Thai animated type and word highlighting | Preserve the current shaped Kanit raster and karaoke. Browser text would require a second text layout and possible double captions. |
| SVG and character animation | Keep the existing character assets, cue points and procedural motion. |
| Iris, camera and motion blur | Keep original composition. Applying a second camera move or blur to a completed frame would also move or blur the captions. |

A complete browser reimplementation of Classic is unavailable. It would require equivalent artwork, interpolation, font metrics and karaoke support across existing episodes. The staging path is intentionally limited to Legacy and Hybrid.

## Recovery and rollback

`HF_CLASSIC_SOURCES` saves the hash of the script module, timeline, style and series tag plus each source file's SHA-256, frame count and missing-word report. On a same-worker retry it reuses matching local originals. If the scratch directory is lost or a source changes, Classic regenerates local frames from the existing package and aligned timeline. No new source-video upload is required. Completed render checkpoints keep their original silent and final asset keys.

A failed or cancelled overlay cannot silently replace the approved edit with Legacy. Restore the approved version and verified bank before retrying the same job. To roll back new work, stop offering Hybrid on the API, drain or hold existing Hybrid jobs, then turn off the worker flag. Completed render checkpoints can still proceed to QA and delivery. A change of renderer for an unfinished approved job requires fresh owner review. Keep existing jobs, assets, approval records, caches and ledger entries.

## Local verification

Use a machine with worker dependencies, ffmpeg, ffprobe and the built effect bank. From the repository root, run

```sh
HF_TEST_CLASSIC_RENDER=1 python -m unittest discover -v -s worker/tests -p test_hf_classic.py
python worker/tests/hf_classic_fixture.py /tmp/classic-a
python worker/tests/hf_classic_fixture.py /tmp/classic-b --hybrid
```

The first command includes a real local Classic render, local storage, mux and QA. The database, reservation and audio supply are mocked. The two standalone commands create `final.mp4` and `hybrid.mp4` in their respective directories using identical synthetic timing. They bypass the job queue and call no providers. No production output or social publishing is involved.

The 4-second fixture uses the repository's SVG character, two 60-frame scenes, Thai titles and subtitles, a 0.3-second iris beginning at 2 seconds and stereo tone markers at 0.2 and 2 seconds. The selected shot is the second one. Local decoding confirmed 120 frames at 30 fps, matching 4.000-second AAC tracks, identical audio packet hashes and identical first-scene decoded pixels. The second scene changed as intended.

For a separate sensitivity check, each effect was applied to the same second scene. All three output MP4 files passed the existing 14 technical checks with the synthetic markers. Mean FFmpeg SSIM across the 60 frames of that scene is shown below. Higher means more similar to the approved original. A preference score requires separate review.

| Accent | Entire frame | Title crop, 720×200 at (180, 300) | Subtitle band, 1080×500 at (0, 1360) |
|---|---:|---:|---:|
| focus | 0.994046 | 0.993766 | 0.997548 |
| data | 0.994069 | 0.995960 | 0.997912 |
| cinematic | 0.993524 | 0.984864 | 0.997684 |

Frames 0, 5, 14, 35 and 59 of the affected scene retained visible Thai text and the iris transition in this local sample. The comparison covers deterministic test artwork and sync tones only. Real narration, generated art, long titles, in-the-wild mobile playback and the staging delivery path remain release checks. Classic targets 30 fps.
