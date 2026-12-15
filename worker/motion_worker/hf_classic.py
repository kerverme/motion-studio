"""Optional Classic post-pass. Keep the approved scene pixels, timeline and audio graph."""
import time
from pathlib import Path

from . import audio
from .storage import sha256_file


def _selected(segments, approved):
    if (not isinstance(approved, list) or not approved
            or any(not isinstance(s, str) or not s for s in approved)
            or len(set(approved)) != len(approved)
            or len(set(segments)) != len(segments) or not set(approved) <= set(segments)):
        from .text_video import ApprovalRequired
        raise ApprovalRequired('ฉาก Classic ไม่ตรงกับรายการที่อนุมัติ HyperFrames กรุณาตรวจใบราคา')
    return [i for i, sid in enumerate(segments) if sid in approved]


def plan_for(ctx):
    """Called before audio and before reserving compute, including on render-only retries."""
    from . import hyperframes as hf
    plan = hf.plan_for(ctx, 'classic')
    if plan is not None:
        if ctx.job.get('kind') != 'episode' or (ctx.pkg.get('creative') or {}).get('engine') != 'classic':
            from .text_video import ApprovalRequired
            raise ApprovalRequired('HyperFrames สำหรับ Classic ต้องมีใบอนุมัติการผลิตที่ตรงกับงาน')
        _selected([s['id'] for s in ctx.pkg['script']], plan.get('segments'))
    return plan


def _sources(ctx, timeline, render):
    """Retain verified Classic sources on local retry without another bucket upload."""
    from .creative_ledger import digest
    identity = digest({'contract': 1, 'code': ctx.pkg['scene_code'], 'timeline': timeline,
                       'style': ctx.pkg.get('style'), 'tag': ctx.pkg.get('series_tag')})
    saved = ctx.r.get('HF_CLASSIC_SOURCES') or {}
    paths = [ctx.path('scenes', f'scene_{i:02d}.mp4') for i in range(len(timeline['timeline']))]
    if (saved.get('identity') == identity and len(saved.get('frames', [])) == len(paths)
            and all(Path(p).is_file() and not Path(p).is_symlink() for p in paths)
            and [sha256_file(p) for p in paths] == saved.get('sha256')):
        ctx.db.event(ctx.job['id'], 'ใช้ไฟล์ฉาก Classic เดิมที่ตรวจสอบแล้ว', status='RENDERING')
        return paths, dict(enumerate(saved['frames'])), saved['missing_words']
    files, frames, misses = render()
    ctx.db.save_stage(ctx.job, 'HF_CLASSIC_SOURCES',
                      {'identity': identity, 'sha256': [sha256_file(p) for p in files],
                       'frames': [frames[i] for i in range(len(files))], 'missing_words': misses})
    return files, frames, misses


def _check_clip(path, count):
    # rendering.concat uses stream copy. Mismatched time bases can change the
    # playback speed and break Thai subtitles even with identical frame counts.
    streams = audio.ffprobe(path)['streams']
    video = streams[0] if streams else {}
    expected = {'codec_name': 'h264', 'profile': 'High', 'width': 1080, 'height': 1920,
                'pix_fmt': 'yuv420p', 'r_frame_rate': '30/1', 'avg_frame_rate': '30/1',
                'time_base': '1/15360', 'start_pts': 0, 'duration_ts': count * 512,
                'nb_frames': str(count)}
    if len(streams) != 1 or any(video.get(k) != v for k, v in expected.items()):
        raise RuntimeError('ไฟล์ฉาก HyperFrames มีรูปแบบหรือเวลาไม่ตรงกับ Classic')


def enhance(files, frames, timeline, plan, workdir, progress=None):
    """Only the selected scenes cross the adapter. Inputs always remain intact."""
    from . import hyperframes as hf
    if len(files) != len(timeline) or set(frames) != set(range(len(files))):
        raise ValueError('ข้อมูลเฟรมไม่ครบตามไทม์ไลน์ Classic')
    selected = _selected([seg['id'] for seg in timeline], plan.get('segments'))
    workdir = Path(workdir)
    workdir.mkdir(parents=True, exist_ok=True)
    outputs = list(files)
    for n, i in enumerate(selected):
        def update(fraction):
            if progress:
                progress(timeline[i]['id'], n, len(selected), fraction)
        update(0.)
        target = workdir / f'scene_{i:02d}.mp4'
        outputs[i] = hf.apply(files[i], str(target), plan, cache_dir=str(workdir / 'cache'), progress=update)
        _check_clip(outputs[i], frames[i])
        update(1.)
    return outputs


def render(ctx, timeline, plan, render_sources, lo, hi):
    from .text_video import ApprovalRequired, check_active
    check_active(ctx)
    if [s['id'] for s in timeline['timeline']] != [s['id'] for s in ctx.pkg['script']]:
        raise ApprovalRequired('ลำดับฉากในไทม์ไลน์ไม่ตรงกับบท Classic ที่อนุมัติ')
    files, frames, misses = _sources(ctx, timeline, render_sources)
    last_progress = None

    def progress(sid, n, total, fraction):
        nonlocal last_progress
        pct = int(100 * (n + fraction) / total)
        if last_progress == (n, pct):
            return
        last_progress = (n, pct)
        check_active(ctx)
        value = round(lo + (hi - lo) * pct / 100, 3)
        ctx.db.q("UPDATE jobs SET progress=%s, updated_at=now() WHERE id=%s AND status='RENDERING'",
                 (value, ctx.job['id']))
        if fraction == 0:
            ctx.db.event(ctx.job['id'], f"HyperFrames {plan['version']} · ฉาก {sid} ({n + 1}/{total})",
                         status='RENDERING')

    start = time.monotonic()
    outputs = enhance(files, frames, timeline['timeline'], plan, ctx.path('hf'), progress)
    check_active(ctx)
    metadata = {**plan, 'wall_seconds': time.monotonic() - start,
                'frames': sum(frames[i] for i, f in enumerate(outputs) if f != files[i])}
    return outputs, frames, misses, metadata
