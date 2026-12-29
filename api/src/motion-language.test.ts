import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ACTS,CAMERAS,CUTS,GAUGES,LOUD,MOVES,VERBS,VERB_NAMES,motionLabels,motionPrompt,sceneMotions,withMotion} from './motion-language.js';
import {ARTWORK_TOOLS} from './art-batches.js';
import {buildPackage,Draft,sceneCode,systemPrompt} from './studio.js';

const PARTS = {enter:CUTS,text:MOVES,items:MOVES,camera:CAMERAS} as const;
type Part = keyof typeof PARTS;
/** A clip with one scene per action. */
const story = (actions:string[], change:(seg:string,i:number)=>Record<string,unknown> = () => ({})) => {
  const ids = actions.map((_,i) => `s${i+1}`);
  return {script:ids.map(id => ({id,text:'',beat:'info'})), storyboard:{shots:ids.map((seg,i) => ({seg,action:actions[i]}))}, scenes:ids.map((seg,i) => ({seg,type:'custom',...change(seg,i)}))};
};
const verbOf = (action:string) => sceneMotions(story([action])).get('s1')!.verb;

test('every verb offers at least two known movements for each part, and every movement belongs to some verb', () => {
  const offered:Record<Part,Set<string>> = {enter:new Set(),text:new Set(),items:new Set(),camera:new Set()};
  for (const name of VERB_NAMES) for (const part of Object.keys(PARTS) as Part[]) {
    const list:readonly string[] = VERBS[name][part];
    assert.ok(new Set(list).size >= 2 && new Set(list).size === list.length, `${name}.${part}: ${list}`);
    for (const one of list) { assert.ok((PARTS[part] as readonly string[]).includes(one), `${name}.${part}: ${one}`); offered[part].add(one); }
    assert.ok(list.some(one => !LOUD.has(one)), `${name}.${part} has a quiet choice`);
  }
  assert.deepEqual([...offered.enter].sort(), [...CUTS].sort());
  assert.deepEqual([...offered.camera].sort(), [...CAMERAS].sort());
  assert.deepEqual([...new Set([...offered.text,...offered.items])].sort(), [...MOVES].sort());
  assert.equal(new Set(VERB_NAMES.map(name => VERBS[name].th)).size, VERB_NAMES.length, 'the owner can tell the verbs apart');
});

test('the verb of a scene follows from its action, in Thai and in English', () => {
  const actions:Record<string,string> = {
    'นักปีนเขาค่อย ๆ ไต่ขึ้นหน้าผา':'climb', 'The climber pulls herself up the ladder':'climb',
    'แก้วหล่นจากโต๊ะ':'fall', 'He tumbles down the stairs':'fall',
    'เด็กวิ่งไปขึ้นรถเมล์':'run', 'She is running to the bus':'run',
    'ลุงเดินกลับบ้าน':'walk', 'เขาเดินเซไปมาแล้วมึนหัว':'stagger',
    'ช่วยกันผลักรถที่ดับ':'push', 'รถพุ่งชนเสา':'hit', 'กระจกแตกเป็นเสี่ยง':'break',
    'แม่ตกใจจนตาโต':'shock', 'หนาวจนตัวสั่นกลางหิมะ':'freeze', 'กระดาษถูกไฟไหม้':'burn', 'ไอศกรีมละลายคามือ':'melt',
    'เขางีบหลับบนโซฟา':'sleep', 'She falls asleep on the sofa':'sleep', 'เธอฝันถึงวัยเด็ก':'dream', 'ทั้งคู่กอดกันด้วยความรัก':'love',
    'สองคนพูดคุยกันที่โต๊ะ':'talk', 'นักสืบค้นหาเบาะแส':'search', 'นับจำนวนคนทีละคน':'count', 'นั่งรอคิวนานมาก':'wait',
    'หายใจเข้าลึก ๆ':'breathe', 'ปลาว่ายน้ำอยู่ใต้ทะเล':'swim', 'เทน้ำใส่แก้วแล้วดื่ม':'eat', 'วงล้อหมุนเร็วขึ้น':'spin',
    'หมอตรวจและทดสอบเลือด':'test', 'เอาสองใบมาเทียบข้างกัน':'compare', 'ช่างสร้างบ้านหลังใหม่':'build', 'พ่ออ่านใบเสร็จ':'read',
    'ฉีกตั๋วออกเป็นสองส่วน':'part', 'เขาโบกมือลาก่อนจากไป':'leave', 'เปิดประตูเข้าไปข้างในห้อง':'enter', 'ย้อนเวลากลับไป':'turn',
    'โทรศัพท์รวนเพราะถูกหลอก':'glitch', 'เด็กเล่นเกมสนุก':'play', 'ทุกคนดีใจฉลองชัยชนะ':'cheer', 'เปิดฝากล่องให้เห็นของข้างใน':'show',
    'ยื่นของขวัญให้พ่อ':'give', 'ต้นไม้เติบโตสูงขึ้น':'grow', 'แมวกลัวจนซ่อนใต้เตียง':'fear', 'เธอร้องไห้เสียใจ':'sad', 'เขาคิดก่อนตัดสินใจ':'think',
  };
  assert.deepEqual(Object.fromEntries(Object.keys(actions).map(action => [action,verbOf(action)])), actions);
  assert.deepEqual(VERB_NAMES.filter(name => name !== 'tell' && !Object.values(actions).includes(name)), [], 'every verb has an example');
});

