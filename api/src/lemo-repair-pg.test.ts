import {test} from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {randomUUID} from 'node:crypto';
import {Hono} from 'hono';
import {approveLemoRepair,repairPricing,reviseRepairQuote} from './lemo-repair-approval.js';
import {reserveRates} from './clip-costs.js';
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
    // Repricing must retain a mandatory rewrite of the identical failed input and its saved source.
    const forcedId=randomUUID(),savedCover={source_key:'cover.html',sha256:'verified-cover-digest'};
    const forced={...quote,write:['cover'],rewrite_sources:{cover:savedCover},replaces:{...quote.replaces,cover:randomUUID()}};
    await pool.query("INSERT INTO jobs(id,kind,status,package,stage_results) VALUES($1,'lemo','FAILED',$2,$3)",[forcedId,
      JSON.stringify({creative:{engine:'lemo',max_usd:1}}),JSON.stringify({LEMO_RECOVERY:{state:'awaiting_approval',revision,quote:forced}})]);
    const forcedRevision=await post(forcedId,'repair-quote',{revision,rewrite:['meet'],scene_brain:{provider:'anthropic',model:'claude-sonnet-4-6'}});
    assert.equal(forcedRevision.status,200);assert.deepEqual(forcedRevision.data.quote.write,['cover','meet']);
    assert.deepEqual(forcedRevision.data.quote.rewrite_sources,{cover:savedCover,meet:quote.sources.meet});
    // A quote at the real price of a request can already ask for the whole maximum of the draft. One more scene shares it.
    const dearId=randomUUID(),dear={...forced,allocations:{compute:.3,coding:.7},coding_cap_per_scene:.7,max_usd:1};
    await pool.query("INSERT INTO jobs(id,kind,status,package,stage_results) VALUES($1,'lemo','FAILED',$2,$3)",[dearId,
      JSON.stringify({creative:{engine:'lemo',max_usd:1}}),JSON.stringify({LEMO_RECOVERY:{state:'awaiting_approval',revision,quote:dear}})]);
    const shared=await post(dearId,'repair-quote',{revision,rewrite:['meet'],scene_brain:{provider:'anthropic',model:'claude-sonnet-4-6'}});
    assert.equal(shared.status,200,shared.data.error);assert.deepEqual(shared.data.quote.write,['cover','meet']);
    assert.deepEqual([shared.data.quote.max_usd,shared.data.quote.allocations,shared.data.quote.coding_cap_per_scene],[1,{compute:.3,coding:.7},.35]);
    // The worker expects the next request to cost what the same model and level really cost in this job. A smaller approval could draw nothing.
    const level=(reasoning:string)=>({provider:'anthropic',model:'claude-sonnet-4-6',reasoning}),knownId=randomUUID();
    await pool.query("INSERT INTO jobs(id,kind,status,package,stage_results) VALUES($1,'lemo','FAILED',$2,$3)",[knownId,JSON.stringify({creative:{engine:'lemo',max_usd:1,scene_brain:level('high')}}),
      JSON.stringify({LEMO_RECOVERY:{state:'awaiting_approval',revision,quote:{...forced,allocations:{compute:.3,coding:.2}}}})]);
    const repair=(await pool.query('INSERT INTO lemo_repair_approvals(job_id,revision,quote) VALUES($1,$2,$3) RETURNING id',[knownId,'a'.repeat(64),JSON.stringify({brain:level('low')})])).rows[0].id;
    for(const [output_tokens,paidBy] of [[30_000,null],[40_000,repair]])await pool.query(`INSERT INTO creative_calls(job_id,call_key,provider,model,category,request_hash,reserved_usd,status,usage,repair_id)
      VALUES($1,$2,'anthropic','claude-sonnet-4-6','coding','fixture',.1,'complete',$3,$4)`,[knownId,randomUUID(),JSON.stringify({input_tokens:1000,output_tokens}),paidBy]);
    let latest=revision;
    for(const [reasoning,cap] of [['high',.45375/.9],['low',.60375/.9],['medium',.2]] as const){
      const known=await post(knownId,'repair-quote',{revision:latest,rewrite:[],scene_brain:level(reasoning)});
      assert.equal(known.status,200,known.data.error);latest=known.data.revision;
      assert.ok(Math.abs(known.data.quote.coding_cap_per_scene-cap)<1e-9,`${reasoning}: ${known.data.quote.coding_cap_per_scene}`);
      assert.ok(Math.abs(known.data.quote.max_usd-cap-.3)<1e-9);
    }
    const revised=await post(child,'repair-quote',{revision,rewrite:[seg],scene_brain:{provider:'anthropic',model:'claude-sonnet-4-6'}});
    assert.equal(revised.status,200);assert.equal(revised.data.quote.max_usd,.5);
    assert.deepEqual(revised.data.quote.drawing_rates,reserveRates('claude-sonnet-4-6'),'another brain has other prices');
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

