"""Opt-in, local-only composition of immutable HyperFrames motion plates.

The isolated build captures first-party CSS with the pinned player. The worker
accepts only validated silent scene pixels and an approved closed vocabulary.
"""
from dataclasses import dataclass
import hashlib
import json
import math
import os
from pathlib import Path
import subprocess as sp
from tempfile import TemporaryDirectory

MEDIA_ENV = {'PATH': '/usr/bin:/bin', 'LANG': 'C'}
VERSION = '0.10.45'
FEATURES = ('classic', 'lemo', 'parallax')
EFFECTS = ('focus', 'data', 'cinematic')
BANK = Path(__file__).resolve().parents[1] / 'hyperframes' / 'bank'
RUNTIME = 'df74fc805247ef14597c257309589c5294b409ce62541b3eb5201c6e6eeca893'
TEMPLATE = 'ac753818aac56e30afe0c88d5f6c3b079fc2489043da0490ebf45074e94a82d3'

# Pin the reviewed overlays, too. A rebuild must not silently change the
# approved visual identity or make two replicas cache different pixels.
PLATES = {
    'cinematic': 'd3183b2eed7e65e2aa64ab214e3de81c4d681ec9f3c09220679b9be83248f331',
    'data': '5084301c34eae8615d28c217a97afebb1a78c7b8f6ffe1b1bb8a47e2cdc66823',
    'focus': '60ffce4e77ad65e4499ca70227a268cb3a9f03edfa1da526580413859bb9a747'
}


def _plate(plan):
    if not (isinstance(plan, dict) and plan.get('renderer') == 'hybrid' and
            plan.get('feature') in FEATURES and plan.get('version') == VERSION and
            plan.get('effect') in EFFECTS):
        raise ValueError('Unsupported HyperFrames plan or version')
    edit = plan.get('edit')
    if edit is not None:
        if not (isinstance(edit, dict) and edit.get('template') == TEMPLATE
                and edit.get('runtime') == RUNTIME and edit.get('format') == [1080, 1920, 30]
                and edit.get('scene') and plan.get('segments') == [edit['scene']]
                and edit.get('source') == 'verified-local-mp4' and edit.get('max_frames') == 45
                and edit.get('timing') == 'approved-timeline' and edit.get('audio') == 'reuse-mix'
                and edit.get('captions') == ('embedded' if plan['feature'] == 'classic' else 'studio')):
            raise ValueError('Incompatible HyperFrames edit contract')
    effect = plan['effect']
    plate = BANK / (effect + '.mov')
    index = BANK / 'manifest.json'
    if BANK.is_symlink() or index.is_symlink() or index.stat().st_size > 4096:
        raise ValueError('Unsafe HyperFrames bank')
    manifest = json.loads(index.read_text())
    if (manifest.get('version') != VERSION or manifest.get('runtime') != RUNTIME
            or manifest.get('template') != TEMPLATE or manifest.get('files') != PLATES or plate.is_symlink()
            or plate.stat().st_size > 64*1024*1024):
        raise ValueError('HyperFrames build mismatch')
    with plate.open('rb') as f:
        if hashlib.file_digest(f, 'sha256').hexdigest() != manifest['files'][effect]:
            raise ValueError('HyperFrames effect checksum mismatch')
    return plate


