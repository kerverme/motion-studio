// Starts the real motion-api, kills it while a paid request is out and checks that no request is sent twice.
// It uses the empty local database in STUDIO_RESTART_TEST_DATABASE_URL (its name must end in _test). Without that
// it makes its own cluster: run it from a non-root account with PostgreSQL binaries on PATH (or set PG_BIN).
// node api/tests/studio-restart.integration.mjs
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import pg from 'pg';

const apiDir=fileURLToPath(new URL('../',import.meta.url));
const tmp=mkdtempSync(join(tmpdir(),'motion-restart-'));
const pgData=join(tmp,'pg');
const pgTool=(name,args)=>execFileSync(process.env.PG_BIN?join(process.env.PG_BIN,name):name,args,{stdio:'pipe'});
const model='gpt-6.2-sol', source='https://example.org/fictional-cat-story';
const story=JSON.parse(readFileSync(new URL('../../lemo-worker/tests/fixtures/cats.json',import.meta.url),'utf8'));
const board={
  script:story.script,creative:story.creative,character_notes:'A fictional orange cat with a consistent face and scarf.',
  narrative:{premise:'The cats can talk for one day.',central_question:'How does a cat spend the day?',throughline:'An orange cat asks for fish and convenes a meeting.',payoff:'The cats return to meowing.'},
  sound_policy:{mode:'designed'},
  shots:story.script.map(s=>({seg:s.id,visual:'The orange cat looks at the dinner plate in the kitchen.',action:'The cat gestures at the fish with its paw.',camera:'A medium shot with a gentle push.',characters:['แมวส้ม'],
    subjects:[{id:'cat',description:'The same orange cat acting out this part of the narration.'}],
    continuity:{from:'Continue the same character action and its cause.',to:'The character prepares the following story action.'},
    motion_beats:[{start:0,end:.5,action:'The cat gestures toward the dinner plate.',purpose:'Illustrate the request from the narration.'},{start:.5,end:1,action:'The cat turns its face toward the door.',purpose:'Prepare the following story action.'}]}))
};
const metadata={title_th:story.topic,angle:'เรื่องสมมติเมื่อแมวพูดได้',sources:[],claims:[{text:'เรื่องนี้เป็นเหตุการณ์สมมติ',kind:'assumption',source_ids:[]}],captions:Object.fromEntries(['facebook','instagram','tiktok','youtube','twitter'].map(k=>[k,story.topic]))};
const use=(name,input)=>[{type:'function_call',name,id:'fc_'+name,call_id:'call_'+name,arguments:JSON.stringify(input)}];
const results={
  research:use('read_page',{url:source,use_firecrawl:false}),
  nested:[{type:'web_search_call',status:'completed',action:{type:'open_page',url:source}},{type:'message',content:[{type:'output_text',text:'A verified fictional scenario for use in this story.'}]}],
  plan:use('plan_story',board),submit:use('submit_episode',metadata)
};
const posts=[],gets=[],released=new Set(),errors=[];
let ambiguous=false, pgStarted=false;
const pending=new Map();
const processes=new Set();
// Two models on the leaderboard. The guide of a model costs money and waits for the owner's press.
const guidePage='https://klingai.com/docs/prompting';
const ranked=['v3','v4'].map((v,i)=>({rank:i+1,name:'kling-'+v,fal:{endpoint_id:'fal-ai/kling-video/'+v+'/text-to-video',name:'Kling '+v,category:'text-to-video',available:true,
  schema_hash:'schema-'+v,input_schema:{properties:{prompt:{type:'string',description:'Subject and action.'}}},source_url:'https://fal.ai/models/fal-ai/kling-video/'+v+'/text-to-video/api'}}));
const guideOf=stage=>'fal-ai/kling-video/'+stage.split('_')[1]+'/text-to-video';

