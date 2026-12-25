import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createSceneCatalog,plannerProvider} from './lemo-scene-models.js';
import {estimateCreative,hash} from './creative.js';
import {reserveRates} from './clip-costs.js';

test('authenticated discovery paginates, filters capabilities, refreshes and never submits content',async()=>{
  const paths:string[]=[],env={OPENAI_API_KEY:'mock',GEMINI_API_KEY:'mock',ANTHROPIC_API_KEY:'mock'};
  let unavailable=false,latest='claude-verified-first';
  const catalog=createSceneCatalog(env,async(input,opts)=>{
    const url=new URL(String(input));paths.push(url.pathname);assert.equal(opts?.method,undefined);
    if(unavailable)return new Response(null,{status:503});
    if(url.hostname==='api.openai.com')return Response.json({data:[{id:'gpt-6.2-sol'},{id:'gpt-image'}]});
    if(url.hostname==='api.anthropic.com')return Response.json(url.searchParams.has('after_id')
      ?{data:[{id:latest,capabilities:{structured_outputs:{supported:true},image_input:{supported:true}}}],has_more:false}
      :{data:[{id:'claude-text',capabilities:{structured_outputs:{supported:true},image_input:{supported:false}}}],has_more:true,last_id:'next'});
    return Response.json({models:[{name:'models/gemini-2.5-pro',supportedGenerationMethods:['generateContent']},
      {name:'models/gemini-2.5-flash-tts',supportedGenerationMethods:['generateContent']}]});
  });
  assert.deepEqual((await catalog.read('openai')).models,['gpt-6.2-sol']);
  assert.deepEqual((await catalog.read('gemini')).models,['gemini-2.5-pro']);
  assert.deepEqual((await catalog.read('anthropic')).models,[latest]);
  latest='claude-newly-accessible';await Promise.all([catalog.read('anthropic',true),catalog.read('anthropic',true)]);
  assert.equal(paths.length,6);await catalog.verify({provider:'anthropic',model:latest});
  unavailable=true;const stale=await catalog.read('anthropic',true);assert.deepEqual(stale.models,[latest]);assert.equal(stale.status,'unavailable');
  await assert.rejects(catalog.verify({provider:'anthropic',model:latest}));
  const blank=createSceneCatalog({},()=>{throw Error('unexpected request')});
  for(const provider of ['openai','gemini','anthropic'] as const)assert.equal((await blank.read(provider)).status,'unset');
  const workerUnset=createSceneCatalog(env,()=>{throw Error('unexpected provider request')},async()=>({anthropic:false}));
  assert.equal((await workerUnset.read('anthropic')).status,'unset');assert.equal((await workerUnset.read('openai')).status,'unavailable');
  assert.equal(plannerProvider(env),'openai');assert.equal(plannerProvider({...env,MOTION_LLM_PROVIDER:'anthropic'}),'anthropic');
});

test('scene brain has its own binding and rate even when the story planner stays fixed',()=>{
  const row={model:'gpt-6.2-sol',creative:{engine:'lemo',settings:{max_usd:10,scene_brain:{provider:'anthropic',model:'claude-sonnet-4-6'}}}};
  const pkg={script:[{text:'test'}],sfx:[]};
  const rate={model:'claude-sonnet-4-6',source:'fixture',checked_at:'2026-12-01',usd_per_unit:.25};
  const q=estimateCreative(row,pkg,{coding:rate});
  assert.equal(q.items.find(i=>i.category==='coding')?.estimated_usd,.5);
  const explicit=estimateCreative(row,pkg,{coding:{...rate,unit:'attempt',provider:'anthropic'}});
  assert.equal(explicit.items.find(i=>i.category==='coding')?.estimated_usd,.5);
  for(const change of [{unit:'million_tokens'},{provider:'gemini'}]){
    const mismatched=estimateCreative(row,pkg,{coding:{...rate,...change}});
    assert.equal(mismatched.items.find(i=>i.category==='coding')?.estimated_usd,null);
    assert.ok(mismatched.unknown.includes('coding'));
  }
  const next=estimateCreative({...row,creative:{...row.creative,settings:{...row.creative.settings,scene_brain:{provider:'gemini',model:'gemini-2.5-pro'}}}},pkg);
  assert.notEqual(q.revision,next.revision);assert.notEqual(hash(q),hash(next));assert.equal(row.model,'gpt-6.2-sol');
});

