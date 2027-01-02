import hashlib, io, json, os, re, tarfile
from pathlib import Path
import requests
from motion_worker import pipeline, rendering, timeline
from motion_worker.creative_ledger import digest, cached_call, Ledger
from motion_worker.storage import sha256_file
from .coding import generate_scene, write_scene
from .activity import ClaimLost, record_activity
from .scene_providers import KEYS, scene_brain
from .catalog import style_spec
from .previous import in_plan_order, take_over
from . import lettering, stage, subtitles, typography, transitions


def executor_tls():
    """Trust an explicitly provisioned private CA without disabling TLS checks."""
    certificate=os.environ.get('LEMO_EXECUTOR_CA_PEM')
    if not certificate:return True
    import tempfile
    path=Path(tempfile.gettempdir())/('lemo-executor-ca-'+hashlib.sha256(certificate.encode()).hexdigest()+'.pem')
    if not path.exists():
        with open(path,'x') as out:out.write(certificate)
    return str(path)


class ExecutorTemporarilyUnavailable(RuntimeError):
    """Only an executor readiness check, before this attempt sends provider work."""

class SceneFailed(RuntimeError):
    """The sandbox ran this scene and its own code failed. `reason` is what the renderer saw."""
    def __init__(self,message,reason=None):
        super().__init__(message)
        self.reason=reason or message

class SceneStartupTimeout(SceneFailed):
    """The authenticated executor saw this scene miss its READY deadline."""

class RepairInspectionUpdated(Exception):
    """The original output or status changed and the worker already recorded it."""

def recheck_replacement(ctx, seg):
    from .recovery import confirm_replacement
    if not confirm_replacement(ctx,ctx.r['LEMO_REPAIR'],only_seg=seg):
        raise RepairInspectionUpdated()


_READINESS_REASONS = {
    'executor_auth': 'executor ปฏิเสธข้อมูลยืนยันตัวตนของ worker',
    'executor_config': 'ตั้งค่า executor ไม่ครบ',
    'executor_busy': 'executor กำลังตรวจหรือเรนเดอร์งานอื่น',
    'gateway_unavailable': 'เกตเวย์ของ executor ยังไม่พร้อม',
    'executor_rate_limited': 'executor จำกัดจำนวนคำขอชั่วคราว',
    'sandbox_unavailable': 'Railway Sandbox ยังไม่พร้อมหรือขาดการเชื่อมต่อ',
    'runtime_unavailable': 'Docker ใน Sandbox ที่เพิ่งเปิดยังไม่พร้อม',
    'runtime_timeout': 'ตรวจ runtime ของ Sandbox เกินเวลารอ',
    'sandbox_authorization': 'Railway ปฏิเสธสิทธิ์ใช้งาน Sandbox',
    'checkpoint_restore_failed': 'เปิด Sandbox จาก checkpoint ไม่สำเร็จ',
    'sandbox_network_policy': 'Sandbox ไม่ผ่านเงื่อนไขแยกเครือข่าย',
    'renderer_image_mismatch': 'อิมเมจของ renderer ไม่ตรงกับที่อนุมัติ',
    'runtime_limits_unverified': 'ยืนยันขีดจำกัดทรัพยากรของ Sandbox ไม่สำเร็จ',
    'runtime_probe_failed': 'executor ยืนยันความพร้อมของ runtime ไม่สำเร็จ',
}
_RETRYABLE_READINESS = {
    'executor_busy': {409}, 'gateway_unavailable': {502, 504}, 'executor_rate_limited': {429},
    'runtime_unavailable': {503}, 'runtime_timeout': {503}, 'sandbox_unavailable': {503},
}


