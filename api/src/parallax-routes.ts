import {quoteCosts,costsByJob} from './clip-costs.js';
import {registerParallaxTrial} from './parallax-trial.js';
import {bodyLimit} from 'hono/body-limit';
import type {Hono, Context, Next} from 'hono';
import type pg from 'pg';
import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hash,releaseGates} from './creative.js';
import {sceneCatalog} from './lemo-scene-models.js';
import {STUDIO_DRAFT_BY_ID} from './studio-draft-queries.js';
import {Board,cameras,styles,transitions,effects,type BoardT} from './parallax-board.js';
import {quoteFor,minimumImageCap,priceSettings,type Receipt} from './parallax-quote.js';

const base='/app/api/parallax';
export const parallaxEnabled=()=>process.env.PARALLAX_ENABLED==='true';
const fps60=()=>process.env.PARALLAX_60FPS_VERIFIED==='true';
type Deps={
  guard:(c:Context,n:Next)=>Promise<any>;
  signAsset?:(key:string)=>Promise<string|null>;
  putReference?:(key:string,bytes:Buffer,mime:string)=>Promise<void>;
  prepare:(r:any)=>any;
  readiness?:(board?:BoardT,ack?:Ack)=>Promise<string>;
  checkBrain?:typeof sceneCatalog.verify;
};
type Db=pg.Pool|pg.PoolClient;
// Items the owner may accept on the approval screen instead of an operator setting.
export type Ack={music_rights?:boolean};
export const MUSIC_RIGHTS_REASON='ยังไม่ได้ยืนยันสิทธิ์ใช้เพลง';
export const MUSIC_RIGHTS_STATEMENT='ฉันยืนยันว่าบัญชี ElevenLabs นี้มีสิทธิ์ใช้ดนตรีที่สร้างด้วย music_v1 ในเชิงพาณิชย์สำหรับคลิปนี้';
class Conflict extends Error{}
const paused=['FAILED','CANCELLED','RATE_LIMITED'];
const editable=[...paused,'READY_TO_POST'];
const idSchema=z.string().uuid();
const refKey=(sha:string)=>'parallax/references/'+sha;
const readHistory=async(db:Db,id:string)=>(await db.query<Receipt & {model:string;category:string;usage?:Record<string,unknown>;duration?:number}>(`
  SELECT c.id,c.call_key,c.status,c.actual_usd,c.reserved_usd,c.model,c.category,c.usage,c.result->'duration' AS duration,c.result IS NOT NULL AS has_result
  FROM creative_calls c JOIN creative_approvals a ON a.job_id=c.job_id WHERE a.draft_id=$1 ORDER BY c.created_at`,[id])).rows;
const work=async(db:Db,row:any,lock=false)=>{
  if(!row.job_id)return null;
  const job=(await db.query(`SELECT id,CASE WHEN status='RECONCILIATION' AND NOT EXISTS(
      SELECT 1 FROM creative_calls WHERE job_id=jobs.id AND status IN ('reserved','started','uncertain'))
      THEN 'FAILED' ELSE status END AS status,stage,progress,error,
    CASE WHEN status='RATE_LIMITED' THEN locked_until END AS retry_after,stage_results->'PARALLAX' AS stats,
    result->>'folder_url' AS folder_url,package#>'{creative,max_usd}' AS max_usd,
    package#>>'{creative,revision}' AS revision FROM jobs
    WHERE id=$1 AND kind='lemo_director' AND removed_at IS NULL`+(lock?' FOR UPDATE':''),[row.job_id])).rows[0];
  if(!job)throw new Conflict('ไม่พบงาน Parallax ต้นทาง');
  return job;
};
function validateReference(raw:string){
  const m=/^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(raw);
  if(!m)return;
  const b=Buffer.from(m[2],'base64');
  if(b.length>4*1024*1024||b.length<24||b.toString('base64')!==m[2])return;
  let w=0,h=0;
  if(m[1]==='png'&&b.subarray(0,16).toString('hex')==='89504e470d0a1a0a0000000d49484452'){
    w=b.readUInt32BE(16);h=b.readUInt32BE(20);
  }else if(m[1]==='jpeg'&&b.readUInt16BE(0)===0xffd8){
    for(let i=2;i+9<b.length&&b[i]===255;){
      if([192,193,194].includes(b[i+1])){h=b.readUInt16BE(i+5);w=b.readUInt16BE(i+7);break;}
      const n=b.readUInt16BE(i+2);if(n<2)break;i+=2+n;
    }
  }
  if(w<16||h<16||Math.max(w,h)>4096||w*h>5000000)return;
  return {bytes:b,mime:'image/'+m[1],sha256:createHash('sha256').update(b).digest('hex')};
}

