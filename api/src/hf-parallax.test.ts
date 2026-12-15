// Real API and PostgreSQL locking. No worker claims this test's private schema.
// Provider availability and completed provider receipts are synthetic.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync,readdirSync} from 'node:fs';
import {test} from 'node:test';
import {Hono} from 'hono';
import pg from 'pg';
import {sampleRow} from '../tests/parallax-sample.js';
import {makeBoard} from './parallax-board.js';
import {registerParallax} from './parallax-routes.js';

test('Parallax Hybrid binds the quote, resumes once and reuses paid work after a camera edit', {
  skip:!process.env.LEMO_TEST_DATABASE_URL, timeout:90000
}, async t=>{
  const schema='hf_qa_'+randomUUID().replaceAll('-','');
  const pool=new pg.Pool({connectionString:process.env.LEMO_TEST_DATABASE_URL,max:4,
    options:'-c search_path='+schema});
  const env=process.env;
  process.env={...env,PARALLAX_ENABLED:'true',PARALLAX_PACKED_VERIFIED:'false',HF_PARALLAX_ENABLED:'true'};
  let ownSchema=false;
  t.after(async()=>{
    process.env=env;
    try{
      if(ownSchema)await pool.query('DROP SCHEMA '+schema+' CASCADE');
    }finally{await pool.end();}
  });
  const query=pool.query.bind(pool);
  assert.equal((await query('select current_database() as name')).rows[0].name,'lemo_test');
  await query('CREATE SCHEMA '+schema);
  ownSchema=true;
  assert.equal((await query('select current_schema() as name')).rows[0].name,schema);
  const dir=new URL('../migrations/',import.meta.url);
  for(const name of readdirSync(dir).filter(x=>x.endsWith('.sql')).sort())
    await query(readFileSync(new URL(name,dir),'utf8'));
  process.env.PARALLAX_CAPS_JSON=JSON.stringify({
    images:{'1K':.3},painting:{openai:{'gpt-6.3-astra':{xhigh:.09}}},
    narration:{eleven_v4:.0001},music:{music_v1:.001},sfx:{eleven_text_to_sound_v3:.001}
  });
  const price=(usd_per_shot:number)=>{
    process.env.HF_ESTIMATES_JSON=JSON.stringify({parallax:{
      version:'0.10.45',source:'isolated fixture',usd_per_shot,
      checked_at:'2025-01-01T00:00:00Z',valid_until:'2099-01-01T00:00:00Z'
    }});
  };
  const row=sampleRow();
  row.creative.settings.hf_mode='hybrid';
  const creative={...row.creative,parallax:{...row.creative.parallax,board:makeBoard(row)}};
  const id=(await query("INSERT INTO drafts(topic,status,draft,storyboard,creative) VALUES($1,'ready',$2,$3,$4) RETURNING id",
    [row.topic,row.draft,row.storyboard,creative])).rows[0].id;
  const app=new Hono();
  registerParallax(app,pool,{
    guard:async(c,n)=>c.req.header('x-owner')==='yes'?n():c.json({},401),
    prepare:r=>r.draft,readiness:async()=>'',checkBrain:async()=>{}
  });
  const url='/app/api/parallax/'+id;
  const request=async(action='',body?:object,code=200)=>{
    const r=await app.request(url+(action?'/'+action:''),{method:body?'POST':'GET',
      headers:{'content-type':'application/json','x-owner':'yes'},body:JSON.stringify(body)});
    const data=await r.json() as any;
    assert.equal(r.status,code,JSON.stringify([action,data.error,data.problems]));
    return data;
  };
  assert.equal((await app.request(url)).status,401);
  const approve=(revision:string,code=200)=>request('approve',{revision,confirm:true},code);
  delete process.env.HF_ESTIMATES_JSON;
  const missing=await request();
  assert.equal(missing.quote.hf_cost.estimate_usd,null);
  assert.equal(missing.quote.available,false);
  await approve(missing.revision,409);
  price(.03);
  const before=await request();
  assert.equal(before.quote.available,true);
  assert.equal(before.costs.usd_to_thb,34);
  assert.equal(before.costs.lines.find((x:any)=>x.category==='hf').usd,.03);
  price(.04);
  await approve(before.revision,409);
  assert.equal((await query('SELECT * FROM jobs')).rowCount,0);
  const fresh=await request();
  const replies=await Promise.all([1,2,3].map(()=>approve(fresh.revision)));
  const job_id=replies[0].job.id;
  assert.ok(replies.every(r=>r.job.id===job_id));
  assert.equal(replies[0].job.rendering.known_usd,null);
  assert.equal((await query('SELECT * FROM creative_calls')).rowCount,0);
  const signed=await query(`SELECT j.package,a.quote,
    a.quote->>'package_digest'=encode(sha256(convert_to(j.package::text,'UTF8')),'hex') AS valid
    FROM creative_approvals a JOIN jobs j ON a.job_id=j.id`);
  assert.equal(signed.rowCount,1);
  const saved=signed.rows[0];
  assert.equal(saved.valid,true);
  assert.equal(saved.quote.allocations.compute,.04);
  assert.deepEqual(saved.package.hyperframes,fresh.quote.hyperframes);
  assert.deepEqual(saved.package.production.quote.hf_cost,saved.quote.hf_cost);
  assert.equal((await request('cancel',{job_id})).job.status,'CANCELLED');
  process.env.HF_PARALLAX_ENABLED='false';
  await request('resume',{job_id},409);
  process.env.HF_PARALLAX_ENABLED='true';
  price(.05);
  await request('resume',{job_id},409);
  price(.04);
  const resumed=await request('resume',{job_id});
  assert.equal(resumed.job.id,job_id);
  assert.equal(resumed.job.status,'NEW');
  await request('resume',{job_id},409);
  await query("UPDATE jobs SET status='FAILED' WHERE id=$1",[job_id]);
  // Simulate committed media receipts and one unresolved voice call.
  await query(`INSERT INTO creative_calls(job_id,call_key,category,provider,model,request_hash,reserved_usd,status,result)
    SELECT j.id,p->>'key',p->>'category',p->>'provider',p->>'model','fixture',(p->>'cap')::numeric,
      CASE WHEN k='audio:s01' THEN 'uncertain' ELSE 'complete' END,'{"fixture":true}'::jsonb
    FROM jobs j,LATERAL jsonb_each(j.package#>'{production,plan}') AS work(k,p) WHERE j.id=$1`,[job_id]);
  assert.equal((await request()).job.status,'RECONCILIATION');
  await request('resume',{job_id},409);
  await query("UPDATE creative_calls SET status='complete',actual_usd=.001 WHERE job_id=$1 AND status='uncertain'",[job_id]);
  // A completed local composition has a checkpoint, no provider invoice.
  await query("UPDATE jobs SET stage_results=stage_results||'{\"HF_PX_COMPOSE\":{\"scene\":\"s01\"}}'::jsonb WHERE id=$1",[job_id]);
  const failed=await request();
  assert.equal(failed.job.rendering.known_usd,.001);
  assert.equal(failed.job.rendering.by_category.images,null);
  const target=failed.board.scenes.find((s:any)=>s.id===saved.package.hyperframes.segments[0]);
  target.camera=target.camera==='shake'?'push':'shake';
  const edited=await request('save',{revision:failed.revision,board:failed.board});
  assert.equal(edited.quote.output_images,0);
  assert.equal(edited.quote.hf_previous_usd,.04);
  assert.equal(edited.quote.previous_usd,Number((failed.quote.previous_usd+.04).toFixed(6)));
  assert.equal(edited.costs.lines.filter((l:any)=>l.category==='hf'&&l.phase==='recorded')[0].usd,.04);
  assert.equal(edited.quote.estimated_usd,.04);
  assert.equal(edited.job,null);
  await approve(fresh.revision,409);
  const replacement=await approve(edited.revision);
  assert.notEqual(replacement.job.id,job_id);
  assert.equal(replacement.job.rendering.known_usd,null);
  const second=(await query('SELECT package FROM jobs WHERE id=$1',[replacement.job.id])).rows[0].package;
  assert.ok(Object.values(second.production.plan).every((u:any)=>u.reuse&&u.cap===0));
  assert.equal((await query('SELECT * FROM creative_approvals')).rowCount,2);
  assert.equal((await query('SELECT * FROM creative_calls WHERE job_id=$1',[replacement.job.id])).rowCount,0);
  // Restoration of an identical local derivative has no new estimate.
  await query("UPDATE jobs SET status='READY_TO_POST' WHERE id=$1",[replacement.job.id]);
  const reused=await request();
  assert.ok(reused.job.rendering.cache_hit);
  assert.deepEqual(reused.costs.lines.filter((l:any)=>l.category==='hf').map((l:any)=>l.usd),[.04]);
  assert.equal((await query('SELECT * FROM publish_log')).rowCount,0);
});
