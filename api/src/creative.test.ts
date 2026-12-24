import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {Hono} from 'hono';
import {CreativeSettings,CreativePlanToolSchema,creativeSourceEvidence,chooseStyle,estimateCreative,hash,releaseGates,creativePrompt,lemoStyles} from './creative.js';
import {registerCreative} from './creative-routes.js';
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

test('a redrawn scene keeps the text rules of its clip, so its other scenes are not requested again',async()=>{
  const env={...process.env};
  try{
    for(const gate of releaseGates().blockers)process.env[gate]='true';
    process.env.LEMO_ENABLED='true';
    const story=fixtures[0],settings=CreativeSettings.parse({engine:'lemo'}),selection=chooseStyle(story.creative,settings,story.script);
    const app=new Hono();registerCreative(app,pool as any,{guard:async(_c,n)=>n(),prepare:r=>({title_th:r.topic,script:story.script,storyboard:[],sfx:[],sources:[]})});
    const post=async(path:string,body:any)=>(await app.request('/app/api/creative/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})).json() as any;
    const approve=async(id:string)=>{
      const q=await(await app.request('/app/api/creative/'+id+'/estimate')).json() as any;
      const {id:job}=await post(id+'/approve',{revision:q.revision,quote_hash:q.quote_hash,confirm:true});
      return {job,version:(await query('SELECT package FROM jobs WHERE id=$1',[job])).rows[0].package.creative.typography_version};
    };
    const redraw=async(version:string|null,repaired?:string)=>{
      const draft=(await query("INSERT INTO drafts(topic,status,draft,storyboard,creative) VALUES($1,'ready',$2,$3,$4) RETURNING id",[story.topic,JSON.stringify({title_th:story.topic}),JSON.stringify({script:story.script,creative:story.creative}),JSON.stringify({engine:'lemo',settings,selection})])).rows[0].id;
      const first=await approve(draft);assert.equal(first.version,'all-text-kanit-v3','a new clip uses the newest rules');
      await query("UPDATE jobs SET status='READY_TO_POST',package=jsonb_set(package,'{creative,typography_version}',$2::jsonb),stage_results=$3 WHERE id=$1",
        [first.job,JSON.stringify(version),JSON.stringify(repaired?{TYPOGRAPHY_REPAIR:{version:repaired}}:{})]);
      return (await approve((await post(draft+'/regenerate-scene',{seg:story.creative.scenes[0].seg})).id)).version;
    };
    assert.equal(await redraw('all-text-kanit-v2'),'all-text-kanit-v2');
    assert.equal(await redraw('all-text-kanit-v2','all-text-kanit-v3'),'all-text-kanit-v3','its text was already rendered again with the new rules');
    assert.equal(await redraw('all-text-kanit-v3'),'all-text-kanit-v3');
    assert.equal(await redraw(null),'all-text-kanit-v3','clips from before the text roles move on');
  }finally{for(const key of Object.keys(process.env))if(!(key in env))delete process.env[key];Object.assign(process.env,env);}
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