test('the owner signs the scene check, and one setting turns it off',()=>{
  const row=(model:string,engine='lemo')=>({model:'gpt-6.2-sol',creative:{engine,settings:{max_usd:10,scene_brain:{provider:'anthropic',model}}}});
  const quote=(...args:Parameters<typeof row>)=>estimateCreative(row(...args),{script:[{text:'test'},{text:'test'}],sfx:[]}) as any;
  const signed=quote('claude-opus-5-6');
  assert.deepEqual(signed.scene_review,{version:1});
  assert.equal(signed.items.find((i:any)=>i.category==='coding').quantity,4,'the check uses the second attempt that was always priced');
  assert.equal(quote('claude-opus-5-6','classic').scene_review,undefined);
  const before=process.env.LEMO_SCENE_REVIEW;
  try{
    process.env.LEMO_SCENE_REVIEW='off';
    const off=quote('claude-opus-5-6');
    assert.equal(JSON.stringify(off).includes('scene_review'),false);
    assert.deepEqual(off.drawing_rates,signed.drawing_rates,'the stop before the maximum does not depend on the check');
    assert.notEqual(off.revision,signed.revision,'a quote shown with the check cannot be approved without it');
  }finally{if(before===undefined)delete process.env.LEMO_SCENE_REVIEW;else process.env.LEMO_SCENE_REVIEW=before;}
});

test('the owner signs the token prices that let the worker stop drawing before the maximum',()=>{
  const quote=(model:string,engine='lemo')=>estimateCreative({model:'gpt-6.2-sol',creative:{engine,settings:{max_usd:10,scene_brain:{provider:'anthropic',model}}}},{script:[{text:'test'}],sfx:[]}) as any;
  assert.deepEqual(quote('claude-opus-5-6').drawing_rates,reserveRates('claude-opus-5-6'));
  assert.ok(quote('claude-opus-5-6').drawing_rates.output>0);
  assert.equal(quote('claude-not-priced-yet').drawing_rates,null);
  assert.equal(quote('claude-opus-5-6','classic').drawing_rates,undefined);
});

test('a newly listed Gemini family requires its own official image and structured-output capability card',async()=>{
  const available='gemini-4-hydrogen',textOnly='gemini-4-fixture';
  const catalog=createSceneCatalog({GEMINI_API_KEY:'mock'},async(input,opts)=>{
    const u=new URL(String(input));
    if(u.hostname==='generativelanguage.googleapis.com')return Response.json({models:[available,textOnly].map(id=>({name:'models/'+id,supportedGenerationMethods:['generateContent']}))});
    assert.equal(u.hostname,'aistudio.google.com');
    assert.equal(new Headers(opts?.headers).has('x-goog-api-key'),false);
    const id=u.pathname.split('/').pop();
    return new Response('Model code\n* `'+id+'`\n**Inputs** '+(id===available?'Audio, images, video, text, and PDF':'Text')+'\n**Output** Text\n[**Structured outputs**](/docs/structured-output)\n{% badge type="supported" /%}');
  });
  assert.deepEqual((await catalog.read('gemini')).models,[available]);
});

test('one inaccessible Gemini model card does not block verified models or authorize unchecked ones',async()=>{
  const known='gemini-2.5-pro',unchecked='gemini-next';
  let ids=[known,unchecked];
  const catalog=createSceneCatalog({GEMINI_API_KEY:'mock'},async input=>{
    const url=new URL(String(input));
    if(url.hostname==='aistudio.google.com')return new Response(null,{status:503});
    return Response.json({models:ids.map(id=>({name:'models/'+id,supportedGenerationMethods:['generateContent']}))});
  });
  const partial=await catalog.read('gemini');
  assert.equal(partial.status,'ready');assert.equal(partial.partial,true);assert.deepEqual(partial.models,[known]);
  await catalog.verify({provider:'gemini',model:known});
  await assert.rejects(catalog.verify({provider:'gemini',model:unchecked}));
  ids=[unchecked];
  const unavailable=await catalog.read('gemini',true);
  assert.equal(unavailable.status,'unavailable');assert.equal(unavailable.checked_at,partial.checked_at);assert.deepEqual(unavailable.models,[known]);
  await assert.rejects(catalog.verify({provider:'gemini',model:known}));
});

