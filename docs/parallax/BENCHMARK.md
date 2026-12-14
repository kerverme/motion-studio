# Offline Parallax media bench

## Scope and controls

All work ran in an isolated Linux workspace on 14 December 2026. A service read showed a two-core limit and about 4 GB configured memory for the existing Lemo worker. Each benchmark process and its FFmpeg children inherited a two-CPU affinity mask. Other tests were running on this machine. There was no isolated 4 GB memory cgroup. These observations are single runs and cannot establish Railway throughput, cold-start time, provider latency or production queue wait.

The illustrated story **ดวงดาวในแม่น้ำ** uses original paper-cut shapes drawn with Pillow. Near reeds, boats, distant buildings, birds, mountains and a sky plate are grouped into three to six registered planes. The synthetic score, water texture and chime use local PCM synthesis. Thai speech comes from the offline experimental eSpeak NG Thai voice. Word events from this voice are interpolated into character times. Deliberate five-second fixture slots include recorded silence. The worker uses the supplied recorded boundaries to build the timeline. A separate unit suite covers varying durations. No ElevenLabs, Gemini, other generation service, cloud storage, upload or social publication is involved.

The media exercise starts with synthetic source assets. It runs actual PNG checks and composite comparison, perspective projections, per-scene H.264 encoding, native Kanit captions, four-track mixing, cuts, transition effects and the final worker QA. It bypasses the planner, paid ledger and dispatcher. Do not use it to decide provider image quality, character fidelity, Thai speech quality, usage pricing or release approval.

## Timing method

Python 3.12.16, NumPy 2.1.3, OpenCV headless 4.14.0.94, Pillow 13.0.0, PyThaiNLP 5.0.4 and FFmpeg 7.1.6. The 1K assets have 756 × 1344 pixels and 2K assets have 1530 × 2720. All results below use 1080 × 1920 H.264 output. The final clips include 44.1 kHz AAC stereo.

Wall time begins after importing media modules and ends after final QA. It includes local image and speech synthesis. The render column measures only the worker scene renders. The finish column includes mixing, joining, final encoding and QA. CPU time includes subprocesses. Sampled RSS sums resident bytes of the parent and visible children, potentially counting shared pages more than once. The scratch column is the maximum observed sum of workspace file lengths. Both are sampled every 250 ms and may miss short peaks. Source bytes count each main PNG plus its planes before compression into an archive. They exclude cloud copies, intermediate clips and retries. The synthetic art compresses more easily than photorealistic images.

## Story runs

| Seconds | Source | FPS | Scenes / planes | Wall s | Render s | Finish s | CPU s | RSS MiB | Scratch MiB | PNG MiB | MP4 MiB |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 | 2K | 30 | 6 / 25 | 130.2 | 77.0 | 35.1 | 168.6 | 498.3 | 55.9 | 11.6 | 7.0 |
| 60 | 1K | 30 | 12 / 50 | 218.7 | 143.6 | 63.4 | 306.4 | 492.3 | 98.3 | 10.0 | 13.6 |
| 120 | 2K | 30 | 24 / 100 | 443.6 | 264.0 | 120.4 | 619.1 | 506.3 | 215.9 | 46.2 | 26.6 |
| 30 | 2K | 60 | 6 / 25 | 211.9 | 138.7 | 54.6 | 268.3 | 502.7 | 57.8 | 11.6 | 8.0 |

## Encoded-file checks

| Seconds | FPS | Frames | Thai SRT cues | Video / audio s | LUFS | True peak dBTP | Voice margin dB | Maximum composite MAE |
| ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| 30 | 30 | 900 | 11 | 30.000 / 30.000 | -14.76 | -1.98 | 11.08 | 0.006 |
| 60 | 30 | 1800 | 22 | 60.000 / 60.000 | -14.73 | -1.99 | 10.63 | 0.011 |
| 120 | 30 | 3600 | 41 | 120.000 / 120.000 | -14.65 | -1.86 | 10.29 | 0.007 |
| 30 | 60 | 1800 | 11 | 30.000 / 30.000 | -14.76 | -1.98 | 11.08 | 0.006 |

The checks above verify every video presentation timestamp against the frame cadence and require non-overlapping Thai caption intervals. The worker also checks audio onset in each scene, no 2.5-second digital silence and no 100 ms black interval. A manual contact-sheet check sampled the boat, caption placement and changes in foreground position. A montage cannot establish smooth playback under every combination of camera and transition.

