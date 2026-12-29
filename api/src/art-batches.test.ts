import { test } from 'node:test';
import assert from 'node:assert/strict';
import { artworkComplete, emptyArtwork, mergeArtwork, reconcileArtwork, updateArtwork } from './art-batches.js';
import { reviseStoryboard, type StoryboardT } from './storyboard.js';

const plan: StoryboardT = {
  script: ['s1', 's2', 's3', 's4'].map(id => ({ id, text: 'เรื่องเล่าของเบล', beat: 'info' })),
  shots: ['s1', 's2', 's3', 's4'].map(seg => ({ seg, visual: 'A new scene in a market', action: 'walk', camera: 'wide shot', characters: ['เบล'] })),
  character_notes: 'A distinctive face and outfit',
};
const character = (code = 'def draw(c,t,p):\n    c.circle(0,0,90,"tan")') => ({ name: 'เบล', portrait_code: code, portrait_description: 'Long face and dark hair', top_color: [20, 40, 80] });
const scene = (seg: string, code = 'def draw(c,t,p):\n    c.person("เบล",540,700,200)') => ({ seg, type: 'custom', code, headline: { text: 'เบลมาแล้ว' } });

test('saves one portrait or scene at a time and replaces edited keys without duplicates', () => {
  const initial = emptyArtwork();
  const one = updateArtwork(initial, 'draw_character', { character: character() }, plan);
  const two = updateArtwork(one, 'draw_scene', { scene: scene('s1') }, plan);
  const corrected = character('def draw(c,t,p):\n    c.ellipse(0,0,75,110,"tan")');
  const three = updateArtwork(two, 'draw_character', { character: corrected }, plan);
  assert.deepEqual(initial, emptyArtwork());
  assert.equal(one.scenes.length, 0);
  assert.equal(three.cast.length, 1);
  assert.equal(three.scenes.length, 1);
  assert.equal(three.cast[0].portrait_code, corrected.portrait_code);
  three.scenes[0].headline = { text: 'changed' };
  assert.deepEqual(two.scenes[0].headline, { text: 'เบลมาแล้ว' }, 'snapshots do not alias nested overlays');
});

test('rejects off-plan actors/scenes or invalid code while preserving the saved snapshot', () => {
  const state = updateArtwork(emptyArtwork(), 'draw_character', { character: character() }, plan);
  const original = structuredClone(state);
  assert.throws(() => updateArtwork(state, 'draw_character', { character: { ...character(), name: 'คนอื่น' } }, plan), /not in the storyboard/);
  assert.throws(() => updateArtwork(state, 'draw_scene', { scene: scene('foreign') }, plan), /not in the storyboard/);
  assert.throws(() => updateArtwork(state, 'draw_scene', { scene: scene('s1', 'def draw(c,t,p):\n    c.person("คนอื่น",540,700,200)') }, plan), /planned character/);
  assert.throws(() => updateArtwork(state, 'draw_scene', { scene: { ...scene('s1'), type: 'scenario' } }, plan));
  assert.throws(() => updateArtwork(state, 'draw_character', { character: { ...character(), portrait_code: 'bad' } }, plan));
  assert.throws(() => updateArtwork(state, 'save_art', { art: 'x'.repeat(9001) }, plan));
  assert.deepEqual(state, original);
});

test('completion requires every planned portrait and shot with no unrelated or duplicate entries', () => {
  let state = emptyArtwork();
  assert.equal(artworkComplete(state, plan), false);
  for (const shot of plan.shots) state = updateArtwork(state, 'draw_scene', { scene: scene(shot.seg) }, plan);
  assert.equal(artworkComplete(state, plan), false);
  state = updateArtwork(state, 'draw_character', { character: character() }, plan);
  assert.equal(artworkComplete(state, plan), true);
  assert.equal(artworkComplete({ ...state, scenes: [...state.scenes, state.scenes[0]] }, plan), false);
  assert.equal(artworkComplete({ ...state, cast: [...state.cast, { ...state.cast[0], name: 'คนอื่น' }] }, plan), false);
});

test('staged artwork overrides injected submit code and metadata-only submits assemble saved pieces', () => {
  let state = updateArtwork(emptyArtwork(), 'draw_character', { character: character() }, plan);
  state = updateArtwork(state, 'draw_scene', { scene: scene('s1') }, plan);
  state = updateArtwork(state, 'save_art', { art: 'def floor(c):\n    c.rect(0,1400,1080,520,"tan")' }, plan);
  const metadata = { title_th: 'เรื่องของเบล', cast: [{ name: 'เบล', portrait_code: 'injected' }], scenes: [{ seg: 's1', type: 'scenario', code: 'injected' }], art: 'injected' };
  const merged = mergeArtwork(metadata, state);
  assert.equal(merged.cast[0].portrait_code, state.cast[0].portrait_code);
  assert.equal(merged.scenes[0].code, state.scenes[0].code);
  assert.equal(merged.scenes[0].type, 'custom');
  assert.equal(merged.art, state.art);
  assert.equal(metadata.cast[0].portrait_code, 'injected');
  const assembled = mergeArtwork({ title_th: 'เรื่องของเบล' }, state);
  assert.deepEqual(assembled.cast, state.cast);
  assert.deepEqual(assembled.scenes, state.scenes);
  assert.equal(assembled.title_th, 'เรื่องของเบล');
});

