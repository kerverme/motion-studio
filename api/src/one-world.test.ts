import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {CreativePlan,CreativeSettings,chooseStyle,creativePlanTool,creativePrompt,lemoStyles,worldRepairTool} from './creative.js';
import {LETTERING_VERSION,PIECE_CHARS,STAGE_VERSION,WORLD_LAST_CHARS,WORLD_SCENE_CHARS,WORLD_SCENE_SECS,WORLD_STYLES,worldFaults,worldFeedback,worldInstructions,worldProblems,worldScenes} from './one-world.js';
import {clipLength} from './clip-length.js';
import {storyProblems} from './story-gate.js';
import {reviseStoryboard,Storyboard} from './storyboard.js';
import {sceneStates} from './scene-reuse.js';

const story=JSON.parse(readFileSync(new URL('../../lemo-worker/tests/fixtures/one-world.json',import.meta.url),'utf8'));
const dream=JSON.parse(readFileSync(new URL('../../lemo-worker/tests/fixtures/dream.json',import.meta.url),'utf8'));
const settings=CreativeSettings.parse({engine:'lemo',story_form:'one_world'}),normal=CreativeSettings.parse({engine:'lemo'});
const copy=()=>structuredClone(story) as any;
const found=(change:(s:any)=>void)=>{const s=copy();change(s);return worldProblems(s.creative,s.script).map(p=>p.en);};

test('the form belongs to Lemo, is stored only when it is chosen, and a rewrite can take it away',()=>{
  assert.ok(!('story_form' in normal));
  assert.equal(JSON.stringify(CreativeSettings.parse({...settings,story_form:null})),JSON.stringify(normal),'A clip without the form keeps the settings it always had');
  assert.equal(settings.story_form,'one_world');
  assert.throws(()=>CreativeSettings.parse({engine:'classic',story_form:'one_world'}),/ใช้ได้กับ Lemo เท่านั้น/);
  assert.throws(()=>CreativeSettings.parse({engine:'lemo',story_form:'two_worlds'}));
});

test('only styles that can carry a painted world may be chosen for it',()=>{
  const original=process.env;
  try{
    process.env={...original,LEMO_STYLE_LIBRARY:'owner-films',LEMO_FULL_STYLE_CATALOG:'true',LEMO_FILM_USE_APPROVED:'true',LEMO_PRIVATE_OWNER_MODE:'true'};
    const installed=lemoStyles().map(style=>style.id);
    assert.deepEqual(WORLD_STYLES.filter(id=>!installed.includes(id)),[],'Every style of the list exists');
    assert.equal(CreativeSettings.parse({engine:'lemo',story_form:'one_world',mode:'manual',manual_style:'watercolor'}).manual_style,'watercolor');
    assert.throws(()=>CreativeSettings.parse({engine:'lemo',story_form:'one_world',mode:'manual',manual_style:'dataviz'}),/แนวภาพที่เลือกใช้กับเรื่องสั้นในโลกเดียวไม่ได้/);
    assert.throws(()=>CreativeSettings.parse({engine:'lemo',story_form:'one_world',mode:'manual',manual_style:'made-up'}),/Select an installed style/);
    const offered=creativePrompt(settings).split('\n').filter(line=>/^[a-z0-9-]+ \| /.test(line)).map(line=>line.split(' | ')[0]);
    assert.deepEqual(offered.sort(),[...WORLD_STYLES].sort());
  }finally{process.env=original;}
  const charts=copy();charts.creative.candidates[0].id='dataviz';
  assert.throws(()=>chooseStyle(charts.creative,settings,charts.script),/Unknown or duplicate style/);
});

test('the contract of every other clip is the contract of this form without its fields',()=>{
  const own=structuredClone(creativePlanTool(14,true)) as any,other=creativePlanTool(14) as any,scene=own.properties.scenes.items;
  for(const name of ['world','keys','lettering','hush','set','word'])assert.ok(!JSON.stringify(other).includes(`"${name}":{`)||name==='word','Only this form has '+name);
  assert.equal(other.properties.scenes.items.properties.events.items.properties.word,undefined);
  assert.ok(own.required.includes('world'));
  for(const name of ['keys','lettering','hush'])assert.ok(scene.required.includes(name),name);
  delete own.properties.world;own.required=own.required.filter((n:string)=>n!=='world');
  for(const name of ['set','keys','lettering','hush'])delete scene.properties[name];
  scene.required=scene.required.filter((n:string)=>!['keys','lettering','hush'].includes(n));
  delete scene.properties.events.items.properties.word;
  assert.deepEqual(own,other);
  assert.deepEqual(worldRepairTool.creative,(creativePlanTool(14,true) as any).properties.scenes.items);
});

