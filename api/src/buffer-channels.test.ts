import {test,before,after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {Hono} from 'hono';
process.env.MOTION_UI_PASSWORD='test-password';process.env.BUFFER_API_KEY='mock-buffer';process.env.BUFFER_ORGANIZATION_ID='org';
const {registerUi}=await import('./ui.js');
const {checkCaption,readRules}=await import('./caption-rules.js');
const db=new PGlite();const nativeFetch=globalThis.fetch;
const pool:any={query:(sql:string,args:any[]=[])=>db.query(sql,args),connect:async()=>({query:(sql:string,args:any[]=[])=>db.query(sql,args),release(){}})};
const app=new Hono();registerUi(app,pool,{API_TOKEN:'test-owner',retryJob:async()=>({ok:true})});
const headers={'authorization':'Bearer test-owner','content-type':'application/json'};
// The Buffer Free plan keeps a fourth channel connected but locked: Buffer refuses to post to it.
const live=[
 {id:'ig',name:'neewhatif',displayName:null,service:'instagram',avatar:null,isLocked:false,isDisconnected:false},
 {id:'tt',name:'neewhatif',displayName:null,service:'tiktok',avatar:null,isLocked:false,isDisconnected:false},
 {id:'fb',name:'นี้ถ้าเกิด',displayName:null,service:'facebook',avatar:null,isLocked:false,isDisconnected:false},
 {id:'x',name:'neewhatif',displayName:null,service:'twitter',avatar:null,isLocked:true,isDisconnected:false},
];
let queries:string[]=[];let created:string[]=[];
const EP='20000000-0000-0000-0000-000000000001';
before(async()=>{
 const dir=new URL('../migrations/',import.meta.url);for(const f of readdirSync(dir).filter(f=>f.endsWith('.sql')).sort())await db.exec(readFileSync(new URL(f,dir),'utf8'));
 await db.query("INSERT INTO episodes(id,number,topic,title_th,ui_status) VALUES ($1,1,'ทดสอบ','ทดสอบ','ready')",[EP]);
 await db.query('INSERT INTO publication_handoffs(episode_id,folder_id,files) VALUES($1,$2,$3)',[EP,'folder',JSON.stringify([{name:'clip.mp4',url:'https://media.cloudbath.co/'+EP+'.mp4'}])]);
 globalThis.fetch=async(url:any,init:any)=>{
  if(!String(url).startsWith('https://api.buffer.com'))throw new Error('Unexpected external call '+url);
  const query=String(JSON.parse(init.body).query||'');queries.push(query);
  if(query.includes('organizations'))return Response.json({data:{account:{organizations:[{id:'org',name:'Test'}]}}});
  if(query.includes('createPost')){created.push(query);return Response.json({data:{createPost:{__typename:'PostActionSuccess',post:{id:'p1'}}}})}
  if(query.includes('channels(')){
   // Buffer answers only the fields asked for, as GraphQL does.
   const lockFields=/\bisLocked\b/.test(query)&&/\bisDisconnected\b/.test(query);
   return Response.json({data:{channels:live.map(({isLocked,isDisconnected,...ch})=>lockFields?{...ch,isLocked,isDisconnected}:ch)}});
  }
  return Response.json({data:{posts:{edges:[],pageInfo:{hasNextPage:false}}}});
 };
});
beforeEach(()=>{queries=[];created=[]});
after(async()=>{globalThis.fetch=nativeFetch;await db.close()});

test('the publish panel lists only the channels Buffer will post to, and a locked channel is not called unconnected',async()=>{
 const res=await app.request('/app/api/channels?refresh=1',{headers});assert.equal(res.status,200);
 const body:any=await res.json();
 assert.deepEqual(body.channels.map((c:any)=>c.service).sort(),['facebook','instagram','tiktok']);
 assert.deepEqual(body.not_connected,[]);
 assert.deepEqual(body.unavailable,[{id:'x',name:'neewhatif',service:'twitter',reason:'locked'}]);
});

test('a disconnected channel is hidden too',async()=>{
 live[2].isDisconnected=true;
 try{
  const body:any=await (await app.request('/app/api/channels?refresh=1',{headers})).json();
  assert.deepEqual(body.channels.map((c:any)=>c.service).sort(),['instagram','tiktok']);
  assert.deepEqual(body.unavailable.map((c:any)=>[c.service,c.reason]).sort(),[['facebook','disconnected'],['twitter','locked']]);
 }finally{live[2].isDisconnected=false}
});

test('publishing to a locked channel is refused before anything is reserved or sent',async()=>{
 const res=await app.request('/app/api/episodes/'+EP+'/publish',{method:'POST',headers,body:JSON.stringify({confirm:true,mode:'addToQueue',posts:[{channelId:'x',text:'ทดสอบ #จะเกิดอะไรขึ้นถ้า'}]})});
 assert.equal(res.status,422);
 assert.match(((await res.json()) as any).error,/ล็อก/);
 assert.equal(created.length,0);
 assert.equal((await db.query('SELECT 1 FROM publish_log WHERE episode_id=$1',[EP])).rows.length,0);
});

test('the tag-cap message says how many tags there are and how many the channel allows',async()=>{
 const ig=(await readRules(pool)).instagram.rules;assert.equal(ig.official.tagCap,5);
 const six='แคปชัน #a #b #c #d #e #f';
 assert.match(checkCaption(six,ig).error!,/6.*5/);
 assert.equal(checkCaption('แคปชัน #a #b #c #d #e',ig).error,null);
});
