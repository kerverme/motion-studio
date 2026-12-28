import {after,before,test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {Hono} from 'hono';
import pg from 'pg';
import {CreativeSettings,chooseStyle} from './creative.js';
import {withStudioPlannerSession} from './studio-queue.js';

process.env.MOTION_LLM_PROVIDER='openai';
process.env.OPENAI_API_KEY='mock-only';
process.env.OPENAI_BASE_URL='https://planner-fixture.invalid';
process.env.MOTION_OPENAI_WEB_SEARCH='true';
delete process.env.FIRECRAWL_API_KEY;
const {registerStudio}=await import('./studio.js');

const primary=new pg.Pool({connectionString:process.env.STUDIO_PLANNER_TEST_DATABASE_URL});
const replica=new pg.Pool({connectionString:process.env.STUDIO_PLANNER_TEST_DATABASE_URL});
after(async()=>{await primary.end();await replica.end();});
const databaseOptions={skip:!process.env.STUDIO_PLANNER_TEST_DATABASE_URL,timeout:30000};
before(async()=>{
  if(databaseOptions.skip)return;
  assert.equal((await primary.query('SELECT current_database() AS name')).rows[0].name,'studio_planner_test');
  const dir=new URL('../migrations/',import.meta.url);
  await primary.query('CREATE TABLE schema_migrations (name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
  for(const f of readdirSync(dir).filter(f=>f.endsWith('.sql')).sort()){
    await primary.query(readFileSync(new URL(f,dir),'utf8'));
    await primary.query('INSERT INTO schema_migrations(name) VALUES($1)',[f]);
  }
});

const story=JSON.parse(readFileSync(new URL('../../lemo-worker/tests/fixtures/dream.json',import.meta.url),'utf8'));
const storyboard={story_mode:'general',script:story.script,creative:story.creative,character_notes:'An atmospheric scene with no characters.',
  shots:story.script.map((s:any)=>({seg:s.id,visual:'Light over water',camera:'Wide shot',action:'The reflection moves',characters:[]}))};
const settings=CreativeSettings.parse({engine:'lemo'});
const creative={engine:'lemo',settings,selection:chooseStyle(story.creative,settings,story.script)};
const seed=async(topic:string,status='queued',checkpoint:unknown=null)=>(await primary.query(`INSERT INTO drafts(topic,status,model,reasoning,story_mode,storyboard,creative,planner_checkpoint)
  VALUES($1,$2,'gpt-6.2-sol','high','general',$3,$4,$5) RETURNING id`,[topic,status,JSON.stringify(storyboard),JSON.stringify(creative),checkpoint?JSON.stringify(checkpoint):null])).rows[0].id as string;

const setup=(pool:pg.Pool,fetch:typeof globalThis.fetch,now:()=>number)=>{
  const app=new Hono();
  let startup!:Promise<void>;
  const service=registerStudio(app,pool,{guard:async(_c,next)=>next(),plannerFetch:fetch,plannerNow:now,
    plannerSession:work=>{
      const sweep=withStudioPlannerSession(pool,work);
      startup??=sweep;
      return sweep;
    },
    createJob:async()=>{assert.fail('script review must precede production');},
    validate:()=>[],researchFreshness:()=>[],estimateCredits:()=>0});
  return {app,pump:service.pump,startup};
};
const row=async(id:string)=>(await primary.query('SELECT status,error,planner_checkpoint,log,job_id,draft,storyboard,artwork,problems FROM drafts WHERE id=$1',[id])).rows[0];
const read=async(service:ReturnType<typeof setup>,id:string)=>{
  const r=await service.app.request('/app/api/studio/drafts/'+id);assert.equal(r.status,200);return r.json();
};

test('two replicas advance new drafts while an existing request waits, then resume by receipt',databaseOptions,async t=>{
  const a=await seed('fixture-A'),b=await seed('fixture-B'),ambiguous=await seed('fixture-unknown'),failed=await seed('fixture-failed');
  const linked={...settings,brain_mode:'linked',
    writing_brain:{provider:'openai',model:'gpt-6.3-astra',reasoning:'xhigh'},
    scene_brain:{provider:'openai',model:'gpt-6.3-astra',reasoning:'medium'}};
  await primary.query("UPDATE drafts SET creative=$1,model='gpt-6.3-astra', reasoning='xhigh' WHERE id=$2",
    [JSON.stringify({...creative,settings:linked}),b]);
  const wire:string[]=[];
  const posts=new Map<string,number>();
  let aStatus='queued', failedRead=false;
  const completed=(id:string)=>Response.json({id,status:'completed',usage:{input_tokens:20,output_tokens:8},output:[
    {type:'function_call',name:'submit_episode',call_id:'metadata_'+id,
      arguments:JSON.stringify({title_th:'เพลงของแสงบนผิวน้ำ',sources:[],claims:[],captions:{}})},
  ]});
  const mock:typeof fetch=async(url,init)=>{
    assert.equal(new URL(String(url)).hostname,'planner-fixture.invalid');
    if(init?.method==='POST'){
      const body=JSON.parse(String(init.body));
      const topic=body.input[0].content.match(/Topic from the owner: ([\w-]+)/)?.[1];
      assert.ok(topic);
      wire.push('POST '+topic);
      posts.set(topic,(posts.get(topic)||0)+1);
      assert.equal(posts.get(topic),1);
      assert.equal(body.background,true);
      if(topic==='fixture-unknown')throw TypeError('provider disconnected before response');
      if(topic==='fixture-A')return Response.json({id:'resp_pending',status:'queued'});
      if(topic==='fixture-failed')return Response.json({id:'resp_failed',status:'in_progress'});
      if(topic==='fixture-B'){
        assert.equal(body.model,'gpt-6.3-astra');
        assert.deepEqual(body.reasoning,{effort:'xhigh'});
        assert.match(body.instructions,/scene.transition describes its EXIT/);
        return completed('resp_new_draft');
      }
      throw Error('unexpected create');
    }
    assert.equal(init?.method,'GET');
    const receipt=new URL(String(url)).pathname.split('/').at(-1);
    wire.push('GET '+receipt);
    if(receipt==='resp_failed')return Response.json({id:receipt,status:'failed',error:{code:'content_policy'}});
    if(receipt==='resp_legacy')return completed(receipt);
    assert.equal(receipt,'resp_pending');
    if(failedRead)return new Response('<gateway>',{status:503});
    return aStatus==='completed'?completed(receipt):Response.json({id:receipt,status:aStatus});
  };
  const original=setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn:any,ms?:number,...args:any[])=>ms===8000?undefined:original(fn,ms,...args));
  let clock=Date.now()+60_000;
  const now=()=>clock;
  const first=setup(primary,mock,now);
  const other=setup(replica,mock,now);
  await Promise.all([first.startup,other.startup]);
  assert.equal((await row(b)).status,'ready');
  const reopened=await read(other,b);
  assert.deepEqual(reopened.creative.settings.writing_brain,linked.writing_brain);
  assert.deepEqual(reopened.creative.settings.scene_brain,linked.scene_brain);
  assert.equal(reopened.reasoning,'xhigh');
  assert.equal((await row(a)).planner_checkpoint.calls.main.response_id,'resp_pending');
  assert.ok((await row(a)).planner_checkpoint.wait.next_poll_at>Date.now());
  assert.equal((await read(first,a)).planning.label,'รอคิว OpenAI');
  assert.equal((await read(first,ambiguous)).planning.phase,'uncertain');
  assert.equal((await read(first,ambiguous)).uncertain_planner_charge,true);
  assert.deepEqual(wire,['POST fixture-A','POST fixture-B','POST fixture-unknown','POST fixture-failed']);
  const old=(await row(a)).planner_checkpoint;
  const requestedAt=old.calls.main.requested_at;
  old.calls={main:{response_id:'resp_legacy'}};
  delete old.wait;
  const legacy=await seed('fixture-legacy','writing',old);

  // Fresh registration rebuilds the planner from persisted state, rather than an in-memory continuation.
  const restarted=setup(replica,mock,now);
  await restarted.startup;
  assert.equal((await row(legacy)).status,'ready');
  assert.ok(wire.includes('GET resp_legacy'));
  failedRead=true;
  clock+=31*60_000;
  await restarted.pump();
  assert.equal((await row(a)).status,'researching');
  assert.equal((await read(restarted,a)).planning.phase,'retry_read');
  assert.equal((await read(restarted,a)).planning.started_at,requestedAt);
  assert.equal((await row(failed)).status,'failed');
  assert.match((await row(failed)).error,/content_policy/);
  assert.equal((await read(restarted,failed)).planning.phase,'failed');

  failedRead=false;aStatus='in_progress';
  clock+=10_000;await restarted.pump();
  assert.equal((await read(restarted,a)).planning.label,'กำลังประมวลผล');
  aStatus='completed';
  clock+=10_000;await Promise.all([first.pump(),restarted.pump()]);
  assert.equal((await row(a)).status,'ready');
  assert.equal((await row(a)).planner_checkpoint,null);
  assert.equal((await row(a)).job_id,null);
  assert.deepEqual([...posts.values()],[1,1,1,1]);
  assert.equal(wire.filter(m=>m==='GET resp_pending').length,3);
});

