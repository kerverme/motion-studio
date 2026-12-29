import {after,before,test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync,readdirSync} from 'node:fs';
import {Hono} from 'hono';
import pg from 'pg';
import {CreativeSettings,chooseStyle} from './creative.js';
import {withStudioPlannerSession} from './studio-queue.js';
import {needsFreshPlannerConsent} from './legacy-planner-resume.js';

process.env.MOTION_LLM_PROVIDER='openai';
process.env.OPENAI_API_KEY='mock-only';
process.env.OPENAI_BASE_URL='https://planner-fixture.invalid';
process.env.MOTION_OPENAI_WEB_SEARCH='true';
// All tests of this file put their drafts into one database. Together they are more than an owner may start in a day.
process.env.MOTION_MAX_DRAFTS_PER_DAY='1000';
delete process.env.FIRECRAWL_API_KEY;
const {registerStudio}=await import('./studio.js');
const {registerCommunity}=await import('./community.js');
// The same planner on a server whose limit of rounds is not a number.
process.env.MOTION_LLM_MAX_TURNS='many';
const withoutLimit:typeof import('./studio.js')=await import(String('./studio.js?rounds=many'));
delete process.env.MOTION_LLM_MAX_TURNS;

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
// Each draft is a second old. The tests read their clock in whole milliseconds, and the queue leaves a draft alone that is younger than that clock:
// one added within the same millisecond would wait for the next sweep.
const seed=async(topic:string,status='queued',checkpoint:unknown=null)=>(await primary.query(`INSERT INTO drafts(topic,status,model,reasoning,story_mode,storyboard,creative,planner_checkpoint,created_at)
  VALUES($1,$2,'gpt-6.2-sol','high','general',$3,$4,$5,now()-interval '1 second') RETURNING id`,[topic,status,JSON.stringify(storyboard),JSON.stringify(creative),checkpoint?JSON.stringify(checkpoint):null])).rows[0].id as string;

const setup=(pool:pg.Pool,fetch:typeof globalThis.fetch,now:()=>number,register=registerStudio)=>{
  const app=new Hono();
  let startup!:Promise<void>;
  const service=register(app,pool,{guard:async(_c,next)=>next(),plannerFetch:fetch,plannerNow:now,
    plannerSession:work=>{
      const sweep=withStudioPlannerSession(pool,work);
      startup??=sweep;
      return sweep;
    },
    createJob:async()=>{assert.fail('script review must precede production');},
    validate:()=>[],researchFreshness:()=>[],estimateCredits:()=>0});
  return {app,pump:service.pump,startup};
};
const row=async(id:string)=>(await primary.query('SELECT status,error,planner_checkpoint,log,job_id,draft,storyboard,artwork,problems,usage FROM drafts WHERE id=$1',[id])).rows[0];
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
  // Finished scenes also carry the movements that fit what happens in them; the drawings themselves are untouched.
  assert.deepEqual(ready.draft.scenes.map(({motion,...drawn}:any)=>drawn),scenes);
  assert.ok(ready.draft.scenes.every((s:any)=>s.motion.enter&&s.motion.text&&s.motion.camera));
  assert.deepEqual(ready.artwork.scenes,scenes);
  assert.deepEqual((await read(restarted,id)).scene_progress,{done:6,total:6});
  assert.equal(ready.planner_checkpoint,null);
  assert.deepEqual(createStages,['plan','open','ripple',held,'neighbour','bridge','shore','end','review','finish']);
  assert.deepEqual(reads,Array(3).fill('/v1/responses/resp_'+held));
});

// A short Classic story about a pond: its plan, one drawing for each shot, its texts, then the looks at its pictures.
// Every step is one paid answer of the mocked model. A request without a step fails the test.
type Step=[name:string,answer:(id:string)=>unknown[]|Response,more?:{tokens?:number;queued?:boolean|number}];
const pondText='ลองมองตามใบไม้ที่ลอยผ่านผิวน้ำ เมื่อลมพัดมา เงาของต้นไม้ก็ขยับไปพร้อมกับระลอกคลื่น ลองตามหาเงาที่กลับมาอีกครั้ง';
const pondScript=[{id:'open',beat:'hook',text:'เงาในน้ำหายไปไหน'},...['ripple','leaf','bridge','shore'].map(id=>({id,beat:'rehook',text:pondText})),
  {id:'end',beat:'cta',text:'เคยเห็นเงาแบบนี้ที่ไหนบ้าง ลองเล่าให้ฟังหน่อย'}];
const pondSource='https://example.org/pond';
// A directed plan, as every new Classic draft has one: each of its shots holds objects, whose keys the database sorts.
const pondPlan=(directed:boolean)=>({story_mode:'general',script:pondScript,character_notes:'Light over a pond without a presenter.',
  ...(directed?{sound_policy:{mode:'quiet',owner_quote:'งด SFX'},
    narrative:{premise:'A reflection leaves the pond when the wind comes',central_question:'Where does the reflection go?',throughline:'Follow one leaf across the pond',payoff:'The reflection comes back when the water is still'}}:{}),
  shots:pondScript.map(s=>({seg:s.id,characters:[],visual:'Tree reflections on a pond',camera:'Wide shot',action:'Ripples cross the water',
    ...(directed?{continuity:{from:'The leaf floats on the still pond',to:'The leaf has moved on across the pond'},
      motion_beats:[{start:0,end:0.5,action:'The wind pushes the leaf forward',purpose:'Show what sets the water moving'},{start:0.5,end:1,action:'The ripples break the reflection',purpose:'Show where the reflection goes'}]}:{}),
    subjects:[{id:'leaf',description:'A yellow leaf on the water'}]}))});
