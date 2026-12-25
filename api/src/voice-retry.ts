import type pg from 'pg';
import {audioRate} from './clip-costs.js';
import {hash} from './creative.js';

// An ElevenLabs request whose answer was lost or cannot be used. It may have been billed, so nobody sends it again
// before the owner accepts what a new one costs.
export const OPEN_VOICE=`c.provider='elevenlabs' AND (c.status IN ('reserved','started','uncertain') OR c.result ? 'unusable')
  AND NOT EXISTS(SELECT 1 FROM lemo_replaced_calls r WHERE r.call_id=c.id)`;
// Everything that the voice step already paid for stays in the ledger and the bucket, so a clip continues where it stopped.
export const RESUME=`UPDATE jobs SET status='NEW',error=NULL,attempts=0,locked_by=NULL,locked_until=NULL,finished_at=NULL,updated_at=now(),
  stage_results=stage_results-'LEMO_RECOVERY'-'LEMO_RECOVERY_INCIDENT'-'LEMO_ACTIVITY' WHERE id=$1`;
/** The owner's "continue" for a clip without a ledger (older Classic clips and test jobs). It also allows every voice request that
 *  has no saved audio to be sent once more: paid_once in worker/motion_worker/pipeline.py uses that up with its next request. */
export async function resumeWithoutLedger(db:pg.Pool,id:string,status:string):Promise<boolean>{
  const {rowCount}=await db.query(`UPDATE jobs SET status=$2,error=NULL,attempts=0,locked_by=NULL,locked_until=NULL,updated_at=now(),
      stage_results=stage_results||COALESCE((SELECT jsonb_build_object('ELEVEN_INFLIGHT',jsonb_object_agg(key,value||'{"allowed":true}'))
        FROM jsonb_each(stage_results->'ELEVEN_INFLIGHT') HAVING count(*)>0),'{}')
    WHERE id=$1 AND status IN ('FAILED','CANCELLED')`,[id,status]);
  return rowCount===1;
}
type Stages={GENERATING_AUDIO?:{narration_key?:string};BUILDING_TIMELINE?:{timeline_key?:string}}|null|undefined;

/** Nothing of this clip was drawn yet, so there is no drawing request whose outcome has to be checked first. */
export function beforeDrawing(job:{stage:string|null;stage_results:Stages}):boolean{
  return !(job.stage_results?.GENERATING_AUDIO?.narration_key&&job.stage_results.BUILDING_TIMELINE?.timeline_key)
    &&!['RENDERING','QUALITY_CHECK','UPLOADING_DRIVE'].includes(job.stage||'');
}

/** What the owner has to accept before a stopped clip may ask for the same audio once more. */
export async function voiceQuote(db:pg.Pool|pg.PoolClient,job:{id:string;status:string;stage_results:Stages}){
  if(job.status!=='FAILED'||job.stage_results?.GENERATING_AUDIO?.narration_key)return null;
  // The voice step reserved this part of the budget for this part of the script, so the share tells how much text or sound is missing.
  const {rows}=await db.query(`SELECT c.id,c.status,c.category,c.model,c.reserved_usd,
      (SELECT (item->>'quantity')::numeric*c.reserved_usd/nullif((a.allocations->>c.category)::numeric,0) FROM creative_approvals a,
         jsonb_array_elements(CASE jsonb_typeof(a.quote->'items') WHEN 'array' THEN a.quote->'items' END) item
       WHERE a.job_id=c.job_id AND item->>'category'=c.category AND c.category IN ('narration','sfx') LIMIT 1) AS units
    FROM creative_calls c WHERE c.job_id=$1 AND ${OPEN_VOICE} ORDER BY c.id`,[job.id]);
  if(!rows.length)return null;
  const max_usd=rows.reduce((sum,call)=>sum+Number(call.reserved_usd),0);
  const usual=rows.map(call=>call.units==null?NaN:(audioRate(call.category,call.model)??NaN)*Number(call.units));
  const estimated_usd=usual.every(Number.isFinite)?Math.round(usual.reduce((sum,usd)=>sum+usd,0)*1e6)/1e6:null;
  return {revision:hash({job:job.id,calls:rows.map(({id,status})=>({id,status})),max_usd}),requests:rows.length,max_usd,estimated_usd,calls:rows.map(call=>call.id as string)};
}

export async function approveVoice(pool:pg.Pool,id:string,revision:string){
  const cl=await pool.connect();
  try{
    await cl.query('BEGIN');
    const job=(await cl.query(`SELECT id,status,stage_results,locked_until>now() AS leased FROM jobs
      WHERE id=$1 AND kind IN ('lemo','episode') AND package ? 'creative' FOR UPDATE`,[id])).rows[0];
    if(job?.status!=='CANCELLED'&&(await cl.query('SELECT 1 FROM lemo_repair_approvals WHERE job_id=$1 AND revision=$2',[id,revision])).rowCount){
      await cl.query('COMMIT');return {id,duplicate:true};
    }
    const quote=job&&!job.leased?await voiceQuote(cl,job):null;
    if(quote?.revision!==revision)throw Error('สถานะงานหรือราคาเปลี่ยนแล้ว กรุณาเปิดคลิปนี้ดูอีกครั้ง');
    const {rows:[approval]}=await cl.query('INSERT INTO lemo_repair_approvals(job_id,revision,quote) VALUES($1,$2,$3) RETURNING id',
      [id,revision,JSON.stringify({voice:quote.calls,max_usd:quote.max_usd})]);
    await cl.query('INSERT INTO lemo_replaced_calls(call_id,approval_id) SELECT unnest($1::uuid[]),$2',[quote.calls,approval.id]);
    await cl.query(RESUME,[id]);
    await cl.query('COMMIT');return {id,status:'NEW'};
  }catch(e){await cl.query('ROLLBACK');throw e;}finally{cl.release();}
}
