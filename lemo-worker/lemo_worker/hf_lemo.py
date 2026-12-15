"""Lemo Hybrid boundary. Only completed, silent, local Canvas pixels cross it."""
import json
from pathlib import Path
import subprocess

from PIL import ImageFont

from motion_worker import hyperframes as hf
from motion_worker.creative_ledger import digest, local_lemo_render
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


def check_timeline(ctx, timing):
    """Reject a bad join, overlong shot or overflowing caption before scene authoring."""
    scenes = ctx.pkg['creative']['selection']['plan']['scenes']
    timeline = timing['timeline']
    transitions.joins(scenes, timing)
    for i, scene in enumerate(scenes):
        seg = scene['seg']
        start = timeline[i]['s'] if i else 0
        end = timeline[i+1]['s'] if i+1 < len(timeline) else timing['end']
        if timeline[i].get('id', seg) != seg or not 0 < end - start <= 40:
            raise ValueError(f'ไทม์ไลน์ Lemo ไม่ตรงกับฉากหรือยาวเกิน 40 วินาที · {seg}')
    subtitles.ass(timing)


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


def source_hashes(ctx, parts):
    """Bind every source to the composition, including saves without asset rows."""
    scenes = ctx.pkg['creative']['selection']['plan']['scenes']
    keys = {s['seg']: s['video_key'] for s in ctx.r['LEMO_RENDER']['scenes']}
    hashes = []
    manifests = ctx.db.q('SELECT storage_key,sha256 FROM assets WHERE storage_key=ANY(%s) AND sha256 IS NOT NULL',
                         (list(keys.values()),))
    expected = {}
    for row in manifests:
        expected.setdefault(row['storage_key'], set()).add(row['sha256'])
    for scene, source in zip(scenes, parts, strict=True):
        seg = scene['seg']
        path = Path(source)
        if path.is_symlink() or not path.is_file() or not 0 < path.stat().st_size <= MAX_BYTES:
            raise ValueError(f'ไม่พบไฟล์ต้นฉบับ Lemo ที่ใช้ได้ · ฉาก {seg}')
        checksum = sha256_file(path)
        recorded = expected.get(keys[seg])
        if recorded and recorded != {checksum}:
            raise ValueError(f'ไฟล์ต้นฉบับ Lemo ไม่ตรงกับ SHA-256 ที่บันทึก · ฉาก {seg}')
        hashes.append(checksum)
    return hashes


def composition_request(ctx, timing, parts, plan):
    return {'scenes': [s['identity'] for s in ctx.r['LEMO_RENDER']['scenes']],
            'timeline': timing, 'captions': subtitles.VERSION, 'audio': ctx.r['GENERATING_AUDIO'],
            'hyperframes': plan, 'source_hashes': source_hashes(ctx, parts)}


def inspect_local(ctx, call, timing, verified_parts):
    """Identify a prior, local-only pass. Never release or settle it during inspection."""
    claim = (call.get('render_request') or {}).get('local_claim')
    current = ctx.r.get('LEMO_ACTIVITY', {}).get('claimed_at')
    if (str(call['job_id']) != str(ctx.job['id']) or not current or not claim or current == claim
            or call.get('status') not in ('started', 'reserved') or call.get('provider_id') is not None
            or not local_lemo_render(ctx.job, call.get('call_key'), call['provider'],
                                     call.get('model'), call.get('category'))
            or len(verified_parts) != len(timing['timeline'])):
        return None
    plan = approved_plan(ctx)
    if not plan or digest(composition_request(ctx, timing, verified_parts, plan)) != call['request_hash']:
        return None
    if ctx.pkg['creative']['allocations']['compute']/2 > float(call['reserved_usd']) + 1e-8:
        return None
    return {'call_id': str(call['id']), 'request_hash': call['request_hash'], 'prior_claim': claim}


def enhance(ctx, timing, parts, plan, *, hashes=None):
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
            checksum = sha256_file(source)
            if hashes is not None and checksum != hashes[i]:
                raise ValueError('ไฟล์ฉากเปลี่ยนระหว่างตรวจสอบ')
            signature = digest({'source': checksum, 'seg': seg, 'plan': plan})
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
