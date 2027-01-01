"""Inspect an interrupted render without invoking readiness, a sandbox or a model."""
import hashlib
import json
import math
import os
import subprocess
import tempfile
from contextlib import nullcontext
from pathlib import Path
from fractions import Fraction
from datetime import datetime, timezone

import requests
from PIL import Image
from psycopg.types.json import Jsonb

from motion_worker import pipeline
from motion_worker.creative_ledger import AmbiguousCall, CallInProgress, UnusableReply, cache_key, digest, inspect_cache
from motion_worker.db import ClaimLost
from motion_worker.storage import sha256_file
from . import world
from .coding import DRAWING_SHARE, attempts, drawing_costs, generate_scene, in_progress, shared_source
from .previous import in_plan_order, take_over
from .render import artifact_prefix, executor_tls, extract, render_request, scene_specs
from .review import final_source
from .scene_providers import scene_brain
from .stage import active, kept, prepare
from .typography import LEGACY_VERSION

FILES = {'video.mp4': 'scene_video', **{f'preview-{i}.png': 'preview' for i in range(3)}, 'metadata.json': 'render_metadata'}
LIMIT = 96 * 1024 * 1024


def verify_video(path, duration):
    frames = math.ceil(duration * 30)
    try:
        probe = subprocess.run([
            'ffprobe', '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0',
            '-select_streams', 'v:0', '-count_frames', '-show_entries',
            'stream=width,height,nb_read_frames,codec_name,avg_frame_rate,duration', '-of', 'json', str(path),
        ], check=True, capture_output=True, timeout=90)
        stream = json.loads(probe.stdout)['streams'][0]
        actual = (stream['width'], stream['height'], int(stream['nb_read_frames']), stream['codec_name'])
        if (probe.stderr.strip() or actual != (1080, 1920, frames, 'h264') or Fraction(stream['avg_frame_rate']) != 30
                or abs(float(stream['duration']) - frames / 30) > 1 / 60):
            raise ValueError
    except (subprocess.SubprocessError, KeyError, IndexError, ValueError, ZeroDivisionError) as exc:
        raise ValueError('ตรวจ MP4 ไม่ผ่าน กรุณาตรวจขนาด ความยาว และจำนวนเฟรมของฉากเดิม') from exc


def verified_files(folder, duration):
    meta = json.loads((folder / 'metadata.json').read_text())
    frames = math.ceil(duration * 30)
    if (meta.get('width'), meta.get('height'), meta.get('fps'), meta.get('frames')) != (1080, 1920, 30, frames):
        raise ValueError('ข้อมูลกำกับไฟล์ไม่ตรงกับฉาก')
    verify_video(folder / 'video.mp4', duration)
    for i in range(3):
        with Image.open(folder / f'preview-{i}.png') as preview:
            if preview.format != 'PNG':raise ValueError('ภาพตัวอย่างไม่ใช่ PNG')
            preview.verify()
    return meta


def check_files(ctx, folder, keys, duration, sizes=None):
    if set(keys) != set(FILES):raise ValueError('รายการไฟล์ของฉากไม่ครบ')
    if sizes is None:
        sizes = {name: ctx.store.inspect_size(key) for name, key in keys.items()}
    if all(size is None for size in sizes.values()):return None
    if any(not size for size in sizes.values()) or sum(sizes.values()) > LIMIT:
        raise ValueError('พบไฟล์ฉากไม่ครบหรือขนาดผิดปกติ ตรวจไฟล์ก่อนซ่อม')
    for name, key in keys.items():
        path = folder / name
        ctx.store.get_file(key, str(path))
        row = ctx.db.one('SELECT sha256 FROM assets WHERE storage_key=%s AND sha256 IS NOT NULL LIMIT 1', (key,))
        if row and sha256_file(path) != row['sha256']:raise ValueError('ไฟล์ฉากไม่ตรงกับ SHA-256 ที่บันทึก')
    return verified_files(folder, duration)