// reasons always block; confirm lists what the owner can accept at approval.
export async function readinessDetail(db:Db,board?:BoardT):Promise<{reasons:string[],confirm:(keyof Ack)[]}>{
  if(!parallaxEnabled()||process.env.PARALLAX_PRODUCTION!=='true'||!releaseGates().enabled)return {reasons:['ยังไม่เปิดการผลิต Parallax'],confirm:[]};
  if(board?.settings.fps===60&&!fps60())return {reasons:['ยังไม่ยืนยันประสิทธิภาพ 60 FPS'],confirm:[]};
  const reasons:string[]=[],confirm:(keyof Ack)[]=[];
  let delivery:unknown;
  try{
    const url=new URL(process.env.LEMO_WORKER_HEALTH_URL||'http://lemo-worker.railway.internal:8080/health');
    url.pathname='/parallax-capabilities';
    const r=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(9000)});
    const result=r.ok?await r.json() as any:null;
    delivery=result?.delivery;
    if(result?.version!==1||!result.ready)reasons.push('ตรวจการตั้งค่า worker และ ElevenLabs');
    if(!result?.image?.available)reasons.push('Nano Banana 3 ยังไม่พร้อม ('+String(result?.image?.reason||'unavailable').slice(0,70)+')');
    if(board?.settings.music&&!result?.music)confirm.push('music_rights');
  }catch{reasons.push('ตรวจความพร้อม worker ไม่สำเร็จ');}
  // The worker hands finished work to Cloudflare R2 when configured; only Drive delivery needs the Drive connection.
  if(delivery!=='r2'&&!(await db.query("SELECT 1 FROM integrations WHERE provider='google_drive'")).rowCount)
    reasons.unshift('ยังไม่ได้เชื่อม Google Drive');
  return {reasons,confirm};
}
const blocking=(d:{reasons:string[],confirm:(keyof Ack)[]},ack:Ack)=>
  [...d.reasons,...(d.confirm.includes('music_rights')&&ack.music_rights!==true?[MUSIC_RIGHTS_REASON]:[])].join(' · ');
export async function readiness(db:Db,board?:BoardT,ack:Ack={}){
  return blocking(await readinessDetail(db,board),ack);
}

async function enqueue(db:pg.PoolClient,row:any,board:BoardT,order:ReturnType<typeof quoteFor>,deps:Deps,ack:Ack){
  const {quote,voice,revision,plan,packed,variants}=order;
  const source=deps.prepare(row); // repeat Studio research and source validation at approval
  await (deps.checkBrain??sceneCatalog.verify)(board.settings.scene_brain);
  const episode=(await db.query("INSERT INTO episodes(topic,title_th,status) VALUES($1,$2,'NEW') RETURNING id",[row.topic,source.title_th])).rows[0];
  const approval=(await db.query(`INSERT INTO creative_approvals(draft_id,revision,quote,allocations,max_usd,unknown_ack)
    VALUES($1,$2,$3,$4,$5,true) RETURNING id`,[row.id,revision,quote,quote.allocations,Math.max(0.000001,quote.estimated_usd!)])).rows[0];
  const script=board.scenes.map(x=>({id:x.id,text:x.text,beat:x.source_beat}));
  const pkg={topic:row.topic,title_th:source.title_th,script,voice,parallax:board,original_script:row.storyboard.script,
    owner_edited:!!row.creative.parallax.edited_text,captions:row.creative.parallax.edited_text?{}:source.captions,sources:source.sources,claims:source.claims,
    creative:{engine:'parallax_25d',model:row.model,draft_id:row.id,approval_id:approval.id,revision,max_usd:quote.max_usd,scene_brain:board.settings.scene_brain,
      // The worker uses this record only without a standing PARALLAX_MUSIC_LICENSE_ID. Stable per draft so repairs reuse the score.
      ...(board.settings.music&&ack.music_rights===true?{music_rights:{id:'owner-confirmed:'+row.id,statement:MUSIC_RIGHTS_STATEMENT,
        confirmed_at:new Date().toISOString()}}:{})},
    production:{plan,packed,variants,quote}};
  const job=(await db.query(`INSERT INTO jobs(episode_id,kind,package,package_sha256,idempotency_key)
    VALUES($1,'lemo_director',$2,$3,$4) RETURNING id`,[episode.id,pkg,hash(pkg),'parallax:'+row.id+':'+revision])).rows[0];
  // Hash the persisted JSONB representation on both sides so numeric formatting is never runtime-dependent.
  await db.query(`UPDATE creative_approvals SET job_id=$2,quote=quote||jsonb_build_object('package_digest',
    (SELECT encode(sha256(convert_to(package::text,'UTF8')),'hex') FROM jobs WHERE id=$2)) WHERE id=$1`,[approval.id,job.id]);
  await db.query('INSERT INTO scripts(episode_id,segments,full_text) VALUES($1,$2,$3)',[episode.id,JSON.stringify(script),script.map(x=>x.text).join(' ')]);
  await db.query(`INSERT INTO scenes(episode_id,seg_id,position,storyboard)
    SELECT $1,s->>'id',ord-1,s FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS scene(s,ord)`,[episode.id,JSON.stringify(board.scenes)]);
  await db.query(`UPDATE drafts SET status='submitted',job_id=$2,episode_id=$3,updated_at=now(),
    creative=jsonb_set(creative,'{parallax,packed}',$4::jsonb) WHERE id=$1`,[row.id,job.id,episode.id,JSON.stringify(packed)]);
}

