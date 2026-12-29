import type {Context, Hono, Next} from 'hono';
import type pg from 'pg';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {needsFreshPlannerConsent} from './legacy-planner-resume.js';
import {motionLabels} from './motion-language.js';
import {IS_STUDIO_DRAFT} from './studio-draft-queries.js';

/** `shown`: the scenes of the preview that the owner approves. They keep the movements seen there. */
type Build = (row:any, metadata:Record<string,any>, motionReview?:string, shown?:Record<string,any>[]) => Promise<{
  draft:Record<string,any>; payload:any; estimated:number|null;
}>;
const metadataObject = z.record(z.unknown());
const uuid = z.string().uuid();
const selectDraft = `SELECT *,updated_at::text AS revision FROM drafts WHERE id=$1 AND removed_at IS NULL AND ${IS_STUDIO_DRAFT}`;
const latestCheck = `SELECT * FROM art_checks WHERE draft_id=$1 AND payload->'owner_review'->>'revision'=$2 ORDER BY created_at DESC LIMIT 1`;

function episodeCall(items:any[]) {
  for(const item of [...items].reverse()) {
    // Gemini keeps calls as model parts: {functionCall:{name,args}}.
    if(item?.functionCall?.name === 'submit_episode') return metadataObject.parse(item.functionCall.args ?? {});
    if(item.name !== 'submit_episode') continue;
    if(item.type === 'tool_use') return metadataObject.parse(item.input);
    if(item.type === 'function_call') return metadataObject.parse(JSON.parse(item.arguments));
  }
}

// Only the writing brain submits episode metadata, so the drawing brain's transcript is not read.
export function checkpointSubmission(row:any) {
  const state = row.planner_checkpoint?.state;
  if(state?.classicSubmit) return metadataObject.parse(state.classicSubmit);
  const history = (state?.history || []).flatMap((item:any) =>
    item.role==='assistant' && Array.isArray(item.content) ? item.content :
    item.role==='model' && Array.isArray(item.parts) ? item.parts : [item]);
  return episodeCall(history);
}

/** Drawn before scenes had movements. The owner would approve the old look, so the page offers a new preview (drawn by the worker, no
 * AI request). Approving one that is still open stays possible: that clip is produced as it was seen. */
const beforeMotion=(check:any)=>check.payload.scenes?.length>0 && check.payload.scenes.every((scene:any)=>!scene.motion);

function localReview(check:any) {
  const p=check.payload, res=check.result || {}, problems:string[]=[], movements=new Map(Object.entries(motionLabels(p.scenes)));
  const response={review_id:check.id,status:check.status,needs_motion_review:!!p.motion_review,problems,scenes:[] as any[]};
  if(['pending','running'].includes(check.status)) {
    if(Date.now()-new Date(check.created_at).getTime()>10*60_000) {
      response.status='error';
      problems.push('worker ยังไม่คืนผลพรีวิว ลองตรวจภาพเดิมอีกครั้ง');
    }
    return response;
  }
  if(check.status!=='done'||res.error) problems.push(String(res.error || 'worker สร้างพรีวิวไม่สำเร็จ'));
  if(res.presentation_version!==p.presentation_version) problems.push('รุ่นของพรีวิวไม่ตรงกับร่าง');
  for(const [index, segment] of p.script.entries()) {
    const scene=res.scenes?.find((s:any)=>s.seg===segment.id);
    const images=scene?.frames;
    if(!Array.isArray(images) || images.length !== (index===0 && p.opening_frame_cover?3:2) ||
        !images.every((image:unknown)=>typeof image==='string' && image.length>0)) {
      problems.push(segment.id+' · ภาพตัวอย่างไม่ครบ');continue;
    }
    for(const error of scene.errors || []) problems.push(segment.id+' · '+error);
    if(p.motion_review && (!scene.motion?.complete || !(scene.motion.samples>=2) || !scene.motion_strip)) {
      problems.push(segment.id+' · ตรวจภาพเคลื่อนไหวไม่ครบ');
    }
    response.scenes.push({seg:segment.id,narration:segment.text,images,motion_strip:scene.motion_strip,motion:scene.motion,movement:movements.get(segment.id)});
  }
  if(problems.length) response.status='error';
  return response;
}

