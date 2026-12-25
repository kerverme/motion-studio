// Private, fixed-content qualification. Never create an episode, publish or call a provider from a GET.
import type {Hono,Context,Next} from 'hono';
import {bodyLimit} from 'hono/body-limit';
import type pg from 'pg';
import {z} from 'zod';
import {hash} from './creative.js';
import {IMAGE_MODEL} from './parallax-quote.js';

const key='parallax-trial-v1', base='/app/api/parallax-trial';
const retryKey=key+'-images-after-402', fixedKey=key+'-images-v2';
const trialKeys=[fixedKey,retryKey,key]; // Most recent first. One durable slot per approved recovery.
// A failed composition can be repeated from the saved voice and images. No provider request, no charge.
const renderPrefix=key+'-render-',renderLike=renderPrefix+'%',renderAttempts=5;
const latest=`(idempotency_key=ANY($1::text[]) OR idempotency_key LIKE $2)`;
const newest=`ORDER BY idempotency_key LIKE $2 DESC,j.created_at DESC,array_position($1::text[],idempotency_key)`;
const parts=['video','main','voice','l1','l2','l3','l4','composite'];
const text='แสงเล็ก ๆ จากเรือกระดาษ กำลังล่องไปตามสายน้ำยามค่ำคืน';
const resumeKind=z.enum(['images-402','images-400','render']);
const ack=z.object({confirm:z.literal(true),resume:resumeKind.optional(),revision:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
const capabilities=z.object({
  version:z.literal(1),imageRequestVersion:z.literal(2),storage:z.literal(true),voice:z.boolean(),voiceHash:z.string().regex(/^[a-f0-9]{64}$/),
  image:z.object({model:z.literal(IMAGE_MODEL),available:z.boolean(),reason:z.string().regex(/^[a-z0-9_]{0,40}$/)})
});
async function probe(){
  const url=new URL('/parallax-trial-capabilities',process.env.LEMO_WORKER_HEALTH_URL||'http://lemo-worker.railway.internal:8080/health');
  const res=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(12000)});
  if(res.ok)return res.json();
}
type Deps={guard:(c:Context,n:Next)=>Promise<any>;signAsset?:(key:string)=>Promise<string|null>;probe?:()=>Promise<unknown>};
export function registerParallaxTrial(app:Hono,pool:pg.Pool,deps:Deps){
  async function offer(){
    if(process.env.PARALLAX_ENABLED!=='true'||!deps.signAsset)return null;
    const r=capabilities.safeParse(await (deps.probe||probe)().catch(()=>null));
    if(!r.success)return null;
    const {image,voice,voiceHash}=r.data;
    const allocations={images:image.available?1.46:0,narration:voice ? .01 : 0};
    const quote={version:1,imageRequestVersion:r.data.imageRequestVersion,imageModel:image.available?IMAGE_MODEL:null,voiceModel:voice?'eleven_v4':null,
      voiceHash,text,outputs:image.available?5:0,resolution:'1K',allocations,maxUsd:allocations.images+allocations.narration};
    return {quote,revision:hash(quote),imageReason:image.reason};
  }
  // A payment refusal permits one new image-only offer. Leave the old call, approval
  // and reservation intact. No timeout, pending receipt or existing output qualifies.
  async function recovery(db:pg.Pool|pg.PoolClient,current:Awaited<ReturnType<typeof offer>>,resume:z.infer<typeof resumeKind>){
    if(!current?.quote.imageModel)return null;
    const row=(await db.query(`SELECT j.id,j.package#>>'{creative,draft_id}' AS draft_id,
        v.id AS voice,m.id AS refusal,a.sha256
      FROM jobs j JOIN creative_calls m ON m.job_id=j.id AND m.call_key='main'
      JOIN creative_calls v ON v.job_id=j.id AND v.call_key='voice'
      JOIN assets a ON a.job_id=j.id AND a.storage_key=v.result->>'audio_key'
      WHERE j.idempotency_key=$1 AND j.status='FAILED' AND j.removed_at IS NULL AND j.episode_id IS NULL
        AND j.package#>>'{creative,engine}'='parallax_trial' AND j.result#>>'{errors,main}'='http_402'
        AND j.package#>>'{trial,voiceHash}'=$2 AND j.package#>>'{trial,text}'=$3
        AND m.provider='gemini' AND m.model=$4 AND m.status='uncertain' AND m.error='ImageProviderError'
        AND m.provider_id IS NULL AND m.result IS NULL AND coalesce(m.usage,'{}')='{}'
        AND (m.actual_usd IS NULL OR m.actual_usd=0)
        AND v.status='complete' AND v.provider='elevenlabs' AND v.model='eleven_v4'
        AND v.result ? 'alignment' AND a.kind='px_trial' AND a.meta->>'part'='voice'
        AND a.storage_key='jobs/'||j.id::text||'/trial/voice/'||a.sha256||'.mp3'
        AND (SELECT count(*) FROM creative_calls WHERE job_id=j.id)=2
        AND NOT EXISTS(SELECT 1 FROM assets WHERE job_id=j.id AND kind='px_trial' AND meta->>'part' NOT IN ('voice','probe'))
        ${'release' in db?'FOR UPDATE OF j,m,v,a':''}`,[key,current.quote.voiceHash,text,IMAGE_MODEL])).rows[0];
    if(!row)return null;
    // The pre-fix image-only attempt must belong to this precise voice and 402 receipt.
    // Never treat an arbitrary 400, a timeout or an existing asset as permission to resubmit.
    let correction;
    if(resume==='images-400'){
      correction=(await db.query(`SELECT j.id,m.id AS refusal FROM jobs j JOIN creative_calls m ON m.job_id=j.id
          JOIN creative_approvals p ON p.job_id=j.id AND p.quote=j.package->'trial'
        WHERE j.idempotency_key=$1 AND j.kind='lemo_director' AND j.status='FAILED'
          AND j.removed_at IS NULL AND j.episode_id IS NULL AND j.locked_by IS NULL
          AND j.package#>>'{creative,engine}'='parallax_trial' AND j.package#>>'{creative,draft_id}'=$2
          AND j.package#>'{trial,reuse}'=$3::jsonb AND NOT (j.package->'trial' ? 'imageRequestVersion')
          AND j.result->'errors'='{"main":"http_400"}'::jsonb
          AND m.call_key='main' AND m.category='images' AND m.provider='gemini' AND m.model=$4
          AND m.status='reconciled' AND m.actual_usd=0 AND m.error='http_400'
          AND m.provider_id IS NULL AND m.result IS NULL AND coalesce(m.usage,'{}')='{}'
          AND (SELECT count(*) FROM creative_calls WHERE job_id=j.id)=1
          AND NOT EXISTS(SELECT 1 FROM assets WHERE job_id=j.id AND kind='px_trial'
                         AND meta->>'part' IS DISTINCT FROM 'probe')
        ${'release' in db?'FOR UPDATE OF j,m,p':''}`,[retryKey,row.draft_id,row,IMAGE_MODEL])).rows[0];
      if(!correction)return null;
    }
    const quote={...current.quote,voiceModel:null,reuse:row,...(correction?{correction}:{}),
      allocations:{images:1.46,narration:0},maxUsd:1.46};
    return {quote,revision:hash(quote)};
  }
  // Offer a free re-composition when the newest attempt failed only at composition
  // and every paid input (voice receipt, main image, four layers) is saved and intact.
  async function renderOffer(db:pg.Pool|pg.PoolClient){
    if(process.env.PARALLAX_ENABLED!=='true'||!deps.signAsset)return null;
    const last=(await db.query(`SELECT j.id,j.idempotency_key,j.status,j.result,j.package->'trial' AS quote FROM jobs j
      WHERE ${latest} AND j.kind='lemo_director' AND j.removed_at IS NULL ${newest} LIMIT 1`,[trialKeys,renderLike])).rows[0];
    if(!last||last.status!=='FAILED'||!last.result?.errors?.render)return null;
    const source=last.quote?.render?.source??last.id;
    const row=(await db.query(`SELECT j.id,j.package#>>'{creative,draft_id}' AS draft_id,
        coalesce(j.package#>>'{trial,reuse,id}',j.id::text) AS voice_job,
        (SELECT count(*) FROM jobs WHERE idempotency_key LIKE $2)::int AS attempts
      FROM jobs j WHERE j.id=$1 AND j.idempotency_key=ANY($3::text[]) AND j.status='FAILED' AND j.locked_by IS NULL
        AND j.removed_at IS NULL AND j.episode_id IS NULL AND j.package#>>'{creative,engine}'='parallax_trial'
        AND j.result#>'{errors}' ? 'render' AND j.package#>>'{trial,text}'=$4
        AND (SELECT count(DISTINCT meta->>'part') FROM assets WHERE job_id=j.id AND kind='px_trial'
             AND meta->>'part' IN ('main','l1','l2','l3','l4'))=5`,[source,renderLike,trialKeys,text])).rows[0];
    if(!row||row.attempts>=renderAttempts)return null;
    const voice=(await db.query(`SELECT 1 FROM creative_calls v JOIN assets a ON a.job_id=v.job_id AND a.storage_key=v.result->>'audio_key'
      WHERE v.job_id=$1 AND v.call_key='voice' AND v.status='complete' AND v.provider='elevenlabs' AND v.model='eleven_v4'
        AND v.result ? 'alignment' AND a.kind='px_trial' AND a.meta->>'part'='voice'`,[row.voice_job])).rowCount;
    if(!voice)return null;
    const quote={version:1,text,render:{source:row.id,voice_job:row.voice_job,draft_id:row.draft_id,attempt:row.attempts+1},
      imageModel:null,voiceModel:null,outputs:0,resolution:'1K',allocations:{},maxUsd:0};
    return {quote,revision:hash(quote)};
  }
  app.get(base,deps.guard,async c=>{
    c.header('Cache-Control','private, no-store');
    const job=(await pool.query(`SELECT id,CASE WHEN status='RUNNING' AND locked_until < now() THEN 'RECONCILIATION' ELSE status END AS status,
      stage,progress,package->'trial' AS quote,result FROM jobs j WHERE ${latest} ${newest} LIMIT 1`,[trialKeys,renderLike])).rows[0];
    if(!job)return c.json((await offer())||{reason:'ยังติดต่อ worker หรือพื้นที่เก็บไฟล์ส่วนตัวไม่ได้'});
    const reuse=job.quote.reuse;
    const error=job.result?.errors?.main;
    const resume=!reuse&&error==='http_402'?'images-402':
      reuse&&!job.quote.correction&&!job.quote.imageRequestVersion&&error==='http_400'?'images-400':null;
    const retry=resume&&job.status==='FAILED'?await recovery(pool,await offer(),resume):null;
    const again=!retry&&job.status==='FAILED'?await renderOffer(pool):null;
    // A re-composition shows the paid calls and images of the attempt it reuses.
    const render=job.quote.render,source=render?.source||job.id,voiceJob=render?.voice_job||reuse?.id||null;
    const calls=(await pool.query(`SELECT call_key,model,status,actual_usd,usage->'outputs' AS outputs,
      usage->'total_input_tokens' AS inputs,usage->'total_output_tokens' AS output_tokens,usage->'total_thought_tokens' AS thoughts,
      usage->'character_cost' AS character_cost FROM creative_calls WHERE job_id=$1 OR (job_id=$2 AND call_key='voice') ORDER BY created_at`,[source,voiceJob])).rows;
    const media=(await pool.query(`SELECT DISTINCT meta->>'part' AS part FROM assets WHERE kind='px_trial' AND (job_id=$1
      OR (job_id=$3 AND meta->>'part' IN ('main','l1','l2','l3','l4','composite') AND NOT EXISTS(SELECT 1 FROM assets o
        WHERE o.job_id=$1 AND o.kind='px_trial' AND o.meta->>'part'=assets.meta->>'part'))
      OR (job_id=$2 AND meta->>'part'='voice'))`,[job.id,voiceJob,render?source:null])).rows;
    return c.json({job,calls,retry:retry?{resume,revision:retry.revision,maxUsd:retry.quote.maxUsd}:again?{resume:'render',revision:again.revision,maxUsd:0}:null,
      media:media.map(v=>v.part).filter(p=>parts.includes(p))});
  });
  app.get(base+'/media/:part',deps.guard,async c=>{
    c.header('Cache-Control','private, no-store');
    c.header('Referrer-Policy','no-referrer');
    const part=c.req.param('part');
    if(!parts.includes(part))return c.notFound();
    const row=(await pool.query(`SELECT a.storage_key,j.id FROM jobs j JOIN assets a ON j.id=a.job_id
      WHERE ${latest} AND a.kind='px_trial' AND a.meta->>'part'=$3
      ${newest} LIMIT 1`,[trialKeys,renderLike,part])).rows[0];
    if(!row||!row.storage_key.startsWith('jobs/'+row.id+'/trial/'))return c.notFound();
    const url=await deps.signAsset?.(row.storage_key);
    return url?.startsWith('https://')?c.redirect(url):c.notFound();
  });
  app.post(base,deps.guard,bodyLimit({maxSize:1024}),async c=>{
    const parsed=ack.safeParse(await c.req.json().catch(()=>null));
    if(!parsed.success)return c.json({error:'โปรดยืนยันรายการทดสอบก่อน'},400);
    const resume=parsed.data.resume;
    if(resume==='render')return rerender(parsed.data.revision);
    const current=await offer();
    const requestKey=resume==='images-400'?fixedKey:resume?retryKey:key;
    if(!current?.quote.maxUsd)return c.json({error:'การตั้งค่าเปลี่ยน โปรดตรวจสอบอีกครั้ง'},409);
    const db=await pool.connect();
    try{
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',[key]);
      let job=(await db.query("SELECT id,package#>>'{creative,revision}' AS revision FROM jobs WHERE idempotency_key=$1",[requestKey])).rows[0];
      const approved=job?null:resume?await recovery(db,current,resume):current;
      if(parsed.data.revision!==(job?.revision||approved?.revision)){
        await db.query('ROLLBACK');
        return c.json({error:'ตรวจใบยืนยันอีกครั้ง ระบบจะไม่ส่งภาพซ้ำเมื่อผลเดิมยังไม่ชัดเจน'},409);
      }
      if(!job&&approved){
        const {quote,revision}=approved;
        const draft='reuse' in quote?{id:(quote.reuse as {draft_id:string}).draft_id}:(await db.query("INSERT INTO drafts(topic,status,creative) VALUES($1,'submitted',$2) RETURNING id",
          ['ทดสอบ Parallax · เรือกระดาษ',{parallax_trial:true}])).rows[0];
        const pkg={creative:{engine:'parallax_trial',draft_id:draft.id,revision},trial:quote};
        job=(await db.query(`INSERT INTO jobs(kind,package,package_sha256,idempotency_key,max_attempts)
          VALUES('lemo_director',$1,$2,$3,1) RETURNING id`,[pkg,hash(pkg),requestKey])).rows[0];
        await db.query(`INSERT INTO creative_approvals(draft_id,revision,quote,allocations,max_usd,unknown_ack,job_id)
          VALUES($1,$2,$3,$4,$5,true,$6)`,[draft.id,revision,quote,quote.allocations,quote.maxUsd,job.id]);
        if(!resume)await db.query('UPDATE drafts SET job_id=$1 WHERE id=$2',[job.id,draft.id]);
      }
      await db.query('COMMIT');
      return c.json({id:job.id});
    }catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}
  });
  // Re-composition: the same confirmation twice returns the same job; a stale one is refused.
  async function rerender(revision:string){
    const db=await pool.connect();
    try{
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',[key]);
      let job=(await db.query("SELECT id FROM jobs WHERE idempotency_key LIKE $1 AND package#>>'{creative,revision}'=$2",[renderLike,revision])).rows[0];
      if(!job){
        const approved=await renderOffer(db);
        if(!approved||approved.revision!==revision){
          await db.query('ROLLBACK');
          return Response.json({error:'ตรวจสถานะอีกครั้ง รายการประกอบคลิปเปลี่ยนแล้ว'},{status:409});
        }
        const {quote}=approved,pkg={creative:{engine:'parallax_trial',draft_id:quote.render.draft_id,revision},trial:quote};
        job=(await db.query(`INSERT INTO jobs(kind,package,package_sha256,idempotency_key,max_attempts)
          VALUES('lemo_director',$1,$2,$3,1) RETURNING id`,[pkg,hash(pkg),renderPrefix+quote.render.attempt])).rows[0];
        // max_usd must be positive; nothing is reserved because this job makes no provider request.
        await db.query(`INSERT INTO creative_approvals(draft_id,revision,quote,allocations,max_usd,unknown_ack,job_id)
          VALUES($1,$2,$3,$4,0.000001,true,$5)`,[quote.render.draft_id,revision,quote,quote.allocations,job.id]);
      }
      await db.query('COMMIT');
      return Response.json({id:job.id});
    }catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}
  }
}