def preflight(ctx):
    """Configuration/security checks happen before any paid narration or coding."""
    style_spec(ctx.pkg['creative']['selection']['selected']['id'])
    approved=getattr(ctx,'r',{}).get('LEMO_REPAIR',{}).get('quote')
    creative=ctx.pkg['creative']
    stage.check(creative)
    if creative.get('scene_brain'):
        signed=ctx.db.one('SELECT revision,quote FROM creative_approvals WHERE job_id=%s',(ctx.job['id'],))
        if (not signed or signed['revision']!=creative.get('revision')
                or any(signed['quote'].get(k)!=creative.get(k)
                       for k in ('scene_brain','writing_brain','visual_version','scene_review','drawing_rates','stage_version'))):
            raise RuntimeError('สมองเขียนฉากของงานไม่ตรงกับใบอนุมัติ ต้องขอราคาใหม่')
    provider=(approved.get('brain') if approved else scene_brain(creative))['provider']
    if (not approved or approved['write']) and not os.environ.get(KEYS[provider]):raise RuntimeError(f'{provider} ยังไม่ได้ตั้งค่าบน lemo-worker')
    if 'GENERATING_AUDIO' not in getattr(ctx,'r',{}) and not os.environ.get('ELEVENLABS_API_KEY'):
        raise RuntimeError('ตั้งค่า ElevenLabs ก่อนสร้างเสียง')
    url=os.environ.get('LEMO_EXECUTOR_URL','').rstrip('/')
    image=os.environ.get('LEMO_SANDBOX_IMAGE')
    token=os.environ.get('LEMO_EXECUTOR_TOKEN')
    if not (url and image and token):raise RuntimeError('ตั้งค่า URL, token และอิมเมจของ executor ให้ครบก่อนผลิต')
    if not url.startswith('https://') and os.environ.get('LEMO_DEVELOPMENT')!='true':raise RuntimeError('Executor requires authenticated TLS')
    try:
        response=requests.get(url+'/ready',headers={'Authorization':'Bearer '+token},
                              timeout=(10,150),verify=executor_tls(),allow_redirects=False)
    except requests.exceptions.SSLError:
        raise RuntimeError('ยืนยัน TLS ของ executor ไม่สำเร็จ ตรวจใบรับรองและชื่อโฮสต์ · รอบนี้ยังไม่เรียกผู้ให้บริการผลิต') from None
    except (requests.Timeout, requests.ConnectionError):
        raise ExecutorTemporarilyUnavailable('เชื่อมต่อ executor เพื่อตรวจความพร้อมไม่สำเร็จ · รอบนี้ยังไม่เรียกผู้ให้บริการผลิต') from None
    try:
        body=response.json()
    except ValueError:
        body=None
    ready=body if isinstance(body,dict) else {}
    status=response.status_code
    if status==200:
        if ready.get('ready') is True and ready.get('image')==image:
            ctx.render_receipts=ready.get('render_receipts')==1
            needs_receipt=ctx.pkg['creative'].get('render_receipt_version')==1 or approved and approved.get('render')
            if needs_receipt and (not ctx.render_receipts or not hasattr(getattr(ctx,'store',None),'signed_put')):
                raise RuntimeError('executor ยังไม่พร้อมบันทึกผลการเรนเดอร์ ตรวจเวอร์ชัน Function และ LEMO_RECEIPT_BUCKET_ORIGIN')
            return
        code='renderer_image_mismatch' if ready.get('ready') is True else 'runtime_probe_failed'
    else:
        code=ready.get('code')
        # A proxy can supply its own error body for gateway or rate-limit responses.
        if status in (401,403):code='executor_auth'
        elif status in (502,504):code='gateway_unavailable'
        elif status==429:code='executor_rate_limited'
        elif code is None:
            # Also handle the original executor before its structured codes.
            if status==409 and ready.get('error')=='Renderer busy; retain job checkpoint':code='executor_busy'
            elif status==503 and ready.get('error')=='Executor not configured':code='executor_config'
    if not isinstance(code,str) or code not in _READINESS_REASONS:code='runtime_probe_failed'
    message=f'ตรวจความพร้อม executor ไม่ผ่าน (HTTP {status}, {code}) · {_READINESS_REASONS[code]} · รอบนี้ยังไม่เรียกผู้ให้บริการผลิต'
    if status in _RETRYABLE_READINESS.get(code,()):raise ExecutorTemporarilyUnavailable(message)
    raise RuntimeError(message)


def extract(data, folder):
    allowed={'video.mp4','preview-0.png','preview-1.png','preview-2.png','metadata.json'}
    if len(data)>96*1024*1024:raise ValueError('Renderer output too large')
    with tarfile.open(fileobj=io.BytesIO(data),mode='r:') as archive:
        members=archive.getmembers()
        if {m.name for m in members}!=allowed or len(members)!=len(allowed) or sum(m.size for m in members)>96*1024*1024 or any(not m.isfile() for m in members):raise ValueError('Unsafe renderer archive')
        Path(folder).mkdir(parents=True,exist_ok=True)
        for member in members:(Path(folder)/member.name).write_bytes(archive.extractfile(member).read())


def scene_error(failure):
    """The scene's own exception, without the stack and the sandbox state around it."""
    named=re.findall(r'(?m)^\s*((?:page\.\w+: )?(?:[A-Z]\w*)?Error: .+)$',failure)
    return (named[-1] if named else failure[-400:]).strip()[:400]


