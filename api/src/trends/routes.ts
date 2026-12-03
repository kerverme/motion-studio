import type {Hono,Context,Next} from 'hono';
import type pg from 'pg';
import {z} from 'zod';
import {createHash,randomUUID} from 'node:crypto';
import {platformCoverage} from './coverage.js';
import {eligibleTrends,publicTrend} from './store.js';
import {PgResearchBudget} from '../firecrawl-budget.js';
import {readModels,type ModelSource} from '../openai-models.js';
export const trendSettings=()=>({enabled:process.env.MOTION_TREND_RESEARCH_ENABLED==='1',engine:'alexandria',verified_platforms:(process.env.TREND_VERIFIED_PLATFORMS||'').split(',').filter(x=>['tiktok','instagram','youtube'].includes(x)),window_days:7,refresh_hours:null,minimum_score:Number(process.env.TREND_MIN_SCORE)||70,timezone:'Asia/Bangkok',credit_limit:25,research_model:process.env.TREND_RESEARCH_MODEL||null});
const Request=z.object({request_id:z.string().uuid(),platform:z.enum(['tiktok','instagram','youtube','both']).default('both'),query:z.string().trim().min(2).max(400).default('เรื่องใกล้ตัว วิทยาศาสตร์ เทคโนโลยี และกระแสสังคมไทย'),audience:z.string().trim().min(2).max(200).default('คนไทยทั่วไป'),count:z.number().int().min(1).max(10).default(10),model:z.string().min(1).max(100).optional()});
const QuickRequest=z.object({request_id:z.string().uuid(),mode:z.literal('web_top5'),query:z.string().trim().min(2).max(400).transform(q=>q.replace(/\s+/g,' ')),model:z.string().min(1).max(100)}).strict();
// A price-only stop occurred before social execution. Reuse a recent web plan and its original budget once.
const retryPricing=`j.state='partial' AND r.created_at>now()-interval '7 days' AND NOT (j.checkpoint ? 'price_rechecked')
  AND j.checkpoint ? 'plan' AND j.checkpoint @> '{"web_attempted":true,"warnings":[{"code":"uncertain_cost"}]}'
  AND j.checkpoint->'calls'='[]'::jsonb AND j.checkpoint->'evidence'='[]'::jsonb AND j.checkpoint->'patterns'='[]'::jsonb
  AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(j.checkpoint->'warnings') w WHERE w->>'code' IS DISTINCT FROM 'uncertain_cost')
  AND NOT EXISTS(SELECT 1 FROM firecrawl_requests f WHERE f.research_job_id=j.budget_id)`;
const savedOpenAIResponse=`SELECT c.response_id FROM trend_provider_calls c
  WHERE c.research_run_id=r.id AND c.status IN ('started','failed') AND c.response_id IS NOT NULL
    AND COALESCE(c.api_usage->>'provider_status','') NOT IN ('failed','incomplete')
    AND NOT (c.call_key LIKE '%:after_cancel' AND COALESCE(c.api_usage->>'provider_status','')='cancelled')
    AND NOT EXISTS(SELECT 1 FROM trend_provider_calls repair WHERE repair.call_key=c.call_key||':after_cancel')
  ORDER BY c.created_at DESC LIMIT 1`;
