"""Single-slot coordinator for inert raster assets. No generated programs or downloaded executables."""
import json
import os
import re
import shutil
import tempfile
from pathlib import Path
from psycopg.types.json import Jsonb
from motion_worker import config
from motion_worker.creative_ledger import AmbiguousCall, digest
from motion_worker.db import ClaimLost, lemo_claim_guard
from motion_worker.storage import sha256_file
from ..scene_providers import KEYS
from . import images, director
from .billing import paid, live


def enabled():
    return os.getenv('PARALLAX_ENABLED') == 'true' and os.getenv('PARALLAX_PRODUCTION') == 'true'


def capabilities():
    if not enabled():
        return {'version':1, 'ready':False}
    return {'version':1, 'ready':bool(config.ELEVENLABS_API_KEY and config.BUCKET and config.INTERNAL_TOKEN),
            'image':images.probe(), 'music':bool(os.getenv('PARALLAX_MUSIC_LICENSE_ID','').strip())}


def claim(db, worker_id):
    if not enabled():
        return None
    # lemo_director is already excluded by the legacy generalist queue. Older Lemo only claims lemo.
    return db.one("""UPDATE jobs SET locked_by=%s, locked_until=now()+interval '10 minutes',
           attempts=attempts+1, status='RUNNING',error=NULL,updated_at=now(),
           stage_results=jsonb_set(stage_results,'{LEMO_ACTIVITY}',jsonb_build_object('claimed_at',clock_timestamp()))
           WHERE id=(SELECT id FROM jobs WHERE kind='lemo_director' AND package#>>'{creative,engine}'='parallax_25d'
             AND status IN ('NEW','RUNNING') AND removed_at IS NULL AND (locked_until IS NULL OR locked_until<now())
             ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *""",(worker_id,))


def _progress(ctx):
    scenes=ctx.pkg['parallax']['scenes']
    n=len(scenes)
    sound=sum(1 for u in ctx.pkg['production']['plan'].values() if u['category'] in ('music','sfx'))
    totals={'audio':n,'sound':sound,'timeline':1,'references':len(ctx.pkg['parallax']['characters']),'painting':n,'main':n,
            'layers':sum(len(x['layers']) for x in scenes),'visual_qa':n,'render':n,'compose':1,'qa':1,'delivery':1}
    stats=ctx.r.get('PARALLAX') or {'counts':{s:{'done':0,'total':t} for s,t in totals.items()}}
    def progress(stage,scene_id,done,total=None):
        live(ctx)
        stats['scene_id']=scene_id
        counts=stats['counts']
        counts[stage]['done']=max(counts[stage]['done'],min(totals[stage],done))
        progress=sum(v['done'] for v in counts.values())/sum(totals.values())
        ctx.db.save_stage(ctx.job,'PARALLAX',stats)
        ctx.db.status(ctx.job,'RUNNING',stage,min(progress,.999))
    return progress


def _save(ctx, path, kind, mime, scene_id=None):
    sha=sha256_file(path)
    key=ctx.save(kind,str(path),ctx.prefix+'/px/'+sha+Path(path).suffix,mime,{'scene_id':scene_id})
    return {'key':key,'sha256':sha}


def _restore(ctx, entry, path):
    if not Path(path).is_file():
        ctx.store.get_file(entry['key'],path)
    if sha256_file(path)!=entry['sha256']:
        raise ValueError('Cached content mismatch')
    return str(path)


def _generate(ctx,key,mode,prompt,refs,paths):
    settings=ctx.pkg['parallax']['settings']
    resolution=settings['resolution']
    payload={'prompt':prompt,'mode':mode,'resolution':resolution,
             'references':[sha256_file(p) for p in refs],'revision':images.API_REVISION}
    def create():
        usage=images.generate(prompt,refs,resolution,mode,paths)
        entries=[_save(ctx,p,'px_source','image/png') for p in paths]
        return {'entries':entries,'asset_keys':[x['key'] for x in entries],
                'usage':usage,'provider_id':usage.get('provider_id'),'provenance':payload}
    result=paid(ctx,key,'gemini',images.MODEL,'images',payload,len(paths),create)
    if len(paths)!=len(result['entries']):
        raise ValueError('Missing layer')
    for p,e in zip(paths,result['entries']):
        _restore(ctx,e,p)
    return result