test('words that only contain an action do not choose its verb', () => {
  const words:Record<string,string[]> = {
    fall:['ตกใจ','ตกลงกัน','ตกแต่งห้อง','ชาวตะวันตก','ฝนตก','แดดตก','พระอาทิตย์ตก','พอตกเย็น','นั่งตกปลา'], sleep:['แน่นอน','หนอน','ในห้องนอน','ในอนาคต','ประตูปิดตาย'],
    love:['รักษา','น่ารัก','รักบี้','ยืนกอดอก','ผ่าตัดหัวใจ','ประเด็นหัวใจสำคัญ'], run:['เป็นหนี้','ไม้หนีบผ้า','ถูกไล่ออก'], compare:['ทักษะ'], fear:['ปลอดภัย','ผีเสื้อ'],
    push:['ประชาชน','ความดันเลือด','ยกตัวอย่าง','ยกเลิกนัด','เขาดันลืมกระเป๋า','ฝนดันมาพอดี'], leave:['หลังจากไปหาหมอ'], hit:['ประชาชน','แต่อย่าลืม','ต่อยอดธุรกิจ','ประทับใจ'], stagger:['พลังงาน','แต่งงาน','คนงานในโรงงาน'],
    eat:['เท่าไหร่','ไหล่','ปรินต์','เลือดไหล','น้ำตาไหล','มากเกินไป','ลิงชิมแปนซี','ถนนคดเคี้ยว'], talk:['กระบอก','โทรทัศน์','โทรม','ใส่ทักซิโด','โทรศัพท์เครื่องใหม่'], sad:['น้ำตาล'],
    count:['สนับสนุน','นับถือ','นับตั้งแต่นั้น'], swim:['พลอย','ปลอย','ทะเลาะ','กลางทะเลทราย','พบว่ายิ่งมาก','คลื่นไส้','ร้านอาหารทะเล'], walk:['ก้าวร้าว'], think:['ทายาท','เลือกตั้ง','ง่ายกว่าที่คิด','แพงกว่าคิด'],
    enter:['หลวง','ภายในสามวัน','งานด้าน entertainment','เจาะจง'], part:['แตกต่าง','รถถึงสี่แยก'], break:['แตกต่าง','จังหวัดพังงา','เชื้อชาติแตกตื่น'], shock:['ช็อกโกแลต'],
    play:['ชื่อเล่น','เขาโดนเล่นงาน','เสียงหัวเราะเยาะ'], give:['เขายิ้ม','ขายหน้า','ยอดขายเดือนนี้'], cheer:['บะหมี่กึ่งสำเร็จรูป'], show:['ฝูงแกะ','กางเกง'], burn:['ชาวบ้านเดือดร้อน'],
  };
  for (const [verb,list] of Object.entries(words)) for (const word of list) assert.notEqual(verbOf(word), verb, word);
});

