import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Hono} from 'hono';
import pg from 'pg';
import {sampleRow} from '../tests/parallax-sample.js';
import {Board,makeBoard} from './parallax-board.js';
import {quoteFor,type Receipt} from './parallax-quote.js';
import {registerParallax} from './parallax-routes.js';
import {removeStudioItems} from './studio-removal.js';
import {spawnSync} from 'node:child_process';

const caps={images:{'1K':.3,'2K':.33},painting:{openai:{'gpt-6.3-astra':{xhigh:.09}}},
  narration:{eleven_v4:.0001},music:{music_v1:.001},sfx:{eleven_text_to_sound_v3:.001}};
test('Parallax prices outputs and protects paid work across edits, rate changes and missing proof',()=>{
  const row:any=sampleRow(),board=makeBoard(row);
  row.creative.parallax.packed=true;
  const invalid=structuredClone(board);invalid.scenes[0].layers.at(-1)!.z=.001;
  assert.equal(Board.safeParse(invalid).success,false);
  const q=quoteFor(row,board,[],'',caps);
  assert.equal(q.quote.available,true);
  assert.equal(q.quote.output_images,24);
  assert.equal(q.plan['pack:s01'].units,3);
  assert.equal(quoteFor(row,board,[],'',{}).quote.available,false);
  assert.equal(quoteFor(row,board,[],'',{...caps,images:{'1K':.0336}}).quote.available,false);
  assert.equal(quoteFor(row,board,[],'unavailable',caps).quote.available,false);
  assert.notEqual(quoteFor(row,board,[],'',{...caps,images:{'1K':.32}}).revision,q.revision);
  const history:Receipt[]=Object.values(q.plan).map((u,i)=>({id:String(i),call_key:u.key,status:'complete',has_result:true,actual_usd:null,reserved_usd:String(u.cap)}));
  const edit=structuredClone(board);edit.scenes[0].camera='shake';edit.scenes[1].transition='cut';
  assert.equal(quoteFor(row,edit,history,'',caps).quote.estimated_usd,0);
  row.creative.parallax.variants={'layer:s02:l3':'nonce'};
  const fix=quoteFor(row,edit,history,'',caps);
  assert.equal(fix.quote.output_images,1);
  assert.equal(fix.quote.estimated_usd,.3);
  edit.scenes[0].text+=' เมืองเงียบลง';
  const q2=quoteFor(row,Board.parse(edit),history,'',caps);
  assert.ok(!q2.plan['audio:s01'].reuse&&q2.plan['audio:s02'].reuse);
  history[0].status='uncertain';assert.equal(quoteFor(row,edit,history,'',caps).quote.available,false);
});