The 30 and 60 second clips at 30 fps were rerun after native overlay support landed. The 120 second clip and 60 fps stress test used the earlier build during development, before final caption and renderer checks. These larger jobs are capacity measurements. Re-run the exact release build inside a staging service before turning on the 60 fps flag.

| Seconds | FPS | MP4 SHA-256 |
| ---: | ---: | --- |
| 30 | 30 | `0052885d007ae7256e9a93a773106ab0b5a2c33630a77e09500bd092e1dcab9f` |
| 60 | 30 | `961ba124404c454c828ccc8b98764476abfe76829c7f5f46e8f489bd683e2693` |
| 120 | 30 | `74edd531d3871d0213d264178d8c20cb14bea7c282e6a0c7fcb06e2d82d2c1f9` |
| 30 | 60 | `0f5afae9a24fca70332c973b848b646320e3499008d4e0dd41c67ea0cf4c8fb6` |

## One-second control matrix

Each row uses the same camera push, sky and river motif. Validation time excludes local synthesis. Render includes FFmpeg startup, one second of motion and three sample PNGs plus the foreground. These short runs overstate per-second costs for longer shots. Variation under concurrent local load can dominate small differences.

| Source | Layers | FPS | Validate s | Render s | CPU s | RSS MiB | Scratch MiB | Main and planes KiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1K | 3 | 30 | 0.147 | 3.420 | 5.52 | 122.4 | 3.1 | 766.1 |
| 1K | 3 | 60 | 0.573 | 4.008 | 7.08 | 147.2 | 2.5 | 766.1 |
| 1K | 4 | 30 | 0.325 | 3.102 | 4.45 | 147.2 | 3.1 | 809.9 |
| 1K | 4 | 60 | 0.224 | 4.295 | 6.50 | 147.2 | 3.1 | 809.9 |
| 1K | 6 | 30 | 0.148 | 2.891 | 4.59 | 147.2 | 3.2 | 867.2 |
| 1K | 6 | 60 | 0.136 | 5.025 | 6.92 | 147.2 | 3.2 | 867.2 |
| 2K | 3 | 30 | 0.376 | 2.428 | 5.62 | 253.1 | 4.1 | 1750.1 |
| 2K | 3 | 60 | 0.737 | 3.894 | 7.83 | 253.3 | 4.1 | 1750.1 |
| 2K | 4 | 30 | 0.428 | 2.645 | 5.92 | 271.4 | 4.0 | 1872.5 |
| 2K | 4 | 60 | 0.434 | 4.787 | 8.67 | 271.4 | 4.3 | 1872.5 |
| 2K | 6 | 30 | 0.544 | 2.934 | 6.24 | 270.9 | 4.4 | 2053.1 |
| 2K | 6 | 60 | 0.589 | 5.467 | 9.56 | 264.7 | 4.4 | 2053.1 |

## Operational recommendation

Keep one worker render slot, one sequential image request and 30 fps for first trials. The 60 fps sample is a stress check only. The local runs do not measure service contention with existing Lemo jobs. Verify sufficient free space for staging images, the source archive, generated audio, video and uploads at the intended duration. Monitor actual queue latency, rate limits and memory in staging before increasing concurrency. Queue latency, real provider output sizes and Railway load under production traffic remain **NOT TESTED** by this bench.

## Reproduce in a separate test environment

Use the Linux worker build prerequisites, FFmpeg with libass, local fonts and a dedicated Python 3.12 environment. Install the eSpeak NG wrapper only in the test environment. Choose any two available logical CPUs. The commands write to separate temporary subfolders. Add `--keep` to preserve scene PNGs, rendered clips and transition samples.

```sh
python -m pip install -r lemo-worker/requirements.txt espeakng-loader==0.2.4
export PYTHONPATH=lemo-worker:worker
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
out=$(mktemp -d)
taskset -c 0,1 python lemo-worker/tests/parallax_benchmark.py --output "$out"
taskset -c 0,1 python lemo-worker/tests/parallax_fixture.py --output "$out" --duration 30 --resolution 2K
taskset -c 0,1 python lemo-worker/tests/parallax_fixture.py --output "$out" --duration 60 --resolution 1K
taskset -c 0,1 python lemo-worker/tests/parallax_fixture.py --output "$out" --duration 120 --resolution 2K
taskset -c 0,1 python lemo-worker/tests/parallax_fixture.py --output "$out/fps60" --duration 30 --fps 60 --resolution 2K
```

Each successful run writes MP4, SRT and JSON evidence. File hashes identify these measured binaries only. FFmpeg, font, library and CPU differences can affect new encodes.
