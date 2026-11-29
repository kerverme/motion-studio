import {after, before, test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync,readdirSync} from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import type {AddressInfo} from 'node:net';
import {PGlite} from '@electric-sql/pglite';
import pg from 'pg';
import {Hono} from 'hono';
import {serve} from '@hono/node-server';
import {createOpenAIModelCatalog,registerOpenAIBrainCatalog} from './openai-models.js';

Object.assign(process.env,{MOTION_UI_PASSWORD:'fixture',OPENAI_API_KEY:'mock-caption',OPENAI_BASE_URL:'https://caption.test',BUFFER_API_KEY:'mock-buffer'});
const {registerUi}=await import('./ui.js');
const url=process.env.CAPTION_TEST_DATABASE_URL;
const sql=url?new pg.Pool({connectionString:url}):null, local=sql?null:new PGlite();
async function query(statement:string,args:any[]=[]){
  if(sql)return sql.query(statement,args);
  const result=await local!.query(statement,args);
  return {rows:result.rows as any[],rowCount:result.affectedRows||result.rows.length};
}
const pool=sql||{query} as pg.Pool;
const headers={authorization:'Bearer test','content-type':'application/json'};
const nativeFetch=globalThis.fetch;
const models=createOpenAIModelCatalog();
const original=['gpt-6.2-sol'], latest='gpt-7.1-nova';
let ids=original, offline=false, mode='complete', gets=0, bufferWrites=0, listCalls=0;
const creates:any[]=[], receipts=new Map<string,any>();
const examples:Record<string,string>={
  instagram:'ก้าวเล็ก ๆ ใต้ต้นไม้ 🍂', facebook:'ถ้าเพลงดังขึ้น เพื่อนสี่ขาของคุณจะเต้นด้วยไหม?',
  tiktok:'เต้นกับหมาหนึ่งเพลง!',twitter:'วันนี้มีคู่เต้นสี่ขา',youtube:'เมื่อหมากลายเป็นคู่เต้น',
};
const app=new Hono();
const {requireUi}=registerUi(app,pool,{API_TOKEN:'test',retryJob:async()=>({ok:true}),models});
registerOpenAIBrainCatalog(app,requireUi,models);
const list=async()=> (await (await app.request('/app/api/episodes?tab=ready',{headers})).json()).episodes;
const json=(path:string,method:string,data:unknown)=>app.request(path,{method,headers,body:JSON.stringify(data)});
let native:string, imported:string;
async function episode(number:number, imported:boolean){
  const id=randomUUID(), job=randomUUID();
  await query("INSERT INTO episodes(id,number,topic,title_th,ui_status) VALUES ($1,$2,'เต้นกับหมา','คนเต้นกับหมา','ready')",[id,number]);
  if(imported){
    await query("INSERT INTO revideo_clips(asset_id,project_id,episode_id,storage_key,sha256,bytes,caption) VALUES ($1,'project',$2,$3,'abc',25,'คนเต้นกับหมาใต้ต้นไม้')",[randomUUID(),id,'imports/'+id]);
  }else{
    await query("INSERT INTO jobs(id,episode_id,package) VALUES($1,$2,$3)",[job,id,JSON.stringify({script:[{text:'สุนัขก้าวตามจังหวะ'}],captions:{instagram:'แคปชันเดิม',facebook:'หน้าเดิม',tiktok:'เต้นด้วยกัน'}})]);
  }
  await query('INSERT INTO publication_handoffs(episode_id,job_id,files) VALUES($1,$2,$3)',[id,imported?null:job,JSON.stringify([{name:'clip.mp4',url:'https://media.cloudbath.co/test.mp4'}])]);
  return id;
}
function done(id:string,body:any){
  const captions=Object.fromEntries(body.text.format.schema.required.map((p:string)=>[p,examples[p]]));
  if(mode==='invalid')captions.twitter='X'.repeat(281);
  return Response.json({id,status:'completed',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(captions)}]}]});
}
before(async()=>{
  if(sql){
    assert.equal((await query('SELECT current_database() AS db')).rows[0].db,'caption_test');
    assert.equal((await query("SELECT to_regclass('episodes') AS rel")).rows[0].rel,null);
  }
  const dir=new URL('../migrations/',import.meta.url);
  for(const file of readdirSync(dir).filter(f=>f.endsWith('.sql')).sort()){
    const statement=readFileSync(new URL(file,dir),'utf8');
    if(sql)await sql.query(statement);else await local!.exec(statement);
  }
  native=await episode(28,false);imported=await episode(30,true);
  globalThis.fetch=async (url,init)=>{
    const u=new URL(String(url));
    if(u.origin==='https://api.buffer.com'){
      const gql=JSON.parse(String(init?.body)).query;
      if(gql.includes('createPost(')){bufferWrites++;throw Error('unexpected Buffer post');}
      if(gql.includes('organizations'))return Response.json({data:{account:{organizations:[{id:'org',name:'Test'}]}}});
      if(gql.includes('channels'))return Response.json({data:{channels:[{id:'ig',name:'Test IG',service:'instagram'},{id:'fb',name:'Test FB',service:'facebook'}]}});
      return Response.json({data:{posts:{edges:[]}}});
    }
    assert.equal(u.origin,'https://caption.test');
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer mock-caption');
    if(u.pathname==='/v1/models'){listCalls++;return offline?new Response(null,{status:503}):Response.json({data:ids.map(id=>({id}))});}
    if(u.pathname==='/v1/responses' && init?.method==='POST'){
      const body=JSON.parse(String(init.body)),id='resp_'+creates.length;
      creates.push(body);receipts.set(id,body);
      if(mode==='lost')throw new Error('simulated lost receipt');
      if(mode==='queued')return Response.json({id,status:'queued'});
      return done(id,body);
    }
    assert.equal(init?.method,'GET');gets++;
    const id=u.pathname.split('/').pop()!;
    assert.ok(receipts.has(id));
    if(mode==='temporary')return Response.json({}, {status:503});
    return done(id,receipts.get(id));
  };
});
after(async()=>{globalThis.fetch=nativeFetch;if(sql)await sql.end();else await local!.close();});
const jobPath=(id:string)=>'/app/api/episodes/'+id+'/captions/requests';
const input=(platforms:string[],model=latest)=>({request_id:randomUUID(),model,platforms});