def completed_result(ctx, call, artifacts, usage):
    value = {'artifacts': artifacts, 'asset_keys': list(artifacts.values()), 'usage': usage}
    if call:
        with ctx.db.lock, ctx.db.conn.transaction():
            c = ctx.db.conn
            c.execute("""UPDATE creative_calls SET result=%s,usage=coalesce(usage,'{}')||%s,status='complete',updated_at=now()
                         WHERE id=%s AND provider='executor' AND status IN ('started','uncertain')""",
                      (Jsonb(value), Jsonb(usage), call['id']))
            c.execute("""UPDATE creative_cache SET result=%s WHERE cache_key=%s AND result->>'owner'=%s""",
                      (Jsonb({'complete': True, 'value': value}), call['call_key'], str(call['job_id'])))
    return value


def inspect_render(ctx, payload):
    value, call = inspect_cache(ctx, 'compute', 'canvas2d', payload)
    # A complete cache entry no longer contains its owner. Rejoin the original
    # ledger before trusting an artifact path, including when the cache write was lost.
    if not call:
        key = cache_key('compute', 'canvas2d', payload)
        video_key = (value or {}).get('artifacts', {}).get('video.mp4')
        call = ctx.db.one("""SELECT * FROM creative_calls WHERE call_key=%s AND request_hash=%s
            AND provider='executor' AND category='compute' AND model='canvas2d'
            ORDER BY (result#>>'{artifacts,video.mp4}'=%s) DESC NULLS LAST, created_at LIMIT 1""", (key, digest(payload), video_key))
    if value and not call:
        raise AmbiguousCall('ไม่พบคำขอ executor ที่ยืนยันเจ้าของไฟล์ฉากนี้')
    return value or (call or {}).get('result'), call


def executor_state(ctx, call, value, identity, duration, seg, payload=None):
    """A missing receipt, lost response, stale lease or client timeout is never terminal proof."""
    if not call or (call['provider'],call['category'],call['model'])!=('executor','compute','canvas2d'):
        raise ValueError('การจองเดิมไม่ตรงกับ Canvas2D executor')
    folder = Path(ctx.path('inspection', identity, 'video.mp4')).parent
    request = call.get('render_request') or payload
    if request and (request.get('identity') != identity or digest(request) != call['request_hash']):
        raise ValueError('ลายเซ็นคำขอ executor ไม่ตรงกับฉาก')
    path = artifact_prefix(call['job_id'], identity, call['id'], request)
    keys = {name: f'{path}/{name}' for name in FILES}
    if value and value.get('artifacts') != keys:
        raise ValueError('ไฟล์ผลลัพธ์ไม่ตรงกับตำแหน่งของฉากและคำขอ executor เดิม')
    # The executor may already have published every object before cancellation.
    # Validate those exact bytes in place; use the archive for missing output.
    sizes = {name:ctx.store.inspect_size(key) for name,key in keys.items()} if value else None
    if sizes and all(sizes.values()):
        meta = check_files(ctx, folder, keys, duration, sizes)
        return 'completed', completed_result(ctx, call, keys, meta)
    # The durable archive can restore even a crash halfway through publishing individual files.
    rid = str(call['id'])
    prefix = f'lemo-receipts/{rid}/'
    archive_size = ctx.store.inspect_size(prefix + 'archive.tar')
    if archive_size is not None:
        if not 0 < archive_size <= LIMIT:raise ValueError('ขนาดไฟล์จาก executor ผิดปกติ')
        path = folder / 'archive.tar'
        ctx.store.get_file(prefix + 'archive.tar', str(path))
        extract(path.read_bytes(), folder)
        meta = verified_files(folder, duration)
        owner=ctx.db.one('SELECT id,episode_id FROM jobs WHERE id=%s',(call['job_id'],))
        for name,kind in FILES.items():
            path=folder/name
            signature=sha256_file(path)
            recorded=ctx.db.one('SELECT sha256 FROM assets WHERE job_id=%s AND storage_key=%s',(owner['id'],keys[name]))
            if recorded and recorded['sha256'] and recorded['sha256']!=signature:
                raise ValueError('ไฟล์จาก executor ไม่ตรงกับหลักฐานผลลัพธ์เดิม')
            ctx.store.put_file(keys[name],str(path))
            ctx.db.asset(owner,kind,keys[name],path.stat().st_size,signature,{'seg':seg})
    else:
        meta = check_files(ctx, folder, keys, duration, sizes)
    if meta is not None:
        return 'completed', completed_result(ctx, call, keys, meta)
    if value:raise ValueError('หาไฟล์ในรายการผลลัพธ์ที่เคยบันทึกไม่พบ')
    marker_size = ctx.store.inspect_size(prefix + 'stopped.json')
    if marker_size is not None:
        if not 0 < marker_size <= 2048:raise ValueError('หลักฐาน executor ผิดรูปแบบ')
        path = folder / 'stopped.json'
        ctx.store.get_file(prefix + 'stopped.json', str(path))
        marker = json.loads(path.read_text())
        if (marker.get('id'), marker.get('hash'), marker.get('state')) == (rid, call['request_hash'], 'stopped_without_output') and marker.get('sandbox_id'):
            return 'stopped', None
    if ctx.db.one('SELECT 1 FROM lemo_executor_attestations WHERE call_id=%s AND request_hash=%s', (rid, call['request_hash'])):
        return 'stopped', None
    url = os.getenv('LEMO_EXECUTOR_URL','').rstrip('/')
    if url.startswith('https://') and os.getenv('LEMO_EXECUTOR_TOKEN'):
        try:
            res = requests.get(url + '/operations/' + rid, headers={'Authorization': 'Bearer ' + os.environ['LEMO_EXECUTOR_TOKEN']},
                               verify=executor_tls(), allow_redirects=False, timeout=(4, 8))
            report = res.json() if res.status_code == 200 else {}
            if (report.get('id'), report.get('hash'), report.get('state')) == (rid, call['request_hash'], 'running'):
                return 'running', None
        except (ValueError, requests.RequestException):
            pass
    return 'unknown', None