test('Postgres Parallax approval, cancellation, retry, billing lock and isolated production worker',
  {skip:!process.env.LEMO_TEST_DATABASE_URL,timeout:240000},async t=>{
    const pool=new pg.Pool({connectionString:process.env.LEMO_TEST_DATABASE_URL,max:3});
    t.after(()=>pool.end());
    const query=pool.query.bind(pool);
    assert.equal((await query('select current_database() as name')).rows[0].name,'lemo_test');
    process.env.PARALLAX_ENABLED='true';
    process.env.PARALLAX_CAPS_JSON=JSON.stringify(caps);
    process.env.PARALLAX_PACKED_VERIFIED='false';
    const row:any=sampleRow();row.creative.parallax.board=makeBoard(row);
    const id=(await query("INSERT INTO drafts(topic,status,draft,storyboard,creative) VALUES($1,'ready',$2,$3,$4) RETURNING id",
      [row.topic,row.draft,row.storyboard,row.creative])).rows[0].id;
    const app=new Hono();
    registerParallax(app,pool,{guard:async(_,n)=>n(),prepare:r=>r.draft,readiness:async()=>'',checkBrain:async()=>{}});
    const endpoint='/app/api/parallax/'+id;
    const get=async()=>await (await app.request(endpoint)).json() as any;
    const post=async(action:string,data:any,code=200)=>{
      const r=await app.request(endpoint+'/'+action,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});
      const body:any=await r.json();assert.equal(r.status,code,JSON.stringify([action,body.error,body.problems]));return body;
    };
    const original=await get();
    assert.equal(original.costs.usd_to_thb,34);
    assert.equal(original.costs.lines.find((l:any)=>l.category==='main').usd,.2016);
    assert.equal(original.costs.lines.find((l:any)=>l.category==='layers').usd,.6048);
    await post('approve',{revision:original.revision},409);
    const board=original.board;board.scenes[0].camera='shake';
    const {revision}=await post('save',{board,revision:original.revision});
    await post('approve',{revision:original.revision,confirm:true},409);
    const jobs=await Promise.all(Array.from({length:5},()=>post('approve',{revision,confirm:true})));
    const job_id=jobs[0].job.id;
    assert.equal(new Set(jobs.map(x=>x.job.id)).size,1);
    assert.equal((await query('SELECT * FROM creative_approvals WHERE draft_id=$1',[id])).rowCount,1);
    assert.equal((await removeStudioItems(pool,{draft_ids:[id],job_ids:[],confirm:true})).ok,false);
    assert.equal((await post('cancel',{job_id})).job.status,'CANCELLED');
    delete process.env.PARALLAX_CAPS_JSON;
    await post('resume',{job_id},409);
    process.env.PARALLAX_CAPS_JSON=JSON.stringify({...caps,images:{'1K':.31}});
    await post('resume',{job_id},409);
    process.env.PARALLAX_CAPS_JSON=JSON.stringify(caps);
    assert.equal((await post('resume',{job_id})).job.status,'NEW');
    if(process.env.PARALLAX_FIXTURE_PYTHON){
      const run=(attempt:string)=>{
        const p=spawnSync(process.env.PARALLAX_FIXTURE_PYTHON!,['../lemo-worker/tests/parallax_job_fixture.py',attempt,id],{encoding:'utf8',timeout:120000});
        assert.equal(p.status,0,p.stderr+' '+p.stdout);
        console.log(p.stdout.trim());
      };
      run('first');
      const stalled=await get();
      assert.equal(stalled.job.status,'FAILED');assert.equal(stalled.job.stage,'delivery');
      assert.equal((await post('resume',{job_id})).job.status,'NEW');
      run('redeliver');
      const finished=await get();
      assert.equal(finished.job.status,'READY_TO_POST');assert.equal(finished.job.assets.length,12);
      process.env.MOTION_UI_PASSWORD='local-fixture';
      const {registerUi}=await import('./ui.js');
      const ui=new Hono();
      registerUi(ui,pool,{API_TOKEN:'offline',retryJob:async()=>({ok:false})});
      const list=await ui.request('/app/api/episodes',{headers:{authorization:'Bearer offline'}});
      assert.equal(list.status,200);
      const episodes=(await list.json() as any).episodes;
      assert.ok(episodes.some((e:any)=>e.preview_url==='/app/api/parallax-media/'+job_id+'/video'&&e.thumbnail_url&&e.video_bytes));
      const fix=await post('repair',{revision:finished.revision,asset:'l2',scene_id:'s01'});
      assert.deepEqual(episodes.find((e:any)=>e.preview_url==='/app/api/parallax-media/'+job_id+'/video').costs,finished.costs);
      assert.equal(fix.costs.lines.find((l:any)=>l.phase==='next'&&l.category==='repair').usd,.0336);
      assert.equal(fix.quote.output_images,1);assert.equal(fix.quote.estimated_usd,.3);
      await post('approve',{revision:fix.revision,confirm:true});
      run('repair');
      assert.equal((await get()).job.status,'READY_TO_POST');
      assert.equal((await query("SELECT * FROM publish_log WHERE episode_id IN (SELECT episode_id FROM jobs WHERE id=$1 OR id=$2)",[job_id,(await get()).job.id])).rowCount,0);
    }else{
      await query("UPDATE jobs SET status='FAILED' WHERE id=$1",[job_id]);
      await query("INSERT INTO creative_calls(job_id,call_key,provider,model,category,request_hash,reserved_usd,status) VALUES($1,'example','gemini','test','images','hash',.3,'uncertain')",[job_id]);
      assert.equal((await get()).job.status,'RECONCILIATION');
      await post('resume',{job_id},409);
      await post('repair',{revision,asset:'l2',scene_id:'s01'},409);
      await query("UPDATE jobs SET status='RECONCILIATION' WHERE id=$1",[job_id]);
      await query("UPDATE creative_calls SET status='reconciled',actual_usd=0,call_key=call_key||':refused:'||id::text WHERE job_id=$1",[job_id]);
      assert.equal((await get()).job.status,'FAILED');
      assert.equal((await post('resume',{job_id})).job.status,'NEW');
      await query("UPDATE jobs SET status='RATE_LIMITED',locked_until=now()+interval '2 minutes' WHERE id=$1",[job_id]);
      await post('resume',{job_id},409);
    }
  });

