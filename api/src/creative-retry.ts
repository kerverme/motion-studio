import {randomUUID} from 'node:crypto';
import type pg from 'pg';
import {beforeDrawing,voiceQuote,RESUME} from './voice-retry.js';

// This exact reservation represents our own Classic renderer, not a provider POST.
const LOCAL_RENDER="call_key='classic-render-v1' AND provider='infrastructure' AND model='classic' AND category='compute'";

export async function retryCreativeJob(pool:pg.Pool,id:string,inspectionOnly=false):Promise<{ok:boolean;id?:string;resumed?:boolean;status?:string;error?:string}>{
  const cl=await pool.connect();
  try{
    await cl.query('BEGIN');
    const job=(await cl.query("SELECT *,locked_until>now() AS lease_active FROM jobs WHERE id=$1 AND package ? 'creative' FOR UPDATE",[id])).rows[0];
    if(job?.kind==='lemo_director')throw Error('เปิด Parallax เพื่อตรวจและซ่อมงานนี้');
    // A cancelled production job stays cancelled. Only a worker's explicit
    // inspection claim may adopt a verified scene and publish a fresh quote.
    if(job?.status==='CANCELLED'&&inspectionOnly){
      const stages=job.stage_results, prior=stages.LEMO_RECOVERY;
      if(job.kind!=='lemo'||stages.TYPOGRAPHY_REPAIR||stages.CAPTION_REPAIR||
          !stages.GENERATING_AUDIO?.narration_key||!stages.BUILDING_TIMELINE?.timeline_key)
        throw Error('งานที่ยกเลิกยังไม่มีเสียงและไทม์ไลน์สำหรับตรวจฉาก');
      if(!(prior?.state==='inspect'&&prior.cancellation_id)){
        const inspection={state:'inspect',cancellation_id:prior?.cancellation_id||randomUUID(),message:'กำลังตรวจไฟล์ของงานที่ยกเลิก'};
        await cl.query(`UPDATE jobs SET stage_results=jsonb_set(stage_results-'LEMO_ACTIVITY','{LEMO_RECOVERY}',$2::jsonb),
          locked_by=NULL,locked_until=NULL,updated_at=now() WHERE id=$1`,[id,JSON.stringify(inspection)]);
      }
      await cl.query('COMMIT');return {ok:true,id,status:'inspecting'};
    }
    if(job?.kind==='lemo'&&job.stage_results?.LEMO_RECOVERY?.state==='inspect'&&!['FAILED','CANCELLED','READY_TO_POST'].includes(job.status)){
      await cl.query('COMMIT');return {ok:true,id,status:job.status};
    }
    if(!job||job.status!=='FAILED')throw Error('Only failed jobs can resume');
    if(job.lease_active)throw Error('A worker still holds this job; wait for its current attempt to finish');
    const classic=job.kind==='episode'&&job.package?.creative?.engine==='classic';
    const inspectable=job.kind==='lemo'&&!job.stage_results?.TYPOGRAPHY_REPAIR&&!job.stage_results?.CAPTION_REPAIR;
    if(inspectionOnly&&!inspectable)throw Error('ขั้นตรวจนี้รองรับงานเรนเดอร์ฉาก Lemo เท่านั้น');
    const nothingDrawn=inspectable&&beforeDrawing(job);
    if(inspectionOnly&&nothingDrawn&&job.stage)throw Error('คลิปนี้หยุดก่อนขั้นวาด จึงไม่มีคำขอวาดให้ตรวจ กดทำต่อได้เลย');
    if(!inspectionOnly&&await voiceQuote(cl,job))throw Error('ElevenLabs อาจคิดเงินคำขอทำเสียงก่อนหน้านี้แล้ว เปิดคลิปนี้เพื่อดูราคาและยืนยันก่อนขอเสียงใหม่');
    if(inspectable){
      const ids=[id,job.package.creative.reference_job].filter(Boolean);
      const ambiguous=inspectionOnly?null:await cl.query(`SELECT 1 FROM creative_calls c WHERE job_id=ANY($1::uuid[]) AND provider='executor' AND status IN ('started','uncertain','reserved')
        AND NOT EXISTS(SELECT 1 FROM lemo_replaced_calls r WHERE r.call_id=c.id) LIMIT 1`,[ids]);
      // A clip that stopped at a step before the drawing does not depend on an open drawing request of the version before it.
      if(nothingDrawn&&!inspectionOnly&&(job.stage||!ambiguous?.rowCount)){
        await cl.query(RESUME,[id]);
        await cl.query('COMMIT');return {ok:true,id,resumed:true,status:'NEW'};
      }
      const repair=job.stage_results?.LEMO_REPAIR,approved=job.stage_results?.LEMO_RECOVERY?.state==='approved'&&repair?.approval_id;
      const currentAmbiguity=approved&&!inspectionOnly?await cl.query("SELECT 1 FROM creative_calls WHERE repair_id=$1 AND status IN ('reserved','started','uncertain') LIMIT 1",[repair.approval_id]):null;
      const safeResume=approved&&!currentAmbiguity?.rowCount&&!/AmbiguousCall|Matching paid asset/.test(job.error||'');
      if(inspectionOnly||(!safeResume&&(ambiguous?.rowCount||job.stage_results?.LEMO_RECOVERY||/AmbiguousCall|Matching paid asset/.test(job.error||'')))){
        // The worker now runs storage/receipt inspection only, including a parent cache owner.
        const stages=job.stage_results, last=stages.LEMO_RECOVERY_INCIDENT;
        const realFailure=!last || !['unknown','running','assigned','awaiting_approval','inspect'].includes(stages.LEMO_RECOVERY?.state);
        const incident=realFailure?{error:job.error,stage:job.stage,at:job.updated_at,seg:stages.LEMO_ACTIVITY?.seg}:last;
        await cl.query(`UPDATE jobs SET status='NEW',error=NULL,locked_by=NULL,locked_until=NULL,attempts=0,finished_at=NULL,
          stage_results=(stage_results-'LEMO_ACTIVITY')||$2::jsonb,updated_at=now() WHERE id=$1`,[id,JSON.stringify({
            LEMO_RECOVERY_INCIDENT:incident,LEMO_RECOVERY:{state:'inspect',message:'กำลังตรวจไฟล์และสถานะ executor เดิม'},
          })]);
        await cl.query('COMMIT');return {ok:true,id,status:'inspecting'};
      }
    }
    const uncertain=await cl.query(`SELECT 1 FROM creative_calls WHERE job_id=$1 AND status IN ('started','uncertain')
      AND NOT (provider='openai' AND provider_id IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM lemo_replaced_calls r WHERE r.call_id=creative_calls.id)
      AND NOT ($2::boolean AND ${LOCAL_RENDER})`,[id,classic]);
    if(uncertain.rows.length)throw Error('Reconcile ambiguous provider calls before retry; no duplicate paid submission');
    if(classic)await cl.query(`UPDATE creative_calls SET status='reserved',updated_at=now() WHERE job_id=$1 AND status IN ('started','uncertain') AND ${LOCAL_RENDER}`,[id]);
    // Keep successful audio, renders and all paid reservations; only reopen the local attempt.
    await cl.query("UPDATE jobs SET status='NEW',error=NULL,attempts=0,locked_by=NULL,locked_until=NULL,finished_at=NULL,updated_at=now() WHERE id=$1",[id]);
    await cl.query('COMMIT');
    return {ok:true,id,resumed:true,status:'NEW'};
  }catch(e){
    await cl.query('ROLLBACK');
    return {ok:false,error:e instanceof Error?e.message:String(e)};
  }finally{cl.release();}
}