test('what does not happen does not choose the verb', () => {
  const pairs = [['ทีมไทยชนะ','ทีมไทยไม่เคยชนะเลย','cheer'],['เพื่อนคุยกัน','เพื่อนไม่คุยกันอีกเลย','talk'],['เด็กกลัว','เด็กไม่ค่อยกลัว','fear'],['เขาร้องไห้','อย่าร้องไห้','sad'],['He wins','He never wins','cheer']];
  for (const [does,doesNot,verb] of pairs) assert.deepEqual([verbOf(does),verbOf(doesNot)], [verb,'tell'], doesNot);
  // "รู้หรือไม่" (did you know) opens many clips, and a space ends a phrase: what follows does happen.
  const asked:Record<string,string> = {'รู้หรือไม่ นอนน้อยทำให้อ้วน':'sleep','จะรอดหรือไม่ วิ่งสุดแรงเกิด':'run','รู้หรือไม่ว่าเขากลัวผี':'fear','เชื่อหรือไม่นอนน้อยทำให้อ้วน':'sleep','เธอส่ายหน้าว่าไม่ ร้องไห้อยู่คนเดียว':'sad','He does not run':'tell','They don\'t win':'tell'};
  assert.deepEqual(Object.fromEntries(Object.keys(asked).map(line => [line,verbOf(line)])), asked);
  assert.equal(verbOf('เขาลองกี่ครั้งก็ไม่สำเร็จ'), 'sad');
  assert.equal(verbOf('ไม่จริงเลย'), 'glitch');
});

test('of two actions that weigh the same the first one chooses the verb', () => {
  const both:Record<string,string> = {'ทุเรียนหล่นใส่หัวคนเดินผ่าน':'fall','เขาเดินชนต้นไม้จนล้ม':'walk','คุณยายตกบันได':'fall','เธอร้องไห้ตอนอ่านจดหมาย':'sad','เธออ่านจดหมายแล้วร้องไห้':'read'};
  assert.deepEqual(Object.fromEntries(Object.keys(both).map(action => [action,verbOf(action)])), both);
  const plan = (action:string, beat:string, narration:string) => {
    const d:any = story([action]); d.storyboard.shots[0].motion_beats = [{action:beat}]; d.script[0].text = narration;
    return sceneMotions(d).get('s1')!.verb;
  };
  assert.equal(plan('', 'ตอนบ่ายวันนั้นเธอเดินออกไป', 'นอนนานไปหน่อย'), 'walk', 'what the shot shows comes before the narration, wherever the word stands in them');
  assert.equal(plan('ตอนบ่ายวันนั้นเธอเดินออกไป', 'นอน', 'นอนนานไปหน่อย'), 'sleep', 'but two places weigh more than one');
  assert.equal(plan('ปีนเขา', '', 'นับ นับ นับ แล้วก็นับ'), 'climb', 'a word that is said again weighs no more');
  assert.equal(plan('ปีนแล้วไต่ต่อไป', '', 'เธอวิ่ง รีบ เร่ง หนี'), 'climb', 'and a list of words no more than two of them');
});

test('a name that reads like an action does not decide how the clip moves', () => {
  const actions = ['ฝันยืนอยู่หน้าร้าน','ฝันเดินไปหาเพื่อน','ฝันนับเงินในมือ'];
  const verbs = (d:Parameters<typeof sceneMotions>[0]) => [...sceneMotions(d).values()].map(m => m.verb);
  assert.ok(verbs(story(actions)).includes('dream'), 'without the name in the cast the word counts');
  assert.deepEqual(verbs({...story(actions),cast:[{name:'ฝัน'}]}), ['tell','walk','count']);
  const planned = story(actions);
  assert.deepEqual(verbs({...planned,storyboard:{shots:planned.storyboard.shots.map(s => ({...s,characters:['ฝัน']}))}}), ['tell','walk','count']);
});

test('the verb directly behind a name is found, though no dictionary knows the name', () => {
  const said:Record<string,[string,string]> = {'บอยกลัวผี':['บอย','fear'],'โอ๊ตกลัวผี':['โอ๊ต','fear'],'ตั้มตกใจมาก':['ตั้ม','shock'],'อั้มนอนบนโซฟา':['อั้ม','sleep'],'นิกว่ายข้ามคลอง':['นิก','swim'],'แล้วแนนกับบีมร้องไห้':['บีม','sad'],'บอยกับแม่ของบอยกลัวผี':['บอย','fear']};
  const inCast = (d:Record<string,unknown>) => Object.fromEntries(Object.keys(said).map(line => {
    const plan = story([line]), name = said[line][0];
    return [line,sceneMotions(d.cast ? {...plan,cast:[{name}]} : {...plan,storyboard:{shots:plan.storyboard.shots.map(s => ({...s,characters:[name]}))}}).get('s1')!.verb];
  }));
  const expected = Object.fromEntries(Object.entries(said).map(([line,[,verb]]) => [line,verb]));
  assert.deepEqual(inCast({cast:true}), expected);
  assert.deepEqual(inCast({cast:false}), expected);
  // A short name stands inside many words; they are read as before.
  assert.deepEqual([...sceneMotions({...story(['ในตู้มีแก้วหล่น','เขาปีนกำแพง','ยายกอดหลาน (มา)']),cast:[{name:'แก'},{name:'ปี'},{name:'ย'},{name:'(มา'}]}).values()].map(m => m.verb), ['fall','climb','love']);
});

