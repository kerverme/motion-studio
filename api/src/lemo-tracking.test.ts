import {test} from 'node:test';
import assert from 'node:assert/strict';
import {lemoTracking} from './lemo-tracking.js';

const planned_scenes=['cover','lookup','party','wrong','names','match','scope','ask'].map(seg=>({seg}));
const row={status:'NEW',stage:'RENDERING',error:null,attempts:0,claimed:false,stage_results:{},planned_scenes,pending_costs:21};
const repair={approval_id:'this-approval'};
const done={seg:'cover',identity:'cover-digest',video_key:'cover.mp4'};

test('an approved repair with an old rendering stage is queued until the worker claims this approval',()=>{
  const cp={LEMO_REPAIR:repair,LEMO_RECOVERY:{state:'approved'},LEMO_ACTIVITY:{phase:'rendering',seg:'cover',attempt:1,approval_id:'last-approval'}};
  const waiting=lemoTracking({...row,stage_results:cp});
  assert.deepEqual([waiting.phase,waiting.progress,waiting.completed_scenes,waiting.total_scenes,waiting.scene],['queued',null,0,8,null]);
  assert.equal(waiting.pending_costs,21);
  assert.equal(lemoTracking({...row,attempts:1,claimed:true,stage_results:cp}).phase,'repairing');
  const running={...cp,LEMO_ACTIVITY:{phase:'rendering',seg:'lookup',attempt:1,approval_id:repair.approval_id},
    LEMO_RENDER:{scenes:[done,done,{...done,seg:'not-in-plan'},{seg:'lookup',identity:'still-no-video'}]}};
  const active={...row,attempts:1,claimed:true,stage_results:running};
  const tracked=lemoTracking(active);
  assert.deepEqual([tracked.phase,tracked.scene,tracked.completed_scenes,tracked.total_scenes,tracked.progress],['rendering','lookup',1,8,1/8]);
  assert.equal(lemoTracking({...active,claimed:false}).phase,'queued','a lease expired before it was reclaimed');
  assert.equal(lemoTracking({...active,status:'QUALITY_CHECK'}).phase,'composing');
  assert.equal(lemoTracking({...active,status:'READY_TO_POST'}).progress,1);
});

test('a failed renderer stays failed after approval, and status inspection cannot authorize a render',()=>{
  const failed={...row,status:'FAILED',error:'Scene cover failed (RuntimeError): page.waitForFunction: Timeout 15000ms exceeded',
    stage_results:{LEMO_REPAIR:repair,LEMO_RECOVERY:{state:'approved'}}};
  const t=lemoTracking(failed);
  assert.deepEqual([t.phase,t.scene,t.action,t.terminal],['failed','cover','inspect',true]);
  assert.match(t.detail,/ฉาก cover.*เรนเดอร์/);
  for (const state of ['running','unknown','assigned','awaiting_approval']) {
    const report={state,seg:'cover'};
    const view=lemoTracking({...failed,stage_results:{LEMO_RECOVERY:report}});
    assert.equal(view.phase,state==='awaiting_approval'?'awaiting_approval':'inspecting');
    assert.equal(view.action,state==='awaiting_approval'?'approve':state==='assigned'?'none':'inspect');
  }
  assert.equal(lemoTracking({...row,stage_results:{LEMO_RECOVERY:{state:'inspect'}}}).phase,'queued');
  assert.equal(lemoTracking({...row,claimed:true,stage_results:{LEMO_RECOVERY:{state:'inspect'}}}).phase,'inspecting');
  assert.equal(lemoTracking({...row,status:'CANCELLED'}).action,'none');
});

test('a failed drawing request shows what the brain said, and a lost one is not blamed on the renderer',()=>{
  const writing=(error:string)=>lemoTracking({...row,status:'FAILED',error,attempts:1,stage_results:{LEMO_ACTIVITY:{phase:'writing',seg:'party',attempt:1}}});
  for(const reason of ['Claude ใช้ครบ 40,000 โทเค็นก่อนเขียนฉากจบ','OpenAI ไม่รับคำขอเขียนฉากนี้ (HTTP 401: Incorrect API key) · คำขอนี้ไม่ถูกคิดเงิน',
    'หยุดวาดก่อนเกินวงเงินที่อนุมัติ $10.00 · ค่าวาดตามโทเค็นจริงราว $8.40 และคำขอถัดไปอาจใช้อีก $0.90',
    'ยังไม่ได้ส่งคำขอเขียนฉากนี้ เพราะเตรียมข้อมูลไม่สำเร็จ (ClientError) · คำขอนี้ไม่ถูกคิดเงิน'])
    assert.equal(writing(reason).detail,'ฉาก party · '+reason);
  const lost=writing("HTTPSConnectionPool(host='api.anthropic.com', port=443): Read timed out. (read timeout=180)");
  assert.match(lost.detail,/ฉาก party.*สมองวาดฉาก/);
  assert.doesNotMatch(lost.detail,/executor|api\.anthropic/);
});