test('an approval records the drawing requests that got no answer, and only while they still have none',
  {skip:!process.env.LEMO_TEST_DATABASE_URL},async()=>{
  const pool=new pg.Pool({connectionString:process.env.LEMO_TEST_DATABASE_URL});
  try{
    assert.equal((await pool.query('SELECT current_database() AS name')).rows[0].name,'lemo_test');
    const quote=(lost:string[],more={})=>({brain:{provider:'openai',model:'gpt-6.2-sol'},write:['cover'],render:['cover'],sources:{},replaces:{},reused:[],
      render_identities:['scene-digest'],allocations:{compute:.3,coding:.1},coding_cap_per_scene:.1,render_cap_per_scene:.1,composition_cap:.2,max_usd:.4,compose:true,
      spent:{cover:{call_id:lost[0]}},lost,...more});
    const call=async(job:string,status:string)=>(await pool.query(`INSERT INTO creative_calls(job_id,call_key,provider,model,category,request_hash,reserved_usd,status)
      VALUES($1,$2,'anthropic','claude-opus-5-6','coding','fixture',.1,$3) RETURNING id`,[job,randomUUID(),status])).rows[0].id as string;
    const offer=async(job:string,q:any)=>{
      const revision=randomUUID().replaceAll('-','').repeat(2);
      await pool.query("UPDATE jobs SET status='FAILED',stage_results=stage_results||$2::jsonb WHERE id=$1",[job,JSON.stringify({LEMO_RECOVERY:{state:'awaiting_approval',revision,quote:q}})]);
      return ()=>approveLemoRepair(pool,job,revision,repairPricing(q).price_hash);
    };
    const accepted=async(id:string)=>(await pool.query('SELECT a.job_id FROM lemo_replaced_calls r JOIN lemo_repair_approvals a ON a.id=r.approval_id WHERE r.call_id=$1',[id])).rows.map(r=>r.job_id);
    const jobs=[randomUUID(),randomUUID()];
    for(const id of jobs)await pool.query("INSERT INTO jobs(id,kind,status,package) VALUES($1,'lemo','FAILED',$2)",[id,JSON.stringify({creative:{engine:'lemo',max_usd:1}})]);
    const lost=await call(jobs[0],'uncertain');
    const app=new Hono();
    registerCreative(app,pool,{guard:async(_c,n)=>n(),prepare:r=>r});
    const draft=(await pool.query("INSERT INTO drafts(topic,status,job_id,creative) VALUES('fixture','submitted',$1,$2) RETURNING id",
      [jobs[0],JSON.stringify({engine:'lemo',settings:{},selection:{plan:{scenes:[{seg:'cover'}]}}})])).rows[0].id;
    const redraw=async()=>(await app.request('/app/api/creative/'+draft+'/regenerate-scene',{method:'POST',headers:{'content-type':'application/json'},body:'{"seg":"cover"}'})).status;
    assert.equal(await redraw(),409,'a request nobody has accounted for blocks a new version');
    const approve=await offer(jobs[0],quote([lost]));
    // The answer turned up between the inspection and the click. The owner must see that first.
    await pool.query("UPDATE creative_calls SET status='complete' WHERE id=$1",[lost]);
    await assert.rejects(approve,/ผลลัพธ์ใหม่/);
    assert.equal((await pool.query('SELECT status FROM jobs WHERE id=$1',[jobs[0]])).rows[0].status,'FAILED');
    assert.deepEqual(await accepted(lost),[]);
    await pool.query("UPDATE creative_calls SET status='uncertain' WHERE id=$1",[lost]);
    await approve();
    assert.deepEqual(await accepted(lost),[jobs[0]]);
    assert.equal((await pool.query('SELECT status,actual_usd FROM creative_calls WHERE id=$1',[lost])).rows[0].status,'uncertain','a possible charge stays visible');
    assert.equal(await redraw(),201,'the finished repair no longer waits for the replaced request');
    // A later job that needed the same drawing can accept the same loss.
    await (await offer(jobs[1],quote([lost])))();
    assert.equal((await pool.query('SELECT status FROM jobs WHERE id=$1',[jobs[1]])).rows[0].status,'NEW');
    // A stopped render can be handed to a newer approval of the same job, never to another job.
    const render=(await pool.query(`INSERT INTO creative_calls(job_id,call_key,provider,model,category,request_hash,reserved_usd,status)
      VALUES($1,$2,'executor','canvas2d','compute','fixture',.1,'uncertain') RETURNING id`,[jobs[0],randomUUID()])).rows[0].id;
    const again=()=>offer(jobs[0],quote([lost],{replaces:{cover:render}}));
    await (await again())();
    const first=(await pool.query('SELECT approval_id FROM lemo_replaced_calls WHERE call_id=$1',[render])).rows[0].approval_id;
    await (await again())();
    assert.notEqual((await pool.query('SELECT approval_id FROM lemo_replaced_calls WHERE call_id=$1',[render])).rows[0].approval_id,first);
    await assert.rejects(await offer(jobs[1],quote([lost],{replaces:{cover:render}})),/งานซ่อมที่อนุมัติแล้ว/);
    assert.deepEqual(await accepted(render),[jobs[0]]);
  }finally{await pool.end();}
});