const pondPicture=(seg:string,x:number)=>({seg,type:'custom',depicted_subjects:['leaf'],code:`def draw(c,t,p):\n  c.circle(${x},450+30*sin(t),80,"cream")`});
const pondTexts={title_th:'เงาที่หายไปในน้ำ',format:'then_now',sfx:[],sources:[{url:pondSource,publisher:'Fixture',published:String(new Date().getUTCFullYear()),claim:'นิทานสมมติ'}],
  claims:[{text:'เรื่องนี้เป็นเรื่องสมมติ',kind:'assumption',source_ids:[]}],
  captions:Object.fromEntries(['facebook','instagram','tiktok','youtube','twitter'].map(k=>[k,'เงาที่หายไปในน้ำ']))};
const use=(name:string,input:unknown)=>({type:'function_call',name,arguments:JSON.stringify(input)});
const submit=(more?:Step[2]):Step=>['submit',()=>[use('submit_episode',pondTexts)],more];
// The checks of the texts find this mistake: the word is not in the narration of that scene.
const wrongTexts=():Step=>['submit with a mistake',()=>[use('submit_episode',{...pondTexts,sfx:[{seg:'open',at:'คำที่ไม่มีในบท',sfx:'pop'}]})]];
const draw=(seg:string,x:number,more?:Step[2]):Step=>['draw '+seg,()=>[use('draw_scene',{scene:pondPicture(seg,x)})],more];
const written=(directed=true):Step[]=>[['plan',()=>[{type:'web_search_call',status:'completed',action:{type:'open_page',url:pondSource}},use('plan_story',pondPlan(directed))]],
  ...pondScript.map(({id},i)=>draw(id,200+i*40)),submit()];
const failure=(id:string)=>Response.json({id,status:'failed',error:{code:'server_error'}});
const refused=()=>Response.json({error:{message:'image too large'}},{status:400});
const slowDrawing='drawing is slow (3332 ms per frame); use fewer shapes or smaller loops';
const lookNotice='เก็บบทและภาพครบแล้ว · เปิดตรวจภาพที่บันทึกไว้เพื่อดูผลรายฉากและยืนยันด้วยตนเอง';

// `faults` names what the worker finds wrong with a scene in the nth preview, `broken` a preview that shows no scene at all.
type Pond={directed?:boolean;faults?:(preview:number,seg:string)=>string[];broken?:(preview:number)=>boolean;columns?:Record<string,unknown>;register?:typeof registerStudio};
const pond=async(t:TestContext,steps:Step[],{directed=true,faults=()=>[],broken=()=>false,columns={},register}:Pond={})=>{
  const original=setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn:any,ms?:number,...args:any[])=>ms===8000?undefined:original(fn,ms===1500?10:ms,...args));
  const posts:string[]=[];let waiting:[answer:Response,polls:number]|undefined,clock=Date.now()+60_000,previews=0;
  const provider:typeof fetch=async(url,init)=>{
    assert.equal(new URL(String(url)).hostname,'planner-fixture.invalid');
    if(init?.method==='GET'){
      assert.ok(waiting);
      if(waiting[1]>1){waiting[1]--;return Response.json({id:new URL(String(url)).pathname.split('/').at(-1),status:'in_progress'});}
      // OpenAI keeps an answer: it can be read again by its ID.
      return waiting[0].clone();
    }
    const step=steps[posts.length];posts.push(step?.[0]??'a request too many');assert.ok(step,'no request is left to send');
    const id='resp_pond_'+posts.length,[,answer,more={}]=step,given=answer(id);
    const output=given instanceof Response?[]:given.map((item:any,i)=>item.type==='function_call'?{...item,call_id:`call_${posts.length}_${i}`}:item);
    const response=given instanceof Response?given:Response.json({id,status:'completed',output,usage:{input_tokens:more.tokens??100,output_tokens:10}});
    if(!more.queued)return response;
    waiting=[response,Number(more.queued)];return Response.json({id,status:'queued'});
  };
  // The clips of earlier tests are no recent episodes of this story.
  await primary.query('UPDATE drafts SET draft=NULL WHERE draft IS NOT NULL');
  const all:Record<string,unknown>={topic:'fixture-pond',note:'งด SFX',status:'queued',model:'gpt-6.2-sol',reasoning:'high',story_mode:'general',director_version:directed?1:0,presenter_kind:'context',...columns};
  const id=(await primary.query(`INSERT INTO drafts(${Object.keys(all).join(',')}) VALUES(${Object.keys(all).map((_,i)=>'$'+(i+1)).join(',')}) RETURNING id`,Object.values(all))).rows[0].id as string;
  let service=setup(primary,provider,()=>clock,register);
  const path='/app/api/studio/drafts/'+id,frame='ZnJhbWU=';
  const post=(to:string,body:unknown)=>service.app.request(to,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const until=async(done:(draft:any)=>boolean)=>{
    for(let i=0;i<1500;i++){
      for(const check of (await primary.query("SELECT id,payload FROM art_checks WHERE draft_id=$1 AND status='pending'",[id])).rows){
        previews++;
        const scenes=pondScript.map(({id:seg},i)=>{const errors=faults(previews,seg);
          return {seg,errors,frames:Array(i?2:3).fill(frame),...(directed&&!errors.length?{motion:{complete:true,samples:2+previews},motion_strip:frame}:{})};});
        await primary.query('UPDATE art_checks SET status=$2,result=$3 WHERE id=$1',[check.id,...broken(previews)?['error',JSON.stringify({error:'render process ended'})]:
          ['done',JSON.stringify({presentation_version:check.payload.presentation_version,scenes})]]);
      }
      const draft=await row(id);if(done(draft))return draft;
      await new Promise(resolve=>original(resolve,10));
    }
    const {status,error,problems,log}=await row(id);return assert.fail(JSON.stringify({status,error,problems,log:log.slice(-4),posts}));
  };
  // After this draft the planner still looks for another one. A draft added meanwhile, for another planner, would be taken by this one.
  const stopped=async()=>{const draft=await until(one=>['ready','failed'].includes(one.status));await service.startup;return draft;};
  // OpenAI takes a request and answers it later: the run goes back to the database, and the next poll goes on from there.
  const parked=async()=>{const draft=await until(one=>['ready','failed'].includes(one.status)||one.planner_checkpoint?.wait?.state==='queued');await service.startup;return draft;};
  const poll=()=>{clock+=31_000;return service.pump();};
  const polled=async()=>{const resumed=poll(),draft=await stopped();await resumed;return draft;};
  return {id,posts,previews:()=>previews,until,stopped,parked,poll,polled,
    opened:()=>read(service,id),
    quoted:async()=>(await service.app.request('/app/api/creative/'+id+'/estimate')).json(),
    listed:async()=>(await (await service.app.request('/app/api/studio/drafts')).json()).drafts as any[],
    // The process ended after it had saved its last round, or the given one, and before it saved the stop. Another one takes the draft up.
    restart:async(checkpoint?:unknown)=>{
      await primary.query("UPDATE drafts SET status='writing',error=NULL,planner_checkpoint=COALESCE($2,planner_checkpoint) WHERE id=$1",[id,checkpoint?JSON.stringify(checkpoint):null]);
      clock+=60_000;service=setup(primary,provider,()=>clock);
      return stopped();
    },
    // What the page does for the owner: prepare the saved pictures, show them, send the tick.
    ownerLooks:async()=>{
      const prepared=await post(path+'/classic-review',{retry:false});assert.equal(prepared.status,200,await prepared.clone().text());
      const seen=previews;await until(()=>previews>seen);
      const review=await (await service.app.request(path+'/classic-review')).json();
      if(review.status!=='done')return review;
      const sent=await post(path+'/classic-review/approve',{review_id:review.review_id,reviewed:true,
        motion_review:review.needs_motion_review?'เจ้าของดูภาพและการเคลื่อนไหวครบทุกฉากแล้ว ตรงกับบทพูด':''});
      return {status:sent.status,...await sent.json()};
    }};
};