test('a scene without any action moves by its place in the story', () => {
  const beats = ['hook','info','rehook','payoff','cta'];
  const d = {script:beats.map(beat => ({id:beat,beat,text:'สิ่งนี้มีอยู่จริง'})), scenes:beats.map(seg => ({seg}))};
  assert.deepEqual([...sceneMotions(d)].map(([seg,m]) => [seg,m.verb]), [['hook','show'],['info','tell'],['rehook','turn'],['payoff','show'],['cta','talk']]);
});

/** Repeatable choice of invented stories. */
const random = (seed:number) => () => { seed = (seed*1103515245+12345) % 2147483648; return seed/2147483648; };
const ACTIONS = ['ปีนเขา','ตกบันได','วิ่งหนี','เดินเล่น','ผลักรถ','ชนกำแพง','กระจกแตก','ตกใจ','หนาวสั่น','ไฟไหม้','ละลาย','นอนหลับ','ฝัน','กอดกัน','คุยกัน','ค้นหา','นับเงิน','นั่งรอคิว','หายใจ','ว่ายน้ำ','ดื่มน้ำ','หมุนตัว','ทดลอง','เปรียบเทียบ','สร้างบ้าน','อ่านหนังสือ','ฉีกกระดาษ','ลาก่อน','เปิดประตู','ย้อนกลับ','ปลอมตัว','เล่นเกม','ดีใจ','เฉลย','ให้ของขวัญ','เติบโต','กลัว','ร้องไห้','คิด','มีของชิ้นหนึ่ง'];

test('neighbouring scenes never share a cut, a word movement, a card movement or a camera, whatever the story', () => {
  const next = random(7), seen = new Set<string>();
  for (let n=0; n<400; n++) {
    const repeat = next() < .3 ? ACTIONS[Math.floor(next()*ACTIONS.length)] : '';       // three in ten clips do the same thing in every scene
    const actions = Array.from({length:3+Math.floor(next()*8)}, () => repeat || ACTIONS[Math.floor(next()*ACTIONS.length)]);
    const wish = (part:Part) => next() < .3 ? {[part]:PARTS[part][Math.floor(next()*PARTS[part].length)]} : {};
    const d = story(actions, () => next() < .5 ? {motion:{verb:VERB_NAMES[Math.floor(next()*VERB_NAMES.length)],...wish('enter'),...wish('text'),...wish('items'),...wish('camera')}} : {});
    const motions = [...sceneMotions(d).values()];
    assert.equal(motions.length, actions.length);
    motions.forEach((m,i) => {
      seen.add([m.enter,m.text,m.items,m.camera].join(' '));
      for (const part of Object.keys(PARTS) as Part[]) {
        assert.ok((PARTS[part] as readonly string[]).includes(m[part]), `${part}: ${m[part]}`);
        if (i) assert.notEqual(m[part], motions[i-1][part], `${part} of scene ${i+1} in ${actions}`);
      }
    });
    assert.deepEqual([...sceneMotions(structuredClone(d)).values()], motions, 'the same draft always moves the same way');
  }
  assert.ok(seen.size > 800, `only ${seen.size} different combinations`);
});

