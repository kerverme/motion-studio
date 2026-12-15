"""Offline Lemo audit. Only the fixed, repository-owned shot.html enters Chromium.

No provider, storage or executor credentials are needed. See docs/hyperframes/LEMO.md.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
from time import monotonic
from unittest.mock import patch

import numpy as np

import joins
import sweep
from lemo_worker import render
from motion_worker.storage import sha256_file

PLAN = dict(feature='lemo', renderer='hybrid', version='0.10.45', effect='data', segments=['0'])


def film_inputs(root, reuse):
    """Same fixed storyboard, speech and cue points as audit/joins.py."""
    if not reuse:
        joins.media('-f', 'lavfi', '-i', "flite=text='Watch the light. Follow the three bars. Look at the graph.':voice=slt",
                    '-af', 'apad', '-t', str(joins.TIMES[-1]), str(root/'voice.mp3'))
        joins.media('-f', 'lavfi', '-i', 'sine=frequency=1900:duration=0.09',
                    '-af', 'afade=t=out:d=0.09', str(root/'bell.mp3'))
    timing = dict(timeline=[], end=joins.TIMES[-1],
                  cues=[dict(sfx='bell', gain=.55, t=t) for t in joins.TIMES[1:3]])
    assets = []
    keys = ['blueprint', 'paper-lantern', 'swiss-motion', 'swiss-motion']
    for i, (key, text) in enumerate(zip(keys, ['มองที่แสง', 'ตามดูทั้งสามแท่ง', 'แล้ว', 'ดูกราฟกัน'])):
        start, end = joins.TIMES[i:i+2]
        clip = root/f'{i}.mp4'
        if not reuse:
            source = sweep.shot(key, end-start, 'แสงและข้อมูล' if i < 2 else 'อ่านกราฟ')
            source = source.replace('const p=t/duration;',
                                    f'const p=(t+{start if i < 2 else start-2.82})/{2.82 if i < 2 else 1.72};')
            with TemporaryDirectory() as tmp:
                shutil.copyfile(sweep.render_local(Path(tmp), source, end-start), clip)
        assets.append(dict(seg=str(i), identity=str(i), video_key=clip.name))
        words = [dict(s=start, e=end, w=text)]
        timing['timeline'].append(dict(s=start, phrases=[dict(text=text, s=start, e=end, words=words)]))
    return assets, timing


def film(root, only, reuse):
    root.mkdir(parents=True, exist_ok=True)
    assets, timing = film_inputs(root, reuse)
    stage = render.stage_render
    def approve(ctx, **kwargs):
        creative = ctx.pkg['creative']
        ctx.r.pop('CAPTION_REPAIR', None)
        creative.update(engine='lemo', settings={'hyperframes': PLAN}, revision='offline-review')
        ctx.job.update(kind='lemo', package=ctx.pkg, stage_results=ctx.r)
        approval = {'revision': creative['revision'], 'quote': dict(creative, hyperframes=PLAN, hf_cost={'estimate_usd': .01, 'reason': ''})}
        ctx.db.one.return_value = approval
        ctx.db.q.return_value = [{'storage_key': a['video_key'], 'sha256': sha256_file(root/a['video_key'])}
                                for a in assets]
        return stage(ctx, **kwargs)

    samples = {}
    for mode in ([only] if only else ('legacy', 'hybrid')):
        started = monotonic()
        with patch.object(render, 'stage_render', approve if mode == 'hybrid' else stage):
            path = joins.encode(root/mode, assets, timing, True)
        target = root/f'{mode}.mp4'
        shutil.copyfile(path, target)
        print(mode, 'compose_seconds', round(monotonic()-started, 3), flush=True)
        samples[mode] = joins.checks(target)
    if not only:
        legacy, _, voice1 = samples['legacy']
        hybrid, _, voice2 = samples['hybrid']
        assert len(legacy) == len(hybrid) == 136
        assert np.max(abs(voice1-voice2)) < .001
        assert np.mean(abs(legacy[:,:253]-hybrid[:,:253])) > .01, 'missing effect'


# Exercise at least one demanding or representative direction per documented group.
DEEP = set("""
visual-investigation urban-sketch whiteboard paper-lantern risograph
silhouette-rhythm teardown manga-panels pixel-rpg ascii-crt
hologram-hud firefly-pointillism isometric-picture-book satellite-briefing pip-simulation
""".split())


def catalog():
    path = Path(__file__).resolve().parents[2]/'docs/lemo/visual-audit/catalog.json'
    styles = json.loads(path.read_text())['styles']
    assert len(styles) == 99
    assert {s['id'] for s in styles} == set(sweep.PROBES)
    assert len({s['category'] for s in styles if s['id'] in DEEP}) == len(DEEP) == 15
    return styles


def prepare(folder):
    """Never accept HTML as a CLI input. Read the pinned guides locally."""
    if not os.getenv('LEMO_PRIVATE_LIBRARY'):
        raise RuntimeError('The offline sweep requires a local, owner-authorised style library')
    folder.mkdir(parents=True, exist_ok=True)
    with patch('requests.get', side_effect=AssertionError('Attempted network during offline sweep')):
        for item in catalog():
            key = item['id']
            variant = folder/key
            variant.mkdir(exist_ok=True)
            records = []
            for run in range(4 if key in DEEP else 1):
                duration = .3 if not run else 1.0
                file = variant/f'{run}.mp4'
                with TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    source = sweep.fixture(root, key, duration)
                    started = monotonic()
                    result = sweep.render_local(root, source, duration)
                    seconds = round(monotonic()-started, 3)
                    if run == 0:
                        sweep.inspect(result)
                    shutil.copyfile(result, file)
                    records.append(dict(seconds=seconds, bytes=file.stat().st_size))
            (variant/'legacy.json').write_text(json.dumps(records))
            print(key, 'legacy', records, flush=True)

def read_frames(path):
    raw = joins.media('-threads', '1', '-i', str(path), '-filter_threads', '1',
                      '-vf', 'scale=180:320:flags=area', '-pix_fmt', 'rgb24',
                      '-threads', '1', '-f', 'rawvideo', 'pipe:1')
    return np.frombuffer(raw, dtype='uint8').reshape(-1, 320, 180, 3)


def compare(before, after, count):
    """Fixed fixture masks, no OCR assumptions about production artwork."""
    assert len(before) == len(after) == count
    a = before.astype('int16')
    b = after.astype('int16')
    # Compare ALL frames to the previously verified 1080p legacy source.
    retention = []
    for top, bottom in ((8, 43), (44, 66), (215, 250)):
        left, right = a[:,top:bottom], b[:,top:bottom]
        ink = left.min(axis=3) > 210
        count_per_frame = ink.sum(axis=(1,2))
        assert count_per_frame.min() > 25, 'missing source text'
        retention.append(((ink & (right.min(axis=3) > 185)).sum(axis=(1,2))/count_per_frame).min())
    # The chart and host have independent movement. A frozen output is a failure.
    motion = abs(np.diff(b[:,92:200,84:168], axis=0)).mean(axis=(1,2,3)).min()
    caption_delta = abs(a[:,257:]-b[:,257:]).mean()
    return dict(min_text_ink=round(float(min(retention)), 4),
                min_motion_mad=round(float(motion), 4),
                caption_band_mad=round(float(caption_delta), 4),
                delta=round(float(abs(a-b).mean()), 4))


def measure(folder, out):
    """Run the same HF plan validation, media path and progress checks used by Lemo."""
    from resource import RUSAGE_CHILDREN, getrusage
    from types import SimpleNamespace
    from unittest.mock import Mock
    from PIL import Image, ImageDraw, ImageFont
    from lemo_worker import hf_lemo

    out.mkdir(parents=True, exist_ok=True)
    styles = catalog()
    records = []
    # In order of catalog.json. Each row of the contact sheet contains 9 styles.
    sheet = Image.new('RGB', (9*120, 11*216), '#071121')
    pairs = Image.new('RGB', (3*368, 5*350), '#071121')
    title = ImageDraw.Draw(pairs)
    font = ImageFont.truetype('DejaVuSans.ttf', 14)
    index = 0
    for position, item in enumerate(styles):
        key = item['id']
        effect = ('data' if item['category'] in {'Data & Maps', 'Screens & Interfaces', 'Line Diagrams',
                                                'Instruments & Evidence', 'Graphic & Type'} else
                  'cinematic' if item['category'] in {'Light & Lines', 'Traditional Crafts',
                                                      'Film & Tape', '3D & Miniature'} else 'focus')
        plan = dict(PLAN, effect=effect)
        creative = dict(settings={'hyperframes': plan}, allocations={'compute': 1}, revision='offline-review', engine='lemo',
                        selection=dict(plan=dict(scenes=[dict(seg='0')])))
        row = dict(item, effect=effect, motif=sweep.PROBES[key][0], runs=[])
        for run, base in enumerate(json.loads((folder/key/'legacy.json').read_text())):
            source = folder/key/f'{run}.mp4'
            frames = 30 if run else 9
            timing = dict(timeline=[{'s': 0}], end=frames/30)
            with TemporaryDirectory() as tmp:
                ctx = SimpleNamespace(pkg={'creative': creative}, r={}, job=dict(kind='lemo', id='fixture'),
                                      db=Mock(), save=Mock(), path=lambda *parts: str(Path(tmp).joinpath(*parts)))
                ctx.db.one.return_value = dict(revision=creative['revision'], quote={'hyperframes': plan, 'hf_cost': {'estimate_usd': .01, 'reason': ''}})
                signed = hf_lemo.approved_plan(ctx)
                r0 = getrusage(RUSAGE_CHILDREN)
                start = monotonic()
                result = hf_lemo.enhance(ctx, timing, [source], signed)[0]
                seconds = monotonic()-start
                r1 = getrusage(RUSAGE_CHILDREN)
                assert ctx.save.call_count == ctx.db.save_stage.call_count == 1
                before, after = read_frames(source), read_frames(result)
                metrics = compare(before, after, frames)
                if not run:
                    sheet.paste(Image.fromarray(after[4]).resize((120, 213), Image.Resampling.LANCZOS),
                                ((position%9)*120, (position//9)*216))
                    if key in DEEP:
                        x, y = (index%3)*368, (index//3)*350
                        title.text((x+4, y+3), f'{index+1}. {key}   |   {effect}', font=font, fill='#f9fafb')
                        pairs.paste(Image.fromarray(before[4]), (x, y+24))
                        pairs.paste(Image.fromarray(after[4]), (x+180, y+24))
                        index += 1
                row['runs'].append(dict(frames=frames, legacy=base, extra_seconds=round(seconds,3),
                                        extra_cpu=round(r1.ru_utime + r1.ru_stime-r0.ru_utime-r0.ru_stime, 3),
                                        output_bytes=Path(result).stat().st_size,
                                        source_sha256=sha256_file(source), output_sha256=sha256_file(result), **metrics))
        records.append(row)
        print(key, row['runs'][0], flush=True)
        (out/'styles.json').write_text(json.dumps(records, ensure_ascii=False))
    sheet.save(out/'styles.webp', quality=85)
    pairs.save(out/'categories.webp', quality=88)
    assert len(records) == 99 and sum(len(s['runs']) for s in records) == 144
    assert all(r['min_text_ink'] >= .95 and r['min_motion_mad'] > .01
               and r['caption_band_mad'] < 5 for row in records for r in row['runs'])


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--film', type=Path)
    p.add_argument('--prepare', type=Path)
    p.add_argument('--measure', type=Path)
    p.add_argument('--out', type=Path)
    p.add_argument('--only', choices=['legacy', 'hybrid'])
    p.add_argument('--reuse', action='store_true', help='Reuse the four saved scene clips and original audio')
    args = p.parse_args()
    if args.prepare:
        prepare(args.prepare)
    if args.measure:
        if not args.out:
            p.error('--measure requires --out')
        with patch.dict(os.environ, HF_LEMO_ENABLED='true'):
            measure(args.measure, args.out)
    if args.film:
        film(args.film, args.only, args.reuse)


if __name__ == '__main__':
    main()