test('a repair pays for the check of every scene it writes, and a redraw continues from the picture in the clip',
  {skip:!process.env.LEMO_TEST_DATABASE_URL},async()=>{
  const pool=new pg.Pool({connectionString:process.env.LEMO_TEST_DATABASE_URL});
  const native=globalThis.fetch,prev=process.env.ANTHROPIC_API_KEY;
  try{
    assert.equal((await pool.query('SELECT current_database() AS name')).rows[0].name,'lemo_test');
    process.env.ANTHROPIC_API_KEY='fixture';
    globalThis.fetch=async url=>Response.json(String(url).endsWith('/health')?{service:'lemo-worker',scene_provider_keys:{anthropic:true}}
      :{data:[{id:'claude-sonnet-4-6'}],has_more:false});
    const revision='e'.repeat(64),brain={provider:'openai' as const,model:'gpt-6.2-sol'};
    const quote={brain,write:['cover'],render:['cover','party'],sources:{party:{source_key:'party.html'}},replaces:{party:randomUUID()},reused:[],
      render_identities:['a','b'],allocations:{compute:.3,coding:.2},coding_cap_per_scene:.1,render_cap_per_scene:.1,composition_cap:.2,max_usd:.5,
      compose:true,scene_review:{version:1},drawing_rates:reserveRates('gpt-6.2-sol')};
    const actions=(q:any)=>repairPricing(q).items.map(i=>i.action);
    assert.deepEqual(actions(quote),['coding','review','render','render','compose']);
    assert.deepEqual(actions({...quote,scene_review:undefined}),['coding','render','render','compose']);
    const id=randomUUID();
    await pool.query("INSERT INTO jobs(id,kind,status,package,stage_results) VALUES($1,'lemo','FAILED',$2,$3)",[id,
      JSON.stringify({creative:{engine:'lemo',max_usd:1}}),JSON.stringify({LEMO_RECOVERY:{state:'awaiting_approval',revision,quote}})]);
    const revised=await reviseRepairQuote(pool,id,revision,['party'],{provider:'anthropic',model:'claude-sonnet-4-6'});
    assert.deepEqual(revised.quote.write,['cover','party']);
    assert.equal(revised.quote.allocations.coding,.4);assert.equal(revised.quote.max_usd,.7);
    assert.deepEqual([revised.quote.scene_review,revised.quote.drawing_rates],[{version:1},reserveRates('claude-sonnet-4-6')]);

    const app=new Hono();
    registerCreative(app,pool,{guard:async(_c,n)=>n(),prepare:r=>r});
    const redraw=async(stages:(job:string)=>any)=>{
      const job=randomUUID();
      await pool.query("INSERT INTO jobs(id,kind,status,package,stage_results) VALUES($1,'lemo','FAILED',$2,$3)",[job,
        JSON.stringify({creative:{engine:'lemo',visual_version:2}}),JSON.stringify(stages(job))]);
      for(const key of ['written.html','repaired.html'])await pool.query("INSERT INTO assets(job_id,kind,storage_key,meta) VALUES($1,'lemo_source',$2,'{\"seg\":\"cover\"}')",[job,job+key]);
      const draft=(await pool.query("INSERT INTO drafts(topic,status,job_id,creative) VALUES('fixture','submitted',$1,$2) RETURNING id",
        [job,JSON.stringify({engine:'lemo',settings:{},selection:{plan:{scenes:[{seg:'cover'}]}}})])).rows[0].id;
      const reply=await app.request('/app/api/creative/'+draft+'/regenerate-scene',{method:'POST',headers:{'content-type':'application/json'},body:'{"seg":"cover"}'});
      assert.equal(reply.status,201);
      const next=(await pool.query('SELECT creative FROM drafts WHERE id=$1',[(await reply.json() as any).id])).rows[0];
      return String(next.creative.scene_repairs.cover.source_key).replace(job,'');
    };
    assert.equal(await redraw(job=>({LEMO_RENDER:{scenes:[{seg:'cover',source_key:job+'written.html'}]}})),'written.html','the repair is newer but not in the clip');
    assert.equal(await redraw(()=>({})),'repaired.html','an unfinished scene continues from its newest code');
    assert.equal(await redraw(()=>({LEMO_RENDER:{scenes:[{seg:'cover',video_key:'cover.mp4'}]}})),'repaired.html','an older clip did not record which code it shows');
    assert.equal(await redraw(job=>({LEMO_REVIEW:{cover:{verdict:'rejected',rejected:job+'repaired.html'}}})),'written.html','never from a repair that failed its proof');
  }finally{globalThis.fetch=native;if(prev===undefined)delete process.env.ANTHROPIC_API_KEY;else process.env.ANTHROPIC_API_KEY=prev;await pool.end();}
});

