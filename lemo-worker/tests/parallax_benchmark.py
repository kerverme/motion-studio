"""Offline resource/control matrix. Run on Linux on a two-CPU affinity set."""
import argparse
import json
import tempfile
import time
from pathlib import Path

from lemo_worker.parallax import renderer
from parallax_fixture import Monitor, package, artwork


def measure(root, resolution, layers, fps):
    """One second including file validation, encoded keyframes and H.264 output."""
    with tempfile.TemporaryDirectory(dir=root) as folder, Monitor(Path(folder)) as meter:
        work = Path(folder)
        s = package(layers=layers, resolution=resolution, fps=fps)['parallax']['scenes'][0]
        main, paths = artwork(s, work, resolution)
        t0 = time.monotonic()
        qa = renderer.validate_layers(main, paths, s, str(work/'preview.png'))
        t1 = time.monotonic()
        output = work/'clip.mp4'
        result = renderer.render_scene(s, paths, str(output), fps, fps, cue=.4)
        elapsed = time.monotonic() - t1
        if not qa['ok'] or not result['ok'] or result['frames'] != fps:
            raise AssertionError('Renderer or layers did not pass')
        return dict(source=resolution, n=layers, fps=fps,
                    source_bytes=sum(Path(p).stat().st_size for p in paths + [main]),
                    validation_s=round(t1-t0, 3), render_s=round(elapsed, 3),
                    output_bytes=output.stat().st_size, **meter.result())


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    rows = []
    for src in ('1K', '2K'):
        for layers in (3, 4, 6):
            for fps in (30, 60):
                row = measure(args.output, src, layers, fps)
                print(json.dumps(row), flush=True)
                rows.append(row)
    (args.output/'bench.json').write_text(json.dumps(rows, indent=2))
