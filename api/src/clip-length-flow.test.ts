import {after,before,test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {Hono} from 'hono';
import {PGlite} from '@electric-sql/pglite';
import {CreativeSettings} from './creative.js';
import {board,words} from '../tests/clip-length-board.js';

// Every provider request is answered by the stub below. The database is the real schema in memory.
process.env.MOTION_LLM_PROVIDER='openai';
process.env.OPENAI_API_KEY='mock-only';
process.env.OPENAI_BASE_URL='https://planner-fixture.invalid';
process.env.MOTION_OPENAI_WEB_SEARCH='true';
delete process.env.FIRECRAWL_API_KEY;
const {registerStudio}=await import('./studio.js');

const db=new PGlite();
// The worker that draws the previews: `polls` is how often the planner has to look before the pictures are there.
let polls=0,looks=0;
const query=async(sql:string,args:any[]=[])=>{
  if(sql.startsWith('SELECT status, result FROM art_checks')){
    looks++;
    if(looks<polls)return {rows:[{status:'pending',result:null}],rowCount:1};
    const {payload}=(await db.query<any>('SELECT payload FROM art_checks WHERE id=$1',args)).rows[0];
    return {rows:[{status:'done',result:{scenes:payload.scenes.map((s:any)=>({seg:s.seg,errors:[],frames:Array(s.seg==='s1'?3:2).fill('ZnJhbWU=')}))}}],rowCount:1};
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
  assert.equal(row.error,'หยุดก่อนวาดภาพ: บทยังยาวราว 48 วินาที ไม่ถึงความยาวที่เลือกไว้ 2 นาที (จบราว 1:45–2:08 นาที) · บทเก็บไว้แล้วและยังไม่เสียค่าวาด · กด “ลองใหม่” ให้สมองแก้บทนี้ต่อ หรือสั่งเขียนใหม่ด้วยความยาวอื่น');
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

test('once drawing has begun, a change that misses the length does not replace the storyboard',async()=>{
  const row=await run(await seed(90),[plan(board(11,95)),()=>draw('s1','s2'),
    ()=>['revise_story',{segments:segments(11,40)}],
    body=>{
      assert.match(answered(body).at(-1)!,/^ERROR: clip length: .*Studio keeps the saved storyboard and its drawings/);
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
  // Three cues in each of fourteen scenes: more than a production package may carry.
  const loud=board(14,75);
  for(const s of loud.creative.scenes)s.sound={decision:'effects',reason:'The light flashes three times.',
    cues:[0,1,2].map(i=>({id:'flash_'+i,word:'ก',occurrence:i,offset:0,action:'The light flashes',prompt:'Single gentle wooden click, no voice or music',duration:.5,gain:.15}))} as any;
  const noisy=await run(await seed(90),[plan(loud),body=>{
    assert.match(answered(body)[0],/^ERROR: creative\.scenes sound: .*the plan has 42 sound cues; this clip takes at most 20/s);
    return stop(body);
  }]);
  assert.equal(noisy.storyboard,null);
  // The same maximum as always for one minute, although stored data may hold more by now.
  const minute=await run(await seed(60),[plan(board(15,60)),body=>{assert.match(answered(body)[0],/^ERROR: .*at most 14/);return stop(body);}]);
  assert.equal(minute.storyboard,null);
});

test('repairs that keep failing: a script close to the length is drawn, one far from it stops the draft as usual',async()=>{
  const broken:Turn=()=>['revise_story',{segments:[{seg:'missing',text:words(50)}]}];
  const near=await run(await seed(90),[plan(board(9,95)),broken,broken,broken,body=>{
    assert.match(answered(body).at(-1)!,/Studio keeps the last complete plan as written\. Draw its missing assets now/);
    assert.equal(body.tool_choice,'auto');assert.ok(tools(body).includes('draw_scene'));
    return stop(body);
  }]);
  assert.match(lengthLines(near.lines).at(-1)!,/ใกล้พอให้วาดต่อ/);
  const far=await run(await seed(90),[plan(board(9,60)),broken,broken,broken]);
  assert.equal(far.status,'failed');assert.match(far.error,/^พบข้อผิดพลาดเดิม 3 รอบ จึงหยุดเรียกโมเดล: revise_story/);assert.deepEqual(far.artwork.scenes,[]);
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
    const long=board(20,90),ids=long.script.map(s=>s.id);   // 1,750 characters, about 2:37
    const id=await seed(180);
    const row=await run(id,[plan(long),()=>draw(...ids),()=>['submit_episode',{...metadata,target_seconds:30}],
      body=>{assert.match(answered(body).at(-1)!,/VISUAL REVIEW/);return ['submit_episode',metadata];}]);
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
