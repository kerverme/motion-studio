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

test('legacy checkpoints and missing scene totals never become invented percentages',()=>{
  assert.equal(lemoTracking({...row,claimed:true,status:'RENDERING'}).phase,'rendering');
  assert.equal(lemoTracking({...row,claimed:true,status:'RENDERING',planned_scenes:[]}).progress,null);
  assert.equal(lemoTracking({...row,status:'FAILED',stage_results:{CAPTION_REPAIR:{}}}).action,'retry');
});