test('a change to one scene, answered after the run went back to the database, costs one drawing, and a stop with every picture saved waits for the owner',databaseOptions,async t=>{
  const steps:Step[]=[...written(),['revise',()=>[use('revise_story',{segments:[{seg:'leaf',camera:'Closer to the leaf'}]})],{queued:true}],draw('leaf',500),
    // This answer uses up what one draft may read, so the look at the new picture never starts.
    submit({tokens:1_200_000})];
  const run=await pond(t,steps),other=await seed('fixture-other-stop','failed'),first=await run.parked();
  assert.equal(run.posts.at(-1),'revise');
  assert.deepEqual(first.problems,[],'the look at finished pictures is not a list of faults');
  assert.ok(first.log.some((entry:any)=>entry.msg==='วาดตัวอย่างครบทุกฉากแล้ว กำลังตรวจภาพเทียบกับบท'));
  assert.deepEqual(Object.keys(first.planner_checkpoint.state.storyboard.shots[0].continuity),['to','from'],'the database returns the keys in another order');

  const stopped=await run.polled();
  assert.deepEqual(run.posts,steps.map(([name])=>name),'one scene is drawn again, and nothing else');
  assert.ok(stopped.log.some((entry:any)=>entry.msg==='แก้บทเฉพาะฉากแล้ว · เก็บภาพเดิม 5 ฉาก · ต้องวาด 1 ฉาก'));
  assert.deepEqual(Object.fromEntries(stopped.artwork.scenes.map((scene:any)=>[scene.seg,scene.code])),
    Object.fromEntries(pondScript.map(({id},i)=>[id,pondPicture(id,id==='leaf'?500:200+i*40).code])),'the other five are the pictures drawn first');
  assert.deepEqual(stopped.problems,[]);
  assert.equal(stopped.log.at(-1).msg,stopped.error,'the log does not call this a failure either');
  const opened=await run.opened(),listed=await run.listed();
  assert.equal(opened.waits_for_review,true);assert.deepEqual(opened.scene_progress,{done:6,total:6});
  assert.equal(listed.find(draft=>draft.id===run.id).waits_for_review,true);
  assert.equal(listed.find(draft=>draft.id===other).waits_for_review,false,'every other stop stays a failure');
});

// As every new Classic draft: with a creative plan, whose sounds production takes.
const {creative:exampleCreative}=JSON.parse(readFileSync(new URL('../../lemo-worker/tests/fixtures/nik.json',import.meta.url),'utf8'));
const withSounds=(plan:Record<string,unknown>,cues:(seg:string)=>unknown[])=>({...plan,creative:{...exampleCreative,scenes:pondScript.map(({id})=>({...exampleCreative.scenes[0],seg:id,
  sound:cues(id).length?{decision:'effects',reason:'The leaf is seen on the water',cues:cues(id)}:{decision:'silence',reason:'Only the voice is heard',cues:[]}}))}});
const planned=(plan:unknown):Step=>['plan',id=>[(written()[0][1](id) as unknown[])[0],use('plan_story',plan)]];
const classic={creative:JSON.stringify({engine:'classic',settings:CreativeSettings.parse({engine:'classic'})})};