test('a complete plan is taken as it is; world and normal plans do not mix',()=>{
  const selection=chooseStyle(story.creative,settings,story.script);
  assert.deepEqual(selection.plan,CreativePlan.parse(story.creative));
  assert.deepEqual(worldProblems(story.creative,story.script),[]);
  assert.deepEqual(storyProblems(story.script,WORLD_SCENE_SECS),[]);
  assert.throws(()=>chooseStyle(story.creative,normal,story.script),/Only a story in one world/);
  for(const name of ['set','keys','lettering','hush']){
    const plan=structuredClone(dream.creative);plan.scenes[1][name]=name==='set'?2:story.creative.scenes[1][name];
    assert.throws(()=>chooseStyle(plan,normal,dream.script),/Only a story in one world/,name);
  }
  assert.throws(()=>chooseStyle(dream.creative,settings,dream.script),(e:any)=>e.issues.some((i:any)=>i.path.join('.')==='creative.world')&&e.issues.some((i:any)=>i.path.join('.')==='creative.scenes.0.keys'));
});

test('what the stage could not draw is refused, also in a plan that the owner has edited',()=>{
  const s=copy(),{world,scenes}=s.creative;
  world.spots.push({...world.spots[0]});world.beds[0].to='s99';scenes[2].keys[0].spot='garage';scenes[2].keys[1].mood='noon';
  const faults=worldFaults(s.creative);
  assert.equal(faults.length,4);
  assert.match(faults.join('\n'),/spots: "chair" is defined twice[\s\S]*no segment "s99"[\s\S]*s3 keys: unknown spot "garage"; the world has chair, basket[\s\S]*unknown mood "noon"/);
  assert.throws(()=>chooseStyle(s.creative,settings,s.script),/garage/);
});

test('words on screen are the spoken line, and every moment hangs on a word that is spoken',()=>{
  assert.match(found(s=>{s.creative.scenes[1].lettering.pop();})[0],/s2 lettering: joined in order the pieces have to be exactly the spoken line/);
  assert.match(found(s=>{s.creative.scenes[1].lettering[0].text='หลานสาวจะไปเรียนไกลบ้าน';})[0],/s2 lettering/);
  const long='ก'.repeat(PIECE_CHARS+1);
  assert.match(found(s=>{s.script[3].text=long+' ข้าง';s.creative.scenes[3].lettering=[{text:long,level:'say',trick:'none',en:''},{text:'ข้าง',level:'say',trick:'none',en:''}];}).join('\n'),new RegExp(`has more than ${PIECE_CHARS} characters`));
  const lost=found(s=>{s.creative.scenes[2].keys[1].word='ถักเร็ว';s.creative.scenes[2].events[0].word='แมว';s.creative.scenes[3].hush[0].occurrence=3;});
  assert.equal(lost.length,2);
  assert.match(lost[0],/s3: "ถักเร็ว", "แมว" in keys, events or hush is not spoken/);assert.match(lost[1],/s4: "สักคำ"/);
  assert.match(found(s=>{s.creative.scenes[0].keys[0].at=.2;})[0],/s1 keys: the first key is at 0/);
  assert.match(found(s=>{s.creative.scenes[4].lettering[1].level='punch';})[0],/s5 lettering: one plate or name card per scene/);
});

test('the story itself: a refrain that returns, a measure that moves, light that changes, close looks and an end that meets the beginning',()=>{
  assert.match(found(s=>{s.creative.world.refrain='ไม่เป็นไรหรอก';})[0],/spoken in 0 segments/);
  assert.match(found(s=>{s.creative.world.refrain='ลมหนาว';})[0],/spoken in 1 segment;/);
  assert.match(found(s=>{s.creative.world.idea='ไหมที่มองไม่เห็น';})[0],/is never spoken/);
  assert.deepEqual(found(s=>{s.creative.world.idea='';}),[],'A story may leave its idea without a name');
  assert.match(found(s=>{for(const scene of s.creative.scenes)for(const key of scene.keys)key.level=1;})[0],/measure hardly changes/);
  assert.match(found(s=>{for(const scene of s.creative.scenes)for(const key of scene.keys)key.mood='autumn';})[0],/same mood/);
  assert.match(found(s=>{for(const scene of s.creative.scenes)for(const key of scene.keys)key.zoom=Math.min(key.zoom,2.4);})[0],/never goes close/);
  for(const change of [{spot:'door'},{mood:'snow'},{zoom:3},{level:.2}])
    assert.match(found(s=>{Object.assign(s.creative.scenes.at(-1).keys.at(-1),change);}).at(-1)!,/has to be the opening picture again \(spot "chair", mood "autumn", zoom 1.25, level 1\)/,JSON.stringify(change));
  assert.match(found(s=>{s.creative.scenes[5].set=2;})[0],/world\.second does not say/);
  assert.deepEqual(found(s=>{s.creative.scenes[5].set=2;s.creative.world.second='ห้องเดียวกันอีกสิบปีต่อมา เก้าอี้ว่าง';}),[]);
  assert.ok(worldProblems(copy().creative,[]).every(p=>p.th.length>10&&!/[a-z]{6}/i.test(p.th.replace(/s\d/g,''))),'The owner reads every point in Thai');
});

