import {after,before,test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {Hono} from 'hono';
import {PGlite} from '@electric-sql/pglite';
import {sampleRow} from '../tests/parallax-sample.js';
import {CreativeSettings,chooseStyle} from './creative.js';
import {storyProblems} from './story-gate.js';
import {Storyboard} from './storyboard.js';

process.env.MOTION_LLM_PROVIDER='openai';
process.env.OPENAI_API_KEY='mock-only';
process.env.OPENAI_BASE_URL='https://planner-fixture.invalid';
delete process.env.FIRECRAWL_API_KEY;
const {registerStudio}=await import('./studio.js');

const db=new PGlite();
const query=async(sql:string,args:any[]=[])=>{
  const r=await db.query<any>(sql,args);
  return {...r,rowCount:r.affectedRows??r.rows.length};
};
const timer=globalThis.setTimeout;
before(async()=>{
  // The delayed workspace inbox import must never add drafts to this database.
  globalThis.setTimeout=((fn:any,ms?:number,...args:any[])=>ms===8000?undefined:timer(fn,ms,...args)) as typeof setTimeout;
  const dir=new URL('../migrations/',import.meta.url);
  for(const f of readdirSync(dir).filter(f=>f.endsWith('.sql')).sort())await db.exec(readFileSync(new URL(f,dir),'utf8'));
});
after(async()=>{globalThis.setTimeout=timer;await db.close();});

const {creative:direction}=JSON.parse(readFileSync(new URL('../../lemo-worker/tests/fixtures/dream.json',import.meta.url),'utf8'));
const words=(n:number)=>'ก'.repeat(n);
const board=(...lines:[beat:string,chars:number][])=>{
  const script=lines.map(([beat,chars],i)=>({id:'s'+(i+1),beat,text:words(chars)}));
  return {script,character_notes:'A quiet scene with no characters.',
    shots:script.map(s=>({seg:s.id,visual:'Light moves over the surface of the water.',camera:'Wide shot',action:'The reflection moves.',characters:[]})),
    creative:{...direction,scenes:script.map(s=>({...direction.scenes[0],seg:s.id,sound:{decision:'silence',reason:'No effect is needed.',cues:[]}}))}};
};
// Segment 2 would take 14.3 s, the first re-hook starts after 18.1 s and nothing is tagged as the answer.
const bad=board(['hook',40],['info',150],['rehook',90],['rehook',60],['cta',60]);
const repair={segments:[{seg:'s2',text:words(100)},{seg:'s4',beat:'payoff'}]};
const metadata={title_th:'แสงที่เปลี่ยนไปบนผิวน้ำ',angle:'เรื่องสมมติของแสง',sources:[],claims:[{text:'เรื่องนี้เป็นเหตุการณ์สมมติ',kind:'assumption',source_ids:[]}],captions:{}};
assert.equal(storyProblems(bad.script).length,3);

const settings=CreativeSettings.parse({engine:'lemo'});
const seed=async(fields:Record<string,unknown>={})=>{
  const row:Record<string,unknown>={topic:'แสงบนผิวน้ำ',status:'queued',model:'gpt-6.2-sol',reasoning:'high',story_mode:'general',creative:{engine:'lemo',settings},...fields};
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
const register=async(plannerFetch:typeof fetch,plannerNow?:()=>number)=>{
  let sweep!:Promise<void>;
  const app=new Hono();
  registerStudio(app,{query,connect:async()=>({query,release(){}})} as any,{guard:async(_c,next)=>next(),plannerFetch,plannerNow,
    plannerSession:work=>sweep=work({query} as any),createJob:async()=>{throw Error('Planning must not start production');},
    validate:()=>[],researchFreshness:()=>[],estimateCredits:()=>0});
  await sweep;
  return app;
};
/** Runs one queued draft to its end. Each turn sees the request the planner sent and answers it; null is a provider failure. */
const run=async(id:string,turns:Turn[],tokens=100)=>{
  const requests:any[]=[];
  let failure:unknown;
  await register((async(_url:unknown,init:any)=>{
    try{
      requests.push(JSON.parse(String(init.body)));
      const turn=turns[requests.length-1];
      assert.ok(turn,'Unexpected extra provider request '+requests.length);
      return Response.json(completed(requests.length,await turn(requests.at(-1)),requests.length===1?tokens:100));
    }catch(e){failure??=e;throw e;}
  }) as typeof fetch);
  if(failure)throw failure;
  assert.equal(requests.length,turns.length,JSON.stringify((await read(id)).lines));
  return read(id);
};
const answered=(body:any):string[]=>body.input.filter((i:any)=>i.type==='function_call_output').map((i:any)=>i.output);
const plan=(input:unknown):Turn=>()=>['plan_story',input];
const revise=(input:unknown):Turn=>()=>['revise_story',input];
const submit:Turn=()=>['submit_episode',metadata];
const gateLines=(lines:string[])=>lines.filter(l=>/โครงเรื่อง Lemo/.test(l)&&!/^รอบที่/.test(l));

test('a bad Lemo script goes back with the list and is repaired in the same conversation before it is ready',async()=>{
  const id=await seed();
  const row=await run(id,[
    plan(bad),
    async body=>{
      assert.match(body.instructions,/about 10\.5 Thai characters per second/,'The writer knows the limits before the first plan');
      const [list]=answered(body);
      assert.equal(body.max_output_tokens,16000);
      assert.match(list,/^ERROR: Story check/);
      assert.match(list,/segment "s2" takes about 14\.3 s \(150 characters\).*split it into two segments/);
      assert.match(list,/no re-hook for 18\.1 s after "s1"/);assert.match(list,/no payoff after the opening/);
      const saved=await read(id);
      assert.notEqual(saved.status,'ready');assert.equal(saved.draft,null);
      return ['revise_story',repair];
    },
    body=>{assert.equal(JSON.parse(answered(body)[1]).status,'saved');return ['submit_episode',metadata];},
  ]);
  assert.equal(row.status,'ready',row.error);
  assert.deepEqual(row.storyboard.script.map((s:any)=>[s.beat,s.text.length]),[['hook',40],['info',100],['rehook',90],['payoff',60],['cta',60]]);
  assert.deepEqual(storyProblems(row.draft.script),[]);
  const lines=gateLines(row.lines);
  assert.equal(lines.length,1);assert.match(lines[0],/พบ 3 จุด.*ครั้งที่ 1 จาก 2.*s2 ยาวราว 14\.3 วินาที.*ไม่มีช่วงเฉลย/);
  assert.ok(row.lines.some(l=>/^รอบที่ 2: แก้โครงเรื่อง/.test(l)));
  assert.ok(!row.lines.some(l=>/ขัดข้อง/.test(l)),'A returned plan is not a broken tool');
});

test('after two returns the next plan is saved as written and the owner reads what is left in Thai',async()=>{
  const id=await seed();
  const row=await run(id,[plan(bad),plan(bad),
    body=>{assert.match(answered(body)[1],/^ERROR: Story check/);return ['revise_story',{segments:[repair.segments[0]]}];},
    body=>{assert.equal(JSON.parse(answered(body)[2]).status,'saved');return ['submit_episode',metadata];}]);
  assert.equal(row.status,'ready',row.error);
  assert.equal(row.storyboard.script[1].text.length,100);assert.equal(row.storyboard.script[3].beat,'rehook');
  const lines=gateLines(row.lines);
  assert.equal(lines.length,3);assert.match(lines[0],/ครั้งที่ 1 จาก 2/);assert.match(lines[1],/ครั้งที่ 2 จาก 2/);
  assert.match(lines[2],/ยังเหลือ 1 จุด.*ก่อนอนุมัติผลิต: ไม่มีช่วงเฉลย/);
  assert.deepEqual(row.problems,[]);
});

test('several plans in one answer use up one return',async()=>{
  const id=await seed();
  const row=await run(id,[()=>[['plan_story',bad],['revise_story',{segments:[repair.segments[0]]}],['submit_episode',metadata]],
    body=>{
      assert.equal(answered(body).filter(o=>/^ERROR: Story check/.test(o)).length,3);
      return ['revise_story',{segments:[{seg:'s1',text:words(41)}]}];
    },
    body=>{assert.match(answered(body)[3],/^ERROR: Story check/,'The second return is still available');return ['revise_story',{segments:[repair.segments[1]]}];},
    submit]);
  assert.equal(row.status,'ready',row.error);assert.deepEqual(storyProblems(row.draft.script),[]);
  assert.ok(!gateLines(row.lines).some(l=>/ครั้งที่ 3|ยังเหลือ/.test(l)));
});

test('submitting a returned plan unchanged is accepted once the returns are used up',async()=>{
  const id=await seed();
  const row=await run(id,[plan(bad),submit,
    body=>{assert.match(answered(body)[1],/^ERROR: Story check/);return ['submit_episode',metadata];}]);
  assert.equal(row.status,'ready',row.error);
  assert.deepEqual(row.storyboard.script,bad.script);assert.deepEqual(row.draft.script,bad.script);
  assert.match(gateLines(row.lines).at(-1)!,/ยังเหลือ 3 จุด/);
});

test('a submit sent back by the story check does not use up a metadata attempt',async()=>{
  const broken=[{title_th:'สั้น'.slice(0,3)},{title_th:words(91)},{title_th:7},{sources:'none'},{claims:'none'},{captions:'none'}];
  const row=await run(await seed(),[plan(bad),submit,revise(repair),...broken.map((fields):Turn=>()=>['submit_episode',{...metadata,...fields}]),submit]);
  assert.equal(row.status,'ready',row.error);assert.equal(row.draft.title_th,metadata.title_th);
});

test('repairs that keep failing cannot fail a draft whose returned plan is valid',async()=>{
  const id=await seed();
  const broken=revise({segments:[{seg:'missing',beat:'payoff'}]});
  const row=await run(id,[plan(bad),broken,broken,broken,body=>{
    assert.deepEqual(body.tool_choice,{type:'function',name:'submit_episode'});
    return ['submit_episode',metadata];
  }]);
  assert.equal(row.status,'ready',row.error);assert.equal(row.error,null);
  assert.deepEqual(row.storyboard.script,bad.script);
  assert.match(gateLines(row.lines).at(-1)!,/ยังเหลือ 3 จุด/);

  // The fallback is used once. A model that keeps repeating the broken call meets the usual stop.
  const stuck=await run(await seed(),[plan(bad),...Array(6).fill(broken)]);
  assert.equal(stuck.status,'failed');assert.match(stuck.error,/พบข้อผิดพลาดเดิม 3 รอบ/);
  assert.equal(gateLines(stuck.lines).filter(l=>/ยังเหลือ/.test(l)).length,1);
});

test('late in the token or turn budget the plan is saved at once so the metadata can still be written',async()=>{
  const accepted:Turn=body=>{
    assert.equal(JSON.parse(answered(body)[0]).status,'saved');assert.equal(body.tool_choice,'auto');
    return ['submit_episode',metadata];
  };
  const idle:Turn=()=>[];
  for(const row of [await run(await seed(),[plan(bad),accepted],800_000),await run(await seed(),[...Array(38).fill(idle),plan(bad),accepted])]){
    assert.equal(row.status,'ready',row.error);
    const lines=gateLines(row.lines);
    assert.equal(lines.length,1);assert.match(lines[0],/ยังเหลือ 3 จุด/);
  }
  // A returned plan that is never repaired is still submitted before the turns run out.
  const row=await run(await seed(),[plan(bad),...Array(45).fill(idle),body=>{
    assert.deepEqual(body.tool_choice,{type:'function',name:'submit_episode'});
    return ['submit_episode',metadata];
  }]);
  assert.equal(row.status,'ready',row.error);assert.match(gateLines(row.lines).at(-1)!,/ยังเหลือ 3 จุด/);
});

test('restarts keep the count, and a run started by an earlier release is left alone',async()=>{
  const answers:Record<string,Call>={},posts:any[]=[];
  let next:Call=['plan_story',bad],clock=Date.now()+60_000;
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
  const id=await seed();
  let row=await restart(['plan_story',bad]);
  assert.deepEqual(row.planner_checkpoint.state.story,{returns:0,pending:false});
  row=await restart(['plan_story',bad]);
  assert.deepEqual(row.planner_checkpoint.state.story,{returns:1,pending:true});
  row=await restart(['plan_story',bad]);
  assert.deepEqual(row.planner_checkpoint.state.story,{returns:2,pending:true});
  row=await restart(['submit_episode',metadata]);
  assert.deepEqual(row.planner_checkpoint.state.story,{returns:2,pending:false});
  row=await restart(['submit_episode',metadata]);
  assert.equal(row.status,'ready',row.error);assert.equal(posts.length,4,'A restart never repeats a paid request');
  assert.deepEqual(gateLines(row.lines).map(l=>/ครั้งที่ \d|ยังเหลือ/.exec(l)![0]),['ครั้งที่ 1','ครั้งที่ 2','ยังเหลือ']);

  const older=await seed();
  await restart(['plan_story',bad]);
  await query("UPDATE drafts SET planner_checkpoint=planner_checkpoint #- '{state,story}' WHERE id=$1",[older]);
  await restart(['submit_episode',metadata]);await restart(['submit_episode',metadata]);
  row=await read(older);
  assert.equal(row.status,'ready',row.error);assert.deepEqual(gateLines(row.lines),[]);
});

test('a saved storyboard is resumed without the check, even when the model rewrites a part',async()=>{
  const storyboard={...bad,story_mode:'general'};
  const id=await seed({storyboard,creative:{engine:'lemo',settings,selection:chooseStyle(bad.creative,settings,bad.script)}});
  const row=await run(id,[revise({segments:[{seg:'s1',text:words(30)}]}),body=>{
    assert.equal(JSON.parse(answered(body)[0]).status,'saved');
    return ['submit_episode',metadata];
  }]);
  assert.equal(row.status,'ready',row.error);assert.deepEqual(gateLines(row.lines),[]);
});

test('owner edits and the approval estimate never ask for story rules',async()=>{
  const storyboard={...bad,story_mode:'general'};
  const id=await seed({status:'ready',storyboard,draft:{...metadata,script:bad.script,storyboard,research_seen:[]},
    creative:{engine:'lemo',settings,selection:chooseStyle(bad.creative,settings,bad.script)}});
  const app=await register((async()=>{throw Error('A ready draft must not call a provider');}) as typeof fetch);
  const script=bad.script.map((s,i)=>({...s,beat:'info',text:i?s.text:s.text+' 7'}));
  const edited=await app.request('/app/api/creative/'+id,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({script})});
  assert.equal(edited.status,200,await edited.clone().text());
  const estimate=await app.request('/app/api/creative/'+id+'/estimate');
  assert.equal(estimate.status,200,await estimate.clone().text());
  const row=await read(id);
  assert.equal(row.status,'ready');assert.deepEqual(row.storyboard.script,script);assert.deepEqual(row.lines,[]);
});

test('Parallax keeps its own flow: the same kind of script is saved at the first plan',async()=>{
  const sample=sampleRow();
  const storyboard={...sample.storyboard,script:sample.storyboard.script.map((s,i)=>({...s,beat:i===4?'rehook':s.beat,text:i===1?s.text+' 7':s.text}))};
  assert.equal(storyProblems(storyboard.script).length,2);
  const {title_th,angle,sources,claims,captions}=sample.draft;
  const id=await seed({topic:sample.topic,model:sample.model,reasoning:sample.reasoning,
    creative:{engine:'lemo',settings:sample.creative.settings,parallax:sample.parallax}});
  const row=await run(id,[plan(storyboard),body=>{
    assert.equal(JSON.parse(answered(body)[0]).status,'saved');
    assert.match(body.instructions,/about 13\.44\d* Thai characters per second/);
    return ['submit_episode',{title_th,angle,sources,claims,captions}];
  }]);
  assert.equal(row.status,'ready',row.error);assert.ok(row.creative.parallax.board);
  assert.deepEqual(row.draft.script,storyboard.script);assert.deepEqual(gateLines(row.lines),[]);
});

test('Classic advises a missing payoff before drawing starts and never waits for it',async()=>{
  const {creative:_unused,...classic}=board(['hook',40],['rehook',90],['info',60],['cta',60]);
  const code='def draw(c,t,p):\n  c.grad("sky","cream")\n  c.rect(0,1200,1080,720,"cream")';
  const id=await seed({creative:null});
  const row=await run(id,[plan(classic),
    body=>{
      const saved=JSON.parse(answered(body)[0]);
      assert.equal(saved.status,'saved');assert.match(saved.note,/"payoff".*revise_story.*before drawing/);
      return ['revise_story',{segments:[{seg:'s3',beat:'payoff'}]}];
    },
    body=>{assert.equal('note' in JSON.parse(answered(body)[1]),false);return ['revise_story',{segments:[{seg:'s3',beat:'info'}]}];},
    body=>{assert.match(JSON.parse(answered(body)[2]).note,/payoff/);return ['draw_scene',{scene:{seg:'s1',type:'custom',code}}];},
    body=>{
      assert.doesNotMatch(answered(body)[3],/^ERROR/,'Drawing goes on without a payoff');
      return ['revise_story',{segments:[{seg:'s4',text:words(50)}]}];
    },
    body=>{
      // A new beat discards the drawing of that scene, so the advice stops once drawing has started.
      const saved=JSON.parse(answered(body)[4]);
      assert.deepEqual(saved.saved_scenes,['s1']);assert.equal('note' in saved,false);
      return null;
    }]);
  assert.equal(row.artwork.scenes.length,1);assert.deepEqual(gateLines(row.lines),[]);
});

// A short story in one world: its own instructions and contract, and the plan of the world goes through the same gate.
const tale=JSON.parse(readFileSync(new URL('../../lemo-worker/tests/fixtures/one-world.json',import.meta.url),'utf8'));
const world=CreativeSettings.parse({engine:'lemo',story_form:'one_world'});
const taleBoard=()=>structuredClone({script:tale.script,character_notes:tale.character_notes,creative:tale.creative,
  shots:tale.script.map((s:any)=>({seg:s.id,visual:'The old room with the basket of yarn.',camera:'Slow push in',action:'The needles move.',characters:[]}))});
const seedTale=(fields:Record<string,unknown>={})=>seed({topic:tale.topic,creative:{engine:'lemo',settings:world},...fields});
const planTool=(body:any)=>body.tools.find((t:any)=>t.name==='plan_story').parameters.properties.creative;

test('a story in one world has its own instructions and contract, and a weak world goes back with the script',async()=>{
  const weak=taleBoard();
  weak.creative.world.refrain='ไม่เป็นไรหรอก';weak.creative.scenes[3].lettering.pop();weak.script[1].text+=' '+words(40);
  const row=await run(await seedTale(),[
    body=>{
      assert.match(body.instructions,/SHORT STORY IN ONE WORLD/);assert.match(body.instructions,/## creative: the plan of the world/);
      assert.doesNotMatch(body.instructions,/Lemo story direction|Design a 45–75 second/,'No rule asks for changing places or layouts');
      assert.ok(planTool(body).required.includes('world'));
      const revision=body.tools.find((t:any)=>t.name==='revise_story').parameters;
      assert.ok(revision.properties.world&&revision.properties.segments.items.properties.creative);assert.deepEqual(revision.required,[]);
      // Up to eleven scenes, and each says more than usual.
      assert.equal(body.max_output_tokens,33000);
      return ['plan_story',weak];
    },
    body=>{
      const [list]=answered(body);
      assert.match(list,/^ERROR: Story check/);assert.match(list,/segment "s2" takes about 10\.0 s .*beyond 9 s \(94 characters\)/);
      assert.match(list,/refrain "ไม่เป็นไรหรอก" is spoken in 0 segments/);assert.match(list,/s2 lettering/);assert.match(list,/s4 lettering/);
      assert.match(list,/send the complete creative scene of every segment/);
      assert.equal(body.max_output_tokens,33000,'A repair can be the complete plan once more');
      return ['revise_story',{world:tale.creative.world,segments:[{seg:'s2',text:tale.script[1].text,creative:tale.creative.scenes[1]},{seg:'s4',creative:tale.creative.scenes[3]}]}];
    },
    body=>{assert.equal(JSON.parse(answered(body)[1]).status,'saved');return ['submit_episode',metadata];},
  ]);
  assert.equal(row.status,'ready',row.error);assert.deepEqual(row.problems,[]);
  assert.deepEqual(row.storyboard.creative,tale.creative);assert.deepEqual(row.creative.selection.plan.world,tale.creative.world);
  const lines=gateLines(row.lines);
  assert.equal(lines.length,1);assert.match(lines[0],/พบ 4 จุด.*ครั้งที่ 1 จาก 2.*เกิน 9 วินาที.*ฉาก s4 คำบนจอไม่ตรงกับบทพูด.*ประโยคซ้ำ/);
});

// What the page really creates has a directed storyboard.
const directed=()=>{
  const b:any=taleBoard();
  b.narrative={premise:'ยายถักผ้าพันคอให้หลานที่จะไปไกล',central_question:'ยายจะถักเสร็จทันไหม',throughline:'ก้อนไหมเล็กลง ผ้าพันคอยาวขึ้น',payoff:'สองคนถักแถวสุดท้ายด้วยกัน'};
  for(const shot of b.shots)Object.assign(shot,{continuity:{from:'ไหมอยู่ในตะกร้า',to:'ไหมเหลือน้อยลง'},subjects:[{id:'yarn',description:'ก้อนไหมพรมสีแดง'}],
    motion_beats:[{start:0,end:.5,action:'ยายหยิบไม้นิต',purpose:'เริ่มลงมือถัก'},{start:.5,end:1,action:'เส้นไหมตึงขึ้น',purpose:'ไหมในตะกร้าน้อยลง'}]});
  return b;
};
test('a draft of this form as the page creates it: the tool names everything without which Studio refuses the plan, and how short a field may be',async()=>{
  const taken=(b:any)=>Storyboard.safeParse({...b,story_mode:'general',direction_version:1,depiction_version:1,sound_policy:{mode:'designed'}}).success;
  const without=(change:(b:any)=>void)=>{const b=directed();change(b);return taken(b);};
  assert.ok(without(()=>{}));
  let said='';
  const row=await run(await seedTale({director_version:1,presentation_version:0,presenter_kind:'context'}),[
    body=>{
      said=body.instructions;
      const tool=body.tools.find((t:any)=>t.name==='plan_story').parameters,shot=tool.properties.shots.items;
      const needed=(fields:string[],drop:(b:any,name:string)=>void)=>fields.filter(name=>!without(b=>drop(b,name))).sort();
      assert.deepEqual([...tool.required].sort(),[...needed(['script','shots','character_notes','narrative'],(b,name)=>{delete b[name];}),'creative'].sort());
      assert.deepEqual([...shot.required].sort(),needed(Object.keys(directed().shots[0]),(b,name)=>{for(const s of b.shots)delete s[name];}));
      for(const name of ['narrative','continuity','motion_beats','subjects','character_notes'])assert.ok(said.includes(name),name);
      const {minLength}=tool.properties.character_notes;
      assert.ok(without(b=>{b.character_notes='ย'.repeat(minLength);})&&!without(b=>{b.character_notes='ย'.repeat(minLength-1);}));
      for(const name of ['visual','action','camera']){
        const least=shot.properties[name].minLength;
        assert.ok(without(b=>{b.shots[0][name]='ย'.repeat(least);})&&!without(b=>{b.shots[0][name]='ย'.repeat(least-1);}),name);
      }
      const most=shot.properties.characters.maxItems,people=(n:number)=>Array.from({length:n},(_,i)=>'คนที่'+i);
      assert.ok(without(b=>{b.shots[0].characters=people(most);})&&!without(b=>{b.shots[0].characters=people(most+1);}));
      return ['plan_story',directed()];
    },
    body=>{assert.equal(JSON.parse(answered(body)[0]).status,'saved');return ['submit_episode',metadata];},
  ]);
  assert.equal(row.status,'ready',row.error);assert.equal(row.storyboard.direction_version,1);
  // This form has people of its own; the rules for presenters and explanatory pictures belong to other clips.
  assert.doesNotMatch(said,/Recurring character policy|explanatory shots/);assert.match(said,/Authors and experts of your sources belong into sources, not into the picture/);
});

test('a world that could not be drawn is never saved, and what stays weak after two returns is named in Thai',async()=>{
  const broken=taleBoard();broken.creative.scenes[2].keys[0].spot='garage';
  const weak=taleBoard();weak.creative.world.idea='ไหมที่มองไม่เห็น';
  const id=await seedTale();
  const row=await run(id,[plan(broken),
    async body=>{assert.match(answered(body)[0],/unknown spot "garage"; the world has chair, basket/);assert.equal((await read(id)).storyboard,null);return ['plan_story',weak];},
    plan(weak),plan(weak),body=>{assert.equal(JSON.parse(answered(body)[3]).status,'saved');return ['submit_episode',metadata];}]);
  assert.equal(row.status,'ready',row.error);
  assert.match(gateLines(row.lines).at(-1)!,/ยังเหลือ 1 จุด.*ชื่อของแนวคิด “ไหมที่มองไม่เห็น” ยังไม่ถูกพูด/);
});

test('a longer story of this form may be answered in full, and every other draft keeps its instructions and its limit',async()=>{
  const limit=async(fields:Record<string,unknown>)=>{let asked:any;await run(await seed(fields),[body=>{asked=body;return null;}]);return asked;};
  const form={topic:tale.topic,creative:{engine:'lemo',settings:world}};
  for(const [seconds,most] of [[30,24000],[90,42000],[120,48000],[180,64000]])assert.equal((await limit({...form,target_seconds:seconds})).max_output_tokens,most,String(seconds));
  for(const fields of [{},{creative:null,story_mode:'name_story'}]){
    const asked=await limit(fields);
    assert.equal(asked.max_output_tokens,24000);
    assert.doesNotMatch(asked.instructions,/one world|refrain|lettering|hush|world\.|fable/i,'Nothing of the form slips into the instructions of other clips');
    const tools=JSON.stringify(asked.tools);
    for(const name of ['world','keys','lettering','hush','rest','set'])assert.ok(!tools.includes(`"${name}":{`),name);
  }
});

test('the writer of this form reads what the stage and the story check measure, and a very short story may leave its idea without a name',async()=>{
  const told=async(target_seconds:number)=>{let said='';await run(await seed({topic:tale.topic,creative:{engine:'lemo',settings:world},target_seconds}),[body=>{said=body.instructions;return null;}]);return said;};
  const minute=await told(60),half=await told(30);
  for(const said of [minute,half]){
    // Whoever stands outside is not in the picture, and a payoff between the last rehook and the question is part of their distance.
    assert.match(said,/at zoom 2\.5 that is 0\.2 of the world to the left and to the right, in a wide world 0\.1/);
    assert.match(said,/from the last rehook up to the closing question, the payoff included, has to fit into these 15 s: about 157 characters/);
    assert.match(said,/to the first word of the next scene \(1\), a rest included/);
    assert.match(said,/characters without spaces, less 10\.5 for every second of rest/);
    assert.match(said,/"punch" is a plate .* at most one in a scene, not in every scene and never in the scene of the name card/);
    assert.match(said,/Over the film it travels by at least 0\.5, and the last key repeats the first one: spot, mood, about the same zoom, and a level at most 0\.25 away/);
    assert.match(said,/The research rule below is for everything that is told as a fact/);
    assert.ok(said.indexOf('The research rule below')<said.indexOf('## Research rule'));
  }
  assert.match(half,/leave world\.idea empty then/);assert.doesNotMatch(minute,/leave world\.idea empty then/);
});

test('a story about a name asks its question from inside the world and shows somebody in every scene',async()=>{
  let said='';
  await run(await seed({topic:'คนชื่อ กัน',story_mode:'name_story',creative:{engine:'lemo',settings:world}}),[body=>{said=body.instructions;return null;}]);
  assert.match(said,/THE NAME: this series asks how many people carry a name/);
  // The storyboard of a name story is refused when a shot names nobody, and the assumption has to be called one.
  assert.match(said,/every shot names X or another person of the story in characters/);
  assert.match(said,/no "สมมติ" in its words, except for the count of a name/);
});

test('the writer hears what the last stories of this form were, but not the one that it rewrites; other drafts hear nothing of it',async()=>{
  const selection=chooseStyle(tale.creative,world,tale.script);
  const told=(place:string,refrain:string)=>({engine:'lemo',settings:world,selection:{...selection,plan:{...selection.plan,world:{...selection.plan.world!,place,refrain}}}});
  const parent=await seed({status:'ready',creative:told('โรงน้ำแข็งเก่า','เดี๋ยวก็ละลาย')});
  await seed({status:'ready',creative:told('ท่าเรือข้ามฟาก','ไปแป๊บเดียว')});
  await seed({status:'discarded',creative:told('ร้านที่เจ้าของไม่เอา','ช่างมัน')});
  // The same story twice: as it was written first, and written again.
  const family=crypto.randomUUID();
  await seed({status:'submitted',research_job_id:family,created_at:'2026-12-01',creative:told('ตลาดเช้าริมคลอง','แถมให้')});
  await seed({status:'ready',research_job_id:family,created_at:'2026-12-02',creative:told('ตลาดเย็นริมคลอง','แถมให้นะ')});
  const said:string[]=[];
  const listen:Turn=body=>{said.push(JSON.stringify(body.input));return null;};
  await run(await seed({creative:{engine:'lemo',settings:world},parent_id:parent,research_job_id:(await read(parent)).research_job_id}),[listen]);
  await run(await seed(),[listen]);
  assert.match(said[0],/Choose another place.*ท่าเรือข้ามฟาก.*ไปแป๊บเดียว.*style: rubber-hose/);
  assert.doesNotMatch(said[0],/โรงน้ำแข็งเก่า|ร้านที่เจ้าของไม่เอา/);assert.doesNotMatch(said[1],/ท่าเรือข้ามฟาก/);
  assert.match(said[0],/ตลาดเย็นริมคลอง/);assert.doesNotMatch(said[0],/ตลาดเช้าริมคลอง/,'A story that was written again counts once, as it is now');
  // A new attempt after a failed rewrite, or a rewrite of a rewrite: its direct parent is not the story itself.
  const failed=await seed({status:'failed',research_job_id:family,creative:{engine:'lemo',settings:world}});
  await run(await seed({creative:{engine:'lemo',settings:world},parent_id:failed,research_job_id:family}),[listen]);
  assert.doesNotMatch(said[2],/ริมคลอง/,'No version of the story that is written again');assert.match(said[2],/ท่าเรือข้ามฟาก/);
  // Ideas from one list of suggestions share the research job of that search, and each is a story of its own.
  await seed({status:'ready',topic:'ความคิดที่สองของรายการ',research_job_id:family,creative:told('สถานีรถไฟกลางทุ่ง','เดี๋ยวก็มา')});
  await run(await seedTale({research_job_id:family}),[listen]);
  assert.match(said[3],/สถานีรถไฟกลางทุ่ง/);
  await query("UPDATE drafts SET status='discarded' WHERE status='ready' AND creative->'settings' ? 'story_form'");
});

test('an edit never changes the form of a finished draft, and its price names the stage that draws it',async()=>{
  const app=await register((async()=>{throw Error('No provider is asked');}) as typeof fetch);
  const edit=(id:string,body:unknown)=>app.request('/app/api/creative/'+id,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const board={...taleBoard(),story_mode:'general'},normal={...bad,story_mode:'general'};
  const ready=(b:any,s:typeof world)=>seed({status:'ready',storyboard:b,draft:{...metadata,script:b.script,storyboard:b,research_seen:[]},creative:{engine:'lemo',settings:s,selection:chooseStyle(b.creative,s,b.script)}});
  const id=await ready(board,world),other=await ready(normal,settings);
  for(const [draft,story_form] of [[id,null],[other,'one_world']] as const){
    const edited=await edit(draft,{settings:{story_form}});
    assert.equal(edited.status,422);assert.match(((await edited.json()) as any).error,/เปลี่ยนรูปแบบเรื่องด้วยการเขียนใหม่เท่านั้น/);
  }
  const lines=board.script.map((s:any,i:number)=>i===1?{...s,text:s.text.replace('ไกลบ้าน','ต่างเมือง')}:s);
  assert.equal((await edit(id,{script:lines})).status,200,'The owner may reword a line; its lettering follows the words that are left');
  const quote=async(draft:string)=>await (await app.request('/app/api/creative/'+draft+'/estimate')).json() as any;
  assert.equal((await quote(id)).stage_version,'one-world-v1');assert.equal('stage_version' in await quote(other),false);
});
