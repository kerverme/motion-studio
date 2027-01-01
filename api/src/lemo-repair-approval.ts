import type pg from 'pg';
import {hash} from './creative.js';
import {sceneCatalog,type SceneBrainT} from './lemo-scene-models.js';
import {reservedCost,reserveRates} from './clip-costs.js';

export function repairPricing(quote:any){
  let rates:Record<string,any>={};
  try{rates=JSON.parse(process.env.MOTION_CREATIVE_RATES_JSON||'{}')||{};}catch{}
  const unit=(rate:any,model:string,kind:string,provider:string)=>{
    if(!rate||rate.model!==model||rate.provider&&rate.provider!==provider||rate.unit&&rate.unit!==kind
      ||!rate.source||!Number.isFinite(Date.parse(rate.checked_at))||rate.valid_until&&!(Date.parse(rate.valid_until)>Date.now())
      ||!Number.isFinite(rate.usd_per_unit)||rate.usd_per_unit<0)return null;
    return {unit_usd:rate.usd_per_unit,source:rate.source,checked_at:rate.checked_at,valid_until:rate.valid_until||null};
  };
  const coding=rates.coding?.reasoning&&rates.coding.reasoning!==quote.brain.reasoning?null:unit(rates.coding,quote.brain.model,'attempt',quote.brain.provider);
  // The studio's existing canvas2d rate is per job. It cannot price one remaining scene.
  const render=rates.scene_render?.unit==='scene'?unit(rates.scene_render,'canvas2d','scene','executor'):null;
  const compose=unit(rates.composition,'ffmpeg','job','infrastructure');
  const items=[...quote.write.flatMap((seg:string)=>[{action:'coding',seg,rate:coding},...(quote.scene_review?[{action:'review',seg,rate:coding}]:[])]),
    ...quote.render.map((seg:string)=>({action:'render',seg,rate:render})),{action:'compose',seg:null,rate:compose}];
  const prices={currency:'USD',brain:quote.brain,items,known_usd:items.reduce((sum,i)=>sum+(i.rate?.unit_usd||0),0),
    unknown:items.some(i=>!i.rate),within_cap:items.every(i=>!i.rate||i.rate.unit_usd<=({coding:quote.coding_cap_per_scene,review:quote.coding_cap_per_scene,render:quote.render_cap_per_scene,compose:quote.composition_cap} as Record<string,number>)[i.action]+1e-9)};
  return {...prices,price_hash:hash(prices)};
}

function hasRepairQuote(job:any,revision:string){
  const report=job?.stage_results?.LEMO_RECOVERY;
  const reviewable=job?.status==='FAILED'||(job?.status==='CANCELLED'&&report?.cancellation_id&&report.quote?.cancellation_id===report.cancellation_id);
  return reviewable&&report?.state==='awaiting_approval'&&report.revision===revision;
}

/** What one drawing request of this repair can cost: as much as the dearest that this job has paid for with this brain. The request that
 * painted the world of a story costs several times as much as a scene inside it (`Costs` in lemo-worker/lemo_worker/coding.py), so it
 * counts only when the repair paints the world again, and with half of its price as long as no scene has come back. */
async function dearestDrawing(db:pg.PoolClient,id:string,creative:any,brain:SceneBrainT,paints:boolean){
  const rates=reserveRates(brain.model),first=creative.scene_brain||creative.settings?.scene_brain||{provider:'openai',model:creative.model};
  if(!rates)return 0;
  const {rows}=await db.query(`SELECT c.actual_usd,c.usage FROM creative_calls c LEFT JOIN lemo_repair_approvals a ON a.id=c.repair_id
    WHERE c.job_id=$1 AND c.category='coding' AND c.status IN ('complete','reconciled') AND coalesce(a.quote->'brain',$2)=$3`,[id,first,brain]);
  // A request that cost nothing, or that nobody knows the price of, says nothing about the next one. The worker leaves it out too.
  const costs=rows.map(call=>({world:!!call.usage?.painted_world,usd:call.actual_usd==null?reservedCost(rates,call.usage||{}):Number(call.actual_usd)})).filter(call=>call.usd>0);
  const dearest=Math.max(0,...costs.map(call=>call.usd)),scenes=costs.filter(call=>!call.world).map(call=>call.usd);
  return paints?dearest:scenes.length?Math.max(...scenes):dearest/2;
}

