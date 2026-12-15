"""Stress the actual HyperFrames adapter on a single long 1080p shot.

Timing is incremental time on an already-rendered silent H.264 input, isolated from
the ordinary render and the audio mux. Regenerate this input only in temporary storage.
"""
import argparse
import json
import os
from pathlib import Path
import sys
import tempfile

from bench import measure
from bench_media import FPS, FRAMES, ff, inspect, playlist, prepare, sha

EFFECT = {'classic': 'focus', 'lemo': 'data', 'parallax': 'cinematic'}


def apply(feature, source, dest):
    from motion_worker import hyperframes
    return hyperframes.apply(source, dest, dict(feature=feature, version='0.10.45',
                                                renderer='hybrid', effect=EFFECT[feature]))


def run(args, root):
    feature = args.feature
    keys = json.loads((args.output / f'{feature}-key.json').read_text())
    label, = [k for k, v in keys.items() if v['mode'] == 'legacy']
    cold = args.blind / f'{feature}-{label}.mp4'
    if sha(cold) != keys[label]['sha256']:
        raise ValueError('Source hash mismatch')
    cache = root / 'cache'
    prepare(cold, cache, FRAMES[feature])
    env = {k: os.environ[k] for k in ('PATH', 'HOME', 'PYTHONPATH') if k in os.environ}
    with (args.output / f'{feature}-pass.jsonl').open('x') as results:
        for seconds in args.seconds:
            count = FPS * seconds
            playlist(cache, seconds, FRAMES[feature])
            source = root / 'input.mp4'
            ff('-f', 'concat', '-safe', '1', '-i', cache / 'list.txt', '-an', '-c:v', 'copy', source)
            original = sha(source)
            for i in range(args.repeat):
                row = dict(feature=feature, mode='hybrid', scope='pass', workers=1, run=i + 1,
                           seconds=seconds, source_bytes=source.stat().st_size, source_sha256=original)
                with tempfile.TemporaryDirectory(dir=root) as scratch:
                    folder = Path(scratch)
                    out = folder / 'output.mp4'
                    cmd = [sys.executable, '-B', Path(__file__).resolve(), '--apply', feature, source, out]
                    try:
                        row.update(measure([cmd], folder, dict(env, TMPDIR=scratch)))
                        if sha(source) != original:
                            raise ValueError('Source changed')
                        mux = root / 'mux.mp4'
                        ff('-i', out, '-stream_loop', '-1', '-i', cache / 'seed.wav', '-map', '0:v',
                           '-map', '1:a', '-t', str(seconds), '-c:v', 'copy', '-c:a', 'aac', mux)
                        row.update(inspect(mux, count))
                        ff('-threads', '2', '-i', mux, '-map', '0:v', '-f', 'null', '-')
                        row.update(ok=True, silent_bytes=out.stat().st_size)
                    except Exception as exc:
                        row.update(ok=False, error=type(exc).__name__)
                        raise
                    finally:
                        print(json.dumps(row), file=results, flush=True)
                        print(feature, seconds, i + 1, row.get('wall_s'), row.get('cpu_s'), flush=True)


if __name__ == '__main__':
    if sys.argv[1:2] == ['--apply']:
        apply(*sys.argv[2:])
    else:
        parser = argparse.ArgumentParser(description=__doc__)
        parser.add_argument('feature', choices=FRAMES)
        parser.add_argument('--output', type=Path, required=True)
        parser.add_argument('--blind', type=Path, required=True)
        parser.add_argument('--seconds', type=int, nargs='+', choices=[30, 60, 90, 120], default=[30, 60, 90, 120])
        parser.add_argument('--repeat', type=int, choices=[1, 2, 3], default=1)
        with tempfile.TemporaryDirectory() as work:
            run(parser.parse_args(), Path(work))