def plan_for(ctx, feature):
    creative = ctx.pkg.get('creative') or {}
    settings = creative.get('settings') or {}
    nested, top = settings.get('hyperframes'), ctx.pkg.get('hyperframes')
    parallax_quote = (ctx.pkg.get('production') or {}).get('quote') or {}
    if ((nested is not None and top is not None and nested != top)
            or (feature == 'parallax' and top != parallax_quote.get('hyperframes'))):
        raise ValueError('Conflicting HyperFrames package and quote')
    plan = top if feature == 'parallax' else nested
    if plan is None:
        if (settings.get('hf_mode') or 'hyperframes' in settings or 'hyperframes' in ctx.pkg
                or 'hyperframes' in parallax_quote):
            raise ValueError('Missing HyperFrames plan in approved job')
        return None
    if (feature not in FEATURES or not isinstance(plan, dict) or plan.get('feature') != feature
            or os.getenv('HF_' + feature.upper() + '_ENABLED') != 'true'):
        raise ValueError('HyperFrames ปิดอยู่หรือไม่ตรงกับงาน เก็บผลเดิมไว้แล้ว')
    segments = plan.get('segments')
    if not (isinstance(segments, list) and 1 <= len(segments) <= 42 and
            all(isinstance(s, str) and 0 < len(s) <= 120 for s in segments)
            and len(set(segments)) == len(segments)):
        raise ValueError('Invalid HyperFrames segment selection')
    if feature == 'parallax':
        signed = ctx.pkg['production']['quote']
    else:
        row = ctx.db.one('SELECT revision,quote FROM creative_approvals WHERE job_id=%s',
                         (ctx.job['id'],))
        if not row or row['revision'] != creative['revision']:
            raise ValueError('Missing or stale HyperFrames approval')
        signed = row['quote']
    if signed.get('hyperframes') != plan:
        raise ValueError('HyperFrames plan does not match the approved quote')
    # Lemo spends half the compute envelope in the isolated scene executor.
    cost = signed.get('hf_cost') or {}
    estimate = cost.get('estimate_usd')
    allocations = (signed if feature == 'parallax' else creative).get('allocations') or {}
    cap = allocations.get('compute')
    if (cost.get('reason') or not all(type(x) in (int, float) and math.isfinite(x) and x > 0
                                      for x in (estimate, cap))
            or cap < estimate * (2 if feature == 'lemo' else 1)):
        raise ValueError('HyperFrames compute estimate exceeds the approved reservation')
    _plate(plan)
    return plan


@dataclass(frozen=True)
class Scene:
    """Media boundary. No provider inputs or generated code are executed here."""
    source: Path
    frames: int
    width: int = 1080
    height: int = 1920
    fps: int = 30


def streams(path):
    info = json.loads(sp.check_output(['ffprobe','-v','error','-protocol_whitelist','file',
        '-f','mov','-show_streams','-of','json',path], env=MEDIA_ENV, timeout=20))
    return info['streams']


def _inspect(path):
    videos = streams(path)
    if len(videos) != 1 or videos[0].get('codec_type') != 'video':
        raise ValueError('HyperFrames requires one video stream')
    video = videos[0]
    scene = Scene(path, int(video.get('nb_frames',0)))
    if (video['codec_name'] != 'h264' or video['width'] != scene.width or
            video['height'] != scene.height or video['pix_fmt'] not in ('yuv420p', 'yuvj420p') or
            video['avg_frame_rate'] != '30/1' or video['r_frame_rate'] != '30/1'
            or not 1 <= scene.frames <= 3600):
        raise ValueError('HyperFrames needs 1080×1920 CFR H.264 30 fps (max 120s)')
    return scene


def apply(input_path, output_path, plan, *, cache_dir=None, progress=None):
    """Compose a shot atomically. cache_dir is reserved for caller-managed checkpoints."""
    if Path(input_path).is_symlink() or not Path(input_path).is_file():
        raise ValueError('Missing or unsafe source scene')
    source, dest = Path(input_path).resolve(strict=True), Path(output_path).absolute()
    if source == dest.resolve() or dest.is_symlink():
        raise ValueError('Refusing to overwrite the source scene')
    plate = _plate(plan)
    scene = _inspect(source)
    dest.parent.mkdir(parents=True, exist_ok=True)
    if progress:
        progress(0.)
    with TemporaryDirectory(dir=dest.parent, prefix='.hf-') as tmp:
        result = Path(tmp) / 'composed.mp4'
        scale = min(1., scene.frames / 45)
        graph = (f'[1:v]scale={scene.width}:{scene.height}:flags=bicubic,format=yuva420p,'
                 f'setpts={scale:.7f}*(PTS-STARTPTS)[fx];'
                 '[0:v]setpts=PTS-STARTPTS[base];'
                 '[base][fx]overlay=eof_action=pass:repeatlast=0,format=yuv420p[out]')
        sp.run(['ffmpeg','-v','error','-nostdin','-xerror','-filter_complex_threads','2',
                '-threads','2','-protocol_whitelist','file','-f','mov','-i',source,
                '-threads','1','-protocol_whitelist','file','-f','mov','-i',plate,
                '-filter_complex',graph,'-map','[out]','-an','-map_metadata','-1',
                '-c:v','libx264','-preset','veryfast','-crf','20','-threads','2','-r','30',
                '-movflags','+faststart',result], env=MEDIA_ENV, timeout=240, check=True)
        if _inspect(result).frames != scene.frames:
            raise ValueError('HyperFrames altered the scene timing')
        os.replace(result, dest)
    if progress:
        progress(1.)
    return str(dest)