test('the repair of a story in one world is priced like its scenes, unless it paints the world again',
  {skip:!process.env.LEMO_TEST_DATABASE_URL},async()=>{
  const pool=new pg.Pool({connectionString:process.env.LEMO_TEST_DATABASE_URL});
  const native=globalThis.fetch,prev=process.env.ANTHROPIC_API_KEY;
  try{
    assert.equal((await pool.query('SELECT current_database() AS name')).rows[0].name,'lemo_test');
    process.env.ANTHROPIC_API_KEY='fixture';
    globalThis.fetch=async url=>Response.json(String(url).endsWith('/health')?{service:'lemo-worker',scene_provider_keys:{anthropic:true}}
      :{data:[{id:'claude-sonnet-4-6'}],has_more:false});
    const brain={provider:'anthropic' as const,model:'claude-sonnet-4-6',reasoning:'high' as const},revision='d'.repeat(64);
    // The price of one request in the quote, as `drawing_costs` in lemo-worker/lemo_worker/coding.py expects it. Each call: output tokens, whether it painted the world, and what is known to be billed.
    const price=async(calls:[tokens:number,world:boolean,usd?:number][],{write=['s2'],finished=['s1'],kept=[],staged=true}:{write?:string[];finished?:string[];kept?:string[];staged?:boolean}={})=>{
      const id=randomUUID(),plan={scenes:[{seg:'s1'},{seg:'s2'}]};
      await pool.query("INSERT INTO jobs(id,kind,status,package,stage_results) VALUES($1,'lemo','FAILED',$2,$3)",[id,
        JSON.stringify({creative:{engine:'lemo',max_usd:10,scene_brain:brain,...(staged?{stage_version:'one-world-v1'}:{}),selection:{plan}}}),
        JSON.stringify({LEMO_RENDER:{scenes:finished.map(seg=>({seg}))},LEMO_RECOVERY:{state:'awaiting_approval',revision,quote:{brain,write,render:[...write,...kept],sources:Object.fromEntries(kept.map(seg=>[seg,{source_key:seg}])),replaces:{},reused:finished,
          render_identities:['a'],allocations:{compute:.3,coding:.02},coding_cap_per_scene:.01,render_cap_per_scene:.1,composition_cap:.2,max_usd:.32,compose:true,scene_review:{version:1}}}})]);
      for(const [output_tokens,painted_world,usd] of calls)await pool.query(`INSERT INTO creative_calls(job_id,call_key,provider,model,category,request_hash,reserved_usd,actual_usd,status,usage)
        VALUES($1,$2,'anthropic','claude-sonnet-4-6','coding','fixture',.1,$3,'complete',$4)`,[id,randomUUID(),usd??null,JSON.stringify({output_tokens,...(painted_world?{painted_world}:{})})]);
      return Math.round((await reviseRepairQuote(pool,id,revision,[],brain)).quote.coding_cap_per_scene*900)/1000;
    };
    assert.equal(await price([[60_000,true],[10_000,false],[8_000,false]]),.15,'The world is there, so the dearest scene counts');
    assert.equal(await price([[60_000,true],[10_000,false]],{write:['s1','s2'],finished:[]}),.9,'The repair paints the world again');
    assert.equal(await price([[60_000,true],[10_000,false]],{write:['s1'],finished:[],kept:['s2']}),.15,'A scene that is only rendered again brings the world');
    assert.equal(await price([[60_000,true]]),.45,'No scene has come back yet: half of the world');
    // The worker leaves out what cost nothing and what nobody knows. Such a request says nothing about the next one.
    assert.equal(await price([[60_000,true],[10_000,false,0]]),.45);assert.equal(await price([[60_000,true],[0,false]]),.45);
    assert.equal(await price([[60_000,false],[10_000,false]],{staged:false}),.9,'Any other clip: the dearest request, as before');
  }finally{globalThis.fetch=native;if(prev===undefined)delete process.env.ANTHROPIC_API_KEY;else process.env.ANTHROPIC_API_KEY=prev;await pool.end();}
});