export async function reviseRepairQuote(pool:pg.Pool,id:string,revision:string,rewrite:string[],brain:SceneBrainT){
  await sceneCatalog.verify(brain);
  const cl=await pool.connect();
  try{
    await cl.query('BEGIN');
    const job=(await cl.query("SELECT status,stage_results,package FROM jobs WHERE id=$1 AND kind='lemo' FOR UPDATE",[id])).rows[0];
    const report=job?.stage_results?.LEMO_RECOVERY;
    if(!hasRepairQuote(job,revision))throw Error('ใบราคาซ่อมเปลี่ยน กรุณาเปิดใบล่าสุด');
    const base=report.original_quote||report.quote,quote=structuredClone(base);
    // Inspection can require rewriting an unchanged input which already failed in the renderer.
    // Repricing optional edits must keep that source bound to its stopped call and to the new approval.
    quote.rewrite_sources={...base.rewrite_sources};
    for(const seg of new Set(rewrite)){
      if(Object.hasOwn(quote.rewrite_sources,seg))continue;
      if(!Object.hasOwn(base.replaces,seg)||!Object.hasOwn(base.sources,seg))throw Error('ต้องยืนยันว่า renderer หยุดก่อนเขียนฉากใหม่');
      quote.rewrite_sources[seg]=quote.sources[seg];delete quote.sources[seg];quote.write.push(seg);
    }
    if(!quote.write.length&&hash(brain)!==hash(base.brain))throw Error('เลือกโมเดลได้เมื่อมีฉากที่ต้องเขียน');
    quote.brain=brain;
    quote.drawing_rates=reserveRates(brain.model);
    // As in the original approval, the second attempt lets the brain check and repair the scene it wrote.
    const maximum=Number(job.package.creative.max_usd),requests=quote.write.length*(quote.scene_review?2:1);
    // The worker expects the next request to cost as much as the dearest one so far and stops at 90% of the approval (drawing_costs in
    // lemo-worker/lemo_worker/coding.py). The requests share the maximum of the draft, however many scenes are added.
    const paints=!!job.package.creative.stage_version&&!job.stage_results.LEMO_RENDER?.scenes?.length
      &&quote.write.includes(job.package.creative.selection.plan.scenes[0].seg);
    if(requests)quote.coding_cap_per_scene=Math.min(Math.max(quote.coding_cap_per_scene,await dearestDrawing(cl,id,job.package.creative,brain,paints)/.9),
      (maximum-quote.allocations.compute)/requests);
    quote.allocations.coding=quote.coding_cap_per_scene*requests;
    quote.max_usd=Math.min(maximum,quote.allocations.coding+quote.allocations.compute);
    const revised={...report,original_quote:base,revision:hash(quote),quote};
    await cl.query("UPDATE jobs SET stage_results=jsonb_set(stage_results,'{LEMO_RECOVERY}',$2::jsonb),updated_at=now() WHERE id=$1",[id,JSON.stringify(revised)]);
    await cl.query('COMMIT');return revised;
  }catch(e){await cl.query('ROLLBACK');throw e;}finally{cl.release();}
}