test('a scene queued for 31 minutes survives restart with its script, drawings and original receipt while another draft finishes',databaseOptions,async t=>{
  const original=setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn:any,ms?:number,...args:any[])=>ms===8000?undefined:original(fn,ms,...args));
  const sleep=(ms:number)=>new Promise(resolve=>original(resolve,ms));
  const script=[
    {id:'open',beat:'hook',text:'เงาในน้ำหายไปไหน'},
    ...['ripple','leaf','bridge','shore'].map(id=>({id,beat:'rehook',text:'ลองมองตามใบไม้ที่ลอยผ่านผิวน้ำ เมื่อลมพัดมา เงาของต้นไม้ก็ขยับไปพร้อมกับระลอกคลื่น ลองตามหาเงาที่กลับมาอีกครั้ง'})),
    {id:'end',beat:'cta',text:'เคยเห็นเงาแบบนี้ที่ไหนบ้าง ลองเล่าให้ฟังหน่อย'},
  ];
  const board={story_mode:'general',script,character_notes:'Light over a pond without a presenter.',
    shots:script.map(s=>({seg:s.id,characters:[],visual:'Tree reflections on a pond',camera:'Wide shot',action:'Ripples cross the water'}))};
  const scenes=script.map((s,i)=>({seg:s.id,type:'custom',code:'def draw(c,t,p):\n  c.circle('+String(200+i*40)+',450,80,"cream")'}));
  const source='https://example.org/pond';
  const metadata={title_th:'เงาที่หายไปในน้ำ',format:'mystery',sources:[{url:source,publisher:'Fixture',published:String(new Date().getUTCFullYear()),claim:'นิทานสมมติ'}],
    claims:[{text:'เรื่องนี้เป็นเรื่องสมมติ',kind:'assumption',source_ids:[]}],
    captions:Object.fromEntries(['facebook','instagram','tiktok','youtube','twitter'].map(k=>[k,'เงาที่หายไปในน้ำ']))};
  const tool=(name:string,input:unknown,id:string)=>({type:'function_call',name,arguments:JSON.stringify(input),call_id:'call_'+id});
  const complete=(id:string,output:unknown[])=>Response.json({id:'resp_'+id,status:'completed',output,usage:{input_tokens:12,output_tokens:5}});
  const createStages:string[]=[], reads:string[]=[];
  const held='leaf';
  let status='queued',clock=Date.now()+60_000;
  const now=()=>clock;
  const provider:typeof fetch=async(url,init)=>{
    const path=new URL(String(url));
    assert.equal(path.hostname,'planner-fixture.invalid');
    if(init?.method==='GET'){
      assert.equal(path.pathname,'/v1/responses/resp_'+held);
      reads.push(path.pathname);
      return status==='completed'?complete(held,[tool('draw_scene',{scene:scenes[2]},held)]):Response.json({id:'resp_'+held,status});
    }
    assert.equal(init?.method,'POST');assert.equal(path.pathname,'/v1/responses');
    const body=JSON.parse(String(init.body));
    assert.equal(body.background,true);
    if(body.input[0].content.includes('fixture-neighbour')){
      createStages.push('neighbour');
      return complete('neighbour',[tool('submit_episode',{title_th:'เรื่องของผิวน้ำ',sources:[],claims:[],captions:{}},'metadata')]);
    }
    const steps=body.input.filter((i:any)=>i.type==='function_call_output');
    const stage=steps.length===0?'plan':steps.length<=scenes.length?scenes[steps.length-1].seg:steps.length===scenes.length+1?'review':'finish';
    if(createStages.includes(stage))throw Error('unexpected duplicate POST for '+stage);
    createStages.push(stage);
    if(stage==='plan')return complete(stage,[{type:'web_search_call',status:'completed',action:{type:'open_page',url:source}},tool('plan_story',board,stage)]);
    if(stage===held)return Response.json({id:'resp_'+held,status});
    if(steps.length<=scenes.length)return complete(stage,[tool('draw_scene',{scene:scenes[steps.length-1]},stage)]);
    return complete(stage,[tool('submit_episode',metadata,stage)]);
  };
  const id=(await primary.query("INSERT INTO drafts(topic,status,model,story_mode) VALUES('fixture-drawing','queued','gpt-6.2-sol','general') RETURNING id")).rows[0].id;
  const first=setup(primary,provider,now);
  async function until(check:()=>Promise<boolean>){
    for(let i=0;i<500;i++){if(await check())return;await sleep(15);}
    const r=await row(id);
    assert.fail(JSON.stringify({status:r.status,error:r.error,problems:r.problems,log:r.log?.slice(-3),createStages,reads}));
  }
  await first.startup;
  const initial=await row(id);
  assert.deepEqual(initial.storyboard.script,script);
  assert.deepEqual(initial.artwork.scenes,scenes.slice(0,2));
  const start=initial.planner_checkpoint.wait.started_at;
  assert.equal(start,clock);
  assert.equal(initial.planner_checkpoint.calls.main.response_id,'resp_'+held);
  assert.deepEqual(initial.planner_checkpoint.state.artwork.scenes,scenes.slice(0,2));

  clock+=31*60_000;
  await first.pump();
  const b=await seed('fixture-neighbour');
  const restarted=setup(replica,provider,now);
  await restarted.startup;
  assert.equal((await row(b)).status,'ready');
  const parked=await read(restarted,id);
  assert.equal(parked.planning.label,'รอคิว OpenAI');
  assert.equal(parked.planning.notice,'รอนานผิดปกติ · กำลังตรวจงานเดิม');
  assert.equal(clock-parked.planning.started_at,31*60_000);
  assert.equal(parked.planning.next_poll_at,clock+10_000);
  assert.deepEqual(parked.scene_progress,{done:2,total:6});
  const list=await (await restarted.app.request('/app/api/studio/drafts')).json();
  assert.deepEqual(list.drafts.find((d:any)=>d.id===id).scene_progress,parked.scene_progress);
  assert.deepEqual((await row(id)).artwork,initial.artwork);
  assert.equal(reads.length,1);

  clock+=9_999;
  await Promise.all([first.pump(),restarted.pump()]);
  assert.equal(reads.length,1,'restarting did not bypass the saved due time');
  status='in_progress';clock+=1;
  await Promise.all([first.pump(),restarted.pump()]);
  const running=await read(restarted,id);
  assert.equal(running.planning.label,'กำลังประมวลผล');
  assert.equal(running.planning.started_at,start);
  assert.equal(running.planning.checked_at,clock);
  assert.equal(running.planning.notice,parked.planning.notice);
  assert.deepEqual(running.scene_progress,parked.scene_progress);
  assert.equal(reads.length,2);

  status='completed';clock+=10_000;
  const resumed=restarted.pump();
  // Emulate the preview worker on its real DB queue; no model or renderer is called.
  const previews={scenes:scenes.map((s,i)=>({seg:s.seg,errors:[],frames:Array(i===0?3:2).fill('ZnJhbWU=')}))};
  await until(async()=>{
    await primary.query("UPDATE art_checks SET status='done',result=$2 WHERE draft_id=$1 AND status='pending'",[id,JSON.stringify(previews)]);
    const draft=await row(id);
    assert.notEqual(draft.status,'failed',JSON.stringify({error:draft.error,problems:draft.problems}));
    return draft.status==='ready';
  });
  await resumed;
  const ready=await row(id);
  assert.equal(ready.job_id,null);
  assert.deepEqual(ready.storyboard,initial.storyboard);
  assert.deepEqual(ready.draft.script,script);
  assert.deepEqual(ready.draft.scenes,scenes);
  assert.deepEqual(ready.artwork.scenes,scenes);
  assert.deepEqual((await read(restarted,id)).scene_progress,{done:6,total:6});
  assert.equal(ready.planner_checkpoint,null);
  assert.deepEqual(createStages,['plan','open','ripple',held,'neighbour','bridge','shore','end','review','finish']);
  assert.deepEqual(reads,Array(3).fill('/v1/responses/resp_'+held));
});