test('a scene of this form is shorter, and there is one message with one limit',()=>{
  const line='ก'.repeat(WORLD_SCENE_CHARS+1),script=story.script.map((l:any)=>l.id==='s2'?{...l,text:line}:l);
  assert.deepEqual(storyProblems(script),[],'Other Lemo clips keep their limit');
  const [only,...rest]=storyProblems(script,WORLD_SCENE_SECS);
  assert.deepEqual(rest,[]);assert.match(only.en,/beyond 9 s \(94 characters\), so split it/);assert.match(only.th,/เกิน 9 วินาที/);
  assert.ok(!found(s=>{s.script[1].text=line;}).some(p=>/characters without spaces|94/.test(p)));
  // The last picture stays 1.8 seconds after the voice, and the whole scene still has to render in time.
  assert.equal(WORLD_LAST_CHARS,75);
  const last=(n:number)=>found(s=>{s.script.at(-1).text='ก'.repeat(n);}).filter(p=>/last segment/.test(p));
  assert.deepEqual(last(WORLD_LAST_CHARS),[]);
  assert.match(last(WORLD_LAST_CHARS+1)[0],/the last segment has 76 characters .* at most 75/);
  assert.deepEqual(last(WORLD_SCENE_CHARS+1),[],'One message with one limit here too');
});

test('people have one height that the planner aims the camera with and the painter builds everything to',()=>{
  const small=copy();delete small.creative.world.person;
  assert.throws(()=>chooseStyle(small.creative,settings,small.script),(e:any)=>e.issues.some((i:any)=>i.path.join('.')==='creative.world.person'));
  assert.match(creativePrompt(settings),/world\.person: how tall a grown-up stands/);
  assert.match(creativePrompt(settings),/0\.4 \/ person/);
});

test('a repair may bring the creative scene with the words that it is tied to, and the world',()=>{
  const shots=story.script.map((s:any)=>({seg:s.id,visual:'The old room with the basket of yarn.',camera:'Slow push in',action:'The needles move.',characters:[]}));
  const saved=Storyboard.parse({story_mode:'general',script:story.script,shots,character_notes:story.character_notes,creative:story.creative});
  const scene={...structuredClone(story.creative.scenes[3]),lettering:[{text:'ฝนตกทั้งคืน',level:'say',trick:'fade',en:'Rain all night'}]};
  const revised=reviseStoryboard(saved,{segments:[{seg:'s4',text:'ฝนตกทั้งคืน',creative:scene}]},true);
  assert.equal(revised.script[3].text,'ฝนตกทั้งคืน');assert.equal(revised.creative!.scenes[3].lettering![0].text,'ฝนตกทั้งคืน');
  assert.deepEqual(revised.creative!.scenes[2],saved.creative!.scenes[2]);assert.deepEqual(revised.creative!.world,saved.creative!.world);
  assert.equal(JSON.stringify(revised.shots),JSON.stringify(saved.shots),'The creative scene does not slip into the shot');
  const world={...structuredClone(story.creative.world),refrain:'อีกแถวเดียว'};
  assert.equal(reviseStoryboard(saved,{world},true).creative!.world!.refrain,'อีกแถวเดียว');
  assert.throws(()=>reviseStoryboard(saved,{},true),/at least one changed segment or the world/);
  assert.throws(()=>reviseStoryboard(saved,{segments:[{seg:'s3',creative:scene}]},true),/segment s3 carries the creative scene of s4/);
  assert.throws(()=>reviseStoryboard(saved,{segments:[{seg:'s4',creative:scene}]}),/unrecognized/i,'Other clips keep their repair');
  assert.throws(()=>reviseStoryboard(saved,{world}));
});