def remote_render(spec, folder):
    url=os.environ['LEMO_EXECUTOR_URL'].rstrip('/')
    if not url.startswith('https://') and os.environ.get('LEMO_DEVELOPMENT')!='true':raise RuntimeError('Executor requires authenticated TLS')
    with requests.post(url+'/render',json=spec,headers={'Authorization':'Bearer '+os.environ['LEMO_EXECUTOR_TOKEN']},timeout=(15,390),verify=executor_tls(),stream=True,allow_redirects=False) as r:
        if not r.ok:
            if r.status_code==422:
                try:
                    failure=r.json().get('error')
                except (ValueError,AttributeError):
                    failure=None
                if isinstance(failure,str) and failure.startswith('Sandbox render failed:'):
                    if re.search(r'\npage\.waitForFunction: Timeout \d+ms exceeded\.\s+at /renderer/render\.mjs:',failure):
                        raise SceneStartupTimeout('ฉากเริ่มวาดภาพไม่ทันเวลาที่ renderer กำหนด กรุณาตรวจผลคำขอเดิม',
                                                  'window.render was not callable or window.READY was not true within 15 seconds')
                    # The sandbox can also fail before it starts any scene code. Those messages never name the harness.
                    if 'Render execution time exceeded' in failure:
                        raise SceneFailed('Renderer: '+r.text[:1800],'rendering took longer than 300 seconds')
                    if '/renderer/render.mjs:' in failure:
                        raise SceneFailed('Renderer: '+r.text[:1800],scene_error(failure))
            raise RuntimeError('Renderer: '+r.text[:1800])
        data=bytearray()
        for chunk in r.iter_content(65536):
            data.extend(chunk)
            if len(data)>96*1024*1024:raise RuntimeError('Renderer output limit')
    extract(bytes(data),folder)


def scene_specs(ctx,T):
    creative=ctx.pkg['creative']
    text_version=creative.get('typography_version',typography.LEGACY_VERSION)
    for i,scene in enumerate(creative['selection']['plan']['scenes']):
        seg=T['timeline'][i];start=0 if i==0 else seg['s'];end=T['timeline'][i+1]['s'] if i+1<len(T['timeline']) else T['end'];duration=end-start
        identity_data={'scene':scene,'identity':creative['selection']['plan']['identity'],'script':ctx.pkg['script'][i],'duration':duration,'nonce':creative.get('scene_nonces',{}).get(scene['seg']),'typography':text_version}
        if text_version != typography.LEGACY_VERSION:identity_data['style']=creative['selection']['selected']['id']
        if creative.get('visual_version') == transitions.VERSION:
            identity_data.update(visual_version=transitions.VERSION, scene_brain=scene_brain(creative),
                                 storyboard=ctx.pkg.get('storyboard'), directions=creative['selection']['plan']['scenes'],
                                 character_notes=creative.get('character_notes'))
        if stage.active(creative):identity_data['stage']=stage.directed(creative['selection']['plan'],T,i)
        yield i,scene,duration,digest(identity_data)


def render_request(identity,source_key,previous=None):
    payload={'identity':identity,'attempt':0,'source_key':source_key,'renderer_image':os.environ.get('LEMO_SANDBOX_IMAGE')}
    if previous:payload['repair_of']=previous
    return payload


def artifact_prefix(job_id,identity,call_id,payload):
    prefix=f'jobs/{job_id}/lemo/{identity}'
    return prefix+'/repairs/'+str(call_id) if (payload or {}).get('repair_of') else prefix