test('the refreshed OpenAI catalog drives a grounded, platform-scoped generation; save merges without publishing',async()=>{
  const catalog='/app/api/studio/openai-models';
  const read=async(refresh=false)=>(await (await app.request(catalog+(refresh?'?refresh=1':''),{headers})).json());
  assert.deepEqual((await read()).models.map((m:any)=>m.id),original);
  ids=[...original,latest,'gpt-image-1'];
  const fresh=await read(true);
  assert.deepEqual(fresh.models.map((m:any)=>m.id),[...original,latest]);
  offline=true;const cached=await read(true);offline=false;
  assert.equal(cached.model_catalog.source,'cached');assert.equal(cached.model_catalog.checked_at,fresh.model_catalog.checked_at);
  assert.equal(creates.length,0);
  const path=jobPath(native);
  assert.equal((await app.request(path,{method:'POST'})).status,401);
  assert.equal((await json(path,'POST',input(['twitter'],'not-in-catalog'))).status,422);
  const req=input(['twitter','instagram']);
  const [one,two]=await Promise.all([json(path,'POST',req),json(path,'POST',req)]);
  assert.equal(one.status,200);assert.equal(two.status,200);assert.equal(creates.length,1);
  const result=await (await json(path,'POST',req)).json();
  assert.equal(result.model,latest);assert.equal(creates[0].model,latest);assert.equal(creates[0].background,true);
  assert.match(creates[0].input,/สุนัขก้าวตามจังหวะ/);assert.doesNotMatch(creates[0].input,/https:/);
  assert.deepEqual(result.captions,{instagram:examples.instagram,twitter:examples.twitter});
  assert.equal((await json(path,'POST',{...req,platforms:['facebook']})).status,409);
  const editor=path.replace('/requests','');
  assert.equal((await json(editor,'PATCH',{captions:{linkedin:'invalid'}})).status,422);
  assert.equal((await json(editor,'PATCH',{captions:{twitter:'ย'.repeat(281)}})).status,422);
  assert.equal((await json(editor,'PATCH',{captions:result.captions})).status,200);
  const patches=await Promise.all([json(editor,'PATCH',{captions:{facebook:'แก้เฉพาะเฟซบุ๊ก'}}),json(editor,'PATCH',{captions:{youtube:'ชื่อคลิป'}})]);
  assert.ok(patches.every(p=>p.ok));
  const ep=(await list()).find((e:any)=>e.id===native);
  assert.deepEqual(ep.captions,{...result.captions,facebook:'แก้เฉพาะเฟซบุ๊ก',tiktok:'เต้นด้วยกัน',youtube:'ชื่อคลิป'});
  assert.equal(bufferWrites,0);
});

