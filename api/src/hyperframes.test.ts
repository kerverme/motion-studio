import {test} from 'node:test';
import assert from 'node:assert/strict';
import {checkRenderer,hfFlags,hfQuote,hfReceipt,HF_VERSION,HF_INSTRUCTION} from './hyperframes.js';
import {CreativeSettings,creativePrompt,estimateCreative,hash} from './creative.js';
import {sampleRow} from '../tests/parallax-sample.js';
import {makeBoard} from './parallax-board.js';
import {quoteFor} from './parallax-quote.js';
import {completedCosts,quoteCosts} from './clip-costs.js';

const rate={source:'fixture',version:HF_VERSION,usd_per_shot:.01,checked_at:'2025-01-01',valid_until:'2099-01-01'};
test('Legacy remains the default, no hidden mode or external effect input',()=>{
  assert.deepEqual(hfFlags({}),{classic:false,lemo:false,parallax:false,version:'0.10.45'});
  assert.equal(hfFlags({HF_LEMO_ENABLED:'1'}).lemo,false);
  assert.throws(()=>checkRenderer('classic','native'));
  assert.throws(()=>checkRenderer('lemo','hybrid',60));
  assert.throws(()=>CreativeSettings.parse({hf_mode:'auto'}));
  assert.throws(()=>CreativeSettings.parse({hyperframes:{effect:'https://invalid'}}));
  assert.equal(creativePrompt(CreativeSettings.parse({})).includes(HF_INSTRUCTION),false);
  assert.ok(creativePrompt(CreativeSettings.parse({hf_mode:'hybrid'})).includes(HF_INSTRUCTION));
});
test('Parallax creative cue binds one exact shot, version, compute and price without changing paid keys',t=>{
  const env={...process.env};
  t.after(()=>{for(const k of Object.keys(process.env))if(!(k in env))delete process.env[k];Object.assign(process.env,env);});
  process.env.HF_PARALLAX_ENABLED='true';
  process.env.HF_ESTIMATES_JSON=JSON.stringify({parallax:rate});
  const row:any=sampleRow(),board=makeBoard(row);
  const caps={images:{'1K':.3,'2K':.33},painting:{openai:{'gpt-6.3-astra':{xhigh:.09}}},
    narration:{eleven_v4:.0001},music:{music_v1:.001},sfx:{eleven_text_to_sound_v3:.001}};
  const baseline=quoteFor(row,board,[],'',caps);
  row.creative.settings.hf_mode='hybrid';
  const cue={seg:board.scenes[2].source_id,effect:'data',reason:'ไล่สายตาไปที่รายละเอียดของภาพ'};
  row.creative.selection.plan.accent=cue;
  const hybrid=quoteFor(row,board,[],'',caps);
  assert.equal(hybrid.quote.available,true);
  assert.deepEqual(hybrid.plan,baseline.plan);
  assert.equal(hybrid.quote.hyperframes?.effect,'data');
  assert.deepEqual(hybrid.quote.hyperframes?.segments,[board.scenes[2].id]);
  assert.notEqual(hybrid.revision,baseline.revision);
  assert.equal(hybrid.quote.allocations.compute,.01);
  assert.ok(Math.abs(hybrid.quote.estimated_usd!-baseline.quote.estimated_usd!-.01)<1e-7);
  assert.equal(quoteCosts(row,hybrid.quote).lines.find(x=>x.category==='hf')?.usd,.01);
  assert.equal(quoteFor(row,{...board,settings:{...board.settings,fps:60}},[],'',caps).quote.available,false);
  const history=Object.values(hybrid.plan).map((p,i)=>({id:String(i),call_key:p.key,status:'complete',actual_usd:null,reserved_usd:String(p.cap),has_result:true}));
  assert.equal(quoteFor(row,board,history,'',caps).quote.estimated_usd,.01);
  process.env.HF_ESTIMATES_JSON=JSON.stringify({parallax:{...rate,usd_per_shot:.014}});
  assert.notEqual(quoteFor(row,board,[],'',caps).revision,hybrid.revision);
  for(const bad of [{valid_until:'2020-01-01'},{source:''},{usd_per_shot:0},{version:'latest'},{checked_at:'2100-01-01'}]){
    process.env.HF_ESTIMATES_JSON=JSON.stringify({parallax:{...rate,...bad}});
    assert.equal(quoteFor(row,board,[],'',caps).quote.available,false);
  }
});
test('Do not count an enhanced pass twice or substitute a ceiling for verified spend',()=>{
  process.env.HF_CLASSIC_ENABLED='true';
  process.env.HF_ESTIMATES_JSON=JSON.stringify({classic:rate});
  const row:any={creative:{settings:{hf_mode:'hybrid',max_usd:1},engine:'classic',selection:{plan:{scenes:[{seg:'intro'}]}}}};
  const pkg={script:[{text:'เสียง'}],sfx:[]};
  const q=estimateCreative(row,pkg,{compute:{model:'classic',usd_per_unit:.04,source:'fixture',checked_at:rate.checked_at}});
  assert.equal(q.items.find(i=>i.category==='compute')?.estimated_usd,.05);
  assert.deepEqual(quoteCosts(row,q).lines.filter(l=>['compute','hf'].includes(l.category)).map(l=>l.usd),[.04,.01]);
  const context={hyperframes:q.hyperframes,hf_estimate:.01,engine:'classic',calls:[]};
  assert.equal(completedCosts(context).lines.find(l=>l.category==='hf')?.usd,.01);
  const paid={category:'compute',call_key:'classic-render-v1',status:'reconciled',model:'classic',actual_usd:'0.045'};
  const receipt=completedCosts({...context,calls:[paid]});
  assert.equal(receipt.actual_usd,.045);assert.equal(receipt.usd,.045);
  assert.ok(!receipt.lines.some(l=>l.category==='hf'));
  assert.equal(hfReceipt(q,[],'FAILED')?.known_usd,null);
  assert.equal(hfReceipt(q,[{...paid,repair_id:'r'}],'READY_TO_POST')?.repair_usd,.045);
  assert.equal(hfReceipt(q,[{...paid,actual_usd:null,repair_id:'r'}],'FAILED')?.repair_usd,null);
  assert.equal(hash(q.hyperframes),hash(hfQuote(row).hyperframes));
});

test('Approved edit pins the exact capture template, duration and player with no client source code',async()=>{
  const {readFile}=await import('node:fs/promises');
  const {createHash}=await import('node:crypto');
  const base=new URL('../../worker/hyperframes/',import.meta.url);
  const lock=JSON.parse(await readFile(new URL('runtime.lock.json',base),'utf8'));
  const template=createHash('sha256').update(await readFile(new URL('capture.cjs',base))).digest('hex');
  const row:any=sampleRow();row.creative.settings.hf_mode='hybrid';
  const plan=hfQuote(row,makeBoard(row)).hyperframes!;
  assert.equal(plan.version,lock.version);
  assert.equal(plan.edit.template,template);
  assert.equal(plan.edit.runtime,lock.sha256);
  assert.deepEqual(plan.edit.format,[1080,1920,30]);
  assert.equal(plan.edit.max_frames,45);
  assert.equal(plan.edit.scene,plan.segments[0]);
  assert.equal(plan.edit.audio,'reuse-mix');
  assert.equal(plan.edit.source,'verified-local-mp4');
});
