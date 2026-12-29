import {after,before,test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {Hono} from 'hono';
import {PGlite} from '@electric-sql/pglite';
import {CreativeSettings} from './creative.js';
import {board,directed,words} from '../tests/clip-length-board.js';

// Every provider request is answered by the stub below. The database is the real schema in memory.
process.env.MOTION_LLM_PROVIDER='openai';
process.env.OPENAI_API_KEY='mock-only';
process.env.OPENAI_BASE_URL='https://planner-fixture.invalid';
process.env.MOTION_OPENAI_WEB_SEARCH='true';
delete process.env.FIRECRAWL_API_KEY;
const {registerStudio}=await import('./studio.js');

const db=new PGlite();
// The worker that draws the previews: `polls` is how often the planner has to look before the pictures are there. It draws one
// preview at a time, and first `ahead` looks long another one; it never comes to this one when `polls` is Infinity.
let polls=0,looks=0,ahead=0;
const query=async(sql:string,args:any[]=[])=>{
  if(sql.startsWith('SELECT status, result FROM art_checks')){
    looks++;
    if(looks===ahead)await db.query("UPDATE art_checks SET status='done' WHERE status='running'");
    if(looks<ahead+polls)return {rows:[{status:looks<ahead||polls===Infinity?'pending':'running',result:null}],rowCount:1};
    const {payload}=(await db.query<any>('SELECT payload FROM art_checks WHERE id=$1',args)).rows[0];
    return {rows:[{status:'done',result:{...(payload.presentation_version?{presentation_version:1}:{}),scenes:payload.scenes.map((s:any)=>({seg:s.seg,errors:[],
      frames:Array(s.seg==='s1'?3:2).fill('ZnJhbWU='),...(payload.motion_review?{motion:{complete:true,samples:3},motion_strip:'ZnJhbWU='}:{})}))}}],rowCount:1};
  }
  const r=await db.query<any>(sql,args);
  return {...r,rowCount:r.affectedRows??r.rows.length};
};
const timer=globalThis.setTimeout;
before(async()=>{
  // The delayed workspace inbox import must never add drafts to this database, and nobody waits for a preview here.
  globalThis.setTimeout=((fn:any,ms?:number,...args:any[])=>ms===8000?undefined:timer(fn,ms===1500?0:ms,...args)) as typeof setTimeout;
  const dir=new URL('../migrations/',import.meta.url);
  for(const f of readdirSync(dir).filter(f=>f.endsWith('.sql')).sort())await db.exec(readFileSync(new URL(f,dir),'utf8'));
});
after(async()=>{globalThis.setTimeout=timer;await db.close();});

const code='def draw(c,t,p):\n  c.grad("sky","cream")\n  c.rect(0,1200,1080,720,"cream")';
const draw=(...segs:string[]):Call[]=>segs.map(seg=>['draw_scene',{scene:{seg,type:'custom',code}}]);
const SOURCE='https://example.org/light';
const metadata={title_th:'แสงที่เปลี่ยนไปบนผิวน้ำ',angle:'เรื่องสมมติของแสง',format:'mystery',
  sources:[{url:SOURCE,publisher:'Example',published:String(new Date().getUTCFullYear()),claim:'แสงสะท้อนบนผิวน้ำ',confidence:'low'}],
  claims:[{text:'เรื่องนี้เป็นเหตุการณ์สมมติ',kind:'assumption',source_ids:[]}],captions:{facebook:'แสง',instagram:'แสง',tiktok:'แสง',youtube:'แสง',twitter:'แสง'}};

// What the page asks for in every new Classic draft: directed movement, the presentation of today and concrete subjects.
const created={director_version:1,presentation_version:1,presenter_kind:'context'};
const graphics:Record<string,unknown>={hook:{type:'hook',lines:[{text:'แสง'}]},illustration:{type:'illustration'},
  list:{type:'list',items:[{text:'แสง',at:'กก'},{text:'น้ำ',at:'กก'}]},outro:{type:'outro',lines:[{text:'แสง',at:'กก'}],icon_at:'กก'}};
const paint=(shots:{seg:string;layout:string}[]):Call[]=>shots.map(({seg,layout})=>['draw_scene',{scene:{seg,type:'custom',code,motion:{verb:'ripple'},
  depicted_subjects:['light'],graphic:graphics[layout],...(layout==='hook'||layout==='outro'?{}:{headline:{text:'แสง'}})}}]);
const reviewed=(script:{id:string}[])=>({...metadata,motion_review:'s1 and s2 show the reflection moving to the left and breaking up in the wind.',
  sfx:script.map((s,i)=>({sfx:['pop','whoosh','ding'][i%3],seg:s.id,at:'กก',gain:.35,purpose:'A drop hits the water in the picture'}))});

const settings=CreativeSettings.parse({engine:'classic'});
const classic={engine:'classic',settings,drawing_reasoning:'high'};
const seed=async(target_seconds:number,fields:Record<string,unknown>={})=>{
  const row:Record<string,unknown>={topic:'แสงบนผิวน้ำ',status:'queued',model:'gpt-6.2-sol',reasoning:'high',story_mode:'general',creative:classic,target_seconds,
    research:[{kind:'web',at:new Date().toISOString(),queries:['light'],results:[{url:SOURCE,title:'Light',published:null}]}],...fields};
  const keys=Object.keys(row);
  return (await query(`INSERT INTO drafts(${keys}) VALUES(${keys.map((_,i)=>'$'+(i+1))}) RETURNING id`,
    keys.map(k=>row[k]&&typeof row[k]==='object'?JSON.stringify(row[k]):row[k]))).rows[0].id as string;
};
const read=async(id:string):Promise<Record<string,any>&{lines:string[]}>=>{
  const row=(await query('SELECT * FROM drafts WHERE id=$1',[id])).rows[0];
  return {...row,lines:(row.log||[]).map((l:any)=>l.msg)};
};

type Call=[name:string,input:unknown];
type Turn=(body:any)=>Call|Call[]|null|Promise<Call|Call[]|null>;
const completed=(n:number,answer:Call|Call[]|null,tokens:number)=>answer===null
  ?{id:'resp_'+n,status:'failed',error:{code:'content_policy'}}
  :{id:'resp_'+n,status:'completed',usage:{input_tokens:tokens,output_tokens:8},output:(typeof answer[0]==='string'?[answer as Call]:answer as Call[])
    .map(([name,input],i)=>({type:'function_call',id:`fc_${n}_${i}`,call_id:`call_${n}_${i}`,name,arguments:JSON.stringify(input)}))};
const register=async(plannerFetch:typeof fetch,plannerNow?:()=>number,estimate=0)=>{
  let sweep!:Promise<void>;
  const app=new Hono();
  registerStudio(app,{query,connect:async()=>({query,release(){}})} as any,{guard:async(_c,next)=>next(),plannerFetch,plannerNow,
    plannerSession:work=>sweep=work({query} as any),createJob:async()=>{throw Error('Planning must not start production');},
    validate:()=>[],researchFreshness:()=>[],estimateCredits:()=>estimate});
  await sweep;
  return app;
};
/** Runs one queued draft to its end. Each turn sees the request the planner sent and answers it; null is a provider failure. */
const run=async(id:string,turns:Turn[],tokens:number|number[]=100)=>{
  const requests:any[]=[];
  let failure:unknown;
  looks=0;
  await register((async(_url:unknown,init:any)=>{
    try{
      requests.push(JSON.parse(String(init.body)));
      const turn=turns[requests.length-1];
      assert.ok(turn,'Unexpected extra provider request '+requests.length);
      const used=typeof tokens==='number'?requests.length===1?tokens:100:tokens[requests.length-1]??100;
      return Response.json(completed(requests.length,await turn(requests.at(-1)),used));
    }catch(e){failure??=e;throw e;}
  }) as typeof fetch);
  if(failure)throw failure;
  assert.equal(requests.length,turns.length,JSON.stringify((await read(id)).lines));
  return read(id);
};
const answered=(body:any):string[]=>body.input.filter((i:any)=>i.type==='function_call_output').map((i:any)=>i.output);
const tools=(body:any):string[]=>body.tools.map((t:any)=>t.name??t.type);
const said=(body:any)=>JSON.stringify(body.input.filter((i:any)=>i.role==='user'));
const plan=(input:unknown):Turn=>()=>['plan_story',input];
const idle:Turn=()=>[];
const stop:Turn=()=>null;
const lengthLines=(lines:string[])=>lines.filter(l=>/ความยาว/.test(l)&&!/^รอบที่|^ล้มเหลว/.test(l));
const segments=(count:number,chars:number)=>board(count,chars).script.slice(1).map(s=>({seg:s.id,text:s.text}));

test('a Classic script of the wrong length goes back before anything is drawn and is repaired in the same conversation',async()=>{
  const source='เรื่องเล่าของเจ้าของเพจ '.repeat(20)+'จบเรื่อง';
  const id=await seed(90,{source_text:source});
  const row=await run(id,[
    body=>{
      assert.match(body.instructions,/## Clip length: the owner chose about 90 seconds/);assert.doesNotMatch(body.instructions,/45–75/);
      assert.ok(tools(body).includes('draw_scene'));
      return ['plan_story',board(10,50)];   // 490 characters, about 45 seconds
    },
    async body=>{
      const [list]=answered(body);
      assert.match(list,/^ERROR: Script check: this storyboard is kept as a working copy/);
      assert.match(list,/clip length: the narration has 490 characters without spaces and runs about 45 seconds; the owner chose about 90 seconds, which is 860–1110 characters, so add 370–620 characters/);
      for(const name of ['draw_character','save_art','draw_scene','submit_episode'])assert.ok(!tools(body).includes(name),name+' waits for the right length');
      for(const name of ['plan_story','revise_story','web_search','read_page','read_source_material'])assert.ok(tools(body).includes(name),name+' may be needed for more story');
      assert.ok(said(body).includes('จบเรื่อง'),'The original source stays in the conversation until the script fits');
      const saved=await read(id);
      assert.equal(saved.status,'writing');assert.equal(saved.storyboard.script.length,10);assert.deepEqual(saved.artwork.scenes,[]);
      return ['revise_story',{segments:segments(10,95)}];   // 895 characters, about 81 seconds
    },
    body=>{
      const saved=JSON.parse(answered(body)[1]);
      assert.equal(saved.status,'saved');assert.equal(saved.missing_scenes.length,10);
      assert.ok(tools(body).includes('draw_scene')&&tools(body).includes('submit_episode'));
      assert.ok(!said(body).includes('จบเรื่อง'),'Now the raw source leaves the drawing requests, as for every draft');
      return stop(body);
    }]);
  assert.equal(row.storyboard.script[1].text.length,95);
  assert.deepEqual(lengthLines(row.lines),['ตรวจบทก่อนวาดภาพ พบ 1 จุดที่ต้องแก้ · ส่งกลับให้สมองเขียนบทแก้ครั้งที่ 1: บทยาวราว 45 วินาที แต่เลือกความยาวคลิปไว้ 1 นาทีครึ่ง (จบราว 1:18–1:40 นาที)']);
  assert.ok(row.lines.some(l=>/^รอบที่ 2: แก้บทให้ตรงความยาวที่เลือกก่อนวาดภาพ/.test(l)));
  assert.ok(!row.lines.some(l=>/ขัดข้อง/.test(l)),'A returned plan is not a broken tool');
});

test('drawings in the same answer as a script that goes back are not kept, so that trying again begins with the script',async()=>{
  // A brain may send several calls in one answer.
  const far=board(10,50),both:Turn=()=>[['plan_story',far],...draw('s1','s2')];
  const row=await run(await seed(120),[both,body=>{
    const [list,...drawings]=answered(body);
    assert.match(list,/^ERROR: Script check/);
    assert.equal(drawings.length,2);for(const answer of drawings)assert.match(answer,/^ERROR: Not saved: the script above goes back first/);
    return both(body);
  },both,both,both]);
  assert.match(row.error,/^หยุดก่อนวาดภาพ: .*ยังไม่ได้เริ่มวาดภาพ/);assert.deepEqual(row.artwork.scenes,[]);
  await run(await seed(120,{storyboard:row.storyboard,artwork:row.artwork}),[body=>{
    assert.match(said(body),/Script check/);assert.ok(!tools(body).includes('draw_scene'));
    return stop(body);
  }]);
  // A clip of 30 seconds with everything in one answer: its script is a little short.
  const ids=['s1','s2','s3','s4','s5'];
  await run(await seed(30),[()=>[['plan_story',board(5,50)],...draw(...ids),['submit_episode',metadata]],body=>{
    assert.equal(body.tool_choice,'auto');assert.equal(answered(body).filter(a=>/^ERROR: Not saved/.test(a)).length,6);
    return ['plan_story',board(5,60)];
  },body=>{
    assert.deepEqual(JSON.parse(answered(body).at(-1)!).missing_scenes,ids);
    return stop(body);
  }]);
});

test('drawings beside a repair that passes its check are kept: they are paid for',async()=>{
  const good=board(11,95),ids=good.script.map(s=>s.id);
  // Behind a plan, and behind a revision that follows a plan that goes back in the same answer.
  for(const repair of [[['plan_story',good]],[['plan_story',board(11,75)],['revise_story',{segments:segments(11,95)}]]] as Call[][]){
    const row=await run(await seed(90),[plan(board(9,95)),body=>{
      assert.ok(!tools(body).includes('draw_scene'));
      return [...repair,...draw(...ids)];
    },body=>{
      assert.deepEqual(answered(body).slice(1+repair.length).filter(a=>/^ERROR/.test(a)),[]);
      return stop(body);
    }]);
    assert.deepEqual(row.artwork.scenes.map((s:any)=>s.seg).sort(),[...ids].sort());
  }
});

test('a script a little off goes back twice and is then drawn as written; the owner reads what is left',async()=>{
  const near=board(9,95);   // 800 characters: 60 short of the range, close enough to draw
  const row=await run(await seed(90),[plan(near),plan(near),plan(near),body=>{
    assert.deepEqual(answered(body).map(o=>/^ERROR: Script check/.test(o)),[true,true,false]);
    assert.ok(tools(body).includes('draw_scene'));
    return stop(body);
  }]);
  const lines=lengthLines(row.lines);
  assert.equal(lines.length,3);assert.match(lines[1],/^ตรวจบทก่อนวาดภาพ .*แก้ครั้งที่ 2: /);
  assert.match(lines[2],/^บทยังเหลือ 1 จุดที่ไม่พอดี แต่ใกล้พอให้วาดต่อ: บทยาวราว 1 นาที 13 วินาที แต่เลือกความยาวคลิปไว้ 1 นาทีครึ่ง/);
});

test('a script of the chosen length also needs its re-hooks before anything is drawn; for one minute they are read at the end',async()=>{
  // The right length, but nothing holds the viewers between the opening and the end.
  const flat=(count:number)=>{const b=board(count,95);for(const s of b.script)if(s.beat==='rehook')s.beat='info';return b;};
  const row=await run(await seed(90),[plan(flat(10)),
    body=>{
      const [list]=answered(body);
      assert.match(list,/^ERROR: Script check: .*\n- no re-hook for 6\d\.\d s after "s1"/);assert.doesNotMatch(list,/clip length: the narration has|Never pad/);
      assert.ok(!tools(body).includes('draw_scene')&&!tools(body).includes('submit_episode'));
      return ['revise_story',{segments:board(10,95).script.filter(s=>s.beat==='rehook').map(s=>({seg:s.id,beat:'rehook'}))}];
    },
    body=>{assert.equal(JSON.parse(answered(body)[1]).missing_scenes.length,10);assert.ok(tools(body).includes('draw_scene'));return stop(body);}]);
  assert.match(row.lines.find(l=>/^ตรวจบทก่อนวาดภาพ/.test(l))!,/พบ 1 จุดที่ต้องแก้ .*: หลังฉาก s1 ไม่มีช่วงดึงกลับนาน 6\d\.\d วินาที \(ไม่ควรเกิน 15\)$/);
  // Both faults come back in one answer, so that repairing one cannot hide the other.
  await run(await seed(120),[plan(flat(10)),body=>{assert.match(answered(body)[0],/\n- clip length: the narration has .*\n- no re-hook for/);return stop(body);}]);
  await run(await seed(60),[plan(flat(8)),body=>{assert.equal(JSON.parse(answered(body)[0]).status,'saved');return stop(body);}]);
});

test('a script far from the chosen length is never drawn: the draft stops, and trying again begins with its repair',async()=>{
  const far=board(9,60);
  const id=await seed(120);
  const row=await run(id,[plan(far),plan(far),plan(far),plan(far),plan(far)]);
  assert.equal(row.status,'failed');
  assert.equal(row.error,'หยุดก่อนวาดภาพ: บทยังยาวราว 48 วินาที ไม่ถึงความยาวที่เลือกไว้ 2 นาที (จบราว 1:45–2:08 นาที) · บทเก็บไว้แล้วและยังไม่ได้เริ่มวาดภาพ · กด “ลองใหม่” ให้สมองแก้บทนี้ต่อ หรือสั่งเขียนใหม่ด้วยความยาวอื่น');
  assert.equal(lengthLines(row.lines).length,4);
  assert.deepEqual(row.artwork.scenes,[]);assert.equal(row.storyboard.script.length,9);

  const again=await run(await seed(120,{storyboard:row.storyboard,artwork:row.artwork,creative:row.creative}),[
    body=>{
      assert.match(said(body),/Script check: this storyboard is kept as a working copy.*so add 650–910 characters/);
      assert.doesNotMatch(said(body),/Only draw missing pieces/);assert.match(said(body),/Saved plan/);
      assert.ok(!tools(body).includes('draw_scene')&&!tools(body).includes('submit_episode'));
      return ['plan_story',board(13,95)];   // 1,180 characters
    },
    body=>{assert.equal(JSON.parse(answered(body)[0]).missing_scenes.length,13);assert.ok(tools(body).includes('draw_scene'));return stop(body);}]);
  assert.equal(lengthLines(again.lines).length,0);
});

test('a saved storyboard that already has drawings, or one that nearly fits, is resumed as before',async()=>{
  for(const [saved,scenes] of [[board(9,95),[]],[board(9,60),[{seg:'s1',type:'custom',code}]]] as const){
    const {creative,...rest}=saved;
    const row=await run(await seed(90,{storyboard:{...rest,creative,story_mode:'general'},artwork:{art:'',cast:[],scenes}}),[body=>{
      assert.match(said(body),/Only draw missing pieces/);assert.doesNotMatch(said(body),/Script check/);
      assert.ok(tools(body).includes('draw_scene'));
      return stop(body);
    }]);
    assert.deepEqual(lengthLines(row.lines),[]);
  }
});

test('a second plan before the first drawing is checked like the first, and one far from the length does not replace a script that passed',async()=>{
  const good=board(11,95),flat=board(11,95);
  for(const s of flat.script)if(s.beat==='rehook')s.beat='info';
  const row=await run(await seed(90),[plan(good),plan(flat),body=>{
    assert.match(answered(body)[1],/^ERROR: Script check: .*no re-hook for/s);assert.ok(!tools(body).includes('draw_scene'));
    return ['plan_story',good];
  },body=>{
    assert.equal(JSON.parse(answered(body)[2]).missing_scenes.length,11);
    return ['plan_story',board(11,40)];
  },body=>{
    assert.match(answered(body)[3],/^ERROR: clip length: .*Studio keeps the saved storyboard/);assert.ok(tools(body).includes('draw_scene'));
    return stop(body);
  }]);
  assert.deepEqual(row.storyboard.script,good.script);assert.deepEqual(row.artwork.scenes,[]);

  // One a little off goes back and stays the working copy, however far off its repairs are.
  const near=board(11,75);
  const kept=await run(await seed(90),[plan(good),plan(near),...[40,41,42].map(n=>plan(board(11,n))),body=>{
    const answers=answered(body).slice(2);
    for(const answer of answers)assert.match(answer,/^ERROR: clip length: .*Studio keeps the saved storyboard/);
    assert.match(answers.at(-1)!,/Studio keeps the last complete plan as written\. Draw its missing assets now/);assert.ok(tools(body).includes('draw_scene'));
    return stop(body);
  }]);
  assert.deepEqual(kept.storyboard.script,near.script);
});

test('a draft that is tried again before its first drawing checks a new plan like a new draft',async()=>{
  const good=board(11,95),flat=board(11,95);
  for(const s of flat.script)if(s.beat==='rehook')s.beat='info';
  const first=await run(await seed(90),[plan(good),stop]),{storyboard,artwork,creative}=first;
  const row=await run(await seed(90,{storyboard,artwork,creative}),[body=>{
    assert.match(said(body),/Only draw missing pieces/);
    return ['plan_story',flat];
  },body=>{
    assert.match(answered(body)[0],/^ERROR: Script check: .*no re-hook for/s);
    return stop(body);
  }]);
  assert.deepEqual(row.artwork.scenes,[]);
});

test('once drawing has begun, a change that misses the length does not replace the storyboard',async()=>{
  const row=await run(await seed(90),[plan(board(11,95)),()=>draw('s1','s2'),
    ()=>['revise_story',{segments:segments(11,40)}],
    body=>{
      assert.match(answered(body).at(-1)!,/^ERROR: clip length: .*Studio keeps the saved storyboard and what is drawn for it/);
      return ['revise_story',{segments:[{seg:'s3',text:words(60)}]}];   // 955 characters: still inside
    },
    body=>{
      const saved=JSON.parse(answered(body).at(-1)!);
      assert.deepEqual(saved.saved_scenes,['s1','s2']);
      return stop(body);
    }]);
  assert.deepEqual(row.storyboard.script.map((s:any)=>s.text.length),[40,95,60,...Array(8).fill(95)]);
  assert.equal(row.artwork.scenes.length,2);assert.deepEqual(lengthLines(row.lines),[]);
});

test('a plan with too many scenes or sounds for its length is not saved',async()=>{
  const row=await run(await seed(90),[plan(board(15,65)),body=>{
    assert.match(answered(body)[0],/^ERROR: clip length: the plan has 15 segments; this clip takes at most 14/);
    return stop(body);
  }]);
  assert.equal(row.storyboard,null);
  // Three sounds in seven of eleven scenes are one too many for 90 seconds, two in ten scenes are the most.
  const noisy=await run(await seed(90),[plan(directed(11,95,{loud:7,cues:3})),body=>{
    assert.match(answered(body)[0],/^ERROR: creative\.scenes sound: the plan has 21 sound cues; this clip takes at most 20\. Save/);
    return stop(body);
  }]);
  assert.equal(noisy.storyboard,null);
  assert.equal((await run(await seed(90),[plan(directed(11,95,{loud:10,cues:2})),stop])).storyboard.script.length,11);
  // The same maximum as always for one minute, although stored data may hold more by now.
  const minute=await run(await seed(60),[plan(board(15,60)),body=>{assert.match(answered(body)[0],/^ERROR: .*at most 14/);return stop(body);}]);
  assert.equal(minute.storyboard,null);
});

test('the same fault stops a draft after three rounds, also when it measures another number every time',async()=>{
  const same=async(seconds:number,fault:RegExp,plans:unknown[],...before:Turn[])=>{
    const row=await run(await seed(seconds,created),[...before,...plans.map(plan)]);
    assert.match(row.error,/^พบข้อผิดพลาดเดิม 3 รอบ จึงหยุดเรียกโมเดล: plan_story/);assert.match(row.error,fault);
    return row;
  };
  for(const seconds of [60,90])await same(seconds,/the plan has 17 segments/,[15,16,17].map(n=>directed(n,50)));
  // Sounds in four scenes instead of six, and a script that is too short, with another number of characters every time.
  await same(90,/at least 6 distinct.*the narration has 460 characters/s,[40,41,42].map(n=>directed(11,n,{loud:4})));
  await same(90,/the plan has 33 sound cues/,[2,3,3].map((cues,i)=>directed(11,95-i,{loud:i===1?7:11,cues})));
  const good=directed(11,95);
  const row=await same(90,/the narration has 460 characters/,[40,41,42].map(n=>directed(11,n)),plan(good),()=>paint(good.shots.slice(0,1)));
  assert.deepEqual(row.storyboard.script,good.script);assert.equal(row.artwork.scenes.length,1);
});

test('a fault is counted from the start again when the draft got on in between',async()=>{
  // A drawing that comes too early, in front of each repair: the scripts get better, and the fourth one has the length.
  const chars=[50,55,60,95],repair={plan_story:(n:number)=>board(11,n),revise_story:(n:number)=>({segments:segments(11,n)})};
  for(const [name,better] of Object.entries(repair)){
    const early=await run(await seed(90),[plan(board(11,chars[0])),...chars.slice(1).map((n,i):Turn=>()=>[...draw('s'+(i+1)),[name,better(n)]]),body=>{
      assert.equal(JSON.parse(answered(body).at(-1)!).status,'saved');assert.ok(tools(body).includes('draw_scene'));
      return stop(body);
    }]);
    assert.deepEqual(early.storyboard.script,board(11,95).script,name);
  }
  // Three changes that miss the length, each after another drawing.
  const good=directed(11,95),shots=good.shots;
  const spread=await run(await seed(90,created),[plan(good),...[40,41,42].flatMap((n,i):Turn[]=>[()=>paint(shots.slice(i,i+1)),plan(directed(11,n))]),
    ()=>paint(shots.slice(3,4)),stop]);
  assert.equal(spread.artwork.scenes.length,4);assert.deepEqual(spread.storyboard.script,good.script);
});

test('an answer that brings nothing new is no progress: the third time the same fault stops the draft',async()=>{
  const good=directed(11,95),[first]=paint(good.shots),helpers:Call=['save_art',{art:'def helper(c):\n  pass'}];
  const misses=[40,41,42].map((n):Call=>['plan_story',directed(11,n)]);
  const stopped=async(...turns:Turn[])=>{
    const row=await run(await seed(90,created),turns);
    assert.match(row.error,/^พบข้อผิดพลาดเดิม 3 รอบ จึงหยุดเรียกโมเดล: /);
    return row;
  };
  // Beside or between changes that miss the length: the same picture again, the same helpers, the saved plan, drawings that fail.
  for(const again of [first,helpers])await stopped(plan(good),...misses.map((miss):Turn=>()=>[miss,again]));
  for(const between of [()=>['plan_story',good],(n:number)=>draw('missing'+n)[0]] as ((n:number)=>Call)[])
    await stopped(plan(good),...misses.flatMap((miss,n):Turn[]=>n?[()=>between(n),()=>miss]:[()=>miss]));
  // A plan with too many scenes or sounds, which the saved plan in between does not make good.
  for(const wrong of [directed(15,70),directed(11,95,{cues:2})])await stopped(...[1,2,3].flatMap(()=>[plan(good),plan(wrong)]));
  // Too early, whichever tool it is, and the script that went back once more.
  const short=directed(10,50),row=await stopped(plan(short),()=>draw('s1'),()=>[helpers],plan(short),()=>['submit_episode',metadata]);
  assert.deepEqual(row.artwork.scenes,[]);
});

test('what an answer achieves counts before what fails in it, wherever it stands',async()=>{
  const near=board(9,95),good=board(11,95),far:Call=['plan_story',board(11,40)],[early]=draw('s1'),submit:Call=['submit_episode',metadata];
  // The third refusal takes the script as written. The other call of the same answer does not stop the draft then.
  for(const both of [[far,early],[early,far],[far,submit],[submit,far]]){
    const row=await run(await seed(90),[plan(near),()=>both,()=>both,()=>both,body=>{
      assert.equal(answered(body).slice(-2).filter(a=>/Studio keeps the last complete plan as written\. Draw its missing assets now/.test(a)).length,1);
      return [far,early];
    },body=>{
      assert.match(answered(body).at(-2)!,/^ERROR: clip length: /);assert.doesNotMatch(answered(body).at(-1)!,/^ERROR/);
      return stop(body);
    }]);
    assert.deepEqual(row.storyboard.script,near.script);assert.equal(row.artwork.scenes.length,1);
  }
  // A script a little off, each time with one far off beside it: the third answer takes it as written, and the draft goes on.
  for(const both of [[['plan_story',near],far],[far,['plan_story',near]]] as Call[][]){
    const row=await run(await seed(90),[()=>both,()=>both,()=>both,body=>{assert.ok(tools(body).includes('draw_scene'));return stop(body);}]);
    assert.deepEqual(row.storyboard.script,near.script);
  }
  // Two drawings that came too early, the third one in front of the repair that passes.
  const passed=await run(await seed(90),[plan(board(10,50)),()=>draw('s1'),()=>draw('s2'),()=>[early,['plan_story',good]],body=>{
    assert.ok(tools(body).includes('draw_scene'));
    return stop(body);
  }]);
  assert.deepEqual(passed.storyboard.script,good.script);
  // A third change that misses the length, in front of the pictures of all scenes or of a change that keeps it.
  const kept=board(11,94),beside:[Call[],number][]=[[draw(...good.script.map(s=>s.id)),11],[[['plan_story',kept]],0]];
  for(const [calls,drawn] of beside){
    const row=await run(await seed(90),[plan(good),()=>far,()=>far,()=>[far,...calls],stop]);
    assert.equal(row.artwork.scenes.length,drawn);assert.deepEqual(row.storyboard.script,(drawn?good:kept).script);
  }
});

test('repairs that keep failing: a script close to the length is drawn, one far from it stops the draft as usual',async()=>{
  const broken:Turn=()=>['revise_story',{segments:[{seg:'missing',text:words(50)}]}];
  // Drawing or submitting instead of repairing is no better, whichever scene it is.
  const drawing=['s1','s2','s3'].map((seg):Turn=>()=>draw(seg)),submit:Turn=()=>['submit_episode',metadata];
  for(const [name,repairs] of [['revise_story',[broken,broken,broken]],['draw_scene',drawing],['submit_episode',[submit,drawing[0],submit]]] as const){
    const near=await run(await seed(90),[plan(board(9,95)),...repairs,body=>{
      assert.match(answered(body).at(-1)!,/Studio keeps the last complete plan as written\. Draw its missing assets now/);
      assert.equal(body.tool_choice,'auto');assert.ok(tools(body).includes('draw_scene'));
      return stop(body);
    }]);
    assert.match(lengthLines(near.lines).at(-1)!,/ใกล้พอให้วาดต่อ/);
    const far=await run(await seed(90),[plan(board(9,60)),...repairs]);
    assert.equal(far.status,'failed');assert.match(far.error,/^พบข้อผิดพลาดเดิม 3 รอบ จึงหยุดเรียกโมเดล: /);assert.ok(far.error.includes(name));
    assert.deepEqual(far.artwork.scenes,[]);
  }
});

test('late in the budget a script that nearly fits is drawn at once, and one far from it stops before any drawing',async()=>{
  const late=60-10;   // rounds of a 90-second draft without the last ten
  for(const [turns,tokens] of [[Array(late).fill(idle),100],[[],1_200_000]] as const){
    const near=await run(await seed(90),[...turns,plan(board(9,95)),body=>{assert.equal(JSON.parse(answered(body)[0]).status,'saved');return stop(body);}],tokens);
    assert.equal(lengthLines(near.lines).length,1);
    const far=await run(await seed(90),[...turns,plan(board(9,60))],tokens);
    assert.match(far.error,/^หยุดก่อนวาดภาพ/);
  }
});

test('a longer clip may use more rounds and tokens; one minute keeps its limits',async()=>{
  const spent=(error:string)=>/ครบงบโทเค็น/.test(error);
  const minute=await run(await seed(60),[plan(board(8,95))],1_300_000);
  assert.ok(spent(minute.error));
  const three=await run(await seed(180),[plan(board(19,95)),()=>draw('s1'),()=>draw('s2')],[1_300_000,1_300_000,1_100_000]);
  assert.ok(spent(three.error));assert.equal(three.artwork.scenes.length,2);
  // 48 rounds for one minute, 96 for three.
  assert.equal((await run(await seed(60),Array(48).fill(idle))).usage.turns,48);
  assert.equal((await run(await seed(180),Array(96).fill(idle))).usage.turns,96);
});

test('a restart keeps the count and the working copy',async()=>{
  const answers:Record<string,Call>={},posts:any[]=[];
  let next:Call,clock=Date.now()+60_000;
  // OpenAI background mode: every answer is collected by a new planner instance after a restart.
  const provider=(async(url:any,init:any)=>{
    if(init?.method==='POST'){
      posts.push(JSON.parse(String(init.body)));
      answers['resp_'+posts.length]=next;
      return Response.json({id:'resp_'+posts.length,status:'queued'});
    }
    const receipt=new URL(String(url)).pathname.split('/').at(-1)!;
    return Response.json({...completed(Number(receipt.slice(5)),answers[receipt],100),id:receipt});
  }) as typeof fetch;
  const restart=async(answer:Call)=>{next=answer;clock+=60_000;await register(provider,()=>clock);return read(id);};
  const id=await seed(90),far=board(9,60);
  let row=await restart(['plan_story',far]);
  assert.deepEqual(row.planner_checkpoint.state.story,{returns:0,pending:false});assert.equal(row.planner_checkpoint.state.active.target_seconds,90);
  row=await restart(['plan_story',far]);
  assert.deepEqual(row.planner_checkpoint.state.story,{returns:1,pending:true});assert.equal(row.planner_checkpoint.state.active.drawing,false);
  assert.ok(!tools(posts[1]).includes('draw_scene'));
  row=await restart(['plan_story',board(10,95)]);
  assert.deepEqual(row.planner_checkpoint.state.story,{returns:2,pending:true});
  row=await restart(['draw_scene',{scene:{seg:'s1',type:'custom',code}}]);
  assert.deepEqual(row.planner_checkpoint.state.story,{returns:2,pending:false});assert.equal(row.planner_checkpoint.state.active.drawing,true);
  assert.equal(posts.length,4,'A restart never repeats a paid request');assert.ok(tools(posts[3]).includes('draw_scene'));
  assert.equal(lengthLines(row.lines).length,2);
  await query("UPDATE drafts SET status='discarded' WHERE id=$1",[id]);
});

test('with two brains the drawing brain gets nothing before the script has the chosen length',async()=>{
  const writing={provider:'openai',model:'gpt-6.2-sol',reasoning:'high'},drawing={provider:'openai',model:'gpt-6.1-sol',reasoning:'high'};
  const row=await run(await seed(90,{creative:{...classic,classic_brains:{version:1,mode:'separate',writing,drawing}}}),[
    plan(board(10,50)),
    body=>{assert.equal(body.model,'gpt-6.2-sol');assert.match(answered(body)[0],/^ERROR: Script check/);return ['revise_story',{segments:segments(10,95)}];},
    body=>{
      assert.equal(body.model,'gpt-6.1-sol');assert.ok(tools(body).includes('draw_scene')&&!tools(body).includes('plan_story'));
      assert.doesNotMatch(said(body),/Script check/);assert.ok(said(body).includes(words(95)));
      return stop(body);
    }]);
  assert.equal(lengthLines(row.lines).length,1);
  assert.ok(row.lines.some(l=>/^รอบที่ 2: แก้บทให้ตรงความยาวที่เลือกก่อนวาดภาพ \(สมองเขียนบท/.test(l)));
});

test('a clip of three minutes goes the whole way to a ready draft, and its preview may take the time that it needs',async()=>{
  polls=150;   // one minute has 80 looks; twenty scenes have 160
  try{
    const long=directed(20,90),done=reviewed(long.script);   // 1,750 characters, about 2:37
    const id=await seed(180,created);
    const row=await run(id,[plan(long),()=>paint(long.shots),()=>['submit_episode',{...done,target_seconds:30}],
      body=>{assert.match(answered(body).at(-1)!,/VISUAL REVIEW.*MOTION REVIEW/s);return ['submit_episode',done];}]);
    assert.equal(row.status,'ready',row.error);
    assert.equal(row.draft.target_seconds,180,'The length comes from the draft, not from the model');
    assert.equal(row.draft.script.length,20);assert.equal(row.draft.scenes.length,20);
    // The voice, music and sounds of three minutes may cost more credits than those of one minute, up to the limit of an episode.
    const price=async(credits:number)=>(await register((async()=>{throw Error('A ready draft must not call a provider');}) as typeof fetch,undefined,credits)).request('/app/api/creative/'+id+'/estimate');
    assert.equal((await price(5_900)).status,200);
    assert.notEqual((await price(6_100)).status,200);
    await query("UPDATE drafts SET draft=draft-'target_seconds' WHERE id=$1",[id]);
    assert.notEqual((await price(4_600)).status,200);
    await query("UPDATE drafts SET status='discarded' WHERE id=$1",[id]);
  }finally{polls=0;}
});

test('waiting behind another preview does not use up the time of this one; without a worker the wait ends as soon as before',async()=>{
  const short=board(8,80),ids=short.script.map(s=>s.id);
  const drawn=async(before:number,own:number,since='0 seconds')=>{
    ahead=before;polls=own;
    await db.query('DELETE FROM art_checks');
    if(before)await db.query("INSERT INTO art_checks(payload,status,created_at) VALUES('{}','running',now()-$1::interval)",[since]);
    let result:[number,string]|undefined;
    await run(await seed(60),[plan(short),()=>draw(...ids),()=>['submit_episode',metadata],body=>{
      const told=answered(body).at(-1)!;
      result=[looks,/VISUAL REVIEW/.test(told)?'pictures':/worker ยังไม่ตอบการลองวาด/.test(told)?'no answer':told];
      return stop(body);
    }]);
    return result;
  };
  try{
    // The other preview is one of twenty scenes, which may take four minutes.
    assert.deepEqual(await drawn(160,70),[230,'pictures']);
    assert.deepEqual(await drawn(0,Infinity),[80,'no answer']);
    // A worker that stopped in the middle of the other preview leaves it behind as running. The longest one has 24 scenes.
    assert.deepEqual(await drawn(Infinity,Infinity),[80+192,'no answer']);
    // One that was left behind an hour ago is no reason to wait.
    assert.deepEqual(await drawn(Infinity,Infinity,'1 hour'),[80,'no answer']);
  }finally{polls=0;ahead=0;await db.query('DELETE FROM art_checks');}
});

test('a one-minute draft has no length check and stores nothing new in its draft',async()=>{
  const short=board(5,40),ids=short.script.map(s=>s.id);   // 200 characters
  const row=await run(await seed(60),[plan(short),body=>{
    assert.equal(JSON.parse(answered(body)[0]).status,'saved');
    return draw(...ids);
  },()=>['submit_episode',{...metadata,target_seconds:180}],body=>{
    assert.match(answered(body).at(-1)!,/narration is too short \(200 characters\); aim for 450–1000/);
    return stop(body);
  }]);
  assert.deepEqual(lengthLines(row.lines),[]);
  assert.equal('story' in row.planner_checkpoint.state,false);assert.equal('target_seconds' in row.planner_checkpoint.state.active,false);
  const full=board(8,95);
  const ready=await run(await seed(60),[plan(full),()=>draw(...full.script.map(s=>s.id)),()=>['submit_episode',metadata],()=>['submit_episode',metadata]]);
  assert.equal(ready.status,'ready',ready.error);assert.equal('target_seconds' in ready.draft,false);
  // Failures are counted as before the choice: a plan that is saved in between ends the count.
  const counted=await run(await seed(60),[...[1,2,3,4].flatMap(()=>[plan(full),plan(board(15,60))]),stop]);
  assert.doesNotMatch(counted.error,/พบข้อผิดพลาดเดิม/);
});

test('Lemo: the length joins the story list, may still be researched, and never stops a draft',async()=>{
  const lemo={engine:'lemo',settings:CreativeSettings.parse({engine:'lemo'})};
  const near={...metadata,sources:[],captions:{}};
  const {format:_format,...submitted}=near;
  const short=board(9,60);
  const id=await seed(180,{creative:lemo});
  const row=await run(id,[plan(short),
    body=>{
      const [list]=answered(body);
      assert.match(list,/^ERROR: Story check/);assert.match(list,/clip length: the narration has 520 characters.*about 180 seconds, which is 1520–1730 characters/);
      assert.ok(tools(body).includes('web_search'),'A longer story may need more research');
      return ['plan_story',short];
    },
    ()=>['plan_story',short],
    body=>{assert.equal(JSON.parse(answered(body)[2]).status,'saved');return ['submit_episode',submitted];}]);
  assert.equal(row.status,'ready',row.error);
  assert.match(row.lines.find(l=>/ยังเหลือ/.test(l))!,/บทยาวราว 50 วินาที แต่เลือกความยาวคลิปไว้ 3 นาที/);
});