def _references(ctx):
    board=ctx.pkg['parallax']
    style=board['settings'].get('reference')
    refs={}
    if style:
        if not re.fullmatch('[0-9a-f]{64}',style):
            raise ValueError('Reference id')
        path=ctx.path('style.png')
        _restore(ctx,{'key':'parallax/references/'+style,'sha256':style},path)
        images._reference(Path(path))
        refs[style]=path
    for i,ch in enumerate(board['characters']):
        ctx.progress('references',None,i)
        dest=ctx.path('references',ch['id']+'.png')
        prompt='Consistent identity sheet, unobstructed silhouette. '+json.dumps([ch,board['style_bible']],ensure_ascii=False,sort_keys=True)
        _generate(ctx,'reference:'+ch['id'],'reference',prompt,[refs[style]] if style else [],[dest])
        refs[ch['id']]=dest
        ctx.progress('references',None,i+1)
    return refs


def _layers(ctx, scene, art, refs, done):
    sid=scene['id']
    main=ctx.path('images',sid,'main.png')
    paths=[ctx.path('images',sid,l['id']+'.png') for l in scene['layers']]
    order='Far to near: '+json.dumps(art['groups'],ensure_ascii=False)
    prompt=art['direction']+'\n'+order
    source=_generate(ctx,'main:'+sid,'main',prompt,[refs[k] for k in scene['references']],[main])
    # Write a preview per job even when the original job owns the cached PNG.
    ctx.save('px_main',main,ctx.prefix+'/review/'+sid+'/main.png','image/png',{'scene_id':sid})
    ctx.progress('main',sid,done[0]+1)
    from .renderer import composition_map
    composition=composition_map(main)
    if composition['source_sha256']!=source['entries'][0]['sha256']:
        raise ValueError('main: changed canvas')
    order+=('\nUse the attached original to resolve occlusion, depth and exact outlines. '
            'Preserve continuous surfaces. The following normalized contour bounds [left,top,right,bottom] '
            'are alignment hints only. Do not cut along rectangles or split objects. '+
            json.dumps(composition['edge_regions_xyxy']))
    # Never send a native decomposition outside Google's 3–6 output range.
    packed=ctx.pkg['production']['packed'] and len(paths)<=6
    ctx.progress('layers',sid,done[1])
    if packed:
        original=[ctx.path('bundle',sid,l['id']+'.png') for l in scene['layers']]
        _generate(ctx,'pack:'+sid,'decompose',order,[main],original)
    for j,l in enumerate(scene['layers']):
        name='layer:'+sid+':'+l['id']
        if not packed or name in ctx.pkg['production']['plan']:
            _generate(ctx,name,'plate' if j==0 else 'layer',
                      order+'\nReturn ONLY group '+str(j+1)+': '+art['groups'][j],[main],[paths[j]])
        else:
            os.link(original[j],paths[j])
        ctx.progress('layers',sid,done[1]+j+1)
    return main,paths,composition


def _render_plan(ctx, size):
    """Check the job's signed selection before any media calls."""
    from motion_worker import hyperframes as hf
    plan = hf.plan_for(ctx, 'parallax')
    if plan is not None:
        board = ctx.pkg['parallax']
        selected = plan['segments']
        available = {scene['id'] for scene in board['scenes']}
        if (not selected or not set(selected).issubset(available)
                or size != (1080, 1920) or board['settings']['fps'] != 30):
            raise ValueError('Invalid HyperFrames Parallax shot or format')
    return plan