test('the real working list and owner detail agree through a repair, including failure and repeated inspection',
  {skip:!process.env.LEMO_TEST_DATABASE_URL},async()=>{
  process.env.MOTION_UI_PASSWORD='fixture-only';
  const {registerUi}=await import('./ui.js');
  const pool=new pg.Pool({connectionString:process.env.LEMO_TEST_DATABASE_URL});
  const app=new Hono(),job=randomUUID(),approvalId=randomUUID();
  const {requireUi}=registerUi(app,pool,{API_TOKEN:'fixture',retryJob:async()=>({ok:false})});
  registerCreative(app,pool,{guard:requireUi,prepare:r=>r});
  const headers={authorization:'Bearer fixture'};
  async function read(){
    const detail=await app.request('/app/api/creative/jobs/'+job+'?view=tracking',{headers});
    assert.equal(detail.status,200);assert.equal(detail.headers.get('cache-control'),'no-store');
    const summary=await detail.json() as any;assert.equal(summary.calls,undefined);assert.equal(summary.creative,undefined);
    const tracked=summary.tracking;
    const list=await app.request('/app/api/working',{headers});assert.equal(list.status,200);
    assert.equal(list.headers.get('cache-control'),'no-store');
    const appeared=(await list.json() as any).jobs.find((x:any)=>x.id===job);
    if(tracked.phase==='complete')assert.equal(appeared,undefined);else assert.deepEqual(appeared.tracking,tracked);
    return tracked;
  }
  try{
    assert.equal((await pool.query('SELECT current_database() AS n')).rows[0].n,'lemo_test');
    const scenes=['cover','shop','cta'].map(seg=>({seg}));
    const pkg={creative:{engine:'lemo',selection:{plan:{scenes}}}};
    await pool.query(`INSERT INTO jobs(id,kind,status,stage,package,stage_results) VALUES($1,'lemo','NEW','RENDERING',$2,$3)`,
      [job,JSON.stringify(pkg),JSON.stringify({LEMO_REPAIR:{approval_id:approvalId},LEMO_RECOVERY:{state:'approved'}})]);
    for(const [status,price] of [['reserved',null],['started',null],['uncertain',null],['complete',null],['complete',0]]){
      await pool.query("INSERT INTO creative_calls(job_id,call_key,provider,model,category,request_hash,reserved_usd,status,actual_usd) VALUES($1,$2,'executor','canvas2d','compute','fixture',.1,$3,$4)",[job,randomUUID(),status,price]);
    }
    assert.equal((await read()).phase,'queued');assert.equal((await read()).pending_costs,3);
    await pool.query("UPDATE jobs SET locked_by='fixture',locked_until=now()+interval '5 minutes',attempts=1 WHERE id=$1",[job]);
    assert.equal((await read()).phase,'repairing');
    await pool.query("UPDATE jobs SET status='RENDERING',stage_results=stage_results||$2::jsonb WHERE id=$1",[job,JSON.stringify({
      LEMO_ACTIVITY:{attempt:1,approval_id:approvalId,phase:'rendering',seg:'shop'},
      LEMO_RENDER:{scenes:[{seg:'cover',identity:'verified',video_key:'cover.mp4'}]},
    })]);
    const active=await read();assert.equal(active.progress,1/3);assert.equal(active.scene,'shop');
    await pool.query("UPDATE jobs SET status='FAILED',locked_by=NULL,locked_until=NULL,error='Scene shop failed: page.waitForFunction: Timeout' WHERE id=$1",[job]);
    const failed=await read();assert.equal(failed.action,'inspect');assert.equal(failed.scene,'shop');
    const responses=await Promise.all([1,2].map(()=>app.request('/app/api/creative/jobs/'+job+'/inspect',{method:'POST',headers})));
    assert.deepEqual(responses.map(r=>r.status),[200,200]);
    assert.equal((await read()).phase,'queued');
    const db=(await pool.query('SELECT stage_results FROM jobs WHERE id=$1',[job])).rows[0].stage_results;
    assert.equal(db.LEMO_RECOVERY_INCIDENT.seg,'shop');assert.equal(db.LEMO_ACTIVITY,undefined);
    assert.deepEqual(db.LEMO_RENDER.scenes.map((s:any)=>s.seg),['cover']);
    assert.equal((await pool.query('SELECT count(*) n FROM creative_calls WHERE job_id=$1',[job])).rows[0].n,'5');
    await pool.query("UPDATE jobs SET status='READY_TO_POST' WHERE id=$1",[job]);
    assert.equal((await read()).phase,'complete');
  }finally{await pool.end();}
});