test('a change to one scene, answered after the run went back to the database, costs one drawing, and a stop with every picture saved waits for the owner',databaseOptions,async t=>{
  const original=setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn:any,ms?:number,...args:any[])=>ms===8000?undefined:original(fn,ms===1500?20:ms,...args));
  const text='ลองมองตามใบไม้ที่ลอยผ่านผิวน้ำ เมื่อลมพัดมา เงาของต้นไม้ก็ขยับไปพร้อมกับระลอกคลื่น ลองตามหาเงาที่กลับมาอีกครั้ง';
  const script=[{id:'open',beat:'hook',text:'เงาในน้ำหายไปไหน'},...['ripple','leaf','bridge','shore'].map(id=>({id,beat:'rehook',text})),
    {id:'end',beat:'cta',text:'เคยเห็นเงาแบบนี้ที่ไหนบ้าง ลองเล่าให้ฟังหน่อย'}];
  // A directed plan, as every new Classic draft has one: each of its shots holds objects, whose keys the database sorts.
  const board={story_mode:'general',script,character_notes:'Light over a pond without a presenter.',sound_policy:{mode:'quiet',owner_quote:'งด SFX'},
    narrative:{premise:'A reflection leaves the pond when the wind comes',central_question:'Where does the reflection go?',throughline:'Follow one leaf across the pond',payoff:'The reflection comes back when the water is still'},
    shots:script.map(s=>({seg:s.id,characters:[],visual:'Tree reflections on a pond',camera:'Wide shot',action:'Ripples cross the water',
      continuity:{from:'The leaf floats on the still pond',to:'The leaf has moved on across the pond'},
      motion_beats:[{start:0,end:0.5,action:'The wind pushes the leaf forward',purpose:'Show what sets the water moving'},{start:0.5,end:1,action:'The ripples break the reflection',purpose:'Show where the reflection goes'}],
      subjects:[{id:'leaf',description:'A yellow leaf on the water'}]}))};
  const picture=(seg:string,x:number)=>({seg,type:'custom',depicted_subjects:['leaf'],code:`def draw(c,t,p):\n  c.circle(${x},450+30*sin(t),80,"cream")`});
  const source='https://example.org/pond';
  const metadata={title_th:'เงาที่หายไปในน้ำ',format:'mystery',sfx:[],sources:[{url:source,publisher:'Fixture',published:String(new Date().getUTCFullYear()),claim:'นิทานสมมติ'}],
    claims:[{text:'เรื่องนี้เป็นเรื่องสมมติ',kind:'assumption',source_ids:[]}],
    captions:Object.fromEntries(['facebook','instagram','tiktok','youtube','twitter'].map(k=>[k,'เงาที่หายไปในน้ำ']))};
  const tool=(name:string,input:unknown)=>({type:'function_call',name,arguments:JSON.stringify(input),call_id:'call_'+posts.length});
  const steps:[string,()=>unknown[],number?][]=[
    ['plan',()=>[{type:'web_search_call',status:'completed',action:{type:'open_page',url:source}},tool('plan_story',board)]],
    ...script.map(({id},i):[string,()=>unknown[]]=>['draw '+id,()=>[tool('draw_scene',{scene:picture(id,200+i*40)})]]),
    ['submit',()=>[tool('submit_episode',metadata)]],
    ['revise',()=>[tool('revise_story',{segments:[{seg:'leaf',camera:'Closer to the leaf'}]})]],
    ['draw leaf again',()=>[tool('draw_scene',{scene:picture('leaf',500)})]],
    // This answer uses up what one draft may read, so the look at the new picture never starts.
    ['submit again',()=>[tool('submit_episode',metadata)],1_200_000],
  ];
  const posts:string[]=[];let waiting:Response|undefined,clock=Date.now()+60_000;
  const provider:typeof fetch=async(url,init)=>{
    assert.equal(new URL(String(url)).hostname,'planner-fixture.invalid');
    if(init?.method==='GET'){assert.ok(waiting);const answer=waiting;waiting=undefined;return answer;}
    const step=steps[posts.length];assert.ok(step,'no request is left to send');
    posts.push(step[0]);
    const id='resp_look_'+posts.length,answer=Response.json({id,status:'completed',output:step[1](),usage:{input_tokens:step[2]??100,output_tokens:10}});
    if(step[0]!=='revise')return answer;
    waiting=answer;return Response.json({id,status:'queued'});
  };
  const id=(await primary.query("INSERT INTO drafts(topic,note,status,model,story_mode,director_version,presenter_kind) VALUES('fixture-look','งด SFX','queued','gpt-6.2-sol','general',1,'context') RETURNING id")).rows[0].id;
  const service=setup(primary,provider,()=>clock);
  const frame='ZnJhbWU=',looked={scenes:script.map(({id},i)=>({seg:id,errors:[],frames:Array(i?2:3).fill(frame),motion:{complete:true,samples:2},motion_strip:frame}))};
  const until=async(done:(draft:any)=>boolean)=>{
    for(let i=0;i<400;i++){
      await primary.query("UPDATE art_checks SET status='done',result=$2 WHERE draft_id=$1 AND status='pending'",[id,JSON.stringify(looked)]);
      const draft=await row(id);if(done(draft))return draft;
      await new Promise(resolve=>original(resolve,15));
    }
    const {status,error,problems,log}=await row(id);assert.fail(JSON.stringify({status,error,problems,log:log.slice(-4),posts}));
  };
  const first=await until(draft=>draft.status==='failed'||draft.planner_checkpoint?.wait?.state==='queued');
  await service.startup;
  assert.equal(posts.at(-1),'revise');
  assert.deepEqual(first.problems,[],'the look at finished pictures is not a list of faults');
  assert.ok(first.log.some((entry:any)=>entry.msg==='วาดตัวอย่างครบทุกฉากแล้ว กำลังตรวจภาพเทียบกับบท'));
  assert.deepEqual(Object.keys(first.planner_checkpoint.state.storyboard.shots[0].continuity),['to','from'],'the database returns the keys in another order');

  clock+=10_000;
  const resumed=service.pump(),stopped=await until(draft=>draft.status==='failed');
  await resumed;
  assert.deepEqual(posts,steps.map(([name])=>name),'one scene is drawn again, and nothing else');
  assert.ok(stopped.log.some((entry:any)=>entry.msg==='แก้บทเฉพาะฉากแล้ว · เก็บภาพเดิม 5 ฉาก · ต้องวาด 1 ฉาก'));
  assert.deepEqual(Object.fromEntries(stopped.artwork.scenes.map((scene:any)=>[scene.seg,scene.code])),
    Object.fromEntries(script.map(({id},i)=>[id,picture(id,id==='leaf'?500:200+i*40).code])),'the other five are the pictures drawn first');
  assert.deepEqual(stopped.problems,[]);
  assert.equal(stopped.log.at(-1).msg,stopped.error,'the log does not call this a failure either');
  const opened=await read(service,id),listed=(await (await service.app.request('/app/api/studio/drafts')).json()).drafts;
  assert.equal(opened.waits_for_review,true);assert.deepEqual(opened.scene_progress,{done:6,total:6});
  assert.equal(listed.find((draft:any)=>draft.id===id).waits_for_review,true);
  assert.ok(listed.some((draft:any)=>draft.status==='failed'&&draft.id!==id&&draft.waits_for_review===false),'every other stop stays a failure');
});

