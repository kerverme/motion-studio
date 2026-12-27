"""Private handoff. Cloudflare R2 replaces Google Drive whenever R2_BUCKET is set, as in Classic delivery.
Reuse the existing episode counter, verified upload and review queue."""
import json
import os
from pathlib import Path
import tarfile
from psycopg.types.json import Jsonb
from motion_worker import config, r2
from motion_worker.db import ClaimLost, lemo_claim_guard
from motion_worker.drive import Drive
from .billing import live


def r2_ready():
    return bool(r2.enabled() and config.R2_ENDPOINT and config.R2_KEY and config.R2_SECRET and config.R2_PUBLIC_BASE_URL)


def target():
    """Where finished work goes, or None. A partial R2 setup never falls back to Drive."""
    if r2.enabled():
        return 'r2' if r2_ready() else None
    return 'drive' if config.INTERNAL_TOKEN else None


def check(db):
    """Prove the destination is usable before the first paid request, without creating anything."""
    kind=target()
    if kind=='r2':
        r2._client()
        return
    if kind is None:
        raise RuntimeError('Delivery unavailable')
    if not db.one("SELECT 1 FROM integrations WHERE provider='google_drive'"):
        raise RuntimeError('Drive disconnected')
    Drive().find(config.DRIVE_ROOT)


def _archive(ctx, sources, clips, final):
    root=Path(ctx.dir)
    archive=ctx.path('source.tar')
    # Already compressed PNG planes. Never traverse symlinks or archive a work directory wholesale.
    with tarfile.open(archive,'w',dereference=True) as tar:
        for path in [*sources,*[Path(c+'.'+pos+'.png') for c in clips for pos in ('first','middle','last')],
                     *sorted(root.glob('final.mp4.join*.png'))]:
            if path.is_symlink() or not path.is_file() or not path.resolve().is_relative_to(root.resolve()):
                raise ValueError('Invalid archive file')
            info=tar.gettarinfo(str(path),arcname=str(path.relative_to(root)))
            info.mtime=info.uid=info.gid=0
            info.uname=info.gname=''
            info.mode=0o644
            with path.open('rb') as src:
                tar.addfile(info,src)
    return archive


