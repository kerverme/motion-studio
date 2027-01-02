import test from 'node:test';
import assert from 'node:assert/strict';
import {quoteCosts,completedCosts,reservedCost} from './clip-costs.js';
import {IMAGE_MODEL} from './parallax-quote.js';
const planner={model:'gpt-6.3-astra',usage:{input_tokens:1000,output_tokens:500,cache_read_input_tokens:1000,web_searches:2}};
const call={category:'images',model:IMAGE_MODEL,call_key:'main:s01:abc',status:'complete',actual_usd:null,usage:{outputs:1,resolution:'1K'}};

test('Approval estimate separates previous spend, new image outputs, LLM, voices, SFX, music and unpriced work from caps',()=>{
  const report=quoteCosts(planner,{resolution:'1K',max_usd:999,estimated_usd:99,items:[
    {category:'main',model:IMAGE_MODEL,units:12,usd:17},
    {category:'layers',model:IMAGE_MODEL,units:51,usd:74,reused:7},
    {category:'painting',model:'gpt-6.3-astra',units:12,usd:2},
    {category:'narration',model:'eleven_v4',units:754},
    {category:'sfx',model:'eleven_text_to_sound_v3',units:16},
    {category:'ambience',model:'eleven_text_to_sound_v3',units:5},
    {category:'music',model:'music_v1',units:60}
  ]},[{...call,actual_usd:'0.12'}]);
  assert.equal(report.usd_to_thb,34);
  assert.equal(report.actual_usd,.12);
  assert.equal(report.recorded_usd,.1684);
  assert.equal(report.next_usd,2.36912);
  assert.equal(report.usd,2.53752);
  assert.equal(report.partial,true);
  assert.equal(report.lines.find(l=>l.category==='layers')?.usd,1.7136);
  assert.equal(report.lines.find(l=>l.category==='painting')?.usd,null);
  assert.equal(report.lines.find(l=>l.category==='compute')?.usd,null);
});
test('Classic split pricing conserves totals and leaves old aggregate usage intact',()=>{
  const row={...planner,creative:{engine:'classic'}};
  const quote={items:[{category:'narration',quantity:20,model:'eleven_v4',estimated_usd:.001},
    {category:'compute',quantity:1,estimated_usd:null}]};
  const legacy=quoteCosts(row,quote);
  const split=quoteCosts({...row,usage:{...planner.usage,drawing_usage:{input_tokens:800,output_tokens:400}}},quote);
  assert.equal(split.lines.find(l=>l.category==='drawing')?.usd,.0224);
  assert.equal(legacy.lines.find(l=>l.category==='classic')?.usd,.0284);
  assert.equal(legacy.usd,split.usd);
  assert.equal(split.next_usd,.001);
});
test('A refused request costs nothing in the list, but only a receipt counts as confirmed',()=>{
  const voice={category:'narration',model:'eleven_v4',call_key:'a'.repeat(64),status:'complete',actual_usd:null,chars:100};
  const refused={...voice,call_key:voice.call_key+':refused:1',status:'reconciled',actual_usd:'0',chars:null};
  const report=completedCosts({calls:[voice,refused,refused]});
  assert.deepEqual(report.lines.filter(l=>l.category==='narration').map(({usd,basis,units,note})=>({usd,basis,units,note})),
    [{usd:.008,basis:'estimate',units:100,note:''},{usd:0,basis:'estimate',units:2,note:'ผู้ให้บริการไม่รับคำขอนี้'}]);
  assert.deepEqual([report.usd,report.actual_usd],[.008,null]);
});
test('Provider receipts override estimates including zero, and raw cached tokens are counted only once',()=>{
  const report=completedCosts({...planner,engine:'lemo',calls:[
    {...call,actual_usd:'0.00'}, {...call,call_key:'pack:s02',usage:{outputs:4,resolution:'2K',total_input_tokens:1000,total_thought_tokens:100}},
    {...call,category:'coding',model:planner.model,usage:{input_tokens:1000,input_tokens_details:{cached_tokens:200},output_tokens:300}},
    {...call,category:'narration',model:'eleven_v4',usage:{units:200}},
    {...call,category:'compute',model:'cpu',actual_usd:'0.04'}
  ]});
  assert.equal(report.lines.find(l=>l.category==='main')?.usd,0);
  assert.equal(report.lines.find(l=>l.category==='coding')?.usd,.01848);
  assert.equal(report.lines.find(l=>l.category==='layers')?.usd,.20385);
  assert.equal(report.actual_usd,.04);
  assert.equal(report.usd,.32673);
  assert.equal(report.partial,false);
});
test('A beginning that Claude keeps for an hour costs twice the plain input, in the list and for the limit of a repair',()=>{
  const usage={input_tokens:1000,cache_creation_input_tokens:30000,cache_creation:{ephemeral_1h_input_tokens:30000,ephemeral_5m_input_tokens:0},cache_read_input_tokens:0,output_tokens:1000};
  const report=completedCosts({calls:[{...call,category:'coding',model:'claude-opus-5-6',usage}]});
  assert.equal(report.lines.find(l=>l.category==='coding')?.usd,(1000*4+30000*8+1000*20)/1e6);
  assert.equal(reservedCost({input:5,output:20},usage),(1000*5+30000*8+1000*20)/1e6);
});
test('Missing or unsupported pricing is never interpreted as free or as reserved USD',()=>{
  const unknown=completedCosts({model:'unknown',usage:{input_tokens:200},calls:[{...call,status:'uncertain',reserved_usd:50}]});
  assert.ok(unknown.partial);
  assert.equal(unknown.usd,null);
  assert.equal(unknown.actual_usd,null);
  assert.equal(unknown.estimated_usd,null);
  assert.equal(completedCosts({used_credits:502}).usd,null);
  const partial=completedCosts({calls:[{...call,actual_usd:0}]});
  assert.equal(partial.usd,0);
  assert.equal(partial.partial,true);
});
