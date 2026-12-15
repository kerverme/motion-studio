import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Board,ParallaxSettings,cameras,effects,makeBoard,planInstruction,sceneBands,styles,transitions} from './parallax-board.js';

const brains={
  writing_brain:{provider:'openai',model:'gpt-6.3-astra',reasoning:'medium'},
  scene_brain:{provider:'anthropic',model:'claude-opus-4-6',reasoning:'max'}
};
const film=JSON.parse(readFileSync(new URL('../../lemo-worker/tests/fixtures/cats.json',import.meta.url),'utf8'));
function draft(count:number,overrides:Record<string,unknown>={}){
  const lines=['ภีมเห็นแสงที่ริมลำธาร','เขาค่อยก้าวไปในสายหมอก','แต่แล้วเขาเจอรอยเท้าในโคลน','เสียงน้ำดังจากอีกฟากหนึ่ง','พอโค้งสุดท้ายฝนก็หยุดตก'];
  const n=Math.min(count,12);
  const script=Array.from({length:n},(_,i)=>({
    id:'part'+(i+1),beat:i===0?'hook':i===n-1?'cta':i===n-2?'payoff':i===2?'rehook':'info',
    text:Array.from({length:Math.floor(count/n)+(i<count%n?1:0)},(_,j)=>lines[(i+j)%lines.length]).join('\n')
  }));
  const shots=script.map((s,i)=>({seg:s.id,visual:'ชายคนหนึ่งกำลังเดินเลียบริมธาร',action:'ก้าวข้ามหิน',camera:'ระดับสายตา',characters:i===2?['ภีม','หมิง']:['ภีม'],
    continuity:{from:'แสงค่อยสว่าง',to:'เห็นเงาใครที่สะพาน'}}));
  const scenes=script.map((s,i)=>({...film.creative.scenes[0],seg:s.id,location:i===2?'หมู่บ้าน':'ลำธาร',
    characters:shots[i].characters,
    elements:['background: sky','environment: river','subject: Phim','foreground: leaves'],
    sound:i===2?{decision:'ambience',cues:[{word:'รอยเท้า',occurrence:0,prompt:'Soft village wind'}]}:
      i===0?{decision:'effects',cues:[{word:'แสง',occurrence:0,prompt:'Soft chime'}]}:{decision:'silence',cues:[]}
  }));
  return {parallax:{settings:{...brains,...overrides}},draft:{title_th:'เส้นทางริมลำธาร'},
    storyboard:{script,shots,character_notes:'ภีม | ผอม | หน้ากลม | สั้น | เสื้อแดง | แดง | สามสิบ | มีไฝ',
    creative:{...film.creative,scenes}}};
}

test('All eight art presets and custom art propagate independently chosen brains and prompt constraints',()=>{
  assert.equal(styles.length,9);
  const arts=new Set<string>();
  for(const {id,name} of styles){
    const settings={style:id,...(id==='custom'?{custom_style:'Hand-carved wood print'}:{})};
    const board=makeBoard(draft(12,settings));
    assert.equal(board.style_bible.name,name);
    arts.add(board.style_bible.art);
    assert.deepEqual(board.settings.scene_brain,brains.scene_brain);
    assert.deepEqual(board.settings.writing_brain,brains.writing_brain);
    assert.equal(board.settings.resolution,'2K');
    assert.equal(board.settings.fps,30);
    for(const x of board.scenes){
      assert.ok(x.prompt.includes(board.style_bible.art));
      assert.match(x.prompt,/9:16.*captions/);
      assert.ok(x.prompt.includes(board.style_bible.depth));
      assert.ok(x.prompt.includes(board.style_bible.constraint));
      assert.ok(x.text.includes(x.keyword));
      assert.ok(x.layers.every((v,j)=>v.order===j+1&&v.id==='l'+(j+1)&&v.z===4-j));
      assert.equal(x.layers[3].motion,'sway');
      assert.equal(x.layers[2].motion,'breathe');
    }
    assert.deepEqual(Board.parse(JSON.parse(JSON.stringify(board))),board);
  }
  assert.equal(arts.size,styles.length);
});

test('Adaptive and manual durations preserve exact authored narration and support up to 42 cuts',()=>{
  for(const [duration,[lo,target,hi]] of Object.entries(sceneBands)){
    for(const count of [lo,target,hi]){
      const row=draft(count,{duration:+duration,scene_count:count===target?'auto':count});
      const board=makeBoard(row);
      assert.equal(board.scenes.length,count);
      assert.equal(board.scenes.at(-1)?.end,+duration);
      for(const line of row.storyboard.script){
        const shots=board.scenes.filter(x=>x.source_id===line.id);
        assert.equal(shots.map(x=>x.text).join('\n'),line.text);
      }
      board.scenes.forEach((x,i)=>{
        const prior=board.scenes[i-1];
        assert.equal(x.start,prior?.end||0);
        assert.ok(x.duration>0);
        assert.equal(x.transition_in,prior?.transition||'cut');
        if(prior&&prior.transition!=='cut')assert.equal(x.transition,'cut');
      });
      assert.ok(new Set(board.scenes.map(x=>x.camera)).size>=3);
      assert.ok(planInstruction(board.settings).includes(duration+' seconds'));
    }
  }
});

