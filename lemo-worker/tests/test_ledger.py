import concurrent.futures, json, os, sys, threading, time, unittest, uuid
import tempfile,subprocess
from unittest.mock import patch
from pathlib import Path
from types import SimpleNamespace
ROOT=Path(__file__).resolve().parents[2];sys.path.insert(0,str(ROOT/'worker'))
from motion_worker import config
from motion_worker.db import DB
from motion_worker.creative_ledger import Ledger,AmbiguousCall


@unittest.skipUnless(os.environ.get('LEMO_TEST_DATABASE_URL'),'isolated PostgreSQL test database required')
class LedgerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import psycopg
        config.DATABASE_URL=os.environ['LEMO_TEST_DATABASE_URL']
        with psycopg.connect(config.DATABASE_URL,autocommit=True) as c:
            if c.execute('SELECT current_database()').fetchone()[0]!='lemo_test':raise RuntimeError('Refusing a non-test database')
            for path in sorted((ROOT/'api/migrations').glob('*.sql')):
                if not c.execute("SELECT to_regclass('schema_migrations')").fetchone()[0] or not c.execute('SELECT 1 FROM schema_migrations WHERE name=%s',(path.name,)).fetchone():
                    c.execute(path.read_text());c.execute('INSERT INTO schema_migrations(name) VALUES(%s)',(path.name,))
    def setUp(self):
        self.db=DB();draft=self.db.one("INSERT INTO drafts(topic) VALUES('ledger isolated fixture') RETURNING id")
        self.job=self.db.one("INSERT INTO jobs(kind,status,package) VALUES('lemo','NEW',%s::jsonb) RETURNING *",(json.dumps({'creative':{'test':True}}),))
        self.db.q('INSERT INTO creative_approvals(draft_id,revision,quote,allocations,max_usd,unknown_ack,job_id) VALUES(%s,%s,\'{}\',%s::jsonb,1,true,%s)',(draft['id'],str(uuid.uuid4()),json.dumps({'narration':1,'coding':1}),self.job['id']))
        self.ctx=SimpleNamespace(db=self.db,job=self.job)
    def tearDown(self):self.db.conn.close()

    def test_resumed_render_uses_saved_source_with_implicit_head(self):
        from lemo_worker import coding, render, typography
        from motion_worker import pipeline
        from motion_worker.storage import LocalStorage

        scene = {'seg': 'open'}
        allocation = {'coding': .5, 'compute': .5}
        creative = {'model': 'fixture', 'allocations': allocation, 'typography_version': typography.VERSION,
                    'selection': {'selected': {'id': 'dataviz'}, 'plan': {'identity': {}, 'scenes': [scene]}},
                    'scene_nonces': {'open': str(self.job['id'])}}
        self.job['package'] = {'creative': creative, 'script': [{'id': 'open', 'text': 'ฉากเปิด'}]}
        self.db.q('UPDATE jobs SET package=%s::jsonb WHERE id=%s', (json.dumps(self.job['package']), self.job['id']))
        self.db.q('UPDATE creative_approvals SET allocations=%s::jsonb WHERE job_id=%s', (json.dumps(allocation), self.job['id']))
        self.db.save_stage(self.job, 'BUILDING_TIMELINE', {'timeline_key': 'timeline.json'})
        source = "<!doctype html><html lang='th'><meta charset='utf-8'><canvas></canvas><script>const {MotionText}=window;window.render=t=>{};window.READY=true;</script>"

        def executor(spec, location):
            activity = self.db.one("SELECT stage_results->'LEMO_ACTIVITY' AS a FROM jobs WHERE id=%s",
                                   (self.job['id'],))['a']
            reservation = self.db.one("SELECT id FROM creative_calls WHERE job_id=%s AND provider='executor' AND status='started'",
                                      (self.job['id'],))
            self.assertEqual((activity['phase'], activity['seg'], activity['call_id']),
                             ('rendering','open',str(reservation['id'])))
            self.assertIn('new FontFace', spec['html'])
            self.assertLess(spec['html'].index(typography.MARKER), spec['html'].index('<canvas>'))
            path = Path(location)
            path.mkdir(parents=True)
            for name in ('video.mp4', 'preview-0.png', 'preview-1.png', 'preview-2.png'):
                (path / name).write_bytes(b'fixture')
            (path / 'metadata.json').write_text('{}')

        with tempfile.TemporaryDirectory() as folder, patch.object(coding, 'style_spec', return_value='fixture'):
            store = LocalStorage(folder + '/store')
            store.put_bytes('timeline.json', b'{"timeline":[{"s":0}],"end":1}')
            with patch.object(config, 'WORKDIR', folder + '/before'):
                original = pipeline.Ctx(self.db, store, self.job)
                with patch.object(coding, 'response', return_value=({'html': source, 'description': 'fixture'}, {}, 'saved-response')):
                    saved = coding.generate_scene(original, scene, 1)
            # A new worker has only durable artifacts and the original provider receipt.
            with patch.object(config, 'WORKDIR', folder + '/after'), patch.object(coding, 'response') as provider, \
                 patch.object(render, 'compose_video', return_value={'final_key': 'fixture.mp4'}):
                job = self.db.one("""UPDATE jobs SET locked_by='resumed-worker',locked_until=now()+interval '10 minutes',
                    stage_results=jsonb_set(stage_results,'{LEMO_ACTIVITY}',jsonb_build_object(
                    'phase','preparing','attempt',1,'claimed_at',clock_timestamp())) WHERE id=%s RETURNING *""",(self.job['id'],))
                resumed = pipeline.Ctx(self.db, store, job)
                result = render.stage_render(resumed, render=executor)
                self.assertEqual(result['final_key'], 'fixture.mp4')
                self.assertEqual(resumed.r['LEMO_ACTIVITY']['phase'], 'composing')
                self.assertNotIn('seg', resumed.r['LEMO_ACTIVITY'])
                self.assertEqual(resumed.r['LEMO_RENDER']['scenes'][0]['source_key'], saved['source_key'])
                provider.assert_not_called()
                count = self.db.one("SELECT count(*) AS n FROM creative_calls WHERE job_id=%s AND category='coding'", (job['id'],))
                self.assertEqual(count['n'], 1)

    def test_explicit_brains_are_in_the_cache_and_ledger_and_lost_posts_never_switch_provider(self):
        from motion_worker import pipeline
        from motion_worker.storage import LocalStorage
        from lemo_worker import coding
        import requests

        scene={'seg':'meet'}
        creative={'model':'planner-fixture','engine':'lemo','allocations':{'coding':.3},
                  'selection':{'selected':{'id':'dataviz'},'plan':{'identity':{},'scenes':[scene]}},
                  'scene_nonces':{'meet':str(self.job['id'])}}
        self.job['package']={'creative':creative,'script':[{'id':'meet','text':'ชลบุรี'}]}
        with tempfile.TemporaryDirectory() as root,patch.object(config,'WORKDIR',root+'/work'),patch.object(coding,'style_spec',return_value='fixture'):
            ctx=pipeline.Ctx(self.db,LocalStorage(root+'/store'),self.job)
            code={'html':'<canvas></canvas><script>window.render=t=>{};window.READY=true;</script>','description':'แผนที่'}
            for provider,model in [('openai','gpt-6.2-sol'),('gemini','gemini-2.5-pro'),('anthropic','claude-sonnet-4-6')]:
                creative['scene_brain']={'provider':provider,'model':model,'reasoning':'auto' if provider=='gemini' else 'high'}
                self.db.q('UPDATE jobs SET package=%s WHERE id=%s',(json.dumps(ctx.pkg),self.job['id']))
                self.db.q('UPDATE creative_approvals SET quote=%s WHERE job_id=%s',(json.dumps({'scene_brain':creative['scene_brain']}),self.job['id']))
                with patch.object(coding,'response',return_value=(code,{},'saved-id')) as api:
                    first=coding.generate_scene(ctx,scene,1);again=coding.generate_scene(ctx,scene,1)
                    self.assertEqual(first['source_key'],again['source_key']);api.assert_called_once()
                    self.assertEqual(first['provenance']['provider'],provider)
                    if provider=='openai':
                        creative['scene_brain']['reasoning']='max'
                        with self.assertRaisesRegex(RuntimeError,'ใบอนุมัติ'):
                            coding.generate_scene(ctx,scene,1)
                        api.assert_called_once()
            rows=self.db.q('SELECT provider,model FROM creative_calls WHERE job_id=%s',(self.job['id'],))
            self.assertEqual({(r['provider'],r['model']) for r in rows},{('openai','gpt-6.2-sol'),('gemini','gemini-2.5-pro'),('anthropic','claude-sonnet-4-6')})
            creative['scene_nonces']['meet']=str(uuid.uuid4())
            with patch.object(coding,'response',side_effect=requests.Timeout()) as api:
                with self.assertRaises(requests.Timeout):coding.generate_scene(ctx,scene,1)
                with self.assertRaises(AmbiguousCall):coding.generate_scene(ctx,scene,1)
                api.assert_called_once()
            self.assertEqual(self.db.one("SELECT count(*) n FROM creative_calls WHERE job_id=%s AND status='uncertain' AND provider='anthropic'",(self.job['id'],))['n'],1)
            self.assertEqual(creative['model'],'planner-fixture')
            creative['scene_brain']={'provider':'gemini','model':'gemini-2.5-pro'}
            with patch.object(coding,'response') as api,self.assertRaisesRegex(RuntimeError,'ใบอนุมัติ'):
                coding.generate_scene(ctx,scene,1)
            api.assert_not_called()

    def test_meet_timeout_zero_call_child_recovers_without_rewriting_audio_hook_or_source(self):
        from motion_worker import pipeline
        from motion_worker.storage import LocalStorage
        from lemo_worker import coding, recovery, render, main
        from psycopg.types.json import Jsonb
        from unittest.mock import Mock
        import requests

        scenes=[{'seg':'hook'},{'seg':'meet'}]
        creative={'engine':'lemo','model':'gpt-6.2-sol','max_usd':1,'allocations':{'coding':.5,'compute':.5},
                  'selection':{'selected':{'id':'dataviz'},'plan':{'identity':{},'scenes':scenes}},
                  'scene_nonces':{'hook':str(self.job['id'])}}
        pkg={'creative':creative,'script':[{'id':'hook','text':'ที'},{'id':'meet','text':'ชลบุรี'}]}
        self.job['package']=pkg
        self.db.q('UPDATE jobs SET package=%s WHERE id=%s',(Jsonb(pkg),self.job['id']))
        self.db.q('UPDATE creative_approvals SET allocations=%s WHERE job_id=%s',(Jsonb(creative['allocations']),self.job['id']))
        with tempfile.TemporaryDirectory() as root, patch.object(config,'WORKDIR',root+'/work'),patch.dict(os.environ,{'LEMO_SANDBOX_IMAGE':'sha256:fixture','LEMO_EXECUTOR_URL':'https://executor.invalid','LEMO_EXECUTOR_TOKEN':'mock'}),patch.object(coding,'style_spec',return_value='fixture'):
            store=LocalStorage(root+'/store')
            voice=Path(root)/'fixture.mp3'
            subprocess.run(['ffmpeg','-loglevel','error','-f','lavfi','-i','anullsrc','-t','0.2',str(voice)],check=True)
            store.put_file('audio.mp3',str(voice));store.put_bytes('timeline.json',b'{"timeline":[{"s":0},{"s":0.1}],"end":0.2}')
            saved={'GENERATING_AUDIO':{'narration_key':'audio.mp3'},'BUILDING_TIMELINE':{'timeline_key':'timeline.json'}}
            for k,v in saved.items():self.db.save_stage(self.job,k,v)
            parent=pipeline.Ctx(self.db,store,self.job)
            source='<canvas></canvas><script>window.READY=true;window.render=t=>{};</script>'
            normal=Mock(return_value=({'html':source,'description':'ต้นฉบับ'}, {}, 'fixture'))
            # Tiny real MP4 with matching dimensions/frame count, generated entirely on this machine.
            media=Path(root)/'fixture.mp4'
            subprocess.run(['ffmpeg','-loglevel','error','-f','lavfi','-i','color=s=1080x1920:r=30','-frames:v','3','-threads','2','-c:v','libx264','-pix_fmt','yuv420p',str(media)],check=True)
            from PIL import Image
            def output(spec, path):
                folder=Path(path);folder.mkdir(exist_ok=True)
                (folder/'video.mp4').write_bytes(media.read_bytes())
                for i in range(3):Image.new('RGB',(108,192)).save(folder/f'preview-{i}.png')
                (folder/'metadata.json').write_text(json.dumps({'width':1080,'height':1920,'fps':30,'frames':3}))
            renderer=Mock(side_effect=[lambda:None])
            def first(spec,path):
                if not parent.r.get('LEMO_RENDER'):return output(spec,path)
                raise requests.Timeout('300 seconds')
            with patch.object(coding,'response',normal),self.assertRaisesRegex(RuntimeError,'meet'):
                render.stage_render(parent,render=first)
            self.assertEqual(normal.call_count,2)
            child_pkg={**pkg,'creative':{**creative,'reference_job':str(self.job['id'])}}
            cj=self.db.one("INSERT INTO jobs(kind,status,package,stage_results) VALUES('lemo','FAILED',%s,%s) RETURNING *",(Jsonb(child_pkg),Jsonb(saved)))
            draft=self.db.one("INSERT INTO drafts(topic) VALUES('repair fixture') RETURNING id")
            self.db.q("INSERT INTO creative_approvals(draft_id,revision,quote,allocations,max_usd,job_id) VALUES(%s,'1','{}',%s,1,%s)",(draft['id'],Jsonb(creative['allocations']),cj['id']))
            child=pipeline.Ctx(self.db,store,cj)
            with patch.object(coding,'response') as model, self.assertRaisesRegex(RuntimeError,'AmbiguousCall'):
                render.stage_render(child,render=renderer)
            renderer.assert_not_called();model.assert_not_called()
            self.assertEqual(self.db.one('SELECT count(*) n FROM creative_calls WHERE job_id=%s',(cj['id'],))['n'],0)
            call=self.db.one("SELECT * FROM creative_calls WHERE job_id=%s AND provider='executor' AND status='uncertain'",(self.job['id'],))
            # Simulate pre-migration calls: there was no persisted render_request or remote operation ID.
            self.db.q('UPDATE creative_calls SET render_request=NULL WHERE id=%s',(call['id'],))
            def reply(state):
                return SimpleNamespace(status_code=200,json=lambda:{'state':state,'hash':call['request_hash'],'id':str(call['id'])})
            with patch('requests.post') as paid,patch('requests.get',return_value=reply('running')) as lookup:
                running=recovery.inspect_job(child)
                self.assertEqual(running['state'],'running')
                self.assertEqual(running['verified']['reused'],['hook'])
                self.assertTrue(lookup.call_args.args[0].endswith(str(call['id'])))
                lookup.return_value=reply('unknown');self.assertEqual(recovery.inspect_job(child)['state'],'unknown')
                lookup.side_effect=requests.Timeout()
                self.assertEqual(recovery.inspect_job(child)['state'],'unknown');paid.assert_not_called()
            # Old assets may lack a digest. Size alone cannot identify a usable movie.
            hook_key=parent.r['LEMO_RENDER']['scenes'][0]['video_key']
            self.db.q('UPDATE assets SET sha256=NULL WHERE storage_key=%s',(hook_key,))
            store.put_bytes(hook_key,b'truncated movie')
            with self.assertRaisesRegex(ValueError,'MP4'):recovery.inspect_job(child)
            store.put_file(hook_key,str(media))
            payload=call['render_request'];ident=payload['identity']
            from lemo_worker.attest_executor import attest
            record={'job_id':str(self.job['id']),'call_id':str(call['id']),'render_request':payload,
                    'termination':{'state':'timeout','call_id':str(call['id']),'reference':'https://audit.example/vm','sandbox_id':'vm-original'},
                    'output_audit':{'state':'no_output','call_id':str(call['id']),'reference':'https://audit.example/files','sandbox_id':'vm-original'}}
            with self.assertRaisesRegex(ValueError,'correlated'):attest(self.db,store,record)
            record['termination']['state']='destroyed'
            with self.assertRaisesRegex(ValueError,'match exactly'):
                attest(self.db,store,{**record,'render_request':{**payload,'renderer_image':'wrong'}})
            attest(self.db,store,record)
            self.assertEqual(recovery.inspect_job(child)['quote']['replaces'],{'meet':str(call['id'])})
            # Late result from the original owner is adopted after media verification without any render.
            folder=Path(root)/'output';output({},folder)
            target=f"jobs/{self.job['id']}/lemo/{ident}/"
            store.put_bytes(target+'video.mp4',b'incomplete')
            with self.assertRaisesRegex(ValueError,'ไฟล์ฉากไม่ครบ'):recovery.inspect_job(child)
            for name in recovery.FILES:store.put_file(target+name,str(folder/name))
            with patch('requests.post') as paid,patch('requests.get') as poll:
                found=recovery.inspect_job(child)
                self.assertEqual(found['quote']['reused'],['hook','meet']);self.assertEqual(found['quote']['render'],[])
                poll.assert_not_called();paid.assert_not_called()
            self.assertEqual(child.r['LEMO_RENDER']['scenes'][1]['video_key'],target+'video.mp4')
            def approved_stopped_repair(rewrite=False):
                second_pkg={**pkg,'creative':{**creative,'scene_nonces':{**creative['scene_nonces'],'meet':str(uuid.uuid4())}}}
                other=self.db.one("INSERT INTO jobs(kind,status,package,stage_results) VALUES('lemo','FAILED',%s,%s) RETURNING *",(Jsonb(second_pkg),Jsonb({**saved,'LEMO_RENDER':{'scenes':parent.r['LEMO_RENDER']['scenes'][:1]}})))
                d2=self.db.one("INSERT INTO drafts(topic) VALUES('stop fixture') RETURNING id")
                self.db.q("INSERT INTO creative_approvals(draft_id,revision,quote,allocations,max_usd,job_id) VALUES(%s,'1','{}',%s,1,%s)",(d2['id'],Jsonb(creative['allocations']),other['id']))
                other_ctx=pipeline.Ctx(self.db,store,other)
                with patch.object(coding,'response',normal), self.assertRaisesRegex(RuntimeError,'meet'):
                    render.stage_render(other_ctx,render=Mock(side_effect=requests.Timeout()))
                stopped=self.db.one("SELECT * FROM creative_calls WHERE job_id=%s AND provider='executor'",(other['id'],))
                marker={'id':str(stopped['id']),'hash':stopped['request_hash'],'state':'stopped_without_output','sandbox_id':'vm-fixture'}
                store.put_bytes(f"lemo-receipts/{stopped['id']}/stopped.json",json.dumps(marker).encode())
                report=recovery.inspect_job(other_ctx)
                q=report['quote'];self.assertEqual(q['reused'],['hook']);self.assertEqual(q['render'],['meet']);self.assertEqual(q['write'],[])
                self.assertEqual(q['sources']['meet']['source_key'],stopped['render_request']['source_key'])
                if rewrite:
                    q['rewrite_sources']={'meet':q['sources'].pop('meet')}
                    q['write']=['meet'];q['allocations']['coding']=q['coding_cap_per_scene']
                    q['max_usd']=sum(q['allocations'].values())
                approval=self.db.one('INSERT INTO lemo_repair_approvals(job_id,revision,quote) VALUES(%s,%s,%s) RETURNING id',(other['id'],report['revision'],Jsonb(q)))
                self.db.q('INSERT INTO lemo_replaced_calls VALUES(%s,%s)',(stopped['id'],approval['id']))
                self.db.save_stage(other,'LEMO_REPAIR',{'approval_id':str(approval['id']),'quote':q})
                return other_ctx,stopped,q

            other_ctx,stopped,q=approved_stopped_repair()
            other=other_ctx.job
            def approved_render(ctx):
                return render.stage_render(ctx,render=renderer)
            renderer.reset_mock();renderer.side_effect=output
            with patch.object(main,'preflight'),patch.object(main.pipeline,'stage_audio') as audio,patch.object(main.pipeline,'stage_timeline') as timeline,patch.object(coding,'response') as model,patch.object(main,'stage_render',approved_render),patch.object(render,'compose_video',return_value={'final_key':'final.mp4'}),patch.object(main.pipeline,'stage_qa',return_value={'ok':True}),patch.object(main.pipeline,'stage_upload',return_value={'video_url':'fixture'}):
                main.run(other_ctx)
                renderer.assert_called_once();model.assert_not_called();audio.assert_not_called();timeline.assert_not_called()
            self.assertEqual(other_ctx.r['LEMO_RENDER']['scenes'][0],parent.r['LEMO_RENDER']['scenes'][0])
            self.assertEqual(other_ctx.r['LEMO_RENDER']['scenes'][1]['source_key'],q['sources']['meet']['source_key'])
            self.assertEqual(self.db.one('SELECT status FROM creative_calls WHERE id=%s',(stopped['id'],))['status'],'uncertain')
            self.assertIn('/repairs/',other_ctx.r['LEMO_RENDER']['scenes'][1]['video_key'])
            original_path=f"jobs/{other['id']}/lemo/{stopped['render_request']['identity']}/video.mp4"
            self.assertIsNone(store.inspect_size(original_path),'replacement cannot be mistaken for original output')

            # Put the original archive back while readiness or the authorised code
            # writer runs, after the run-level receipt check already saw a stopped VM.
            import tarfile
            archive=Path(root)/'late.tar'
            with tarfile.open(archive,'w') as tar:
                for name in recovery.FILES:tar.add(folder/name,arcname=name)
            for phase,rewrite in [('readiness',False),('readiness',True),('writing',True)]:
                with self.subTest(phase=phase,rewrite=rewrite):
                    current,original,quote=approved_stopped_repair(rewrite)
                    def restore():
                        store.put_file(f"lemo-receipts/{original['id']}/archive.tar",str(archive))
                    def finish_writing(*_):
                        self.assertEqual(phase,'writing')
                        restore()
                        return quote['rewrite_sources']['meet']
                    writer=Mock(side_effect=finish_writing)
                    def produce(ctx):
                        return render.stage_render(ctx,render=renderer,code=writer)
                    renderer.reset_mock()
                    with patch.object(main,'preflight',side_effect=lambda _:restore() if phase=='readiness' else None), \
                         patch.object(main,'stage_render',produce),patch('requests.post') as paid, \
                         patch.object(render,'cached_call',side_effect=AssertionError('replacement submitted')) as dispatch:
                        main.run(current)
                    self.assertEqual(writer.call_count,int(phase=='writing'))
                    dispatch.assert_not_called();renderer.assert_not_called();paid.assert_not_called()
                    self.assertNotIn('RENDERING',current.r)
                    self.assertEqual(current.r['LEMO_RENDER']['scenes'][1]['source_key'],original['render_request']['source_key'])
                    original_key=f"jobs/{current.job['id']}/lemo/{original['render_request']['identity']}/video.mp4"
                    self.assertEqual(current.r['LEMO_RENDER']['scenes'][1]['video_key'],original_key)
                    self.assertEqual(current.r['LEMO_RECOVERY']['quote']['render'],[])
                    self.assertEqual(self.db.one('SELECT count(*) AS n FROM creative_calls WHERE repair_id=%s',
                        (current.r['LEMO_REPAIR']['approval_id'],))['n'],0)

    def test_scene_startup_failure_reuses_changed_preparation_or_quotes_only_the_failed_source(self):
        from lemo_worker import coding, recovery, render
        from motion_worker import pipeline
        from motion_worker.storage import LocalStorage
        from psycopg.types.json import Jsonb
        from unittest.mock import Mock
        scene={'seg':'cover'}
        creative={'model':'fixture','allocations':{'coding':.5,'compute':.5},'max_usd':1,
                  'selection':{'selected':{'id':'dataviz'},'plan':{'identity':{},'scenes':[scene]}},
                  'scene_nonces':{'cover':str(self.job['id'])}}
        self.job['package']={'creative':creative,'script':[{'id':'cover','text':'หน้าปก'}]}
        self.db.q('UPDATE jobs SET package=%s WHERE id=%s',(Jsonb(self.job['package']),self.job['id']))
        self.db.q('UPDATE creative_approvals SET allocations=%s WHERE job_id=%s',(Jsonb(creative['allocations']),self.job['id']))
        env={'LEMO_SANDBOX_IMAGE':'sha256:fixture','LEMO_EXECUTOR_URL':'https://executor.invalid','LEMO_EXECUTOR_TOKEN':'fixture'}
        with tempfile.TemporaryDirectory() as root, patch.object(config,'WORKDIR',root+'/work'),patch.dict(os.environ,env), \
             patch.object(coding,'style_spec',return_value='fixture'),patch('requests.post') as paid,patch('requests.get') as lookup:
            store=LocalStorage(root+'/store')
            ctx=pipeline.Ctx(self.db,store,self.job)
            narration=Path(root)/'voice.mp3'
            subprocess.run(['ffmpeg','-loglevel','error','-f','lavfi','-i','anullsrc','-t','0.2',str(narration)],check=True)
            store.put_file('voice.mp3',str(narration))
            store.put_bytes('timeline.json',b'{"timeline":[{"s":0}],"end":0.2}')
            for stage,value in [('GENERATING_AUDIO',{'narration_key':'voice.mp3'}),('BUILDING_TIMELINE',{'timeline_key':'timeline.json'})]:
                self.db.save_stage(self.job,stage,value)
            raw=Path(root)/'scene.html'
            raw.write_text('<canvas></canvas><script>function render(t){};window.READY=true;</script>')
            source={'source_key':ctx.save('lemo_source',str(raw),meta={'seg':'cover'})}
            writer=Mock(return_value=source)
            message="Sandbox render failed: mock container exited 1\npage.waitForFunction: Timeout 15000ms exceeded.\n at /renderer/render.mjs:30:12"
            paid.return_value.__enter__.return_value=SimpleNamespace(ok=False,status_code=422,text='fixture',json=lambda:{'error':message})
            with self.assertRaisesRegex(RuntimeError,'Scene cover.*SceneStartupTimeout'):
                render.stage_render(ctx,code=writer)
            failed=ctx.r['LEMO_SCENE_FAILURE']
            original=self.db.one("SELECT * FROM creative_calls WHERE job_id=%s AND provider='executor'",(ctx.job['id'],))
            self.assertEqual((failed['call_id'],failed['request_hash']),(str(original['id']),original['request_hash']))
            with self.assertRaisesRegex(RuntimeError,'AmbiguousCall'):
                render.stage_render(ctx,code=writer)
            lookup.return_value=SimpleNamespace(status_code=200,json=lambda:{'state':'unknown'})
            self.assertEqual(recovery.inspect_job(ctx)['state'],'unknown')
            marker={'id':str(original['id']),'hash':original['request_hash'],'state':'stopped_without_output','sandbox_id':'fixture'}
            store.put_bytes(f"lemo-receipts/{original['id']}/stopped.json",json.dumps(marker).encode())
            quote=recovery.inspect_job(ctx)['quote']
            self.assertEqual((quote['write'],quote['render']),(['cover'],['cover']))
            self.assertNotIn('cover',quote['sources'])
            self.assertEqual(quote['rewrite_sources']['cover']['failed_prepared_sha256'],failed['prepared_sha256'])
            # A verified preparation fix makes the original raw scene eligible without another model call.
            with patch.object(recovery,'prepare_source',return_value='corrected trusted runtime'):
                changed=recovery.inspect_job(ctx)['quote']
            self.assertEqual(changed['write'],[])
            self.assertEqual(changed['sources']['cover']['source_key'],source['source_key'])
            self.assertNotEqual(changed['sources']['cover']['prepared_sha256'],failed['prepared_sha256'])
            approval=self.db.one("INSERT INTO lemo_repair_approvals(job_id,revision,quote) VALUES(%s,'fixture',%s) RETURNING id",
                                 (ctx.job['id'],Jsonb(quote)))
            self.db.q('INSERT INTO lemo_replaced_calls VALUES(%s,%s)',(original['id'],approval['id']))
            self.db.save_stage(ctx.job,'LEMO_REPAIR',{'approval_id':str(approval['id']),'quote':quote})
            # Even an approved writer that returns identical bytes may not trigger another paid render.
            with self.assertRaisesRegex(RuntimeError,'ยังเหมือนฉาก'):
                render.stage_render(ctx,code=writer)
            with patch.object(recovery,'saved_source',return_value=source):
                repeated=recovery.inspect_job(ctx)
            self.assertEqual((repeated['state'],repeated['seg']),('unknown','cover'))
            self.assertNotIn('quote',repeated)
            paid.assert_called_once()

    def test_busy_then_ready_reuses_audio_and_finishes_same_job(self):
        from lemo_worker import main
        self.db.q('CREATE TEMP TABLE jobs (LIKE public.jobs INCLUDING DEFAULTS)')
        saved={'GENERATING_AUDIO':{'narration_key':'fixture.mp3'},'BUILDING_TIMELINE':{'timeline_key':'fixture.json'}}
        package={'creative':{'selection':{'selected':{'id':'dataviz'}}}}
        self.db.q("""INSERT INTO jobs(id,kind,status,stage_results,package) VALUES(%s,'lemo','NEW',%s,%s)""",
                  (self.job['id'],json.dumps(saved),json.dumps(package)))
        env={'LEMO_STYLE_LIBRARY':'cloudbath-original-v1','LEMO_ORIGINAL_STYLE_VERIFIED':'true',
             'LEMO_EXECUTOR_URL':'https://executor.invalid','LEMO_EXECUTOR_TOKEN':'fixture','LEMO_SANDBOX_IMAGE':'fixture',
             'OPENAI_API_KEY':'fixture','ELEVENLABS_API_KEY':'fixture'}
        answers=[SimpleNamespace(status_code=409,json=lambda:{'code':'executor_busy'}),
                 SimpleNamespace(status_code=200,json=lambda:{'ready':True,'image':'fixture'})]
        with tempfile.TemporaryDirectory() as workdir, patch.object(config,'WORKDIR',workdir),patch.dict(os.environ,env), \
             patch('lemo_worker.render.requests.get',side_effect=answers) as checks, \
             patch.object(main.pipeline,'stage_audio') as audio,patch.object(main.pipeline,'stage_timeline') as timeline, \
             patch.object(main,'stage_render',return_value={'final_key':'fixture.mp4'}) as render, \
             patch.object(main.pipeline,'stage_qa',return_value={'ok':True}),patch.object(main.pipeline,'stage_upload',return_value={'ok':True}):
            first=main.claim_job(self.db,'worker')
            main.run_claimed_job(self.db,None,first)
            render.assert_not_called()
            self.assertIsNone(main.claim_job(self.db,'worker'))
            self.db.q("UPDATE jobs SET locked_until=now()-interval '1 second'")
            second=main.claim_job(self.db,'worker')
            self.assertIsNotNone(second)
            main.run_claimed_job(self.db,None,second)
            self.assertEqual(first['id'],second['id'])
            self.assertEqual(checks.call_count,2)
            self.assertEqual(self.db.one('SELECT status FROM jobs WHERE id=%s',(second['id'],))['status'],'READY_TO_POST')
            audio.assert_not_called()
            timeline.assert_not_called()
            render.assert_called_once()
            self.assertEqual(second['stage_results']['GENERATING_AUDIO'],saved['GENERATING_AUDIO'])

    def test_readiness_backoff_keeps_approval_and_stops_at_attempt_limit(self):
        from lemo_worker import main
        self.db.q('CREATE TEMP TABLE jobs (LIKE public.jobs INCLUDING DEFAULTS)')
        checkpoint={'GENERATING_AUDIO':{'narration_key':'saved/audio.mp3'}}
        self.db.q("""INSERT INTO jobs(id,kind,status,stage_results,max_attempts)
            VALUES(%s,'lemo','NEW',%s::jsonb,2)""",(self.job['id'],json.dumps(checkpoint)))
        with patch.object(main.pipeline,'Ctx',return_value=self.ctx), \
             patch.object(main,'preflight',side_effect=main.ExecutorTemporarilyUnavailable('runtime unavailable')), \
             patch.object(main.pipeline,'stage_audio') as audio, patch.object(main,'stage_render') as render:
            job=main.claim_job(self.db,'fixture')
            main.run_claimed_job(self.db,None,job)
            paused=self.db.one('SELECT status,locked_until>now() AS delayed FROM jobs WHERE id=%s',(job['id'],))
            self.assertEqual(paused,{'status':'NEW','delayed':True})
            self.assertIsNone(main.claim_job(self.db,'second-worker'))
            self.db.q("UPDATE jobs SET locked_until=now()-interval '1 second'")
            again=main.claim_job(self.db,'second-worker')
            self.assertEqual(again['id'],job['id'])
            self.assertEqual(again['stage_results']['GENERATING_AUDIO'],checkpoint['GENERATING_AUDIO'])
            self.assertEqual(again['stage_results']['LEMO_ACTIVITY']['attempt'],2)
            self.assertNotEqual(job['stage_results']['LEMO_ACTIVITY']['claimed_at'],again['stage_results']['LEMO_ACTIVITY']['claimed_at'])
            self.assertEqual(again['attempts'],2)
            main.run_claimed_job(self.db,None,again)
            self.assertEqual(self.db.one('SELECT status FROM jobs WHERE id=%s',(job['id'],))['status'],'FAILED')
            self.assertIsNone(main.claim_job(self.db,'fixture'))
            audio.assert_not_called()
            render.assert_not_called()
        self.assertEqual(self.db.one('SELECT count(*) AS n FROM creative_approvals WHERE job_id=%s',(job['id'],))['n'],1)
        self.assertEqual(self.db.one('SELECT count(*) AS n FROM creative_calls WHERE job_id=%s',(job['id'],))['n'],0)

    def test_claim_survives_column_migration_and_resumes_saved_stages(self):
        from lemo_worker import main
        # Force server-side preparation on a long-lived connection. Only the temp queue is altered.
        self.db.conn.prepare_threshold = 0
        self.db.q('CREATE TEMP TABLE jobs (LIKE public.jobs INCLUDING DEFAULTS)')
        self.assertIsNone(main.claim_job(self.db,'test-worker'))
        self.db.q('ALTER TABLE jobs ADD COLUMN migration_fixture text')
        saved = {'GENERATING_AUDIO':{'narration_key':'immutable/audio.mp3'},
                 'BUILDING_TIMELINE':{'timeline_key':'immutable/timeline.json'},
                 'RENDERING':{'final_key':'immutable/final.mp4'}}
        self.db.q("INSERT INTO jobs(id,kind,status,stage_results) VALUES(%s,'lemo','QUALITY_CHECK',%s::jsonb)",
                  (self.job['id'],json.dumps(saved)))
        job = main.claim_job(self.db,'test-worker')
        self.assertEqual({key:job['stage_results'][key] for key in saved},saved)
        self.assertEqual(job['stage_results']['LEMO_ACTIVITY']['phase'],'preparing')
        self.assertEqual(job['attempts'],1)
        self.assertIsNone(main.claim_job(self.db,'other-worker'))
        with patch.object(main,'preflight'), patch.object(main.pipeline,'stage_audio') as audio, patch.object(main,'stage_render') as render:
            with patch.object(main.pipeline,'stage_qa',side_effect=ValueError('reached QA')):
                with self.assertRaisesRegex(ValueError,'reached QA'):
                    main.run(SimpleNamespace(r=job['stage_results'],db=self.db,job=job))
            audio.assert_not_called()
            render.assert_not_called()

    def test_repair_activity_belongs_to_current_claim_and_tracks_executor_reservation(self):
        from lemo_worker.main import claim_job
        from lemo_worker.activity import ClaimLost, record_activity
        self.db.q('CREATE TEMP TABLE jobs (LIKE public.jobs INCLUDING DEFAULTS)')
        saved = {'LEMO_RENDER':{'scenes':[{'seg':'hook','video_key':'saved/hook.mp4'}]},
                 'LEMO_REPAIR':{'approval_id':'approved-once'}, 'LEMO_RECOVERY':{'state':'approved'}}
        self.db.q("INSERT INTO jobs(id,kind,status,stage,stage_results) VALUES(%s,'lemo','NEW','RENDERING',%s::jsonb)",
                  (self.job['id'],json.dumps(saved)))
        job = claim_job(self.db,'worker-1')
        ctx = SimpleNamespace(job=job,r=job['stage_results'],db=self.db)
        record_activity(ctx,'preparing','meet')
        record_activity(ctx,'rendering','meet','original-call')
        self.assertIsNone(claim_job(self.db,'worker-2'))
        def stored():
            return self.db.one('SELECT stage_results FROM jobs WHERE id=%s',(job['id'],))['stage_results']
        self.assertEqual(stored()['LEMO_ACTIVITY'],{**job['stage_results']['LEMO_ACTIVITY'],
            'phase':'rendering','seg':'meet','call_id':'original-call','attempt':1,'approval_id':'approved-once'})
        self.db.q("UPDATE jobs SET locked_until=now()-interval '1 second'")
        resumed = claim_job(self.db,'worker-2')
        self.assertNotIn('seg',resumed['stage_results']['LEMO_ACTIVITY'])
        self.assertNotIn('call_id',resumed['stage_results']['LEMO_ACTIVITY'])
        with self.assertRaises(ClaimLost):
            record_activity(ctx,'composing')
        with self.assertRaises(ClaimLost):
            self.db.save_stage(job,'LEMO_SCENE_FAILURE',{'seg':'older-attempt'})
        with self.assertRaises(ClaimLost):
            self.db.status(job,'RENDERING','RENDERING')
        self.db.fail(job,'old renderer reply',True)
        self.db.fail(job,'old readiness backoff',False)
        self.db.release(job)
        self.assertNotIn('LEMO_SCENE_FAILURE',stored())
        self.assertEqual(self.db.one('SELECT status,locked_by,error FROM jobs WHERE id=%s',(job['id'],)),
                         {'status':'NEW','locked_by':'worker-2','error':None})
        record_activity(SimpleNamespace(job=resumed,r=resumed['stage_results'],db=self.db),'composing')
        self.assertEqual(stored()['LEMO_ACTIVITY']['attempt'],2)
        self.assertEqual(stored()['LEMO_ACTIVITY']['phase'],'composing')
        self.assertEqual(stored()['LEMO_RENDER'],saved['LEMO_RENDER'])

    def test_concurrent_duplicate_has_exactly_one_provider_call(self):
        count=0;lock=threading.Lock()
        def provider(_id):
            nonlocal count
            with lock:count+=1
            time.sleep(.1);return {'asset_keys':[],'provider_id':'mock-request','usage':{'verified_usd':.2}}
        def caller(_):
            db=DB()
            try:return Ledger(SimpleNamespace(db=db,job=self.job)).execute('same','elevenlabs','eleven_v4','narration',{'text':'ฝัน'},.4,provider)
            except AmbiguousCall:return 'blocked duplicate'
            finally:db.conn.close()
        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as ex:list(ex.map(caller,range(5)))
        self.assertEqual(count,1)
        self.assertEqual(self.db.one('SELECT count(*) AS n FROM creative_calls WHERE job_id=%s',(self.job['id'],))['n'],1)
    def test_reservations_compete_for_job_budget_atomically(self):
        def caller(i):
            db=DB()
            try:Ledger(SimpleNamespace(db=db,job=self.job)).reserve(str(i),'elevenlabs','eleven_v4','narration',{'part':i},.6);return 'reserved'
            except RuntimeError:return 'blocked'
            finally:db.conn.close()
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:result=list(ex.map(caller,range(2)))
        self.assertCountEqual(result,['reserved','blocked'])
    def test_timeout_retains_money_and_never_reposts(self):
        ledger=Ledger(self.ctx);count=0
        def provider(_):
            nonlocal count
            count+=1;raise TimeoutError('network response lost')
        with self.assertRaises(TimeoutError):ledger.execute('lost','elevenlabs','eleven_v4','narration',{},.8,provider)
        with self.assertRaises(AmbiguousCall):ledger.execute('lost','elevenlabs','eleven_v4','narration',{},.8,provider)
        with self.assertRaises(RuntimeError):ledger.reserve('other','elevenlabs','eleven_v4','narration',{},.3)
        self.assertEqual(count,1)
    def test_cancelled_jobs_and_changed_payloads_cannot_spend(self):
        ledger=Ledger(self.ctx);ledger.reserve('key','elevenlabs','eleven_v4','narration',{'a':1},.2)
        with self.assertRaises(RuntimeError):ledger.reserve('key','elevenlabs','eleven_v4','narration',{'a':2},.2)
        self.db.q("UPDATE jobs SET status='CANCELLED' WHERE id=%s",(self.job['id'],))
        with self.assertRaises(RuntimeError):ledger.reserve('new','elevenlabs','eleven_v4','narration',{},.2)
    def test_approved_classic_render_is_reserved_and_replayed_without_rendering_twice(self):
        from motion_worker import pipeline
        self.db.q('UPDATE creative_approvals SET allocations=%s::jsonb WHERE job_id=%s',(json.dumps({'compute':1}),self.job['id']))
        ctx=SimpleNamespace(db=self.db,job=self.job,pkg={'scene_code':'fixture scene','creative':{'allocations':{'compute':.6}}},r={'BUILDING_TIMELINE':{'timeline_key':'fixture'}})
        with patch.object(pipeline,'_stage_render',return_value={'final_key':'final','silent_key':'silent'}) as render:
            self.assertEqual(pipeline.stage_render(ctx)['final_key'],'final');self.assertEqual(pipeline.stage_render(ctx)['final_key'],'final');self.assertEqual(render.call_count,1)
    def test_approved_audio_checkpoint_reuses_each_chunk_and_sfx(self):
        from motion_worker import pipeline,creative_audio,eleven
        from motion_worker.storage import LocalStorage
        allocation={'narration':.7,'sfx':.2,'compute':.1}
        self.db.q('UPDATE creative_approvals SET allocations=%s::jsonb WHERE job_id=%s',(json.dumps(allocation),self.job['id']))
        tone=subprocess.check_output(['ffmpeg','-v','error','-f','lavfi','-i','sine=frequency=220:duration=0.6','-f','mp3','-'])
        pkg={'script':[{'id':'s1','text':'แมวพูดได้'},{'id':'s2','text':'เรื่องสมมติ'}],'voice':{'voice_id':'mock-voice','model_id':'eleven_v4'},'sfx':[{'id':'tap','prompt':'fixture-'+str(uuid.uuid4()),'duration':.5,'model_id':'eleven_text_to_sound_v3'}],'music':None,'creative':{'allocations':allocation}}
        # Voice ID is unique to this test run so a previous test database cache cannot mask dispatches.
        pkg['voice']['voice_id']='mock-'+str(uuid.uuid4())
        self.job['package']=pkg;self.db.q('UPDATE jobs SET package=%s::jsonb WHERE id=%s',(json.dumps(pkg),self.job['id']))
        def voice(text,*args,**kwargs):return tone,{'characters':list(text),'character_start_times_seconds':[i*.4/len(text) for i in range(len(text))],'character_end_times_seconds':[(i+1)*.4/len(text) for i in range(len(text))]},{'model_id':'eleven_v4','mock':True}
        with tempfile.TemporaryDirectory() as folder,patch.object(config,'WORKDIR',folder+'/work'),patch.object(eleven,'tts_with_timestamps',side_effect=voice) as tts,patch.object(eleven,'sound_effect',return_value=(tone,{'model_id':'eleven_text_to_sound_v3','mock':True})) as sfx:
            ctx=pipeline.Ctx(self.db,LocalStorage(folder+'/store'),self.job)
            first=creative_audio.stage_audio(ctx);second=creative_audio.stage_audio(ctx)
            self.assertEqual(first['narration_key'],second['narration_key']);self.assertEqual(tts.call_count,2);self.assertEqual(sfx.call_count,1)
            self.assertTrue(all(x['cache_hit'] for x in second['narration_manifest']));self.assertTrue(second['sfx_manifest'][0]['cache_hit'])


if __name__=='__main__':unittest.main()
