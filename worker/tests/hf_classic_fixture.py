"""Offline Classic A/B. Render the same two real scenes per run, with no paid services."""
import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from motion_worker import audio, rendering, testpkg


def segment(sid, start, words):
    tokens = [{'w': w, 's': start + i * .75, 'e': start + i * .75 + .65}
              for i, w in enumerate(words)]
    phrase = {'text': ''.join(words), 's': start, 'e': tokens[-1]['e'], 'words': tokens}
    return {'id': sid, 's': start, 'e': phrase['e'], 'phrases': [phrase]}


TIMELINE = [segment('hello', .2, ['ทดสอบ', 'ระบบ']), segment('bye', 2., ['พร้อม', 'แล้ว'])]
SERIES_TAG = 'สตูดิโอเคลื่อนไหว'
END = 4


def sync_tones(path):
    # Two windowed tones mark the first subtitle and the start of the iris.
    rate = 48000
    channel = np.zeros(rate * END)
    t = np.arange(round(.16 * rate)) / rate
    for seg, hz in zip(TIMELINE, [523.25, 783.99]):
        i = round(seg['s'] * rate)
        channel[i:i+len(t)] = .25 * np.sin(2 * np.pi * hz * t) * np.hanning(len(t))
    return audio.write_wav(str(path), np.column_stack((channel, channel)), sr=rate)


def generate(out, hybrid=False):
    out.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    source = out / 'scenes.py'
    source.write_text(testpkg.SCENE_CODE, encoding='utf8')
    (out / 'timeline.json').write_text(json.dumps({'timeline': TIMELINE, 'end': END},
                                                  ensure_ascii=False), encoding='utf8')
    files, frames, misses = rendering.render_all(str(source), TIMELINE, END, SERIES_TAG,
                                                str(out), procs=1, style='classic')
    if misses or frames != {0: 60, 1: 60}:
        raise RuntimeError(f'Unexpected source render {frames}, missing words {misses}')
    legacy_done = time.monotonic()
    if hybrid:
        from motion_worker import hf_classic
        plan = {'feature': 'classic', 'renderer': 'hybrid', 'version': '0.10.45', 'effect': 'focus', 'segments': ['bye']}
        files = hf_classic.enhance(files, frames, TIMELINE, plan, out / 'hf')
    visuals_done = time.monotonic()
    silent = rendering.concat(files, str(out / 'video_silent.mp4'))
    wav = sync_tones(out / 'audio.wav')
    # Both arms have an exact 4s PCM track. Avoid FFmpeg 7.1's intermittent
    # -shortest truncation when comparing their last two frames.
    output = rendering.mux(silent, wav, str(out / ('hybrid.mp4' if hybrid else 'final.mp4')), shortest=False)
    return {'output': output, 'frames': sum(frames.values()), 'legacy_seconds': legacy_done - started,
            'enhancement_seconds': visuals_done - legacy_done if hybrid else None,
            'total_seconds': time.monotonic() - started}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    parser.add_argument('--hybrid', action='store_true')
    args = parser.parse_args()
    print(json.dumps(generate(args.output, args.hybrid)))