test('the tick of the owner finishes a draft whose sounds are described in a few Thai letters',databaseOptions,async t=>{
  // In Thai "ใบลอย" says all that is seen.
  const plan=withSounds(pondPlan(true),seg=>seg==='leaf'?[{id:'float',word:'ใบไม้',action:'ใบลอย',prompt:'A leaf brushing over water',duration:1}]:[]);
  const run=await pond(t,[planned(plan),...written().slice(1),draw('leaf',500,{tokens:1_200_000})],{columns:classic});
  const stopped=await run.stopped();
  assert.equal(stopped.error,lookNotice);
  assert.deepEqual(await run.ownerLooks(),{status:'ready',id:run.id});
  assert.equal((await run.quoted()).error,undefined,'and its production can be ordered');
});

test('a change to a plan that an earlier version saved without sounds asks for the complete plan, and every picture stays',databaseOptions,async t=>{
  const designed={...pondPlan(true),sound_policy:{mode:'designed'}},heard=['ripple','leaf','bridge'];
  const plan=withSounds(designed,seg=>heard.includes(seg)?[0,1].map(offset=>({id:'leaf'+offset,word:'ใบไม้',offset,action:'ใบลอย',prompt:'A leaf passes the '+seg,duration:1})):[]);
  const sent=(more?:Step[2]):Step=>['submit',()=>[use('submit_episode',{...pondTexts,sfx:heard.flatMap((seg,i)=>[0,1].map(offset=>
    ({sfx:['tick','ding','whoosh'][i],seg,at:'ใบไม้',offset,gain:0.35,purpose:'The leaf passes over the water'})))})],more];
  const run=await pond(t,[planned(plan),...written().slice(1,-1),sent(),['revise',()=>[use('revise_story',{segments:[{seg:'leaf',camera:'Closer to the leaf'}]})],{queued:true}],
    ['complete plan',()=>[use('plan_story',plan)]],sent({tokens:1_200_000})],{columns:{...classic,note:''}});
  const {planner_checkpoint:saved}=await run.parked(),silent={...saved.state.storyboard,creative:withSounds({},()=>[]).creative};
  await primary.query('UPDATE drafts SET storyboard=$2,planner_checkpoint=$3 WHERE id=$1',[run.id,JSON.stringify(silent),JSON.stringify({...saved,state:{...saved.state,storyboard:silent}})]);
  const stopped=await run.polled(),told=stopped.log.map((entry:any)=>entry.msg).filter((msg:string)=>/^เครื่องมือ|เก็บภาพเดิม/.test(msg));
  assert.match(told[1],/^เครื่องมือ revise_story ขัดข้อง: creative\.scenes sound: .*at least 6 distinct/);
  assert.match(told[2],/^วางบทและสตอรีบอร์ด 6 ฉากแล้ว · เก็บภาพเดิม 6 ฉาก · ต้องวาด 0 ฉาก/);
  assert.equal(stopped.error,lookNotice);
  assert.deepEqual(await run.ownerLooks(),{status:'ready',id:run.id});
  assert.equal((await run.quoted()).error,undefined);
});

const looks=(times:number,directed=true)=>[...written(directed),...Array.from({length:times-1},(_,i)=>[draw(pondScript[i%6].id,600+i),submit()]).flat()];
const firstLeafSlow=(preview:number,seg:string)=>preview===1&&seg==='leaf'?[slowDrawing]:[];
// 48 rounds: the last one but one shows the pictures, and the last one changes a scene.
const everyRound:Step[]=[...written(),...Array(37).fill(['thinks',()=>[]] satisfies Step),draw('leaf',500),submit(),draw('leaf',600)];
const all={tokens:1_200_000};
// Another style changes every picture without a new drawing.
const otherStyle:Step[]=[...written(),['submit in another style',()=>[use('submit_episode',{...pondTexts,style:'pixel_art'})],all]];
const bothStyles:Step[]=[...written().slice(0,-1),['submit twice',()=>[use('submit_episode',pondTexts),use('submit_episode',{...pondTexts,style:'pixel_art'})],all]];

for(const [name,steps,options,previews,reason=''] of [
  ['the third look at pictures without motion strips',looks(3,false),{directed:false},3],
  ['the third look at such pictures, whose request was turned down',[...looks(2,false),draw('leaf',800),['submit',refused]],{directed:false},3,'OpenAI HTTP 400: request_failed · '],
  ['the seventh look',looks(7),{},7],
  ['the seventh submission, after one with a mistake in its texts',[...looks(5),draw('shore',604),wrongTexts(),submit()],{},6],
  ['another style, whose first preview failed',otherStyle,{broken:preview=>preview===2},3],
  ['a repair whose answer used up the tokens',[...written(),draw('leaf',500,{tokens:1_200_000})],{faults:firstLeafSlow},2],
  ['a change during the look whose answer used up the tokens',[...written(),draw('leaf',500,{tokens:1_200_000})],{},2],
  ['a change in the last allowed round',everyRound,{},3],
] as [string,Step[],Pond,number,string?][])test('the owner takes the look that is left: '+name,databaseOptions,async t=>{
  const run=await pond(t,steps,options),asked=steps.map(([step])=>step);
  let draft=await run.stopped();
  for(const moment of ['when it stops','after a restart at that moment']){
    assert.deepEqual([draft.status,draft.error,draft.problems],['failed',reason+lookNotice,[]],moment);
    assert.ok(draft.usage.turns<=48,'a free preview is not counted as a round');
    assert.deepEqual(run.posts,asked,moment);
    assert.equal(run.previews(),previews,'the last pictures were drawn, once, '+moment);
    if(moment==='when it stops')draft=await run.restart();
  }
  assert.equal((await run.opened()).waits_for_review,true);
  assert.equal((await run.listed()).find(one=>one.id===run.id).waits_for_review,true);
  // Another clip of the same format may have become ready while this one waited.
  await primary.query(`INSERT INTO drafts(topic,status,draft) VALUES('fixture-other','ready',$1)`,[JSON.stringify({title_th:'อีกคลิป',format:pondTexts.format,scenes:[],script:[]})]);
  assert.deepEqual(await run.ownerLooks(),{status:'ready',id:run.id});
  assert.equal((await row(run.id)).status,'ready');
  assert.deepEqual(run.posts,asked,'the look of the owner costs no request');
});

