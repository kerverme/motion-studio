import {after,before,test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {Hono} from 'hono';
import {PGlite} from '@electric-sql/pglite';
import {sampleRow} from '../tests/parallax-sample.js';
import {CreativeSettings,chooseStyle} from './creative.js';
import {storyProblems} from './story-gate.js';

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