def stage_render(ctx, render=remote_render, code=generate_scene):
    T=pipeline.load_timeline(ctx);creative=ctx.pkg['creative']
    text_version=creative.get('typography_version',typography.LEGACY_VERSION)
    specs=list(scene_specs(ctx,T));done,codes=take_over(ctx,specs);parts=[]
    repair=ctx.r.get('LEMO_REPAIR',{}).get('quote',{})
    for i,scene,duration,identity in specs:
        previous=done.get(scene['seg'])
        if previous and previous['identity']==identity:
            parts.append(ctx.fetch(previous['video_key'],ctx.path('renders',identity,digest(previous['video_key']),'video.mp4')));continue
        seg_id=scene['seg']
        if repair and identity not in repair['render_identities']:
            raise RuntimeError('ฉากเปลี่ยนหลังยืนยันราคา กรุณาตรวจใหม่')
        replacement=repair.get('replaces',{}).get(seg_id)
        source=repair.get('sources',{}).get(seg_id) if repair else codes.get(seg_id)
        record_activity(ctx,'preparing',seg_id)
        if source is None:
            if repair and seg_id not in repair['write']:raise RuntimeError('การเขียนฉากอยู่นอกใบอนุมัติ')
            if replacement:recheck_replacement(ctx,seg_id)
            record_activity(ctx,'writing',seg_id)
            source=write_scene(ctx,scene,duration,code)
            if creative.get('scene_review'):
                from .review import reviewed_scene
                source=reviewed_scene(ctx,scene,duration,identity,source,T['timeline'][i],0 if i==0 else T['timeline'][i]['s'],render)
            record_activity(ctx,'preparing',seg_id)
        source_id=digest(source['source_key'])
        folder=ctx.path('renders',identity,source_id)
        local=ctx.path('source',source_id+'.html')
        if source.get('sha256'):
            ctx.store.get_file(source['source_key'],local)
            if sha256_file(local)!=source['sha256']:raise ValueError('source เปลี่ยนหลังยืนยันใบราคาซ่อม · '+seg_id)
        html=Path(ctx.fetch(source['source_key'],local)).read_text()
        # Code from an earlier version keeps the text rules it was drawn with.
        scene_text=source.get('typography_version') or text_version
        html=stage.prepare(ctx,seg_id,html,scene_text)
        prepared_hash=hashlib.sha256(html.encode()).hexdigest()
        if source.get('prepared_sha256') and prepared_hash!=source['prepared_sha256']:
            raise RuntimeError('โค้ดพร้อมเรนเดอร์เปลี่ยนหลังยืนยันใบราคา กรุณาตรวจฉากเดิมอีกครั้ง · '+seg_id)
        rewrite=repair.get('rewrite_sources',{}).get(seg_id,{})
        if prepared_hash==rewrite.get('failed_prepared_sha256'):
            raise RuntimeError('โค้ดพร้อมเรนเดอร์ยังเหมือนฉากที่เริ่มวาดไม่ได้ กรุณาตรวจอีกครั้งก่อนเรนเดอร์ · '+seg_id)
        render_name=identity+('-'+source_id if repair else '')+'-render.html'
        rendered_source=ctx.path('source',render_name);Path(rendered_source).write_text(html)
        rendered_source_key=ctx.save('lemo_render_source',rendered_source,meta={'seg':scene['seg'],'typography_version':scene_text})
        # Readiness, earlier scenes and an approved rewrite can take minutes.
        # Reconcile again before creating this scene's executor reservation.
        if replacement:recheck_replacement(ctx,seg_id)
        record_activity(ctx,'rendering',seg_id)
        try:
            cap=creative['allocations']['compute']/(len(T['timeline'])*2)
            payload=render_request(identity,source['source_key'],replacement)
            rendered_here=False
            def run(reservation):
                nonlocal rendered_here
                record_activity(ctx,'rendering',seg_id,reservation)
                spec={'html':html,'duration':duration,'width':1080,'height':1920,'fps':30}
                if getattr(ctx,'render_receipts',False):
                    prefix=f'lemo-receipts/{reservation}/'
                    spec['receipt']={'id':str(reservation),'hash':digest(payload),
                                     'archive':ctx.store.signed_put(prefix+'archive.tar'),'stopped':ctx.store.signed_put(prefix+'stopped.json')}
                try:
                    render(spec,folder)
                except SceneFailed as error:
                    late=isinstance(error,SceneStartupTimeout)
                    if late or stage.active(creative):
                        # Startup evidence identifies the input. Only a separately verified
                        # stop receipt or an existing artifact can settle this reservation.
                        ctx.db.save_stage(ctx.job,'LEMO_SCENE_FAILURE',{
                            'reason':'scene_ready_timeout' if late else 'scene_stopped','seg':seg_id,'call_id':str(reservation),
                            'request_hash':digest(payload),'prepared_sha256':prepared_hash,**({} if late else {'error':error.reason}),
                        })
                    raise
                artifacts={}
                prefix=artifact_prefix(ctx.job['id'],identity,reservation,payload)
                for name,kind in [('video.mp4','scene_video'),('preview-0.png','preview'),('preview-1.png','preview'),('preview-2.png','preview'),('metadata.json','render_metadata')]:
                    artifacts[name]=ctx.save(kind,str(Path(folder)/name),f'{prefix}/{name}',meta={'seg':scene['seg']})
                rendered_here=True
                return {'artifacts':artifacts,'asset_keys':list(artifacts.values()),'usage':json.loads((Path(folder)/'metadata.json').read_text())}
            rendered=cached_call(ctx,'compute','canvas2d',payload,cap,run)
            if not rendered_here:
                for name,key in rendered['artifacts'].items():ctx.store.get_file(key,str(Path(folder)/name))
        except ClaimLost:
            raise
        except Exception as exc:
            # Never silently spend a second code attempt after a render failure.
            # Preserve source/paid assets; owner can inspect and explicitly regenerate.
            raise RuntimeError(f"Scene {scene['seg']} failed ({type(exc).__name__}): {str(exc)[:1800]}; source retained for targeted repair") from exc
        item={'seg':scene['seg'],'identity':identity,'source_key':source['source_key'],'render_source_key':rendered_source_key,'typography_version':scene_text,'video_key':rendered['artifacts']['video.mp4'],'previews':[rendered['artifacts'][f'preview-{j}.png'] for j in range(3)],'metadata':rendered['usage'],'provenance':source.get('provenance',{}),**stage.kept(ctx,seg_id)}
        done[scene['seg']]=item;ctx.db.save_stage(ctx.job,'LEMO_RENDER',in_plan_order(ctx,done))
        ctx.db.status(ctx.job,'RENDERING','RENDERING',.25+.5*(i+1)/len(T['timeline']),f"Lemo rendered {i+1}/{len(T['timeline'])}")
        parts.append(str(Path(folder)/'video.mp4'))
    record_activity(ctx,'composing')
    return Ledger(ctx).execute('lemo-composition-'+caption_version(creative),'infrastructure','ffmpeg','compute',{'scenes':[s['identity'] for s in in_plan_order(ctx,done)['scenes']],'timeline':T,'captions':caption_version(creative)},creative['allocations']['compute']/2,lambda _:compose_video(ctx,T,parts))