test('a clip that stopped before drawing shows why and how to go on, never an inspection',()=>{
  const refused='ElevenLabs ไม่รับคำขอทำเสียงนี้ (HTTP 401: quota) · ยังไม่ได้ทำเสียงนี้ · เติมเครดิต ElevenLabs แล้วทำต่อได้';
  const stopped={...row,status:'FAILED',stage:'GENERATING_AUDIO',error:refused,attempts:1};
  const view=(change:object)=>{const t=lemoTracking({...stopped,...change});return [t.phase,t.title,t.detail,t.action,t.terminal];};
  assert.deepEqual(view({}),['failed','ทำเสียงยังไม่สำเร็จ',refused,'retry',true]);
  assert.deepEqual(view({open_voice:true}),['failed','ทำเสียงยังไม่สำเร็จ',refused,'approve_voice',true]);
  // Inspections of earlier versions found nothing and replaced the reason. The one that matters is the first.
  const cp={GENERATING_AUDIO:{},BUILDING_TIMELINE:{},LEMO_RECOVERY_INCIDENT:{error:refused}};
  for(const state of ['running','unknown','assigned'])
    assert.deepEqual(view({error:'ยังยืนยันผลไม่ได้',stage_results:{...cp,LEMO_RECOVERY:{state,message:'ยังยืนยันผลไม่ได้'}}}).slice(0,4),['failed','ทำเสียงยังไม่สำเร็จ',refused,'retry']);
  // Raw errors of earlier versions and of our own code hold addresses and technical words.
  for(const error of ['/v1/text-to-dialogue/with-timestamps -> HTTP 401: {"detail": "secret"}','Previous request needs reconciliation; will not submit twice',
    "HTTPSConnectionPool(host='api.elevenlabs.io', port=443): Read timed out."]){
    const detail=String(view({error})[2]);
    assert.match(detail,/หยุดที่ขั้นเตรียมเสียง.*เสียงที่ทำเสร็จแล้วยังเก็บไว้/);
    assert.doesNotMatch(detail,/secret|v1|elevenlabs\.io|executor|submit/);
  }
  const timeline=view({stage:'BUILDING_TIMELINE',error:'segment s1 not found',stage_results:{GENERATING_AUDIO:{narration_key:'voice.mp3'}}});
  assert.deepEqual([timeline[1],timeline[3]],['หยุดก่อนเริ่มวาดฉาก','retry']);
  // With both saved, the clip had started to draw, whatever stage the row still names.
  assert.equal(view({stage_results:{GENERATING_AUDIO:{narration_key:'voice.mp3'},BUILDING_TIMELINE:{timeline_key:'t.json'}}})[3],'inspect');
});

test('a clip that waits for a busy provider says so until the worker takes it again',()=>{
  const busy='ElevenLabs ยังรับคำขอทำเสียงไม่ได้ (HTTP 429: busy) · ยังไม่ได้ทำเสียงนี้';
  const waiting={...row,status:'GENERATING_AUDIO',stage:'GENERATING_AUDIO',error:busy,attempts:1};
  const t=lemoTracking(waiting);
  assert.deepEqual([t.phase,t.title,t.detail,t.action],['queued','รอลองใหม่',busy+' · ระบบจะลองใหม่เอง','wait']);
  assert.equal(lemoTracking({...waiting,claimed:true}).phase,'repairing');
  assert.equal(lemoTracking({...waiting,error:'connection to https://secret.example lost'}).detail,'รอ worker รับงานผลิต');
});

test('the drawer says when the brain is checking its own picture',()=>{
  const at=(phase:string)=>lemoTracking({...row,status:'RENDERING',claimed:true,attempts:1,stage_results:{LEMO_ACTIVITY:{phase,seg:'party',attempt:1}}});
  for(const [phase,text] of [['proofing',/ภาพให้สมองตรวจ/],['reviewing',/สมองกำลังดูภาพ/]] as const){
    const t=at(phase);
    assert.deepEqual([t.phase,t.scene,t.action],['repairing','party','wait']);
    assert.match(t.detail,text);
    const failed=lemoTracking({...row,status:'FAILED',error:'worker stopped',attempts:1,stage_results:{LEMO_ACTIVITY:{phase,seg:'party',attempt:1}}});
    assert.match(failed.detail,/ฉาก party หยุดที่ขั้น.*ตรวจ/);
  }
});

test('legacy checkpoints and missing scene totals never become invented percentages',()=>{
  assert.equal(lemoTracking({...row,claimed:true,status:'RENDERING'}).phase,'rendering');
  assert.equal(lemoTracking({...row,claimed:true,status:'RENDERING',planned_scenes:[]}).progress,null);
  assert.equal(lemoTracking({...row,status:'FAILED',stage_results:{CAPTION_REPAIR:{}}}).action,'retry');
});

test('cancellation keeps production stopped while an owner checks a late executor output',()=>{
  const job={...row,status:'CANCELLED'};
  const media={GENERATING_AUDIO:{narration_key:'voice.mp3'},BUILDING_TIMELINE:{timeline_key:'timeline.json'}};
  const tracking=(report:Record<string,unknown>)=>lemoTracking({...job,stage_results:{
    ...media,LEMO_RECOVERY:report,LEMO_RENDER:{scenes:[done]},
  }});
  assert.equal(tracking({state:'awaiting_approval'}).action,'inspect','old approval cannot reopen a cancelled job');
  const scope={cancellation_id:'this-cancellation'};
  assert.equal(tracking({...scope,state:'inspect'}).terminal,false);
  const pending=tracking({...scope,state:'unknown',call_id:'original-request',seg:'cover'});
  assert.equal(pending.action,'inspect');assert.match(pending.detail,/original-request/);
  const restored=tracking({...scope,state:'awaiting_approval',recovered_scenes:['cover']});
  assert.equal(restored.action,'approve');assert.equal(restored.progress,1/8);
  assert.match(restored.detail,/1 ฉาก \(cover\)/);
  assert.equal(lemoTracking({...job,stage_results:{...media,TYPOGRAPHY_REPAIR:{}}}).action,'none');
});