const leafSlow=(_preview:number,seg:string)=>seg==='leaf'?[slowDrawing]:[];
for(const [name,steps,faults,error] of [
  ['a repair whose answer used up the tokens',[...written(),draw('leaf',500,{tokens:1_200_000})],leafSlow,/^ครบงบโทเค็นของร่างนี้แล้ว/],
  ['a change during the look whose answer used up the tokens',[...written(),draw('leaf',500,{tokens:1_200_000})],(preview,seg)=>preview>1?leafSlow(preview,seg):[],/^ครบงบโทเค็นของร่างนี้แล้ว/],
  ['a change in the last allowed round',everyRound,(preview,seg)=>preview>2?leafSlow(preview,seg):[],/^เขียนไม่เสร็จภายในจำนวนรอบที่กำหนด/],
  ['a change after the sixth look whose answer used up the tokens',[...looks(6),draw('leaf',900,all)],(preview,seg)=>preview>6?leafSlow(preview,seg):[],/^ครบงบโทเค็นของร่างนี้แล้ว/],
  ['a change after a seventh submission without a title',[...looks(6),['submit without a title',()=>[use('submit_episode',{...pondTexts,title_th:''})]],draw('leaf',900,all)],
    (preview,seg)=>preview>6?leafSlow(preview,seg):[],/^ครบงบโทเค็นของร่างนี้แล้ว/],
  ['the seventh submission',[...written(),...Array.from({length:6},(_,i)=>draw('leaf',700+i))],(preview,seg)=>seg==='leaf'?['fault '+preview+' of this drawing']:[],/^ยังผ่านกฎไม่ครบหลังแก้หลายรอบ/],
] as [string,Step[],(preview:number,seg:string)=>string[],RegExp][])test('a picture that still has a fault is never called complete: '+name,databaseOptions,async t=>{
  const run=await pond(t,steps,{faults}),draft=await run.stopped();
  assert.equal(draft.status,'failed');assert.match(draft.error,error);
  assert.deepEqual(draft.problems.map((problem:string)=>problem.split(':')[0]),['custom scene leaf']);
  assert.deepEqual(run.posts,steps.map(([step])=>step),'the check of the last picture costs no request');
  assert.equal(!!draft.planner_checkpoint?.state.classicSubmit,name!=='the seventh submission','the accepted texts stay in the checkpoint');
  assert.equal((await run.opened()).waits_for_review,false);
  assert.equal((await run.listed()).find(one=>one.id===run.id).waits_for_review,false);
  // Earlier versions saved the text of a complete draft in this case too.
  await primary.query('UPDATE drafts SET error=$2 WHERE id=$1',[run.id,lookNotice]);
  assert.equal((await run.opened()).waits_for_review,false);
  assert.equal((await run.listed()).find(one=>one.id===run.id).waits_for_review,false);
});

for(const [name,steps,options,error,previews] of [
  ['another style that cannot be drawn at all',otherStyle,{broken:preview=>preview>1},/^ครบงบโทเค็นของร่างนี้แล้ว/,3],
  ['another style that cannot be drawn at all, in the same answer',bothStyles,{broken:preview=>preview>1},/^ครบงบโทเค็นของร่างนี้แล้ว/,3],
  ['the same mistake in the texts, three times',[...written(),...Array.from({length:3},wrongTexts)],{},/^พบข้อผิดพลาดเดิม 3 รอบ/,1],
] as [string,Step[],Pond,RegExp,number][])test('a stop for another reason stays a failure: '+name,databaseOptions,async t=>{
  const run=await pond(t,steps,options),draft=await run.stopped();
  assert.equal(draft.status,'failed');assert.match(draft.error,error);
  assert.deepEqual(run.posts,steps.map(([step])=>step));
  assert.equal(run.previews(),previews);
  assert.equal((await run.opened()).waits_for_review,false);
});

test('a limit of rounds that is not a number allows no paid round',databaseOptions,async t=>{
  const run=await pond(t,written(),{register:withoutLimit.registerStudio}),draft=await run.stopped();
  assert.equal(draft.status,'failed');assert.match(draft.error,/^เขียนไม่เสร็จภายในจำนวนรอบที่กำหนด/);
  assert.deepEqual(run.posts,[]);
});

const inspected={motion_review:'open shows the wind pushing the leaf, then the ripples break the reflection. The scenes from ripple to end continue it.'};
const approved=(more?:Step[2]):Step=>['look: approved',()=>[use('submit_episode',{...pondTexts,...inspected})],more];
for(const [name,answer,reason,change=[]] of [
  ['the provider reports a failure',failure,/^OpenAI .*server_error$/],
  ['the provider refuses the request',refused,/^OpenAI /],
  ['nobody knows whether the request arrived',()=>{throw TypeError('socket hang up');},null],
  ['nobody knows whether the request arrived that follows a change',()=>{throw TypeError('socket hang up');},null,[draw('leaf',500)]],
] as [string,(id:string)=>Response,RegExp|null,Step[]?][])test('a request for the look that stops the draft: '+name,databaseOptions,async t=>{
  const run=await pond(t,[...written(),...change,['look',answer]]),draft=await run.stopped(),opened=await run.opened();
  assert.equal(draft.status,'failed');
  assert.equal(draft.log.at(-1).msg.startsWith('ล้มเหลว: '),!reason);
  assert.deepEqual([opened.waits_for_review,opened.uncertain_planner_charge],[!!reason,!reason]);
  assert.equal(run.previews(),1);
  if(!reason){assert.equal(opened.error,draft.error);return;}
  assert.equal(draft.error,opened.error+' · '+lookNotice);
  assert.match(opened.error,reason);
  assert.deepEqual(await run.ownerLooks(),{status:'ready',id:run.id});
});

