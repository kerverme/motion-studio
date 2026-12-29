import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {MAX_SCENES,MAX_SOUNDS,chosenSeconds,clipCharacters,clipLength,clipSeconds,fitPrompt,lengthNotice,lengthOptions,lengthProblem,lengthStop,scriptFeedback,outputLimit,parseClipLength,spoken} from './clip-length.js';
import {CreativePlan,CreativePlanToolSchema} from './creative.js';
import {Storyboard,reviseStoryboard} from './storyboard.js';
import {Artwork} from './art-batches.js';
import {OUTPUT_LIMITS} from './planner-providers.js';
import {storyProblems} from './story-gate.js';
import {board as storyboard} from '../tests/clip-length-board.js';

process.env.MOTION_LLM_PROVIDER='openai';
process.env.OPENAI_API_KEY='mock-only';
const {Draft,buildPackage,checkDraft,plannerAdapters,previewPolls,systemPrompt}=await import('./studio.js');

const LENGTHS=[30,60,90,120,180],CHOSEN=LENGTHS.filter(s=>s!==60);
const words=(n:number)=>'ก'.repeat(n);
const script=(count:number,chars:number)=>Array.from({length:count},(_,i)=>({id:'s'+(i+1),text:words(chars),
  beat:(!i?'hook':i===count-1?'cta':i===count-2?'payoff':i%2?'info':'rehook') as 'hook'|'rehook'|'info'|'payoff'|'cta'}));
const shots=(lines:{id:string}[])=>lines.map(s=>({seg:s.id,visual:'Light moves over the surface of the water.',camera:'Wide shot',action:'The reflection moves.',characters:[]}));
const board=(count:number,chars=60)=>{const lines=script(count,chars);return {story_mode:'general' as const,script:lines,shots:shots(lines),character_notes:'A quiet scene with no characters.'};};
const code='def draw(c,t,p):\n  c.grad("sky","cream")\n  c.rect(0,1200,1080,720,"cream")';

test('the owner can choose five lengths; nothing chosen is one minute, and anything else is refused in Thai',()=>{
  for(const seconds of LENGTHS)assert.equal(parseClipLength(seconds),seconds);
  assert.equal(parseClipLength(undefined),60);assert.equal(parseClipLength(null),60);
  for(const wrong of [45,0,-60,600,'60','',true,[60],{},NaN])assert.throws(()=>parseClipLength(wrong),/^Error: เลือกความยาวคลิปได้เฉพาะ 30 วินาที · 1 นาที · 1 นาทีครึ่ง · 2 นาที · 3 นาที$/);
  // A stored value that no version knows is a one-minute draft, not a crash.
  for(const stored of [undefined,null,0,75,'180'])assert.equal(clipLength(stored).seconds,60);
  assert.deepEqual(LENGTHS.map(chosenSeconds),[30,undefined,90,120,180]);
});

test('three minutes stay below the limit of Shorts even with the slowest voice measured so far',()=>{
  for(const seconds of CHOSEN){
    const l=clipLength(seconds),[low,high]=l.aim;
    assert.ok(l.hard[0]<low&&high<l.hard[1],seconds+' s: drawing starts for scripts a little outside of the range');
    assert.ok(low<seconds&&high>seconds*.9,seconds+' s');
    assert.ok(l.scenes[1]<=l.max_scenes&&l.max_scenes<=MAX_SCENES&&l.sounds[1]<=l.max_sounds&&l.max_sounds<=MAX_SOUNDS);
  }
  assert.ok(clipCharacters(clipLength(180).hard[1],'classic')/10.58+1.8<180);
});

test('a script is measured in characters without spaces, with the pace of its engine',()=>{
  const lines=[{text:words(560)+'  '+words(5)},{text:' '+words(565)}];
  assert.equal(clipSeconds(lines,'classic').toFixed(1),'101.8');assert.equal(clipSeconds(lines,'lemo').toFixed(1),'107.6');
  assert.equal(spoken(101.8),'1 นาที 42 วินาที');assert.equal(spoken(120),'2 นาที');assert.equal(spoken(29.6),'30 วินาที');
});