test('a suspended trend source check restores its consulted URLs by reading the same OpenAI receipt',databaseOptions,async t=>{
  const original=setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn:any,ms?:number,...args:any[])=>original(ms===8000?()=>{}:fn,ms===8000?0:ms,...args));
  const id=await seed('fixture-saved-source');
  const source='https://example.org/news/original';
  await primary.query('UPDATE drafts SET trend_context=$2 WHERE id=$1',[id,JSON.stringify({sources:[{url:source,title:'Saved source'}]})]);
  const calls:string[]=[];
  let clock=Date.now();
  const mock:typeof fetch=async(url,init)=>{
    const path=new URL(String(url));
    if(init?.method==='GET'){
      calls.push('GET '+path.pathname);
      assert.equal(path.pathname,'/v1/responses/resp_saved_source');
      const sources=path.searchParams.getAll('include[]').includes('web_search_call.action.sources') ? [{url:source}] : [];
      return Response.json({id:'resp_saved_source',status:'completed',output:[
        {type:'web_search_call',status:'completed',action:{type:'search',query:'saved source',sources}},
        {type:'message',content:[{type:'output_text',text:'Original source checked.'}]}
      ]});
    }
    const body=JSON.parse(String(init?.body));
    if(body.instructions?.includes('verify source pages')){
      calls.push('POST verify');return Response.json({id:'resp_saved_source',status:'queued'});
    }
    calls.push('POST main');
    return Response.json({id:'resp_story_metadata',status:'completed',output:[{type:'function_call',name:'submit_episode',call_id:'submit',
      arguments:JSON.stringify({title_th:'เพลงของแสงบนผิวน้ำ',sources:[],claims:[],captions:{}})}]});
  };
  const first=setup(primary,mock,()=>clock);
  await first.startup;
  assert.equal((await row(id)).planner_checkpoint.wait.key,'trend-verify-0');
  clock+=11_000;
  const second=setup(replica,mock,()=>clock);
  await second.startup;
  const result=(await primary.query('SELECT status,trend_context FROM drafts WHERE id=$1',[id])).rows[0];
  assert.equal(result.status,'ready');
  assert.deepEqual(result.trend_context.rechecked_urls,[source]);
  assert.deepEqual(calls,['POST verify','GET /v1/responses/resp_saved_source','POST main']);
});

