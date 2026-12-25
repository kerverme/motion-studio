import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {Hono} from 'hono';
import pg from 'pg';
import {registerParallaxTrial} from './parallax-trial.js';
import {STUDIO_DRAFT_BY_ID} from './studio-draft-queries.js';

test('Private qualification uses one approval, never publishes or retries an uncertain call',
  {skip:!process.env.LEMO_TEST_DATABASE_URL,timeout:300000},async t=>{
    const url=new URL(process.env.LEMO_TEST_DATABASE_URL!);
    assert.equal(url.pathname,'/lemo_test');
    assert.ok(['localhost','127.0.0.1'].includes(url.hostname));
    const db=new pg.Pool({connectionString:url.href,max:3});
    t.after(()=>db.end());
    process.env.PARALLAX_ENABLED='true';
    const app=new Hono(),base='/app/api/parallax-trial';
    const probe={version:1,imageRequestVersion:2,storage:true,voice:true,voiceHash:createHash('sha256').update('fixture').digest('hex'),
      image:{model:'gemini-nano-banana-3',available:true,reason:''}};
    registerParallaxTrial(app,db,{guard:(c,next)=>c.req.header('x-fixture')?next():Promise.resolve(c.json({},401)),
      probe:async()=>probe,signAsset:async()=> 'https://example.test/private'});
    const headers={'x-fixture':'1','content-type':'application/json'};
    const get=async()=>await (await app.request(base,{headers})).json() as any;
    const post=(revision:string,extra={})=>app.request(base,{headers,method:'POST',body:JSON.stringify({confirm:true,revision,...extra})});
    assert.equal((await app.request(base)).status,401);
    assert.equal((await app.request(base+'/media/main')).status,401);
    const modes=process.env.PARALLAX_FIXTURE_PYTHON?['render','fixed','changed','recover','damaged','done','timeout']:['done'];
    for(const mode of modes){
      const {revision,quote}=await get();
      assert.equal(quote.outputs,5);
      assert.equal(quote.text.length,53);
      assert.equal((await post(revision,{prompt:'other'})).status,400);
      probe.voice=false;
      assert.equal((await post(revision)).status,409);
      probe.voice=true;
      const rows=await Promise.all([post(revision),post(revision)].map(async r=>(await (await r).json() as any).id));
      assert.ok(rows[0]&&rows[0]===rows[1]);
      const job=(await db.query('SELECT * FROM jobs WHERE id=$1',[rows[0]])).rows[0];
      assert.equal(job.episode_id,null);
      const draft=job.package.creative.draft_id;
      assert.equal((await db.query(STUDIO_DRAFT_BY_ID,[draft])).rowCount,0);
      if(process.env.PARALLAX_FIXTURE_PYTHON){
        const store=mkdtempSync(join(tmpdir(),'trial-store-'));
        t.after(()=>rmSync(store,{recursive:true,force:true}));
        const run=(arg:string)=>{
          const out=spawnSync(process.env.PARALLAX_FIXTURE_PYTHON!,['../lemo-worker/tests/parallax_trial_fixture.py',arg,store],
            {encoding:'utf8',timeout:90000});
          assert.equal(out.status,0,out.stderr+out.stdout);
          console.log(arg,out.stdout);
        };
        const corrective=['fixed','changed'].includes(mode);
        const payment=corrective||['recover','damaged'].includes(mode);
        run(payment?'payment':mode==='render'?'renderfail':mode);
        const r=await get();
        if(mode==='render'){
          // Composition failed after all paid inputs were saved: a free, provider-free retry is offered.
          assert.equal(r.job.status,'FAILED');
          assert.match(r.job.result.errors.render,/^ValueError: Scene is outside narration boundaries/);
          assert.deepEqual(r.retry&&{resume:r.retry.resume,maxUsd:r.retry.maxUsd},{resume:'render',maxUsd:0});
          const paid=(await db.query('SELECT * FROM creative_calls ORDER BY id')).rows;
          const again=(version:string)=>post(version,{resume:'render'});
          assert.equal((await again(revision)).status,409);
          const ids=await Promise.all(Array.from({length:3},async()=>(await (await again(r.retry.revision)).json() as any).id));
          assert.ok(ids[0]&&ids[0]!==job.id&&ids.every(i=>i===ids[0]));
          const queued=await get();
          assert.equal(queued.job.id,ids[0]);
          assert.equal(queued.job.quote.render.attempt,1);
          assert.equal(queued.job.quote.render.source,job.id);
          assert.equal(queued.retry,null);
          assert.equal(queued.calls.length,3);
          assert.ok(['main','l1','l4','voice','composite'].every(p=>queued.media.includes(p)));
          assert.ok(!queued.media.includes('video'));
          run('rerender');
          const done=await get();
          assert.equal(done.job.id,ids[0]);
          assert.equal(done.job.status,'TRIAL_DONE');
          assert.equal(done.retry,null);
          assert.ok(done.media.includes('video'));
          assert.equal((await app.request(base+'/media/video',{headers})).status,302);
          assert.equal((await app.request(base+'/media/main',{headers})).status,302);
          assert.deepEqual((await db.query('SELECT * FROM creative_calls ORDER BY id')).rows,paid,'no provider call or reservation');
          assert.equal((await (await again(r.retry.revision)).json() as any).id,ids[0]);
          assert.equal((await again(r.retry.revision)).status,200);
          await db.query('DELETE FROM assets WHERE job_id=$1',[ids[0]]);
          await db.query('DELETE FROM creative_approvals WHERE job_id=$1',[ids[0]]);
          await db.query('DELETE FROM jobs WHERE id=$1',[ids[0]]);
        }else if(payment){
          const original=(await db.query('SELECT * FROM creative_calls WHERE job_id=$1 ORDER BY id',[job.id])).rows;
          assert.equal(r.calls.length,2);
          assert.equal(r.retry?.maxUsd,1.46);
          assert.equal(r.retry.resume,'images-402');
          const resume=(version:string)=>post(version,{resume:'images-402'});
          assert.equal((await resume(revision)).status,409);
          await db.query("UPDATE jobs SET result=jsonb_set(result,'{errors,main}',to_jsonb('timeout'::text)) WHERE id=$1",[job.id]);
          assert.equal((await get()).retry,null);
          assert.equal((await resume(r.retry.revision)).status,409);
          await db.query("UPDATE jobs SET result=$2 WHERE id=$1",[job.id,r.job.result]);
          const ids=await Promise.all(Array.from({length:3},async()=>(await (await resume(r.retry.revision)).json() as any).id));
          assert.ok(ids[0]&&ids[0]!==job.id&&ids.every(i=>i===ids[0]));
          assert.equal((await get()).job.quote.allocations.narration,0);
          run(corrective?'rejected':mode);
          const after=await get();
          assert.equal(after.retry,null);
          assert.equal(after.job.id,ids[0]);
          assert.equal(after.media.includes('video'),mode==='recover');
          assert.equal(after.calls.length,corrective?2:mode==='recover'?3:1);
          assert.equal(after.calls.filter((c:any)=>c.call_key==='voice').length,1);
          assert.equal((await (await resume(r.retry.revision)).json() as any).id,ids[0]);
          if(corrective){
            // Reproduce the exact pre-upgrade offer shape, keeping the original voice and refusals.
            const prev=ids[0];
            assert.equal(after.job.result.errors.main,'http_400');
            await db.query("UPDATE jobs SET package=package#-'{trial,imageRequestVersion}' WHERE id=$1",[prev]);
            await db.query("UPDATE creative_approvals SET quote=quote-'imageRequestVersion' WHERE job_id=$1",[prev]);
            probe.imageRequestVersion=1;
            assert.equal((await get()).retry,null);
            probe.imageRequestVersion=2;
            const before=await get();
            assert.equal(before.retry?.resume,'images-400');
            assert.equal(before.retry.maxUsd,1.46);
            const correct=()=>post(before.retry.revision,{resume:'images-400'});
            assert.equal((await post(r.retry.revision,{resume:'images-400'})).status,409);
            assert.equal((await resume(before.retry.revision)).status,409);
            for(const update of ["status='uncertain'","provider_id='existing'","actual_usd=.01","usage='{\"outputs\":1}'","result='{}'"]){
              await db.query('UPDATE creative_calls SET '+update+' WHERE job_id=$1',[prev]);
              assert.equal((await get()).retry,null,update);
              assert.equal((await correct()).status,409);
              await db.query("UPDATE creative_calls SET status='reconciled',provider_id=NULL,actual_usd=0,usage='{}',result=NULL WHERE job_id=$1",[prev]);
            }
            const old=(await db.query('SELECT * FROM creative_calls WHERE job_id=$1',[prev])).rows;
            const posted=await Promise.all(Array.from({length:4},async()=>(await (await correct()).json() as any).id));
            const fixed=posted[0];
            assert.ok(fixed&&fixed!==prev&&posted.every(id=>id===fixed));
            assert.equal((await get()).job.quote.voiceModel,null);
            if(mode==='changed')await db.query("UPDATE creative_calls SET provider_id='late' WHERE job_id=$1",[prev]);
            run(mode==='changed'?'changed':'recover');
            const final=await get();
            assert.equal(final.job.id,fixed);
            assert.equal(final.retry,null);
            assert.equal(final.media.includes('video'),mode==='fixed');
            assert.equal(final.calls.filter((c:any)=>c.call_key==='voice').length,1);
            assert.equal(final.calls.length,mode==='fixed'?3:1);
            assert.equal((await app.request(base+'/media/video',{headers})).status,mode==='fixed'?302:404);
            assert.equal((await (await correct()).json() as any).id,fixed);
            if(mode==='fixed')assert.deepEqual((await db.query('SELECT * FROM creative_calls WHERE job_id=$1',[prev])).rows,old);
            await db.query('DELETE FROM creative_calls WHERE job_id=$1',[fixed]);
            await db.query('DELETE FROM creative_approvals WHERE job_id=$1',[fixed]);
            await db.query('DELETE FROM jobs WHERE id=$1',[fixed]);
          }
          assert.deepEqual((await db.query('SELECT * FROM creative_calls WHERE job_id=$1 ORDER BY id',[job.id])).rows,original);
          await db.query('DELETE FROM creative_calls WHERE job_id=$1',[ids[0]]);
          await db.query('DELETE FROM creative_approvals WHERE job_id=$1',[ids[0]]);
          await db.query('DELETE FROM jobs WHERE id=$1',[ids[0]]);
        }else{
          assert.equal(r.retry,null);
          assert.equal(r.calls.length,3);
          assert.equal(r.calls.at(-1).status,mode==='done'?'complete':'uncertain');
          assert.equal(r.media.includes('video'),mode==='done');
          assert.ok(r.media.includes('main')&&r.media.includes('voice'));
        }
        assert.equal((await app.request(base+'/media/voice',{headers})).status,302);
        assert.equal((await app.request(base+'/media/probe',{headers})).status,404);
        assert.equal((await (await post(revision)).json() as any).id,job.id);
      }
      await db.query('DELETE FROM creative_calls WHERE job_id=$1',[job.id]);
      await db.query('DELETE FROM creative_approvals WHERE job_id=$1',[job.id]);
      await db.query('DELETE FROM drafts WHERE id=$1',[draft]);
      await db.query('DELETE FROM jobs WHERE id=$1',[job.id]);
    }
  });
