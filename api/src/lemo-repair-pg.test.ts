import {test} from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {randomUUID} from 'node:crypto';
import {Hono} from 'hono';
import {repairPricing} from './lemo-repair-approval.js';
import {registerCreative} from './creative-routes.js';

test('two operators inspecting an empty child ledger and approving competing repairs share one authorization',
  {skip:!process.env.LEMO_TEST_DATABASE_URL},async()=>{
  const pool=new pg.Pool({connectionString:process.env.LEMO_TEST_DATABASE_URL});
  const native=globalThis.fetch,prev=process.env.ANTHROPIC_API_KEY;
  try{
    assert.equal((await pool.query('SELECT current_database() AS name')).rows[0].name,'lemo_test');
    const app=new Hono();
    registerCreative(app,pool,{guard:async(_c,n)=>n(),prepare:r=>r});
    const post=async(job:string,path:string,data={})=>{
      const r=await app.request('/app/api/creative/jobs/'+job+'/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});
      return {status:r.status,data:await r.json() as any};
    };
    const parent=randomUUID(),child=randomUUID(),call=randomUUID(),seg='meet';
    for(const id of [parent,child])await pool.query("INSERT INTO jobs(id,kind,status,package) VALUES($1,'lemo','FAILED',$2)",[id,JSON.stringify({creative:{engine:'lemo',max_usd:1,...(id===child?{reference_job:parent}:{})}})]);
    await pool.query("INSERT INTO creative_calls(id,job_id,call_key,provider,model,category,request_hash,reserved_usd,status) VALUES($1,$2,$3,'executor','canvas2d','compute','fixture',.1,'uncertain')",[call,parent,randomUUID()]);
    // Explicit inspection must not fall through to normal production, even with no reservation.
    const isolated=randomUUID();
    await pool.query("INSERT INTO jobs(id,kind,status,package) VALUES($1,'lemo','FAILED',$2)",[isolated,JSON.stringify({creative:{engine:'lemo'}})]);
    assert.equal((await post(isolated,'inspect')).data.status,'inspecting');
    assert.equal((await pool.query('SELECT stage_results FROM jobs WHERE id=$1',[isolated])).rows[0].stage_results.LEMO_RECOVERY.state,'inspect');
    const inspect=await Promise.all([post(child,'retry'),post(child,'retry')]);
    assert.deepEqual(inspect.map(x=>x.status),[200,200]);
    assert.equal((await pool.query('SELECT stage_results FROM jobs WHERE id=$1',[child])).rows[0].stage_results.LEMO_RECOVERY.state,'inspect');
    const revision='f'.repeat(64),brain={provider:'openai',model:'gpt-6.2-sol'};
    const quote={brain,write:[],render:[seg],sources:{meet:{source_key:'fixture.html'}},replaces:{meet:call},reused:['hook'],render_identities:['scene-digest'],
      allocations:{compute:.3,coding:0},coding_cap_per_scene:.2,max_usd:.3,compose:true};
    for(const id of [parent,child])await pool.query("UPDATE jobs SET status='FAILED',stage_results=$2 WHERE id=$1",[id,JSON.stringify({LEMO_RECOVERY:{state:'awaiting_approval',revision,quote}})]);
    process.env.ANTHROPIC_API_KEY='fixture';
    globalThis.fetch=async(url,opts)=>{if(String(url).endsWith('/health'))return Response.json({service:'lemo-worker',scene_provider_keys:{anthropic:true}});assert.match(String(url),/^https:\/\/api\.anthropic\.com\/v1\/models/);assert.equal(opts?.method,undefined);
      return Response.json({data:[{id:'claude-sonnet-4-6'}],has_more:false});};
    const revised=await post(child,'repair-quote',{revision,rewrite:[seg],scene_brain:{provider:'anthropic',model:'claude-sonnet-4-6'}});
    assert.equal(revised.status,200);assert.equal(revised.data.quote.max_usd,.5);
    assert.deepEqual(revised.data.quote.write,['meet']);assert.equal(revised.data.quote.rewrite_sources.meet.source_key,'fixture.html');
    assert.equal((await post(child,'approve-repair',{revision,price_hash:repairPricing(quote).price_hash,confirm:true})).status,409,'obsolete quote');
    const revisedHash=revised.data.revision,approval={revision:revisedHash,price_hash:repairPricing(revised.data.quote).price_hash,confirm:true};
    const priorRates=process.env.MOTION_CREATIVE_RATES_JSON;
    try{
      process.env.MOTION_CREATIVE_RATES_JSON=JSON.stringify({coding:{model:'claude-sonnet-4-6',usd_per_unit:.1,checked_at:'2026-12-01',source:'fixture'}});
      assert.equal((await post(child,'approve-repair',approval)).status,409,'price changed after display');
    }finally{if(priorRates===undefined)delete process.env.MOTION_CREATIVE_RATES_JSON;else process.env.MOTION_CREATIVE_RATES_JSON=priorRates;}
    const first=await Promise.all([post(child,'approve-repair',approval),post(child,'approve-repair',approval)]);
    assert.deepEqual(first.map(x=>x.status),[200,200]);assert.equal(first.filter(x=>x.data.duplicate).length,1);
    const other=await post(parent,'approve-repair',{revision,price_hash:repairPricing(quote).price_hash,confirm:true});assert.equal(other.status,409);
    const ledger=await pool.query('SELECT a.quote FROM lemo_repair_approvals a JOIN lemo_replaced_calls c ON c.approval_id=a.id WHERE c.call_id=$1',[call]);
    assert.equal(ledger.rowCount,1);assert.equal(ledger.rows[0].quote.brain.provider,'anthropic');
    assert.equal((await pool.query('SELECT count(*) n FROM creative_calls WHERE job_id=$1',[child])).rows[0].n,'0');
  }finally{globalThis.fetch=native;if(prev===undefined)delete process.env.ANTHROPIC_API_KEY;else process.env.ANTHROPIC_API_KEY=prev;await pool.end();}
});