test('the working list tells that a stopped clip without a ledger has a voice request without a saved file',
  {skip:!process.env.LEMO_TEST_DATABASE_URL},async()=>{
  process.env.MOTION_UI_PASSWORD='fixture-only';
  const {registerUi}=await import('./ui.js');
  const pool=new pg.Pool({connectionString:process.env.LEMO_TEST_DATABASE_URL}),app=new Hono();
  registerUi(app,pool,{API_TOKEN:'fixture',retryJob:async()=>({ok:false})});
  try{
    assert.equal((await pool.query('SELECT current_database() AS n')).rows[0].n,'lemo_test');
    const open={ELEVEN_INFLIGHT:{'tts_chunk:fixture':{attempt:1,what:'fixture'}}};
    for(const [status,stages,unsaved] of [['FAILED',open,true],['CANCELLED',open,true],['FAILED',{ELEVEN_INFLIGHT:{}},false],['FAILED',{},false]]){
      const job=randomUUID();
      await pool.query("INSERT INTO jobs(id,kind,status,stage,package,stage_results) VALUES($1,'episode',$2,'GENERATING_AUDIO','{}',$3)",[job,status,JSON.stringify(stages)]);
      const list=await (await app.request('/app/api/working',{headers:{authorization:'Bearer fixture'}})).json() as any;
      assert.equal(list.jobs.find((x:any)=>x.id===job).voice_unsaved,unsaved);
    }
  }finally{await pool.end();}
});