const retryOpenAI=`j.state='failed' AND EXISTS(${savedOpenAIResponse})`;
export function registerTrendRoutes(app:Hono,pool:pg.Pool,guard:(c:Context,next:Next)=>Promise<any>,models?:ModelSource){
  const presentRun=async(r:any)=>{
    const budget=r.budget_id?await new PgResearchBudget(pool).snapshot(r.budget_id):null;
    const unknown=r.budget_id?Number((await pool.query('SELECT count(*)::int AS n FROM firecrawl_requests WHERE research_job_id=$1 AND reported_credits IS NULL',[r.budget_id])).rows[0].n):0;
    const details=r.details||{};
    const ids=details.verified_source_ids;
    const notionSynced=Array.isArray(ids)?Number((await pool.query(
      'SELECT count(*)::int AS n FROM trend_sources WHERE id=ANY($1::uuid[]) AND notion_page_id IS NOT NULL AND notion_synced_at IS NOT NULL',[ids]
    )).rows[0].n):null;
    const covered=details.platforms||(r.finished_at&&details.engine==='alexandria'
      ? platformCoverage(r.request?.platform,details.calls,details.warnings):[]);
    return {...r,details:{...details,platforms:covered,notion_synced_count:notionSynced},
      firecrawl:budget?{...budget,actual:unknown?null:budget.reported,unreported_calls:unknown,estimated:budget.committed}:null};
  };
  app.get('/app/api/studio/trends',guard,async c=>{
    const platform=['tiktok','instagram','youtube'].includes(c.req.query('platform')||'')?c.req.query('platform')!:'both';
    const settings=trendSettings();
    const runs=(await pool.query(`SELECT r.id,COALESCE(j.state,r.status) AS status,r.request,r.created_at,r.finished_at,r.error,r.duration_ms,r.evidence_count,r.eligible_count,r.details,j.budget_id,(${retryOpenAI}) AS can_resume_openai,(${retryPricing}) AS can_retry_pricing,
      (SELECT COALESCE(sum(estimated_usd),0) FROM trend_provider_calls WHERE research_run_id=r.id) AS known_estimated_usd,
      (SELECT count(*)::int FROM trend_provider_calls WHERE research_run_id=r.id AND estimated_usd IS NULL) AS unpriced_calls
      FROM trend_research_runs r LEFT JOIN trend_alexandria_jobs j ON j.run_id=r.id ORDER BY r.created_at DESC LIMIT 12`)).rows;
    const catalog=(await pool.query('SELECT provider,tools,checked_at,error FROM trend_alexandria_catalog')).rows.map(r=>({provider:r.provider,checked_at:r.checked_at,error:r.error,tools:r.tools.filter((t:any)=>/^(tiktok|instagram|youtube)\//.test(t.capability)).map((t:any)=>({capability:t.capability,credits:t.creditsCost,maximum:t.billing?.maxCredits??null,per_record:t.perRecord}))}));
    const heartbeat=(await pool.query("SELECT data FROM integrations WHERE provider='alexandria_worker'")).rows[0]?.data||null;
    return c.json({...settings,worker:heartbeat,catalog,trends:settings.enabled?(await eligibleTrends(pool,platform)).map(publicTrend):[],runs:await Promise.all(runs.map(presentRun))});
  });
  // Read the active job and last result independently. Opening the page never creates a run.
  const latestRun=async(where:string)=>(await pool.query(
    `SELECT r.id,j.state AS status,r.request,r.created_at,r.started_at,r.finished_at,r.details,r.eligible_count,r.error,j.budget_id,(${retryOpenAI}) AS can_resume_openai
       FROM trend_research_runs r JOIN trend_alexandria_jobs j ON j.run_id=r.id WHERE ${where}
       ORDER BY r.created_at DESC,r.id DESC LIMIT 1`)).rows[0] || null;
  const view=async(row:any)=>{
    if(!row)return null;
    const quick=row.request?.mode==='web_top5';
    const legacy=!quick && row.eligible_count>0 ? (await pool.query(`SELECT title,research_summary,source_url FROM trend_sources
      WHERE research_run_id=$1 AND (id=ANY($2::uuid[]) OR ($2::uuid[] IS NULL AND verification_status='corroborated_pattern'))
      ORDER BY (COALESCE(score_details->>'signal','')='growing') DESC,trend_score DESC,last_trend_evidence_at DESC LIMIT 5`,[row.id,row.details?.verified_source_ids??null])).rows:[];
    const budget=await new PgResearchBudget(pool).snapshot(row.budget_id);
    return {id:row.id,status:row.status,query:row.request.query,model:row.request.model,created_at:row.created_at,
      finished_at:row.finished_at,error:row.error,budget:{committed:budget.committed,limit:25},stage:row.details?.openai_stage,
      provider_status:row.details?.provider_status,legacy:!quick,can_resume_openai:!quick && !!row.can_resume_openai,
      results:quick?row.details?.ranked||[]:legacy.map(t=>({title:t.title,reason:t.research_summary,sources:[{url:t.source_url,title:t.title}]})),
      source_report:quick?row.details?.source_report??null:null,source_leads:quick?row.details?.source_leads??[]:[],
      warnings:quick?(row.details?.warnings||[]):[]};
  };
  app.get('/app/api/studio/trends/current',guard,async c=>{
    const [active,last,result]=await Promise.all([
      latestRun("j.state IN ('queued','running')"),latestRun('true'),latestRun("j.state IN ('done','partial') AND r.eligible_count>0")]);
    return c.json({current:await view(active || last),last_result:result && result.id!==(active||last)?.id ? await view(result):null});
  });
  app.post('/app/api/studio/trends/refresh',guard,async c=>{
    const settings=trendSettings();if(!settings.enabled)return c.json({error:'ระบบค้นหาเทรนด์ยังไม่เปิดใช้งาน โหมด Creative ใช้งานได้ตามปกติ'},503);
    const raw=await c.req.json().catch(()=>null);
    const parsed=raw?.mode==='web_top5'?QuickRequest.safeParse(raw):Request.safeParse(raw);if(!parsed.success)return c.json({error:'ข้อมูลคำขอค้นหาเทรนด์ไม่ถูกต้อง'},422);
    const {request_id,model:selectedModel,...input}=parsed.data;
    const hashRequest=(model:string)=>createHash('sha256').update(JSON.stringify({...input,model})).digest('hex');
    const lookup=`SELECT j.run_id,j.state,a.request_hash,r.request->>'model' AS model
      FROM trend_alexandria_requests a JOIN trend_alexandria_jobs j ON j.run_id=a.run_id
      JOIN trend_research_runs r ON r.id=j.run_id WHERE a.request_id=$1`;
    const replay=(saved:{run_id:string;state:string;model:string;request_hash:string})=>
      saved.request_hash===hashRequest(selectedModel??saved.model) ? c.json({id:saved.run_id,status:saved.state,model:saved.model},200) : c.json({error:'คำขอเดิมใช้ข้อมูลอื่นไปแล้ว'},409);
    const saved=(await pool.query(lookup,[request_id])).rows[0];
    if(saved)return replay(saved);
    const quick='mode' in input && input.mode==='web_top5';
    const model=selectedModel??settings.research_model;
    const invalidModel=()=>c.json({error:'กรุณาเลือกสมองค้นหาเทรนด์จากรายชื่อ OpenAI ที่บัญชีใช้ได้'},422);
    if(!model)return invalidModel();
    const request={...input,model},hash=hashRequest(model);
    const resumable=`SELECT j.run_id,j.state,r.request FROM trend_alexandria_jobs j JOIN trend_research_runs r ON r.id=j.run_id
      WHERE j.state IN ('running','queued') OR (j.request_hash=$1 AND EXISTS (
        SELECT 1 FROM trend_provider_calls p WHERE p.research_run_id=r.id AND p.response_id IS NULL
          AND (p.status='started' OR p.api_usage->>'create_uncertain'='true')))
      ORDER BY (j.state IN ('running','queued')) DESC,r.created_at DESC LIMIT 1`;
    const prior=quick?(await pool.query(resumable,[hash])).rows[0]:null;
    const catalog=prior?null:await readModels(models);
    const allowed=catalog && (!quick || catalog.source!=='fallback') && catalog.ids.includes(model);
    const db=await pool.connect();
    try{
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,734991))',[request_id]);
      const existing=(await db.query(lookup,[request_id])).rows[0];
      if(existing){await db.query('COMMIT');return replay(existing);}
      if(quick){
        await db.query('SELECT pg_advisory_xact_lock(734994)');
        const active=(await db.query(resumable,[hash])).rows[0] || (prior && (await db.query('SELECT j.run_id,j.state,r.request FROM trend_alexandria_jobs j JOIN trend_research_runs r ON r.id=j.run_id WHERE j.run_id=$1',[prior.run_id])).rows[0]);
        if(active){
          await db.query('INSERT INTO trend_alexandria_requests(request_id,run_id,request_hash) VALUES($1,$2,$3)',[request_id,active.run_id,hash]);
          await db.query('COMMIT');return c.json({id:active.run_id,status:active.state,model:active.request.model,query:active.request.query},200);
        }
      }
      if(!allowed){await db.query('ROLLBACK');return invalidModel();}
      // Reconnect to the same active search even after the ten-minute duplicate-click window.
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,734992))',[hash]);
      let job=(await db.query("SELECT run_id,state FROM trend_alexandria_jobs WHERE request_hash=$1 AND state IN ('queued','running') ORDER BY updated_at DESC LIMIT 1",[hash])).rows[0];
      if(!job){
        const slot='alexandria:'+hash+':'+Math.floor(Date.now()/600000);
        const run=(await db.query("INSERT INTO trend_research_runs(request_key,request,status,heartbeat_at,details) VALUES($1,$2,'running',now(),$3::jsonb) ON CONFLICT(request_key) DO UPDATE SET request_key=EXCLUDED.request_key RETURNING id",[slot,JSON.stringify(request),JSON.stringify({engine:quick?'web_top5':'alexandria'})])).rows[0];
        job=(await db.query('SELECT run_id,state FROM trend_alexandria_jobs WHERE run_id=$1',[run.id])).rows[0];
        if(!job){
          const budgetId=randomUUID();await db.query('INSERT INTO research_jobs(id) VALUES($1)',[budgetId]);
          job=(await db.query('INSERT INTO trend_alexandria_jobs(run_id,request_id,request_hash,budget_id) VALUES($1,$2,$3,$4) RETURNING run_id,state',[run.id,request_id,hash,budgetId])).rows[0];
        }
      }
      await db.query('INSERT INTO trend_alexandria_requests(request_id,run_id,request_hash) VALUES($1,$2,$3)',[request_id,job.run_id,hash]);
      await db.query('COMMIT');return c.json({id:job.run_id,status:job.state,model,credit_limit:25,message:quick?'รับคำค้นแล้ว · Firecrawl สูงสุด 25 เครดิต และ OpenAI Web Search':'รับคำขอแล้ว · ค้นเว็บก่อนตรวจโซเชียล · สูงสุด 25 เครดิต Firecrawl'},202);
    }catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}
  });
  app.get('/app/api/studio/trends/runs/:id',guard,async c=>{
    const id=z.string().uuid().safeParse(c.req.param('id'));if(!id.success)return c.json({error:'not found'},404);
    const r=(await pool.query(`SELECT r.*,j.budget_id,j.state AS status,(${retryOpenAI}) AS can_resume_openai,(${retryPricing}) AS can_retry_pricing FROM trend_research_runs r JOIN trend_alexandria_jobs j ON j.run_id=r.id WHERE r.id=$1 OR r.id=(SELECT run_id FROM trend_alexandria_requests WHERE request_id=$1)`,[id.data])).rows[0];
    if(!r)return c.json({error:'not found'},404);
    if(r.request?.mode==='web_top5')return c.json(await view(r));
    const trends=r.eligible_count>0?(await eligibleTrends(pool,'both',10,r.id)).map(publicTrend):[];
    const openai_calls=(await pool.query(`SELECT split_part(call_key,':',2) AS stage,split_part(call_key,':',3)='after_cancel' AS replacement,
      model,response_id,COALESCE(api_usage->>'provider_status',status) AS status FROM trend_provider_calls
      WHERE research_run_id=$1 ORDER BY created_at`,[r.id])).rows;
    return c.json({...await presentRun(r),trends,openai_calls});
  });
  app.post('/app/api/studio/trends/runs/:id/retry',guard,async c=>{
    const id=z.string().uuid().safeParse(c.req.param('id'));if(!id.success)return c.json({error:'not found'},404);
    const options=await c.req.json().catch(()=>null);
    const replaceCancelled=options?.replace_cancelled===true;
    const r=(await pool.query(`WITH queued AS (
      UPDATE trend_alexandria_jobs j SET state='queued',updated_at=now(),checkpoint=CASE
        WHEN j.state='partial' THEN (j.checkpoint-'patterns'-'warnings') || '{"price_rechecked":true}'::jsonb
        WHEN ${retryOpenAI} THEN jsonb_set(j.checkpoint,'{openai_retry}',jsonb_build_object(
          'at',now(),'response_id',(${savedOpenAIResponse}),'replace_cancelled',$2::boolean))
        ELSE j.checkpoint-'openai_retry' END
      FROM trend_research_runs r WHERE j.run_id=$1 AND r.id=j.run_id AND COALESCE(r.request->>'mode','')<>'web_top5' AND (j.state='failed' OR (${retryPricing})) RETURNING j.run_id)
      UPDATE trend_research_runs SET status='running',error=NULL,finished_at=NULL WHERE id IN (SELECT run_id FROM queued) RETURNING id`,[id.data,replaceCancelled])).rows[0];
    return r?c.json({id:r.id,message:'รับงานเดิมเพื่อตรวจต่อแล้ว'},202):c.json({error:'งานนี้ยังทำต่อไม่ได้'},409);
  });
}
