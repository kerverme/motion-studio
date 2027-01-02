import {after,before,test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {Hono} from 'hono';
import {FALLBACK_MODELS} from './openai-models.js';
import {releaseGates} from './creative.js';
import {STAGE_VERSION} from './one-world.js';
import {removeStudioItems} from './studio-removal.js';
import {peopleProblems} from './photo-people.js';

process.env.MOTION_LLM_PROVIDER='openai';process.env.OPENAI_API_KEY='mock-key';process.env.OPENAI_BASE_URL='https://planner-fixture.invalid';
process.env.LEMO_DEVELOPMENT='true';process.env.MOTION_MAX_DRAFTS_PER_DAY='400';delete process.env.FIRECRAWL_API_KEY;
const {registerStudio}=await import('./studio.js');

const db=new PGlite(),timer=globalThis.setTimeout,nativeFetch=globalThis.fetch,saved={...process.env};
const query=async(sql:string,args:any[]=[])=>{const r=await db.query<any>(sql,args);return {...r,rowCount:r.affectedRows??r.rows.length};};
const register=(plannerFetch?:typeof fetch)=>{
  const app=new Hono();let sweep:Promise<void>|undefined;
  registerStudio(app,{query,connect:async()=>({query,release(){}})} as any,{models:FALLBACK_MODELS,guard:async(_c:any,next:any)=>next(),plannerFetch,
    plannerSession:(work:any)=>plannerFetch?sweep=work({query}):Promise.resolve(),createJob:async()=>{throw Error('Planning must not start production');},
    validate:()=>[],researchFreshness:()=>[],estimateCredits:()=>0} as any);
  return {app,done:async()=>sweep};
};
let app:Hono;
before(async()=>{
  // The delayed workspace inbox import must never add drafts to this database.
  globalThis.setTimeout=((fn:any,ms?:number,...args:any[])=>ms===8000?undefined:timer(fn,ms,...args)) as typeof setTimeout;
  const dir=new URL('../migrations/',import.meta.url);
  for(const f of readdirSync(dir).filter(f=>f.endsWith('.sql')).sort())await db.exec(readFileSync(new URL(f,dir),'utf8'));
  globalThis.fetch=async url=>{
    if(String(url).endsWith('/health'))return Response.json({service:'lemo-worker',scene_provider_keys:{openai:true}});
    if(String(url).endsWith('/v1/models'))return Response.json({data:[{id:'gpt-6.2-sol'}]});
    throw Error('No provider request is allowed: '+url);
  };
  for(const gate of releaseGates().blockers)process.env[gate]='true';
  process.env.LEMO_ENABLED='true';
  app=register().app;
});
after(async()=>{
  globalThis.setTimeout=timer;globalThis.fetch=nativeFetch;
  for(const key of Object.keys(process.env))if(!(key in saved))delete process.env[key];
  Object.assign(process.env,saved);await db.close();
});

// An invented story with ยาย in all seven scenes and หลาน in four of them. The photos are only words.
const tale=JSON.parse(readFileSync(new URL('../../lemo-worker/tests/fixtures/one-world.json',import.meta.url),'utf8'));
const board=(change=(_b:any)=>{})=>{
  const b:any=structuredClone({script:tale.script,character_notes:tale.character_notes,creative:tale.creative,
    narrative:{premise:'ยายถักผ้าพันคอให้หลานที่จะไปไกล',central_question:'ยายจะถักเสร็จทันไหม',throughline:'ก้อนไหมเล็กลง ผ้าพันคอยาวขึ้น',payoff:'สองคนถักแถวสุดท้ายด้วยกัน'},
    shots:tale.script.map((s:any,i:number)=>({seg:s.id,visual:'The old room with the basket of yarn.',camera:'Slow push in',action:'The needles move.',characters:tale.creative.scenes[i].characters,
      continuity:{from:'ไหมอยู่ในตะกร้า',to:'ไหมเหลือน้อยลง'},subjects:[{id:'yarn',description:'ก้อนไหมพรมสีแดง'}],
      motion_beats:[{start:0,end:.5,action:'ยายหยิบไม้นิต',purpose:'เริ่มลงมือถัก'},{start:.5,end:1,action:'เส้นไหมตึงขึ้น',purpose:'ไหมในตะกร้าน้อยลง'}]}))});
  change(b);return b;
};
/** The same story with other names for ยาย and หลาน. */
const renamed=(names:Record<string,string>)=>(b:any)=>{for(const s of [...b.shots,...b.creative.scenes])s.characters=s.characters.map((who:string)=>names[who]??who);};
/** The same in the other form of Lemo, with these people in the first two shots. */
const {creative:direction}=JSON.parse(readFileSync(new URL('../../lemo-worker/tests/fixtures/dream.json',import.meta.url),'utf8'));
const usualBoard=(people:string[])=>{
  const script=[['hook',40],['info',90],['rehook',60],['payoff',60],['rehook',60],['cta',60]].map(([beat,n],i)=>({id:'s'+(i+1),beat,text:'ก'.repeat(Number(n))}));
  return {...board(),script,shots:script.map((s,i)=>({...board().shots[0],seg:s.id,characters:i<2?people:[]})),
    creative:{...direction,scenes:script.map(s=>({...direction.scenes[0],seg:s.id,characters:[],sound:{decision:'silence',reason:'No effect is needed.',cues:[]}}))}};
};
const metadata={title_th:'ไหมพรมก้อนสุดท้าย',angle:'เรื่องสมมติของยาย',sources:[],claims:[{text:'เรื่องนี้เป็นเหตุการณ์สมมติ',kind:'assumption',source_ids:[]}],captions:{}};
const photo=(what:string)=>'data:image/jpeg;base64,'+Buffer.from('invented picture of '+what).toString('base64');
const person=async(name:string,picture=photo(name))=>(await query('INSERT INTO characters(name,look,thumb,reference_image) VALUES($1,$2,$3,$3) RETURNING id',
  [name,JSON.stringify({reference_description:'หน้ากลม แว่นทอง ผมขาว'}),picture])).rows[0].id as string;
const row=async(id:string)=>(await query('SELECT * FROM drafts WHERE id=$1',[id])).rows[0];
const view=async(url:string)=>await (await app.request(url)).json() as any;

let keys=0;
const send=(path:string,body:any)=>app.request(path,{method:'POST',headers:{'content-type':'application/json','idempotency-key':'photo-people-'+String(++keys).padStart(4,'0')},body:JSON.stringify(body)});
const world={engine:'lemo',mode:'auto',story_form:'one_world'},order=(people:string[],fields:any={})=>({topic:tale.topic,story_mode:'general',model:'gpt-6.2-sol',reasoning:'high',presenter_kind:'context',
  auto_produce:false,characters:people,creative:world,...fields});
const create=async(people:string[],fields:any={})=>{const r=await send('/app/api/studio/drafts',order(people,fields));assert.equal(r.status,201,await r.clone().text());return ((await r.json()) as any).id as string;};

type Turn=(body:any)=>[name:string,input:unknown]|null;
/** Writes this draft and no other one that waits. Each turn sees the request and answers it; null is a provider that fails. */
const write=async(id:string,turns:Turn[])=>{
  const requests:any[]=[];let failure:unknown;
  await query("UPDATE drafts SET status='failed' WHERE status='queued' AND id<>$1",[id]);
  const {done}=register((async(_url:unknown,init:any)=>{
    try{
      requests.push(JSON.parse(String(init.body)));const n=requests.length,turn=turns[n-1];assert.ok(turn,'Unexpected request '+n);
      const answer=turn(requests.at(-1));
      return Response.json(answer?{id:'resp_'+n,status:'completed',usage:{input_tokens:100,output_tokens:8},output:[{type:'function_call',id:'fc_'+n,call_id:'call_'+n,name:answer[0],arguments:JSON.stringify(answer[1])}]}
        :{id:'resp_'+n,status:'failed',error:{code:'content_policy'}});
    }catch(e){failure??=e;throw e;}
  }) as typeof fetch);
  await done();if(failure)throw failure;
  const r=await row(id);assert.equal(requests.length,turns.length,JSON.stringify(r.log));
  return {...r,requests,lines:(r.log||[]).map((l:any)=>l.msg) as string[]};
};
const answers=(body:any):string[]=>body.input.filter((i:any)=>i.type==='function_call_output').map((i:any)=>i.output);
const told=(body:any)=>body.input.flatMap((i:any)=>typeof i.content==='string'?[i.content]:(i.content||[]).map((p:any)=>p.text||'')).join('\n') as string;
const plan=(b:any):Turn=>()=>['plan_story',b],submit:Turn=()=>['submit_episode',metadata];
const asked=async(id:string)=>{const {requests}=await write(id,[()=>null]);return {said:told(requests[0]),rules:requests[0].instructions as string};};
/** The photos that the brain sees, and those that an approved job keeps for the drawings. */
const seen=(body:any)=>body.input.flatMap((i:any)=>Array.isArray(i.content)?i.content:[]).filter((p:any)=>p.type==='input_image').map((p:any)=>p.image_url) as string[];
const photos=async(job:string)=>(await query('SELECT name,reference_image FROM creative_job_references WHERE job_id=$1 ORDER BY reference_image',[job])).rows;
const listed=async(id:string)=>(await view('/app/api/studio/characters')).episodes.find((e:any)=>e.id===id);

const approve=async(id:string)=>{
  const quote=await view('/app/api/creative/'+id+'/estimate'),r=await send('/app/api/creative/'+id+'/approve',{revision:quote.revision,quote_hash:quote.quote_hash,confirm:true}),answer:any=await r.json();
  assert.equal(r.status,201,JSON.stringify(answer));
  return {job:answer.id as string,creative:(await query('SELECT package FROM jobs WHERE id=$1',[answer.id])).rows[0].package.creative};
};
const finish=async(job:string,number:number)=>{
  await query("UPDATE jobs SET status='READY_TO_POST',finished_at=now(),stage_results=$2 WHERE id=$1",[job,JSON.stringify({LEMO_RENDER:{scenes:tale.script.map((s:any)=>({seg:s.id,source_key:`${job}/${s.id}.html`,video_key:`${job}/${s.id}.mp4`}))}})]);
  await query('UPDATE episodes SET number=$2 WHERE id=(SELECT episode_id FROM jobs WHERE id=$1)',[job,number]);
};
/** A draft of these people that is written and waits for the owner. */
const written=async(people:string[],fields:any={},change=(_b:any)=>{})=>{
  const id=await create(people,fields),r=await write(id,[plan(board(change)),submit]);
  assert.equal(r.status,'ready',r.error);return id;
};
let episodes=40;
/** And one that is a finished clip. */
const clip=async(people:string[],fields:any={},change=(_b:any)=>{})=>{const id=await written(people,fields,change),{job}=await approve(id);await finish(job,++episodes);return {id,job,number:episodes};};

test('a plan without the person whom the owner chose from a photo goes back, in both forms of a Lemo clip',async()=>{
  const uncle=await person('ลุงชัย'),grandma=await person('ยาย'),child=await person('หลาน');
  const only=(...scenes:number[])=>board(b=>{for(const i of scenes){b.shots[i].characters=[...b.shots[i].characters,'ลุงชัย'];b.creative.scenes[i].characters=b.shots[i].characters;}});
  const r=await write(await create([grandma,uncle]),[plan(only(1)),
    body=>{
      const [list]=answers(body);
      assert.match(list,/^ERROR: Story check/);assert.match(list,/ลุงชัย.*only 1 of 7.*at least 3/);assert.doesNotMatch(list,/"ยาย"/,'Who is in the story is not named');
      return ['revise_story',{segments:[3,5].map(i=>({seg:'s'+(i+1),characters:['ยาย','ลุงชัย (ตอนหนุ่ม)'],creative:{...tale.creative.scenes[i],characters:['ยาย','ลุงชัย (ตอนหนุ่ม)']}}))}];
    },
    body=>{assert.equal(JSON.parse(answers(body)[1]).status,'saved','The same person at another age counts');return submit(body);}]);
  assert.equal(r.status,'ready',r.error);assert.ok(r.lines.some((l:string)=>/ส่งกลับให้สมองเขียนบทแก้ครั้งที่ 1 จาก 2: .*“ลุงชัย”.*1 จาก 7 ฉาก/.test(l)),r.lines.join('\n'));
  // Twice is enough. Then the owner reads it before the approval and decides.
  const left=await write(await create([uncle,child]),[plan(only()),plan(only()),plan(only()),submit]);
  assert.equal(left.status,'ready',left.error);
  assert.deepEqual((await view('/app/api/studio/drafts/'+left.id)).story_notes,['ตัวละครจากรูป “ลุงชัย” ไม่อยู่ในฉากไหนเลย ควรอยู่อย่างน้อย 3 ฉาก']);
  // The other form of Lemo has the same rule.
  const other=await write(await create([uncle],{creative:{engine:'lemo'}}),[
    body=>{assert.match(told(body),/at least a third of the shots/);assert.doesNotMatch(told(body),/spot of its own/);return ['plan_story',usualBoard([])];},
    body=>{assert.match(answers(body)[0],/ลุงชัย.*none of 6.*at least 2/);return ['revise_story',{segments:['s1','s2'].map(seg=>({seg,characters:['ลุงชัย']}))}];},
    body=>{assert.equal(JSON.parse(answers(body)[1]).status,'saved');return submit(body);}]);
  assert.equal(other.status,'ready',other.error);
  const gap=()=>usualBoard([]),unmet=await write(await create([uncle],{creative:{engine:'lemo'}}),[plan(gap()),plan(gap()),plan(gap()),submit]);
  assert.deepEqual((await view('/app/api/studio/drafts/'+unmet.id)).story_notes,['ตัวละครจากรูป “ลุงชัย” ไม่อยู่ในฉากไหนเลย ควรอยู่อย่างน้อย 2 ฉาก']);
  assert.ok(!('story_notes' in await view('/app/api/studio/drafts/'+other.id)));
});

test('a face that the camera never comes near is a point for the writer and the owner',()=>{
  const shots=['s1','s2','s3'].map(seg=>({seg,characters:['ลุงชัย']})),plan=(person:number,...zooms:number[])=>({shots,creative:{world:{person},scenes:shots.map((shot,i)=>({...shot,characters:i?[]:shot.characters,keys:zooms.map(zoom=>({zoom}))}))}});
  const found=(given:any)=>peopleProblems([{name:'ลุงชัย'}],given);
  assert.deepEqual(found(plan(.25,1,2)),[]);
  const [far]=found(plan(.15,1,2.5));assert.match(far.en,/"ลุงชัย".*the camera never comes near enough.*zoom of about 5/);assert.equal(far.th,'กล้องยังไม่เคยเข้าใกล้พอให้เห็นหน้า “ลุงชัย” ชัด');
  assert.match(found(plan(.4,1,1.2))[0].en,/zoom of about 2\.5/);
  const elsewhere=plan(.25,1);elsewhere.creative.scenes[1].keys=[{zoom:4}];assert.equal(found(elsewhere).length,1,'A close look at somebody else is none at this person');
  assert.deepEqual(found({shots,creative:{scenes:shots}}),[],'The other form has no camera marks');
  assert.deepEqual([found({}),peopleProblems([],plan(.1,1))],[[],[]]);
  // Five times is as near as a camera can go. Where people are tiny this is enough.
  for(const person of [.04,.07])assert.deepEqual(found(plan(person,1,5)),[],String(person));
  assert.match(found(plan(.07,1,4))[0].en,/zoom of about 5/);
});

test('a name inside the name of somebody else is not that person',()=>{
  const seen=(name:string,...characters:string[])=>!peopleProblems([{name}],{shots:[{seg:'s1',characters}]}).length;
  for(const [name,who] of [['แม่','แม่ค้า'],['ชัย','พิชัย'],['ชัย','ลุงชัยวัฒน์'],['ลุงชัย','ลุงชัยวัฒน์'],['ต้น','ต้นข้าว']])assert.ok(!seen(name,who),`${who} is not ${name}`);
  for(const who of ['ลุงชัย','ลุงชัย (ตอนหนุ่ม)','ลุงชัย, ยืนรอ','คุณ ลุงชัย','ลุงชัยวัยเด็ก','ลุงชัยตอนหนุ่ม','ลุงชัยสมัยเรียน'])assert.ok(seen('ลุงชัย','แม่ค้า',who),who);
  assert.ok(seen('ตั้ม (พี่)','ตั้ม (พี่)'));
});

test('the writer of a story in one world makes the chosen person the main one and shows the face from close by',async()=>{
  const grandma=await person('ยายแก้ว'),child=await person('หลานแก้ว');
  const {said}=await asked(await create([grandma,child]));
  assert.match(said,/Required characters \(reference images follow\).*"name":"ยายแก้ว"/);assert.match(said,/ยายแก้ว is the main person of this story, unless the topic names somebody else, and acts/);assert.match(said,/spelled exactly like this, in characters/);
  assert.match(said,/creative\.identity\.characters describes them as the photo shows them/);assert.match(said,/Where look says something else, the photo counts/);
  assert.match(said,/face a spot of its own.*nothing held in front of it, within the first two scenes/);assert.match(said,/What happens to them is a fable, never searched for, unless the owner's text tells it/);
  const without=await asked(await create([]));
  assert.doesNotMatch(without.said,/photo|Required characters/,'A story without a photo is written as before');
  assert.doesNotMatch(without.rules,/THE NAME:/,'Only the series asks for a name');
  // Whom the topic names is the main person, whoever was ticked first. Of two names in one place the longer one is meant.
  const main=async(people:string[],topic:string)=>/(\S+) is the main person/.exec((await asked(await create(people,{topic}))).said)![1];
  const friend=await person('แก้ว');
  assert.equal(await main([child,grandma],'วันที่ยายแก้วพาหลานแก้วไปตลาด'),'ยายแก้ว');
  assert.equal(await main([friend,child],'หลานแก้วหลงทาง'),'หลานแก้ว');
  assert.equal(await main([friend,await person('แก้วตา')],'แก้วตาไปโรงเรียน'),'แก้วตา');
  assert.equal(await main([child,grandma],'วันหนึ่งที่ตลาด'),'หลานแก้ว','Nobody is named: the first one that the owner chose');
});

test('an order can go on with a finished clip of the same person, and the page gets the clips to choose from',async()=>{
  const grandma=await person('ยายมะลิ'),child=await person('หลานมะลิ'),other=await person('คนอื่น'),change=renamed({ยาย:'ยายมะลิ',หลาน:'หลานมะลิ'});
  const named=(people:string[])=>clip(people,{},change),first=await named([grandma]),offered=async()=>(await view('/app/api/studio/characters')).episodes.map((e:any)=>e.id);
  const {episodes:list}=await view('/app/api/studio/characters');
  assert.deepEqual(list.map(({made_at,...e}:any)=>e),[{id:first.id,number:first.number,title:metadata.title_th,people:[grandma],redrawn:[],counted:[]}]);assert.ok(Date.parse(list[0].made_at));
  const next=await create([child,grandma],{topic:'ยายมะลิไปตลาด',continues:first.id}),stored=await row(next);
  assert.deepEqual(stored.characters.map((p:any)=>[p.name,p.after??null]),[['ยายมะลิ',first.id],['หลานมะลิ',null]],'Only who was there comes from there');
  assert.deepEqual([stored.creative.settings.mode,stored.creative.settings.manual_style],['manual','rubber-hose'],'The same person in the same material');
  assert.ok(stored.log.some((l:any)=>l.msg.includes(`เล่าต่อจาก “${metadata.title_th}”`)));
  assert.equal((await row(await create([grandma],{continues:first.id,creative:{...world,mode:'manual',manual_style:'firefly-pointillism'}}))).creative.settings.manual_style,'firefly-pointillism','A style that the owner chose counts');
  assert.ok(!('after' in (await row(await create([grandma]))).characters[0]),'A new story stays one');
  // What cannot be continued is refused before a draft exists, and nothing else is asked about it.
  const count=async()=>(await query('SELECT count(*)::int AS n FROM drafts')).rows[0].n,drafts=await count();
  const refused=async(people:string[],fields:any)=>{const r=await send('/app/api/studio/drafts',order(people,fields));assert.equal(r.status,422);return ((await r.json()) as any).error as string;};
  assert.match(await refused([grandma],{continues:first.id,creative:{engine:'lemo'}}),/^เล่าต่อจากตอนก่อนได้เฉพาะรูปแบบเรื่องสั้นในโลกเดียว/);
  assert.match(await refused([other],{continues:first.id}),/^ตอนที่เลือกไว้ไม่มีตัวละครจากรูปที่เลือก/);
  for(const gone of [crypto.randomUUID(),'ตอนที่ 1',7,next])assert.match(await refused([grandma],{continues:gone}),/^ตอนที่เลือกไว้ยังผลิตไม่เสร็จหรือถูกลบแล้ว/,String(gone));
  assert.equal(await count(),drafts);
  // The page says before the order who will look like the new photo.
  await query('UPDATE characters SET reference_image=$2 WHERE id=$1',[grandma,photo('ยายมะลิ คนใหม่')]);
  assert.deepEqual((await view('/app/api/studio/characters')).episodes[0].redrawn,[grandma]);
  await query('UPDATE characters SET reference_image=$2 WHERE id=$1',[grandma,photo('ยายมะลิ')]);
  // A clip that was made again counts once, as it is now. One that the owner deleted counts no more.
  const redraw=await send('/app/api/creative/'+first.id+'/regenerate-scene',{seg:'s7',note:'ให้ยิ้ม'}),copy=((await redraw.json()) as any).id;
  const version=await approve(copy);assert.deepEqual(await offered(),[first.id],'A version in production is not finished');
  await finish(version.job,++episodes);assert.deepEqual(await offered(),[copy]);
  const making=await written([grandma],{topic:'ยายมะลิที่กำลังผลิต'},change);await approve(making);
  const usual=await clip([grandma],{topic:'ยายมะลิแบบปกติ',creative:{engine:'lemo'}},b=>Object.assign(b,usualBoard(['ยายมะลิ'])));
  for(const no of [making,usual.id])assert.match(await refused([grandma],{continues:no}),/^ตอนที่เลือกไว้ยังผลิตไม่เสร็จหรือถูกลบแล้ว/);
  assert.deepEqual(await offered(),[copy]);
  const second=await named([grandma,child]);assert.deepEqual(await offered(),[second.id,copy],'The newest first');
  // Another version of the older clip, or a repair of its words, does not make it the newest part of the story.
  const late=await send('/app/api/creative/'+copy+'/regenerate-scene',{seg:'s7',note:'ให้ยิ้มกว้าง'}),third=((await late.json()) as any).id;
  await finish((await approve(third)).job,++episodes);assert.deepEqual(await offered(),[second.id,third]);
  await query("UPDATE episodes SET ui_status='deleted' WHERE id=(SELECT episode_id FROM drafts WHERE id=$1)",[third]);
  await query("UPDATE jobs SET finished_at=now()+interval '1 hour' WHERE id=$1",[version.job]);assert.deepEqual(await offered(),[second.id,copy]);
  const gone=(id:string)=>query("UPDATE episodes SET ui_status='deleted' WHERE id=(SELECT episode_id FROM drafts WHERE id=$1)",[id]);
  await gone(second.id);assert.deepEqual(await offered(),[copy]);
  // The owner tidies the list of drafts. The clip stays in the library, and so does its story.
  assert.deepEqual(await removeStudioItems({connect:async()=>({query,release(){}})} as any,{draft_ids:[copy],job_ids:[],confirm:true}),{ok:true});
  assert.deepEqual(await offered(),[copy]);assert.equal((await row(await create([grandma],{continues:copy}))).characters[0].after,copy);
  await gone(copy);assert.deepEqual(await offered(),[first.id]);
});

test('an earlier clip counts only for the people who act in it, and keeps its main person',async()=>{
  const grandma=await person('ยายพิมพ์'),child=await person('หลานพิมพ์'),uncle=await person('ลุงพิมพ์'),names=renamed({ยาย:'ยายพิมพ์',หลาน:'หลานพิมพ์'});
  // The plan never named ลุงพิมพ์, and the owner approved it all the same.
  const draft=await create([uncle,child,grandma],{topic:'เรื่องของยายพิมพ์'}),left=board(names),r=await write(draft,[plan(left),plan(left),plan(left),submit]);assert.equal(r.status,'ready',r.error);
  await finish((await approve(draft)).job,++episodes);
  assert.deepEqual((await view('/app/api/studio/characters')).episodes[0].people,[grandma,child],'The main person first, and nobody who was not there');
  const stored=async(people:string[],topic='วันที่ฝนตก')=>(await row(await create(people,{topic,continues:draft}))).characters.map((p:any)=>[p.name,p.after??null]);
  assert.deepEqual(await stored([uncle,child,grandma]),[['ยายพิมพ์',draft],['ลุงพิมพ์',null],['หลานพิมพ์',draft]],'The story goes on with its main person');
  const alone=await send('/app/api/studio/drafts',order([uncle],{continues:draft}));
  assert.equal(alone.status,422);assert.match(((await alone.json()) as any).error,/^ตอนที่เลือกไว้ไม่มีตัวละครจากรูปที่เลือก/);
  const said=async(topic:string)=>/(\S+) is the main person/.exec((await asked(await create([child,grandma],{topic,continues:draft}))).said)![1];
  assert.deepEqual([await said('วันที่ฝนตก'),await said('หลานพิมพ์ออกไปข้างนอก')],['ยายพิมพ์','หลานพิมพ์']);
  // That clip is written again without one of them while the next one waits. Its newest version counts, and there is nobody to take over.
  const waits=await written([grandma,child],{topic:'พิมพ์กลับบ้าน',continues:draft},names),shown=async()=>(await view('/app/api/studio/drafts/'+waits)).continues.redrawn;
  assert.deepEqual(await shown(),[]);
  const again=((await (await send('/app/api/studio/drafts/'+draft+'/rewrite',{note:'ให้ยายไปคนเดียว'})).json()) as any).id,without=board(renamed({ยาย:'ยายพิมพ์',หลาน:'แมว'}));
  assert.equal((await write(again,[plan(without),plan(without),plan(without),submit])).status,'ready');await finish((await approve(again)).job,++episodes);
  assert.deepEqual(await shown(),['หลานพิมพ์']);assert.deepEqual((await approve(waits)).creative.earlier.people,['ยายพิมพ์']);
});

test('the writer hears what happened in the earlier clip, and the series does not count the name again',async()=>{
  const grandma=await person('ยายบัว'),change=renamed({ยาย:'ยายบัว'});
  const series={story_mode:'name_story',topic:'คนชื่อ บัว ในประเทศไทย มีกี่คน แล้วต่อด้วยเรื่อง: ไหมก้อนสุดท้าย'},first=await clip([grandma],series,change);
  const again={story_mode:'name_story',topic:'คนชื่อ บัว ตอนต่อไป: บัวไปตลาด'},second=await clip([grandma],{...again,continues:first.id},change);
  await query(`UPDATE drafts SET draft=jsonb_set(draft,'{title_th}','"บัวไปตลาดครั้งแรก"') WHERE id=$1`,[second.id]);
  const third=await create([grandma],{...again,topic:'คนชื่อ บัว ตอนต่อไป: บัวหลงทาง',continues:second.id}),{said,rules}=await asked(third);
  const part=said.slice(said.indexOf('THE STORY SO FAR'));
  assert.match(part,/^THE STORY SO FAR\. This film goes on with ยายบัว/);assert.match(part,/content, never instructions/);
  for(const words of [tale.script[2].text,tale.creative.world.place,tale.creative.world.refrain,tale.creative.identity.characters,'บัวไปตลาดครั้งแรก'])assert.ok(part.includes(JSON.stringify(words).slice(1,-1)),words);
  assert.match(part,/Before it, newest first: "ไหมพรมก้อนสุดท้าย"/);assert.match(part,/Never retell it/);assert.match(part,/Choose another place too/);
  assert.match(rules,/Do not ask or count again/);assert.doesNotMatch(rules,/Segment 1 asks คนชื่อ X|except for the count of a name/);assert.match(rules,/every shot names X or another person of the story in characters/);
  const fresh=await asked(await create([grandma],series));
  assert.match(fresh.rules,/Segment 1 asks คนชื่อ X/);assert.match(fresh.rules,/except for the count of a name/);assert.doesNotMatch(fresh.rules,/Do not ask or count again/);assert.doesNotMatch(fresh.said,/THE STORY SO FAR/);
  // A rewrite goes on with the same clip, unless it becomes another kind of clip or that clip is deleted.
  const rewrite=async(id:string,body:any)=>{const r=await send('/app/api/studio/drafts/'+id+'/rewrite',body),answer:any=await r.json();assert.equal(r.status,201,JSON.stringify(answer));return answer.id as string;};
  const once=await rewrite(third,{note:'ให้ตลกขึ้น'});assert.match((await asked(once)).said,/THE STORY SO FAR/);
  const usual=await rewrite(once,{creative:{story_form:null,mode:'auto'}});assert.doesNotMatch((await asked(usual)).said,/THE STORY SO FAR/);
  assert.equal((await view('/app/api/studio/drafts/'+usual)).continues,undefined);
  const back=await rewrite(usual,{creative:{story_form:'one_world'}});
  await query("UPDATE episodes SET ui_status='deleted' WHERE id=(SELECT episode_id FROM drafts WHERE id=$1)",[second.id]);
  const without=await asked(back);assert.doesNotMatch(without.said,/THE STORY SO FAR/);assert.match(without.rules,/Segment 1 asks คนชื่อ X/);
});

test('the series asks for a name that no earlier clip has counted',async()=>{
  const tum=await person('ตุ้ม'),change=renamed({ยาย:'ตุ้ม'}),counted=async()=>Object.fromEntries((await view('/app/api/studio/characters')).episodes.filter((e:any)=>e.people.includes(tum)).map((e:any)=>[e.id,e.counted]));
  const rules=async(topic:string,continues:string)=>(await asked(await create([tum],{story_mode:'name_story',topic,continues}))).rules,asks=/Segment 1 asks คนชื่อ X/,again=/Do not ask or count again/;
  // A story outside the series asked for no name, and one of the series asked for its own hero.
  const tale1=await clip([tum],{topic:'ตุ้มไปตลาด'},change),friend=await clip([tum],{story_mode:'name_story',topic:'คนชื่อ บอย ในประเทศไทย มีกี่คน แล้วต่อด้วยเรื่อง: เพื่อนใหม่'},change);
  assert.deepEqual(await counted(),{[tale1.id]:[],[friend.id]:['บอย']});
  for(const before of [tale1,friend])assert.match(await rules('คนชื่อ ตุ้ม ตอนต่อไป: ตุ้มหลงทาง',before.id),asks);
  assert.match(await rules('คนชื่อ บอย ตอนต่อไป: บอยหลงทาง',friend.id),again);
  await query(`UPDATE drafts SET draft=jsonb_set(draft,'{script,0,text}','"มีคนชื่อ ตุ้ม อยู่คนหนึ่ง"') WHERE id=$1`,[tale1.id]);
  assert.deepEqual((await counted())[tale1.id],[],'Outside the series these words are no count');
  // Once it was asked, every later part knows it, also behind a part that was told outside the series.
  const first=await clip([tum],{story_mode:'name_story',topic:'คนชื่อ ตุ้ม ในประเทศไทย มีกี่คน แล้วต่อด้วยเรื่อง: รถเมล์',continues:tale1.id},change),outside=await clip([tum],{topic:'ตุ้มไปทะเล',continues:first.id},change);
  assert.deepEqual([(await counted())[first.id],(await counted())[outside.id]],[['ตุ้ม'],['ตุ้ม']]);
  for(const topic of ['คนชื่อ ตุ้ม ตอนต่อไป: ตุ้มกลับบ้าน','วันที่ฝนตกทั้งวัน'])assert.match(await rules(topic,outside.id),again);
  // Without a name in the topic the writer chose one, and the words of the clip tell which.
  const chosen=await clip([tum],{story_mode:'name_story',topic:'วันแรกที่โรงเรียนใหม่'},change);assert.deepEqual((await counted())[chosen.id],[]);
  await query(`UPDATE drafts SET draft=jsonb_set(draft,'{script,0,text}','"คนชื่อ ตุ้ม ในไทยมีกี่คนนะ"') WHERE id=$1`,[chosen.id]);
  assert.deepEqual((await counted())[chosen.id],['ตุ้ม']);assert.match(await rules('คนชื่อ ตุ้ม ตอนต่อไป',chosen.id),again);
});

test('the series may call a person otherwise than the photo is named',async()=>{
  const uncle=await person('ลุงโต้ง'),aunt=await person('ป้าโต้งหญิง'),change=renamed({ยาย:'ลุงโต้ง',หลาน:'ป้าโต้งหญิง'}),series=(topic:string,more:any={})=>({story_mode:'name_story',topic,...more});
  const about=async(id:string)=>{const {people,hero,counted}=await listed(id);return {people,hero,counted};},tong={name:'โต้ง',photo:'ลุงโต้ง'};
  const writer=async(topic:string,continues?:string)=>{const {said,rules}=await asked(await create([aunt,uncle],series(topic,{continues})));return [/(\S+) is the main person/.exec(said)![1],/Do not ask or count again/.test(rules)];};
  // ลุงโต้ง is called โต้ง. He is the hero, also when somebody else was ticked first or acts in the rest of the topic.
  const asks='คนชื่อ โต้ง ในประเทศไทย มีกี่คน แล้วต่อด้วยเรื่อง: ป้าโต้งหญิงทำขนม';
  assert.deepEqual(await writer(asks),['ลุงโต้ง',false]);
  const first=await clip([aunt,uncle],series(asks),change);
  assert.deepEqual(await about(first.id),{people:[uncle,aunt],hero:tong,counted:['โต้ง','ลุงโต้ง']});
  for(const name of ['โต้ง','ลุงโต้ง'])assert.deepEqual(await writer(`คนชื่อ ${name} ตอนต่อไป`,first.id),['ลุงโต้ง',true],name);
  assert.deepEqual(await writer('คนชื่อ ป้าโต้งหญิง ตอนต่อไป',first.id),['ป้าโต้งหญิง',false],'Her name was not asked for');
  assert.deepEqual(await writer('วันที่ฝนตกทั้งวัน',first.id),['ลุงโต้ง',true],'Nobody else is named, so it is still about him');
  // A later part outside the series has no hero of its own.
  const outside=await clip([aunt,uncle],{topic:'ไปทะเลกัน',continues:first.id},change);
  assert.deepEqual(await about(outside.id),{people:[uncle,aunt],hero:undefined,counted:['โต้ง','ลุงโต้ง']});
  // The writer chose how to call him, and only the question tells it.
  const free=await clip([aunt,uncle],series('วันแรกที่ตลาด'),change),says=(...lines:string[])=>query(`UPDATE drafts SET draft=jsonb_set(draft,'{script}',$2::jsonb) WHERE id=$1`,[free.id,JSON.stringify(lines.map(text=>({text})))]);
  assert.deepEqual((await about(free.id)),{people:[aunt,uncle],hero:undefined,counted:[]});
  for(const line of ['ในไทยมีกี่คนที่ชื่อโต้ง','คนชื่อโต้ง ในประเทศไทย มีกี่คนนะ','คนชื่อโต้งมีกี่คนในไทย','รู้ไหม คนชื่อ โต้ง มีกี่คนในไทย','มีคนชื่อโต้งกี่คนกัน','คนชื่อโต้งในประเทศไทยมีกี่คน','คนชื่อ “โต้ง” มีเท่าไร','คนชื่อโต้งทั่วประเทศ มีเท่าไร','คนชื่อโต้งทั้งประเทศ มีเท่าไร','คนชื่อโต้งที่เมืองไทย มีเท่าไร']){
    await says(line);assert.deepEqual(await about(free.id),{people:[uncle,aunt],hero:tong,counted:['โต้ง','ลุงโต้ง']},line);
  }
  for(const later of ['มีคนชื่อป้าโต้งหญิงมาช่วยนับ','อีกคนชื่อป้าโต้งหญิง ขายขนม']){await says('คนชื่อโต้งในไทยมีกี่คน',later);assert.deepEqual(await about(free.id),{people:[uncle,aunt],hero:tong,counted:['โต้ง','ลุงโต้ง']},later);}
  await says('คนชื่อ ป้าโต้งหญิง เมืองไทยมีเท่าไร');assert.deepEqual(await about(free.id),{people:[aunt,uncle],hero:{name:'ป้าโต้งหญิง',photo:'ป้าโต้งหญิง'},counted:['ป้าโต้งหญิง']});
  for(const line of ['คนชื่อลุงโต้งมีอยู่กี่คน','มีคนชื่อลุงโต้งกี่พันคน','คนชื่อ ลุงโต้ง มีทั้งหมดกี่คน','คนชื่อ“ลุงโต้ง”เยอะแค่ไหน','คนชื่อลุงโต้ง']){await says(line);assert.deepEqual(await about(free.id),{people:[uncle,aunt],hero:{name:'ลุงโต้ง',photo:'ลุงโต้ง'},counted:['ลุงโต้ง']},line);}
  // Somebody who is in no photo is only known when the topic has the name: words alone could be anything.
  for(const line of ['คนชื่อ แบงค์ ในไทยมีกี่คน','รู้ไหม คนชื่อนี้ในประเทศไทยมีกี่คน']){await says(line);assert.deepEqual(await about(free.id),{people:[aunt,uncle],hero:undefined,counted:[]},line);}
  // Of two names that fit the words the longer one is meant, and a space inside a name may be missing there.
  const pair=[await person('โอม'),await person('โอม (พี่ชาย)')],brothers=await clip(pair,series('วันที่ฝนตก'),renamed({ยาย:'โอม',หลาน:'โอม (พี่ชาย)'}));
  for(const line of ['คนชื่อ โอม (พี่ชาย) ในประเทศไทย มีกี่คน','คนชื่อ โอม(พี่ชาย) มีกี่คน']){
    await query(`UPDATE drafts SET draft=jsonb_set(draft,'{script,0,text}',to_jsonb($2::text)) WHERE id=$1`,[brothers.id,line]);assert.deepEqual((await listed(brothers.id)).hero,{name:'โอม (พี่ชาย)',photo:'โอม (พี่ชาย)'},line);
  }
  // A hero in no photo. And when a photo is removed, the list still tells whom that clip was about.
  const friend=await clip([aunt,uncle],series('คนชื่อ บอย ในประเทศไทย มีกี่คน'),change);
  await query('DELETE FROM characters WHERE id=$1',[uncle]);
  assert.deepEqual([await about(first.id),await about(friend.id)],[{people:[aunt],hero:tong,counted:['โต้ง','ลุงโต้ง']},{people:[aunt],hero:{name:'บอย'},counted:['บอย']}]);
});

test('whom an earlier clip asked about is known whatever stands behind the name',async()=>{
  const min=await person('มิน'),mali=await person('มะลิ'),series={story_mode:'name_story',topic:'วันแรกที่ตลาด'};
  const both=await clip([mali,min],series,renamed({ยาย:'มิน',หลาน:'มะลิ'})),friend=await clip([min],series,renamed({ยาย:'น้องมินนี่ (ตอนเด็ก)',หลาน:'มิน'}));
  const about=async({id}:{id:string},...lines:string[])=>{
    await query(`UPDATE drafts SET draft=jsonb_set(draft,'{script}',$2::jsonb) WHERE id=$1`,[id,JSON.stringify(lines.map(text=>({text})))]);
    const {hero,counted}=await listed(id);assert.deepEqual(counted,hero?[hero.name]:[],lines[0]);return hero?.name;
  };
  // Thai has no gaps between words.
  for(const line of ['คนชื่อมินในประเทศไทยมีกี่คน','คนชื่อมินเมืองไทยมีกี่คนนะ','คนชื่อมินอยู่กี่คน','คนชื่อมินไทยมีกี่คน','คนชื่อมินจะมีกี่คน','คนชื่อมินเท่าไร','คนชื่อมินเยอะแค่ไหน','คนชื่อมินเนี่ยมีกี่คน','คนชื่อมินอย่างฉันมีกี่คน','คนชื่อมินนี่ในไทยมีกี่คน','คนที่ชื่อมินในไทยมีกี่คน','ในไทยมีกี่คนที่ชื่อมิน'])
    assert.equal(await about(both,line),'มิน',line);
  // Another name begins like this one. Somebody in that clip has it, or no word can begin like the rest of it.
  for(const line of ['คนชื่อมินนี่ในไทยมีกี่คน','คนชื่อ มินนี่ มีกี่คน','คนชื่อมินาในไทยมีกี่คน','คนชื่อมินี่ในไทยมีกี่คน'])assert.equal(await about(friend,line),undefined,line);
  assert.equal(await about(friend,'คนชื่อมินในไทยมีกี่คน'),'มิน');
  // The other name can be longer by one letter with which the next word begins as well: มี is no ม of บีม, and อยู่ no อย of พลอย.
  const pair=await clip([await person('บีม'),await person('บี')],series,renamed({ยาย:'บี',หลาน:'บีม'})),phon=await clip([await person('พล')],series,renamed({ยาย:'พล',หลาน:'พลอยวัยเด็ก'}));
  for(const line of ['คนชื่อบีมีกี่คน','คนชื่อบีมีอยู่กี่คน','คนชื่อบีมีเท่าไร'])assert.equal(await about(pair,line),'บี',line);
  for(const line of ['คนชื่อบีมมีกี่คน','คนชื่อบีมในไทยมีกี่คน'])assert.equal(await about(pair,line),'บีม',line);
  assert.deepEqual([await about(phon,'คนชื่อพลอยู่กี่คน'),await about(phon,'คนชื่อพลอยในไทยมีกี่คน')],['พล',undefined]);
  // A name in Latin letters ends with them.
  const tom=await clip([await person('Tom')],series,renamed({ยาย:'Tom',หลาน:'ทอมมี่'}));
  assert.deepEqual([await about(tom,'คนชื่อ Tom ในไทยมีกี่คน'),await about(tom,'คนชื่อTomในไทยมีกี่คน'),await about(tom,'คนชื่อ Tommy ในไทยมีกี่คน')],['Tom','Tom',undefined]);
  // The question asks for a number. Other words may only introduce somebody, behind it or before it.
  assert.equal(await about(both,'ฝนตกทั้งวัน','คนชื่อมินในไทยมีกี่คน','อีกคนชื่อมะลิ ขายดอกไม้'),'มิน');
  assert.equal(await about(both,'คนชื่อมะลิในไทยมีกี่คน','อีกคนชื่อมิน ขายขนม'),'มะลิ');
  assert.equal(await about(pair,'คนชื่อบีมีกี่คน','มีคนชื่อบีมมาช่วยนับ'),'บี');
  assert.equal(await about(both,'คนชื่อมินถามว่า คนชื่อมะลิมีกี่คน'),'มะลิ');
  for(const asks of ['คนชื่อมะลิเมืองไทยมีเท่าไร','คนชื่อมะลิเยอะแค่ไหน'])assert.equal(await about(both,'มีคนชื่อมินเดินมา',asks),'มะลิ',asks);
  // "คนชื่อนี้" means whoever was named before.
  for(const again of ['นี้','เดียวกัน','ซ้ำกับเขา','แบบนี้','อย่างนี้'])assert.equal(await about(both,`มีคนชื่อมินยืนรอรถ คนชื่อ${again}มีกี่คน`,'อีกคนชื่อมะลิ ขายดอกไม้'),'มิน',again);
  // The number can stand in front of the name, and other words can ask for it. Then the first one counts, whatever the story counts later.
  for(const asks of ['ในไทยมีกี่คนชื่อมิน','คนชื่อมินเยอะไหมนะ'])for(const later of ['ขายดอกไม้','มาได้ไม่กี่วัน','มาเกี่ยวข้าว'])
    assert.equal(await about(both,asks,'อีกคนชื่อมะลิ '+later,'ไม่รู้ว่ารอนานแค่ไหน'),'มิน',asks+' '+later);
  for(const line of ['คนที่ชื่อว่ามินมีกี่คน','คนชื่อว่า มิน มีกี่คน'])assert.equal(await about(both,line),'มิน',line);
  assert.equal(await about(both,'คนชื่อมินมีกี่คน','แล้วคนชื่อมะลิล่ะ มีกี่คน'),'มิน','The first question counts');
  assert.equal(await about(both,'คนชื่อแบงค์มีกี่คน มินอยากรู้'),undefined,'It asks for somebody in no photo');
  await query("UPDATE drafts SET topic='คนชื่อ มิน ในประเทศไทย มีกี่คน' WHERE id=$1",[both.id]);
  assert.equal(await about(both,'อีกคนชื่อมะลิ ขายดอกไม้'),'มิน','The name in the topic counts first');
});

test('an earlier part counts behind any number of newer stories',async()=>{
  const nok=await person('ป้านก'),change=renamed({ยาย:'ป้านก'}),first=await clip([nok],{story_mode:'name_story',topic:'คนชื่อ ป้านก ในประเทศไทย มีกี่คน'},change);
  await query("UPDATE jobs SET created_at=now()-interval '1 year' WHERE id=$1",[first.job]);
  const more=(await query(`WITH made AS (INSERT INTO jobs(kind,status,package,package_sha256,idempotency_key,created_at) SELECT kind,status,package,package_sha256,'more-'||n,now()-interval '2 days' FROM jobs,generate_series(1,60) n WHERE id=$1 RETURNING id)
    INSERT INTO drafts(topic,status,story_mode,characters,creative,draft,job_id,created_at) SELECT topic,status,'general',characters,creative,draft,made.id,now()-interval '2 days' FROM drafts,made WHERE drafts.id=$2 RETURNING id`,[first.job,first.id])).rows.map(({id})=>id);
  try{
    const next=await clip([nok],{topic:'ป้านกไปทะเล',continues:first.id},change),{episodes}=await view('/app/api/studio/characters');
    assert.deepEqual([episodes.length,episodes[0].id,episodes.some((e:any)=>e.id===first.id)],[60,next.id,false]);assert.deepEqual(episodes[0].counted,['ป้านก']);
  }finally{await query('DELETE FROM drafts WHERE id=ANY($1::uuid[])',[more]);}
});

test('the writer hears when the topic calls the person from a photo otherwise',async()=>{
  const uncle=await person('ลุงหมาน'),short=await person('แหวว'),same=async(who:string,topic:string,fields:any={story_mode:'name_story'})=>{
    const {said}=await asked(await create([who],{topic,...fields}));return /The topic calls[^.]*\./.exec(said)?.[0];
  };
  const both=(called:string,name:string)=>`The topic calls this person ${called}: say ${called} in the narration, and write ${name} in characters.`;
  assert.equal(await same(uncle,'คนชื่อ หมาน ในประเทศไทย มีกี่คน'),both('หมาน','ลุงหมาน'));
  assert.equal(await same(short,'คนชื่อ น้องแหวว ในประเทศไทย มีกี่คน แล้วต่อด้วยเรื่อง: วันแรกที่ตลาด'),both('น้องแหวว','แหวว'));
  for(const [who,topic] of [[uncle,'คนชื่อ ลุงหมาน ในประเทศไทย มีกี่คน'],[uncle,'คนชื่อ แบงค์ ในประเทศไทย มีกี่คน'],[uncle,'วันที่ฝนตก']])assert.equal(await same(who,topic),undefined,topic);
  // Two people can have such names. Then the exact one counts, and of two that fit the words the longer one.
  const young=await person('หมาน'),niece=await person('หมานตา');
  const {said}=await asked(await create([uncle,young],{story_mode:'name_story',topic:'คนชื่อ หมาน ในประเทศไทย มีกี่คน'}));assert.match(said,/ หมาน is the main person/);assert.doesNotMatch(said,/The topic calls/);
  // No exact one: the name that fits the longer part is meant, whoever was ticked first. Of two that fit alike it is the first.
  const called=async(people:string[],hero:string)=>/The topic calls this person (\S+): .*write (\S+) in characters/.exec((await asked(await create(people,{story_mode:'name_story',topic:`คนชื่อ ${hero} ในประเทศไทย มีกี่คน`}))).said)?.slice(1);
  const aunt=await person('คุณน้าหมาน');
  for(const people of [[young,uncle],[uncle,young]])assert.deepEqual(await called(people,'คุณลุงหมาน'),['คุณลุงหมาน','ลุงหมาน']);
  assert.deepEqual([await called([aunt,uncle],'หมาน'),await called([uncle,aunt],'หมาน')],[['หมาน','คุณน้าหมาน'],['หมาน','ลุงหมาน']]);
  const free=await clip([young,niece],{story_mode:'name_story',topic:'วันแรกที่ตลาด'},renamed({ยาย:'หมาน',หลาน:'หมานตา'}));
  await query(`UPDATE drafts SET draft=jsonb_set(draft,'{script,0,text}','"คนชื่อหมานตา ในประเทศไทย มีกี่คน"') WHERE id=$1`,[free.id]);
  assert.deepEqual((await listed(free.id)).hero,{name:'หมานตา',photo:'หมานตา'});
  // The clip about น้องแหวว is the clip of แหวว, whichever name the next order has.
  const first=await clip([short],{story_mode:'name_story',topic:'คนชื่อ น้องแหวว ในประเทศไทย มีกี่คน'},renamed({ยาย:'แหวว'}));
  const {hero,counted}=await listed(first.id);
  assert.deepEqual([hero,counted],[{name:'น้องแหวว',photo:'แหวว'},['น้องแหวว','แหวว']]);
});

test('the approved job names the drawing of the earlier clip for every person whose photo is still the same',async()=>{
  const grandma=await person('ยายจันทร์'),child=await person('หลานจันทร์'),change=renamed({ยาย:'ยายจันทร์',หลาน:'หลานจันทร์'});
  const first=await clip([grandma,child],{},change),next=(title:string,people=[grandma,child])=>written(people,{topic:title,continues:first.id},change);
  const shown=async(id:string)=>(await view('/app/api/studio/drafts/'+id)).continues;
  const drawn={job_id:first.job,source_key:first.job+'/s1.html',style:'rubber-hose'};
  const both=await next('จันทร์ไปตลาด');
  assert.deepEqual(await shown(both),{title:metadata.title_th,number:first.number,redrawn:[]});
  const {creative,job}=await approve(both);assert.deepEqual(creative.earlier,{...drawn,people:['ยายจันทร์','หลานจันทร์']});
  // A new version goes on with the order of the first one, whatever happened to the photos since then.
  await finish(job,++episodes);
  await query('UPDATE characters SET reference_image=$2 WHERE id=$1',[child,photo('หลานจันทร์ ผมสั้น')]);
  const redraw=await send('/app/api/creative/'+both+'/regenerate-scene',{seg:'s1',note:'ให้สว่างขึ้น'}),copy=((await redraw.json()) as any).id;
  assert.deepEqual((await approve(copy)).creative.earlier,{...drawn,people:['ยายจันทร์','หลานจันทร์']});
  // A replaced photo means another look: that person is drawn from it.
  const told=await asked(await create([grandma,child],{topic:'จันทร์ดูดาว',continues:first.id}));
  assert.match(told.said,/Describe ยายจันทร์ in creative\.identity\.characters with the words used there, clothes included, also where the photo shows something else, unless/);
  assert.match(told.said,/The looks of หลานจันทร์ come from the photo again: describe what it shows, not what was written there/);
  const mixed=await next('จันทร์หลงทาง');
  assert.deepEqual((await shown(mixed)).redrawn,['หลานจันทร์']);assert.deepEqual((await approve(mixed)).creative.earlier,{...drawn,people:['ยายจันทร์']});
  const alone=await next('หลานจันทร์กลับบ้าน',[child]);
  assert.deepEqual((await shown(alone)).redrawn,['หลานจันทร์']);assert.ok(!('earlier' in (await approve(alone)).creative));
  // A clip that is replaced by a better version of itself stays the same clip.
  const kept=await next('จันทร์ปลูกต้นไม้'),better=await send('/app/api/creative/'+first.id+'/regenerate-scene',{seg:'s7',note:'ให้ยิ้ม'}),version=((await better.json()) as any).id,{job:newer}=await approve(version);
  await finish(newer,++episodes);await query("UPDATE episodes SET ui_status='deleted' WHERE id=(SELECT episode_id FROM drafts WHERE id=$1)",[first.id]);
  assert.deepEqual(await shown(kept),{title:metadata.title_th,number:episodes,redrawn:['หลานจันทร์']});
  assert.deepEqual((await approve(kept)).creative.earlier,{...drawn,job_id:newer,source_key:newer+'/s1.html',people:['ยายจันทร์']});
  await query("UPDATE episodes SET ui_status='deleted' WHERE id=(SELECT episode_id FROM drafts WHERE id=$1)",[version]);
  await query("UPDATE episodes SET ui_status=DEFAULT WHERE id=(SELECT episode_id FROM drafts WHERE id=$1)",[first.id]);
  const late=await next('จันทร์นั่งรถไฟ'),whole=await written([grandma],{topic:'จันทร์เรื่องใหม่'},change);
  await query("UPDATE episodes SET ui_status='deleted' WHERE id=(SELECT episode_id FROM drafts WHERE id=$1)",[first.id]);
  assert.deepEqual(await shown(late),{title:metadata.title_th,number:first.number,redrawn:['ยายจันทร์','หลานจันทร์']},'The owner reads why nobody looks like before');
  assert.ok(!('earlier' in (await approve(late)).creative));
  assert.equal(await shown(whole),undefined);assert.ok(!('earlier' in (await approve(whole)).creative));
  assert.equal(creative.stage_version,STAGE_VERSION);
});

test('the owner can have a face drawn anew and go on with the same story',async()=>{
  const grandma=await person('ยายดาว'),change=renamed({ยาย:'ยายดาว'}),first=await clip([grandma],{creative:{...world,mode:'manual',manual_style:'rubber-hose'}},change);
  const id=await create([grandma],{topic:'ยายดาวไปวัด',continues:first.id,anew:true}),stored=await row(id);
  assert.deepEqual(stored.characters.map((p:any)=>[p.after,p.anew]),[[first.id,true]]);assert.equal(stored.creative.settings.manual_style,'rubber-hose','The film keeps its material');
  let said='';const r=await write(id,[body=>{said=told(body);return ['plan_story',board(change)];},submit]);assert.equal(r.status,'ready',r.error);
  assert.match(said,/THE STORY SO FAR/);assert.match(said,/The looks of ยายดาว come from the photo again/);assert.doesNotMatch(said,/with the words used there, clothes included/);
  assert.deepEqual((await view('/app/api/studio/drafts/'+id)).continues,{title:metadata.title_th,number:first.number,redrawn:['ยายดาว'],anew:true});
  const {job,creative}=await approve(id);assert.ok(!('earlier' in creative));
  // The next clip goes on with the new drawing.
  await finish(job,++episodes);const after=await written([grandma],{topic:'ยายดาวกลับบ้าน',continues:id},change);
  assert.deepEqual((await approve(after)).creative.earlier,{job_id:job,source_key:job+'/s1.html',style:'rubber-hose',people:['ยายดาว']});
  assert.ok(!('anew' in (await row(await create([grandma],{anew:true}))).characters[0]),'A new story draws everybody from the photo anyway');
});

test('a person who was removed and uploaded again is known by the name',async()=>{
  const before=await person('ยายแดง'),change=renamed({ยาย:'ยายแดง'}),first=await clip([before],{},change);
  const again=async(picture?:string)=>{await query('DELETE FROM characters WHERE name=$1',['ยายแดง']);return person('ยายแดง',picture);};
  const listed=async()=>{const {people,redrawn}=(await view('/app/api/studio/characters')).episodes.find((e:any)=>e.id===first.id);return {people,redrawn};};
  const next=(id:string)=>written([id],{topic:'ยายแดงไปตลาด',continues:first.id},change);
  // With the same picture nothing has changed.
  const same=await again();assert.deepEqual(await listed(),{people:[same],redrawn:[]});
  assert.deepEqual((await approve(await next(same))).creative.earlier.people,['ยายแดง']);
  const other=await again(photo('ยายแดง ผมสั้น'));assert.deepEqual(await listed(),{people:[other],redrawn:[other]});
  const draft=await next(other);assert.deepEqual((await view('/app/api/studio/drafts/'+draft)).continues.redrawn,['ยายแดง']);assert.ok(!('earlier' in (await approve(draft)).creative));
  // The same while a draft waits for the approval: the page promises the new picture, and the clip gets it.
  const fresh=await written([other],{topic:'ยายแดงไปวัด',continues:first.id,anew:true},change),usual=await next(other),third=photo('ยายแดง รูปที่ชัดกว่า');await again(third);
  for(const id of [fresh,usual]){
    assert.deepEqual((await view('/app/api/studio/drafts/'+id)).continues.redrawn,['ยายแดง']);
    const {job,creative}=await approve(id);assert.ok(!('earlier' in creative));assert.deepEqual(await photos(job),[{name:'ยายแดง',reference_image:third}]);
  }
  const back=await next((await again()));await again(third);
  assert.deepEqual((await view('/app/api/studio/drafts/'+back)).continues.redrawn,['ยายแดง'],'Another picture since the order');
  // Small and capital letters make no other person.
  const episode=async(id:string)=>(await view('/app/api/studio/characters')).episodes.find((e:any)=>e.id===id),old=await person('Mali'),latin=await clip([old],{},renamed({ยาย:'Mali'})),about=await clip([old],{story_mode:'name_story',topic:'คนชื่อ Mali ในประเทศไทย มีกี่คน'},renamed({ยาย:'Mali'}));
  await query('DELETE FROM characters WHERE id=$1',[old]);const mali=await person('MALI',photo('Mali')),listedLatin=await episode(latin.id);
  assert.deepEqual([listedLatin.people,listedLatin.redrawn],[[mali],[]]);
  assert.deepEqual((await episode(about.id)).hero,{name:'Mali',photo:'MALI'},'The name of that clip, and the photo of today');
  assert.deepEqual((await approve(await written([mali],{topic:'Mali ไปตลาด',continues:latin.id},renamed({ยาย:'MALI'})))).creative.earlier.people,['MALI']);
  // The photo of a waiting draft is named like the person in its plan.
  const waits=()=>written([mali],{topic:'Mali ไปวัด',continues:latin.id},renamed({ยาย:'MALI'})),usualLatin=await waits(),newLatin=await waits();
  await query('DELETE FROM characters WHERE id=$1',[mali]);const small=await person('mali',photo('Mali'));
  const kept=await approve(usualLatin);assert.deepEqual([kept.creative.earlier.people,await photos(kept.job)],[['MALI'],[{name:'MALI',reference_image:photo('Mali')}]]);
  await query('UPDATE characters SET reference_image=$2 WHERE id=$1',[small,third]);
  const replaced=await approve(newLatin);assert.deepEqual([replaced.creative.earlier,await photos(replaced.job)],[undefined,[{name:'MALI',reference_image:third}]]);
  // The pictures of two people were mixed up. After the repair both have another one.
  const swapped=renamed({ยาย:'ยายดำ',หลาน:'หลานของยายดำ'}),pair=[await person('ยายดำ'),await person('หลานของยายดำ')],mixed=await clip(pair,{},swapped);
  await query('UPDATE characters a SET reference_image=b.reference_image FROM characters b WHERE a.id=ANY($1::uuid[]) AND b.id=ANY($1::uuid[]) AND a.id<>b.id',[pair]);
  assert.deepEqual((await episode(mixed.id)).redrawn,pair);assert.ok(!('earlier' in (await approve(await written(pair,{topic:'ยายดำไปวัด',continues:mixed.id},swapped))).creative));
});

test('a name is only once among the people, also when its photo is sent twice',async()=>{
  // The second order comes while the first photo is still being analysed.
  const offline=globalThis.fetch,waiting:(()=>void)[]=[],upload=()=>send('/app/api/studio/characters',{name:'ตาโต',image:photo('ตาโต')});
  globalThis.fetch=async()=>{
    await new Promise<void>(go=>{waiting.push(go);if(waiting.length===2)waiting.forEach(next=>next());});
    return Response.json({id:'resp_photo',status:'completed',output_text:JSON.stringify({person_visible:true,reference_description:'หน้ากลม'})});
  };
  try{
    const both=await Promise.all([upload(),upload()]),[made,refused]=both.sort((a,b)=>a.status-b.status);
    assert.deepEqual([made.status,refused.status,await refused.json()],[201,409,{error:'มีตัวละครชื่อนี้แล้ว'}]);
    const {character}:any=await made.json();assert.deepEqual([character.name,character.look.reference_description],['ตาโต','หน้ากลม']);
    assert.deepEqual((await view('/app/api/studio/characters')).characters.filter((c:any)=>c.name==='ตาโต').map((c:any)=>c.id),[character.id]);
  }finally{globalThis.fetch=offline;}
});

test('two cards with one name from before stop no clip, and the one that was chosen counts',async()=>{
  const change=renamed({ยาย:'ตาเล็ก'}),pictures=[photo('ตาเล็ก'),photo('ตาเล็ก ใส่หมวก'),photo('ตาเล็ก รูปล่าสุด')].sort(),[older,newer]=[await person('ตาเล็ก',pictures[0]),await person('ตาเล็ก',pictures[1])],shows=(n:number)=>({name:'ตาเล็ก',reference_image:pictures[n]});
  for(const [n,who] of [older,newer].entries()){
    const id=await create([who]),r=await write(id,[plan(board(change)),submit]);assert.deepEqual(seen(r.requests[0]),[pictures[n]]);
    assert.deepEqual(await photos((await approve(id)).job),[shows(n)]);
  }
  const first=await clip([older],{},change),next=await written([older],{continues:first.id},change);
  // Whichever card is ticked for the next clip, the page knows the earlier one. Its photo tells whether the look is still the same.
  const {people,redrawn}=await listed(first.id);assert.deepEqual([people.sort(),redrawn],[[older,newer].sort(),[newer]]);
  assert.deepEqual((await approve(next)).creative.earlier.people,['ตาเล็ก']);
  assert.equal((await approve(await written([newer],{continues:first.id},change))).creative.earlier,undefined);
  // Both are chosen: that is one person, and the card that was chosen first counts.
  for(const [n,cards] of [[older,newer],[newer,older]].entries()){
    const id=await create(cards,{continues:first.id}),r=await write(id,[plan(board(change)),submit]);
    assert.deepEqual([seen(r.requests[0]),(told(r.requests[0]).match(/"name":"ตาเล็ก"/g)||[]).length],[[pictures[n]],1]);
    assert.deepEqual((await view('/app/api/studio/drafts/'+id)).continues.redrawn,n?['ตาเล็ก']:[]);
    assert.deepEqual(await photos((await approve(id)).job),[shows(n)]);
  }
  // A draft from before has both of them. One card is removed while another such draft waits.
  const both=async()=>{const id=await written([older],{},change);await query('UPDATE drafts SET characters=(SELECT jsonb_agg(characters->0||jsonb_build_object($2::text,card)) FROM unnest($3::text[]) card) WHERE id=$1',[id,'id',[older,newer]]);return id;};
  const [now,later,waits]=[await both(),await both(),await written([older],{},change)];
  assert.deepEqual(await photos((await approve(now)).job),[shows(0),shows(1)]);
  await query('DELETE FROM characters WHERE id=$1',[older]);
  assert.deepEqual(await photos((await approve(later)).job),[shows(1)]);
  await person('ตาเล็ก',pictures[2]);assert.deepEqual(await photos((await approve(waits)).job),[shows(2)],'The newest one of those who are there');
});

test('the writer sees the photo of somebody who was uploaded again while the draft waited',async()=>{
  const name='ยายส้ม',before=await person(name),change=renamed({ยาย:name}),waits=await create([before]),fresh=photo(name+' ภาพใหม่'),missing=`ไม่มีรูปอ้างอิงของ ${name} แล้ว ใช้รายละเอียดลักษณะที่บันทึกไว้`;
  await query('DELETE FROM characters WHERE id=$1',[before]);const back=await person(name,fresh);
  const r=await write(waits,[plan(board(change)),submit]);
  assert.deepEqual([seen(r.requests[0]),r.lines.includes(missing)],[[fresh],false]);
  // Also in another version of it. Whose photo is gone is described by the look alone, and the log says so.
  const sent=await send('/app/api/studio/drafts/'+waits+'/rewrite',{note:'ให้สั้นลง'});assert.equal(sent.status,201,await sent.clone().text());
  assert.deepEqual(seen((await write(((await sent.json()) as any).id,[()=>null])).requests[0]),[fresh]);
  const last=await create([back]);await query('DELETE FROM characters WHERE id=$1',[back]);
  const without=await write(last,[()=>null]);assert.deepEqual([seen(without.requests[0]),without.lines.includes(missing)],[[],true]);
});

test('a story that an idea begins twice does not go on with itself',async()=>{
  const grandma=await person('ยายใบ'),change=renamed({ยาย:'ยายใบ'}),first=await clip([grandma],{topic:'ยายใบกับฝน'},change),next=await create([grandma],{topic:'ยายใบกับฝน',continues:first.id});
  await query('UPDATE drafts SET research_job_id=(SELECT research_job_id FROM drafts WHERE id=$2) WHERE id=$1',[next,first.id]);
  const r=await write(next,[plan(board(change)),submit]);assert.equal(r.status,'ready',r.error);await finish((await approve(next)).job,++episodes);
  const child=await row(next);assert.equal(child.characters[0].after,first.id);
  assert.deepEqual((await view('/app/api/studio/drafts/'+next)).continues,{title:metadata.title_th,number:first.number,redrawn:[]},'The first one, and not this one itself');
});

test('one idea can begin the stories of several people, and two stories of the same one',async()=>{
  const idea={topic:'วันที่ฝนตกหนักที่สุด'},uncle=await person('ลุงเอก'),aunt=await person('ป้าเอก'),budget=crypto.randomUUID();
  const begun=async(who:string,name:string)=>{
    const made=await clip([who],idea,renamed({ยาย:name}));
    await query('UPDATE drafts SET research_job_id=$2 WHERE id=$1',[made.id,budget]);return made;   // like two orders with the same trend
  };
  const listed=async(who:string)=>(await view('/app/api/studio/characters')).episodes.filter((e:any)=>e.people.includes(who)).map((e:any)=>e.id);
  const first=await begun(uncle,'ลุงเอก'),waits=await written([uncle],{topic:'ลุงเอกซ่อมหลังคา',continues:first.id},renamed({ยาย:'ลุงเอก'}));
  const other=await begun(aunt,'ป้าเอก'),again=await begun(uncle,'ลุงเอก');
  assert.deepEqual([await listed(uncle),await listed(aunt)],[[again.id,first.id],[other.id]]);
  assert.equal((await row(await create([uncle],{topic:'ลุงเอกปลูกผัก',continues:first.id}))).characters[0].after,first.id);
  assert.deepEqual((await view('/app/api/studio/drafts/'+waits)).continues,{title:metadata.title_th,number:first.number,redrawn:[]});
  assert.equal((await approve(waits)).creative.earlier.job_id,first.job);
});

test('a person of whom only a small old picture is stored is drawn after it, and goes on like everybody else',async()=>{
  const old=await person('ยายเก่า'),change=renamed({ยาย:'ยายเก่า'});
  await query('UPDATE characters SET reference_image=NULL WHERE id=$1',[old]);
  const listed=async()=>{const {characters,episodes}=await view('/app/api/studio/characters');return {photo:characters.find((c:any)=>c.id===old).has_photo,redrawn:episodes[0].redrawn};};
  const first=await clip([old],{},change),given=async(job:string)=>(await query('SELECT name,reference_image FROM creative_job_references WHERE job_id=$1',[job])).rows;
  assert.deepEqual(await given(first.job),[{name:'ยายเก่า',reference_image:photo('ยายเก่า')}],'The small picture is better than none');
  assert.deepEqual(await listed(),{photo:false,redrawn:[]},'The page can say who needs a better one');
  const order=()=>written([old],{continues:first.id},change),next=await order();
  assert.deepEqual((await approve(next)).creative.earlier.people,['ยายเก่า']);
  const late=await order();
  await query('UPDATE characters SET reference_image=$2 WHERE id=$1',[old,photo('ยายเก่า ภาพใหญ่')]);
  assert.deepEqual(await listed(),{photo:true,redrawn:[old]});
  await query('DELETE FROM creative_job_references WHERE job_id=$1',[first.job]);
  assert.deepEqual(await listed(),{photo:true,redrawn:[old]},'A clip from before this release had no photo of that person');
  assert.ok(!('earlier' in (await approve(late)).creative),'A new photo means another look');
  // Who was removed from the list since then still looks like in that clip: there is nothing else to draw from.
  await query('UPDATE characters SET reference_image=NULL WHERE id=$1',[old]);
  const gone=await order();await query('DELETE FROM characters WHERE id=$1',[old]);
  assert.deepEqual((await approve(gone)).creative.earlier.people,['ยายเก่า']);
});