test('no message names a length inside the range that it calls missed',()=>{
  // The limits are counted in tens of characters and named in whole seconds: a script a few characters away has the right length.
  for(const engine of ['classic','lemo'] as const)for(const length of CHOSEN.map(clipLength)){
    const missed:number[]=[];
    for(let n=1;n<2300;n++){
      const script=[{text:words(n)}],seconds=Math.round(clipSeconds(script,engine)),inside=seconds>=length.aim[0]&&seconds<=length.aim[1];
      assert.equal(!lengthProblem(length,script,engine),inside,`${engine} ${length.seconds}: ${n} characters, ${seconds} seconds`);
      assert.equal(!lengthNotice(length,script,engine),inside);
      if(!inside)missed.push(n);
    }
    // The numbers in the message are still the ones of the instructions.
    const [low,high]=length.aim.map(s=>clipCharacters(s,engine));
    assert.ok(missed.every(n=>n<low||n>high));
  }
});

test('a script outside the chosen length names the exact number of characters to change',()=>{
  const two=clipLength(120);
  assert.deepEqual([clipCharacters(105,'classic'),clipCharacters(128,'classic')],[1170,1430]);
  for(const chars of [1170,1300,1430])assert.equal(lengthProblem(two,[{text:words(chars)}],'classic'),null);
  const short=lengthProblem(two,[{text:words(1000)}],'classic')!;
  assert.equal(short.en,'clip length: the narration has 1000 characters without spaces and runs about 90 seconds; the owner chose about 120 seconds, which is 1170–1430 characters, so add 170–430 characters');
  assert.equal(short.th,'บทยาวราว 1 นาที 30 วินาที แต่เลือกความยาวคลิปไว้ 2 นาที (จบราว 1:45–2:08 นาที)');
  assert.deepEqual([short.short,short.hard],[true,false]);
  const long=lengthProblem(two,[{text:words(1700)}],'classic')!;
  assert.match(long.en,/so remove 270–530 characters$/);assert.deepEqual([long.short,long.hard],[false,true]);
  assert.equal(lengthProblem(two,[{text:words(960)}],'classic')!.hard,true);
  // Lemo has no script that is refused for its length: the owner decides on the review page before anything is drawn.
  assert.equal(lengthProblem(two,[{text:words(300)}],'lemo')!.hard,false);
  // One minute keeps the limits it always had.
  for(const chars of [40,300,5000])for(const engine of ['classic','lemo'] as const)assert.equal(lengthProblem(clipLength(60),[{text:words(chars)}],engine),null);
  assert.match(scriptFeedback([short]),/working copy.*Nothing is drawn.*add 170–430.*Never pad.*revise_story.*plan_story/s);
  assert.match(scriptFeedback([long]),/remove 270–530.*Drop the weakest point.*revise_story.*plan_story/s);
  assert.doesNotMatch(scriptFeedback([long]),/Never pad/);
  assert.match(lengthStop(two,[{text:words(600)}]),/^หยุดก่อนวาดภาพ: บทยังยาวราว 55 วินาที ไม่ถึงความยาวที่เลือกไว้ 2 นาที \(จบราว 1:45–2:08 นาที\) · .*ยังไม่ได้เริ่มวาดภาพ · กด “ลองใหม่” .*สั่งเขียนใหม่ด้วยความยาวอื่น$/);
  assert.match(lengthStop(two,[{text:words(1700)}]),/^หยุดก่อนวาดภาพ: บทยังยาวราว 2 นาที 32 วินาที เกินความยาวที่เลือกไว้ 2 นาที /);
});

