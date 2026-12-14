import {FALLBACK_MODELS} from './openai-models.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Hono} from 'hono';
process.env.MOTION_LLM_PROVIDER='openai';
process.env.OPENAI_API_KEY='mock-key';
const {registerStudio}=await import('../tests/studio-fixture.js');

test('general mode and source text persist with Sol and survive rewrite; old clients retain name-series',async t=>{
  const id='10000000-0000-0000-0000-000000000020';
  const source='บทความและแหล่งต้นทางสำหรับเล่าเรื่อง '.repeat(80).trim();
  const inserts:{sql:string,args:any[]}[]=[];
  const row={id,status:'ready',topic:'รูทีนตอนเช้า',note:null,story_mode:'general',source_text:source,model:'gpt-6.1-sol',reasoning:'medium',characters:[],style:'classic',music_mode:'default',trend_context:{suggestion_id:'test-preserved',trend_ids:['source-preserved'],sources:[]}};
  const pool={query:async(sql:string,args:any[]=[])=>{
    if(sql.startsWith('UPDATE drafts SET log'))return {rows:[],rowCount:1};
    if(sql.startsWith('SELECT count(*)'))return {rows:[{n:0}]};
    if(sql.startsWith('SELECT * FROM drafts WHERE id='))return {rows:[row]};
    if(sql.startsWith('INSERT INTO drafts')||sql.startsWith('WITH rewrite_source')){inserts.push({sql,args});return {rows:[{id}]};}
    return {rows:[],rowCount:0};
  }};
  const nativeTimeout=globalThis.setTimeout;
  globalThis.setTimeout=((cb:any,ms?:number,...args:any[])=>nativeTimeout(ms===8000?()=>{}:cb,ms===8000?0:ms,...args)) as typeof setTimeout;
  const app=new Hono();
  try{
    registerStudio(app,pool as any,{models:async()=>({ids:[...FALLBACK_MODELS,'gpt-7.1-nova'],source:'openai',checked_at:'2026-11-20T00:00:00Z'}),guard:async(_c,next)=>next(),createJob:async()=>({status:200,body:{}}),estimateCredits:()=>100,validate:()=>[],researchFreshness:()=>[]});
    // Configuration gate depends on runtime keys; set before the module import in this process if no key is available.
    process.env.OPENAI_API_KEY ||= 'mock-key';process.env.FIRECRAWL_API_KEY ||= 'mock-firecrawl';process.env.ANTHROPIC_API_KEY ||= 'mock-key';
    const res=await app.request('/app/api/studio/drafts',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({topic:row.topic,story_mode:'general',source_text:source,model:row.model,characters:[]})});
    assert.equal(res.status,201,await res.text());
    assert.equal(inserts[0].args[3],'gpt-6.1-sol');assert.equal(inserts[0].args[8],'general');assert.equal(inserts[0].args[9],source);assert.equal(inserts[0].args[5],'[]');
    const rewrite=await app.request(`/app/api/studio/drafts/${id}/rewrite`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({note:'อธิบายด้วยกราฟิก ไม่ใช้คน'})});
    assert.equal(rewrite.status,201);assert.equal(inserts[1].args[11],'general');assert.equal(inserts[1].args[12],source);assert.equal(inserts[1].args[4],'gpt-6.1-sol');assert.equal(inserts[1].args[13],row.id,'rewrites inherit the Research Job inside the INSERT, before becoming visible to the pump');
    assert.deepEqual(JSON.parse(inserts[1].args[23]),row.trend_context,'rewrite preserves selected evidence atomically with the new draft');
    await app.request('/app/api/studio/drafts',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({topic:'คนชื่อเบลในประเทศไทยมีกี่คน'})});
    assert.equal(inserts[2].args[8],'name_story');
    assert.equal(inserts[2].args[3],'gpt-6.2-sol');assert.equal(inserts[2].args[4],'high');
    const status=await (await app.request('/app/api/studio/status')).json();
    assert.equal(status.model,'gpt-6.2-sol');assert.equal(status.reasoning,'high');
    assert.ok(status.models.some((m:any)=>m.id==='gpt-7.1-nova' && m.label==='GPT-7.1 Nova'));
    const create=(model:string)=>app.request('/app/api/studio/drafts',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({topic:row.topic,model})});
    assert.equal((await create('gpt-7.1-nova')).status,201);assert.equal(inserts[3].args[3],'gpt-7.1-nova');
    assert.equal((await create('gpt-image-2')).status,422);assert.equal(inserts.length,4);

    const {sceneCatalog}=await import('./lemo-scene-models.js');
    const previous=process.env.LEMO_DEVELOPMENT;
    process.env.LEMO_DEVELOPMENT='true';
    t.after(()=>{if(previous===undefined)delete process.env.LEMO_DEVELOPMENT;else process.env.LEMO_DEVELOPMENT=previous;});
    t.mock.method(sceneCatalog,'verifyWriting',async()=>{});
    t.mock.method(sceneCatalog,'verify',async()=>{});
    const writer={provider:'openai',model:'gpt-6.3-astra',reasoning:'medium'};
    const linked={engine:'lemo',brain_mode:'linked',writing_brain:writer,scene_brain:{...writer,reasoning:'max'}};
    const post=(path:string,data:object)=>app.request('/app/api/studio/drafts'+path,{method:'POST',
      headers:{'content-type':'application/json'},body:JSON.stringify(data)});
    assert.equal((await post('',{topic:row.topic,creative:linked,reasoning:'high'})).status,422);
    const paired=await post('',{topic:row.topic,creative:linked});
    assert.equal(paired.status,201,await paired.text());
    const saved=JSON.parse(inserts[4].args[18]);
    assert.deepEqual(inserts[4].args.slice(3,5),['gpt-6.3-astra','medium']);
    assert.deepEqual(saved.settings.writing_brain,writer);
    assert.deepEqual(saved.settings.scene_brain,linked.scene_brain);
    Object.assign(row,{creative:saved,model:writer.model,reasoning:writer.reasoning});
    const separate={...linked,brain_mode:'separate',writing_brain:{...writer,reasoning:'high'},
      scene_brain:{provider:'gemini',model:'gemini-4-neon',reasoning:'xhigh'}};
    const child=await post('/'+id+'/rewrite',{creative:separate});
    assert.equal(child.status,201,await child.text());
    assert.deepEqual(inserts[5].args.slice(4,6),['gpt-6.3-astra','high']);
    const rewritten=JSON.parse(inserts[5].args[22]);
    assert.deepEqual(rewritten.settings.scene_brain,separate.scene_brain);
    assert.deepEqual(rewritten.settings.writing_brain,separate.writing_brain);
    const classic=await post('',{topic:row.topic,creative:{engine:'classic'},model:'gpt-6.2-sol',reasoning:'low'});
    assert.equal(classic.status,201,await classic.text());
    const args=inserts.at(-1)!.args;
    assert.equal(args[4],'low');
    assert.equal(JSON.parse(args[18]).drawing_reasoning,'xhigh');
    assert.equal(status.models.find((m:any)=>m.id==='gpt-6.2-sol').drawing_default,'xhigh');
    assert.equal(status.models.find((m:any)=>m.id==='gpt-7.1-nova').drawing_default,undefined);
    const implicit=await post('',{topic:row.topic,creative:{...linked,scene_brain:{provider:'openai',model:writer.model}}});
    assert.equal(implicit.status,201,await implicit.text());
    assert.equal(JSON.parse(inserts.at(-1)!.args[18]).settings.scene_brain.reasoning,'xhigh');
    assert.equal(inserts.at(-1)!.args[4],'medium');
    const classicLevels=status.models.find((m:any)=>m.id==='gpt-6.2-sol').drawing_levels;
    assert.deepEqual(classicLevels,['low','medium','high','xhigh','max']);
    const createClassic=(drawing_reasoning:unknown,model='gpt-6.2-sol')=>post('',{
      topic:row.topic,creative:{engine:'classic'},model,reasoning:'low',drawing_reasoning});
    for(const level of classicLevels){
      const result=await createClassic(level);
      assert.equal(result.status,201,await result.text());
      assert.equal(inserts.at(-1)!.args[4],'low');
      assert.equal(JSON.parse(inserts.at(-1)!.args[18]).drawing_reasoning,level);
    }
    const chosen=JSON.parse(inserts.at(-1)!.args[18]);
    Object.assign(row,{creative:chosen,model:'gpt-6.2-sol',reasoning:'low'});
    const again=await post('/'+id+'/rewrite',{note:'ปรับภาพ'});
    assert.equal(again.status,201,await again.text());
    assert.equal(JSON.parse(inserts.at(-1)!.args[22]).drawing_reasoning,'max');
    assert.equal(inserts.at(-1)!.args[5],'low');
    const count=inserts.length;
    for(const bad of ['auto','none','MAX',null,{},42])assert.equal((await createClassic(bad)).status,422);
    assert.equal((await createClassic('max','gpt-7.1-nova')).status,422);
    assert.equal((await post('/'+id+'/rewrite',{drawing_reasoning:'unknown'})).status,422);
    assert.equal((await post('',{topic:row.topic,creative:linked,drawing_reasoning:'max'})).status,422);
    assert.equal(inserts.length,count);
  }finally{globalThis.setTimeout=nativeTimeout;}
});
