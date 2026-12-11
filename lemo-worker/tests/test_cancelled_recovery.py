"""Run against a disposable Postgres database with both API and worker dependencies installed."""
import concurrent.futures
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch
import uuid

import psycopg
import requests
from PIL import Image
from psycopg.types.json import Jsonb
from lemo_worker import coding, main, render
from motion_worker import config, pipeline
from motion_worker.db import ClaimLost, DB
from motion_worker.creative_ledger import Ledger
from motion_worker.storage import LocalStorage, sha256_file

ROOT = Path(__file__).resolve().parents[2]


@unittest.skipUnless(os.getenv('LEMO_CANCEL_TEST_DATABASE_URL'), 'requires an isolated lemo_cancelled_test database')
class CancelledRecovery(unittest.TestCase):
    def setUp(self):
        url = os.environ['LEMO_CANCEL_TEST_DATABASE_URL']
        self.enterContext(patch.object(config, 'DATABASE_URL', url))
        with psycopg.connect(url, autocommit=True) as conn:
            self.assertEqual(conn.execute('SELECT current_database()').fetchone()[0], 'lemo_cancelled_test')
            for migration in sorted((ROOT/'api/migrations').glob('*.sql')):
                if not conn.execute("SELECT to_regclass('schema_migrations')").fetchone()[0] or not conn.execute(
                        'SELECT 1 FROM schema_migrations WHERE name=%s', (migration.name,)).fetchone():
                    conn.execute(migration.read_text())
                    conn.execute('INSERT INTO schema_migrations(name) VALUES(%s)', (migration.name,))
        self.db = DB()
        self.addCleanup(self.db.conn.close)
        self.api = subprocess.Popen([str(ROOT/'api/node_modules/.bin/tsx'), 'tests/lemo-recovery-server.ts'],
                                    cwd=ROOT/'api', stdout=subprocess.PIPE, text=True)
        self.addCleanup(self.api.stdout.close)
        self.addCleanup(self.api.wait, 8)
        self.addCleanup(self.api.terminate)
        self.base = 'http://127.0.0.1:' + str(int(self.api.stdout.readline())) + '/app/api/creative/jobs/'
        self.http = requests.Session()
        self.addCleanup(self.http.close)
        self.http.headers['authorization'] = 'Bearer local-fixture'

    def post(self, action, data=None):
        return self.http.post(self.base+self.job+'/'+action, json=data or {}, timeout=12)

    def detail(self):
        response = self.http.get(self.base+self.job, timeout=12)
        response.raise_for_status()
        return response.json()

    def claim(self):
        claimed = main.claim_job(self.db, 'cancel-test-'+self.job)
        self.assertEqual(str(claimed['id']), self.job)
        return claimed

    def inspect(self):
        with concurrent.futures.ThreadPoolExecutor(2) as threads:
            responses = list(threads.map(lambda _:self.post('inspect'), range(2)))
        self.assertEqual([response.status_code for response in responses], [200,200])
        claimed = self.claim()
        self.assertIsNone(main.claim_job(self.db, 'another-inspector'))
        main.run_claimed_job(self.db,self.store,claimed)
        job=self.detail()
        self.assertEqual(job['status'],'CANCELLED')
        self.assertIsNone(main.claim_job(self.db,'production-worker'))
        return job

    def test_cancel_during_repair_verify_late_files_and_finish_only_remaining_scene(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.store = LocalStorage(str(folder/'objects'))
        self.enterContext(patch.object(config,'WORKDIR',str(folder/'workers')))
        self.enterContext(patch.dict(os.environ,{'LEMO_SANDBOX_IMAGE':'fixture','LEMO_EXECUTOR_URL':''}))
        self.enterContext(patch.object(coding,'style_spec',return_value='mock'))
        self.enterContext(patch.object(main,'preflight'))
        self.enterContext(patch.object(pipeline,'stage_audio',side_effect=AssertionError('duplicate narration')))
        self.enterContext(patch.object(pipeline,'stage_timeline',side_effect=AssertionError('duplicate timeline')))
        model=self.enterContext(patch.object(coding,'response',return_value=(
            {'html':'<canvas></canvas><script>window.render=t=>{};window.READY=true;</script>','description':'fixture'}, {}, 'mock')))
        # New scene nonces isolate the normal shared cache across test runs.
        names=['cover','cta']
        alloc={'coding':.5,'compute':.5}
        creative={'engine':'lemo','model':'gpt-6.2-sol','max_usd':1,'allocations':alloc,
                  'scene_nonces':{seg:str(uuid.uuid4()) for seg in names},
                  'selection':{'selected':{'id':'dataviz'},'plan':{'identity':{},'scenes':[{'seg':s} for s in names]}}}
        pkg={'creative':creative,'script':[{'id':s,'text':s} for s in names]}
        row=self.db.one("INSERT INTO jobs(kind,status,package) VALUES('lemo','NEW',%s) RETURNING *",(Jsonb(pkg),))
        self.job=str(row['id'])
        draft=self.db.one("INSERT INTO drafts(topic,job_id) VALUES('cancelled recovery fixture',%s) RETURNING id",(self.job,))
        self.db.q("INSERT INTO creative_approvals(draft_id,revision,quote,allocations,max_usd,job_id) VALUES(%s,'1','{}',%s,1,%s)",
                  (draft['id'],Jsonb(alloc),self.job))
        voice=folder/'voice.mp3'
        subprocess.run(['ffmpeg','-loglevel','error','-f','lavfi','-i','sine=frequency=330:duration=4',str(voice)],check=True)
        self.store.put_file(self.job+'/voice',str(voice))
        at=100/30
        timeline={'end':4,'cues':[],'timeline':[{'s':start,'e':end,'phrases':[{'s':start,'e':end,'text':seg,
                  'words':[{'s':start,'e':end,'w':seg}]}]} for seg,start,end in [('cover',0,at),('cta',at,4)]]}
        self.store.put_bytes(self.job+'/timeline',json.dumps(timeline).encode())
        self.db.save_stage(row,'GENERATING_AUDIO',{'narration_key':self.job+'/voice','sfx':{}})
        self.db.save_stage(row,'BUILDING_TIMELINE',{'timeline_key':self.job+'/timeline'})
        original_audio=row['stage_results']['GENERATING_AUDIO']
        original_timeline=row['stage_results']['BUILDING_TIMELINE']
        # A first stopped request leads to a real, individually approved replacement, as in production.
        old=self.claim()
        with self.assertRaisesRegex(RuntimeError,'cover'):
            render.stage_render(pipeline.Ctx(self.db,self.store,old),render=Mock(side_effect=TimeoutError()))
        self.db.fail(old,'render timeout',True)
        call=self.db.one("SELECT * FROM creative_calls WHERE job_id=%s AND provider='executor'",(self.job,))
        self.store.put_bytes('lemo-receipts/'+str(call['id'])+'/stopped.json',json.dumps(
            dict(id=str(call['id']),hash=call['request_hash'],state='stopped_without_output',sandbox_id='fixture')).encode())
        self.post('inspect').raise_for_status()
        main.run_claimed_job(self.db,self.store,self.claim())
        def approval(report):
            return dict(revision=report['revision'],price_hash=report['pricing']['price_hash'],confirm=True)
        first=approval(self.detail()['stage_results']['LEMO_RECOVERY'])
        self.post('approve-repair',first).raise_for_status()

        completed=[]
        def executor(spec,path):
            seg='cover' if not completed else 'cta'
            if seg=='cover':
                self.post('cancel').raise_for_status()  # cancel after dispatch, before assets are published
            frames=math.ceil(spec['duration']*30)
            target=Path(path);target.mkdir(parents=True,exist_ok=True)
            subprocess.run(['ffmpeg','-loglevel','error','-f','lavfi','-i','color=c=navy:s=1080x1920:r=30',
                '-frames:v',str(frames),'-c:v','libx264','-preset','ultrafast','-threads','2','-pix_fmt','yuv420p',str(target/'video.mp4')],check=True)
            for i in range(3):Image.new('RGB',(108,192),'navy').save(target/f'preview-{i}.png')
            (target/'metadata.json').write_text(json.dumps(dict(width=1080,height=1920,fps=30,frames=frames)))
            completed.append((seg,frames))
        old=self.claim()
        with self.assertRaises(ClaimLost):
            render.stage_render(pipeline.Ctx(self.db,self.store,old),render=executor)
        self.assertEqual(completed,[('cover',100)])
        j=self.detail()
        self.assertEqual((j['status'],j['tracking']['completed_scenes']),('CANCELLED',0))
        self.assertEqual(self.post('approve-repair',first).status_code,409)
        self.assertEqual(self.post('retry').status_code,409)
        cover=self.db.one("SELECT * FROM creative_calls WHERE job_id=%s AND provider='executor' AND status='complete'",(self.job,))
        value=cover['result'];video_key=value['artifacts']['video.mp4']
        video=Path(self.store.root)/video_key
        original=video.read_bytes();signature=sha256_file(video)
        prior_calls={c['call_key'] for c in j['calls']}
        def expect_unknown():
            data=self.inspect()
            result=data['stage_results']['LEMO_RECOVERY']
            self.assertEqual((data['tracking']['completed_scenes'],result['state'],result.get('call_id')),(0,'unknown',str(cover['id'])),result)
            self.assertNotIn('quote',result)
        # No readiness probe, model, new executor or audio call is reachable during adoption.
        with patch.object(main,'preflight',side_effect=AssertionError('readiness starts a sandbox')), \
             patch.object(coding,'response',side_effect=AssertionError('paid model')), \
             patch.object(render,'remote_render',side_effect=AssertionError('paid render')):
            video.unlink();expect_unknown()
            video.write_bytes(b'broken MP4');expect_unknown()
            # Even a matching object digest and metadata cannot make an unreadable video valid.
            self.db.q('UPDATE assets SET sha256=%s WHERE job_id=%s AND storage_key=%s',(sha256_file(video),self.job,video_key))
            expect_unknown()
            video.write_bytes(original)
            self.db.q('UPDATE assets SET sha256=%s WHERE job_id=%s AND storage_key=%s',(signature,self.job,video_key))
            original_request=cover['render_request']
            self.db.q('UPDATE creative_calls SET render_request=%s WHERE id=%s',(Jsonb({**original_request,'identity':'wrong-scene'}),cover['id']))
            expect_unknown()
            self.db.q('UPDATE creative_calls SET render_request=%s WHERE id=%s',(Jsonb(original_request),cover['id']))
            from copy import deepcopy
            wrong=deepcopy(value);wrong['artifacts']['video.mp4']='other-request/video.mp4'
            self.db.q("UPDATE creative_cache SET result=%s WHERE cache_key=%s",(Jsonb({'complete':True,'value':wrong}),cover['call_key']))
            expect_unknown()
            self.db.q("UPDATE creative_cache SET result=%s WHERE cache_key=%s",(Jsonb({'complete':True,'value':value}),cover['call_key']))
            with patch.object(self.store,'put_file',side_effect=AssertionError('overwriting a published cover')):
                j=self.inspect()
            again=self.inspect()['stage_results']['LEMO_RECOVERY']
            self.assertEqual(again['revision'],j['stage_results']['LEMO_RECOVERY']['revision'])
            self.assertNotEqual(again['checked_at'],j['stage_results']['LEMO_RECOVERY']['checked_at'])
        self.assertEqual(prior_calls,{c['call_key'] for c in j['calls']})
        st=j['stage_results'];report=st['LEMO_RECOVERY'];quote=report['quote']
        self.assertEqual(report['state'],'awaiting_approval');self.assertEqual(report['recovered_scenes'],['cover'])
        self.assertEqual((st['GENERATING_AUDIO'],st['BUILDING_TIMELINE']),(original_audio,original_timeline))
        saved=st['LEMO_RENDER']['scenes'][0]
        self.assertEqual((saved['executor_call_id'],saved['request_hash'],saved['video_key'],saved['metadata']['frames']),
                         (str(cover['id']),cover['request_hash'],video_key,100))
        self.assertEqual((quote['render'],quote['write'],quote['reused']),(['cta'],['cta'],['cover']))
        self.assertAlmostEqual(quote['allocations']['compute'],quote['render_cap_per_scene']+quote['composition_cap'])
        self.assertEqual(self.post('approve-repair',first).status_code,409)
        checks=self.db.q("SELECT data FROM job_events WHERE job_id=%s AND message='ตรวจไฟล์ของงานที่ยกเลิกแล้ว'",(self.job,))
        self.assertEqual(len(checks),7)
        self.assertTrue(all(x['data']['provider_credits']==x['data']['provider_requests']==0 for x in checks))
        with concurrent.futures.ThreadPoolExecutor(2) as threads:
            approved=list(threads.map(lambda _:self.post('approve-repair',approval(report)).json(),range(2)))
        self.assertEqual(sum(r.get('duplicate',False) for r in approved),1)
        with self.assertRaises(ClaimLost):
            Ledger(pipeline.Ctx(self.db,self.store,old)).reserve('stale','executor','canvas2d','compute',{},.1)
        # A real encode and mux, with synthetic provider media and local storage.
        def qa(ctx):
            f=ctx.path('final.mp4')
            info=json.loads(subprocess.check_output(['ffprobe','-v','error','-show_streams','-show_format','-of','json',f]))
            self.assertEqual({x['codec_name'] for x in info['streams']},{'h264','aac'})
            self.assertAlmostEqual(float(info['format']['duration']),4,delta=.12)
            if os.getenv('LEMO_CANCEL_TEST_MP4'):shutil.copyfile(f,os.environ['LEMO_CANCEL_TEST_MP4'])
            return {'ok':True}
        with patch.object(main,'stage_render',lambda ctx:render.stage_render(ctx,render=executor)), \
             patch.object(pipeline,'stage_qa',qa),patch.object(pipeline,'stage_upload',lambda ctx:{'video_url':ctx.r['RENDERING']['final_key']}):
            main.run(pipeline.Ctx(self.db,self.store,self.claim()))
        done=self.detail()
        self.assertEqual((done['status'],done['tracking']['completed_scenes']),('READY_TO_POST',2))
        self.assertEqual(completed,[('cover',100),('cta',20)])
        self.assertEqual(model.call_count,2)
        self.assertEqual(sha256_file(video),signature)
        self.assertEqual(done['stage_results']['LEMO_RENDER']['scenes'][0],saved)
        print('Cancelled recovery: 7 inspections, 0 provider calls/credits. Original 100-frame cover reused; final H.264 + AAC, 4 s.')