for(const [name,change] of [['',[]],[' that follows a change',[draw('leaf',500)]]] as [string,Step[]][])test('a request for the look'+name+' whose ID cannot be saved is one that only the owner can decide on',databaseOptions,async t=>{
  const steps:Step[]=[...written(),...change,approved({queued:true})];
  await primary.query(`CREATE FUNCTION refuse_id() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.planner_checkpoint->'calls'->'main'->>'response_id'='resp_pond_${steps.length}' THEN RAISE EXCEPTION 'canceling statement due to lock timeout' USING ERRCODE='55P03'; END IF; RETURN NEW; END $$`);
  t.after(()=>primary.query('DROP FUNCTION refuse_id CASCADE'));
  await primary.query('CREATE TRIGGER refuse_id BEFORE UPDATE ON drafts FOR EACH ROW EXECUTE FUNCTION refuse_id()');
  const run=await pond(t,steps),draft=await run.stopped(),opened=await run.opened();
  assert.deepEqual([draft.status,draft.error],['failed','บันทึกสถานะคำขอของสมองไม่ได้ จึงหยุดก่อนส่งงานต่อ']);
  assert.deepEqual([opened.waits_for_review,opened.uncertain_planner_charge],[false,true]);
  assert.deepEqual(run.posts,steps.map(([step])=>step));
});

for(const [round,before] of [['',0],[' and in the last round',38]] as const)test('a request that is turned down right after a change during the look'+round+' is not sent again, also when the process ends meanwhile',databaseOptions,async t=>{
  const steps:Step[]=[...written(),...Array(before).fill(['thinks',()=>[]] satisfies Step),draw('leaf',500),['submit',refused]];
  const run=await pond(t,steps),drawing=await run.until(draft=>draft.planner_checkpoint?.state.stopped);
  let draft=await run.stopped();
  for(const [moment,previews,next] of [['when it stops',2,null],['after a restart at that moment',2,drawing.planner_checkpoint],['after a restart while the change was drawn',3,null]] as const){
    assert.equal(draft.status,'failed',moment);
    assert.match(draft.error,/^OpenAI /,moment);assert.ok(draft.error.endsWith(' · '+lookNotice),moment);
    assert.equal(run.previews(),previews,moment);
    assert.deepEqual(run.posts,steps.map(([step])=>step),moment);
    if(moment!=='after a restart while the change was drawn')draft=await run.restart(next??undefined);
  }
  assert.deepEqual(await run.ownerLooks(),{status:'ready',id:run.id});
});

// The same story written and drawn by brains that the owner chose. Its plan then names a style and the sound of each scene, too.
const withBrains=(mode:'linked'|'separate',[plan,...rest]:Step[],options:Pond={},limits:Record<string,unknown>={}):[Step[],Pond]=>{
  const writing={provider:'openai',model:'gpt-6.2-sol',reasoning:'high'},drawing=mode==='linked'?writing:{...writing,model:'gpt-6.3-astra'};
  const scene=JSON.parse(readFileSync(new URL('../../lemo-worker/tests/fixtures/nik.json',import.meta.url),'utf8')).creative;
  const creative={...scene,scenes:pondScript.map(s=>({...scene.scenes[0],seg:s.id,sound:{decision:'silence',reason:'No effects required',cues:[]}}))};
  return [[['plan',id=>{const [web]=plan[1](id) as unknown[];return [web,use('plan_story',{...pondPlan(true),creative})];}],...rest],{...options,columns:{creative:JSON.stringify({engine:'classic',
    settings:CreativeSettings.parse({engine:'classic'}),drawing_reasoning:'high',classic_brains:{version:1,mode,writing,drawing},...limits})}}];
};
for(const [name,change,previews,brains] of [['at the look',[],1],['right after a change during the look',[draw('leaf',500)],2],['at the look of a brain that only draws',[],1,'separate']] as [string,Step[],number,'separate'?][])
test('a failure that the provider reports only at a later poll leaves the look to the owner: '+name,databaseOptions,async t=>{
  const steps:Step[]=[...written(),...change,['request',failure,{queued:true}]],[asked,options]=brains?withBrains(brains,steps):[steps],run=await pond(t,asked,options);
  const {planner_checkpoint:accepted}=await run.parked();
  assert.equal(accepted.wait.key,brains?'draw-main':'main');
  let draft=await run.polled();
  for(const moment of ['when it stops','after the process ended with the failure saved and the stop not']){
    assert.equal(draft.status,'failed',moment);
    assert.match(draft.error,/^OpenAI .*server_error · /,moment);assert.ok(draft.error.endsWith(' · '+lookNotice),moment);
    assert.deepEqual(run.posts,steps.map(([step])=>step),moment);
    if(moment!=='when it stops')break;
    assert.equal(run.previews(),previews,'the last pictures were drawn');
    draft=await run.restart({...accepted,wait:{...accepted.wait,state:'failed',error:'server_error'}});
  }
  assert.equal((await run.opened()).waits_for_review,true);
  assert.deepEqual(await run.ownerLooks(),{status:'ready',id:run.id});
});

