import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {Hono} from 'hono';
import {CreativeSettings,CreativePlanToolSchema,creativeSourceEvidence,chooseStyle,estimateCreative,hash,releaseGates,creativePrompt,lemoStyles} from './creative.js';
import {registerCreative} from './creative-routes.js';
import {LETTERING_VERSION,STAGE_VERSION} from './one-world.js';
const fixtures=['nik','dream','cats'].map(k=>JSON.parse(readFileSync(new URL(`../../lemo-worker/tests/fixtures/${k}.json`,import.meta.url),'utf8')));
test('planner receives nested sound constraints and fetched sources retain trusted retrieval evidence',()=>{
  const schema:any=CreativePlanToolSchema;
  assert.equal(schema.additionalProperties,false);
  const cue=schema.properties.scenes.items.properties.sound.properties.cues.items;
  assert.equal(cue.properties.prompt.minLength,3);
  assert.equal(cue.additionalProperties,false);
  const source={url:'https://example.org/story',retrieved_via:'invented',collected:'1900-01-01'};
  const date='2026-11-13T10:00:00Z';
  assert.deepEqual(creativeSourceEvidence([source],[{url:source.url,via:'web',collected:date}]),[{...source,retrieved_via:'openai_web_search',collected:date}]);
  assert.equal(creativeSourceEvidence([source],[{url:source.url,via:'read',collected:date}])[0].retrieved_via,'firecrawl');
  assert.throws(()=>creativeSourceEvidence([source],[]),/retrieved URL evidence/);
});
test('private owner film permission does not grant a commercial style service licence',()=>{
  const env:NodeJS.ProcessEnv={LEMO_ENABLED:'true',LEMO_STYLE_LIBRARY:'owner-films'};
  for(const gate of releaseGates(env).blockers)env[gate]='true';
  assert.equal(releaseGates(env).enabled,true);
  assert.equal(env.LEMO_LICENSE_APPROVED,undefined);
  assert.equal(releaseGates({...env,LEMO_PRIVATE_OWNER_MODE:'false'}).enabled,false);
  assert.equal(releaseGates({...env,LEMO_STYLE_LIBRARY:'upstream-licensed'}).enabled,false);
  assert.equal(releaseGates({...env,LEMO_STYLE_LIBRARY:'unknown'}).enabled,false);
});
test('three mocked semantic analyses rank deterministically and reject unknown styles',()=>{
  for(const [i,story] of fixtures.entries()){
    const settings=CreativeSettings.parse({engine:'lemo'}),selection=chooseStyle(story.creative,settings,story.script);
    assert.equal(selection.selected.id,['dataviz','firefly-pointillism','rubber-hose'][i]);
    const shuffled={...story.creative,candidates:[...story.creative.candidates].reverse()};assert.equal(chooseStyle(shuffled,settings,story.script).selected.id,selection.selected.id);
    const bad=structuredClone(story.creative);bad.candidates[0].id='made-up-style';assert.throws(()=>chooseStyle(bad,settings,story.script),/Unknown/);
    assert.match(creativePrompt(settings),/SAME planning call/);
  }
});
test('the permitted Lemo catalog is complete and allows a manual pick outside the AI shortlist',()=>{
  const original = process.env;
  try {
    process.env={...original,LEMO_STYLE_LIBRARY:'owner-films',LEMO_FULL_STYLE_CATALOG:'true',LEMO_FILM_USE_APPROVED:'true',LEMO_PRIVATE_OWNER_MODE:'true'};
    const styles = lemoStyles();
    assert.equal(new Set(styles.map(style=>style.id)).size,99);
    assert.equal(new Set(styles.map(style=>style.category)).size,15);
    const manifest=JSON.parse(readFileSync(new URL('../../lemo-worker/upstream-catalog.lock.json',import.meta.url),'utf8'));
    assert.deepEqual(styles.map(style=>style.id).sort(),Object.keys(manifest.styles).sort());
    const story = fixtures[0];
    const manual = CreativeSettings.parse({engine:'lemo',mode:'manual',manual_style:'glass-product'});
    const manualSelection = chooseStyle(story.creative,manual,story.script);
    assert.equal(manualSelection.selected.id,'glass-product');
    assert.equal(manualSelection.selected.unassessed,true);
    assert.equal(manualSelection.low_confidence,true);
    const auto = CreativeSettings.parse({engine:'lemo'});
    const glass = {...story.creative.candidates[0],id:'glass-product',suitable:true,scores:Object.fromEntries(Object.keys(story.creative.candidates[0].scores).map(key=>[key,1]))};
    const plan = {...story.creative,candidates:[glass,...story.creative.candidates.slice(1)]};
    assert.equal(chooseStyle(plan,auto,story.script).selected.id,'glass-product');
    assert.match(creativePrompt(auto),/glass-product/);
    assert.doesNotMatch(creativePrompt(CreativeSettings.parse({engine:'classic'})),/glass-product/);
    assert.equal(lemoStyles({...process.env,LEMO_PRIVATE_OWNER_MODE:'false'}).length,3);
  } finally { process.env=original; }
});
test('sound plans require real anchors; cache changes with story/settings and unknown cost stays unknown',()=>{
  const story=fixtures[0],settings=CreativeSettings.parse({}),choice=chooseStyle(story.creative,settings,story.script);
  const changed=chooseStyle(story.creative,{...settings,brand:'Other brand'},story.script);assert.notEqual(choice.cache_key,changed.cache_key);
  const bad=structuredClone(story.creative);bad.scenes[0].sound.cues[0].word='not in Thai narration';assert.throws(()=>chooseStyle(bad,settings,story.script),/anchor/);
  const q=estimateCreative({creative:{engine:'lemo'},draft:{},storyboard:{}},{script:story.script,sfx:[{duration:1}]});assert.deepEqual(q.unknown,['coding','narration','sfx','compute']);
  assert.equal(releaseGates({LEMO_ENABLED:'true'}).enabled,false);
});
const db=new PGlite();let locked=Promise.resolve();
const query=async(sql:string,args:any[]=[])=>{const r=await db.query<any>(sql,args);return {...r,rowCount:r.affectedRows??r.rows.length};};
const pool={query,connect:async()=>{const prev=locked;let release!:()=>void;locked=new Promise(r=>release=r);await prev;return {query,release};}};
before(async()=>{for(const f of readdirSync(new URL('../migrations/',import.meta.url)).filter(f=>f.endsWith('.sql')).sort())await db.exec(readFileSync(new URL('../migrations/'+f,import.meta.url),'utf8'));});
after(()=>db.close());
test('approval is revision-bound, gated, budgeted and duplicate-safe under concurrent clicks',async()=>{
  const story=fixtures[0],settings=CreativeSettings.parse({engine:'lemo'}),selection=chooseStyle(story.creative,settings,story.script);
  const creative={engine:'lemo',settings,selection};
  const id=(await query("INSERT INTO drafts(topic,status,draft,storyboard,creative) VALUES($1,'ready',$2,$3,$4) RETURNING id",[story.topic,JSON.stringify({title_th:story.topic}),JSON.stringify({script:story.script,creative:story.creative}),JSON.stringify(creative)])).rows[0].id;
  const app=new Hono();registerCreative(app,pool as any,{guard:async(c,n)=>c.req.header('x-owner')==='yes'?n():c.json({},401),prepare:r=>({title_th:r.topic,script:story.script,storyboard:[],sfx:[{duration:.5}],sources:[],voice:{voice_id:'configured-voice'}})});
  const req=(path:string,body?:any)=>app.request('/app/api/creative/'+path,{method:body?'POST':'GET',headers:{'x-owner':'yes','content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
  const quote=await(await req(id+'/estimate')).json() as any;
  assert.equal(quote.costs.usd_to_thb,34);
  assert.ok(quote.costs.lines.some((l:any)=>l.category==='coding'&&l.phase==='next'));
  assert.ok(quote.costs.lines.some((l:any)=>l.category==='planning'&&l.phase==='recorded'));
  const approve={revision:quote.revision,quote_hash:quote.quote_hash,max_usd:10,allocations:{coding:4,narration:2,sfx:1,compute:1},unknown_ack:true,style_ack:true};
  assert.equal((await req(id+'/approve',approve)).status,409,'license/security gates must block');
  const env=process.env;process.env={...env};for(const gate of releaseGates().blockers)process.env[gate]='true';process.env.LEMO_ENABLED='true';
  try{
    assert.equal((await req(id+'/approve',{...approve,unknown_ack:false})).status,409);
    assert.equal((await req(id+'/approve',{...approve,allocations:{coding:20}})).status,409);
    assert.equal((await req(id+'/approve',{...approve,revision:'old'})).status,409);
    const result=await Promise.all([req(id+'/approve',approve),req(id+'/approve',approve)]);assert.deepEqual(result.map(r=>r.status).sort(),[200,201]);
    assert.equal((await query("SELECT count(*)::int AS n FROM jobs WHERE kind='lemo'")).rows[0].n,1);
    const job=(await result[0].json() as any).id;
    const signed=(await query('SELECT a.quote,j.package FROM jobs j JOIN creative_approvals a ON a.job_id=j.id WHERE j.id=$1',[job])).rows[0];
    assert.deepEqual(signed.package.creative.drawing_rates,signed.quote.drawing_rates,'the worker compares both before it spends');
    const planningUsage={input_tokens:123,output_tokens:45};
    await query('UPDATE drafts SET usage=$2 WHERE id=$1',[id,JSON.stringify(planningUsage)]);
    const repaired=await(await req(id+'/regenerate-scene',{seg:story.creative.scenes[0].seg})).json() as any;
    assert.equal(repaired.requires_approval,true);
    assert.deepEqual((await query('SELECT usage FROM drafts WHERE id=$1',[repaired.id])).rows[0].usage,planningUsage,'repair must retain already-incurred planning usage');
    assert.equal((await req('jobs/'+job+'/cancel',{})).status,200);
    assert.equal((await query('SELECT status FROM jobs WHERE id=$1',[job])).rows[0].status,'CANCELLED');
    assert.equal((await req('jobs/'+job+'/retry',{})).status,409);
    assert.equal((await app.request('/app/api/creative/'+id+'/estimate')).status,401);
  }finally{process.env=env;}
});

test('the free repair of the words writes a story in one world in its own lettering',async()=>{
  const episode=(await query("INSERT INTO episodes(topic,title_th,status,ui_status) VALUES('words','words','READY_TO_POST','ready') RETURNING id")).rows[0].id;
  const stages={GENERATING_AUDIO:{narration_key:'cached-audio'},BUILDING_TIMELINE:{timeline_key:'saved-timeline'},LEMO_RENDER:{scenes:[{seg:'one',video_key:'cached-scene',source_key:'saved-original-source',identity:'scene-hash'}]},
    RENDERING:{final_key:'old-final',caption_version:'an-older-lettering'},QUALITY_CHECK:{qa_ok:true},UPLOADING_DRIVE:{folder_name:'EP003_existing',video_url:'https://media.example/old.mp4'}};
  const pkg={creative:{stage_version:STAGE_VERSION,selection:{plan:{scenes:[{seg:'one'}]}}}};
  const job=(await query("INSERT INTO jobs(episode_id,kind,status,package,stage_results,result) VALUES($1,'lemo','READY_TO_POST',$2,$3,$4) RETURNING id",[episode,JSON.stringify(pkg),JSON.stringify(stages),JSON.stringify(stages.UPLOADING_DRIVE)])).rows[0].id;
  const app=new Hono();registerCreative(app,pool as any,{guard:async(c,n)=>n(),prepare:r=>r});
  const press=()=>app.request('/app/api/creative/jobs/'+job+'/repair-captions',{method:'POST'});
  const first=await press();
  assert.equal(first.status,202);
  assert.equal((await first.json() as any).caption_version,LETTERING_VERSION);
  const saved=(await query('SELECT * FROM jobs WHERE id=$1',[job])).rows[0];
  assert.equal(saved.stage_results.CAPTION_REPAIR.version,LETTERING_VERSION,'the worker refuses any other way to write this clip');
  assert.equal(saved.stage_results.UPLOADING_DRIVE_partial.folder_name,'EP003_existing_'+LETTERING_VERSION);
  // A clip that already has the newest lettering is not made again.
  await query("UPDATE jobs SET status='READY_TO_POST',stage_results=$2 WHERE id=$1",[job,JSON.stringify({...stages,RENDERING:{...stages.RENDERING,caption_version:LETTERING_VERSION}})]);
  const again=await press();
  assert.deepEqual([again.status,(await again.json() as any).duplicate],[200,true]);
});

test('caption repair preserves the episode, paid assets and old delivery, and concurrent requests queue once',async()=>{
  const episode=(await query("INSERT INTO episodes(topic,title_th,status,ui_status) VALUES('captions','captions','READY_TO_POST','ready') RETURNING id")).rows[0].id;
  const stages={GENERATING_AUDIO:{narration_key:'cached-audio'},BUILDING_TIMELINE:{timeline_key:'saved-timeline'},LEMO_RENDER:{scenes:[{seg:'one',video_key:'cached-scene',source_key:'saved-original-source',identity:'scene-hash'}]},RENDERING:{final_key:'old-final'},QUALITY_CHECK:{qa_ok:true},UPLOADING_DRIVE:{folder_name:'EP001_existing',video_url:'https://media.example/old.mp4'}};
  const pkg={creative:{selection:{plan:{scenes:[{seg:'one'}]}}}};
  const job=(await query("INSERT INTO jobs(episode_id,kind,status,package,stage_results,result) VALUES($1,'lemo','READY_TO_POST',$2,$3,$4) RETURNING id",[episode,JSON.stringify(pkg),JSON.stringify(stages),JSON.stringify(stages.UPLOADING_DRIVE)])).rows[0].id;
  const app=new Hono();registerCreative(app,pool as any,{guard:async(c,n)=>c.req.header('x-owner')==='yes'?n():c.json({},401),prepare:r=>r});
  const url='/app/api/creative/jobs/'+job+'/repair-captions';
  const req=()=>app.request(url,{method:'POST',headers:{'x-owner':'yes'}});
  assert.equal((await app.request(url,{method:'POST'})).status,401);
  await query("UPDATE episodes SET ui_status='deleted' WHERE id=$1",[episode]);assert.equal((await req()).status,409);
  await query("UPDATE episodes SET ui_status='ready' WHERE id=$1",[episode]);
  await query("UPDATE jobs SET stage_results=stage_results-'LEMO_RENDER' WHERE id=$1",[job]);assert.equal((await req()).status,409);
  await query('UPDATE jobs SET stage_results=$2 WHERE id=$1',[job,JSON.stringify(stages)]);
  const result=await Promise.all([req(),req()]);assert.deepEqual(result.map(r=>r.status).sort(),[200,202]);
  const saved=(await query('SELECT * FROM jobs WHERE id=$1',[job])).rows[0];
  assert.equal(saved.episode_id,episode);assert.equal(saved.status,'NEW');assert.deepEqual(saved.package,pkg);
  assert.deepEqual(saved.stage_results.GENERATING_AUDIO,stages.GENERATING_AUDIO);
  assert.deepEqual(saved.stage_results.LEMO_RENDER,stages.LEMO_RENDER);
  assert.deepEqual(saved.stage_results.CAPTION_REPAIR.previous.UPLOADING_DRIVE,stages.UPLOADING_DRIVE);
  assert.deepEqual(saved.result,stages.UPLOADING_DRIVE,'keep the working video available until the new delivery verifies');
  assert.equal(saved.stage_results.RENDERING,undefined);
  assert.notEqual(saved.stage_results.UPLOADING_DRIVE_partial.folder_name,stages.UPLOADING_DRIVE.folder_name,'new public URL prevents stale CDN/video cache');
  assert.equal((await query('SELECT count(*)::int AS n FROM jobs WHERE episode_id=$1',[episode])).rows[0].n,1);
  assert.equal((await query('SELECT count(*)::int AS n FROM job_events WHERE job_id=$1',[job])).rows[0].n,1);
  assert.equal((await query('SELECT count(*)::int AS n FROM creative_calls WHERE job_id=$1',[job])).rows[0].n,0);
  // A subtitle-only revision must not claim that the title and labels were fixed.
  const captionDone={...stages,RENDERING:{...stages.RENDERING,caption_version:'kanit-portrait-v2'},CAPTION_REPAIR:saved.stage_results.CAPTION_REPAIR};
  await query("UPDATE jobs SET status='READY_TO_POST',stage_results=$2 WHERE id=$1",[job,JSON.stringify(captionDone)]);
  const full=()=>app.request('/app/api/creative/jobs/'+job+'/repair-typography',{method:'POST',headers:{'x-owner':'yes'}});
  const repairs=await Promise.all([full(),full()]);assert.deepEqual(repairs.map(r=>r.status).sort(),[200,202]);
  const textJob=(await query('SELECT * FROM jobs WHERE id=$1',[job])).rows[0];
  assert.equal(textJob.episode_id,episode);assert.deepEqual(textJob.package,pkg);
  assert.equal(textJob.stage_results.TYPOGRAPHY_REPAIR.version,'all-text-kanit-v3');
  assert.deepEqual(textJob.stage_results.TYPOGRAPHY_REPAIR.previous.LEMO_RENDER,stages.LEMO_RENDER);
  assert.deepEqual(textJob.stage_results.TYPOGRAPHY_REPAIR.previous.CAPTION_REPAIR,saved.stage_results.CAPTION_REPAIR);
  assert.equal(textJob.stage_results.LEMO_RENDER,undefined,'all scene text must be rendered again');
  assert.equal(textJob.stage_results.CAPTION_REPAIR,undefined,'the worker must not take the subtitle-only path');
  assert.deepEqual(textJob.stage_results.GENERATING_AUDIO,stages.GENERATING_AUDIO);
  assert.equal((await query('SELECT count(*)::int AS n FROM jobs WHERE episode_id=$1',[episode])).rows[0].n,1);
  assert.equal((await query('SELECT count(*)::int AS n FROM creative_calls WHERE job_id=$1',[job])).rows[0].n,0);
});

// A produced Lemo clip with the owner routes that make a new version of it.
async function producedClip(run:(clip:any)=>Promise<void>,story=fixtures[0],given:Record<string,unknown>={}){
  const env={...process.env};
  try{
    for(const gate of releaseGates().blockers)process.env[gate]='true';
    process.env.LEMO_ENABLED='true';
    const settings=CreativeSettings.parse({engine:'lemo',...given}),selection=chooseStyle(story.creative,settings,story.script);
    const app=new Hono();registerCreative(app,pool as any,{guard:async(_c,n)=>n(),prepare:r=>({title_th:r.topic,script:r.storyboard.script,storyboard:[],sfx:[],sources:[]})});
    const send=async(path:string,body:any,method='POST')=>{const r=await app.request('/app/api/creative/'+path,{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)});return {status:r.status,...await r.json() as any};};
    const estimate=async(id:string)=>await(await app.request('/app/api/creative/'+id+'/estimate')).json() as any;
    const approve=async(id:string)=>{
      const q=await estimate(id),{id:job,error}=await send(id+'/approve',{revision:q.revision,quote_hash:q.quote_hash,confirm:true});
      assert.ok(job,error);
      return {job,creative:(await query('SELECT package FROM jobs WHERE id=$1',[job])).rows[0].package.creative};
    };
    const segs:string[]=story.creative.scenes.map((s:any)=>s.seg);
    const rendered=(job:string,list=segs)=>({LEMO_RENDER:{scenes:list.map(seg=>({seg,source_key:job+seg+'.html',video_key:job+seg+'.mp4'}))}});
    const finish=(job:string,stages:any,status='READY_TO_POST',error:string|null=null)=>query('UPDATE jobs SET status=$2,error=$3,stage_results=$4 WHERE id=$1',[job,status,error,JSON.stringify(stages)]);
    const draft=(await query("INSERT INTO drafts(topic,status,draft,storyboard,creative) VALUES($1,'ready',$2,$3,$4) RETURNING id",[story.topic,JSON.stringify({title_th:story.topic}),JSON.stringify({script:story.script,creative:story.creative}),JSON.stringify({engine:'lemo',settings,selection})])).rows[0].id;
    assert.equal((await send(draft+'/regenerate-scene',{seg:segs[0]})).status,409,'nothing to draw again yet');
    const first=await approve(draft),creativeOf=async(id:string)=>(await query('SELECT creative FROM drafts WHERE id=$1',[id])).rows[0].creative;
    await run({draft,first,segs,send,estimate,approve,rendered,finish,creativeOf,plan:story.creative});
  }finally{for(const key of Object.keys(process.env))if(!(key in env))delete process.env[key];Object.assign(process.env,env);}
}

test('a new version collects what the owner wants different and says which scenes it draws',()=>producedClip(async clip=>{
  const {draft,first,segs,send}=clip,[one,two,three]=segs,redraw=(id:string,body:any)=>send(id+'/regenerate-scene',body);
  const states=async(id:string)=>Object.fromEntries((await clip.estimate(id)).scenes.map((s:any)=>[s.seg,s.state]));
  const all=(state:string)=>Object.fromEntries(segs.map((seg:string)=>[seg,state]));
  await clip.finish(first.job,clip.rendered(first.job));
  for(const bad of [{},{seg:one,note:'ก'.repeat(501)},{seg:one,model:'other'},{seg:'nowhere'},{scenes:[]},{scenes:[{seg:one},{seg:'nowhere'}]},{scenes:[{seg:one,redraw:false}]}])assert.equal((await redraw(draft,bad)).status,422,JSON.stringify(bad));
  assert.equal((await redraw(draft,{seg:one,redraw:false})).status,409);
  const {id,status}=await redraw(draft,{seg:two,note:'  ป้ายชื่อบังหน้าแว่น '});
  assert.equal(status,201);assert.notEqual(id,draft);
  const creative=await clip.creativeOf(id);
  assert.equal(creative.reference_job,first.job);assert.equal(creative.reference_visual_version,2);
  assert.deepEqual(creative.scene_repairs,{[two]:{source_key:first.job+two+'.html',video_key:first.job+two+'.mp4',note:'ป้ายชื่อบังหน้าแว่น'}});
  assert.deepEqual(await states(id),{...all('kept'),[two]:'requested'});
  const quote=await clip.estimate(id);
  assert.equal(quote.scenes.find((s:any)=>s.seg===two).note,'ป้ายชื่อบังหน้าแว่น');
  assert.equal(quote.costs.lines.find((l:any)=>l.category==='coding'&&l.phase==='next').units,2,'two attempts for one scene');
  assert.equal(quote.items.find((i:any)=>i.category==='coding').quantity,segs.length*2,'the signed ceiling stays');
  // Until it is approved, the same version takes more requests and gives them back.
  assert.deepEqual(await redraw(id,{seg:three}),{status:200,id,requires_approval:true});
  assert.deepEqual(await states(id),{...all('kept'),[two]:'requested',[three]:'requested'});
  await redraw(id,{seg:two,redraw:false});
  assert.deepEqual(await states(id),{...all('kept'),[three]:'requested'});
  assert.deepEqual(Object.keys((await clip.creativeOf(id)).scene_repairs),[three]);
  // The page sends every note that is typed together with the scene whose button was pressed.
  const nonce=(await clip.creativeOf(id)).scene_nonces[three];
  await redraw(id,{scenes:segs.filter((seg:string)=>seg!==three).map((seg:string)=>({seg,...(seg===one?{note:' สีจืดไป '}:{})}))});
  assert.deepEqual(await states(id),all('requested'));
  const all_=await clip.creativeOf(id);
  assert.deepEqual([all_.scene_nonces[three],all_.scene_repairs[one].note,all_.scene_repairs[two].note],[nonce,'สีจืดไป',undefined]);
  // Pressed again without words, the open request keeps those it has.
  await redraw(id,{seg:one});
  assert.equal((await clip.creativeOf(id)).scene_repairs[one].note,'สีจืดไป');
  for(const seg of segs)await redraw(id,{seg,redraw:false});
  assert.deepEqual(await states(id),all('kept'));
  assert.equal((await query("SELECT count(*)::int AS n FROM drafts WHERE parent_id=$1",[draft])).rows[0].n,1);
}));

test('a new version of a story in one world draws only what the owner asked for, and its job names the stage',()=>producedClip(async clip=>{
  const {draft,first,segs,send}=clip,two=segs[1];
  assert.equal(first.creative.stage_version,'one-world-v1');
  await clip.finish(first.job,clip.rendered(first.job));
  const {id}=await send(draft+'/regenerate-scene',{seg:two,note:'มือยายเล็กไป'});
  const quote=await clip.estimate(id);
  assert.deepEqual(quote.scenes.map((s:any)=>[s.seg,s.state]),segs.map((seg:string)=>[seg,seg===two?'requested':'kept']));
  assert.equal(quote.costs.lines.find((l:any)=>l.category==='coding'&&l.phase==='next').units,2,'two attempts for one scene');
  const next=await clip.approve(id);
  assert.equal(next.creative.stage_version,'one-world-v1');
  assert.deepEqual(Object.keys(next.creative.scene_repairs),[two],'No other scene is drawn or paid for again');
},JSON.parse(readFileSync(new URL('../../lemo-worker/tests/fixtures/one-world.json',import.meta.url),'utf8')),{story_form:'one_world'}));

test('the job of a new version starts edited scenes from the picture in the clip and drops notes that were already answered',()=>producedClip(async clip=>{
  const {draft,first,segs,send}=clip,[one,two,three]=segs;
  await clip.finish(first.job,clip.rendered(first.job));
  const second=await clip.approve((await send(draft+'/regenerate-scene',{seg:two,note:'ย้ายป้าย'})).id);
  assert.equal(second.creative.scene_repairs[two].note,'ย้ายป้าย');
  // It stopped before its first picture. The next version still shows those of the first one and keeps the open request.
  await clip.finish(second.job,{},'FAILED',`Scene ${three} failed (RuntimeError): fixture`);
  const again=(await send((await query('SELECT id FROM drafts WHERE job_id=$1',[second.job])).rows[0].id+'/regenerate-scene',{seg:three})).id;
  const open=await clip.creativeOf(again);
  assert.equal(open.reference_job,first.job);
  assert.deepEqual([open.scene_repairs[two].note,open.scene_repairs[three]],['ย้ายป้าย',{source_key:first.job+three+'.html',video_key:first.job+three+'.mp4'}]);
  // Now it finishes, and the owner edits the scene that once had a note.
  await clip.finish(second.job,clip.rendered(second.job));
  const id=(await send((await query('SELECT id FROM drafts WHERE job_id=$1',[second.job])).rows[0].id+'/regenerate-scene',{seg:three})).id;
  const plan=structuredClone(clip.plan);plan.scenes[1].composition='มุมสูง เห็นทั้งโต๊ะ';plan.scenes[0].sound.reason='เปลี่ยนแค่เสียงประกอบ';
  assert.equal((await send(id,{settings:{},plan},'PATCH')).status,200);
  assert.deepEqual((await clip.estimate(id)).scenes.map((s:any)=>s.state).slice(0,3),['kept','edited','requested']);
  const third=await clip.approve(id);
  assert.deepEqual(third.creative.scene_repairs,{[two]:{source_key:second.job+two+'.html',video_key:second.job+two+'.mp4',edited:true},
    [three]:{source_key:second.job+three+'.html',video_key:second.job+three+'.mp4'}});
}));

test('a version that stopped hands its open requests to the next one',()=>producedClip(async clip=>{
  const {draft,first,segs,send}=clip,[one,two,three]=segs;
  const seen=(seg:string)=>({source_key:first.job+seg+'.html',video_key:first.job+seg+'.mp4'});
  const states=async(id:string)=>(await clip.estimate(id)).scenes.slice(0,3).map((s:any)=>[s.state,s.note]);
  const compose=async(id:string,...compositions:string[])=>{
    const plan=structuredClone(clip.plan);compositions.forEach((text,i)=>{plan.scenes[i].composition=text||plan.scenes[i].composition;});
    assert.equal((await send(id,{settings:{},plan},'PATCH')).status,200);
  };
  await clip.finish(first.job,clip.rendered(first.job));
  // The second version has a note for one scene and an edit of another. It stops with a picture of neither.
  const open=(await send(draft+'/regenerate-scene',{seg:one,note:'ย้ายป้าย'})).id;
  await compose(open,'','มุมสูง');
  const second=await clip.approve(open),asked=second.creative.scene_repairs;
  assert.deepEqual(asked,{[one]:{...seen(one),note:'ย้ายป้าย'},[two]:{...seen(two),edited:true}});
  await clip.finish(second.job,clip.rendered(second.job,segs.slice(2)),'FAILED','Executor unavailable');
  const next=async(body:any)=>(await send(open+'/regenerate-scene',body)).id;
  // Another scene is asked for. The open ones send the same requests again, because their answers may be paid for already.
  const third=await next({seg:three});
  assert.deepEqual(await states(third),[['unfinished','ย้ายป้าย'],['unfinished',undefined],['requested',undefined]]);
  const {[one]:first_,[two]:second_}=(await clip.approve(third)).creative.scene_repairs;
  assert.deepEqual([first_,second_],[asked[one],asked[two]]);
  // Asked for again, they still start from the picture in the clip, with the newest words of the owner.
  const again=await next({seg:one});await send(again+'/regenerate-scene',{seg:two,note:'เห็นมือชัดขึ้น'});
  const repairs=(await clip.creativeOf(again)).scene_repairs;
  assert.deepEqual([repairs[one],repairs[two]],[{...seen(one),note:'ย้ายป้าย'},{...seen(two),edited:true,note:'เห็นมือชัดขึ้น'}]);
  assert.equal((await clip.creativeOf(await next({seg:one,note:'ป้ายเล็กลง'}))).scene_repairs[one].note,'ป้ายเล็กลง');
  // Edited after the stop, the scene keeps the note nobody has answered.
  const edited=await next({seg:three});await compose(edited,'มุมต่ำ','มุมสูง');
  assert.deepEqual(await states(edited),[['edited','ย้ายป้าย'],['unfinished',undefined],['requested',undefined]]);
  assert.deepEqual((await clip.approve(edited)).creative.scene_repairs[one],{...seen(one),note:'ย้ายป้าย',edited:true});
}));

test('a scene that stopped versions never reached keeps the picture of the version before them',()=>producedClip(async clip=>{
  const {draft,first,segs,send}=clip,[one,two,three]=segs,last=segs.at(-1),rest=segs.slice(2,-1).map(()=>'kept');
  const seen=(seg:string,job=first.job)=>({source_key:job+seg+'.html',video_key:job+seg+'.mp4'});
  const next=async(job:string,body:any)=>(await send((await query('SELECT id FROM drafts WHERE job_id=$1',[job])).rows[0].id+'/regenerate-scene',body)).id;
  const states=async(id:string)=>(await clip.estimate(id)).scenes.map((s:any)=>s.state);
  assert.ok(segs.length>3);
  await clip.finish(first.job,clip.rendered(first.job));
  // Two versions stop one after the other. Neither got to the second scene, which nobody asked for.
  const second=await clip.approve(await next(first.job,{seg:one,note:'ย้ายป้าย'}));
  await clip.finish(second.job,clip.rendered(second.job,segs.slice(2)),'CANCELLED');
  const third=await clip.approve(await next(second.job,{seg:last}));
  assert.deepEqual(third.creative.scene_repairs,{[one]:{...seen(one),note:'ย้ายป้าย'},[last]:seen(last,second.job)});
  await clip.finish(third.job,clip.rendered(third.job,segs.slice(2,-1)),'FAILED','Executor unavailable');
  const id=await next(third.job,{seg:last,note:'สีจืดไป'});
  assert.equal((await clip.creativeOf(id)).reference_job,third.job);
  assert.deepEqual(await states(id),['unfinished','kept',...rest,'requested']);
  // Asked for or edited now, it starts from the picture in the clip.
  await send(id+'/regenerate-scene',{seg:two,note:'เห็นมือชัดขึ้น'});
  assert.deepEqual((await clip.creativeOf(id)).scene_repairs[two],{...seen(two),note:'เห็นมือชัดขึ้น'});
  await send(id+'/regenerate-scene',{seg:two,redraw:false});
  const plan=structuredClone(clip.plan);plan.scenes[1].composition='มุมสูง';
  assert.equal((await send(id,{settings:{},plan},'PATCH')).status,200);
  assert.deepEqual(await states(id),['unfinished','edited',...rest,'requested']);
  assert.deepEqual((await clip.approve(id)).creative.scene_repairs,
    {[one]:{...seen(one),note:'ย้ายป้าย'},[two]:{...seen(two),edited:true},[last]:{...seen(last,second.job),note:'สีจืดไป'}});
}));

test('only the scene named in the error of a stopped clip learns about it, and it continues from its newest code',()=>producedClip(async clip=>{
  const {draft,first,segs,send}=clip,[one,two,three]=segs,error=`Scene ${two} failed (SceneFailed): TypeError: x is null`;
  await clip.finish(first.job,clip.rendered(first.job,[one]),'FAILED',error);
  await query("INSERT INTO assets(job_id,kind,storage_key,meta) VALUES($1,'lemo_source','newest.html',$2)",[first.job,JSON.stringify({seg:two})]);
  const id=(await send(draft+'/regenerate-scene',{seg:two})).id;await send(id+'/regenerate-scene',{seg:three});
  assert.deepEqual((await clip.creativeOf(id)).scene_repairs,{[two]:{error,source_key:'newest.html'},[three]:{}});
  assert.deepEqual((await clip.estimate(id)).scenes.map((s:any)=>s.state).slice(0,3),['kept','requested','requested']);
}));

test('a new version uses the newest text rules, unless a scene of the old clip still waits for a picture',async()=>{
  const redraw=async(version:string|null,{repaired=undefined as string|undefined,finished=true}={})=>{
    let used:any;
    await producedClip(async clip=>{
      const {draft,first,segs,send}=clip;
      assert.equal(first.creative.typography_version,'all-text-kanit-v3','a new clip uses the newest rules');
      await query("UPDATE jobs SET package=jsonb_set(package,'{creative,typography_version}',$2::jsonb) WHERE id=$1",[first.job,JSON.stringify(version)]);
      await clip.finish(first.job,{...clip.rendered(first.job,finished?segs:segs.slice(0,1)),...(repaired?{TYPOGRAPHY_REPAIR:{version:repaired}}:{})});
      used=(await clip.approve((await send(draft+'/regenerate-scene',{seg:segs[0]})).id)).creative.typography_version;
    });
    return used;
  };
  assert.equal(await redraw('all-text-kanit-v2'),'all-text-kanit-v3','its other scenes keep their pictures');
  assert.equal(await redraw('all-text-kanit-v2',{finished:false}),'all-text-kanit-v2','their paid answers were made with these rules');
  assert.equal(await redraw('all-text-kanit-v2',{finished:false,repaired:'all-text-kanit-v3'}),'all-text-kanit-v3');
  assert.equal(await redraw(null,{finished:false}),'all-text-kanit-v3','clips from before the text roles move on');
});

test('reviewing the scene model invalidates the old production quote and leaves the saved story model intact',async()=>{
  const oldFetch=globalThis.fetch,env={...process.env};
  try{
    for(const gate of releaseGates().blockers)process.env[gate]='true';
    Object.assign(process.env,{LEMO_ENABLED:'true',GEMINI_API_KEY:'mock',ANTHROPIC_API_KEY:'mock'});
    globalThis.fetch=async u=>{
      const url=new URL(String(u));
      if(url.pathname==='/health')return Response.json({service:'lemo-worker',scene_provider_keys:{gemini:true,anthropic:true}});
      if(url.hostname==='api.anthropic.com')return Response.json({data:[{id:'claude-sonnet-4-6'}],has_more:false});
      assert.equal(url.hostname,'generativelanguage.googleapis.com');
      return Response.json({models:[{name:'models/gemini-2.5-pro',supportedGenerationMethods:['generateContent']}]});
    };
    const story=fixtures[0],brain={provider:'anthropic',model:'claude-sonnet-4-6',reasoning:'high'};
    const writer={provider:'openai',model:'gpt-6.2-sol',reasoning:'medium'};
    const settings=CreativeSettings.parse({engine:'lemo',brain_mode:'separate',writing_brain:writer,scene_brain:brain}),selection=chooseStyle(story.creative,settings,story.script);
    const id=(await query("INSERT INTO drafts(topic,model,reasoning,status,draft,storyboard,creative) VALUES($1,'gpt-6.2-sol','medium','ready',$2,$3,$4) RETURNING id",[story.topic,JSON.stringify({title_th:story.topic}),JSON.stringify({script:story.script,creative:story.creative}),JSON.stringify({engine:'lemo',settings,selection})])).rows[0].id;
    const app=new Hono();registerCreative(app,pool as any,{guard:async(_c,n)=>n(),prepare:r=>({title_th:r.topic,script:story.script,storyboard:[],sfx:[],sources:[]})});
    const url='/app/api/creative/'+id;
    const estimate=async()=>await (await app.request(url+'/estimate')).json() as any;
    const approve=(q:any)=>app.request(url+'/approve',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({revision:q.revision,quote_hash:q.quote_hash,confirm:true})});
    const original=await estimate();assert.deepEqual(original.scene_brain,brain);
    const patchBrain=(reasoning:string)=>app.request(url,{method:'PATCH',headers:{'content-type':'application/json'},
      body:JSON.stringify({settings:{scene_brain:{...brain,reasoning}}})});
    assert.equal((await patchBrain('xhigh')).status,422);
    assert.equal((await patchBrain('max')).status,200);
    assert.equal((await approve(original)).status,409);
    const maxEstimate=await estimate();
    assert.notEqual(maxEstimate.revision,original.revision);
    const replacement={provider:'gemini',model:'gemini-2.5-pro',reasoning:'auto'};
    const edited=await app.request(url,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({settings:{scene_brain:replacement}})});
    assert.equal(edited.status,200,await edited.text());
    assert.equal((await approve(original)).status,409);
    assert.equal((await approve(maxEstimate)).status,409);
    const updated=await estimate(),production=await approve(updated);assert.equal(production.status,201);
    const job=(await production.json() as any).id;
    const row=(await query('SELECT d.model,d.creative,j.package,a.quote FROM jobs j JOIN drafts d ON d.job_id=j.id JOIN creative_approvals a ON a.job_id=j.id WHERE j.id=$1',[job])).rows[0];
    assert.equal(row.model,'gpt-6.2-sol');assert.equal(row.package.creative.model,'gpt-6.2-sol');
    assert.equal(row.package.creative.visual_version,2);
    assert.equal(row.quote.scene_review.version,1);
    assert.deepEqual(row.package.creative.scene_review,row.quote.scene_review,'the worker compares both before it spends');
    for(const stored of [row.creative.settings.writing_brain,row.package.creative.writing_brain,row.quote.writing_brain])assert.deepEqual(stored,writer);
    for(const stored of [row.creative.settings.scene_brain,row.package.creative.scene_brain,row.quote.scene_brain])assert.deepEqual(stored,replacement);
  }finally{globalThis.fetch=oldFetch;for(const key of Object.keys(process.env))if(!(key in env))delete process.env[key];Object.assign(process.env,env);}
});
