import {test} from 'node:test';
import assert from 'node:assert/strict';
import {HOOK_CHARS,LEMO_CPS,SCENE_CHARS,storyFeedback,storyNotes,storyProblems} from './story-gate.js';

// Only the beat and the number of characters matter to the timing rules, so the lengths of real
// episodes can be replayed without copying their narration.
const script=(...lines:[string,number][])=>lines.map(([beat,chars],i)=>({id:'s'+(i+1),beat,text:'ก'.repeat(chars)}));
const english=(...lines:[string,number][])=>storyProblems(script(...lines)).map(p=>p.en);
const good:[string,number][]=[['hook',40],['info',100],['rehook',100],['info',50],['rehook',100],['payoff',50],['cta',60]];

test('a full-length story that follows the retention rules has no problems',()=>{
  assert.deepEqual(storyProblems(script(...good)),[]);
});

test('the first segment is a hook of at most five spoken seconds and the last asks for comments',()=>{
  const opening=english(['info',40],...good.slice(1));
  assert.equal(opening.length,1);assert.match(opening[0],/segment 1 \(s1\) must have beat "hook"/);
  // Same 0.2 s tolerance as the Classic check: 54 characters are 5.1 s, 55 are 5.2 s.
  assert.deepEqual(english(['hook',54],['info',98],...good.slice(2)),[]);
  const long=english(['hook',63],['info',90],...good.slice(2));
  assert.equal(long.length,1);assert.match(long[0],/the hook "s1" takes about 6\.0 s \(63 characters\).*within 5 s \(≤ 52 characters\)/);
  const ending=english(...good.slice(0,-1),['info',60]);
  assert.equal(ending.length,1);assert.match(ending[0],/the last segment \(s7\) must have beat "cta"/);
});

test('attention is pulled back at least every fifteen seconds, including before the closing segment',()=>{
  const middle=english(['hook',40],['info',90],['info',60],['rehook',90],['payoff',60],['cta',60]);
  assert.equal(middle.length,1);assert.match(middle[0],/no re-hook for 18\.1 s after "s1" \(about 0–18 s\); turn a segment in between into a "rehook" or add one.*every 15 s/);
  const closing=english(['hook',40],['info',90],['rehook',90],['payoff',90],['cta',60]);
  assert.equal(closing.length,1);assert.match(closing[0],/no re-hook for 17\.1 s after "s3" \(about 12–30 s\)/);
  // The Classic half-second tolerance: 162 characters are 15.4 s, 164 are 15.6 s.
  assert.deepEqual(english(['hook',40],['info',122],['rehook',90],['payoff',60],['cta',60]),[]);
  assert.match(english(['hook',42],['info',122],['rehook',90],['payoff',60],['cta',60])[0],/no re-hook for 15\.6 s/);
});

test('the answer must be tagged payoff after the opening, not left as another rehook',()=>{
  // EP37 and EP39 were accepted with rehooks in a row and no payoff.
  const missing=english(['hook',50],['info',63],['rehook',113],['rehook',99],['rehook',118],['rehook',101],['rehook',123],['cta',100]);
  assert.equal(missing.length,1);
  assert.match(missing[0],/no payoff after the opening \(beats: hook > info > rehook > rehook > rehook > rehook > rehook > cta\)/);
  assert.match(missing[0],/tag the main answer or reveal "payoff" \(not "rehook"\)/);
  assert.ok(english(['payoff',40],...good.slice(1).map(([beat,n]):[string,number]=>[beat==='payoff'?'info':beat,n])).some(p=>/no payoff after the opening/.test(p)));
});

test('numbers and percent signs are spelled out for Thai text to speech',()=>{
  for(const text of ['มีสมาชิก 65 ล้านคน','มีสมาชิก ๖๕ ล้านคน','เกือบครึ่ง%ของทั้งหมด']){
    const lines=script(...good);lines[1].text=text+'ก'.repeat(80);
    const found=storyProblems(lines);
    assert.equal(found.length,1,text);assert.match(found[0].en,/script s2: write numbers and % as Thai words/);assert.ok(found[0].en.includes(text));
  }
});

test('a segment longer than twelve seconds is split before Lemo pays for a scene it cannot finish',()=>{
  assert.equal(SCENE_CHARS,126);
  assert.deepEqual(english(['hook',30],['info',126],['rehook',90],['payoff',60],['cta',60]),[]);
  const long=english(['hook',30],['info',127],['rehook',90],['payoff',60],['cta',60]);
  assert.equal(long.length,1);
  assert.match(long[0],/segment "s2" takes about 12\.1 s \(127 characters\).*beyond 12 s \(126 characters\), so split it into two segments, or trim it if it is only just over/);
});