test('continuing a clip without a ledger allows its open voice requests once more, and only one press counts',
  {skip:!process.env.LEMO_TEST_DATABASE_URL},async()=>{
  const {resumeWithoutLedger}=await import('./voice-retry.js');
  const pool=new pg.Pool({connectionString:process.env.LEMO_TEST_DATABASE_URL});
  try{
    assert.equal((await pool.query('SELECT current_database() AS n')).rows[0].n,'lemo_test');
    const mark={attempt:2,what:'fixture',at:'2026-12-25T00:00:00+00:00'},allowed={...mark,allowed:true};
    for(const [status,stages,after] of [
      ['FAILED',{ELEVEN_INFLIGHT:{'tts_chunk:a':mark,'sfx:b':mark},TEST:{kept:1}},{ELEVEN_INFLIGHT:{'tts_chunk:a':allowed,'sfx:b':allowed},TEST:{kept:1}}],
      ['CANCELLED',{ELEVEN_INFLIGHT:{'music:c':mark}},{ELEVEN_INFLIGHT:{'music:c':allowed}}],
      ['FAILED',{ELEVEN_INFLIGHT:{}},{ELEVEN_INFLIGHT:{}}],['FAILED',{},{}]] as const){
      const job=randomUUID(),read=async()=>(await pool.query('SELECT status,error,attempts,locked_by,stage_results FROM jobs WHERE id=$1',[job])).rows[0];
      await pool.query(`INSERT INTO jobs(id,kind,status,stage,package,stage_results,attempts,error,locked_by,locked_until)
        VALUES($1,'episode',$2,'GENERATING_AUDIO','{}',$3,2,'fixture','old-worker',now())`,[job,status,JSON.stringify(stages)]);
      assert.equal(await resumeWithoutLedger(pool,job,'GENERATING_AUDIO'),true);
      assert.deepEqual(await read(),{status:'GENERATING_AUDIO',error:null,attempts:0,locked_by:null,stage_results:after});
      // The worker has taken the job and sent the request. The second press of a double click must not allow another one.
      await pool.query("UPDATE jobs SET attempts=1,locked_by='worker',stage_results=$2 WHERE id=$1",[job,JSON.stringify(stages)]);
      const taken=await read();
      assert.equal(await resumeWithoutLedger(pool,job,'GENERATING_AUDIO'),false);
      assert.deepEqual(await read(),taken);
    }
  }finally{await pool.end();}
});

