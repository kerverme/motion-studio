import {randomUUID} from 'node:crypto';
import type pg from 'pg';
import {processResearchQueue} from './run-job.js';
import {syncNotion} from './notion.js';
import {reconcileUsage} from './provider.js';

/** One round of work after another, never two at a time. Whatever ends a round, the next one can start. */
export function createTick(pool:pg.Pool,health:any,recordHealth:()=>Promise<void>,log:(event:string,data?:any)=>void) {
 let busy=false,workerId=randomUUID();
 return async function tick(){
  if(busy)return;busy=true;health.busy=true;let db:pg.PoolClient|undefined,locked=false;
  try{
   db=await pool.connect();
   // One container at a time. A redeploy has two up for a moment, and the new one would take over the job that the
   // old one is still working on.
   locked=Boolean((await db.query('SELECT pg_try_advisory_lock(424249) AS locked')).rows[0].locked);if(!locked)return;
   health.last_tick=new Date().toISOString();
   await processResearchQueue(pool,db,workerId,log);
   await db.query("UPDATE trend_sources SET status='Expired',notion_synced_at=NULL WHERE status='Active' AND last_trend_evidence_at<now()-interval '7 days'");
   for(const row of (await db.query("SELECT * FROM trend_sources WHERE notion_synced_at IS NULL ORDER BY last_checked DESC LIMIT 10")).rows){try{await syncNotion(db,row);}catch{log('notion_sync_pending',{source_id:row.id});}}
   try{await reconcileUsage(db);}catch{log('usage_reconciliation_pending');}
   health.error=null;
  }catch(e){
   health.error=e instanceof Error?e.message.slice(0,200):'Worker failed';log('worker_error',{error:health.error});
   // A job this round left running has nobody working on it. Under a new id the next round goes on with it at once,
   // as a new process would, and not after 12 minutes without a sign of life.
   workerId=randomUUID();
  }finally{
   if(locked)await db!.query('SELECT pg_advisory_unlock(424249)').catch(()=>{});
   db?.release();busy=false;health.busy=false;await recordHealth().catch(()=>{});
  }
 };
}
