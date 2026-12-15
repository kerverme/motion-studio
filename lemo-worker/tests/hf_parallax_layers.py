"""Offline depth study. No endpoints, credentials, jobs or generated programs.

One synthetic paper-cut illustration is registered once. Adjacent planes merge
for the 4-layer case. Connected islands of separate banks, reeds, flocks,
clouds and boats can separate for 8/10/12. Every tier passes the production
validator. No new paint, cropping or blank padding layers.
"""
import argparse
import copy
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

import cv2 as cv
import numpy as np
from PIL import Image

from lemo_worker.parallax import renderer
from motion_worker.storage import sha256_file
from parallax_fixture import Monitor, artwork, package


class ProcessMonitor(Monitor):
    """Include child processes on kernels with no /proc/PID/task/TID/children."""
    def sample(self):
        pagesize = os.sysconf('SC_PAGE_SIZE')
        while True:
            children = {}
            for process in Path('/proc').glob('[0-9]*'):
                try:
                    stat = (process / 'stat').read_text().rsplit(')', 1)[1].split()
                    children.setdefault(int(stat[1]), []).append((int(process.name), int(stat[21])))
                except (OSError, IndexError, ValueError):
                    continue  # An encoder or browser process exited.
            pending = [os.getpid()]
            seen = set()
            while pending:
                pid = pending.pop()
                if pid in seen:
                    continue
                seen.add(pid)
                pending.extend(child for child, _ in children.get(pid, ()))
            pages = sum(rss for rows in children.values() for pid, rss in rows if pid in seen)
            self.ram = max(self.ram, pages * pagesize)
            try:
                self.disk = max(self.disk, sum(f.stat().st_size for f in self.folder.rglob('*') if f.is_file()))
            except FileNotFoundError:
                pass
            if self.done.wait(.2):
                break


def _islands(path, cuts):
    """Split whole connected components. Preserve the exact alpha membership."""
    raw = cv.imread(path, cv.IMREAD_UNCHANGED)
    count, labels, _, centers = cv.connectedComponentsWithStats(raw[:, :, 3])
    assignment = np.searchsorted(cuts, centers[:, 0] / raw.shape[1])
    assignment[0] = -1
    if count <= len(cuts) + 1 or len(set(assignment)) != len(cuts) + 2:
        raise ValueError('Missing islands')
    parts = []
    for i in range(len(cuts) + 1):
        part = raw.copy()
        part[assignment[labels] != i] = 0
        parts.append(part)
    if not np.array_equal(sum(p[:, :, 3].astype(int) for p in parts), raw[:, :, 3]):
        raise AssertionError('Mask changed during depth split')
    return parts


def _prepare(folder, n, scene, sources):
    out = folder / str(n)
    out.mkdir()
    target = copy.deepcopy(scene)
    layers = target['layers'] = []
    files = []

    def save(image, index):
        i = len(files) + 1
        path = str(out / f'l{i}.png')
        if isinstance(image, Image.Image):
            image.save(path)
        else:
            renderer._write_png(path, image)
        files.append(path)
        meta = dict(scene['layers'][index], id=f'l{i}', order=i, z=n-i+1)
        layers.append(meta)

    if n == 4:
        for group in ((0, 1), (2,), (3, 4), (5,)):
            with Image.open(sources[group[0]]) as layer:
                for k in group[1:]:
                    with Image.open(sources[k]) as other:
                        layer.alpha_composite(other)
                save(layer, group[0])
    else:
        cuts = {2: [.5], 5: [.5]} if n >= 8 else {}
        if n >= 10:
            cuts[4] = [.31, .5]
        if n == 12:
            cuts[1] = [.23]
            cuts[3] = [.29]
        for j, path in enumerate(sources):
            planes = _islands(path, cuts[j]) if j in cuts else [cv.imread(path, cv.IMREAD_UNCHANGED)]
            for plane in planes:
                save(plane, j)
    if len(files) != n:
        raise AssertionError('Depth plan did not produce all layers')
    return target, files


def _verify_clock(path, frames):
    pts = subprocess.check_output([
        'ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time',
        '-of', 'csv=p=0', str(path)], text=True, timeout=30)
    clock = sorted(float(x) for x in pts.split())
    if len(clock) != frames or any(abs(ts - i/30) > 1e-5 for i, ts in enumerate(clock)):
        raise AssertionError('Frame timestamps diverged')


def measure(main, scene, paths, mode, frames, root):
    """Cold local encode, identical planes and camera per pair. Timing includes QA."""
    n = len(paths)
    with tempfile.TemporaryDirectory(dir=root) as tmp, ProcessMonitor(Path(tmp)) as monitor:
        legacy = str(Path(tmp) / 'shot.mp4')
        start = time.monotonic()
        qa = renderer.validate_layers(main, paths, scene, str(Path(tmp) / 'preview.png'))
        if (not qa['ok'] or qa['mae'] > 1 or qa['changed_area'] or
                any(not plane['visible_fraction'] for plane in qa['layers'])):
            raise AssertionError('Layer boundaries, occlusion, or registration failed')
        verified = time.monotonic()
        if mode == 'native':
            if frames != 30:
                raise ValueError('Only one second supported by the native study')
            from hf_parallax_native import study
            shot = study(scene, paths, legacy, Path(tmp))
        else:
            shot = renderer.render_scene(scene, paths, legacy, frames, 30, cue=.4, seed=37)
        rendered = time.monotonic()
        final = legacy
        if mode == 'hybrid':
            from motion_worker import hyperframes as hf
            plan = {'feature': 'parallax', 'renderer': 'hybrid', 'version': '0.10.45',
                    'effect': 'cinematic', 'segments': [scene['id']]}
            final = str(Path(tmp) / 'shot.hybrid.mp4')
            hf.apply(legacy, final, plan)
            renderer.hybrid_samples(final, frames, 30, (1080, 1920))
        finished = time.monotonic()
        _verify_clock(final, frames)
        return dict(n=n, mode=mode, frames=frames, fps=30, sample_mae=shot.get('sample_mae'),
                    mae=qa['mae'], warnings=qa['warnings'],
                    min_visible=min(p['visible_fraction'] for p in qa['layers']),
                    zoom=shot['zoom'], encoded=Path(final).stat().st_size,
                    sha256=sha256_file(final),
                    source_bytes=sum(Path(p).stat().st_size for p in [main]+paths),
                    validate_s=round(verified-start, 3), base_s=round(rendered-verified, 3),
                    effect_s=round(finished-rendered, 3), **monitor.result())


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--rounds', type=int, default=3, choices=range(1, 11))
    parser.add_argument('--frames', type=int, default=30, choices=(30, 90, 150))
    parser.add_argument('--mode', choices=('legacy', 'hybrid', 'native', 'both', 'all'), default='legacy')
    parser.add_argument('--layers', nargs='+', type=int, choices=(4, 6, 8, 10, 12), default=(4, 6, 8, 10, 12))
    args = parser.parse_args()
    modes = {'both': ('legacy', 'hybrid'), 'all': ('legacy', 'hybrid', 'native')}.get(args.mode, (args.mode,))
    cv.setNumThreads(1)
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        original = package(layers=6)['parallax']['scenes'][0]
        main, source = artwork(original, folder / 'original')
        plans = [_prepare(folder, n, original, source) for n in args.layers]
        for i in range(args.rounds):
            for scene, paths in plans[::(-1)**i]:
                for mode in modes[::(-1)**i]:
                    row = measure(main, scene, paths, mode, args.frames, folder)
                    print(json.dumps(dict(round=i+1, **row)), flush=True)