test('whole episode submissions remain unchanged without staged work', () => {
  const input = { title_th: 'เรื่องของเบล', cast: [character()], scenes: plan.shots.map(s => scene(s.seg)), art: 'legacy helpers' };
  assert.deepEqual(mergeArtwork(input, emptyArtwork()), input);
});

test('empty shared-art replacement is deliberate and per-piece bounds limit response size', () => {
  let state = updateArtwork(emptyArtwork(), 'draw_character', { character: character() }, plan);
  assert.equal(mergeArtwork({ art: 'legacy helper' }, state).art, 'legacy helper');
  state = updateArtwork(state, 'save_art', { art: '' }, plan);
  assert.equal(mergeArtwork({ art: 'obsolete helper' }, state).art, '');
  assert.throws(() => updateArtwork(state, 'draw_character', { character: { ...character(), portrait_code: character().portrait_code + ' '.repeat(9000) } }, plan));
  assert.throws(() => updateArtwork(state, 'draw_scene', { scene: scene('s1', scene('s1').code + ' '.repeat(6000)) }, plan));
  const fivePeople = { ...plan, shots: plan.shots.map(s => ({ ...s, characters: ['a', 'b', 'c', 'd', 'e'] })) };
  let four = emptyArtwork();
  for (const name of ['a', 'b', 'c', 'd']) four = updateArtwork(four, 'draw_character', { character: { ...character(), name } }, fivePeople);
  assert.throws(() => updateArtwork(four, 'draw_character', { character: { ...character(), name: 'e' } }, fivePeople));
  assert.equal(four.cast.length, 4);
});

function finishedArtwork() {
  let state = updateArtwork(emptyArtwork(), 'draw_character', { character: character() }, plan);
  state = updateArtwork(state, 'save_art', { art: 'def floor(c):\n    c.rect(0,1400,1080,520,"tan")' }, plan);
  for (const shot of plan.shots) state = updateArtwork(state, 'draw_scene', { scene: scene(shot.seg) }, plan);
  return state;
}

test('notes-only replanning preserves every saved drawing and helper without aliasing', () => {
  const state = finishedArtwork();
  const next = reconcileArtwork(plan, { ...plan, character_notes: 'More detailed facial reference notes' }, state);
  assert.deepEqual(next, state);
  next.cast[0].portrait_description = 'edited';
  next.scenes[0].headline = { text: 'edited' };
  assert.equal(state.cast[0].portrait_description, 'Long face and dark hair');
  assert.deepEqual(state.scenes[0].headline, { text: 'เบลมาแล้ว' });
});

test('a revised shot or narration drops only the affected scene, retaining portraits and helpers', () => {
  const state = finishedArtwork();
  const visualPlan = { ...plan, shots: plan.shots.map(shot => shot.seg === 's2' ? { ...shot, camera: 'close up' } : shot) };
  const visual = reconcileArtwork(plan, visualPlan, state);
  assert.deepEqual(visual.scenes.map(shot => shot.seg), ['s1', 's3', 's4']);
  assert.deepEqual(visual.cast, state.cast);
  assert.equal(visual.art, state.art);
  assert.equal(visual.art_saved, true);
  const narrationPlan = { ...plan, script: plan.script.map(line => line.id === 's3' ? { ...line, text: 'บทเล่าที่เปลี่ยนใหม่' } : line) };
  assert.deepEqual(reconcileArtwork(plan, narrationPlan, state).scenes.map(shot => shot.seg), ['s1', 's2', 's4']);
  const beatPlan = { ...plan, script: plan.script.map(line => line.id === 's4' ? { ...line, beat: 'cta' as const } : line) };
  assert.deepEqual(reconcileArtwork(plan, beatPlan, state).scenes.map(shot => shot.seg), ['s1', 's2', 's3']);
});

/** PostgreSQL returns a jsonb object with its keys ordered by length, then by byte, not in the order they were saved. */
const fromDatabase = (value: any): any => Array.isArray(value) ? value.map(fromDatabase) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort((a, b) => a.length - b.length || (a < b ? -1 : 1)).map(key => [key, fromDatabase(value[key])])) : value;