def compose_video(ctx,T,parts):
    import time
    started=time.monotonic()
    creative=ctx.pkg.get('creative',{})
    precise=creative.get('visual_version')==transitions.VERSION
    raw=parts if precise else rendering.concat(parts,ctx.path('raw.mp4'))
    Path(ctx.path('subtitles.srt')).write_text(timeline.srt(T['timeline'],T['end']))
    silent=(subtitles.burn(raw,T,ctx.dir,scenes=creative['selection']['plan']['scenes'],**lettering.film(creative,T))
            if precise else subtitles.burn(raw,T,ctx.dir))
    captions_key=ctx.save('captions',ctx.path('subtitles.ass'),ctype='text/x-ssa')
    mix,*_=pipeline.do_mix(ctx,T)
    # Mix length is already exactly T.end. -shortest can drop trailing B-frames / AAC packets.
    final=rendering.mux(silent,mix,ctx.path('final.mp4'),**({'shortest':False} if precise else {}))
    if precise:transitions.verify(final,T)
    scenes=ctx.r.get('LEMO_RENDER',{}).get('scenes',[])
    text_versions={scene.get('typography_version') for scene in scenes}
    text_version=next(iter(text_versions)) if len(text_versions)==1 else None
    return {'silent_key':ctx.save('video_silent',silent),'final_key':ctx.save('video',final),'captions_key':captions_key,'caption_version':caption_version(creative),'typography_version':text_version,'missing_words':[],'frames':transitions.boundaries(T)[-1] if precise else round(T['end']*30),'usage':{'wall_seconds':time.monotonic()-started}}


def caption_version(creative):
    """How the words of this clip are written. A story in one world has its own lettering instead of captions."""
    return lettering.VERSION if stage.active(creative) else subtitles.VERSION


def stage_recompose(ctx):
    """Caption-only repair cannot reach code generation, executor, or audio providers."""
    if ctx.r.get('CAPTION_REPAIR',{}).get('version')!=caption_version(ctx.pkg['creative']):
        raise RuntimeError('Unsupported caption repair version')
    for name in ('GENERATING_AUDIO','BUILDING_TIMELINE','LEMO_RENDER'):
        if not ctx.r.get(name):raise RuntimeError('Missing cached stage for caption-only repair: '+name)
    T=pipeline.load_timeline(ctx)
    scenes={s['seg']:s for s in ctx.r['LEMO_RENDER']['scenes']}
    parts=[]
    for scene in ctx.pkg['creative']['selection']['plan']['scenes']:
        record_activity(ctx,'preparing',scene['seg'])
        saved=scenes.get(scene['seg'])
        if not saved or not ctx.store.exists(saved['video_key']):
            raise RuntimeError('Cached scene missing; caption repair will not regenerate it')
        parts.append(ctx.fetch(saved['video_key'],ctx.path('cached-scenes',saved['identity']+'.mp4')))
    record_activity(ctx,'composing')
    result=compose_video(ctx,T,parts)
    ctx.db.event(ctx.job['id'],'Updated captions using saved scene videos and audio; no provider generation',{'caption_version':caption_version(ctx.pkg['creative']),**result['usage']},status='RENDERING')
    return result