test('the returned plan says how words and pictures are repaired together',()=>{
  const text=worldFeedback([{en:'the point',th:'จุด'}]);
  assert.match(text,/^Story check/);assert.match(text,/- the point/);assert.match(text,/send the complete creative scene of every segment/);assert.match(text,/goes into world/);
});

test('the writer reads the form, the limits and the length that the owner chose',()=>{
  const text=(seconds:number,opening='')=>worldInstructions({series:'ซีรีส์ทดสอบ',today:'2027-01-01',length:clipLength(seconds),research:'RESEARCH RULE',opening});
  assert.match(text(60),/45–75 seconds/);assert.match(text(60),new RegExp(`at most ${WORLD_SCENE_CHARS} characters without spaces`));
  assert.match(text(60),/RESEARCH RULE/);assert.match(text(60),/one specific question/);assert.match(text(60),/Never reuse them/);
  assert.match(text(60,'- THE NAME: X'),/- THE NAME: X/);assert.doesNotMatch(text(60),/long for one place/);
  assert.match(text(180),/145–165 seconds/);assert.match(text(180),/long for one place/);
  assert.deepEqual([30,60,90,120,180].map(s=>worldScenes(clipLength(s))),[[4,5],[7,11],[11,14],[15,16],[20,22]]);
  const plan=creativePrompt(settings);
  for(const field of ['world.place','world.spots','world.moods','world.measure','world.beds','scenes[].keys','scenes[].lettering','scenes[].hush'])assert.ok(plan.includes(field),field);
  assert.doesNotMatch(plan,/LEMO OVERRIDE/);assert.match(plan,/"story_form":"one_world"/);
  for(const seconds of [30,60,90,120,180] as const){
    const length=clipLength(seconds),text=worldInstructions({series:'x',today:'2027-01-01',length,research:'',opening:''});
    assert.ok(text.includes(`${length.sounds[0]}–${length.sounds[1]} sound cues`)&&text.includes(`never more than ${length.max_sounds}`),`The sounds of ${seconds} s`);
    assert.ok(worldScenes(length)[1]*2>=length.sounds[1],'One or two sounds in a scene are enough for it');
  }
});

test('a kept picture stays when only its words, silence or sound change; another world is drawn again',()=>{
  const pkg=(change:(p:any)=>void)=>{const p:any={script:structuredClone(story.script),creative:{visual_version:2,stage_version:STAGE_VERSION,selection:{selected:{id:'rubber-hose'},plan:structuredClone(story.creative)}}};change(p);return p;};
  const before=pkg(()=>{}),scenes=story.script.map((s:any)=>({seg:s.id,source_key:'code-'+s.id,video_key:'movie-'+s.id}));
  const drawn=new Map(story.script.map((s:any)=>[s.id,{id:'job',package:before,stage_results:{LEMO_RENDER:{scenes}}}])) as any;
  const states=(change:(p:any)=>void)=>sceneStates(pkg(change),drawn).map(s=>s.state);
  const plan=(p:any)=>p.creative.selection.plan;
  assert.deepEqual(new Set(states(()=>{})),new Set(['kept']));
  assert.deepEqual(new Set(states(p=>{const s=plan(p).scenes[2];s.lettering[0].trick='glow';s.hush=[];s.sound={decision:'silence',reason:'เงียบ',cues:[]};Object.assign(plan(p).world,{refrain:'อีกแถวเดียว',idea:'',beds:[]});plan(p).world.measure.badge=false;})),new Set(['kept']));
  assert.deepEqual(states(p=>{plan(p).scenes[2].keys[0].zoom=4;}),['kept','kept','edited','kept','kept','kept','kept']);
  assert.deepEqual(new Set(states(p=>{for(const scene of plan(p).scenes)scene.transition='match cut';})),new Set(['kept']),'The camera marks make a match cut, nobody draws it');
  assert.deepEqual(new Set(states(p=>{plan(p).world.moods[1].dark=.2;})),new Set(['edited']));
});

test('server and worker mean the same stage and the same lettering',()=>{
  const worker=(file:string)=>readFileSync(new URL('../../lemo-worker/lemo_worker/'+file,import.meta.url),'utf8');
  assert.ok(worker('stage.py').includes(`\nVERSION = '${STAGE_VERSION}'\n`));
  assert.ok(worker('lettering.py').includes(`\nVERSION = '${LETTERING_VERSION}'\n`));
});
