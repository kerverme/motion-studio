import assert from 'node:assert/strict';
import {test} from 'node:test';
import {plannerCalls, plannerStatus, readPlannerCheckpoint, PlannerRecoveryError, type PlannerCheckpoint} from './planner-checkpoint.js';
import {OpenAIReadUnavailable} from './openai-response.js';
import {needsFreshPlannerConsent} from './legacy-planner-resume.js';

const receipt = (id: string, status = 'completed', extra: Record<string,unknown>={}) =>
  Response.json({id,status,output:[],usage:{input_tokens:9},...extra});
const opts = {apiKey:'mock',baseUrl:'http://provider.invalid',sleep:async()=>assert.fail('never sleep under the planner lock')};
const cp = (calls: PlannerCheckpoint['calls']={}): PlannerCheckpoint => ({version:1,provider:'openai',turn:0,calls});

test('one short request per step, schedules provider transitions and uses the same receipt after restart',async()=>{
  let checkpoint=cp(), now=20_000;
  const snapshots: PlannerCheckpoint[]=[], events:string[]=[], methods:string[]=[];
  const run=(fetch:typeof globalThis.fetch)=>plannerCalls(checkpoint, async event=>{
    snapshots.push(structuredClone(checkpoint));if(event)events.push(event);
  }).openai('main')({}, {...opts,now:()=>now,fetch});
  await assert.rejects(run(async(_url,init)=>{
    methods.push(String(init?.method));
    assert.ok(Object.hasOwn(snapshots[0].calls,'main'));
    assert.equal(snapshots[0].calls.main.response_id,undefined);
    return receipt('resp_main','queued');
  }),OpenAIReadUnavailable);
  assert.deepEqual(methods,['POST']);
  assert.equal(snapshots[1].calls.main.response_id,'resp_main');
  assert.equal(snapshots[1].calls.main.requested_at,20_000);
  assert.deepEqual(snapshots[1].wait,checkpoint.wait,'the first durable receipt includes the status and due time');
  assert.equal(checkpoint.wait?.next_poll_at,30_000);
  assert.equal(plannerStatus('writing',checkpoint.wait,now)?.label,'รอคิว OpenAI');

  checkpoint=structuredClone(snapshots.at(-1)!);
  await assert.rejects(run(async()=>assert.fail('poll not due')),OpenAIReadUnavailable);
  now+=10_000;
  const poll=(status:string)=>run(async(url,init)=>{
    methods.push(String(init?.method));
    assert.match(String(url),/\/resp_main$/);
    return receipt('resp_main',status);
  });
  await assert.rejects(poll('queued'),OpenAIReadUnavailable);
  assert.equal(events.filter(x=>x.startsWith('รอคิว OpenAI')).length,1);
  now+=10_000;
  await assert.rejects(poll('in_progress'),OpenAIReadUnavailable);
  assert.deepEqual(plannerStatus('writing',checkpoint.wait,now),{
    phase:'in_progress',label:'กำลังประมวลผล',provider_status:'in_progress',started_at:20_000,checked_at:40_000,next_poll_at:50_000,
  });
  now+=20*60_000;
  await assert.rejects(poll('in_progress'),OpenAIReadUnavailable);
  assert.equal(plannerStatus('writing',checkpoint.wait,now)?.phase,'slow');
  assert.equal(plannerStatus('writing',checkpoint.wait,now)?.label,'กำลังประมวลผล');
  assert.equal(plannerStatus('writing',checkpoint.wait,now)?.notice,'รอนานผิดปกติ · กำลังตรวจงานเดิม');
  assert.ok(events.includes('รอนานผิดปกติ · กำลังตรวจงานเดิม'));
  now+=10_000;
  const result=await poll('completed');
  assert.equal(result.usage.input_tokens,9);
  assert.equal(checkpoint.wait,undefined);
  assert.equal((await run(async()=>assert.fail('replaying completed step uses its stored result'))).id,'resp_main');
  assert.deepEqual(methods,['POST','GET','GET','GET','GET']);
});

test('a failed draft does not say that its request is still being sent, queued or processed',()=>{
  const label=(state:any)=>plannerStatus('failed',{key:'main',state,started_at:1,provider_status:'in_progress'},2)?.label;
  for(const state of ['submitting','queued','in_progress','retry_read'])assert.equal(label(state),undefined,state);
  for(const state of ['uncertain','blocked','failed','cancelled'])assert.match(label(state)!,/OpenAI/,state);
});

