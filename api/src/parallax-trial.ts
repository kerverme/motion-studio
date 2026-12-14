// Private, fixed-content qualification. Never create an episode, publish or call a provider from a GET.
import type {Hono,Context,Next} from 'hono';
import {bodyLimit} from 'hono/body-limit';
import type pg from 'pg';
import {z} from 'zod';
import {hash} from './creative.js';
import {IMAGE_MODEL} from './parallax-quote.js';

const key='parallax-trial-v1', base='/app/api/parallax-trial';
const parts=['video','main','voice','l1','l2','l3','l4','composite'];
const text='แสงเล็ก ๆ จากเรือกระดาษ กำลังล่องไปตามสายน้ำยามค่ำคืน';
const ack=z.object({confirm:z.literal(true),revision:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
const capabilities=z.object({
  version:z.literal(1),storage:z.literal(true),voice:z.boolean(),voiceHash:z.string().regex(/^[a-f0-9]{64}$/),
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
    const quote={version:1,imageModel:image.available?IMAGE_MODEL:null,voiceModel:voice?'eleven_v4':null,
      voiceHash,text,outputs:image.available?5:0,resolution:'1K',allocations,maxUsd:allocations.images+allocations.narration};
    return {quote,revision:hash(quote),imageReason:image.reason};
  }
  app.get(base,deps.guard,async c=>{
    c.header('Cache-Control','private, no-store');
    const job=(await pool.query(`SELECT id,CASE WHEN status='RUNNING' AND locked_until < now() THEN 'RECONCILIATION' ELSE status END AS status,
      stage,progress,package->'trial' AS quote,result FROM jobs WHERE idempotency_key=$1`,[key])).rows[0];
    if(!job)return c.json((await offer())||{reason:'ยังติดต่อ worker หรือพื้นที่เก็บไฟล์ส่วนตัวไม่ได้'});
    const calls=(await pool.query(`SELECT call_key,model,status,actual_usd,usage->'outputs' AS outputs,
      usage->'total_input_tokens' AS inputs,usage->'total_output_tokens' AS output_tokens,usage->'total_thought_tokens' AS thoughts,
      usage->'character_cost' AS character_cost FROM creative_calls WHERE job_id=$1 ORDER BY created_at`,[job.id])).rows;
    const media=(await pool.query("SELECT meta->>'part' AS part FROM assets WHERE job_id=$1 AND kind='px_trial'",[job.id])).rows;
    return c.json({job,calls,media:media.map(v=>v.part).filter(p=>parts.includes(p))});
  });
  app.get(base+'/media/:part',deps.guard,async c=>{
    c.header('Cache-Control','private, no-store');
    c.header('Referrer-Policy','no-referrer');
    const part=c.req.param('part');
    if(!parts.includes(part))return c.notFound();
    const row=(await pool.query(`SELECT a.storage_key,j.id FROM jobs j JOIN assets a ON j.id=a.job_id
      WHERE j.idempotency_key=$1 AND a.kind='px_trial' AND a.meta->>'part'=$2`,[key,part])).rows[0];
    if(!row||!row.storage_key.startsWith('jobs/'+row.id+'/trial/'))return c.notFound();
    const url=await deps.signAsset?.(row.storage_key);
    return url?.startsWith('https://')?c.redirect(url):c.notFound();
  });
  app.post(base,deps.guard,bodyLimit({maxSize:1024}),async c=>{
    const parsed=ack.safeParse(await c.req.json().catch(()=>null));
    if(!parsed.success)return c.json({error:'โปรดยืนยันรายการทดสอบก่อน'},400);
    const current=await offer();
    if(!current?.quote.maxUsd||current.revision!==parsed.data.revision)return c.json({error:'การตั้งค่าเปลี่ยน โปรดตรวจสอบอีกครั้ง'},409);
    const {quote,revision}=current;
    const db=await pool.connect();
    try{
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',[key]);
      let job=(await db.query('SELECT id FROM jobs WHERE idempotency_key=$1',[key])).rows[0];
      if(!job){
        const draft=(await db.query("INSERT INTO drafts(topic,status,creative) VALUES($1,'submitted',$2) RETURNING id",
          ['ทดสอบ Parallax · เรือกระดาษ',{parallax_trial:true}])).rows[0];
        const pkg={creative:{engine:'parallax_trial',draft_id:draft.id,revision},trial:quote};
        job=(await db.query(`INSERT INTO jobs(kind,package,package_sha256,idempotency_key,max_attempts)
          VALUES('lemo_director',$1,$2,$3,1) RETURNING id`,[pkg,hash(pkg),key])).rows[0];
        await db.query(`INSERT INTO creative_approvals(draft_id,revision,quote,allocations,max_usd,unknown_ack,job_id)
          VALUES($1,$2,$3,$4,$5,true,$6)`,[draft.id,revision,quote,quote.allocations,quote.maxUsd,job.id]);
        await db.query('UPDATE drafts SET job_id=$1 WHERE id=$2',[job.id,draft.id]);
      }
      await db.query('COMMIT');
      return c.json({id:job.id});
    }catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}
  });
}