def scene_result(ctx,seg,identity,source,result):
    return {'seg':seg,'identity':identity,'source_key':source['source_key'],'video_key':result['artifacts']['video.mp4'],
            'previews':[result['artifacts'][f'preview-{i}.png'] for i in range(3)],
            'typography_version':source.get('typography_version') or ctx.pkg['creative'].get('typography_version',LEGACY_VERSION),
            'metadata':result['usage'],'provenance':source.get('provenance',{}),**kept(ctx,seg)}


def written_source(ctx, scene, duration):
    """The saved code of a scene, from whichever approved attempt produced it."""
    try:
        return generate_scene(ctx,scene,duration,inspect_only=True)
    except UnusableReply as error:
        source=None if attempts(ctx)<2 else generate_scene(ctx,scene,duration,1,str(error),inspect_only=True)
        if not source:raise
        return source


def saved_source(ctx, scene, duration, identity, previous, lineage):
    source=written_source(ctx,scene,duration)
    if source:return final_source(ctx,scene['seg'],identity,source) or source
    # Pre-receipt jobs may have only the source asset + the hash of the compute payload.
    # A matching name alone cannot prove that asset was submitted to this renderer.
    assets=ctx.db.q("""SELECT storage_key,meta FROM assets WHERE job_id=ANY(%s::uuid[])
                        AND kind='lemo_source' AND meta->>'seg'=%s ORDER BY id DESC""",(lineage,scene['seg']))
    for asset in assets:
        payload=render_request(identity,asset['storage_key'],previous)
        result,call=inspect_render(ctx,payload)
        if result or call:
            return {'source_key':asset['storage_key'],'provenance':asset['meta'] or {}}
    return None