test('an imported shared caption, per-channel overrides and the legacy edit remain compatible',async()=>{
  const prefix='/app/api/episodes/'+imported;
  await json(prefix+'/captions','PATCH',{captions:{instagram:'IG',youtube:'ชื่อทั้งหมด'}});
  let ep=(await list()).find((e:any)=>e.id===imported);
  assert.equal(ep.captions.instagram,'IG');assert.equal(ep.captions.facebook,'คนเต้นกับหมาใต้ต้นไม้');
  await json(prefix+'/revideo-caption','PATCH',{caption:'คนเต้นกับหมา'});
  ep=(await list()).find((e:any)=>e.id===imported);
  assert.equal(ep.captions.instagram,'คนเต้นกับหมา');assert.equal(ep.captions.youtube,'ชื่อทั้งหมด');
  const res=await (await json(jobPath(imported),'POST',input(['facebook']))).json();
  assert.equal(res.captions.facebook,examples.facebook);assert.match(creates.at(-1).input,/คนเต้นกับหมา/);
  await query("UPDATE episodes SET ui_status='used' WHERE id=$1",[imported]);
  assert.equal((await json(jobPath(imported),'POST',input(['twitter']))).status,409);
  assert.equal((await json(prefix+'/captions','PATCH',{captions:{instagram:'x'}})).status,409);
  await query("UPDATE episodes SET ui_status='ready' WHERE id=$1",[imported]);
});

test('a reload or second tab resumes the same accepted response; an ambiguous POST and invalid output never retry',async()=>{
  const path=jobPath(native),req=input(['instagram']),count=creates.length;
  mode='queued';const first=await (await json(path,'POST',req)).json();
  assert.equal(first.state,'pending');
  const conflict=await json(path,'POST',input(['facebook']));
  assert.equal(conflict.status,409);assert.equal((await conflict.json()).active_id,req.request_id);
  assert.equal((await list()).find((e:any)=>e.id===native).caption_request_id,req.request_id);
  const check=async()=>{await query("UPDATE episode_caption_requests SET poll_after=now() WHERE id=$1",[req.request_id]);return (await app.request(path+'/'+req.request_id,{headers})).json();};
  const previousGets=gets;
  mode='temporary';assert.equal((await check()).state,'pending');
  mode='complete';assert.equal((await check()).state,'done');assert.equal(gets,previousGets+2);
  assert.equal(creates.length,count+1);
  mode='lost';const lost=input(['twitter']);
  assert.equal((await (await json(path,'POST',lost)).json()).state,'unknown');
  assert.equal((await (await json(path,'POST',lost)).json()).state,'unknown');
  mode='invalid';assert.equal((await (await json(path,'POST',input(['twitter']))).json()).state,'failed');
  assert.equal(creates.length,count+3);mode='complete';
});

test('desktop and mobile use the centered Ready dialog and pass saved per-platform edits to the Buffer review', {skip:!process.env.CAPTION_TEST_BROWSER}, async()=>{
  const server=serve({fetch:app.fetch,hostname:'127.0.0.1',port:0});
  if(!server.listening)await new Promise(resolve=>server.once('listening',resolve));
  const port=(server.address() as AddressInfo).port,count=creates.length,lists=listCalls;
  try{
    const file=fileURLToPath(new URL('../tests/social-captions.browser.cjs',import.meta.url));
    await promisify(execFile)(process.execPath,[file,'http://127.0.0.1:'+port,imported],{timeout:75_000});
    assert.equal(creates.length,count+2);
    assert.equal(creates[count].model,latest);assert.equal(creates[count].text.format.schema.required.length,1);
    assert.equal(creates[count+1].text.format.schema.required.length,5);
    assert.ok(listCalls>lists);assert.equal(bufferWrites,0);
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