const actives={classic:{fc:false,ws:true,creative:true},legacy:{fc:false,ws:true},lemo:{fc:false,ws:true,creative:true,lemo:true}} as const;
const versions=[[0,0],[1,0],[1,1]] as const;
test('the instructions name one length only: the chosen one, or the old one word for word',()=>{
  const old=/45–75|450–1000|6–8|8–12/;
  for(const [name,active] of Object.entries(actives))for(const mode of ['general','name_story'] as const)for(const [direction,visual] of versions){
    const base=systemPrompt(active,mode,direction,visual);
    assert.match(base,/45–75/);assert.match(base,/450–1000 Thai characters\./);assert.doesNotMatch(base,/Clip length: the owner chose/);
    assert.equal(systemPrompt({...active,target_seconds:60},mode,direction,visual),base);
    for(const seconds of CHOSEN){
      const engine=name==='lemo'?'lemo':'classic',l=clipLength(seconds),text=systemPrompt({...active,target_seconds:seconds},mode,direction,visual);
      const [rules]=text.split('## Clip length: the owner chose').slice(1);
      assert.doesNotMatch(seconds===30?text.replaceAll('6–8 motivated',''):text,old,`${name} ${mode} ${direction}${visual} ${seconds}`);
      const chars=`${clipCharacters(l.aim[0],engine)}–${clipCharacters(l.aim[1],engine)}`;
      assert.ok(text.includes(`Total narration ${chars} Thai characters without spaces.`));
      assert.ok(rules.startsWith(` about ${seconds} seconds\n- The finished clip has to run ${l.aim[0]}–${l.aim[1]} seconds. That is ${chars} Thai characters`));
      assert.ok(text.includes(`${l.aim[0]}–${l.aim[1]} second`));
      if(direction)assert.ok(text.includes(`target ${l.sounds[0]}–${l.sounds[1]} motivated SFX cues (at most ${l.max_sounds}) in this ${l.aim[0]}–${l.aim[1]} second clip`));
      if(engine==='classic'){assert.ok(text.includes(`${l.scenes[0]}–${l.scenes[1]} concise shots`));if(visual)assert.ok(text.includes(`Plan ${l.scenes[0]}–${l.scenes[1]} shots, with a new visual idea`));}
      assert.equal(/ONE idea/.test(rules),seconds<60);assert.equal(/ONE plan_story call/.test(rules)&&/Never pad/.test(rules),seconds>60);
    }
  }
  // Parallax never carries a chosen length: its own instruction replaces the generic one.
  assert.match(systemPrompt({...actives.lemo,parallax:true}),/Design a 45–75 second/);
  assert.equal(fitPrompt('Nothing to replace.',clipLength(60),'lemo'),'Nothing to replace.');
});

/** The request that an adapter would send, without a network. */
const sent=async(provider:'openai'|'anthropic'|'gemini',active:any,role?:'writing'|'drawing'|'single')=>{
  let body:any;
  const request=(async(b:any)=>{body=b;return {id:'r',status:'completed',output:[],content:[],candidates:[],usage:{}};}) as any;
  const model={openai:'gpt-6.2-sol',anthropic:'claude-opus-5-6',gemini:'gemini-3.1-pro-preview'}[provider];
  const conversation=provider==='openai'?plannerAdapters.openai('rules',[{role:'user',content:'topic'}],model,'high',active,request,undefined,role)
    :provider==='anthropic'?plannerAdapters.anthropic('rules',[{role:'user',content:'topic'}],model,active,request,'high',role)
    :plannerAdapters.gemini('rules',[{role:'user',content:'topic'}],model,active,request,'high',role);
  await conversation.turn();
  return body;
};
const tool=(body:any,name:string)=>{
  const t=(body.tools??[]).flatMap((x:any)=>x.functionDeclarations??[x]).find((x:any)=>x.name===name);
  return t?.parameters??t?.input_schema??t?.parametersJsonSchema;
};
const limit=(body:any)=>body.max_output_tokens??body.max_tokens??body.generationConfig.maxOutputTokens;

test('the tools allow as many scenes as the length needs, and stay the same for one minute',async()=>{
  assert.equal((CreativePlanToolSchema as any).properties.scenes.maxItems,14);
  for(const provider of ['openai','anthropic','gemini'] as const)for(const active of [actives.classic,actives.lemo]){
    const base=await sent(provider,{...active,brains:true});
    assert.equal(tool(base,'plan_story').properties.creative.properties.scenes.maxItems,14);
    assert.equal(tool(base,'revise_story').properties.segments.maxItems,14);
    assert.deepEqual(await sent(provider,{...active,brains:true,target_seconds:60}),base);
    for(const seconds of CHOSEN){
      const body=await sent(provider,{...active,brains:true,target_seconds:seconds}),most=clipLength(seconds).max_scenes;
      assert.equal(tool(body,'plan_story').properties.creative.properties.scenes.maxItems,most);
      assert.equal(tool(body,'revise_story').properties.segments.maxItems,most);
    }
  }
  assert.equal((CreativePlanToolSchema as any).properties.scenes.maxItems,14,'The shared schema is not changed by a request');
});