export function registerParallax(app:Hono,pool:pg.Pool,deps:Deps){
  registerParallaxTrial(app,pool,deps);
  const guard=deps.guard;
  const detail=async(board?:BoardT,db:Db=pool)=>deps.readiness?
    {reasons:[await deps.readiness(board,{music_rights:true})].filter(Boolean),confirm:[] as (keyof Ack)[]}:readinessDetail(db,board);
  const ready=(board?:BoardT,db:Db=pool,ack:Ack={})=>deps.readiness?deps.readiness(board,ack):readiness(db,board,ack);
  app.get(base,guard,async c=>{
    const reason=await ready();
    c.header('Cache-Control','no-store');
    const prices=priceSettings();
    const imageCaps=Object.fromEntries((['1K','2K'] as const).map(tier=>{
      const rate=prices?.images?.[tier];
      return [tier,Number.isFinite(rate)&&rate>=minimumImageCap(tier)&&rate<=1000?rate:null];
    }));
    return c.json({enabled:parallaxEnabled(),production:!reason,reason,styles,cameras,transitions,effects,fps60:fps60(),imageCaps});
  });
  app.post(base+'/reference',guard,bodyLimit({maxSize:5700000}),async c=>{
    if(!parallaxEnabled()||!deps.putReference)return c.json({error:'พื้นที่จัดเก็บยังไม่พร้อม'},409);
    if(Number(c.req.header('content-length'))>5700000)return c.json({error:'รูปใหญ่เกินกำหนด'},413);
    const raw=(await c.req.json().catch(()=>null))?.data_url;
    const file=typeof raw==='string'&&raw.length<=5600000?validateReference(raw):undefined;
    if(!file)return c.json({error:'ใช้ PNG หรือ JPEG ไม่เกิน 4 MB และ 5 ล้านพิกเซล'},422);
    const key=refKey(file.sha256);
    await deps.putReference(key,file.bytes,file.mime);
    return c.json({sha256:file.sha256,url:await deps.signAsset?.(key)});
  });
  app.get('/app/api/parallax-media/:job/:kind',guard,async c=>{
    const {job,kind}=c.req.param();
    if(!idSchema.safeParse(job).success||!['video','thumb'].includes(kind))return c.notFound();
    const a=(await pool.query(`SELECT storage_key FROM assets a JOIN jobs j ON a.job_id=j.id
      WHERE j.id=$1 AND j.kind='lemo_director' AND j.status='READY_TO_POST' AND j.removed_at IS NULL
      AND a.kind='deliverable' AND a.storage_key LIKE $2 LIMIT 1`,[job,kind==='video'?'%.mp4':'%thumbnail.png'])).rows[0];
    const url=a&&await deps.signAsset?.(a.storage_key);
    if(!url)return c.notFound();
    c.header('Cache-Control','private, no-store');return c.redirect(url);
  });
  app.get(base+'/:id/asset/:asset',guard,async c=>{
    const {id,asset}=c.req.param();
    if(!idSchema.safeParse(id).success||!/^\d{1,18}$/.test(asset))return c.notFound();
    const a=(await pool.query(`SELECT storage_key FROM assets a JOIN creative_approvals q ON q.job_id=a.job_id
      JOIN drafts d ON d.id=q.draft_id WHERE d.id=$1 AND a.id=$2 AND d.removed_at IS NULL AND a.kind IN ('px_main','px_composite')`,[id,asset])).rows[0];
    const url=a&&await deps.signAsset?.(a.storage_key);
    if(!url)return c.notFound();
    c.header('Cache-Control','private, no-store');return c.redirect(url);
  });

  async function view(id:string){
    const row=(await pool.query(STUDIO_DRAFT_BY_ID,[id])).rows[0];
    if(!row?.creative?.parallax?.board||!['ready','submitted'].includes(row.status))throw new Conflict('ร่าง Parallax ยังไม่พร้อม');
    const board=Board.parse(row.creative.parallax.board);
    const job=await work(pool,row);
    const history=await readHistory(pool,id);
    const status=job?null:await detail(board);
    // Confirmable items do not block the quote; the approval screen asks for them beside the budget.
    const {revision,quote}=quoteFor(row,board,history,status?blocking(status,{music_rights:true}):'มีงานผลิตในร่างนี้แล้ว');
    Object.assign(quote,{confirm:status?.confirm??[],music_rights_statement:MUSIC_RIGHTS_STATEMENT});
    if(job){
      const assets=(await pool.query("SELECT id,kind,meta->>'scene_id' AS scene_id,meta->>'failed' AS failed FROM assets WHERE job_id=$1 AND kind IN ('px_main','px_composite') ORDER BY id",[job.id])).rows;
      job.assets=assets.map(a=>({scene_id:a.scene_id,kind:a.kind.slice(3),url:base+'/'+id+'/asset/'+a.id,...(a.failed==='true'?{failed:true}:{})}));
      job.counts=job.stats?.counts||{};job.scene_id=job.stats?.scene_id;delete job.stats;
      job.reserved_usd=history.reduce((n,x)=>n+Number(x.reserved_usd),0);
      job.actual_usd=history.some(x=>x.actual_usd===null)?null:history.reduce((n,x)=>n+Number(x.actual_usd),0);
      if(paused.includes(job.status)&&history.some(x=>['reserved','started','uncertain'].includes(x.status)))
        job.status='RECONCILIATION';
      // A finished POST whose outcome is unknown. The owner may record it as a paid loss.
      job.unresolved=job.status==='RECONCILIATION'?(await pool.query(`SELECT id,call_key,category,reserved_usd,error FROM creative_calls
        WHERE job_id=$1 AND status='uncertain' AND result IS NULL ORDER BY created_at`,[job.id])).rows.map(x=>({
          id:x.id,item:x.call_key.slice(0,x.call_key.lastIndexOf(':')),category:x.category,reserved_usd:Number(x.reserved_usd),error:x.error})):[];
    }
    const costs=!job?quoteCosts(row,quote,history):job.status==='READY_TO_POST'?(await costsByJob(pool,[job.id])).get(job.id):undefined;
    return {board,revision,quote,job,usage:row.usage,costs};
  }
  function reject(c:Context,e:unknown){
    if(e instanceof Conflict)return c.json({error:e.message},409);
    if(e instanceof z.ZodError)return c.json({error:'กรุณาตรวจข้อมูลฉาก',problems:e.issues.slice(0,5).map(i=>i.path.join('.'))},422);
    return c.json({error:'เปิดร่างใหม่และตรวจข้อมูล ราคา สิทธิ์ใช้งาน และความพร้อมของระบบ'},503);
  }
  app.get(base+'/:id',guard,async c=>{
    c.header('Cache-Control','private, no-store');
    try{return c.json(await view(idSchema.parse(c.req.param('id'))));}catch(e){return reject(c,e);}
  });
  app.post(base+'/:id/:action',guard,bodyLimit({maxSize:4000000}),async c=>{
    const {id,action}=c.req.param() as Record<string,string>;
    if(!idSchema.safeParse(id).success||!['save','cancel','resume','approve','repair','settle'].includes(action))return c.notFound();
    if(action!=='cancel'&&!parallaxEnabled())return c.json({error:'Parallax ปิดชั่วคราว'},409);
    const b=await c.req.json().catch(()=>null);
    if(!b||typeof b!=='object')return c.json({error:'ข้อมูลไม่ครบ'},422);
    const cl=await pool.connect();
    try{
      await cl.query('BEGIN');
      const row=(await cl.query(STUDIO_DRAFT_BY_ID+' FOR UPDATE',[id])).rows[0];
      const state=row?.creative?.parallax;
      if(!state?.board||!['ready','submitted'].includes(row.status))throw new Conflict('ร่างยังไม่พร้อม');
      const board=Board.parse(state.board),job=await work(cl,row,true);
      const history=await readHistory(cl,id);
      const unresolved=history.some(x=>['reserved','started','uncertain'].includes(x.status));
      const order=quoteFor(row,board,history,'');
      if(action==='cancel'){
        if(!job||b.job_id!==job.id||!['NEW','RUNNING'].includes(job.status)||job.stage==='delivery')throw new Conflict('งานนี้หยุดแล้วหรือกำลังส่งไฟล์');
        await cl.query("UPDATE jobs SET status='CANCELLED',locked_by=NULL,locked_until=NULL,updated_at=now() WHERE id=$1",[job.id]);
        await cl.query("UPDATE episodes SET status='CANCELLED' WHERE id=$1",[row.episode_id]);
      }else if(action==='settle'){
        // Owner-reviewed loss: the provider may have charged, but no durable output exists.
        // Count the full reservation as spent, retire the key, and require a fresh quote and approval.
        if(!job||b.job_id!==job.id||b.confirm!==true||typeof b.call_id!=='string'||!idSchema.safeParse(b.call_id).success||
            !['RECONCILIATION',...paused].includes(job.status))
          throw new Conflict('ปิดคำขอเดิมได้เมื่องานหยุดแล้วและยืนยันยอดเท่านั้น');
        const closed=await cl.query(`UPDATE creative_calls SET status='reconciled',actual_usd=reserved_usd,
            call_key=call_key||':lost:'||id::text,updated_at=now(),
            usage=coalesce(usage,'{}'::jsonb)||jsonb_build_object('reconciliation_source','owner_accepted_loss','accepted_at',now())
          WHERE id=$1 AND job_id=$2 AND status='uncertain' AND result IS NULL RETURNING id`,[b.call_id,job.id]);
        if(!closed.rowCount)throw new Conflict('ไม่พบคำขอที่รอตรวจผล');
        const left=await cl.query("SELECT 1 FROM creative_calls WHERE job_id=$1 AND status IN ('reserved','started','uncertain') LIMIT 1",[job.id]);
        if(!left.rowCount){
          await cl.query("UPDATE jobs SET status='CANCELLED',locked_by=NULL,locked_until=NULL,updated_at=now() WHERE id=$1",[job.id]);
          await cl.query("UPDATE episodes SET status='CANCELLED' WHERE id=$1",[row.episode_id]);
          state.version=(state.version||0)+1;
          await cl.query("UPDATE drafts SET creative=$2,job_id=NULL,episode_id=NULL,status='ready',updated_at=now() WHERE id=$1",[id,row.creative]);
        }
      }else if(action==='approve'&&job&&job.revision===b.revision&&b.confirm===true){
        // The second click must never queue another job, even after the worker has reserved money.
      }else if(unresolved){
        throw new Conflict('กรุณาตรวจผลคำขอเดิมก่อนเพื่อป้องกันการคิดเงินซ้ำ');
      }else if(action==='resume'){
        if(!job||b.job_id!==job.id||!paused.includes(job.status))throw new Conflict('งานนี้เริ่มต่อไม่ได้');
        if(job.retry_after&&new Date(job.retry_after).getTime()>Date.now())throw new Conflict('ยังอยู่ในช่วงพักคำขอ กรุณารอตามเวลาที่แสดง');
        const {work:approved,music_rights}=(await cl.query("SELECT package->'production' AS work,package#>'{creative,music_rights}' AS music_rights FROM jobs WHERE id=$1",[job.id])).rows[0];
        const priceChanged=Object.entries(order.plan).some(([key,u])=>!u.reuse&&
          (u.key!==approved.plan[key]?.key||u.cap!==approved.plan[key]?.cap||approved.plan[key].reuse));
        if(order.quote.reason||priceChanged)throw new Conflict('ราคา วงเงิน หรือไฟล์อ้างอิงเปลี่ยน กรุณาขอใบราคาใหม่');
        const reason=await ready(board,cl,{music_rights:music_rights?.id==='owner-confirmed:'+row.id});if(reason)throw new Conflict(reason);
        if(Object.values(order.plan).some(u=>!u.reuse&&u.category==='painting'))
          await (deps.checkBrain??sceneCatalog.verify)(board.settings.scene_brain);
        await cl.query("UPDATE jobs SET status='NEW',error=NULL,updated_at=now(),finished_at=NULL,locked_by=NULL,locked_until=NULL WHERE id=$1",[job.id]);
        await cl.query("UPDATE episodes SET status='NEW' WHERE id=$1",[row.episode_id]);
      }else{
        if(b.revision!==order.revision)throw new Conflict('ร่างหรือราคาเปลี่ยนแล้ว กรุณาตรวจอีกครั้ง');
        if(action==='approve'){
          if(job||row.status!=='ready'||b.confirm!==true)throw new Conflict('ต้องยืนยันใบราคาปัจจุบัน');
          const ack:Ack={music_rights:b.music_rights===true};
          const reason=order.quote.reason||await ready(board,cl,ack);
          if(reason)throw new Conflict(reason);
          await enqueue(cl,row,board,order,deps,ack);
        }else{
          if(job?.retry_after&&new Date(job.retry_after).getTime()>Date.now())throw new Conflict('กำลังพักคำขอชั่วคราว');
          if(job&&!editable.includes(job.status))throw new Conflict('หยุดงานก่อนแก้ไข');
          if(action==='save'){
            const next=Board.parse(b.board);
            if(hash(board.characters)!==hash(next.characters)||hash(board.style_bible)!==hash(next.style_bible)||
                hash({...next.settings,max_usd:0})!==hash({...board.settings,max_usd:0})||
                hash(next.scenes.map(x=>x.source_id))!==hash(board.scenes.map(x=>x.source_id)))
              throw new Conflict('สร้างร่างใหม่เมื่อต้องเปลี่ยนโมเดลหรือโครงเรื่อง');
            if(!job&&hash(board)===hash(next))throw new Conflict('ไม่มีการเปลี่ยนแปลง');
            if(next.scenes.some((x,i)=>x.text!==board.scenes[i].text))state.edited_text=true;
            state.board=next;
          }else{
            const scene=board.scenes.find(x=>x.id===b.scene_id);
            if(!job||!scene||!['paint','main','render','audio',...(scene.sfx?['sfx']:[]),...(scene.ambience?['ambience']:[]),...(board.settings.music?['music']:[]),...scene.layers.map(l=>l.id),...scene.characters.map(k=>'reference:'+k)].includes(b.asset))throw new Conflict('ไม่พบชิ้นงานที่ต้องซ่อม');
            const key=b.asset==='music'||b.asset.startsWith('reference:')?b.asset:/^l/.test(b.asset)?'layer:'+scene.id+':'+b.asset:b.asset+':'+scene.id;
            const count=state.repairs?.[key]||0;
            if(count>=3)throw new Conflict('ซ่อมชิ้นงานนี้ครบ 3 ครั้งแล้ว กรุณาตรวจต้นฉบับ');
            state.repairs={...state.repairs,[key]:count+1};
            state.variants={...state.variants,[key]:randomUUID()};
          }
          if(job&&!['READY_TO_POST','CANCELLED'].includes(job.status)){
            await cl.query("UPDATE jobs SET status='CANCELLED',updated_at=now() WHERE id=$1",[job.id]);
            await cl.query("UPDATE episodes SET status='CANCELLED' WHERE id=$1",[row.episode_id]);
          }
          state.version=(state.version||0)+1;
          await cl.query("UPDATE drafts SET creative=$2,job_id=NULL,episode_id=NULL,status='ready',updated_at=now() WHERE id=$1",[id,row.creative]);
        }
      }
      await cl.query('COMMIT');
    }catch(e){await cl.query('ROLLBACK');return reject(c,e);}finally{cl.release();}
    try{return c.json(await view(id));}catch(e){return reject(c,e);}
  });
}