def inspect_job(ctx):
    creative = ctx.pkg['creative']
    audio = ctx.r.get('GENERATING_AUDIO', {})
    timeline = ctx.r.get('BUILDING_TIMELINE', {})
    if not all(key and ctx.store.inspect_size(key) for key in (audio.get('narration_key'), timeline.get('timeline_key'))):
        raise ValueError('ตรวจไฟล์เสียงหรือ timeline เดิมไม่ได้ กรุณากู้ไฟล์ก่อน')
    # Inspect the actual stored inputs even when a previous attempt left a local copy behind.
    voice_path = ctx.path('inspection', 'narration')
    timeline_path = ctx.path('timeline.json')
    for key, path in ((audio['narration_key'], voice_path), (timeline['timeline_key'], timeline_path)):
        ctx.store.get_file(key, path)
        manifest = ctx.db.one('SELECT sha256 FROM assets WHERE storage_key=%s AND sha256 IS NOT NULL LIMIT 1', (key,))
        if manifest and sha256_file(path) != manifest['sha256']:
            raise ValueError('ไฟล์เสียงหรือ timeline ไม่ตรงกับ checkpoint')
    voice = subprocess.run([
        'ffprobe', '-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', 'mp3,wav,mov,ogg,flac,aac',
        '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', voice_path,
    ], capture_output=True, timeout=30)
    if voice.returncode or not voice.stdout.strip():
        raise ValueError('อ่านเสียงบรรยายจาก checkpoint เดิมไม่ได้')
    T = json.loads(Path(timeline_path).read_text())
    specs = list(scene_specs(ctx, T))
    done, codes = take_over(ctx, specs)
    prior = ctx.r.get('LEMO_REPAIR', {}).get('quote', {})
    quote = {'brain': prior.get('brain') or scene_brain(creative), 'sources': {}, 'replaces': {}, 'render': [], 'render_identities': [],
             'write': [], 'reused': [], 'narration_key': audio['narration_key'], 'timeline_key': timeline['timeline_key'],
             'renderer_image': os.getenv('LEMO_SANDBOX_IMAGE'), 'package_hash': digest(ctx.pkg)}
    lineage = [str(ctx.job['id'])]
    if creative.get('reference_job'):lineage.append(str(creative['reference_job']))
    calls_seen, lost = set(), []
    for _, scene, duration, identity in specs:
        seg = scene['seg']
        saved = done.get(seg)
        if saved and saved['identity'] == identity:
            size = ctx.store.inspect_size(saved['video_key'])
            if not size or size > LIMIT:
                raise ValueError('หาไฟล์ฉากที่ผ่านแล้วไม่พบหรือขนาดผิดปกติ · ' + seg)
            manifest = ctx.db.one('SELECT sha256 FROM assets WHERE storage_key=%s AND sha256 IS NOT NULL LIMIT 1', (saved['video_key'],))
            local = ctx.path('inspection', identity, 'checkpoint.mp4')
            ctx.store.get_file(saved['video_key'], local)
            if manifest and sha256_file(local) != manifest['sha256']:
                raise ValueError('ไฟล์ฉากที่ผ่านแล้วไม่ตรงกับ checkpoint · ' + seg)
            verify_video(local, duration)
            quote['reused'].append(seg)
            continue
        previous=prior.get('replaces',{}).get(seg)
        # An approval that pays for new code of this scene has replaced the code of the earlier version.
        source = prior.get('sources', {}).get(seg) or (None if seg in prior.get('write', []) else codes.get(seg))
        spent = prior.get('spent', {}).get(seg)
        if not source:
            try:
                source = saved_source(ctx,scene,duration,identity,previous,lineage)
            except UnusableReply as error:
                spent = {'call_id':str(error.call_id),'reason':str(error)}
            except CallInProgress as error:
                return {'state':'running','seg':seg,'call_id':str(error.call['id']),'owner':str(error.call['job_id']),'message':f'{error} · {seg}'}
            except AmbiguousCall as error:
                if not error.call:raise
                # Nobody can still receive this answer. Asking again is a new paid request that the owner must approve.
                spent = {'call_id':str(error.call['id'])}
                lost.append(spent['call_id'])
        if source:
            if not ctx.store.inspect_size(source['source_key']):raise ValueError('ไม่พบ source ที่บันทึก · ' + seg)
            source_path=ctx.path('inspection',identity,'source.html')
            ctx.store.get_file(source['source_key'],source_path)
            signature=sha256_file(source_path)
            entry=ctx.db.one("SELECT sha256 FROM assets WHERE storage_key=%s AND kind='lemo_source' AND sha256 IS NOT NULL LIMIT 1",(source['source_key'],))
            if entry and signature!=entry['sha256']:raise ValueError('source ของฉากเปลี่ยน กรุณาตรวจไฟล์ต้นทาง · '+seg)
            quote['sources'][seg] = {**source,'sha256':signature}
            if previous:calls_seen.add(previous)
            payload = render_request(identity, source['source_key'], previous)
            value, call = inspect_render(ctx, payload)
            if value or call:
                if call:calls_seen.add(str(call['id']))
                try:
                    state, result = executor_state(ctx, call, value, identity, duration, seg, payload)
                except (ValueError, OSError, KeyError) as exc:
                    if ctx.job.get('status') != 'CANCELLED':
                        raise
                    # Preserve the request identity for the owner's next check.
                    reason = str(exc) if isinstance(exc, ValueError) and 'https:' not in str(exc) else type(exc).__name__
                    return {'state':'unknown','seg':seg,'call_id':str(call['id']),'owner':str(call['job_id']),
                            'request_hash':call['request_hash'],'message':'ตรวจไฟล์ฉาก '+seg+' ไม่ผ่าน · '+reason[:240]}
                if state in ('unknown', 'running'):
                    return {'state': state, 'seg': seg, 'call_id': str(call['id']), 'owner': str(call['job_id']),
                            'request_hash':call['request_hash'],'render_request':payload,
                            'verified':{'reused':list(quote['reused']),'source_sha256':signature,'narration':True,'timeline':True},
                            'message': ('executor ยืนยันว่าฉากยังทำงานอยู่' if state == 'running' else
                                        'ยังยืนยันผลไม่ได้ กรุณาตรวจสถานะ sandbox และไฟล์ผลลัพธ์ของคำขอเดิม') + ' · ' + seg}
                if result:
                    del quote['sources'][seg]  # A verified movie needs neither source generation nor rendering.
                    done[seg]=scene_result(ctx,seg,identity,source,result)
                    if ctx.job.get('status') == 'CANCELLED':
                        done[seg].update(executor_call_id=str(call['id']), request_hash=call['request_hash'])
                        ctx.r['LEMO_RENDER'] = in_plan_order(ctx, done)
                    else:
                        ctx.db.save_stage(ctx.job, 'LEMO_RENDER', in_plan_order(ctx, done))
                    quote['reused'].append(seg)
                    continue
                assigned=ctx.db.one("""SELECT a.job_id,d.id AS draft_id FROM lemo_replaced_calls r
                    JOIN lemo_repair_approvals a ON a.id=r.approval_id LEFT JOIN drafts d ON d.job_id=a.job_id
                    WHERE r.call_id=%s LIMIT 1""",(call['id'],))
                if assigned:
                    return {'state':'assigned','seg':seg,'owner':str(assigned['job_id']),'call_id':str(call['id']),
                            'draft_id':str(assigned['draft_id']) if assigned['draft_id'] else None,
                            'message':'คำขอนี้มีงานซ่อมที่อนุมัติแล้ว ติดตามผลจากงานซ่อมเดิม · '+seg}
                quote['replaces'][seg] = str(call['id'])
            elif previous:
                quote['replaces'][seg] = previous  # The approved replacement was never submitted.
            # Bind a new quote to the exact scene HTML after local preparation.
            # Completed clips and unsettled calls above keep their historical identity.
            prepared=prepare(ctx,seg,Path(source_path).read_text(),source.get('typography_version') or creative.get('typography_version',LEGACY_VERSION))
            prepared_hash=hashlib.sha256(prepared.encode()).hexdigest()
            quote['sources'][seg]['prepared_sha256']=prepared_hash
            rejected=prior.get('rewrite_sources',{}).get(seg,{})
            if not call and rejected.get('failed_prepared_sha256')==prepared_hash:
                return {'state':'unknown','seg':seg,'call_id':previous,
                        'message':'โค้ดที่เขียนซ่อมยังตรงกับฉากที่เริ่มวาดไม่ได้ กรุณาตรวจโค้ดฉากนี้ก่อนขอราคาใหม่ · '+seg}
            if call:
                owner=ctx.db.one("SELECT stage_results->'LEMO_SCENE_FAILURE' AS failure FROM jobs WHERE id=%s",(call['job_id'],))
                failure=(owner or {}).get('failure') or {}
                known=(failure.get('seg')==seg and failure.get('call_id')==str(call['id'])
                       and failure.get('request_hash')==call['request_hash'] and failure.get('prepared_sha256')==prepared_hash)
                if known and failure.get('error'):
                    # Should the owner have this scene written again, its painter is told what the renderer saw. The quote keeps it,
                    # because the next failure of this job takes the place of this one.
                    quote['sources'][seg]['stopped']=world.stopped(failure['error'],shared_source(ctx,seg) is None)
                if known and failure.get('reason')=='scene_ready_timeout':
                    failed_source=quote['sources'].pop(seg)
                    quote.setdefault('rewrite_sources',{})[seg]={**failed_source,'failed_prepared_sha256':prepared_hash}
                    quote['write'].append(seg)
        else:
            quote['write'].append(seg)
            if spent:quote.setdefault('spent',{})[seg]=spent
            if previous:
                # The approved rewrite of a stopped scene still has no code. Keep what it replaces.
                calls_seen.add(previous)
                quote['replaces'][seg]=previous
                quote.setdefault('rewrite_sources',{})[seg]=prior['rewrite_sources'][seg]
        quote['render'].append(seg)
        quote['render_identities'].append(identity)
    # A changed image, source, parent or cache key must not reinterpret an outstanding call as a fresh scene.
    outstanding = ctx.db.q("""SELECT c.id,c.provider,c.category,c.status,c.usage,c.updated_at,c.job_id FROM creative_calls c WHERE c.job_id=ANY(%s::uuid[])
        AND c.status IN ('reserved','started','uncertain') AND NOT EXISTS
        (SELECT 1 FROM lemo_replaced_calls r WHERE r.call_id=c.id)""", (lineage,))
    for call in outstanding:
        if str(call['id']) in calls_seen or str(call['id']) in lost or call['provider'] in ('infrastructure','elevenlabs'):
            # An interrupted composition is done again with the finished scenes. The voice is already saved when
            # scenes are drawn, so nothing waits for an older voice request.
            continue
        if call['category'] == 'coding' and not in_progress(ctx, call):
            # The request changed since then, for example with the drawing library. Its answer fits no scene.
            lost.append(str(call['id']))
            continue
        return {'state': 'unknown', 'call_id': str(call['id']), 'owner': str(call['job_id']),
                'message': 'มีคำขอเดิมที่ยังผูกกับผลลัพธ์ไม่ได้ ตรวจ ledger และไฟล์ของ ' + call['provider']}
    if lost:
        quote['lost'] = sorted(lost)
    if ctx.job.get('status') == 'CANCELLED':
        # A changed source/image or a lost cache row must not turn a completed
        # payment for this lineage into a new render offer.
        verified = {done[seg]['identity'] for seg in quote['reused']}
        wanted = {identity for *_, identity in specs}
        settled = ctx.db.q("""SELECT id,job_id,render_request FROM creative_calls c
            WHERE job_id=ANY(%s::uuid[]) AND provider='executor' AND model='canvas2d'
            AND category='compute' AND status IN ('complete','reconciled')
            AND NOT EXISTS(SELECT 1 FROM lemo_replaced_calls r WHERE r.call_id=c.id)""", (lineage,))
        for call in settled:
            identity = (call['render_request'] or {}).get('identity')
            if str(call['job_id']) != str(ctx.job['id']) and identity and identity not in wanted:
                continue  # The version before this one made another picture there.
            if str(call['id']) not in calls_seen and identity not in verified:
                return {'state':'unknown','call_id':str(call['id']),'owner':str(call['job_id']),
                        'message':'พบคำขอ executor ที่จบแล้ว แต่ยังยืนยันไฟล์กับฉากเดิมไม่ได้'}
    alloc = creative['allocations']
    n = len(T['timeline'])
    # Reuse the per-call ceilings from the original signed job. These are caps, not rates or actuals.
    quote['coding_cap_per_scene'] = alloc.get('coding',0)/(2*n)
    quote['render_cap_per_scene'] = alloc['compute']/(2*n)
    quote['composition_cap'] = alloc['compute']/2
    if creative.get('scene_review'):
        # As in the original approval, the second attempt lets the brain check and repair the scene it wrote.
        quote['scene_review'] = prior.get('scene_review') or creative['scene_review']
    drawings = len(quote['write']) * (2 if quote.get('scene_review') else 1)
    compute = (1 + len(quote['render'])/n) * alloc['compute']/2
    rates = (prior or creative).get('drawing_rates')
    if rates:
        quote['drawing_rates'] = rates
        # Drawing stops before its real cost passes the approved maximum. When a request really costs more than its ceiling,
        # an approval of the ceilings would stop again after one scene. Ask for all that is left, within the draft's maximum.
        share = (creative['max_usd'] - compute) / max(drawings, 1)
        priced = drawing_costs(ctx)
        # Only the first scene of a film without any code costs as much as its world. That one counts for all of them.
        paints = active(creative) and not done and not quote['sources']
        quote['coding_cap_per_scene'] = max(quote['coding_cap_per_scene'], min(share, (priced.dearest if paints else priced.scene)/DRAWING_SHARE))
    quote['allocations'] = {'coding': drawings * quote['coding_cap_per_scene'], 'compute': compute}
    quote['max_usd'] = sum(quote['allocations'].values())
    if rates:
        quote['max_usd'] = min(quote['max_usd'], creative['max_usd'])  # The sum of the shares can round up past it.
    quote['compose'] = True
    if ctx.r.get('LEMO_REPAIR'):
        # The same work after a failed repair is a new decision, not a second click on the old one.
        quote['follows_approval'] = ctx.r['LEMO_REPAIR']['approval_id']
    if ctx.job.get('status') == 'CANCELLED':
        # Even an identical remaining scope needs a new approval after cancellation.
        quote['cancellation_id'] = ctx.r['LEMO_RECOVERY']['cancellation_id']
    return {'state': 'awaiting_approval', 'revision': digest(quote), 'quote': quote,
            'message': 'ตรวจไฟล์เดิมแล้ว กรุณาตรวจวงเงินเฉพาะงานที่เหลือก่อนเริ่มซ่อม'}