test('a longer clip gets room for its whole plan in one answer, never more than every model in use can write',async()=>{
  for(const provider of ['openai','anthropic','gemini'] as const)for(const role of ['writing','drawing','single'] as const)for(const seconds of [undefined,...LENGTHS]){
    const body=await sent(provider,{...actives.classic,brains:true,...(role==='writing'?{}:{drawing:true}),...(seconds?{target_seconds:seconds}:{})},role);
    // A brain that only draws answers with one scene at a time, however long the clip is. One that does both may send its plan again.
    const base=OUTPUT_LIMITS[provider][role==='writing'?role:'drawing'],factor=role==='drawing'?1:({90:1.5,120:2,180:2.5} as any)[seconds!]??1;
    assert.equal(limit(body),Math.min(64_000,base*factor),`${provider} ${role} ${seconds}`);
  }
  // Drafts without a saved pair of brains: Claude models that think have the same limit, the older ones their fixed 16,000.
  assert.equal(limit(await sent('anthropic',{...actives.classic,target_seconds:180})),64_000);
  assert.equal(outputLimit(16_000,clipLength(180)),40_000);assert.equal(outputLimit(16_000,clipLength(60)),16_000);
  assert.equal(outputLimit(100_000,clipLength(180)),100_000,'A limit that is already higher is not lowered');
});

test('stored plans, artwork and drafts may hold a three-minute clip, and no more than that',()=>{
  const twenty=board(20);
  assert.equal(Storyboard.parse(twenty).script.length,20);assert.equal(Storyboard.parse(board(MAX_SCENES)).shots.length,24);
  assert.throws(()=>Storyboard.parse(board(MAX_SCENES+1)));
  assert.equal(reviseStoryboard(Storyboard.parse(twenty),{segments:twenty.script.map(s=>({seg:s.id,text:words(70)}))}).script[19].text.length,70);
  assert.equal(Artwork.parse({art:'',cast:[],scenes:twenty.script.map(s=>({seg:s.id,type:'custom',code}))}).scenes.length,20);
  const {creative}=JSON.parse(readFileSync(new URL('../../lemo-worker/tests/fixtures/dream.json',import.meta.url),'utf8'));
  const plan=(n:number)=>({...creative,scenes:script(n,60).map(s=>({...creative.scenes[0],seg:s.id}))});
  assert.equal(CreativePlan.parse(plan(24)).scenes.length,24);assert.throws(()=>CreativePlan.parse(plan(25)));
});

const draft=(count:number,chars:number,fields:Record<string,unknown>={})=>{
  const lines=script(count,chars);
  return Draft.parse({title_th:'แสงบนผิวน้ำ',angle:'แสง',format:'mystery',story_mode:'general',storyboard:{...board(count,chars),script:lines},script:lines,
    scenes:lines.map(s=>({seg:s.id,type:'custom',code})),art:'def a(c):\n  c.rect(0,0,1,1,"cream")',
    sources:[{url:'https://example.org/a',publisher:'Example',published:String(new Date().getUTCFullYear()),claim:'แสง',confidence:'low'}],
    claims:[{text:'เรื่องสมมติ',kind:'assumption',source_ids:[]}],captions:{facebook:'ก',instagram:'ก',tiktok:'ก',youtube:'ก',twitter:'ก'},...fields});
};
const about=(d:any)=>checkDraft(d,null,[],{bespoke:true}).problems.filter(p=>/clip length|narration is too|scenes|sound cues/.test(p));

test('the last check of a draft uses the chosen length; a draft without one keeps the old limits',()=>{
  // 19 segments of 90 characters: 1,710 characters, about 2:33.
  const long=draft(19,90,{target_seconds:180});
  assert.deepEqual(about(long),[]);
  assert.deepEqual(about({...long,target_seconds:undefined}),['narration is too long (1710 characters); keep it under 1000 (about 75 seconds)','the draft has 19 scenes; a clip of this length takes at most 14']);
  assert.match(about({...long,target_seconds:120})[0],/^clip length: the narration has 1710 characters.*remove 280–540 characters$/);
  assert.deepEqual(about(draft(7,30)),['narration is too short (210 characters); aim for 450–1000']);
  assert.deepEqual(about(draft(5,60,{target_seconds:30})),[],'A 30-second clip may be shorter than any clip before');
  // A little outside of the range is no reason to stop a finished draft. Its page says so to the owner (lengthNotice).
  assert.deepEqual(about(draft(17,90,{target_seconds:180})),[]);
});

