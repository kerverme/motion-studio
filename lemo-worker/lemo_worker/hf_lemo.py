"""Lemo Hybrid boundary. Only completed, silent, local Canvas pixels cross it."""
import json
from pathlib import Path
import subprocess

from PIL import ImageFont

from motion_worker import hyperframes as hf
from motion_worker.creative_ledger import digest
from motion_worker.storage import sha256_file
from . import subtitles, transitions

STAGE = 'LEMO_HYPERFRAMES'
MAX_BYTES = 96 * 1024 * 1024


def approved_plan(ctx):
    """Resolve before generation and on every route to composition."""
    plan = hf.plan_for(ctx, 'lemo')
    if plan is None:
        return None
    creative = ctx.pkg['creative']
    scenes = creative['selection']['plan']['scenes']
    available = {s['seg'] for s in scenes}
    selected = plan.get('segments')
    if (ctx.job.get('kind') != 'lemo' or creative.get('engine') != 'lemo'
            or creative.get('settings', {}).get('hyperframes') != plan
            or plan.get('renderer') != 'hybrid' or plan.get('feature') != 'lemo'
            or not isinstance(selected, list) or not selected
            or not all(isinstance(seg, str) and seg in available for seg in selected)
            or len(set(selected)) != len(selected) or len(available) != len(scenes)):
        raise ValueError('ฉาก HyperFrames ไม่ตรงกับสตอรีบอร์ดที่อนุมัติ')
    if ctx.r.get('TYPOGRAPHY_REPAIR'):
        raise ValueError('เปลี่ยนตัวอักษรของฉาก Hybrid ต้องขออนุมัติเรนเดอร์ใหม่ก่อน')
    ImageFont.truetype(str(subtitles.FONT), subtitles.TEXT_SIZE)
    return plan


def check_clip(path, needed):
    """Limit demuxing to a single local AVC stream, then check decoded exposures."""
    path = Path(path)
    if (path.is_symlink() or not path.is_file() or not 0 < path.stat().st_size <= MAX_BYTES
            or not 1 <= needed <= 40 * transitions.FPS):
        raise ValueError('ไฟล์หรือระยะเวลาฉากอยู่นอกขอบเขต')
    source = ['-protocol_whitelist', 'file', '-f', 'mov', '-i', str(path.resolve())]
    streams = json.loads(subprocess.check_output([
        'ffprobe', '-v', 'error', *source, '-show_entries',
        'stream=codec_name,width,height,pix_fmt,avg_frame_rate,nb_frames', '-of', 'json'
    ], timeout=20, env=hf.MEDIA_ENV))['streams']
    if len(streams) != 1:
        raise ValueError('ฉากต้องมีวิดีโออย่างเดียว')
    stream = streams[0]
    frames = int(stream['nb_frames'])
    # The sandbox rounds each duration up. The final timeline rounds cumulative
    # boundaries and may discard one trailing exposure at a join.
    if (stream['codec_name'] != 'h264' or stream['pix_fmt'] not in ('yuv420p', 'yuvj420p')
            or (stream['width'], stream['height']) != (1080, 1920)
            or stream['avg_frame_rate'] != '30/1' or frames not in (needed, needed + 1)
            or frames > 40 * transitions.FPS):
        raise ValueError('ขนาด เฟรมเรต หรือจำนวนเฟรมของฉากไม่ตรงกับไทม์ไลน์')
    raw = subprocess.check_output([
        'ffmpeg', '-nostdin', '-v', 'error', '-xerror', '-threads', '2', *source,
        '-an', '-filter_threads', '1', '-vf', 'scale=54:96:flags=area,format=gray', '-vsync', '0',
        '-frames:v', str(frames + 1), '-threads', '1', '-f', 'rawvideo', 'pipe:1'
    ], timeout=90, env=hf.MEDIA_ENV)
    stride = 54 * 96
    if len(raw) != frames * stride:
        raise ValueError('จำนวนเฟรมที่อ่านได้ไม่ครบ')
    for n in range(frames):
        if max(raw[n*stride:(n+1)*stride]) <= 3:
            raise ValueError(f'พบภาพดำที่เฟรม {n}')
    return frames


def enhance(ctx, timing, parts, plan):
    """Keep the paid LEMO_RENDER checkpoint untouched, including on partial failure."""
    scenes = ctx.pkg['creative']['selection']['plan']['scenes']
    cuts, _ = transitions.joins(scenes, timing)
    if len(parts) != len(scenes):
        raise ValueError('ฉากวิดีโอไม่ครบตามแผน')
    videos = list(parts)
    saved = dict(ctx.r.get(STAGE, {}).get('scenes', {}))
    selected = set(plan['segments'])
    done = 0
    for i, scene in enumerate(scenes):
        seg = scene['seg']
        if seg not in selected:
            continue
        last = -1

        def progress(fraction):
            nonlocal last
            # Limit DB writes while checking the current lease and cancellation.
            step = int(fraction * 4)
            if step > last:
                ctx.db.status(ctx.job, 'RENDERING', 'RENDERING',
                              .75 + .08 * (done + fraction) / len(selected),
                              f'HyperFrames · {seg}' if step == 0 else None)
                last = step

        progress(0)
        try:
            source = parts[i]
            frames = check_clip(source, cuts[i + 1] - cuts[i])
            signature = digest({'source': sha256_file(source), 'seg': seg, 'plan': plan})
            key = f"jobs/{ctx.job['id']}/hyperframes/{signature}.mp4"
            dest = ctx.path('hyperframes', signature + '.mp4')
            previous = saved.get(seg)
            if previous and previous.get('signature') == signature:
                if previous['video_key'] != key:
                    raise ValueError('ไฟล์ที่บันทึกไว้ไม่ตรงกับงาน')
                ctx.store.get_file(key, dest)
                if sha256_file(dest) != previous['sha256']:
                    raise ValueError('ไฟล์ที่บันทึกไว้เปลี่ยนไป')
            else:
                if ctx.r.get('CAPTION_REPAIR'):
                    raise ValueError('เปลี่ยนซับได้เมื่อมีไฟล์ Hybrid เดิมเท่านั้น')
                dest = hf.apply(source, dest, plan, cache_dir=ctx.path('hyperframes', 'cache'),
                                progress=progress)
                if check_clip(dest, frames) != frames:
                    raise ValueError('HyperFrames เปลี่ยนจำนวนเฟรม')
                checksum = sha256_file(dest)
                ctx.save('lemo_hybrid_scene', dest, key=key, ctype='video/mp4',
                         meta={'seg': seg, 'signature': signature})
                saved[seg] = dict(signature=signature, video_key=key, sha256=checksum, frames=frames)
                ctx.db.save_stage(ctx.job, STAGE, {'scenes': dict(saved)})
            videos[i] = dest
        except (ValueError, OSError, KeyError, subprocess.SubprocessError) as err:
            raise ValueError(f'ตรวจวิดีโอ HyperFrames ไม่ผ่าน · ฉาก {seg} · เก็บต้นฉบับไว้แล้ว') from err
        progress(1)
        done += 1
    return videos