function response(stage) {
  if(stage.startsWith('guide_')&&released.has('guide'))return {id:'resp_'+stage,status:'completed',usage:{input_tokens:100,output_tokens:10},output:[
    {type:'web_search_call',status:'completed',action:{type:'open_page',url:guidePage}},
    {type:'message',content:[{type:'output_text',text:JSON.stringify({endpoint_id:guideOf(stage),findings:[{category:'camera',url:guidePage,quote:'Describe the opening frame.',advice:'Lead with framing.'}]})}]}]};
  const waiting=(stage.startsWith('guide_')||['research','nested','submit'].includes(stage))&&!released.has(stage);
  return {id:'resp_'+stage,status:waiting?'in_progress':'completed',created_at:Math.floor(Date.now()/1000),usage:{input_tokens:100,output_tokens:10},output:waiting?[]:results[stage]};
}
function reply(res,status,obj) {
  res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(obj));
}
const provider=createServer(async(req,res)=>{
  try {
    if(req.url==='/v1/models')return reply(res,200,{data:[{id:model}]});
    // motion-api asks lemo-worker which providers it can draw with before it takes a draft.
    if(req.url==='/health')return reply(res,200,{service:'lemo-worker',scene_provider_keys:{openai:true}});
    if(req.url.startsWith('/v1/responses/resp_')&&req.method==='GET'){
      const stage=new URL(req.url,'http://provider').pathname.split('resp_')[1];gets.push(stage);return reply(res,200,response(stage));
    }
    assert.equal(req.method,'POST');assert.equal(req.url,'/v1/responses');
    let data='';for await(const chunk of req)data+=chunk;
    const body=JSON.parse(data);
    if(typeof body.input==='string'){
      const stage='guide_'+JSON.parse(body.input).endpoint_id.split('/')[2];posts.push(stage);
      if(ambiguous){pending.set(stage,res);return;}
      return reply(res,200,response(stage));
    }
    const outputs=body.input.filter(x=>x.type==='function_call_output');
    const stage=ambiguous?'ambiguous':body.tool_choice?.type==='web_search'?'nested':
      outputs.some(x=>x.call_id==='call_plan_story')?'submit':
      outputs.some(x=>x.call_id==='call_read_page')?'plan':'research';
    posts.push(stage);
    if(stage==='ambiguous'){pending.set(stage,res);return;}
    if(stage==='plan')assert.match(outputs.find(x=>x.call_id==='call_read_page').output,/verified fictional/i);
    return reply(res,200,response(stage));
  } catch(e){errors.push(String(e));reply(res,400,{error:{code:'invalid_fixture_request'}});}
});
async function port(server) {
  server.listen(0,'127.0.0.1');await once(server,'listening');return server.address().port;
}
async function freePort(){const s=createServer();const n=await port(s);await new Promise(r=>s.close(r));return n;}
async function wait(message,fn,ms=40000){
  const end=Date.now()+ms;
  while(Date.now()<end){if(await fn())return;await delay(80);}
  throw Error('Timed out: '+message+' '+JSON.stringify({posts,gets,errors}));
}
let pgUrl,providerUrl;
async function start(){
  const n=await freePort();
  const child=spawn(process.execPath,['--import',join(tmp,'local-only.mjs'),'--import','tsx','src/index.ts'],{
    cwd:apiDir,env:{PATH:process.env.PATH,HOME:tmp,PORT:String(n),HOST:'127.0.0.1',DATABASE_URL:pgUrl,
      OPENAI_API_KEY:'local-test',OPENAI_BASE_URL:providerUrl,MOTION_LLM_PROVIDER:'openai',LEMO_WORKER_HEALTH_URL:providerUrl+'/health',
      MOTION_UI_PASSWORD:'local-test',MOTION_API_TOKEN:'local-test',MOTION_COMMUNITY_TOKEN:'website-test',LEMO_DEVELOPMENT:'true'},
    stdio:['ignore','pipe','pipe']
  });
  const replica={child,base:'http://127.0.0.1:'+n,log:''};
  for(const stream of [child.stdout,child.stderr])stream.on('data',c=>{replica.log=(replica.log+c.toString()).slice(-15000);});
  processes.add(replica);
  await wait('healthy API',async()=>{
    assert.equal(child.exitCode,null,replica.log);
    return fetch(replica.base+'/health').then(r=>r.ok).catch(()=>false);
  });
  return replica;
}
async function stop(replica){
  if(replica.child.exitCode===null&&replica.child.signalCode===null){
    const exited=once(replica.child,'exit');replica.child.kill('SIGKILL');await exited;
  }
  processes.delete(replica);
}
function send(replica,path,body){
  return fetch(replica.base+'/app/api/'+path,{method:body?'POST':'GET',
    headers:{authorization:'Bearer local-test','content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
}
async function api(replica,path,body){
  const r=await send(replica,'studio/drafts'+path,body);
  const data=await r.json();assert.ok(r.ok,JSON.stringify(data));return data;
}
const guides=async replica=>(await send(replica,'video-intelligence/guides')).json();
function create(replica){return api(replica,'',{topic:story.topic,story_mode:'general',creative:{engine:'lemo'},presenter_kind:'context',recurring_character:false,auto_produce:false,model});}
async function takeover(stage,oldReplica){
  const count=()=>gets.filter(s=>s===stage).length;
  await wait('original owner polling '+stage,()=>count()>0);
  const next=await start();
  assert.equal(posts.filter(s=>s===stage).length,1);
  await stop(oldReplica);
  const before=count();
  // Complete this request on the successor's first due GET. Later independent
  // turns may start before the test process reads the notification.
  released.add(stage);
  await wait('new owner reads accepted '+stage,()=>count()>before);
  assert.equal(posts.filter(s=>s===stage).length,1,'takeover must not recreate this operation');
  return next;
}
try{
  pgUrl=process.env.STUDIO_RESTART_TEST_DATABASE_URL;
  if(pgUrl){
    const {hostname,pathname}=new URL(pgUrl);
    assert.ok(['127.0.0.1','localhost'].includes(hostname)&&pathname.endsWith('_test'),'Only run on a disposable local database');
  }else{
    const p=await freePort();
    pgTool('initdb',['-D',pgData,'-U','qa','-A','trust','--no-locale','--encoding=UTF8','--no-sync']);
    pgTool('pg_ctl',['-D',pgData,'-l',join(tmp,'postgres.log'),'-o','-k '+tmp+' -h 127.0.0.1 -p '+p,'-w','start']);pgStarted=true;
    pgUrl='postgresql://qa@127.0.0.1:'+p+'/postgres';
  }
  providerUrl='http://127.0.0.1:'+await port(provider);
  writeFileSync(join(tmp,'local-only.mjs'),`const real=globalThis.fetch;
    globalThis.fetch=(url,...args)=>new URL(url instanceof Request?url.url:url).origin===${JSON.stringify(providerUrl)}
      ?real(url,...args):Promise.reject(Error('External requests are disabled in integration tests'));`);
  let replica=await start();
  // This story waits for the owner while the service is restarted twice below.
  const story7=await fetch(replica.base+'/api/community/winners',{method:'POST',headers:{authorization:'Bearer website-test','content-type':'application/json'},
    body:JSON.stringify({feature:'community',submission_id:'story-7',notion_page_id:'notion-page-7',round_id:'round-7',content_revision:1,winner:{title:'ถ้าแมวเป็นเจ้านายหนึ่งวัน'},consent_status:'verified',verified_vote_count:7})});
  assert.equal(story7.status,202);
  const winner=await story7.json();
  const database=new pg.Client({connectionString:pgUrl});await database.connect();
  try{
    await database.query("INSERT INTO video_arena_snapshots(category,models) VALUES('text-to-video',$1) ON CONFLICT(category) DO UPDATE SET models=excluded.models",[JSON.stringify(ranked)]);
    for(const {fal} of ranked)await database.query("INSERT INTO video_prompt_knowledge(endpoint_id,version,schema_hash,profile) VALUES($1,'base',$2,$3)",
      [fal.endpoint_id,fal.schema_hash,JSON.stringify({endpoint_id:fal.endpoint_id,version:'base',schema_hash:fal.schema_hash,documents:[],documented:true})]);
    const before=await guides(replica);
    const press={lookups:before.models.map(m=>({endpoint_id:m.endpoint_id,after:null})),maximum_usd:before.maximum_usd*2,accept_cost:true};
    const answers=await Promise.all([1,2,3].map(()=>send(replica,'video-intelligence/guides',press)));
    assert.deepEqual(answers.map(r=>r.status).sort(),[202,409,409],'three presses at once');
    await wait('both guides accepted',()=>['guide_v3','guide_v4'].every(s=>gets.includes(s)));
    await stop(replica);
    replica=await start();
    released.add('guide');
    await wait('both guides stored',async()=>(await guides(replica)).models.every(m=>m.guide?.passages===1));
    assert.deepEqual(posts.toSorted(),['guide_v3','guide_v4']);
    const [model]=(await guides(replica)).models;
    ambiguous=true;
    assert.equal((await send(replica,'video-intelligence/guides',{...press,lookups:[{endpoint_id:model.endpoint_id,after:model.last.id}]})).status,202);
    await wait('the request without an answer',()=>pending.has('guide_v3'));
    await stop(replica);ambiguous=false;
    await database.query("UPDATE video_model_guide_research SET sent_at=sent_at-interval '15 minutes' WHERE status='submitting'");
    replica=await start();
    await wait('the owner is told that it may have been paid',async()=>(await guides(replica)).models[0].last.status==='unknown');
    assert.equal((await guides(replica)).models[0].guide.passages,1);
    assert.deepEqual(posts.toSorted(),['guide_v3','guide_v3','guide_v4']);
    console.log('PASS Model guides: nothing sent without a press, three presses at once sent one request for each model, two SIGKILLs sent none again and lost no answer.');
  }finally{await database.end();}
  posts.length=0;pending.clear();
  const order={maximum_usd:5,accept_cost:true,after:null};
  const presses=await Promise.all([1,2,3].map(()=>send(replica,'community/'+winner.id+'/redraft',order)));
  assert.deepEqual(presses.map(r=>r.status).sort(),[201,409,409],'three presses at once');
  const ordered=(await presses.find(r=>r.status===201).json()).draft_id,reads=()=>gets.filter(s=>s==='research').length;
  await wait('the provider has the request of the ordered draft',()=>reads()>0);
  await stop(replica);
  replica=await start();
  const before=reads();
  await wait('the restarted service reads the same request',()=>reads()>before);
  assert.deepEqual(posts,['research']);
  const {spend}=await api(replica,'/'+ordered);
  assert.deepEqual([spend.cap_usd,spend.requests],[5,1]);
  assert.equal((await send(replica,'community/'+winner.id+'/reject',{note:'test'})).status,200);
  console.log('PASS Community: a story waited through two restarts without a request, three presses at once ordered one draft with one request, a SIGKILL sent none again.');
  // The rejected draft stays in the database. It must add nothing to the requests that are counted below.
  posts.length=0;gets.length=0;
  const {id}=await create(replica);
  replica=await takeover('research',replica);
  replica=await takeover('nested',replica);
  await wait('saved storyboard with outstanding final answer',()=>gets.includes('submit'));
  const writing=await api(replica,'/'+id);
  assert.equal(writing.status,'writing');assert.equal(writing.storyboard.shots.length,story.script.length);
  assert.equal(Object.hasOwn(writing,'planner_checkpoint'),false);
  replica=await takeover('submit',replica);
  let draft;
  await wait('ready draft',async()=>{
    draft=await api(replica,'/'+id);assert.notEqual(draft.status,'failed',JSON.stringify({error:draft.error,problems:draft.problems,log:draft.log?.slice(-4)}));return draft.status==='ready';
  });
  assert.deepEqual(posts,['research','nested','plan','submit']);assert.equal(draft.job_id,null);
  assert.equal(draft.usage.turns,3);assert.equal(draft.usage.input_tokens,400);
  assert.equal(draft.research.filter(e=>e.results?.some(s=>s.url===source)).length,1);
  assert.equal(draft.draft.title_th,story.topic);assert.deepEqual(errors,[]);
  console.log('PASS 3 SIGKILLs during accepted main, nested search and final writing: same draft ready; one POST per call, each takeover polled the original response, storyboard retained, source and usage recorded once.');
  ambiguous=true;
  const held=await create(replica);
  await wait('simulated provider accepted POST and its response ID is still unavailable',()=>pending.has('ambiguous'));
  await stop(replica);
  replica=await start();
  await wait('actionable held draft after ambiguous dispatch',async()=>{
    draft=await api(replica,'/'+held.id);return draft.status==='failed'&&!!draft.error;
  });
  assert.equal(posts.filter(k=>k==='ambiguous').length,1);
  assert.equal(draft.job_id,null);assert.deepEqual(errors,[]);
  console.log('PASS SIGKILL before receipt persistence: missing response ID halted the draft without a duplicate POST.');
}catch(e){for(const replica of processes)console.error(replica.log.slice(-2500));console.error(e);process.exitCode=1;}
finally{
  for(const replica of processes)await stop(replica);
  provider.closeAllConnections();if(provider.listening)await new Promise(r=>provider.close(r));
  if(pgStarted)pgTool('pg_ctl',['-D',pgData,'-m','immediate','-w','stop']);
  rmSync(tmp,{recursive:true,force:true});
}
