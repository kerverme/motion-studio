import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {Hono} from 'hono';
import pg from 'pg';
import {registerParallaxTrial} from './parallax-trial.js';
import {STUDIO_DRAFT_BY_ID} from './studio-draft-queries.js';

test('Private qualification uses one approval, never publishes or retries an uncertain call',
  {skip:!process.env.LEMO_TEST_DATABASE_URL,timeout:180000},async t=>{
    const url=new URL(process.env.LEMO_TEST_DATABASE_URL!);
    assert.equal(url.pathname,'/lemo_test');
    assert.ok(['localhost','127.0.0.1'].includes(url.hostname));
    const db=new pg.Pool({connectionString:url.href,max:3});
    t.after(()=>db.end());
    process.env.PARALLAX_ENABLED='true';
    const app=new Hono(),base='/app/api/parallax-trial';
    const probe={version:1,storage:true,voice:true,voiceHash:createHash('sha256').update('fixture').digest('hex'),
      image:{model:'gemini-nano-banana-3',available:true,reason:''}};
    registerParallaxTrial(app,db,{guard:(c,next)=>c.req.header('x-fixture')?next():Promise.resolve(c.json({},401)),
      probe:async()=>probe,signAsset:async()=> 'https://example.test/private'});
    const headers={'x-fixture':'1','content-type':'application/json'};
    const get=async()=>await (await app.request(base,{headers})).json() as any;
    const post=(revision:string,extra={})=>app.request(base,{headers,method:'POST',body:JSON.stringify({confirm:true,revision,...extra})});
    assert.equal((await app.request(base)).status,401);
    assert.equal((await app.request(base+'/media/main')).status,401);
    for(const mode of ['done','timeout']){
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
        const out=spawnSync(process.env.PARALLAX_FIXTURE_PYTHON,['../lemo-worker/tests/parallax_trial_fixture.py',mode],
          {encoding:'utf8',timeout:80000});
        assert.equal(out.status,0,out.stderr+out.stdout);
        console.log(out.stdout);
        const r=await get();
        assert.equal(r.calls.length,3);
        assert.equal(r.calls.at(-1).status,mode==='done'?'complete':'uncertain');
        assert.equal(r.media.includes('video'),mode==='done');
        assert.ok(r.media.includes('main')&&r.media.includes('voice'));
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