export function registerClassicRecovery(app:Hono, pool:pg.Pool, options:{
  guard:(c:Context,next:Next)=>Promise<any>; build:Build; readReceipt:(id:string)=>Promise<any>;
}) {
  const path='/app/api/studio/drafts/:id/classic-review';
  async function getRow(id:string) {
    return uuid.safeParse(id).success ? (await pool.query(selectDraft,[id])).rows[0] : null;
  }
  // A rewrite of a stopped draft goes on with its storyboard and pictures, so texts that an earlier draft saved for the
  // same storyboard still fit, and it can be approved without another paid request.
  async function savedSubmission(row:any) {
    const drafts=[row];
    for(let id=row.parent_id;id;) {
      const parent=(await pool.query('SELECT parent_id,storyboard,planner_checkpoint FROM drafts WHERE id=$1',[id])).rows[0];
      if(!parent || !isDeepStrictEqual(parent.storyboard,row.storyboard)) break;
      drafts.push(parent);id=parent.parent_id;
    }
    // Accepted texts come first. Those that are only in a transcript may have been sent back by a check.
    const accepted=drafts.find(draft=>draft.planner_checkpoint?.state?.classicSubmit);
    if(accepted) return checkpointSubmission(accepted);
    for(const draft of drafts) {
      const texts=checkpointSubmission(draft);
      if(texts) return texts;
    }
  }
  function unavailable(row:any) {
    return row.status!=='failed' || needsFreshPlannerConsent(row) || (row.creative && row.creative.engine!=='classic') || !row.storyboard;
  }
  app.get(path,options.guard,async c=>{
    const row=await getRow(c.req.param('id'));
    if(!row || unavailable(row)) return c.json({error:'ไม่พบพรีวิวของร่างนี้'},404);
    const check=(await pool.query(latestCheck,[row.id,row.revision])).rows[0];
    if(!check || beforeMotion(check)) return c.json({error:'ยังไม่ได้เตรียมพรีวิว'},404);
    return c.json(localReview(check));
  });
  app.post(path,options.guard,async c=>{
    const row=await getRow(c.req.param('id'));
    if(!row) return c.json({error:'ไม่พบร่าง'},404);
    if(unavailable(row)) return c.json({error:'ร่างนี้ยังไม่พร้อมสำหรับการกู้ภาพ Classic'},409);
    const body=await c.req.json().catch(()=>null);
    if(!body || typeof body!=='object') return c.json({error:'รูปแบบคำขอไม่ถูกต้อง'},422);
    const previous=(await pool.query(latestCheck,[row.id,row.revision])).rows[0];
    if(previous && !beforeMotion(previous) && (body.retry!==true || localReview(previous).status!=='error')) return c.json(localReview(previous));
    let input:Record<string,unknown>, payload:any;
    try {
      let meta=previous?.payload.owner_review.metadata || await savedSubmission(row);
      if(!meta) {
        // Older checkpoints may omit the successful tool arguments. Read the receipt immediately preceding
        // the last art check; only the server's acceptance log may authorize a provider retrieval.
        const allowed=new Set<string>(); let lastReceipt='',submitted='';
        for(const {msg} of row.log || []) {
          const receipt=/\[(resp_[A-Za-z0-9_-]+)\]/.exec(msg)?.[1];
          if(receipt && /OpenAI รับงานแล้ว|OpenAI รับคำขอแล้ว/.test(msg)) { allowed.add(receipt);lastReceipt=receipt; }
          if(msg==='ส่งภาพที่โมเดลเขียนโค้ดให้ worker ลองวาด' && lastReceipt) submitted=lastReceipt;
        }
        const id=body.response_id ?? submitted;
        if(!allowed.has(id)) return c.json({error:'ไม่พบข้อมูลส่งบทที่บันทึกไว้กับร่างนี้'},422);
        const receipt=await options.readReceipt(id);
        if(receipt?.id!==id || receipt.status!=='completed') return c.json({error:'คำตอบเดิมยังไม่สมบูรณ์'},409);
        meta=episodeCall(receipt.output || []);
      }
      input=metadataObject.parse(meta);
      payload=(await options.build(row,input)).payload;
    } catch(error) { return c.json({error:error instanceof Error?error.message:'เตรียมร่างเดิมไม่ได้'},422); }
    const db=await pool.connect();
    try {
      await db.query('BEGIN');
      const locked=(await db.query(selectDraft+' FOR UPDATE',[row.id])).rows[0];
      if(!locked || unavailable(locked) || locked.revision!==row.revision) {
        await db.query('ROLLBACK');return c.json({error:'ร่างเปลี่ยนแล้ว กรุณาเปิดใหม่'},409);
      }
      let check=(await db.query(latestCheck,[row.id,row.revision])).rows[0];
      if(!check || beforeMotion(check) || (check.id===previous?.id && body.retry===true && localReview(check).status==='error')) {
        check=(await db.query('INSERT INTO art_checks(draft_id,payload) VALUES ($1,$2) RETURNING *',[
          row.id,JSON.stringify({...payload,owner_review:{revision:row.revision,metadata:input}})
        ])).rows[0];
      }
      await db.query('COMMIT');
      return c.json(localReview(check));
    } catch(e) {await db.query('ROLLBACK');throw e;} finally {db.release();}
  });
  app.post(path+'/approve',options.guard,async c=>{
    const row=await getRow(c.req.param('id')), body=await c.req.json().catch(()=>null);
    if(!row) return c.json({error:'ไม่พบร่าง'},404);
    if(body?.reviewed!==true || !uuid.safeParse(body.review_id).success) return c.json({error:'กรุณาตรวจภาพทุกฉากและยืนยัน'},422);
    if(row.status==='ready' && row.draft?.owner_review_id===body.review_id) return c.json({id:row.id,status:'ready'});
    if(unavailable(row)) return c.json({error:'ร่างเปลี่ยนแล้ว กรุณาเปิดใหม่'},409);
    const check=(await pool.query(latestCheck,[row.id,row.revision])).rows[0];
    if(check?.id!==body.review_id || localReview(check).status!=='done') return c.json({error:'พรีวิวยังไม่ผ่านหรือภาพเปลี่ยนแล้ว'},409);
    const note=typeof body.motion_review==='string'?body.motion_review.trim():'';
    if(check.payload.motion_review && (note.length<20 || note.length>1500)) return c.json({error:'กรุณาอธิบายการเคลื่อนไหวที่ตรวจเห็น (20–1500 ตัวอักษร)'},422);
    try {
      const {draft,estimated,payload}=await options.build(row,check.payload.owner_review.metadata,note,check.payload.scenes);
      const {owner_review,...inspected}=check.payload;
      if(!isDeepStrictEqual(inspected,JSON.parse(JSON.stringify(payload)))) return c.json({error:'ภาพหรือบทเปลี่ยนระหว่างตรวจ กรุณาเตรียมพรีวิวใหม่'},409);
      const msg={at:new Date().toISOString(),msg:'ตรวจภาพจริงของทุกฉากแล้ว ร่างพร้อมตรวจบทและราคาผลิต'};
      const update=await pool.query(`UPDATE drafts SET draft=$3,estimated_credits=$4,status='ready',problems='[]',error=NULL,
        planner_checkpoint=NULL,log=log||$5::jsonb,updated_at=now() WHERE id=$1 AND updated_at::text=$2 AND status='failed' AND removed_at IS NULL`,
        [row.id,row.revision,JSON.stringify({...draft,owner_review_id:check.id}),estimated,JSON.stringify([msg])]);
      if(!update.rowCount) return c.json({error:'ร่างเปลี่ยนแล้ว กรุณาเปิดใหม่'},409);
      return c.json({id:row.id,status:'ready'});
    } catch(error) {return c.json({error:error instanceof Error?error.message:'ร่างยังไม่ผ่านการตรวจ'},422);}
  });
}