def deliver(ctx,final,clock,report,paint,sources,clips):
    pkg=ctx.pkg
    board=pkg['parallax']
    number=ctx.db.assign_episode_number(ctx.job['episode_id'])
    base=f"EP{number:03d}_Parallax"
    folder_name=base+'_'+str(ctx.job['id'])[:8]
    kind=target()
    if kind is None:
        raise RuntimeError('Delivery unavailable')
    if kind=='r2':
        client=r2._client()
        prefix=config.R2_PREFIX+'/'+folder_name
    else:
        drive=Drive()
        root=drive.folder(config.DRIVE_ROOT)
        ready=drive.folder(config.DRIVE_READY,root['id'])
        folder=drive.folder(folder_name,ready['id'])
    receipt_ids=[u['reuse'] for u in pkg['production']['plan'].values() if u.get('reuse')]
    costs=ctx.db.q("""SELECT call_key,provider,model,category,reserved_usd::text,actual_usd::text,usage,
        request_hash,result->'provenance' AS source,result->'entries' AS assets,
        job_id<>%s AS reused FROM creative_calls WHERE job_id=%s OR id=ANY(%s::uuid[]) ORDER BY created_at""",
        (ctx.job['id'],ctx.job['id'],receipt_ids))
    manifests={
        'storyboard':board,'script':pkg['script'],'captions':pkg.get('captions',{}),
        'fact-check':{'claims':pkg.get('claims',[]),'sources':pkg.get('sources',[]),'reviewed_script':pkg['original_script'],
                      'owner_edited':pkg.get('owner_edited',False)},
        'characters':board['characters'],'style':board['style_bible'],'art-direction':paint,
        'timeline':clock,'camera':[{'scene':s['id'],'camera':s['camera'],'layers':s['layers'],'effect':s['effect'],
                                   'cue':t['cue']} for s,t in zip(board['scenes'],clock)],
        'transitions':report['video']['transitions'],'sound':ctx.r['GENERATING_AUDIO'],
        'cost':{'quote':pkg['production']['quote'],'receipts':costs},'qa':report,
        'provenance':{'model':pkg['creative']['scene_brain'],'writing':board['settings']['writing_brain'],
                      'revision':pkg['creative']['revision'],'renderer':'parallax-v1','upstream':'1d1703239fdd2c8043165a8511d57bc57abcf0e8'}
    }
    files={base+'.mp4':(final,'video/mp4'),base+'.srt':(final+'.srt','application/x-subrip'),
           base+'_thumbnail.png':(clips[0]+'.first.png','image/png'),base+'_source.tar':(_archive(ctx,sources,clips,final),'application/x-tar')}
    for name,value in manifests.items():
        path=Path(ctx.path('delivery',name+'.json'))
        path.write_text(json.dumps(value,ensure_ascii=False,sort_keys=True,indent=2),encoding='utf8')
        files[path.name]=(str(path),'application/json')
    records=[]
    for name,(path,mime) in files.items():
        live(ctx)
        key=ctx.save('deliverable',str(path),ctx.prefix+'/deliver/'+name,mime)
        if kind=='r2':
            result=r2.upload_verified(client,str(path),prefix+'/'+name,mime)
            if not result.get('verified') or int(result.get('bytes',0))!=os.path.getsize(path):
                raise RuntimeError('R2 verification failed')
            records.append({'name':name,'key':result['key'],'url':result['url'],'storage_key':key,'verified':True,
                            'bytes':int(result['bytes']),'md5':result.get('md5')})
            continue
        result=drive.upload(str(path),name,folder['id'],mime)
        if not result.get('verified') or int(result.get('size',0))!=os.path.getsize(path):
            raise RuntimeError('Drive verification failed')
        records.append({'name':name,'drive_id':result['id'],'storage_key':key,'verified':True,
                        'bytes':int(result['size']),'md5':result.get('md5Checksum'),'link':result.get('webViewLink')})
    if kind=='r2':
        # As in Classic R2 delivery, the folder is the object prefix and its link is the video's permanent URL.
        folder={'id':prefix}
        url=next(r['url'] for r in records if r['name'].endswith('.mp4'))
    else:
        url=folder.get('webViewLink') or 'https://drive.google.com/drive/folders/'+folder['id']
    result={'files':records,'folder_id':folder['id'],'folder_url':url,'episode_number':number,'folder_name':folder_name,
            'storage':kind}
    guard,owner=lemo_claim_guard(ctx.job)
    stats=ctx.r['PARALLAX']
    stats['counts']['delivery']['done']=1
    with ctx.db.lock, ctx.db.conn.transaction():
        db=ctx.db.conn
        success=db.execute("""UPDATE jobs SET status='READY_TO_POST',stage='delivery',progress=1,
            result=%s,qa_report=%s,stage_results=jsonb_set(stage_results,'{PARALLAX}',%s),
            finished_at=now(),updated_at=now(),locked_by=NULL,locked_until=NULL
            WHERE id=%s AND status='RUNNING'"""+guard+' RETURNING id',
            (Jsonb(result),Jsonb(report),Jsonb(stats),ctx.job['id'])+owner).fetchone()
        if not success:
            raise ClaimLost()
        db.execute("""UPDATE episodes SET status='READY_TO_POST',drive_folder_id=%s,drive_folder_url=%s,
                     updated_at=now() WHERE id=%s""",(folder['id'],url,ctx.job['episode_id']))
        db.execute("""INSERT INTO publication_handoffs(episode_id,job_id,folder_id,folder_url,files)
            VALUES(%s,%s,%s,%s,%s)""",(ctx.job['episode_id'],ctx.job['id'],folder['id'],url,Jsonb(records)))
