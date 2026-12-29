import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {Hono} from 'hono';
import {checkpointSubmission,registerClassicRecovery} from './classic-recovery.js';
import {withMotion} from './motion-language.js';

const metadata={title_th:'ซื้อของขวัญวันพ่อ พ่อขอใบเสร็จ'}, receipt='resp_original_submit';
const script=['open','tin'].map(id=>({id,text:id+' narration'}));
/** `scenes`: the drawn scenes. Then the draft gets its movements the way studio.ts writes them. */
function fixture(scenes?:Record<string,any>[]) {
  const app=new Hono(), id=randomUUID(), path='/app/api/studio/drafts/'+id+'/classic-review';
  const row:any={id,status:'failed',revision:'old',storyboard:{script},draft:null,actualArt:'current drawing',
    creative:{engine:'classic'},log:[
      {msg:'รอคิว OpenAI · OpenAI รับคำขอแล้ว ['+receipt+']'},
      {msg:'ส่งภาพที่โมเดลเขียนโค้ดให้ worker ลองวาด'},
      {msg:'รอคิว OpenAI · OpenAI รับคำขอแล้ว [resp_final_repair]'},
      {msg:'บันทึกภาพฉาก tin แล้ว (2/2)'}]};
  const checks:any[]=[],reads:string[]=[],parents:Record<string,any>={};
  const db:any={query:async(sql:string,a:any[]=[])=>{
    if(sql.startsWith('SELECT *,updated_at::text'))return {rows:a[0]===id?[structuredClone(row)]:[]};
    if(sql.startsWith('SELECT parent_id,storyboard,planner_checkpoint FROM drafts'))return {rows:parents[a[0]]?[parents[a[0]]]:[]};
    if(sql.startsWith('SELECT * FROM art_checks')) return {rows:checks.filter(c=>c.payload.owner_review.revision===a[1]).slice(-1)};
    if(sql.startsWith('INSERT INTO art_checks')) {
      const check={id:randomUUID(),status:'pending',payload:JSON.parse(a[1]),created_at:new Date()};checks.push(check);return {rows:[check]};
    }
    if(sql.startsWith('UPDATE drafts SET draft=')){
      assert.equal(a[1],row.revision);row.status='ready';row.draft=JSON.parse(a[2]);return {rowCount:1};
    }
    assert.ok(['BEGIN','COMMIT','ROLLBACK'].includes(sql),sql);return {rows:[]};
  },connect:async()=>db,release(){}};
  registerClassicRecovery(app,db,{guard:async(_,next)=>next(),
    readReceipt:async id=>{reads.push(id);assert.equal(id,receipt);return {id,status:'completed',output:[
      {type:'function_call',name:'submit_episode',arguments:JSON.stringify(metadata)}]};},
    build:async(row,input,_note,shown)=>{assert.deepEqual(input,metadata);const moved=scenes?{scenes:withMotion({script,scenes:scenes as any},shown).scenes}:{};return {
      draft:{...input,real_art:row.actualArt,...moved},estimated:12,
      payload:{script,cast:[],art:row.actualArt,...moved,presentation_version:1,motion_review:true,opening_frame_cover:true}
    };}
  });
  const post=async(body:any,suffix='')=>app.request(path+suffix,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const finish=()=>{const c=checks.at(-1);c.status='done';c.result={presentation_version:1,scenes:script.map(({id},i)=>({
    seg:id,errors:[],frames:Array(i===0?3:2).fill('ZnJhbWU='),motion:{samples:3,complete:true},motion_strip:'c3RyaXA='}))};};
  return {app,path,row,checks,reads,parents,post,finish};
}

test('local Classic review resumes one archived submission, then uses the last repaired art and explicit reviewed frames',async()=>{
  const {app,path,row,checks,reads,post,finish}=fixture();
  assert.equal((await app.request(path)).status,404);
  const first=await (await post({})).json() as any;
  assert.equal(first.status,'pending');assert.deepEqual(reads,[receipt]);
  await post({});assert.equal(checks.length,1);assert.deepEqual(reads,[receipt]);
  const approval={review_id:first.review_id,reviewed:true,motion_review:'ตัวละครยกกล่องโชว์ก่อนเปิดฝาในฉาก tin และค้างให้อ่านได้'};
  assert.equal((await post(approval,'/approve')).status,409);
  finish();const preview=await (await app.request(path)).json() as any;
  assert.equal(preview.status,'done');assert.deepEqual(preview.scenes.map((s:any)=>s.images.length),[3,2]);
  assert.deepEqual(preview.scenes.map((s:any)=>s.seg),['open','tin']);
  assert.equal((await post({...approval,reviewed:false},'/approve')).status,422);
  assert.equal((await post({...approval,motion_review:''},'/approve')).status,422);
  assert.equal((await post(approval,'/approve')).status,200);
  assert.equal(row.status,'ready');assert.equal(row.draft.real_art,'current drawing');
  assert.equal((await post(approval,'/approve')).status,200);assert.deepEqual(reads,[receipt]);
});

test('a saved checkpoint avoids provider reads and stale or incomplete previews cannot be approved',async()=>{
  const {row,post,reads,checks,finish}=fixture();
  row.planner_checkpoint={state:{classicSubmit:metadata}};
  const first=await (await post({})).json() as any;finish();
  const approval={review_id:first.review_id,reviewed:true,motion_review:'a specific scene review of the artwork and movement'};
  checks[0].result.scenes[1].motion.complete=false;
  assert.equal((await post(approval,'/approve')).status,409);
  const second=await (await post({retry:true})).json() as any;
  assert.notEqual(second.review_id,first.review_id);finish();
  assert.equal((await post(approval,'/approve')).status,409);
  row.actualArt='changed after inspection';
  assert.equal((await post({...approval,review_id:second.review_id},'/approve')).status,409);
  row.revision='new';assert.equal((await post({...approval,review_id:second.review_id},'/approve')).status,409);
  row.status='writing';assert.equal((await post({})).status,409);
  assert.deepEqual(reads,[]);assert.equal(checks.length,2);
});
test('a rewrite of a stopped draft is reviewed with the texts that were accepted for the same storyboard',async()=>{
  const {row,parents,post,reads,checks}=fixture(), other={title_th:'ชื่ออื่น'};
  const accepted=(classicSubmit:object)=>({state:{classicSubmit}});
  const sent=(texts:object)=>({state:{history:[{type:'function_call',name:'submit_episode',arguments:JSON.stringify(texts)}]}});
  Object.assign(row,{parent_id:'second',log:[]});
  // The storyboard and the saved work of the draft before it (second), of the one before that (first), and its own.
  const show=(own:any,second:any,first:any,board=script)=>{
    row.planner_checkpoint=own;row.revision=String(checks.length);
    parents.second={parent_id:'first',storyboard:{script},planner_checkpoint:second};
    parents.first={parent_id:null,storyboard:{script:board},planner_checkpoint:first};
    return post({});
  };
  assert.equal((await show(null,null,accepted(metadata),script.slice(1))).status,422,'the texts of another storyboard');
  assert.equal((await show(null,null,null)).status,422,'no draft before it has texts');
  assert.equal(checks.length,0);
  for(const [what,own,second,first] of [
    ['it stopped before it wrote texts',null,null,accepted(metadata)],
    ['its own texts, and those of the draft before it, were sent back by a check',sent(other),sent(other),accepted(metadata)],
    ['its own accepted texts come first',accepted(metadata),accepted(other),accepted(other)],
    ['the latest accepted texts come next',null,accepted(metadata),accepted(other)],
    ['nobody knows whether these were accepted, so its own come first',sent(metadata),sent(other),sent(other)],
    ['and then the latest ones before it',null,sent(metadata),sent(other)],
  ] as [string,any,any,any][]){
    assert.equal((await show(own,second,first)).status,200,what);
    assert.deepEqual(checks.at(-1).payload.owner_review.metadata,metadata,what);
  }
  assert.deepEqual([checks.length,reads],[6,[]]);
});
test('the owner approves the movements of the preview, also when they would be chosen differently today',async()=>{
  const drawn=[{seg:'open',type:'custom',code:'one'},{seg:'tin',type:'custom',code:'two'}];
  const approve=async(change:(scenes:any[])=>void)=>{
    const {app,path,row,post,checks,finish}=fixture(drawn);
    row.planner_checkpoint={state:{classicSubmit:metadata}};
    const first=await (await post({})).json() as any;
    assert.ok(checks[0].payload.scenes.every((s:any)=>s.motion?.enter&&s.motion.camera),'the preview is drawn with its movements');
    change(checks[0].payload.scenes);finish();
    const preview=await (await app.request(path)).json() as any;
    const answer=await post({review_id:first.review_id,reviewed:true,motion_review:'a specific scene review of the artwork and movement'},'/approve');
    return {status:answer.status,scenes:row.draft?.scenes,shown:checks[0].payload.scenes,
      named:preview.scenes.filter((s:any)=>s.seg==='tin'&&s.movement).map((s:any)=>s.movement)};
  };
  const later=await approve(scenes=>{scenes[1].motion={verb:'eat',enter:'splash',text:'wave',items:'swim',camera:'right'};});
  assert.equal(later.status,200);assert.deepEqual(later.scenes,later.shown);
  assert.deepEqual(later.named,['กิน ดื่ม เท'],'the owner reads what the preview does');
  const partly=await approve(scenes=>{delete scenes[1].motion;});
  assert.deepEqual([partly.status,partly.named],[200,[]],'a preview in which one scene moves is shown and approved like any other');
  assert.equal((await approve(scenes=>{scenes[1].code='another drawing';})).status,409,'any other difference still needs a new preview');
});
test('a preview from before the movements is drawn again, without another provider request',async()=>{
  const drawn=[{seg:'open',type:'custom',code:'one'},{seg:'tin',type:'custom',code:'two'}];
  const early=async()=>{
    const all=fixture(drawn), first=await (await all.post({})).json() as any;
    for(const s of all.checks[0].payload.scenes)delete s.motion;
    all.finish();
    return {...all,approval:{review_id:first.review_id,reviewed:true,motion_review:'a specific scene review of the artwork and movement'}};
  };
  const {app,path,row,post,checks,reads,finish,approval}=await early();
  assert.equal((await app.request(path)).status,404,'the page offers a new preview');
  const second=await (await post({})).json() as any;
  assert.equal(second.status,'pending');assert.notEqual(second.review_id,approval.review_id);
  assert.ok(checks[1].payload.scenes.every((s:any)=>s.motion?.enter));
  assert.deepEqual(reads,[receipt],'the texts of the earlier preview are used');
  assert.equal((await (await post({})).json() as any).review_id,second.review_id);assert.equal(checks.length,2,'one press, one new preview');
  finish();
  const preview=await (await app.request(path)).json() as any;
  assert.equal(preview.status,'done');assert.ok(preview.scenes.every((s:any)=>s.movement));
  assert.equal((await post(approval,'/approve')).status,409,'the earlier preview is no longer the latest one');
  assert.equal((await post({...approval,review_id:second.review_id},'/approve')).status,200);
  assert.deepEqual(row.draft.scenes,checks[1].payload.scenes);

  // The page may still show the earlier preview while the new version starts: what the owner saw is what gets produced.
  const open=await early();
  assert.equal((await open.post(open.approval,'/approve')).status,200);assert.deepEqual(open.row.draft.scenes,drawn);
});
test('unrelated receipt IDs, ambiguous submissions and non-Classic drafts cannot open a new worker check',async()=>{
  const {row,post,reads,checks}=fixture();
  assert.equal((await post({response_id:'resp_unrelated'})).status,422);
  row.planner_checkpoint={calls:{main:{}}};assert.equal((await post({})).status,409);
  row.planner_checkpoint=null;row.creative.engine='lemo';assert.equal((await post({})).status,409);
  assert.deepEqual(reads,[]);assert.deepEqual(checks,[]);
  assert.deepEqual(checkpointSubmission({planner_checkpoint:{state:{history:[{
    type:'function_call',name:'submit_episode',arguments:JSON.stringify(metadata)}]}}}),metadata);
});