def _cached_clip(ctx, sid, signature, output, make):
    cache=ctx.db.one("SELECT result FROM creative_cache WHERE category='px_render' AND cache_key=%s",(signature,))
    files=[output]+[output+'.'+k+'.png' for k in ('first','middle','last','fg')]
    if cache:
        try:
            for entry,path in zip(cache['result']['files'],files,strict=True):
                _restore(ctx,entry,path)
            return output,cache['result']['metrics']
        except (ValueError, OSError):
            pass  # Local rendering is free. Missing provider assets never take this path.
    metrics=make()
    entries=[_save(ctx,p,'px_render','video/mp4' if p==output else 'image/png',sid) for p in files]
    ctx.db.q("""INSERT INTO creative_cache(cache_key,category,result) VALUES(%s,'px_render',%s)
             ON CONFLICT(cache_key) DO UPDATE SET result=excluded.result WHERE creative_cache.category='px_render'""",
             (signature,Jsonb({'files':entries,'metrics':metrics})))
    return output,metrics


def _render(ctx, scene, paths, time, size, folder, *, plan=None, on_compose=None):
    from .renderer import render_scene
    sid=scene['id']
    s=ctx.pkg['parallax']['settings']
    output=str(folder/(sid+'.mp4'))
    fps=s['fps']
    frames=round(time['end']*fps)-round(time['start']*fps)
    cue=(time['cue']-time['start'])/(time['end']-time['start'])
    settings={k:scene[k] for k in ('camera','layers','effect')}
    signature=digest(['parallax-render-v1',ctx.pkg['creative']['draft_id'],sid,
                      [sha256_file(p) for p in paths],settings,frames,fps,size,s['intensity'],cue,
                      ctx.pkg['production']['variants'].get('render:'+sid)])

    # Retain the exact v1 identity, including the seed and the occlusion matte.
    # A Hybrid failure or a later change of look can reuse this silent clip.
    def legacy():
        return _cached_clip(ctx, sid, signature, output, lambda: render_scene(
            scene, paths, output, frames, fps, size=size, intensity=s['intensity'],
            cue=cue, seed=int(signature[:8], 16)))

    if plan is None or sid not in plan['segments']:
        return legacy()

    from motion_worker import hyperframes as hf
    enhanced = str(folder/(sid+'.hybrid.mp4'))
    key = digest(['parallax-hybrid-v1', signature, plan, hf.TEMPLATE, hf.RUNTIME])

    def hybrid():
        from .renderer import hybrid_samples
        source, metrics = legacy()
        ctx.check()
        hf.apply(source, enhanced, plan, progress=lambda _: ctx.check())
        ctx.check()
        hybrid_samples(enhanced, frames, fps, size)
        shutil.copyfile(source+'.fg.png', enhanced+'.fg.png')
        if on_compose:
            on_compose(key)
        return {**metrics, 'hyperframes': plan}

    return _cached_clip(ctx, sid, key, enhanced, hybrid)


