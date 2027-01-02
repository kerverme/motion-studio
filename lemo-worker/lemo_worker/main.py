import json, os, signal, socket, threading, time, traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import psycopg
from motion_worker import config, pipeline
from motion_worker.db import DB, Heartbeat, lemo_claim_guard
from motion_worker.storage import get_storage
from .catalog import enabled, GATES
from .activity import ClaimLost
from .render import ExecutorTemporarilyUnavailable, RepairInspectionUpdated, caption_version, stage_render, stage_recompose, stage_retype, preflight
from .scene_providers import KEYS, ProviderBusy
from .typography import REPAIR_VERSIONS

STOP=threading.Event()


class Health(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path in ('/parallax-capabilities','/parallax-trial-capabilities'):
            if self.path=='/parallax-trial-capabilities':
                from .parallax.trial import capabilities
            else:
                from .parallax.production import capabilities
            data=capabilities() if enabled() else {'version':1,'ready':False}
            self.send_response(200);self.send_header('Content-Type','application/json');self.end_headers()
            self.wfile.write(json.dumps(data).encode())
            return
        self.send_response(200);self.send_header('Content-Type','application/json');self.end_headers()
        self.wfile.write(json.dumps({'service':'lemo-worker','scene_provider_keys':{provider:bool(os.environ.get(key)) for provider,key in KEYS.items()},'enabled':enabled(),'blocked_gates':[k for k in GATES if os.environ.get(k)!='true']}).encode())
    def log_message(self,*args):pass


def run(ctx):
    if getattr(ctx,'job',{}).get('kind')=='lemo_director':
        if ctx.pkg.get('creative',{}).get('engine')=='parallax_trial':
            from .parallax.trial import run as run_trial
            return run_trial(ctx)
        from .parallax.production import run as run_parallax
        return run_parallax(ctx)
    recovery=getattr(ctx,'r',{}).get('LEMO_RECOVERY',{})
    if getattr(ctx,'job',{}).get('status')=='CANCELLED' and not (recovery.get('state')=='inspect' and recovery.get('cancellation_id')):
        return
    if recovery.get('state')=='inspect':
        from .recovery import record_inspection
        return record_inspection(ctx)
    authorized=getattr(ctx,'r',{}).get('LEMO_REPAIR')
    if authorized:
        from motion_worker.creative_ledger import digest
        quote=authorized['quote']
        signature=ctx.db.one('SELECT quote FROM lemo_repair_approvals WHERE job_id=%s AND id=%s',(ctx.job['id'],authorized['approval_id']))
        if not signature or signature['quote']!=quote:raise RuntimeError('ใบอนุมัติซ่อมไม่ตรงกับงานในคิว')
        if (digest(ctx.pkg)!=quote['package_hash'] or os.getenv('LEMO_SANDBOX_IMAGE')!=quote['renderer_image']
                or ctx.r.get('GENERATING_AUDIO',{}).get('narration_key')!=quote['narration_key']
                or ctx.r.get('BUILDING_TIMELINE',{}).get('timeline_key')!=quote['timeline_key']):
            raise RuntimeError('งานหรือ checkpoint เปลี่ยนหลังยืนยันราคา กรุณาตรวจใบราคาใหม่')
        from .recovery import confirm_replacement
        if not confirm_replacement(ctx,authorized):return
    text_repair=getattr(ctx,'r',{}).get('TYPOGRAPHY_REPAIR')
    repair=text_repair or getattr(ctx,'r',{}).get('CAPTION_REPAIR')
    if text_repair:
        repair_version=repair.get('version')
        if repair_version not in REPAIR_VERSIONS:raise RuntimeError('Unsupported typography repair version')
        preflight(ctx)
        ctx.dir=os.path.join(ctx.dir,'revisions',repair_version)
        ctx.prefix+='/revisions/'+repair_version
        os.makedirs(ctx.dir,exist_ok=True)
        stages=[('RENDERING',stage_retype)]
    elif repair:
        repair_version=caption_version(getattr(ctx,'pkg',{}).get('creative'))
        if repair.get('version')!=repair_version:raise RuntimeError('Unsupported caption repair version')
        ctx.dir=os.path.join(ctx.dir,'revisions',repair_version)
        ctx.prefix+='/revisions/'+repair_version
        os.makedirs(ctx.dir,exist_ok=True)
        stages=[('RENDERING',stage_recompose)]
    else:
        if not authorized or authorized['quote']['render']:preflight(ctx)
        stages=[('GENERATING_AUDIO',pipeline.stage_audio),('BUILDING_TIMELINE',pipeline.stage_timeline),('RENDERING',stage_render)]
    stages += [('QUALITY_CHECK',pipeline.stage_qa),('UPLOADING_DRIVE',pipeline.stage_upload)]
    for name,fn in stages:
        if name in ctx.r:continue
        ctx.db.status(ctx.job,name,name,.25 if name=='RENDERING' else pipeline.PROGRESS[name],name)
        try:result=fn(ctx)
        except RepairInspectionUpdated:return
        ctx.db.save_stage(ctx.job,name,result)
    result=ctx.r['UPLOADING_DRIVE']
    guard,owner=lemo_claim_guard(ctx.job)
    saved=ctx.db.q('UPDATE jobs SET result=%s WHERE id=%s'+guard+' RETURNING id',(json.dumps(result),ctx.job['id'])+owner)
    if guard and not saved:raise ClaimLost()
    if repair:
        ctx.db.q('UPDATE episodes SET notion_synced_at=NULL,updated_at=now() WHERE id=%s',(ctx.job['episode_id'],))
    ctx.db.status(ctx.job,'READY_TO_POST','READY_TO_POST',1,'Lemo ready for owner review')
    ctx.db.release(ctx.job)


def claim_job(db, worker_id):
    # The prepared result descriptor stays stable when migrations add job columns.
    return db.one("""UPDATE jobs SET locked_by=%s,locked_until=now()+interval '10 minutes',
          attempts=CASE WHEN status='CANCELLED' THEN attempts ELSE attempts+1 END,
          error=CASE WHEN status='CANCELLED' THEN error END,updated_at=now(),
          stage_results=jsonb_set(stage_results,'{LEMO_ACTIVITY}',jsonb_strip_nulls(jsonb_build_object(
            'phase',CASE WHEN stage_results#>>'{LEMO_RECOVERY,state}'='inspect' THEN 'checking' ELSE 'preparing' END,
            'attempt',CASE WHEN status='CANCELLED' THEN attempts ELSE attempts+1 END,'claimed_at',clock_timestamp(),'approval_id',stage_results#>>'{LEMO_REPAIR,approval_id}')))
          WHERE id=(SELECT id FROM jobs WHERE kind='lemo' AND (status NOT IN ('READY_TO_POST','FAILED','CANCELLED')
          OR (status='CANCELLED' AND stage_results#>>'{LEMO_RECOVERY,state}'='inspect'
              AND stage_results#>>'{LEMO_RECOVERY,cancellation_id}' IS NOT NULL))
          AND (locked_until IS NULL OR locked_until<now()) ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING id, episode_id, kind, status, stage, package, stage_results, budget_credits, used_credits, attempts, max_attempts""",(worker_id,))


def run_claimed_job(db, store, job):
    try:
        run(pipeline.Ctx(db,store,job))
    except ClaimLost:
        return
    except (ExecutorTemporarilyUnavailable, ProviderBusy) as error:
        # Defer this same approval. Neither a readiness GET nor a refused request started any work.
        db.fail(job,str(error),job['attempts'] >= job['max_attempts'])
    except psycopg.OperationalError as error:
        # The database failed, not the job. As after a restart of this process, the next attempt goes on from the
        # saved stages and paid answers.
        db.fail(job,'ฐานข้อมูลขัดข้องระหว่างทำงาน: '+str(error),job['attempts'] >= job['max_attempts'])
    except Exception as error:
        db.fail(job,str(error),True)


def serve_health():
    port=int(os.environ.get('PORT','8080'))
    if socket.has_dualstack_ipv6():
        class DualStack(ThreadingHTTPServer):
            address_family=socket.AF_INET6
            def server_bind(self):
                self.socket.setsockopt(socket.IPPROTO_IPV6,socket.IPV6_V6ONLY,0)
                super().server_bind()
        server=DualStack(('::',port),Health)
    else:
        server=ThreadingHTTPServer(('0.0.0.0',port),Health)
    server.serve_forever()


def main():
    signal.signal(signal.SIGTERM,lambda *_:STOP.set());signal.signal(signal.SIGINT,lambda *_:STOP.set())
    threading.Thread(target=serve_health,daemon=True).start()
    db=None;store=None;queue_ready=False
    while not STOP.is_set():
        if not enabled():STOP.wait(5);continue
        try:
            if db is None:db=DB();store=get_storage(signed_writes=True)
            job=claim_job(db,'lemo:'+config.WORKER_ID)
            if not job and os.getenv('PARALLAX_ENABLED')=='true':
                from .parallax.production import claim
                job=claim(db,'lemo:'+config.WORKER_ID)
                if not job:
                    from .parallax.trial import claim as claim_trial
                    job=claim_trial(db,'lemo:'+config.WORKER_ID)
        except Exception as error:
            # A database restart or DNS blip must not end the process: Railway
            # restarts this service at most three times. Claiming changes nothing
            # until it succeeds, so waiting and polling again is safe.
            print('Lemo claim error',type(error).__name__,str(error)[:300],flush=True)
            STOP.wait(10);continue
        if not queue_ready:
            print('Lemo queue poll succeeded',flush=True)
            queue_ready=True
        if not job:STOP.wait(3);continue
        heartbeat=Heartbeat(db,job['id'],'lemo:'+config.WORKER_ID);heartbeat.start()
        try:run_claimed_job(db,store,job)
        except Exception:
            # Not even the failure could be saved. The job is claimed again when its lease ends, and the queue goes on.
            traceback.print_exc()
        finally:heartbeat.stop.set();heartbeat.join(timeout=2)


if __name__=='__main__':main()