import {drawingDefault,levels} from './lemo-effort.js';
import {CreativeSettings} from './creative.js';

test('linked and separate Lemo effort policies use exact model IDs, provider and workflow',()=>{
  const writing={provider:'openai',model:'gpt-6.3-astra',reasoning:'medium'};
  const linked={engine:'lemo',brain_mode:'linked',writing_brain:writing,scene_brain:{...writing,reasoning:'high'}};
  assert.equal(CreativeSettings.parse(linked).scene_brain?.reasoning,'high');
  assert.throws(()=>CreativeSettings.parse({...linked,scene_brain:{...writing,model:'gpt-6.2-sol'}}));
  assert.throws(()=>CreativeSettings.parse({...linked,writing_brain:{...writing,reasoning:'none'}}));
  const drawing={provider:'gemini',model:'gemini-4-neon',reasoning:'xhigh'};
  assert.doesNotThrow(()=>CreativeSettings.parse({...linked,brain_mode:'separate',scene_brain:drawing}));
  assert.throws(()=>CreativeSettings.parse({...linked,brain_mode:'separate',scene_brain:{...drawing,reasoning:'max'}}));
  assert.deepEqual(levels('gemini','gemini-4-neon','writing'),[]);
  assert.deepEqual(levels('openai','gpt-6.3-astra-preview','drawing'),[]);
  assert.equal(levels('openai','gpt-5.5','writing').includes('max'),false);
  assert.equal(levels('anthropic','claude-sonnet-4-6','drawing').includes('xhigh'),false);
  assert.equal(levels('anthropic','claude-opus-4-7','drawing').includes('max'),true);
  const row={model:writing.model,reasoning:writing.reasoning,creative:{engine:'lemo',settings:linked}};
  const pkg={script:[{text:'test'}],sfx:[]};
  const revision=estimateCreative(row,pkg).revision;
  const legacy={...row,creative:{engine:'lemo',reference_job:'old',settings:{engine:'lemo'}}};
  assert.equal(estimateCreative(legacy,pkg).visual_version,1);
  assert.equal(estimateCreative({...row,creative:{...row.creative,reference_job:'new',reference_visual_version:2}},pkg).visual_version,2);
  assert.ok(levels('anthropic','claude-sonnet-4-6','drawing').includes('auto'));
  assert.ok(levels('gemini','gemini-2.5-flash-lite','drawing').includes('high'));
  writing.reasoning='xhigh';
  assert.notEqual(estimateCreative(row,pkg).revision,revision);
});

test('writing remains available when a worker key is absent and no unverified link is offered',async()=>{
  const list=createSceneCatalog({OPENAI_API_KEY:'mock'},async()=>Response.json({data:[{id:'gpt-6.3-astra'}]}),async()=>({openai:false}));
  const choices=await list.options('openai');
  assert.equal(choices.status,'unset');
  assert.deepEqual(choices.levels,{});
  assert.ok(choices.writing.levels['gpt-6.3-astra'].includes('max'));
  await assert.rejects(list.verify({provider:'openai',model:'gpt-6.3-astra',reasoning:'high'}));
});

test('drawing prefers xhigh across providers without guessing support or promoting to max',async()=>{
  assert.equal(drawingDefault('openai','gpt-6.3-astra'),'xhigh');
  assert.equal(drawingDefault('anthropic','claude-opus-4-7'),'xhigh');
  assert.equal(drawingDefault('anthropic','claude-sonnet-4-6'),'high');
  assert.equal(drawingDefault('gemini','gemini-4-neon'),'xhigh');
  assert.equal(drawingDefault('gemini','gemini-3.1-pro-preview'),'high');
  assert.equal(drawingDefault('gemini','gemini-2.5-pro'),'auto');
  assert.equal(drawingDefault('openai','gpt-6.3-astra-preview'),undefined);
  const catalog=createSceneCatalog({OPENAI_API_KEY:'mock'},async()=>Response.json({data:[{id:'gpt-6.3-astra'}]}));
  assert.equal((await catalog.options('openai')).drawing_defaults['gpt-6.3-astra'],'xhigh');
});