def produce(ctx, *, size=(1080,1920)):
    from . import audio, renderer, delivery
    board=ctx.pkg['parallax']
    scenes=board['scenes']
    plan=_render_plan(ctx,size)
    ctx.check=lambda: live(ctx)
    ctx.progress=_progress(ctx)
    ctx.progress('audio',None,0)
    if 'GENERATING_AUDIO' not in ctx.r:
        ctx.db.save_stage(ctx.job,'GENERATING_AUDIO',audio.prepare_audio(ctx))
    ctx.progress('audio',None,len(scenes))
    count=len(ctx.r['GENERATING_AUDIO']['sound_manifest'])
    if count:
        ctx.progress('sound',None,count)
    ctx.progress('timeline',None,0)
    clock=audio.timeline(ctx)
    ctx.db.save_stage(ctx.job,'PX_TIMELINE',clock)
    for t in clock:
        ctx.db.q("UPDATE scenes SET start_s=%s,end_s=%s WHERE episode_id=%s AND seg_id=%s",
                 (t['start'],t['end'],ctx.job['episode_id'],t['id']))
    ctx.progress('timeline',None,1)
    refs=_references(ctx)
    folder=Path(ctx.path('render'))
    folder.mkdir(exist_ok=True)
    sources=[Path(p) for p in refs.values()]
    clips,checks,paint=[],[],[]
    layers=0
    for i,(scene,t) in enumerate(zip(scenes,clock,strict=True)):
        sid=scene['id']
        ctx.progress('painting',sid,i)
        art=director.direct(ctx,scene)
        paint.append(art)
        ctx.progress('painting',sid,i+1)
        ctx.progress('main',sid,i)
        main,paths,original=_layers(ctx,scene,art,refs,(i,layers))
        sources.extend(map(Path,[main,*paths]))
        layers+=len(paths)
        preview=ctx.path('images',sid,'composite.png')
        ctx.progress('visual_qa',sid,i)
        qa=renderer.validate_layers(main,paths,scene,preview)
        if not qa.get('ok'):
            raise ValueError('Layer QA')
        ctx.save('px_composite',preview,ctx.prefix+'/review/'+sid+'/composite.png','image/png',{'scene_id':sid})
        ctx.progress('visual_qa',sid,i+1)
        ctx.progress('render',sid,i)
        def composed(key):
            # Preserve this checkpoint on cache hits after restarting the same job.
            ctx.db.save_stage(ctx.job,'HF_PX_COMPOSE',{'scene':sid,'key':key})
        out,metrics=_render(ctx,scene,paths,t,size,folder,plan=plan,on_compose=composed)
        clips.append(out)
        checks.append({'id':sid,'source':original['source_sha256'],'composition':original,'qa':qa,'render':metrics})
        ctx.db.save_stage(ctx.job,'PX_SHOTS',checks)
        ctx.progress('render',sid,i+1)
    ctx.progress('compose',None,0)
    final=ctx.path('final.mp4')
    review=audio.compose(ctx,clock,clips,final,size=size)
    ctx.progress('compose',None,1)
    ctx.progress('qa',None,0)
    if not review.get('ok') or review['frames']!=round(clock[-1]['end']*board['settings']['fps']):
        raise ValueError('Final QA')
    report={'video':review,'scenes':checks,'visual_identity':'owner review required'}
    if plan is not None:
        report['hyperframes']=plan
    ctx.db.save_stage(ctx.job,'PX_QA',report)
    ctx.progress('qa',None,1)
    ctx.progress('delivery',None,0)
    delivery.deliver(ctx,final,clock,report,paint,sources,clips)