def stage_retype(ctx, render=remote_render):
    """Re-render saved source in the verified sandbox. Never regenerate code or audio."""
    repair=ctx.r.get('TYPOGRAPHY_REPAIR',{})
    text_version=repair.get('version')
    if text_version not in typography.REPAIR_VERSIONS:raise RuntimeError('Unsupported scene typography repair')
    original={s['seg']:s for s in repair['previous']['LEMO_RENDER']['scenes']}
    plan=ctx.pkg['creative']['selection']['plan']['scenes']
    if not all(s['seg'] in original and ctx.store.exists(original[s['seg']]['source_key']) for s in plan):
        raise RuntimeError('Saved source missing; typography repair will not call the coding model')
    T=pipeline.load_timeline(ctx);parts=[]
    done={s['seg']:s for s in ctx.r.get('LEMO_RENDER',{}).get('scenes',[])}
    for i,scene in enumerate(plan):
        old=original[scene['seg']]
        record_activity(ctx,'preparing',scene['seg'])
        raw=Path(ctx.fetch(old['source_key'],ctx.path('original-source',scene['seg']+'.html'))).read_text()
        # The old helper that this repair rewrites was never part of a stage. Its scenes only need the newer letters.
        clean=raw if stage.active(ctx.pkg['creative']) else typography.repair_source(raw)
        start=0 if i==0 else T['timeline'][i]['s']
        end=T['timeline'][i+1]['s'] if i+1<len(T['timeline']) else T['end']
        duration=end-start
        directed=stage.timed(ctx,scene['seg'])
        identity=digest({'source':digest(clean),'duration':duration,'typography':text_version,'renderer':os.environ.get('LEMO_SANDBOX_IMAGE'),**({'stage':directed} if directed else {})})
        saved=done.get(scene['seg'])
        if saved and saved['identity']==identity:
            parts.append(ctx.fetch(saved['video_key'],ctx.path('renders',identity,'video.mp4')));continue
        source=ctx.path('source',identity+'.html');Path(source).write_text(clean)
        source_key=ctx.save('lemo_source',source,meta={'seg':scene['seg'],'original_source_key':old['source_key'],'repair':'typography'})
        html=stage.prepare(ctx,scene['seg'],clean,text_version)
        source=ctx.path('source',identity+'-render.html');Path(source).write_text(html)
        render_source_key=ctx.save('lemo_render_source',source,meta={'seg':scene['seg'],'typography_version':text_version})
        folder=ctx.path('renders',identity)
        record_activity(ctx,'rendering',scene['seg'])
        render({'html':html,'duration':duration,'width':1080,'height':1920,'fps':30},folder)
        artifacts={}
        for name,kind in [('video.mp4','scene_video'),('preview-0.png','preview'),('preview-1.png','preview'),('preview-2.png','preview'),('metadata.json','render_metadata')]:
            artifacts[name]=ctx.save(kind,str(Path(folder)/name),f'{ctx.prefix}/lemo/{identity}/{name}',meta={'seg':scene['seg']})
        done[scene['seg']]={**old,'identity':identity,'source_key':source_key,'original_source_key':old['source_key'],'render_source_key':render_source_key,'typography_version':text_version,'video_key':artifacts['video.mp4'],'previews':[artifacts[f'preview-{j}.png'] for j in range(3)],'metadata':json.loads((Path(folder)/'metadata.json').read_text())}
        ctx.db.save_stage(ctx.job,'LEMO_RENDER',{'scenes':list(done.values())})
        ctx.db.status(ctx.job,'RENDERING','RENDERING',.25+.5*(i+1)/len(plan),f"Updated all scene text {i+1}/{len(plan)} using saved source")
        parts.append(str(Path(folder)/'video.mp4'))
    record_activity(ctx,'composing')
    return compose_video(ctx,T,parts)