// A draft whose own writer is Claude. `during` runs while Claude works on the request.
const claudeWriter=async(t:TestContext,topic:string,during=async()=>{})=>{
  const id=await seed(topic);
  const separate={...settings,brain_mode:'separate',
    writing_brain:{provider:'anthropic',model:'claude-sonnet-4-6',reasoning:'max'},
    scene_brain:{provider:'openai',model:'gpt-6.3-astra',reasoning:'medium'}};
  await primary.query("UPDATE drafts SET creative=$1,model='claude-sonnet-4-6',reasoning='max' WHERE id=$2",
    [JSON.stringify({...creative,settings:separate}),id]);
  const old=process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY='mock-only';
  t.after(()=>{if(old===undefined)delete process.env.ANTHROPIC_API_KEY;else process.env.ANTHROPIC_API_KEY=old;});
  const original=setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn:any,ms?:number,...args:any[])=>ms===8000?undefined:original(fn,ms,...args));
  const requests:any[]=[];
  t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    assert.equal(new URL(url).pathname,'/v1/messages');
    requests.push(JSON.parse(String(init.body)));
    await during();
    return Response.json({usage:{input_tokens:20,output_tokens:8},content:[
      {type:'tool_use',id:'tool_claude',name:'submit_episode',input:{title_th:'เพลงของแสงบนผิวน้ำ',sources:[],claims:[],captions:{}}}
    ]});
  });
  return {id,separate,requests,service:setup(primary,async()=>{throw Error('unexpected OpenAI call');},Date.now)};
};