export async function approveLemoRepair(pool:pg.Pool,id:string,revision:string,priceHash:string){
  const cl=await pool.connect();
  try{
    await cl.query('BEGIN');
    const job=(await cl.query("SELECT status,stage_results,package,locked_until>now() AS locked FROM jobs WHERE id=$1 AND kind='lemo' FOR UPDATE",[id])).rows[0];
    const existing=(await cl.query('SELECT id,quote FROM lemo_repair_approvals WHERE job_id=$1 AND revision=$2',[id,revision])).rows[0];
    if(existing){
      if(job?.status==='CANCELLED')throw Error('งานยกเลิกแล้ว กรุณาตรวจไฟล์และยืนยันใบราคาใหม่');
      if(existing.quote.pricing?.price_hash!==priceHash)throw Error('ใบราคาต่างจากที่อนุมัติไว้');
      await cl.query('COMMIT');return {id,duplicate:true};
    }
    const report=job?.stage_results?.LEMO_RECOVERY;
    if(!hasRepairQuote(job,revision)||job.locked)
      throw Error('สถานะหรือใบราคาซ่อมเปลี่ยน กรุณาตรวจงานเดิมอีกครั้ง');
    const pricing=repairPricing(report.quote);
    if(pricing.price_hash!==priceHash||!pricing.within_cap)throw Error('ราคาหรือวงเงินซ่อมเปลี่ยน กรุณาตรวจใบราคาใหม่');
    const quote={...report.quote,pricing};
    if(!quote||!Number.isFinite(quote.max_usd)||quote.max_usd<=0||quote.max_usd>Number(job.package.creative.max_usd))throw Error('วงเงินซ่อมไม่ถูกต้อง');
    if(quote.write.length&&(job.package.creative.scene_brain||job.package.creative.settings?.scene_brain||quote.rewrite_sources))
      await sceneCatalog.verify(quote.brain);
    const {rows:[approval]}=await cl.query('INSERT INTO lemo_repair_approvals(job_id,revision,quote) VALUES($1,$2,$3) RETURNING id',[id,revision,JSON.stringify(quote)]);
    for(const call of Object.values(quote.replaces).sort()){
      // A new quote takes over the replacement that an earlier approval of this same job never submitted.
      const result=await cl.query(`INSERT INTO lemo_replaced_calls(call_id,approval_id)
        SELECT id,$2 FROM creative_calls WHERE id=$1 AND provider='executor' AND model='canvas2d' AND category='compute'
        AND status IN ('started','uncertain') ON CONFLICT(call_id) DO UPDATE SET approval_id=EXCLUDED.approval_id
        WHERE lemo_replaced_calls.approval_id IN (SELECT id FROM lemo_repair_approvals WHERE job_id=$3) RETURNING call_id`,[call,approval.id,id]);
      if(!result.rowCount)throw Error('คำขอเดิมมีผลลัพธ์ใหม่หรือมีงานซ่อมที่อนุมัติแล้ว กรุณาตรวจสถานะอีกครั้ง');
    }
    // Drawing requests whose answer never arrived. The owner accepts that they may already have been billed.
    for(const call of quote.lost||[]){
      const open=await cl.query("SELECT 1 FROM creative_calls WHERE id=$1 AND category='coding' AND status IN ('started','uncertain') FOR UPDATE",[call]);
      if(!open.rowCount)throw Error('คำขอเดิมมีผลลัพธ์ใหม่ กรุณาตรวจสถานะอีกครั้ง');
      await cl.query('INSERT INTO lemo_replaced_calls(call_id,approval_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[call,approval.id]);
    }
    const next={LEMO_RECOVERY:{state:'approved',revision},LEMO_REPAIR:{approval_id:approval.id,quote}};
    await cl.query("UPDATE jobs SET stage_results=(stage_results-'LEMO_ACTIVITY')||$2::jsonb,status='NEW',attempts=0,locked_by=NULL,locked_until=NULL,finished_at=NULL,error=NULL,updated_at=now() WHERE id=$1",[id,JSON.stringify(next)]);
    await cl.query('COMMIT');return {id,status:'NEW'};
  }catch(e){await cl.query('ROLLBACK');throw e;}finally{cl.release();}
}