test('Owner records an unknown image outcome as a paid loss and re-quotes without a second POST',
  {skip:!process.env.LEMO_TEST_DATABASE_URL,timeout:60000},async t=>{
    const pool=new pg.Pool({connectionString:process.env.LEMO_TEST_DATABASE_URL,max:3});
    t.after(()=>pool.end());
    const query=pool.query.bind(pool);
    assert.equal((await query('select current_database() as name')).rows[0].name,'lemo_test');
    process.env.PARALLAX_ENABLED='true';
    process.env.PARALLAX_CAPS_JSON=JSON.stringify(caps);
    process.env.PARALLAX_PACKED_VERIFIED='false';
    const row:any=sampleRow();row.creative.parallax.board=makeBoard(row);
    const id=(await query("INSERT INTO drafts(topic,status,draft,storyboard,creative) VALUES($1,'ready',$2,$3,$4) RETURNING id",
      [row.topic,row.draft,row.storyboard,row.creative])).rows[0].id;
    const app=new Hono();
    registerParallax(app,pool,{guard:async(_,n)=>n(),prepare:r=>r.draft,readiness:async()=>'',checkBrain:async()=>{}});
    const endpoint='/app/api/parallax/'+id;
    const get=async()=>await (await app.request(endpoint)).json() as any;
    const post=async(action:string,data:any,code=200)=>{
      const r=await app.request(endpoint+'/'+action,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});
      const body:any=await r.json();assert.equal(r.status,code,JSON.stringify([action,body.error]));return body;
    };
    const first=await get();
    const job_id=(await post('approve',{revision:first.revision,confirm:true})).job.id;
    // As the worker leaves it after response_too_large: the POST finished, its outcome is unknown.
    const call=(await query(`INSERT INTO creative_calls(job_id,call_key,provider,model,category,request_hash,reserved_usd,status,error)
      VALUES($1,'main:s01:abc','gemini','gemini-nano-banana-3','images','hash',.31,'uncertain','ImageProviderError') RETURNING id`,[job_id])).rows[0].id;
    await query("UPDATE jobs SET status='RECONCILIATION',error='main · ImageProviderError · response_too_large' WHERE id=$1",[job_id]);
    const failed=(await query(`INSERT INTO assets(job_id,kind,storage_key,meta) VALUES($1,'px_composite','review/s01/composite-failed.png',
      '{"scene_id":"s01","failed":true}') RETURNING id`,[job_id])).rows[0].id;
    const held=await get();
    assert.deepEqual(held.job.assets,[{scene_id:'s01',kind:'composite',url:endpoint+'/asset/'+failed,failed:true}]);
    assert.equal(held.job.status,'RECONCILIATION');
    assert.deepEqual(held.job.unresolved,[{id:call,item:'main:s01',category:'images',reserved_usd:.31,error:'ImageProviderError'}]);
    await post('resume',{job_id},409);
    await post('settle',{job_id,call_id:call},409);
    await post('settle',{job_id,call_id:randomUUID(),confirm:true},409);
    await query("UPDATE jobs SET status='RUNNING' WHERE id=$1",[job_id]);
    await post('settle',{job_id,call_id:call,confirm:true},409);
    await query("UPDATE jobs SET status='RECONCILIATION' WHERE id=$1",[job_id]);
    const after=await post('settle',{job_id,call_id:call,confirm:true});
    assert.equal(after.job,null);
    assert.equal(after.quote.previous_usd,.31);
    assert.equal(after.quote.reason,'');
    const saved=(await query('SELECT * FROM creative_calls WHERE id=$1',[call])).rows[0];
    assert.equal(saved.status,'reconciled');assert.equal(Number(saved.actual_usd),.31);
    assert.equal(saved.call_key,'main:s01:abc:lost:'+call);
    assert.equal(saved.usage.reconciliation_source,'owner_accepted_loss');
    assert.equal((await query('SELECT status FROM jobs WHERE id=$1',[job_id])).rows[0].status,'CANCELLED');
    await post('settle',{job_id,call_id:call,confirm:true},409);
    const next=await post('approve',{revision:after.revision,confirm:true});
    assert.notEqual(next.job.id,job_id);
    assert.equal((await query('SELECT count(*)::int AS n FROM creative_calls WHERE job_id=$1',[next.job.id])).rows[0].n,0);
  });

test('A short budget states the ceiling and the amount this plan needs',()=>{
  const row:any=sampleRow(),board=makeBoard(row);
  board.settings.max_usd=1;
  const {quote}=quoteFor(row,board,[],'',caps);
  assert.ok(!quote.available);
  assert.ok(quote.required_usd!>1);
  assert.equal(quote.required_usd,quote.estimated_usd);
  assert.equal(quote.reason,'วงเงินไม่พอ · เพดาน $1.00 แต่แผนนี้ต้องใช้ $'+(Math.ceil(quote.required_usd!*100)/100).toFixed(2)+' เพิ่มเพดานหรือลดจำนวนเลเยอร์');
  board.settings.max_usd=Math.ceil(quote.required_usd!);
  const raised=quoteFor(row,board,[],'',caps).quote;
  assert.ok(raised.available);assert.equal(raised.reason,'');
  const paid:Receipt[]=[{category:'images',call_key:'x',status:'complete',actual_usd:'0.5',reserved_usd:'0.5'} as any];
  assert.equal(quoteFor(row,board,paid,'',caps).quote.required_usd,Math.ceil((quote.required_usd!+.5)*1e6-1e-8)/1e6);
});

test('A 12-layer hero never uses native packing and its quote accounts for every new image',()=>{
  const row:any=sampleRow();
  row.parallax.settings.layer_count=12;
  row.creative.parallax.packed=true;
  const board=makeBoard(row),q=quoteFor(row,board,[],'',caps);
  assert.equal(q.quote.output_images,6*13);
  assert.equal(q.plan['pack:s01'],undefined);
  assert.equal(q.plan['layer:s01:l12'].units,1);
  assert.equal(q.quote.items.find(i=>i.category==='layers')?.units,72);
  assert.ok(!q.quote.available); // the fixture budget must still be enforced
});