test('Prefer a complete phrase with narrative motion and retain the cue on the correct shot',()=>{
  const row=draft(5,{duration:30,scene_count:6});
  row.storyboard.script[2].text='เขาเห็นคนข้ามสะพาน แต่แล้วก็เจอรอยเท้าในโคลน';
  const group=makeBoard(row).scenes.filter(x=>x.source_id==='part3');
  assert.equal(group.length,2);
  assert.equal(group[0].text,'เขาเห็นคนข้ามสะพาน');
  assert.equal(group[0].ambience,'');
  assert.equal(group[1].keyword,'รอยเท้า');
  assert.equal(group[1].ambience,'Soft village wind');
  row.storyboard.script[2].text='เขาเจอรอยเท้าในโคลน';
  assert.throws(()=>makeBoard(row),/จังหวะตัด/);
  row.parallax.settings=Object.assign(row.parallax.settings,{scene_count:'auto'});
  assert.equal(makeBoard(row).scenes.length,5);
});

test('Recurring characters, project references and location IDs persist. One-offs consume no sheet',()=>{
  const reference='7'.repeat(64);
  const board=makeBoard(draft(12,{reference}));
  assert.deepEqual(board.characters.map(c=>c.name),['ภีม']);
  assert.equal(board.characters[0].clothes,'เสื้อแดง');
  assert.equal(board.characters[0].age,'สามสิบ');
  assert.deepEqual(board.scenes[2].references,[reference,'c01']);
  assert.equal(board.scenes[0].location_id,board.scenes[1].location_id);
  assert.notEqual(board.scenes[2].location_id,board.scenes[1].location_id);
  assert.equal(board.scenes[0].sfx,'Soft chime');
  assert.equal(board.scenes[0].ambience,'');
  assert.ok(board.scenes.some(x=>x.effect==='fog'));
  const objectStory=draft(12);
  for(const shot of objectStory.storyboard.shots)shot.characters=[];
  assert.deepEqual(makeBoard(objectStory).characters,[]);
});

test('Manual and auto depth, all supported cameras, effects and transitions work with both resolutions and rates',()=>{
  for(const layer_count of [3,4,5,6,7,8,9,10,11,12]){
    const board=makeBoard(draft(12,{layer_count,resolution:layer_count%2?'1K':'2K',fps:layer_count>4?60:30}));
    assert.equal(board.scenes[0].layers.length,layer_count);
    assert.equal(board.scenes[0].layers[0].alpha,'opaque');
    assert.ok(board.scenes[0].layers.slice(1).every(l=>l.alpha==='rgba'));
  }
  const row=draft(12);
  const items=['background: sky','subject: lighthouse','foreground: fog','environment: harbor','distant: islands','secondary: floating buoy'];
  row.storyboard.creative.scenes.forEach((s:{elements:string[]},i:number)=>{s.elements=items.slice(0,3+(i%4));});
  const board=makeBoard(row);
  assert.deepEqual(board.scenes.slice(0,4).map(x=>x.layers.length),[3,4,5,6]);
  for(const camera of cameras)assert.ok(makeBoard(draft(12,{camera})).scenes.every(x=>x.camera===camera));
  for(const effect of effects){board.scenes[0].effect=effect;assert.equal(Board.parse(board).scenes[0].effect,effect);}
  for(const transition of transitions){board.scenes[0].transition=transition;assert.equal(Board.parse(board).scenes[1].transition_in,transition);}
});

test('Edits update the affected cue, voice guidance and timings without changing the chosen visual prompt',()=>{
  const board=makeBoard(draft(12));
  const old=board.scenes[0];
  const draftEdit=structuredClone(board);
  draftEdit.scenes[0].text='วันนี้เราจะเล่าถึงปี 2569 และ AI จังหวะที่เขาหยุดหน้าประตูไม้';
  draftEdit.scenes[0].references=['e'.repeat(64)];
  draftEdit.scenes[1].start=178;
  const saved=Board.parse(draftEdit);
  assert.ok(saved.scenes[0].text.includes(saved.scenes[0].keyword));
  assert.notEqual(saved.scenes[0].keyword,old.keyword);
  assert.ok(saved.scenes[0].duration>old.duration);
  assert.equal(saved.scenes[1].start,saved.scenes[0].end);
  assert.equal(saved.scenes[0].prompt,old.prompt);
  assert.deepEqual(saved.scenes[0].references,old.references);
  assert.ok(saved.warnings.some(s=>s.includes('AI')&&s.includes('2569')));
  assert.ok(saved.warnings.some(s=>s.includes('วินาที')));
});