test('a source that OpenAI is still opening does not repeat the round at every poll, and one that it cannot open stops the draft',databaseOptions,async t=>{
  const steps:Step[]=[...written().slice(0,-1),['submit with a new source',()=>[use('submit_episode',{...pondTexts,sources:[{...pondTexts.sources[0],url:pondSource+'/stream'}]})]],['open the source',failure,{queued:3}]];
  const run=await pond(t,steps),opening=(draft:any)=>draft.log.filter((entry:any)=>entry.msg.startsWith('กำลังเปิดแหล่งอ้างอิง')).length;
  assert.match((await run.parked()).planner_checkpoint.wait.key,/^submit-verify-/);
  for(const _ of [1,2]){await run.poll();const {status,log}=await row(run.id);assert.deepEqual([status,opening({log})],['writing',1]);}
  const draft=await run.polled();
  assert.match(draft.error,/^OpenAI .*server_error$/);assert.equal((await run.opened()).waits_for_review,false);
  assert.deepEqual(run.posts,steps.map(([step])=>step));
});

// Two tools in one answer: when the round runs again, the first one is done again as well, and its result may turn the second one away.
for(const [name,left] of [
  ['a failure that the provider reports later',(checkpoint:any)=>checkpoint],
  ['no receipt, because the process ended',({calls,wait,...rest}:any)=>({...rest,calls:{...calls,[wait.key]:{requested_at:wait.started_at}},wait:{key:wait.key,state:'submitting',started_at:wait.started_at}})],
] as [string,(checkpoint:any)=>any][])test('a read that has '+name+' stops the draft, also when the pictures before it have a fault this time',databaseOptions,async t=>{
  const steps:Step[]=[...written().slice(0,-1),wrongTexts(),
    ['submit and read',()=>[use('submit_episode',pondTexts),use('read_page',{url:pondSource+'/stream'})]],['the read',failure,{queued:true}]];
  const run=await pond(t,steps,{faults:(preview,seg)=>preview===2&&seg==='leaf'?[slowDrawing]:[]}),{planner_checkpoint:accepted}=await run.parked();
  assert.match(accepted.wait.key,/^research-/);
  const draft=name.startsWith('no receipt')?await run.restart(left(accepted)):await run.polled();
  assert.equal(draft.status,'failed');assert.deepEqual(run.posts,steps.map(([step])=>step),'no request follows');
  assert.equal(needsFreshPlannerConsent(draft),name.startsWith('no receipt'),'the owner is told about a request that may have been paid');
});

test('an answer that arrives later and cannot be stored stops with a reason the owner can read, and the look is left to them',databaseOptions,async t=>{
  const steps:Step[]=[...written(),['look',()=>[{type:'message',content:[{type:'output_text',text:'a\u0000b'}]},...approved()[1]('') as unknown[]],{queued:true}]];
  const run=await pond(t,steps);await run.parked();
  const draft=await run.polled();
  assert.deepEqual([draft.status,draft.error],['failed','บันทึกสถานะคำขอของสมองไม่ได้ จึงหยุดก่อนส่งงานต่อ · '+lookNotice]);
  assert.deepEqual(run.posts,steps.map(([step])=>step));
  assert.deepEqual(await run.ownerLooks(),{status:'ready',id:run.id});
});

// The last step is never sent: its request may cost one cent more than what is left of the maximum.
const capped=async(t:TestContext,steps:Step[],options:Pond={})=>{
  const attempt=async(cap:number,list:Step[],more:Pond)=>pond(t,...withBrains('linked',list,more,{spend_cap_usd:cap,spend_lineage:randomUUID()}));
  const free=await attempt(100,steps,{});await free.stopped();
  const spent=(await primary.query('SELECT reserved_usd::float8 AS reserved,actual_usd::float8 AS actual FROM planner_spend_requests WHERE draft_id=$1 ORDER BY turn LIMIT $2',[free.id,steps.length])).rows;
  const run=await attempt(Math.floor((spent.slice(0,-1).reduce((sum,request)=>sum+request.actual,0)+spent.at(-1).reserved)*100-1)/100,steps.slice(0,-1),options);
  const draft=await run.stopped(),opened=await run.opened();
  assert.deepEqual(run.posts,steps.slice(0,-1).map(([step])=>step),'the last request was not sent');
  assert.match(opened.error,/^ถึงเพดานค่าใช้จ่ายของงานนี้แล้ว/);
  return {run,draft,opened};
};
// The change is the expensive answer, so the maximum is reached by the request that follows it.
const changed=()=>[...written(),draw('leaf',500,{tokens:190_000}),submit()];
for(const [name,steps,previews] of [
  ['at the look',()=>[...written(),approved()],1],
  ['right after a change during the look',changed,2],
] as [string,()=>Step[],number][])test('a spending maximum that is reached '+name+' leaves the look to the owner and says why the AI stopped',databaseOptions,async t=>{
  const {run,draft,opened}=await capped(t,steps());
  assert.equal(opened.waits_for_review,true);
  assert.equal(run.previews(),previews,'the last pictures were drawn');
  assert.ok(draft.error.endsWith(' · '+lookNotice)&&draft.error.length<=500);
  assert.deepEqual(await run.ownerLooks(),{status:'ready',id:run.id});
});

test('a spending maximum that is reached right after a change with a fault names the fault',databaseOptions,async t=>{
  const {run,draft,opened}=await capped(t,changed(),{faults:(preview,seg)=>preview>1?leafSlow(preview,seg):[]});
  assert.equal(opened.waits_for_review,false);
  assert.equal(draft.error,opened.error);assert.ok(!draft.error.includes(lookNotice));
  assert.equal(run.previews(),2);
  assert.deepEqual(draft.problems.map((problem:string)=>problem.split(':')[0]),['custom scene leaf']);
});