def run(ctx):
    guard,owner=lemo_claim_guard(ctx.job)
    if not guard:
        raise ClaimLost()
    try:
        live(ctx)
        pkg=ctx.pkg
        approval=ctx.db.one("""SELECT a.id,a.revision,a.draft_id,a.quote-'package_digest' AS quote
            FROM creative_approvals a JOIN jobs j ON j.id=a.job_id WHERE a.job_id=%s
            AND a.quote->>'package_digest'=encode(sha256(convert_to(j.package::text,'UTF8')),'hex')""",(ctx.job['id'],))
        if (not approval or str(approval['id'])!=pkg['creative']['approval_id'] or
                str(approval['draft_id'])!=pkg['creative']['draft_id'] or
                approval['revision']!=pkg['creative']['revision'] or approval['quote']!=pkg['production']['quote']):
            raise ValueError('Approval mismatch')
        s=pkg['parallax']['settings']
        if pkg['production']['packed'] and os.getenv('PARALLAX_PACKED_VERIFIED')!='true':
            raise RuntimeError('Batch generation disabled')
        if s['fps']==60 and os.getenv('PARALLAX_60FPS_VERIFIED')!='true':
            raise ValueError('60 FPS disabled')
        cap=capabilities()
        if not (cap['ready'] and cap['image']['available'] and os.environ.get(KEYS[s['scene_brain']['provider']])):
            raise RuntimeError('Provider unavailable')
        from .renderer import _validate_plan
        for scene in pkg['parallax']['scenes']:
            _validate_plan(scene, scene['layers'])
        if any(not re.fullmatch('s[0-9]{2}',sc['id']) or any(not re.fullmatch('l(?:[1-9]|1[0-2])',l['id']) for l in sc['layers'])
               for sc in pkg['parallax']['scenes']) or any(not re.fullmatch('c[0-9]{2,3}',ch['id']) for ch in pkg['parallax']['characters']):
            raise ValueError('Invalid scene id')
        if ctx.db.one("SELECT 1 FROM creative_calls WHERE job_id=%s AND status IN ('reserved','started','uncertain')",
                      (ctx.job['id'],)):
            raise AmbiguousCall()
        if not ctx.db.one("SELECT 1 FROM integrations WHERE provider='google_drive'"):
            raise RuntimeError('Drive disconnected')
        # Check private Drive access without creating anything before the first paid request.
        from .delivery import Drive
        Drive().find(config.DRIVE_ROOT)
        with tempfile.TemporaryDirectory(dir=ctx.dir) as tmp:
            ctx.dir=tmp
            if s.get('reference'):
                if not re.fullmatch('[0-9a-f]{64}',s['reference']):
                    raise ValueError('Invalid reference')
                src=_restore(ctx,{'key':'parallax/references/'+s['reference'],'sha256':s['reference']},ctx.path('style.png'))
                images._reference(Path(src))
            # Account for source and archive simultaneously, with a separate audio and encode reserve.
            outputs=sum(1+len(sc['layers']) for sc in pkg['parallax']['scenes'])+len(pkg['parallax']['characters'])
            min_space=1_200_000_000+outputs*(36_000_000 if s['resolution']=='2K' else 10_000_000)
            if shutil.disk_usage(tmp).free<min_space:
                raise RuntimeError('Insufficient disk')
            produce(ctx)
    except ClaimLost:
        return
    except Exception as e:
        ambiguous=ctx.db.one("""SELECT id FROM creative_calls WHERE job_id=%s AND status IN ('reserved','started','uncertain')
                            ORDER BY created_at DESC LIMIT 1""",(ctx.job['id'],))
        stage=ctx.db.one('SELECT stage FROM jobs WHERE id=%s',(ctx.job['id'],))['stage'] or 'preflight'
        state='FAILED'
        message=stage+' · '+type(e).__name__
        delay=0
        if isinstance(e,ValueError) and stage in ('visual_qa','render','painting') and re.fullmatch(
                r'(?:l(?:[1-9]|1[0-2]): |main: |composite misalignment|invalid |unsafe |excessive |black render|Depth groups|Invalid art)[a-zA-Z0-9 :.,%–-]{1,130}',str(e)):
            message+=' · '+str(e)
        if isinstance(e,images.ImageProviderError):
            message+=' · '+e.code
            if e.code=='rate_limited':
                state='RATE_LIMITED'
                delay=max(1,int(e.retry_after))
        if ambiguous:
            state='RECONCILIATION'
            message+=' · รอตรวจผลคำขอเดิม '+str(ambiguous['id'])
        if ctx.db.q("""UPDATE jobs SET status=%s,error=%s,locked_by=NULL,
                   locked_until=CASE WHEN %s>0 THEN now()+%s*interval '1 second' END,updated_at=now()
                   WHERE id=%s"""+guard+' RETURNING id',(state,message,delay,delay,ctx.job['id'])+owner):
            ctx.db.q('UPDATE episodes SET status=%s WHERE id=%s',(state,ctx.job['episode_id']))
            ctx.db.event(ctx.job['id'],message,None,'error',state)