test('measured speech, without spaces, decides the length instead of the faster Classic estimate',()=>{
  assert.equal(LEMO_CPS,10.5);assert.equal(HOOK_CHARS,52);
  // The 133 and 148 character scenes of EP38 lasted 12.7 s and 13.5 s and rendered in 259–266 of the allowed 300 s.
  const ep38=storyProblems(script(['hook',28],['info',133],['rehook',97],['info',71],['rehook',89],['payoff',93],['rehook',148],['cta',81]));
  assert.deepEqual(ep38.map(p=>p.en).filter(p=>/split it/.test(p)).map(p=>/"(s\d)" takes about ([\d.]+) s/.exec(p)!.slice(1)),[['s2','12.7'],['s7','14.1']]);
  const spaced=script(...good).map(s=>({...s,text:s.text.replace(/(.{10})/g,'$1 \n')}));
  assert.deepEqual(storyProblems(spaced),[]);
});

test('short gags keep their own shape; only spelling and scene length still apply',()=>{
  assert.deepEqual(english(['hook',17],['info',18],['rehook',19],['payoff',17]),[],'EP25: four lines, no CTA');
  assert.deepEqual(english(['hook',43],['rehook',49],['rehook',48],['rehook',51],['payoff',58]),[],'EP26: 249 characters without spaces, no CTA');
  assert.match(english(['info',130],['info',20],['info',20],['info',20]).join(),/"s1" takes about 12\.4 s/);
  assert.equal(storyProblems([{id:'a',beat:'info',text:'เหลือ 1 บาท'}]).length,1);
  assert.deepEqual(english(['info',62],['info',100],['info',100]),[],'262 characters are 24.95 s');
  assert.ok(english(['info',63],['info',100],['info',100]).length>1,'From 25 s the whole structure applies');
});

test('the writer gets one actionable list and the owner reads the same findings in Thai',()=>{
  const lines=script(['info',70],['info',140],['info',80],['info',80]);lines[2].text+=' 7';
  const found=storyProblems(lines);
  assert.equal(found.length,7);
  const feedback=storyFeedback(found);
  assert.match(feedback,/kept as a working copy, but its script must be fixed before the episode is submitted/);
  for(const p of found)assert.ok(feedback.includes('\n- '+p.en));
  assert.match(feedback,/revise_story/);assert.match(feedback,/plan_story with the complete plan/);
  assert.match(feedback,/owner's direction/);
  const notes=storyNotes(found);
  for(const p of found){assert.match(p.th,/[ก-๙]/);assert.ok(notes.includes(p.th));}
  assert.match(notes,/s2 ยาวราว 13\.3 วินาที/);assert.match(notes,/ไม่มีช่วงเฉลย/);assert.match(notes,/คอมเมนต์/);
  assert.doesNotMatch(notes.replace(/\bs\d\b/g,''),/[a-z]{3}/i,'The owner log stays in Thai');
  const many=storyNotes([...found,...found]);
  assert.equal(many.split(' · ').length,9);assert.match(many,/ · และอีก 6 จุด$/);
});

process.env.MOTION_LLM_PROVIDER='openai';
process.env.OPENAI_API_KEY='mock-only';
const {systemPrompt}=await import('./studio.js');
const classic={fc:false,ws:true},lemo={...classic,lemo:true},parallax={...lemo,parallax:true};

test('the Lemo prompt states the limits this check uses; Classic and Parallax keep their own timing',()=>{
  for(const mode of ['name_story','general'] as const){
    const prompt=systemPrompt(lemo,mode,1);
    assert.ok(prompt.includes(`narration runs at about ${LEMO_CPS} Thai characters per second without spaces`));
    assert.ok(prompt.includes(`segment 1 has beat "hook", ≤ ${HOOK_CHARS} characters`));
    assert.ok(prompt.includes(`at most 12 s (${SCENE_CHARS} characters)`));assert.match(prompt,/split it into two segments/);
    assert.match(prompt,/tag the main answer or reveal "payoff", not "rehook"/);
    for(const other of [classic,parallax]){
      const text=systemPrompt(other,mode,1);
      assert.match(text,/narration runs at about 13\.44\d* Thai characters per second\)/);
      assert.doesNotMatch(text,/without spaces|126 characters/);
    }
  }
});

test('a name nobody counts leads to one labelled assumption and a cited payoff, never to "unknown"',()=>{
  for(const engine of [classic,lemo]){
    const prompt=systemPrompt(engine,'name_story',1);
    assert.match(prompt,/newest/i);assert.match(prompt,/[Nn]ever present an invented count as fact/);
    assert.match(prompt,/ONE assumption with simple arithmetic from a sourced population figure[^\n]*สมมติ/);
    assert.match(prompt,/record it as a claim of kind "assumption"/);
    assert.match(prompt,/viewers guess a related figure you can cite, reveal it as the payoff[^\n]*friend's name/);
    assert.match(prompt,/"Unknown" is never the payoff/);
    assert.doesNotMatch(prompt,/explain honestly that it is unknown|give only what the source supports/);
    assert.doesNotMatch(systemPrompt(engine,'general',1),/"Unknown" is never the payoff/,'General stories have no name count');
  }
  assert.match(systemPrompt(parallax,'name_story',1),/explain honestly that it is unknown/,'Parallax keeps its current rule');
});