test('two loud cuts, words or cameras never follow each other unless the drawing brain asks for it', () => {
  const next = random(11), loud = VERB_NAMES.filter(name => LOUD.has(VERBS[name].enter[0]));
  let after = 0;
  for (let n=0; n<300; n++) {
    const verbs = Array.from({length:8}, () => (next() < .7 ? loud : VERB_NAMES)[Math.floor(next()*(next() < .5 ? 3 : loud.length))]);
    const motions = [...sceneMotions(story(verbs, (_,i) => ({motion:{verb:verbs[i]}}))).values()];
    motions.forEach((m,i) => { for (const part of Object.keys(PARTS) as Part[]) if (i && LOUD.has(motions[i-1][part])) {
      after++; assert.ok(!LOUD.has(m[part]), `${part} of scene ${i+1}: ${motions[i-1][part]}, ${m[part]} in ${verbs}`);
    } });
  }
  assert.ok(after > 1000, `only ${after} loud neighbours looked at`);
  const asked = {verb:'break',enter:'shatter',text:'burst',items:'smash',camera:'shake'};
  assert.deepEqual([...sceneMotions(story(['ชน','แตก'], (_,i) => ({motion:i ? asked : {verb:'hit'}}))).values()][1], asked);
});

test('a clip about one thing still uses several cuts, and different clips about it differ', () => {
  const same = story(Array(6).fill('เขาเดินไปตามถนน'));
  assert.ok(new Set([...sceneMotions(same).values()].map(m => m.enter)).size >= 3);
  const clip = (text:string) => { const d = story(['ปีนเขา','พักเหนื่อย','ปีนต่อ','ถึงยอด']); d.script.forEach(s => { s.text = text; }); return JSON.stringify([...sceneMotions(d).values()].map(m => [m.enter,m.text,m.items,m.camera])); };
  assert.ok(new Set(['หนึ่ง','สอง','สาม','สี่','ห้า','หก'].map(clip)).size >= 3);
});

test('a verb that comes back later in the clip moves in another way', () => {
  for (const verb of VERB_NAMES) {
    const [first,between,again] = [...sceneMotions(story(['หนึ่ง','สอง','สาม'], (_,i) => ({motion:{verb:i===1 ? 'think' : verb}}))).values()];
    for (const part of Object.keys(PARTS) as Part[]) if (!(VERBS[verb][part] as readonly string[]).includes(between[part]))
      assert.notEqual(again[part], first[part], `${part} of ${verb}`);
  }
});

test('the choice of the drawing brain counts, an unknown one is ignored, and nothing refuses the plan', () => {
  const asked = {verb:'swim',enter:'shatter',text:'glitch',items:'smash',camera:'crash'};
  assert.deepEqual(sceneMotions(story(['ปีนเขา'], () => ({motion:asked}))).get('s1'), asked);
  const twice = [...sceneMotions(story(['ปีนเขา','ปีนเขา'], () => ({motion:asked}))).values()];
  assert.deepEqual(twice[0], asked);
  for (const part of Object.keys(PARTS) as Part[]) {
    assert.notEqual(twice[1][part], asked[part], 'the same wish twice in a row gives way');
    assert.ok((VERBS.swim[part] as readonly string[]).includes(twice[1][part]));
  }
  const plain = sceneMotions(story(['ปีนเขา'])).get('s1');
  for (const motion of [null,'climb',7,[],{},{verb:'moonwalk'},{verb:'__proto__',enter:'constructor',text:5,items:null,camera:{}},{verb:['climb']},{camera:'iris',enter:'push'}])
    assert.deepEqual(sceneMotions(story(['ปีนเขา'], () => ({motion}))).get('s1'), plain, JSON.stringify(motion));
  assert.deepEqual([...sceneMotions({scenes:[]})], []);
  assert.equal((withMotion({scenes:[{seg:'a',type:'custom'}]}).scenes[0] as any).motion.verb, 'tell');
});

test('the owner approves the movements of the preview, not newly chosen ones', () => {
  const d = story(['ปีนเขา','ตกใจ','นอนหลับ']), seen = [{seg:'s1',motion:{verb:'eat',enter:'splash',text:'wave',items:'swim',camera:'right'}},{seg:'s2'},{seg:'s3',motion:{verb:'think'}}];
  const shown = withMotion(d,seen);
  assert.deepEqual(shown.scenes.map(s => (s as any).motion), [seen[0].motion,undefined,seen[2].motion]);
  assert.ok(!('motion' in shown.scenes[1]), 'a preview from before the movements stays without them');
  assert.deepEqual(d.scenes.map(s => 'motion' in s), [false,false,false], 'the draft itself is not changed');
  assert.deepEqual(withMotion(withMotion(d)), withMotion(d), 'a finished draft keeps its movements');
});