def confirm_replacement(ctx, authorization, *, only_seg=None):
    """Inspect all replacements before readiness, or the next scene before paid work."""
    quote=authorization['quote']
    if only_seg is None:
        # A server from before this list approves it without closing these requests, and then no new version could be made.
        for call in quote.get('lost',[]):
            ctx.db.q("INSERT INTO lemo_replaced_calls(call_id,approval_id) VALUES(%s,%s) ON CONFLICT DO NOTHING",(call,authorization['approval_id']))
    if not quote.get('replaces'):return True
    done={s['seg']:s for s in ctx.r.get('LEMO_RENDER',{}).get('scenes',[])}
    restored=False
    for _,scene,duration,identity in scene_specs(ctx,pipeline.load_timeline(ctx)):
        seg=scene['seg']
        if only_seg is not None and seg!=only_seg:continue
        if seg not in quote['replaces'] or done.get(seg,{}).get('identity')==identity:continue
        call=ctx.db.one("""SELECT c.* FROM creative_calls c JOIN lemo_replaced_calls r ON r.call_id=c.id
                           WHERE c.id=%s AND r.approval_id=%s""",(quote['replaces'][seg],authorization['approval_id']))
        if not call:raise ValueError('ไม่พบการจองฉากที่ผูกกับใบอนุมัติ')
        state,result=executor_state(ctx,call,call['result'],identity,duration,seg)
        if state=='stopped':continue
        if not result:
            report={'state':state,'seg':seg,'owner':str(call['job_id']),'call_id':str(call['id']),
                    'message':'สถานะ executor เปลี่ยน กรุณาตรวจคำขอเดิมก่อนซ่อม · '+seg}
            ctx.db.save_stage(ctx.job,'LEMO_RECOVERY',report);ctx.db.fail(ctx.job,report['message'],True)
            return False
        source=quote['sources'].get(seg) or quote['rewrite_sources'][seg]
        done[seg]=scene_result(ctx,seg,identity,source,result)
        ctx.db.save_stage(ctx.job,'LEMO_RENDER',in_plan_order(ctx,done))
        restored=True
    if restored:
        record_inspection(ctx)
        return False
    return True


