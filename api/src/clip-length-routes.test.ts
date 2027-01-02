import {after,before,test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {Hono} from 'hono';
import {FALLBACK_MODELS} from './openai-models.js';
import {CreativeSettings,chooseStyle,releaseGates} from './creative.js';
import {BED_SECS,STAGE_VERSION} from './one-world.js';
import {board,words} from '../tests/clip-length-board.js';

process.env.MOTION_LLM_PROVIDER='openai';process.env.OPENAI_API_KEY='mock-key';
process.env.MOTION_OPENAI_WEB_SEARCH='true';process.env.PARALLAX_ENABLED='true';process.env.LEMO_DEVELOPMENT='true';process.env.MOTION_MAX_DRAFTS_PER_DAY='100';delete process.env.FIRECRAWL_API_KEY;
const {registerStudio}=await import('../tests/studio-fixture.js');

const db=new PGlite(),nativeTimeout=globalThis.setTimeout,nativeFetch=globalThis.fetch,app=new Hono();
const dir=new URL('../migrations/',import.meta.url);
const files=readdirSync(dir).filter(f=>f.endsWith('.sql')).sort();
before(async()=>{
  for(const file of files.filter(f=>f<'055'))await db.exec(readFileSync(new URL(file,dir),'utf8'));
  // A draft from before the choice, and the migration run twice: a restart applies what it finds.
  await db.query("INSERT INTO drafts(topic,status) VALUES('ร่างก่อนมีตัวเลือก','failed')");
  for(let i=0;i<2;i++)for(const file of files.filter(f=>f>='055'))await db.exec(readFileSync(new URL(file,dir),'utf8'));
  globalThis.setTimeout=((fn:any,ms?:number,...args:any[])=>nativeTimeout(ms===8000?()=>{}:fn,ms===8000?0:ms,...args)) as typeof setTimeout;
  // Only the lists of models are read. Nothing is planned here: the queue stays empty for the planner.
  globalThis.fetch=async url=>{
    if(String(url).endsWith('/health'))return Response.json({service:'lemo-worker',scene_provider_keys:{openai:true}});
    if(String(url).endsWith('/v1/models'))return Response.json({data:['gpt-6.1-sol','gpt-6.3-astra'].map(id=>({id}))});
    throw new Error('No provider request is allowed: '+url);
  };
  const query=async(sql:string,args:any[]=[])=>{
    if(sql.startsWith('WITH candidates AS'))return {rows:[]};
    const r=await db.query<any>(sql,args);
    return {...r,rowCount:r.affectedRows??r.rows.length};
  };
  registerStudio(app,{query,connect:async()=>({query,release(){}})} as any,{models:FALLBACK_MODELS,guard:async(_c:any,next:any)=>next(),
    createJob:async()=>{throw new Error('must not produce');},estimateCredits:()=>100,validate:()=>[],researchFreshness:()=>[]} as any);
});
after(async()=>{globalThis.setTimeout=nativeTimeout;globalThis.fetch=nativeFetch;await db.close();});

const path='/app/api/studio/drafts';
let keys=0;
const send=(to:string,body:any,method='POST',key='clip-length-'+String(++keys).padStart(4,'0'))=>
  app.request(to,{method,headers:{'content-type':'application/json','idempotency-key':key},body:JSON.stringify(body)});
const row=async(id:string)=>(await db.query<any>('SELECT * FROM drafts WHERE id=$1',[id])).rows[0];
const count=async()=>(await db.query<any>('SELECT count(*)::int AS n FROM drafts')).rows[0].n;
const body={topic:'แสงบนผิวน้ำ',story_mode:'general',model:'gpt-6.1-sol',creative:{engine:'classic'},auto_produce:false,characters:[]};
const create=async(fields:any={})=>{const r=await send(path,{...body,...fields});assert.equal(r.status,201,await r.clone().text());return ((await r.json()) as any).id as string;};
const script=(count:number,chars:number)=>Array.from({length:count},(_,i)=>({id:'s'+(i+1),text:words(chars),beat:!i?'hook':i===count-1?'cta':'rehook'}));

test('drafts from before the choice, and new ones that name no length, are one minute long',async()=>{
  assert.equal((await db.query<any>("SELECT target_seconds FROM drafts WHERE topic='ร่างก่อนมีตัวเลือก'")).rows[0].target_seconds,60);
  assert.equal((await row(await create())).target_seconds,60);
});

test('a chosen length is stored and shown; an unknown one is refused before a draft exists',async()=>{
  for(const seconds of [30,60,90,120,180])for(const engine of ['classic','lemo']){
    const id=await create({target_seconds:seconds,creative:{engine}});
    assert.equal((await row(id)).target_seconds,seconds);
    const detail:any=await (await app.request(path+'/'+id)).json();
    assert.equal(detail.target_seconds,seconds);assert.equal(detail.estimated_seconds,null,'There is no script yet');
    assert.deepEqual(detail.clip_lengths,((await (await app.request('/app/api/studio/status')).json()) as any).clip_lengths,'A rewrite can choose from the same lengths');
    await db.query("UPDATE drafts SET status='discarded' WHERE id=$1",[id]);
  }
  const before=await count();
  for(const wrong of [45,'90',0,600]){
    const refused=await send(path,{...body,target_seconds:wrong});
    assert.equal(refused.status,422);assert.match(((await refused.json()) as any).error,/^เลือกความยาวคลิปได้เฉพาะ 30 วินาที · 1 นาที/);
  }
  assert.equal(await count(),before);
  const same={...body,target_seconds:90};
  assert.equal((await send(path,same,'POST','clip-length-same')).status,201);
  assert.equal((await send(path,same,'POST','clip-length-same')).status,201);
  assert.equal((await send(path,{...same,target_seconds:120},'POST','clip-length-same')).status,409,'The same press cannot order another length');
  assert.equal(await count(),before+1);
  const list:any=await (await app.request(path)).json();
  assert.equal(list.drafts[0].target_seconds,90);
});

test('the review shows how long the script really runs, with the measured pace of its engine',async()=>{
  for(const [engine,seconds] of [['classic',102],['lemo',108]] as const){
    const id=await create({target_seconds:90,creative:{engine}}),lines=script(10,113);
    await db.query("UPDATE drafts SET status='failed',storyboard=$2 WHERE id=$1",[id,JSON.stringify({script:lines,shots:[]})]);
    const planned:any=await (await app.request(path+'/'+id)).json();
    assert.equal(planned.estimated_seconds,seconds);
    await db.query('UPDATE drafts SET draft=$2 WHERE id=$1',[id,JSON.stringify({script:lines.slice(0,5)})]);
    assert.ok(((await (await app.request(path+'/'+id)).json()) as any).estimated_seconds<seconds/1.8,'The draft counts, not the older storyboard');
    await db.query("UPDATE drafts SET status='discarded' WHERE id=$1",[id]);
  }
});

test('before the approval the owner reads that a script misses the chosen length',async()=>{
  const missed=(clip:string,chosen:string,tail='')=>`บทยาวราว ${clip} แต่เลือกความยาวคลิปไว้ ${chosen}${tail} · ถ้าต้องการให้ตรงกับที่เลือก ให้ปรับบทก่อนยืนยันผลิต`;
  const half='1 นาทีครึ่ง (จบราว 1:18–1:40 นาที)',three='3 นาที (จบราว 2:25–2:45 นาที)',shorts=' · อาจยาวเกิน 3 นาที ซึ่ง YouTube Shorts ไม่รับ';
  for(const [engine,seconds,count,chars,expected] of [
    ['classic',90,10,100,null],['classic',90,10,113,missed('1 นาที 42 วินาที',half)],['classic',60,10,113,null],
    ['lemo',180,18,95,null],['lemo',180,14,95,missed('2 นาที 7 วินาที',three)],['lemo',180,20,102,missed('3 นาที 14 วินาที',three,shorts)]] as const){
    const id=await create({target_seconds:seconds,creative:{engine}}),notice=async()=>((await (await app.request(path+'/'+id)).json()) as any).length_notice;
    await db.query("UPDATE drafts SET status='ready',draft=$2 WHERE id=$1",[id,JSON.stringify({title_th:'แสงบนผิวน้ำ',script:script(count,chars)})]);
    assert.equal(await notice(),expected,[engine,seconds,count].join(' '));
    // A clip that is ordered cannot be changed any more, and a stopped draft says itself why it stopped.
    for(const status of ['submitted','failed']){
      await db.query('UPDATE drafts SET status=$2 WHERE id=$1',[id,status]);
      assert.equal(await notice(),null,status);
    }
    await db.query("UPDATE drafts SET status='discarded' WHERE id=$1",[id]);
  }
});

test('the page asks for another script only where the owner still has a way to change it',async()=>{
  const advice=' · ถ้าต้องการให้ตรงกับที่เลือก ให้ปรับบทก่อนยืนยันผลิต',spent='หยุดส่งคำขอของงานนี้ไว้แล้ว: ตรวจยอด';
  // A Lemo script is edited on the page, and a Community script as long as nothing is drawn for it. The others change only by a new draft.
  for(const [engine,community,drawn,able] of [['classic',false,true,false],['lemo',false,false,true],['classic',true,true,false],['classic',true,false,true]] as const){
    const id=await create({target_seconds:90,creative:{engine}}),detail=async()=>(await app.request(path+'/'+id)).json() as any,lines=script(10,130);
    await db.query("UPDATE drafts SET status='ready',draft=$2 WHERE id=$1",[id,JSON.stringify({title_th:'แสงบนผิวน้ำ',script:lines,...(drawn?{storyboard:{script:lines}}:{})})]);
    if(community)await db.query('UPDATE drafts SET creative=NULL WHERE id=$1',[id]);
    if(engine==='classic'){
      const edit=await send(path+'/'+id,{script:lines.map(s=>({...s,text:s.text.slice(1)}))},'PATCH');
      assert.equal(/มีภาพวาดตามสตอรีบอร์ดแล้ว/.test(await edit.text()),drawn);
    }
    const before=await detail();
    assert.equal(before.rewrite_refusal,null);assert.ok(before.length_notice.endsWith(advice),before.length_notice);
    await db.query('INSERT INTO planner_spend_caps(lineage_id,cap_usd,blocked_reason) VALUES($1,5,$2)',[(await row(id)).research_job_id??id,'ตรวจยอด']);
    const after=await detail();
    assert.ok(after.rewrite_refusal.startsWith(spent),after.rewrite_refusal);
    assert.equal(after.length_notice,able?before.length_notice:before.length_notice.slice(0,-advice.length));
    await db.query("UPDATE drafts SET status='discarded' WHERE id=$1",[id]);
  }
});

test('the list of running work has the length of each draft',async()=>{
  process.env.MOTION_UI_PASSWORD='test-local';
  const {registerUi}=await import('./ui.js'),ui=new Hono(),id=await create({target_seconds:180});
  registerUi(ui,{query:(sql:string,args:any[]=[])=>db.query<any>(sql,args)} as any,{API_TOKEN:'owner',retryJob:async()=>({ok:false})});
  const answer:any=await (await ui.request('/app/api/working',{headers:{authorization:'Bearer owner'}})).json();
  assert.equal(answer.drafts.find((d:any)=>d.id===id).target_seconds,180);
  await db.query("UPDATE drafts SET status='discarded' WHERE id=$1",[id]);
});

test('writing again keeps the length and the saved work; another length starts a new script',async()=>{
  const saved={storyboard:{story_mode:'general',script:script(9,60),shots:[]},artwork:{cast:[],scenes:[{seg:'s1'}],art:'saved'}};
  const failed=async()=>{
    const id=await create({target_seconds:120});
    await db.query("UPDATE drafts SET status='failed',storyboard=$2,artwork=$3 WHERE id=$1",[id,JSON.stringify(saved.storyboard),JSON.stringify(saved.artwork)]);
    return id;
  };
  const again=async(fields:any)=>{const r=await send(path+'/'+await failed()+'/rewrite',fields);assert.equal(r.status,201,await r.clone().text());return row(((await r.json()) as any).id);};
  for(const fields of [{},{target_seconds:120}]){
    const child=await again(fields);
    assert.equal(child.target_seconds,120);assert.deepEqual(child.storyboard,saved.storyboard);assert.deepEqual(child.artwork,saved.artwork);
  }
  for(const seconds of [60,180]){
    const child=await again({target_seconds:seconds});
    assert.equal(child.target_seconds,seconds);assert.equal(child.storyboard,null);assert.equal(child.artwork,null);
  }
  const id=await failed(),before=await count();
  const refused=await send(path+'/'+id+'/rewrite',{target_seconds:75});
  assert.equal(refused.status,422);assert.match(((await refused.json()) as any).error,/^เลือกความยาวคลิปได้เฉพาะ/);
  assert.equal(await count(),before);assert.equal((await row(id)).status,'failed');
});

test('the form "a short story in one world" is chosen for a new Lemo draft or a rewrite, and a rewrite takes it away again',async()=>{
  const form=async(id:string)=>{const {settings}=(await row(id)).creative;return 'story_form' in settings?settings.story_form:null;};
  const world={engine:'lemo',story_form:'one_world'},id=await create({creative:world});
  assert.equal(await form(id),'one_world');assert.equal(await form(await create({creative:{engine:'lemo'}})),null);
  // The contract of its storyboard; story-gate-flow.test.ts plans such a draft.
  const {director_version,presentation_version,presenter_kind}=await row(id);
  assert.deepEqual([director_version,presentation_version,presenter_kind],[1,0,'context']);
  const before=await count();
  for(const fields of [{creative:{...world,engine:'classic'}},{creative:world,recurring_character:true},{creative:{...world,mode:'manual',manual_style:'dataviz'}},
    {creative:world,parallax_planning_approved:true,parallax:{}}]){
    const refused=await send(path,{...body,...fields});
    assert.equal(refused.status,422,JSON.stringify(fields));
  }
  assert.equal(await count(),before,'A combination that cannot work never becomes a draft');
  const view=async(url:string)=>await (await app.request(url)).json() as any,story_forms=(await view('/app/api/studio/status')).creative.story_forms;
  assert.deepEqual(story_forms,[{id:'one_world',styles:['firefly-pointillism','rubber-hose'],scenes:{30:[4,5],60:[7,11],90:[11,14],120:[15,16],180:[20,22]}}],'The page offers only what this server and its styles can do');
  assert.deepEqual((await view(path+'/'+id)).story_forms,story_forms,'A Lemo draft can be written again in another form');
  const classic=await send(path,{topic:'เรื่องของบึงเล็ก',creative:{engine:'classic'}});
  assert.ok(!('story_forms' in await view(path+'/'+((await classic.json()) as any).id)));
  // A stopped draft starts a new script when its form changes, because the saved one was written for another form.
  const again=async(from:string,fields:any)=>{
    await db.query("UPDATE drafts SET status='failed',storyboard=$2 WHERE id=$1",[from,JSON.stringify({story_mode:'general',script:script(9,60),shots:[]})]);
    const r=await send(path+'/'+from+'/rewrite',fields);assert.equal(r.status,201,await r.clone().text());return ((await r.json()) as any).id as string;
  };
  const kept=await again(id,{});
  assert.equal(await form(kept),'one_world');assert.ok((await row(kept)).storyboard);
  const plain=await again(kept,{creative:{story_form:null}});
  assert.equal(await form(plain),null);assert.equal((await row(plain)).storyboard,null);
  const back=await again(plain,{creative:{story_form:'one_world'}});
  assert.equal(await form(back),'one_world');assert.equal((await row(back)).storyboard,null);
  await db.query("UPDATE drafts SET status='failed' WHERE id=$1",[back]);
  const presenter=await send(path+'/'+back+'/rewrite',{recurring_character:true});
  assert.equal(presenter.status,422);assert.match(((await presenter.json()) as any).error,/^เรื่องสั้นในโลกเดียวไม่มีผู้เล่าประจำคลิป/);
});

test('the job of a story in one world names its place, its silences and its rests, and the price counts them',async()=>{
  const story=JSON.parse(readFileSync(new URL('../../lemo-worker/tests/fixtures/one-world.json',import.meta.url),'utf8')),saved={...process.env};
  const ready=async(given:any,plan:any=story.creative)=>{
    const settings=CreativeSettings.parse({engine:'lemo',...given}),selection=chooseStyle(plan,settings,story.script),content={title_th:story.topic,angle:'fixture',sources:[],claims:[],captions:{},script:story.script};
    return (await db.query<any>("INSERT INTO drafts(topic,status,model,reasoning,draft,storyboard,creative) VALUES($1,'ready','gpt-6.2-sol','medium',$2,$3,$4) RETURNING id",
      [story.topic,JSON.stringify(content),JSON.stringify({...board(story.script.length,60),story_mode:'general',script:story.script,creative:plan}),JSON.stringify({engine:'lemo',settings,selection})])).rows[0].id as string;
  };
  try{
    for(const gate of releaseGates().blockers)process.env[gate]='true';
    process.env.LEMO_ENABLED='true';
    const plan=structuredClone(story.creative);plan.scenes[2].rest=.9;
    const id=await ready({story_form:'one_world'},plan);
    const quote:any=await (await app.request('/app/api/creative/'+id+'/estimate')).json();
    const effects=story.creative.scenes.flatMap((s:any)=>s.sound.cues).reduce((n:number,c:any)=>n+c.duration,0);
    assert.equal(quote.items?.find((i:any)=>i.category==='sfx').quantity,effects+BED_SECS,JSON.stringify(quote).slice(0,300));
    const approved=await send('/app/api/creative/'+id+'/approve',{revision:quote.revision,quote_hash:quote.quote_hash,confirm:true}),answer:any=await approved.json();
    assert.equal(approved.status,201,JSON.stringify(answer));
    const {package:pkg}=(await db.query<any>('SELECT package FROM jobs WHERE id=$1',[answer.id])).rows[0];
    assert.deepEqual(pkg.beds.map((b:any)=>[b.id,b.duration,b.from,b.to,b.model_id]),[['room',BED_SECS,'s1','s7','eleven_text_to_sound_v3']]);
    assert.deepEqual(pkg.hushes.map((h:any)=>h.word),['สักคำ','เส้นเดียว']);assert.deepEqual(pkg.rests,[{seg:'s3',seconds:.9}]);
    const shown:any=await (await app.request('/app/api/studio/drafts/'+id)).json(),silent:any=await (await app.request('/app/api/studio/drafts/'+await ready({story_form:'one_world'}))).json();
    assert.equal(shown.estimated_seconds,silent.estimated_seconds+1,'The clip is longer by its moments without a voice');
    assert.equal(pkg.creative.stage_version,STAGE_VERSION);assert.ok(pkg.music.volume<.2,'The music makes room for the place');
    // What the writer left, or what an edited line no longer fits, is read before the approval. Nobody is told after it.
    const read=async(draft:string)=>await (await app.request('/app/api/studio/drafts/'+draft)).json() as any;
    const plain=await create({creative:{engine:'lemo'}});
    await db.query("UPDATE drafts SET status='ready',draft=$2,storyboard=$3 WHERE id=$1",[plain,JSON.stringify({title_th:'แสงบนผิวน้ำ',script:script(9,60)}),JSON.stringify({...board(9,60),story_mode:'general'})]);
    assert.deepEqual([silent.story_notes,'story_notes' in shown,'story_notes' in await read(plain)],[[],false,false]);
    const edited=await ready({story_form:'one_world'}),other=structuredClone(story.script);other[3].text=other[3].text.replace('สักคำ','เลย');
    assert.equal((await send('/app/api/creative/'+edited,{script:other},'PATCH')).status,200);
    assert.ok((await read(edited)).story_notes.some((n:string)=>/^ฉาก 4 .*“สักคำ”/.test(n)));
    const changed:any=await (await app.request('/app/api/creative/'+edited+'/estimate')).json();
    const sold:any=await (await send('/app/api/creative/'+edited+'/approve',{revision:changed.revision,quote_hash:changed.quote_hash,confirm:true})).json();
    assert.deepEqual((await db.query<any>('SELECT package FROM jobs WHERE id=$1',[sold.id])).rows[0].package.hushes.map((h:any)=>h.word),['เส้นเดียว'],'Its silence does not fall on another word');
    // The moments without a voice count for the chosen length.
    const half=async(rests:number)=>{const calm=structuredClone(story.creative);for(const scene of calm.scenes.slice(0,rests))scene.rest=1.5;const draft=await ready({story_form:'one_world'},calm);await db.query('UPDATE drafts SET target_seconds=30 WHERE id=$1',[draft]);return (await read(draft)).length_notice;};
    const seconds=(notice:string)=>Number(notice.match(/^บทยาวราว (\d+) วินาที/)![1]);
    assert.equal(seconds(await half(2)),seconds(await half(0))+3);
    // The owner may write a longer line than the writer. What cannot be drawn in time is not sold.
    const long=await ready({story_form:'one_world'}),lines=structuredClone(story.script);lines[2].text='ก'.repeat(130);
    const saved_=await send('/app/api/creative/'+long,{script:lines},'PATCH');assert.equal(saved_.status,200,await saved_.clone().text());
    const refused:any=await (await app.request('/app/api/creative/'+long+'/estimate')).json();
    assert.equal(refused.lemo_approval.available,false);assert.match(refused.lemo_approval.reason,/^ฉาก 3 มีบทพูดยาวเกินกว่าที่จะวาดได้ทัน/);
    const order=await send('/app/api/creative/'+long+'/approve',{revision:refused.revision,quote_hash:refused.quote_hash,confirm:true});
    assert.equal(order.status,409);assert.match(((await order.json()) as any).error,/ฉาก 3 มีบทพูดยาวเกินกว่าที่จะวาดได้ทัน/);
    // Nor with an approval that names its own amounts.
    const detailed=await send('/app/api/creative/'+long+'/approve',{revision:refused.revision,quote_hash:refused.quote_hash,max_usd:10,allocations:{coding:5,narration:1,sfx:1,compute:1,music:1},unknown_ack:true,style_ack:true});
    assert.equal(detailed.status,409);assert.match(((await detailed.json()) as any).error,/ฉาก 3 มีบทพูดยาวเกินกว่าที่จะวาดได้ทัน/);
    assert.equal((await row(long)).job_id,null);
  }finally{for(const key of Object.keys(process.env))if(!(key in saved))delete process.env[key];Object.assign(process.env,saved);}
});

test('the length of a finished draft changes only by writing it again',async()=>{
  const id=await create({target_seconds:90});
  await db.query("UPDATE drafts SET status='ready',draft=$2 WHERE id=$1",[id,JSON.stringify({title_th:'แสงบนผิวน้ำ',script:script(9,60)})]);
  const other=await send(path+'/'+id,{target_seconds:180},'PATCH');
  assert.equal(other.status,422);assert.match(((await other.json()) as any).error,/^ใช้เขียนใหม่เพื่อเปลี่ยนความยาวคลิป/);
  const wrong=await send(path+'/'+id,{target_seconds:1},'PATCH');
  assert.equal(wrong.status,422);assert.match(((await wrong.json()) as any).error,/^เลือกความยาวคลิปได้เฉพาะ/);
  assert.equal((await row(id)).target_seconds,90);
});

test('Lemo: a long script can be edited scene by scene, and a version with one scene drawn again keeps the length',async()=>{
  const ready=async(seconds:number,count:number)=>{
    const plan=board(count,80),settings=CreativeSettings.parse({engine:'lemo'}),selection=chooseStyle(plan.creative,settings,plan.script);
    return (await db.query<any>("INSERT INTO drafts(topic,status,target_seconds,draft,storyboard,creative) VALUES('แสงบนผิวน้ำ','ready',$1,$2,$3,$4) RETURNING id",
      [seconds,JSON.stringify({title_th:'แสงบนผิวน้ำ',script:plan.script}),JSON.stringify(plan),JSON.stringify({engine:'lemo',settings,selection})])).rows[0].id as string;
  };
  const edit=(id:string,lines:any[])=>send('/app/api/creative/'+id,{script:lines},'PATCH');
  const long=await ready(180,18),lines=board(18,81).script;
  const saved=await edit(long,lines);
  assert.equal(saved.status,200,await saved.clone().text());assert.deepEqual((await row(long)).draft.script,lines);
  const minute=await ready(60,15);
  assert.equal((await edit(minute,board(15,81).script)).status,422,'One minute keeps its maximum of 14 scenes');

  const job=(await db.query<any>("INSERT INTO jobs(kind,status,package,stage_results) VALUES('lemo','READY_TO_POST',$1,$2) RETURNING id",
    [JSON.stringify({creative:{engine:'lemo'}}),JSON.stringify({LEMO_RENDER:{scenes:lines.map(s=>({seg:s.id,source_key:s.id+'.html',video_key:s.id+'.mp4'}))}})])).rows[0].id;
  await db.query('UPDATE drafts SET job_id=$2 WHERE id=$1',[long,job]);
  const again=await send('/app/api/creative/'+long+'/regenerate-scene',{seg:'s18',note:'ให้แสงอุ่นขึ้น'}),answer:any=await again.json();
  assert.equal(again.status,201,JSON.stringify(answer));
  assert.equal((await row(answer.id)).target_seconds,180);
});

test('Parallax has its own target length, so the clip length stays at the default',async()=>{
  const {sampleRow}=await import('../tests/parallax-sample.js'),sample:any=sampleRow();
  const order={...body,model:sample.model,creative:sample.creative.settings,parallax:sample.parallax.settings,parallax_planning_approved:true};
  for(const fields of [{},{target_seconds:180}]){
    const r=await send(path,{...order,...fields}),answer:any=await r.json();
    assert.equal(r.status,201,JSON.stringify(answer));
    assert.equal((await row(answer.id)).target_seconds,60);
  }
  // An order that is complete in every other way: Parallax draws its own stages and knows nothing of one world.
  const {manual_style,...settings}=sample.creative.settings,before=await count();
  const both=await send(path,{...order,creative:{...settings,mode:'auto',locked:false,story_form:'one_world'}});
  assert.equal(both.status,422);assert.equal(((await both.json()) as any).error,'เรื่องสั้นในโลกเดียวใช้ร่วมกับ Parallax ไม่ได้');
  assert.equal(await count(),before);
});

test('the page gets the choices and their maxima from the server',async()=>{
  const status:any=await (await app.request('/app/api/studio/status')).json();
  assert.deepEqual(status.clip_lengths.map((l:any)=>[l.seconds,l.label]),[[30,'30 วินาที'],[60,'1 นาที'],[90,'1 นาทีครึ่ง'],[120,'2 นาที'],[180,'3 นาที']]);
  const brains:any=await (await app.request('/app/api/studio/brain-models')).json();
  const minute=status.clip_lengths[1].limits;
  assert.deepEqual({max_input_tokens:minute.max_input_tokens,max_turns:minute.max_turns,max_output_tokens:minute.max_output_tokens},brains.limits,'One minute has the maxima of today');
  assert.equal(minute.max_credits,status.max_credits);assert.equal(status.clip_lengths[4].limits.max_credits,6000);
});