test('Disabled effects, character consistency, music and SFX cannot be injected via edits',()=>{
  const board=makeBoard(draft(12,{consistency:false,music:false,sfx:false,atmosphere:false,transitions:false}));
  assert.ok(!board.characters.length&&board.scenes.every(x=>!x.sfx&&!x.ambience&&!x.music&&x.effect==='none'&&x.transition==='cut'));
  for(const property of [{sfx:'spend'},{music:'spend'},{effect:'snow'},{transition:'match'},{characters:['c01']}]){
    const copy=structuredClone(board);
    Object.assign(copy.scenes[0],property);
    assert.equal(Board.safeParse(copy).success,false);
  }
});

test('Reject unverified options, invalid keys, depth order, source IDs, alpha and path injections',()=>{
  for(const options of [{reference:'../file'},{style:'custom'},{camera:'360'},{resolution:'4K'},{scene_count:9},{layer_count:13},
    {max_usd:Infinity},{max_usd:0},{voice_id:'../../exploit'},{scene_brain:{provider:'gemini',model:'gemini-4-hydrogen',reasoning:'max'}},
    {writing_brain:{provider:'gemini',model:'gemini-4-hydrogen',reasoning:'high'}}])
    assert.equal(ParallaxSettings.safeParse({...brains,...options}).success,false);
  const board=makeBoard(draft(12));
  for(const mutation of [{z:1},{order:2},{id:'../x'},{alpha:'rgba'},{motion:'sway'},{anchor:[1,1.1]},{safe_bound:1}]){
    const copy=structuredClone(board);
    Object.assign(copy.scenes[0].layers[0],mutation);
    assert.equal(Board.safeParse(copy).success,false);
  }
  board.scenes[1].id='s01';
  assert.equal(Board.safeParse(board).success,false);
});

test('A repeated trigger keeps its occurrence and native titles are separate from image pixels',()=>{
  const row=draft(12);
  row.storyboard.script[0].text='แสงแรกในคืนมืด แล้วก็มีแสงอีกครั้งหนึ่ง';
  row.storyboard.creative.scenes[0].sound.cues[0].occurrence=1;
  const board=makeBoard(row);
  assert.equal(board.scenes[0].keyword_occurrence,1);
  assert.deepEqual(board.scenes[0].overlay,{kind:'title',text:row.draft.title_th});
  assert.ok(!board.scenes[0].prompt.includes(row.draft.title_th));
  board.scenes[0].text='แสงที่สองหายไป';
  assert.equal(Board.parse(board).scenes[0].keyword_occurrence,0);
  board.scenes[0].overlay={kind:'fact',text:'ข้อเท็จจริง'.repeat(10)};
  assert.equal(Board.safeParse(board).success,false);
});

test('30-second production fixture retains natural voice estimates and keeps non-character costs separate',async()=>{
  const {sampleRow}=await import('../tests/parallax-sample.js');
  const row=sampleRow(),board=makeBoard(row);
  assert.equal(board.scenes.length,6);
  assert.equal(board.scenes.flatMap(x=>x.layers).length,18);
  assert.equal(board.scenes.filter(x=>x.sfx).length,3);
  assert.equal(board.scenes.filter(x=>x.ambience).length,2);
  assert.equal(board.characters.length,0);
  assert.deepEqual(board.warnings,[]);
});

test('Auto gives complex openings and reveals up to twelve real planes without padding simple shots',()=>{
  const row=draft(12);
  const depth=['background: sky','distant: hills','distant: lake','environment: trees','environment: hut',
    'environment: fence','subject: traveller','secondary: dog','secondary: goat','foreground: shrubs',
    'foreground: leaves','foreground: flowers'];
  for(const i of [0,1,10])row.storyboard.creative.scenes[i].elements=depth;
  const b=makeBoard(row);
  assert.deepEqual([0,1,2,10].map(i=>b.scenes[i].layers.length),[12,8,4,12]);
  assert.equal(b.scenes[0].layers.at(-1)?.id,'l12');
  assert.match(b.scenes[0].layers.at(-1)!.description,/flowers/);
  assert.match(b.scenes[1].layers.at(-1)!.description,/flowers/);
  assert.deepEqual(b.scenes[0].layers.map(l=>l.z),Array.from({length:12},(_,i)=>12-i));
});