test('a lost voice request is priced and accepted once for either engine, and everything else continues for free',
  {skip:!process.env.LEMO_TEST_DATABASE_URL},async()=>{
  process.env.MOTION_UI_PASSWORD='fixture-only';
  const {registerUi}=await import('./ui.js'),{retryCreativeJob}=await import('./creative-retry.js');
  const pool=new pg.Pool({connectionString:process.env.LEMO_TEST_DATABASE_URL});
  const app=new Hono();
  const {requireUi}=registerUi(app,pool,{API_TOKEN:'fixture',retryJob:id=>retryCreativeJob(pool,id)});
  registerCreative(app,pool,{guard:requireUi,prepare:r=>r});
  const headers={authorization:'Bearer fixture','content-type':'application/json'};
  const jobs='/app/api/creative/jobs/';
  const send=async(path:string,body?:object)=>{const r=await app.request(path,{method:'POST',headers,body:JSON.stringify(body||{})});return {status:r.status,body:await r.json() as any};};
  const listed=async(job:string)=>(await (await app.request('/app/api/working',{headers})).json() as any).jobs.find((x:any)=>x.id===job);
  try{
    assert.equal((await pool.query('SELECT current_database() AS n')).rows[0].n,'lemo_test');
    for(const [kind,engine] of [['lemo','lemo'],['episode','classic']]){
      const job=randomUUID(),stages={LEMO_RECOVERY:{state:'unknown'},LEMO_RECOVERY_INCIDENT:{error:'first reason'},KEPT:{key:'saved'}};
      await pool.query(`INSERT INTO jobs(id,kind,status,stage,package,stage_results,error,attempts) VALUES($1,$2,'FAILED','GENERATING_AUDIO',$3,$4,'fixture',3)`,
        [job,kind,JSON.stringify({creative:{engine,selection:{plan:{scenes:[]}}}}),JSON.stringify(stages)]);
      const add=async(status:string,result:object|null,usd:number,provider='elevenlabs')=>(await pool.query(`INSERT INTO creative_calls(job_id,call_key,provider,model,category,request_hash,reserved_usd,status,result)
        VALUES($1,$2,$3,'eleven_v4','narration','fixture',$4,$5,$6) RETURNING id`,[job,randomUUID(),provider,usd,status,result&&JSON.stringify(result)])).rows[0].id;
      const read=async()=>(await (await app.request(jobs+job,{headers})).json() as any);
      await add('complete',{audio_key:'good.mp3'},.4);await add('reconciled',null,.2);
      assert.equal((await read()).voice_quote,null);
      const open=[await add('uncertain',null,.03),await add('complete',{unusable:'ElevenLabs ทำเสียงให้แล้วแต่ใช้ไม่ได้'},.02)];
      const quote=(await read()).voice_quote;
      assert.deepEqual([quote.requests,quote.max_usd,[...quote.calls].sort()],[2,.05,[...open].sort()]);
      const shown=await listed(job);
      assert.equal(shown.open_voice,true);if(kind==='lemo')assert.equal(shown.tracking.action,'approve_voice');
      // Neither the button in the clip nor the one in the working list may ask ElevenLabs again by itself.
      for(const path of [jobs+job+'/retry','/app/api/jobs/'+job+'/retry']){
        const refused=await send(path);
        assert.equal(refused.status,409);assert.match(refused.body.error,/ElevenLabs.*ยืนยัน/);
      }
      const approve=(body:object)=>send(jobs+job+'/approve-voice',body),accept={revision:quote.revision,confirm:true};
      assert.deepEqual((await Promise.all([{revision:quote.revision},{...accept,confirm:false},{...accept,extra:1},{}].map(approve))).map(r=>r.status),[422,422,422,422]);
      const third=await add('started',null,.01);
      assert.equal((await approve(accept)).status,409,'the price changed after the owner saw it');
      await pool.query('DELETE FROM creative_calls WHERE id=$1',[third]);
      const clicks=await Promise.all([1,2,3].map(()=>approve(accept)));
      assert.deepEqual(clicks.map(r=>[r.status,r.body.duplicate??r.body.status]).sort(),[[200,'NEW'],[200,true],[200,true]].sort());
      const {rows:[row]}=await pool.query('SELECT status,error,attempts,stage_results FROM jobs WHERE id=$1',[job]);
      assert.deepEqual(row,{status:'NEW',error:null,attempts:0,stage_results:{KEPT:{key:'saved'}}});
      const {rows:accepted}=await pool.query('SELECT r.call_id,a.quote FROM lemo_replaced_calls r JOIN lemo_repair_approvals a ON a.id=r.approval_id WHERE a.job_id=$1',[job]);
      assert.deepEqual(accepted.map(r=>r.call_id).sort(),[...open].sort());assert.equal(accepted[0].quote.max_usd,.05);
      // Stopped again, now without an open request: the free button works, and accepting the old price again changes nothing.
      await pool.query("UPDATE jobs SET status='FAILED' WHERE id=$1",[job]);
      assert.equal((await approve(accept)).body.duplicate,true);
      assert.equal((await read()).voice_quote,null);assert.equal((await listed(job)).open_voice,false);
      assert.equal((await send(jobs+job+'/retry')).body.status,'NEW');
      // An open request of another provider still blocks a Classic clip. ElevenLabs has nothing to do with it.
      if(kind==='episode'){
        await pool.query("UPDATE jobs SET status='FAILED' WHERE id=$1",[job]);await add('uncertain',null,.1,'gemini');
        const blocked=await send(jobs+job+'/retry');assert.equal(blocked.status,409);assert.doesNotMatch(blocked.body.error,/ElevenLabs/);assert.equal((await listed(job)).open_voice,false);
      }
    }
    const parallax=randomUUID();
    await pool.query("INSERT INTO jobs(id,kind,status,package) VALUES($1,'lemo_director','FAILED','{\"creative\":{\"engine\":\"parallax\"}}')",[parallax]);
    assert.equal((await send(jobs+parallax+'/approve-voice',{revision:'0'.repeat(64),confirm:true})).status,409);
  }finally{await pool.end();}
});