def record_inspection(ctx):
    cancelled = ctx.job.get('status') == 'CANCELLED'
    previous_dir = ctx.dir
    with (tempfile.TemporaryDirectory(prefix='inspection-', dir=previous_dir) if cancelled else nullcontext(previous_dir)) as directory:
        ctx.dir = directory
        try:
            report = inspect_job(ctx)
        except ClaimLost:
            raise
        except Exception as exc:
            # Do not expose transport details (including signed URLs) in event logs.
            reason = str(exc) if isinstance(exc,(AmbiguousCall,ValueError)) and 'https:' not in str(exc) else type(exc).__name__
            report = {'state': 'unknown', 'message': 'ยังยืนยันผลไม่ได้ ตรวจไฟล์และหลักฐาน executor · ' + reason[:400]}
        finally:
            ctx.dir = previous_dir
    report['checked_at'] = datetime.now(timezone.utc).isoformat()
    if not cancelled:
        ctx.db.save_stage(ctx.job, 'LEMO_RECOVERY', report)
        ctx.db.fail(ctx.job, report['message'], True)
        return
    cancellation = ctx.r['LEMO_RECOVERY']['cancellation_id']
    token = ctx.r['LEMO_ACTIVITY']['claimed_at']
    report['cancellation_id'] = cancellation
    scenes = ctx.r.get('LEMO_RENDER', {}).get('scenes', [])
    restored = [s['seg'] for s in scenes if s.get('executor_call_id')]
    report['recovered_scenes'] = restored
    # Publish the checkpoint and quote together without opening the production queue.
    with ctx.db.lock, ctx.db.conn.transaction():
        saved = ctx.db.conn.execute("""UPDATE jobs SET stage_results=stage_results||%s,
            locked_by=NULL,locked_until=NULL,updated_at=now()
            WHERE id=%s AND status='CANCELLED' AND locked_until>now()
            AND stage_results#>>'{LEMO_RECOVERY,state}'='inspect'
            AND stage_results#>>'{LEMO_RECOVERY,cancellation_id}'=%s
            AND stage_results#>>'{LEMO_ACTIVITY,claimed_at}'=%s RETURNING id""",
            (Jsonb({'LEMO_RENDER': {'scenes':scenes}, 'LEMO_RECOVERY':report}), ctx.job['id'], cancellation, token))
        if not saved.fetchone():
            raise ClaimLost()
        ctx.db.conn.execute("""INSERT INTO job_events(job_id,status,level,message,data)
            VALUES(%s,'CANCELLED','info',%s,%s)""", (ctx.job['id'], 'ตรวจไฟล์ของงานที่ยกเลิกแล้ว',
                Jsonb({'state':report['state'],'recovered_scenes':restored,'provider_requests':0,'provider_credits':0})))
    ctx.r['LEMO_RECOVERY'] = report