const code = 'def draw(c,t,p):\n  c.circle(540+t*5,1150,100,"teal")';
test('the finished clip gets the movements with its scenes, and the package names the real cut', () => {
  const script = [['up','เขาปีนขึ้นยอดเขา','hook'],['cold','ลมแรงจนหนาวสั่น','info'],['nap','แล้วก็นอนหลับ','info'],['end','เพื่อนถามว่าเป็นอะไร','cta']].map(([id,text,beat]) => ({id,text,beat}));
  const draft = withMotion(Draft.parse({story_mode:'general',title_th:'ปีนเขา',script,
    scenes:script.map(({id}) => ({seg:id,type:'custom',code})),sources:[{url:'https://example.org',publisher:'test',published:'2026',claim:'test'}],claims:[{text:'ตัวอย่างสมมติ',kind:'assumption',source_ids:[]}],captions:{instagram:'x',facebook:'x',tiktok:'x',youtube:'x',twitter:'x'}}));
  assert.deepEqual(draft.scenes.map((s:any) => s.motion.verb), ['climb','freeze','sleep','talk']);
  const spec = JSON.parse(JSON.parse(sceneCode(draft).match(/SPEC = json\.loads\((.*)\)\nSCENES/)![1]));
  assert.deepEqual(spec.scenes.map((s:any) => s.motion), draft.scenes.map((s:any) => s.motion));
  assert.deepEqual((buildPackage('ปีนเขา',draft,[]).storyboard as any[]).map(s => s.transition), draft.scenes.map((s:any) => s.motion.enter));
  const old = {...draft,scenes:draft.scenes.map(({motion,...scene}:any) => scene)};
  assert.deepEqual((buildPackage('ปีนเขา',old,[]).storyboard as any[]).map(s => s.transition), Array(4).fill('iris'));
  assert.ok(!sceneCode(old).includes('motion\\\\\\"'), 'a clip from before the movements stays as it was');
});

test('the drawing brain is asked for one verb per scene and told how bodies and gauges move', () => {
  const scene = (ARTWORK_TOOLS.find(tool => tool.name === 'draw_scene')!.input_schema as any).properties.scene;
  assert.ok(scene.required.includes('motion'));
  assert.deepEqual(scene.properties.motion.properties.verb.enum, VERB_NAMES);
  assert.deepEqual(Object.fromEntries(Object.keys(PARTS).map(part => [part,scene.properties.motion.properties[part].enum])), PARTS);
  assert.deepEqual(scene.properties.motion.required, ['verb']);
  // Drafts of the community have no classic layouts (version 0), but their scenes move the same way.
  for (const mode of ['name_story','general'] as const) for (const version of [0,1] as const) {
    const prompt = systemPrompt({fc:false,ws:true},mode,version,version);
    assert.equal(prompt.split(motionPrompt()).length, 2, 'the movement is explained once');
    for (const name of [...ACTS,...GAUGES,...VERB_NAMES]) assert.match(prompt, new RegExp(`\\b${name}\\b`));
    assert.match(prompt, /c\.meter\([^)]*bad="low"\)/);
    assert.match(motionPrompt(), /bad="high"/);
    assert.match(prompt, /timed points \(numbers, tuples or colours;/);
    // These lines made every clip move alike.
    assert.doesNotMatch(prompt, /subtle ambient motion|iris scene transitions|bouncy word-timed|sliding lists|Reuse the original engine's fonts, card animation|Avoid requiring complex full-body acting|a little life with osc/);
  }
});

test('Lemo and Parallax draw with other engines and hear nothing about these movements', () => {
  for (const engine of [{lemo:true},{lemo:true,parallax:true}]) for (const mode of ['name_story','general'] as const) {
    const prompt = systemPrompt({fc:false,ws:true,...engine},mode,1);
    assert.match(prompt, /Continue subtle ambient motion between meaningful movements\./);
    assert.doesNotMatch(prompt, /## Movement|motion:\{verb|Between them only what moves in life|c\.meter/);
  }
});

test('the page names the movement of a scene in Thai, and says nothing about clips from before', () => {
  assert.deepEqual(motionLabels([{seg:'peak',motion:{verb:'climb'}},{seg:'old'},{seg:'odd',motion:{verb:'moonwalk'}},null]), {peak:VERBS.climb.th});
  assert.deepEqual(motionLabels(undefined), {});
});