test('a pre-schedule receipt recovers the original clock even after a transient read and restart',async()=>{
  let checkpoint=cp({main:{response_id:'resp_old'}});
  let now=2_000_000;
  const log=['resp_other','resp_old'].map((id,i)=>({msg:'OpenAI รับงานแล้ว กำลังประมวลผลเบื้องหลัง ['+id+']',at:new Date(100_500+i*500).toISOString()}));
  // The previous worker wrote the same acceptance message again after each 30-minute wait.
  log.push({...log[1],at:new Date(now-1_000).toISOString()});
  const read=(reply:Response)=>plannerCalls(checkpoint,async()=>{},log).openai('main')({}, {...opts,now:()=>now,fetch:async(url,init)=>{
    assert.equal(init?.method,'GET');assert.match(String(url),/\/resp_old$/);return reply;
  }});
  await assert.rejects(read(new Response(null,{status:503})),OpenAIReadUnavailable);
  assert.equal(checkpoint.wait?.started_at,101_000,'uses the matching legacy receipt while the provider is unreadable');
  checkpoint=structuredClone(checkpoint);
  now+=10_000;
  await assert.rejects(read(receipt('resp_old','queued',{created_at:100})),OpenAIReadUnavailable);
  assert.equal(checkpoint.calls.main.requested_at,100_000);
  assert.equal(checkpoint.wait?.started_at,100_000);
  assert.equal(plannerStatus('writing',checkpoint.wait,now)?.label,'รอคิว OpenAI');
  assert.equal(plannerStatus('writing',checkpoint.wait,now)?.phase,'slow');
  checkpoint=structuredClone(checkpoint);
  now+=10_000;
  await assert.rejects(read(receipt('resp_old','in_progress')),OpenAIReadUnavailable);
  assert.equal(checkpoint.wait?.started_at,100_000);
  now+=2*24*60*60_000;
  await assert.rejects(read(receipt('resp_old','queued')),OpenAIReadUnavailable);
  assert.equal(checkpoint.wait?.started_at,100_000);
  assert.equal(checkpoint.wait?.next_poll_at,now+15*60_000);
  checkpoint=structuredClone(checkpoint);now+=60_000;
  await assert.rejects(plannerCalls(checkpoint,async()=>{},log).openai('main')({}, {...opts,now:()=>now,fetch:async()=>assert.fail('long-running receipt is not due yet')}),OpenAIReadUnavailable);
});

test('ambiguous POST or failed intent write cannot reissue a paid operation',async()=>{
  let wire=0;
  const disconnected=async()=>{wire++;throw Error('disconnected');};
  const checkpoint=cp();
  await assert.rejects(plannerCalls(checkpoint,async()=>{}).openai('research_1')({}, {...opts,fetch:disconnected}),PlannerRecoveryError);
  assert.equal(checkpoint.wait?.state,'uncertain');
  assert.equal(needsFreshPlannerConsent({status:'failed',planner_checkpoint:checkpoint}),true);
  await assert.rejects(plannerCalls(structuredClone(checkpoint),async()=>{}).openai('research_1')({}, {...opts,fetch:disconnected}),/ไม่มีรหัสตอบกลับ/);
  await assert.rejects(plannerCalls(cp(),async()=>{throw Error('DB down');}).openai('main')({}, {...opts,fetch:disconnected}),PlannerRecoveryError);
  assert.equal(wire,1);
});

test('transient GET failures back off, but terminal provider failure and definitive POST rejection do not',async()=>{
  const old=cp({main:{response_id:'resp_saved'}});
  const methods:string[]=[];
  let now=20_000;
  const attempt=(reply:()=>Response)=>plannerCalls(old,async()=>{}).openai('main')({}, {...opts,now:()=>now,fetch:async(url,init)=>{
    methods.push(String(init?.method));assert.match(String(url),/\/resp_saved$/);return reply();
  }});
  await assert.rejects(attempt(()=>new Response('<gateway>',{status:503})),OpenAIReadUnavailable);
  assert.equal(old.wait?.state,'retry_read');
  assert.equal(old.wait?.next_poll_at,30_000);
  now=30_000;
  await assert.rejects(attempt(()=>new Response('<gateway>',{status:429})),OpenAIReadUnavailable);
  assert.equal(old.wait?.next_poll_at,50_000);
  now=50_000;
  await assert.rejects(attempt(()=>receipt('resp_saved','failed',{error:{code:'content_policy'}})),/content_policy/);
  assert.equal(old.wait?.state,'failed');
  assert.equal(old.wait?.next_poll_at,undefined);
  await assert.rejects(attempt(()=>assert.fail('terminal receipt does not need another poll')),/content_policy/);
  assert.deepEqual(methods,['GET','GET','GET']);
  const rejected=cp();
  let posts=0;
  await assert.rejects(plannerCalls(rejected,async()=>{}).openai('main')({}, {...opts,fetch:async()=>{
    posts++;return Response.json({error:{code:'rate_limit'}},{status:429});
  }}),/HTTP 429/);
  assert.equal(rejected.wait?.state,'failed');
  assert.equal(needsFreshPlannerConsent({status:'failed',planner_checkpoint:rejected}),false);
  assert.equal(posts,1);
});

test('mismatched response, permanent refusal to read and provider cancellation keep distinct states',async()=>{
  for (const [reply,state] of [
    [()=>receipt('resp_other'),'blocked'],
    [()=>new Response('not found',{status:404}),'blocked'],
    [()=>receipt('resp_saved','cancelled'),'cancelled'],
  ] as const) {
    const checkpoint=cp({main:{response_id:'resp_saved'}});
    await assert.rejects(plannerCalls(checkpoint,async()=>{}).openai('main')({}, {...opts,fetch:async(_url,init)=>{
      assert.equal(init?.method,'GET');return reply();
    }}),PlannerRecoveryError);
    assert.equal(checkpoint.wait?.state,state);
  }
});