test('a plan read back from the database keeps every scene that a revision does not touch', () => {
  const state = finishedArtwork();
  const saved = fromDatabase({ ...plan, shots: plan.shots.map(shot => ({ ...shot,
    continuity: { from: 'The stall is still empty', to: 'The stall is full of fruit' },
    motion_beats: [{ start: 0, end: 0.5, action: 'Bel opens the stall', purpose: 'Show where the day begins' },
      { start: 0.5, end: 1, action: 'Fruit fills the stall', purpose: 'Show what the work leads to' }],
    subjects: [{ id: 'stall', description: 'A wooden market stall' }] })) }) as StoryboardT;
  assert.deepEqual(Object.keys(saved.shots[0].continuity!), ['to', 'from'], 'the order in which the database returns them');
  const shot = saved.shots[1], beats = shot.motion_beats!;
  for (const change of [
    { text: 'บทเล่าที่เปลี่ยนใหม่' }, { beat: 'payoff' }, { camera: 'close up' }, { action: 'run away' }, { visual: 'A quiet harbour at night' }, { layout: 'list' }, { characters: ['เบล', 'นิก'] },
    { continuity: { ...shot.continuity, to: 'The stall is closed again' } }, { motion_beats: [beats[0], { ...beats[1], action: 'Rain empties the stall' }] },
    { motion_beats: [beats[1], beats[0]] }, { subjects: [{ id: 'stall', description: 'A stall made of bamboo' }] },
  ]) assert.deepEqual(reconcileArtwork(saved, reviseStoryboard(saved, { segments: [{ seg: 's2', ...change }] }), state).scenes.map(scene => scene.seg),
    ['s1', 's3', 's4'], JSON.stringify(change));
  for (const rules of [{ depiction_version: 1 }, { presentation_version: 1 }])
    assert.deepEqual(reconcileArtwork(saved, { ...saved, ...rules } as StoryboardT, state).scenes, [], 'scenes drawn under other rules: ' + JSON.stringify(rules));
  assert.deepEqual(reconcileArtwork(saved, reviseStoryboard(saved, { segments: [{ seg: 's2', camera: shot.camera }] }), state), state, 'the same shot again');
});

test('a changed cast removes obsolete portraits and dependent scenes, while a new plan retains reusable helpers', () => {
  const state = finishedArtwork();
  const renamed = { ...plan, shots: plan.shots.map(shot => ({ ...shot, characters: ['นิก'] })) };
  const next = reconcileArtwork(plan, renamed, state);
  assert.deepEqual(next.cast, []);
  assert.deepEqual(next.scenes, []);
  assert.equal(next.art, state.art);
  const unknownPlan = reconcileArtwork(null, plan, state);
  assert.deepEqual(unknownPlan.scenes, []);
  assert.deepEqual(unknownPlan.cast, state.cast);
});

test('targeted source correction retains five completed scenes with their exact timing code, portraits and helpers', async () => {
  const {reviseStoryboard}=await import('./storyboard.js');
  const six:StoryboardT={...plan,script:['question','schedule','light','dark','different','choice'].map(id=>({id,text:'เรื่องเล่าของเบล อิงข้อมูลที่ตรวจแล้ว',beat:'info'})),shots:['question','schedule','light','dark','different','choice'].map(seg=>({...plan.shots[0],seg}))};
  let state=updateArtwork(emptyArtwork(),'draw_character',{character:character()},six);
  state=updateArtwork(state,'save_art',{art:'def floor(c):\n    c.rect(0,1400,1080,520,"tan")'},six);
  for(const shot of six.shots)state=updateArtwork(state,'draw_scene',{scene:scene(shot.seg,'def draw(c,t,p):\n    c.person("เบล",540,700,200)\n    if t>=c.cue("เรื่องเล่าของเบล"):\n        floor(c)')},six);
  const old=structuredClone(state);
  const corrected=reviseStoryboard(six,{segments:[{seg:'different',text:'แสงที่เจอในแต่ละวัน และอายุก็มีส่วน',action:'Replace an unsupported gene claim with light and age evidence',visual:'Two schedules beside a window and calendar, without gene symbols'}]});
  const next=reconcileArtwork(six,corrected,state);
  assert.deepEqual(next.scenes,state.scenes.filter(scene=>scene.seg!=='different'));
  assert.equal(next.scenes.length,5);assert.deepEqual(next.cast,state.cast);assert.equal(next.art,state.art);assert.equal(next.art_saved,true);
  assert.equal(artworkComplete(next,corrected),false);
  assert.equal(artworkComplete(updateArtwork(next,'draw_scene',{scene:scene('different')},corrected),corrected),true);
  assert.deepEqual(state,old);
  const textOnly=reviseStoryboard(six,{segments:[{seg:'different',text:'แก้เฉพาะคำบรรยายให้ตรงหลักฐาน'}]});
  assert.deepEqual(reconcileArtwork(six,textOnly,state).scenes,state.scenes.filter(scene=>scene.seg!=='different'),'narration-only correction invalidates that scene because cue timing may change');
});
