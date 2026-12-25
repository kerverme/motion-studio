import {databaseReady,openPool} from '../database.js';
import {createServer} from 'node:http';
import {readFile,readdir} from 'node:fs/promises';
import {Alexandria,verifyResearchModel} from './alexandria.js';
import {createTick} from './tick.js';

const pool=openPool({connectionString:process.env.DATABASE_URL,max:5},'alexandria-trend-research');
const log=(event:string,data:any={})=>console.log(JSON.stringify({event,at:new Date().toISOString(),...data}));
let ready=false;const health:any={adapter:'firecrawl-alexandria',stage:'ready',busy:false};
createServer((req,res)=>{res.writeHead(req.url==='/health'?(ready?200:503):404,{'Content-Type':'application/json'}).end(JSON.stringify({ok:ready,...health}));}).listen(Number(process.env.PORT)||8080,'0.0.0.0');
async function start(){
 await databaseReady(pool,'alexandria-trend-research');
 const db=await pool.connect();
 try{await db.query('SELECT pg_advisory_lock(424242)');
  const done=new Set((await db.query('SELECT name FROM schema_migrations')).rows.map(r=>r.name));
  for(const file of (await readdir(new URL('../../migrations/',import.meta.url))).filter(f=>f.endsWith('.sql')).sort())if(!done.has(file)){
   await db.query('BEGIN');await db.query(await readFile(new URL('../../migrations/'+file,import.meta.url),'utf8'));await db.query('INSERT INTO schema_migrations(name) VALUES($1)',[file]);await db.query('COMMIT');log('migration_applied',{file});
  }
 }catch(e){await db.query('ROLLBACK');throw e;}finally{await db.query('SELECT pg_advisory_unlock(424242)');db.release();}
 const adapter=new Alexandria({apiKey:process.env.FIRECRAWL_API_KEY||''});
 try{health.firecrawl=await adapter.credits();log('firecrawl_credit_balance',health.firecrawl);}catch{health.firecrawl={error:'credit_check_unavailable'};}
 const model=await verifyResearchModel(process.env.TREND_RESEARCH_MODEL||'');health.model=model;
 log('research_model_verified',model);
 try{const notion=await fetch('https://api.notion.com/v1/databases/'+process.env.NOTION_TREND_DATABASE_ID,{headers:{Authorization:'Bearer '+process.env.NOTION_TOKEN,'Notion-Version':'2022-06-28'},signal:AbortSignal.timeout(20000)});
 health.notion={http_status:notion.status,ready:false};
 if(notion.ok){const schema:any=await notion.json();const required=['Provider','Research Model','Category','Verification','Confidence','Estimated Credits','Actual Credits','Supporting Sources'];const missing=required.filter(name=>!schema.properties?.[name]);health.notion={http_status:200,ready:missing.length===0,missing_properties:missing};}
 }catch{health.notion={ready:false,error:'connectivity_unavailable'};}
 log('notion_schema_check',health.notion);
 for(const provider of ['scrapecreators','oriane']){
  try{const tools=await adapter.discover(provider);await pool.query('INSERT INTO trend_alexandria_catalog(provider,tools) VALUES($1,$2) ON CONFLICT(provider) DO UPDATE SET tools=EXCLUDED.tools,checked_at=now(),error=NULL',[provider,JSON.stringify(tools)]);
   log('catalogue_verified',{provider,count:tools.length,tools:tools.filter(t=>/^(tiktok|instagram|youtube)\//.test(t.capability)).map(t=>({capability:t.capability,credits:t.creditsCost,maximum:t.billing?.maxCredits})),discovery_credits:0});
  }catch(e){const error=e instanceof Error?e.message:'Catalogue failed';await pool.query('INSERT INTO trend_alexandria_catalog(provider,error) VALUES($1,$2) ON CONFLICT(provider) DO UPDATE SET checked_at=now(),error=EXCLUDED.error',[provider,error]);log('catalogue_unavailable',{provider,error});health.catalogue_error=error;}
 }
 ready=true;log('research_worker_ready',health);await recordHealth();void tick();setInterval(()=>void tick(),10000).unref();
}
async function recordHealth(){await pool.query("INSERT INTO integrations(provider,data) VALUES('alexandria_worker',$1) ON CONFLICT(provider) DO UPDATE SET data=EXCLUDED.data,updated_at=now()",[JSON.stringify({...health,ready,checked_at:new Date().toISOString()})]);}
const tick=createTick(pool,health,recordHealth,log);
start().catch(e=>{log('startup_failed',{error:e instanceof Error?e.message:'startup failed'});process.exit(1);});