test('an old checkpoint is read using the original response ID and incomplete still feeds the repair flow',async()=>{
  const checkpoint={...cp({main:{response_id:'resp_legacy'}}),legacy:true as const};
  assert.equal(readPlannerCheckpoint(checkpoint,'openai'),checkpoint);
  const result=await plannerCalls(checkpoint,async()=>{}).openai('main')({}, {...opts,fetch:async(url,init)=>{
    assert.equal(init?.method,'GET');assert.match(String(url),/resp_legacy$/);return receipt('resp_legacy','incomplete');
  }});
  assert.equal(result.status,'incomplete');
});

test('foreground planner saves the response before applying tools and holds an ambiguous dispatch',async()=>{
  const checkpoint=cp();let posts=0;
  const result=await plannerCalls(checkpoint,async()=>{}).foreground('main',async()=>{posts++;return {content:['answer']};});
  assert.deepEqual(await plannerCalls(structuredClone(checkpoint),async()=>{assert.fail();}).foreground('main',async()=>{posts++;}),result);
  await assert.rejects(plannerCalls(cp({main:{}}),async()=>{}).foreground('main',async()=>{posts++;}),PlannerRecoveryError);
  assert.equal(posts,1);
});

test('an answer that cannot be saved leaves a request that nobody can vouch for',async()=>{
  const checkpoint=cp(),calls=plannerCalls(checkpoint,async()=>{if(checkpoint.calls.main?.result)throw Error('unsupported Unicode escape sequence');});
  await assert.rejects(calls.foreground('main',async()=>({content:['answer']})),PlannerRecoveryError);
  assert.equal(needsFreshPlannerConsent({status:'failed',planner_checkpoint:checkpoint}),true,'as the saved record says');
  await assert.rejects(calls.foreground('main',async()=>assert.fail('sent twice')),PlannerRecoveryError);
});

for(const status of ['queued','completed'])test('a request of OpenAI whose ID cannot be saved is one that nobody can vouch for: '+status,async()=>{
  const checkpoint=cp(),calls=plannerCalls(checkpoint,async()=>{if(checkpoint.calls.main?.response_id)throw Error('canceling statement due to lock timeout');}).openai('main');
  await assert.rejects(calls({}, {...opts,fetch:async()=>receipt('resp_lost',status)}),PlannerRecoveryError);
  assert.equal(needsFreshPlannerConsent({status:'failed',planner_checkpoint:checkpoint}),true,'as the saved record says');
  await assert.rejects(calls({}, {...opts,fetch:async()=>assert.fail('sent twice')}),PlannerRecoveryError);
});

test('an answer of OpenAI that cannot be saved leaves the accepted request, which can be read again',async()=>{
  const checkpoint:PlannerCheckpoint={...cp({main:{requested_at:1,response_id:'resp_saved'}}),wait:{key:'main',state:'queued',started_at:1,next_poll_at:2}},before=structuredClone(checkpoint);
  const calls=plannerCalls(checkpoint,async()=>{if(checkpoint.calls.main?.result)throw Error('unsupported Unicode escape sequence');}).openai('main');
  await assert.rejects(calls({}, {...opts,fetch:async()=>receipt('resp_saved')}),PlannerRecoveryError);
  assert.deepEqual(checkpoint,before,'as the saved record says');
  assert.equal(needsFreshPlannerConsent({status:'failed',planner_checkpoint:checkpoint}),false);
});

test('what a provider accepted or answered may be saved outside the locked session, the record made before a request may not',async()=>{
  const checkpoint=cp(),saves:[string,boolean][]=[];
  const calls=plannerCalls(checkpoint,async(_event,paid=false)=>{
    const [key,call]=Object.entries(checkpoint.calls).at(-1)!;
    saves.push([key+(call.result?' answered':call.response_id?' accepted':' about to be sent'),paid]);
  });
  await calls.foreground('claude',async()=>({content:['answer']}));
  await assert.rejects(calls.openai('slow')({}, {...opts,fetch:async()=>receipt('resp_slow','queued')}),OpenAIReadUnavailable);
  await calls.openai('fast')({}, {...opts,fetch:async()=>receipt('resp_fast')});
  assert.deepEqual(saves,[
    ['claude about to be sent',false],['claude answered',true],
    ['slow about to be sent',false],['slow accepted',true],
    // OpenAI's answer can be read again by its ID.
    ['fast about to be sent',false],['fast accepted',true],['fast answered',false],
  ]);
});

test('rejects unreadable checkpoints and incompatible providers before generating',()=>{
  assert.equal(readPlannerCheckpoint(null,'openai'),undefined);
  for(const record of [{},{version:1,provider:'anthropic',turn:0,state:{},calls:{}},{version:1,provider:'openai',legacy:true,turn:0,calls:{}}]) {
    assert.throws(()=>readPlannerCheckpoint(record,'openai'),PlannerRecoveryError);
  }
});