test('separate writer reaches Claude Messages with the saved effort, even on an OpenAI planner',databaseOptions,async t=>{
  const {id,separate,requests,service}=await claudeWriter(t,'fixture-claude');
  await service.startup;
  const result=await row(id);
  assert.equal(result.status,'ready',result.error);
  assert.equal(requests.length,1);
  assert.equal(requests[0].model,'claude-sonnet-4-6');
  assert.deepEqual(requests[0].output_config,{effort:'max'});
  assert.deepEqual((await read(service,id)).creative.settings.scene_brain,separate.scene_brain);
});

test('an answer that comes after the database ended the locked session is saved, and the next round goes on with it',databaseOptions,async t=>{
  const {id,requests,service}=await claudeWriter(t,'fixture-claude-restart',async()=>{
    const ended=await primary.query(`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype='advisory' AND objid=731126 AND granted
      AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`);
    assert.equal(ended.rowCount,1);
  });
  await assert.rejects(service.startup);
  assert.deepEqual([(await row(id)).status,requests.length],['researching',1]);
  await service.pump();
  const result=await row(id);
  assert.equal(result.status,'ready',result.error);
  assert.equal(requests.length,1);
});

test('an answer that is read while the database takes no new connections finishes the draft, without a second request',databaseOptions,async t=>{
  process.env.FIRECRAWL_API_KEY='mock-only';
  t.after(()=>{delete process.env.FIRECRAWL_API_KEY;});
  const original=setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn:any,ms?:number,...args:any[])=>ms===8000?undefined:original(fn,ms===2000?0:ms,...args));
  // How a restart begins: the session of the planner goes on, and whoever needs another connection is refused.
  let refused=false;
  const pool={connect:()=>primary.connect(),query:async(...args:[any,any?])=>{
    if(refused){refused=false;throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:5432'),{code:'ECONNREFUSED'});}
    return primary.query(...args);
  }} as unknown as pg.Pool;
  const id=await seed('fixture-refused'),calls:string[]=[];
  let clock=Date.now();
  const service=setup(pool,async(url,init)=>{
    calls.push(init?.method+' '+new URL(String(url)).pathname);
    if(init?.method==='POST')return Response.json({id:'resp_refused',status:'queued'});
    refused=true;
    return Response.json({id:'resp_refused',status:'completed',output:[{type:'function_call',name:'submit_episode',call_id:'submit',
      arguments:JSON.stringify({title_th:'เพลงของแสงบนผิวน้ำ',sources:[],claims:[],captions:{}})}]});
  },()=>clock);
  await service.startup;
  clock+=11_000;
  await service.pump();
  const result=await row(id);
  assert.equal(result.status,'ready',result.error);
  assert.equal(refused,false);
  assert.deepEqual(calls,['POST /v1/responses','GET /v1/responses/resp_refused']);
});
