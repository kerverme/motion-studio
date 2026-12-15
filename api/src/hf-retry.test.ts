import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {retryCreativeJob} from './creative-retry.js';

test('approved Hybrid repair reopens only a released local reservation', {
  skip:!process.env.LEMO_TEST_DATABASE_URL,
}, async()=>{
  const pool=new pg.Pool({connectionString:process.env.LEMO_TEST_DATABASE_URL});
  try{
    assert.equal((await pool.query('SELECT current_database() AS name')).rows[0].name,'lemo_test');
    const key='lemo-composition-kanit-portrait-v2-hybrid-v1';
    const plan={feature:'lemo',renderer:'hybrid',effect:'focus',version:'0.10.45',segments:['meet']};
    for(const scenario of ['released','started','uncertain','executor','wrong-key','missing-claim','legacy','external-pending','inspect']){
      const id=randomUUID(),approval=randomUUID();
      const settings=scenario==='legacy'?{}:{hyperframes:plan};
      const stages={LEMO_RECOVERY:{state:'approved'},LEMO_REPAIR:{approval_id:approval},
        LEMO_RENDER:{scenes:[{seg:'hook',video_key:'verified.mp4'}]}};
      await pool.query("INSERT INTO jobs(id,kind,status,package,stage_results) VALUES($1,'lemo','FAILED',$2,$3)",
        [id,{creative:{engine:'lemo',settings}},stages]);
      await pool.query("INSERT INTO lemo_repair_approvals(id,job_id,revision,quote) VALUES($1,$2,'revision','{}')",[approval,id]);
      const state=['started','uncertain'].includes(scenario)?scenario:'reserved';
      await pool.query(`INSERT INTO creative_calls(job_id,repair_id,call_key,provider,model,category,
        request_hash,reserved_usd,status,render_request) VALUES($1,$2,$3,$4,'ffmpeg','compute','digest',.1,$5,$6)`,
        [id,approval,scenario==='wrong-key'?'other':key,scenario==='executor'?'executor':'infrastructure',
         state,scenario==='missing-claim'?null:{local_claim:'old-lease'}]);
      if(scenario==='external-pending'){
        await pool.query(`INSERT INTO creative_calls(job_id,repair_id,call_key,provider,model,category,
          request_hash,reserved_usd,status) VALUES($1,$2,'paid','executor','canvas2d','compute','other',.1,'uncertain')`,
          [id,approval]);
      }
      const result=await retryCreativeJob(pool,id,scenario==='inspect');
      assert.equal(result.status,scenario==='released'?'NEW':'inspecting',scenario);
      const saved=(await pool.query('SELECT stage_results FROM jobs WHERE id=$1',[id])).rows[0].stage_results;
      assert.deepEqual(saved.LEMO_RENDER,stages.LEMO_RENDER);
      assert.equal(saved.LEMO_RECOVERY.state,scenario==='released'?'approved':'inspect');
      const calls=(await pool.query('SELECT status FROM creative_calls WHERE job_id=$1',[id])).rows;
      assert.equal(calls.length,scenario==='external-pending'?2:1);
      assert.ok(calls.some(row=>row.status===state));
      if(scenario==='released')assert.equal((await retryCreativeJob(pool,id)).ok,false);
    }
  }finally{
    await pool.end();
  }
});