test('a script with the re-hooks that the instructions ask for passes the check of its engine',()=>{
  const gaps={classic:(script:any)=>checkDraft({...draft(5,60),script},null,[],{bespoke:true}).problems,lemo:(script:any)=>storyProblems(script).map(p=>p.en)};
  for(const engine of ['classic','lemo'] as const)for(const seconds of [90,120,180]){
    const length=clipLength(seconds),name=`${engine} ${seconds}`;
    const [asked,chars]=/this clip needs about (\d+) re-hooks\. Segments of up to (\d+) characters need one in every second segment, longer ones need more/
      .exec(fitPrompt('',length,engine))!.slice(1).map(Number);
    const scripts=(size:number)=>Array.from({length:length.scenes[1]-length.scenes[0]+1},(_,i)=>storyboard(length.scenes[0]+i,size).script);
    const fitting=scripts(chars).filter(s=>!lengthProblem(length,s,engine));
    assert.ok(fitting.length,name);
    for(const s of fitting){
      assert.deepEqual(gaps[engine](s).filter(p=>/hook/.test(p)),[],name);
      assert.ok(Math.abs(s.filter(x=>x.beat==='rehook').length-asked)<=1,name);
    }
    for(const s of scripts(chars+5))assert.match(gaps[engine](s).join(),/no re-hook/,name+': longer segments need more');
  }
});

test('the number of sounds follows the length',()=>{
  const cues=(n:number)=>Array.from({length:n},(_,i)=>({sfx:'pop',seg:'s'+(i%19+1),at:'ก',gain:.35,purpose:'the light flashes',n:i}));
  assert.deepEqual(about(draft(19,90,{target_seconds:180,sfx:cues(34)})),[]);
  assert.deepEqual(about(draft(19,90,{target_seconds:180,sfx:cues(35)})),['the draft has 35 sound cues; a clip of this length takes at most 34']);
  assert.deepEqual(about(draft(8,80,{sfx:cues(8)})),[]);
  assert.deepEqual(about(draft(8,80,{sfx:cues(15)})).filter(p=>/sound cues/.test(p)),['the draft has 15 sound cues; a clip of this length takes at most 14']);
  assert.throws(()=>draft(19,90,{sfx:cues(41)}));
});

test('a three-minute clip may use more voice credits; the others keep the limit of today',()=>{
  const credits=(seconds?:number)=>buildPackage('แสง',draft(8,80,seconds?{target_seconds:seconds}:{}),[]).budget.max_credits;
  assert.deepEqual([undefined,...LENGTHS].map(credits),[4500,4500,4500,4500,4500,6000]);
});

test('the page learns every choice with the maxima that come with it',()=>{
  const base={max_input_tokens:1_200_000,max_turns:48,max_credits:4500,max_output_tokens:OUTPUT_LIMITS as any};
  const options=lengthOptions(base);
  assert.deepEqual(options.map(o=>[o.seconds,o.label,o.ends]),[[30,'30 วินาที','24–36 วินาที'],[60,'1 นาที','45–75 วินาที'],[90,'1 นาทีครึ่ง','1:18–1:40 นาที'],[120,'2 นาที','1:45–2:08 นาที'],[180,'3 นาที','2:25–2:45 นาที']]);
  assert.deepEqual(options[1].limits,base);assert.equal('cost' in options[1],false);
  assert.deepEqual(options.map(o=>'note' in o),[false,false,false,false,true]);assert.match((options[4] as any).note,/จบก่อน 3 นาที.*YouTube Shorts/);
  assert.deepEqual(options.map(o=>[o.limits.max_turns,o.limits.max_input_tokens,o.limits.max_credits]),[[48,1_200_000,4500],[48,1_200_000,4500],[60,1_800_000,4500],[72,2_400_000,4500],[96,3_600_000,6000]]);
  assert.deepEqual(options[4].limits.max_output_tokens.openai,{writing:60_000,drawing:40_000});
});

test('the wait for a preview grows with the scenes that the worker has to draw',()=>{
  // 1.5 seconds per poll. The worker stops a check after 120 seconds plus 12 for every scene beyond ten.
  for(const [scenes,seconds] of [[0,120],[7,120],[10,120],[14,168],[20,240],[24,288]])assert.equal(previewPolls(scenes)*1.5,seconds,scenes+' scenes');
});