test('an approval that comes after the run went back to the database belongs to the pictures that were shown',databaseOptions,async t=>{
  // The words and cards of a scene are the part whose keys the database returns in another order.
  const card=(seg:string,x:number):Step=>['draw '+seg,()=>[use('draw_scene',{scene:{...pondPicture(seg,x),headline:{text:'เงาในน้ำ'},set:'park',bg:'green'}})]];
  const steps=[...written().map((step):Step=>step[0]==='draw leaf'?card('leaf',200):step),card('leaf',500),approved({queued:true})];
  const run=await pond(t,steps,{faults:firstLeafSlow});
  await run.parked();
  const draft=await run.polled();
  assert.equal(draft.status,'ready',draft.error+' '+run.posts);
  assert.equal(run.previews(),2,'the pictures were not drawn a third time');
  assert.deepEqual(run.posts,steps.map(([step])=>step),'and no second look was paid for');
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

/** A Community story whose draft failed, the presses that act on it, and a way to let two of them wait for the same row. */
async function communityPresses(t:TestContext){
  const original=setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn:any,ms?:number,...args:any[])=>ms===8000?undefined:original(fn,ms,...args));
  const name=crypto.randomUUID();
  const story=(await primary.query(`INSERT INTO community_winners(submission_id,round_id,content_revision,notion_page_id,verified_vote_count,payload,payload_sha)
    VALUES($1,$1,1,'notion-page',1,'{"winner":{"title":"เรื่องของแมว"}}','sha') RETURNING id`,[name])).rows[0].id;
  const id=await seed('fixture-'+name,'failed');
  await primary.query("UPDATE drafts SET source_type='community',community_id=$2,creative=NULL WHERE id=$1",[id,story]);
  await primary.query('UPDATE community_winners SET draft_id=$2 WHERE id=$1',[story,id]);
  await primary.query('INSERT INTO planner_spend_caps(lineage_id,cap_usd) SELECT research_job_id,5 FROM drafts WHERE id=$1',[id]);
  const app=new Hono(),guard=async(_c:any,next:()=>Promise<void>)=>next();
  const studio=registerStudio(app,primary,{guard,plannerSession:async()=>{},createJob:async()=>assert.fail('nothing is produced'),
    validate:()=>[],researchFreshness:()=>[],estimateCredits:()=>0});
  registerCommunity(app,primary,{guard,newDraft:studio.newCommunityDraft,pump:studio.pump});
  const press=(path:string,body:unknown={})=>()=>app.request('/app/api/'+path,{method:'POST',body:JSON.stringify(body)});
  const hold={drafts:'SELECT 1 FROM drafts WHERE id=$1 FOR UPDATE',community_winners:'SELECT 1 FROM community_winners WHERE id=$1 FOR UPDATE',
    confirmation:"UPDATE drafts SET status='ready',error=NULL WHERE id=$1"};
  /** Another session holds the row, so the presses are under way, in this order, when it lets go. */
  const together=async(held:keyof typeof hold,...presses:(()=>Response|Promise<Response>)[])=>{
    const holder=await replica.connect(),answers:(Response|Promise<Response>)[]=[];
    try{
      await holder.query('BEGIN');
      await holder.query(hold[held],[held==='community_winners'?story:id]);
      for(const start of presses){
        answers.push(start());
        for(let i=0;(await replica.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rows[0].n<answers.length;i++){
          assert.ok(i<500,'this press does not wait for the row');
          await new Promise(next=>original(next,20));
        }
      }
      await holder.query('COMMIT');
      return (await Promise.all(answers)).map(answer=>answer.status);
    }finally{holder.release(true);}
  };
  const drafts=async()=>(await primary.query('SELECT status,removed_at IS NOT NULL AS removed FROM drafts WHERE community_id=$1 ORDER BY created_at',[story])).rows;
  return {together,drafts,rewrite:press(`studio/drafts/${id}/rewrite`),reject:press(`community/${story}/reject`),
    order:press(`community/${story}/redraft`,{maximum_usd:5,accept_cost:true,after:id})};
}

test('a rewrite and the rejection of the same Community story at the same moment do not block each other',databaseOptions,async t=>{
  const {together,drafts,rewrite,reject}=await communityPresses(t);
  assert.deepEqual(await together('drafts',rewrite,reject),[201,200]);
  assert.deepEqual(await drafts(),[{status:'discarded',removed:false},{status:'discarded',removed:true}]);
});

for(const [first,second] of [['order','rewrite'],['rewrite','order']] as const){
  test(`one draft starts, in the place of the earlier one, when a Community story gets the press "${first}" and, at the same moment, "${second}"`,databaseOptions,async t=>{
    for(const row of ['community_winners','drafts'] as const){
      const {together,drafts,...press}=await communityPresses(t);
      assert.deepEqual(await together(row,press[first],press[second]),[201,409],row);
      assert.deepEqual((await drafts()).map(draft=>draft.status),['discarded','queued'],row);
    }
  });
}

test('an order for a new Community draft that is refused after its first change leaves the earlier draft as it was',databaseOptions,async t=>{
  const {drafts,order}=await communityPresses(t),key=process.env.OPENAI_API_KEY;
  t.after(()=>{process.env.OPENAI_API_KEY=key;});
  delete process.env.OPENAI_API_KEY;
  assert.equal((await order()).status,503);
  assert.deepEqual(await drafts(),[{status:'failed',removed:false}]);
});

test('pictures of a Community story that are confirmed at the same moment win over the order for a new draft',databaseOptions,async t=>{
  const {together,drafts,order}=await communityPresses(t);
  assert.deepEqual(await together('confirmation',order),[409]);
  assert.deepEqual(await drafts(),[{status:'ready',removed:false}]);
});
