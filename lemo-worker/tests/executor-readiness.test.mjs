import assert from 'node:assert/strict';
import {timingSafeEqual} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

// Exercise the Railway Function including its authenticated HTTP handler. Supply
// the two imports locally so these tests never contact Railway or a renderer.
const source=readFileSync(new URL('../sandbox/railway-controller.ts',import.meta.url),'utf8')
  .replace(/^import .+ from .+;$/gm,'');
const controller=stripTypeScriptTypes(source,{mode:'transform'});
const image='sha256:fixture';
const ok={exitCode:0,timedOut:false,truncated:false,stdout:JSON.stringify({image,ready:true}),stderr:''};

function fixture(results,{networkIsolation='ISOLATED',domains=[],daemon=[ok],emptyOutput=ok,probe=[],uploads=[],destroyed=true,withReceipt=false}={}){
  let handle;
  const calls={create:0,destroy:0,inspections:0,renders:0,pings:0,delays:0,logs:[]};
  const writes=[],inputs=[],probes=[],timers=[];
  let clock=Date.now();
  class Clock extends Date{static now(){return clock;}}
  function advance(ms){clock+=ms;for(const timer of timers)if(timer.due<=clock)timer.fn();}
  const bytes=Buffer.from('mock tar');
  const box={networkIsolation,domains,id:'vm-fixture',
    files:{async write(path,spec){inputs.push(JSON.parse(spec));},async stat(){return {size:bytes.length};},async read(){return bytes;}},
    async exec(command,options){
      if(command==='docker info --format "{{.ServerVersion}}"'){
        calls.pings++;
        return daemon.shift();
      }
      if(command==='python3 /opt/lemo/sandbox/railway_job.py render'){
        calls.renders++;
        const result=results.shift();if(result instanceof Error)throw result;
        return result;
      }
      if(command==='test ! -e /tmp/lemo-output.tar')return emptyOutput;
      if(command.startsWith('cd /opt/lemo/sandbox && python3 -c ')){
        probes.push(command);
        const state=probe.shift()??'absent';
        return typeof state==='string'?{...ok,stdout:JSON.stringify({image,state})}:state;
      }
      assert.equal(command,'python3 /opt/lemo/sandbox/railway_job.py ready');
      assert.ok(options.timeoutSec>=55);
      calls.inspections++;
      const result=results.shift();
      assert.ok(result,'unexpected probe');
      return result;
    },
    async destroy(){calls.destroy++;if(!destroyed)throw Error('uncertain');}
  };
  const env={RAILWAY_TOKEN:'fixture',LEMO_SANDBOX_CHECKPOINT:'fixture',LEMO_SANDBOX_IMAGE:image,
    LEMO_EXECUTOR_TOKEN:'fixture',LEMO_TLS_CERT:'fixture',LEMO_TLS_KEY:'fixture'};
  if(withReceipt)env.LEMO_RECEIPT_BUCKET_ORIGIN='https://store.invalid';
  runInNewContext(controller,{
    Sandbox:{async create(_checkpoint,opts){calls.create++;assert.equal(opts.networkIsolation,'ISOLATED');return box;}},
    Bun:{env,serve(opts){if(opts.tls)handle=opts.fetch;},async sleep(){calls.delays++;}},
    Buffer,Response,URL,AbortSignal,timingSafeEqual,Date:Clock,
    setTimeout(fn,ms){timers.push({fn,due:clock+ms});return {unref(){}};},
    fetch:async(url,opts)=>{
      writes.push({url,body:opts.body});
      const status=await (uploads.shift()??200);if(status instanceof Error)throw status;
      return new Response(null,{status});
    },console:{log(){},error(value){calls.logs.push(JSON.parse(value));}}
  });
  const ready=(token='fixture')=>handle(new Request('https://executor.invalid/ready',
    {headers:{authorization:'Bearer '+token}}),{timeout(){}});
  const render=(receipt)=>handle(new Request('https://executor.invalid/render',{method:'POST',
    headers:{authorization:'Bearer fixture'},body:JSON.stringify({html:'fixture',width:1080,height:1920,fps:30,duration:1,receipt})}),
    {timeout(){}});
  const status=id=>handle(new Request('https://executor.invalid/operations/'+id,{headers:{authorization:'Bearer fixture'}}),{timeout(){}});
  return {calls,ready,render,status,writes,inputs,probes,advance};
}

test('a restored daemon may warm up once in the same isolated sandbox',async()=>{
  const first={...ok,exitCode:1};
  const {ready,calls}=fixture([ok],{daemon:[first,ok]});
  assert.deepEqual(await (await ready()).json(),{ready:true,image});
  assert.deepEqual(calls,{create:1,destroy:1,inspections:1,renders:0,pings:2,delays:1,logs:[]});
  const down=fixture([],{daemon:[first,first]});
  const response=await down.ready();
  assert.equal(response.status,503);
  assert.equal((await response.json()).code,'runtime_unavailable');
  assert.equal(down.calls.pings,2);
  assert.equal(down.calls.inspections,0);
});

test('waiting for Docker cannot repeat a submitted render',async()=>{
  const {render,calls}=fixture([{...ok,timedOut:true}],{daemon:[{...ok,exitCode:1},ok]});
  const response=await render();
  assert.equal(response.status,422);
  assert.equal(calls.pings,2);
  assert.equal(calls.renders,1);
  assert.equal(calls.destroy,1);
});

test('hard security failures do not run a second check or report ready',async()=>{
  for(const [result,opts,code] of [
    [ok,{networkIsolation:'PRIVATE'},'sandbox_network_policy'],
    [ok,{domains:['unexpected']},'sandbox_network_policy'],
    [{...ok,stdout:JSON.stringify({ready:true,image:'other'})},{},'renderer_image_mismatch'],
    [{...ok,stderr:'Kernel memory, swap or PID limit does not match the approved quota',exitCode:1},{},'runtime_limits_unverified'],
    [{...ok,stdout:'invalid response'},{},'runtime_probe_failed'],
  ]){
    const {ready,calls}=fixture([result],opts);
    const response=await ready();
    assert.equal(response.status,422);
    assert.deepEqual(await response.json(),{ready:false,code});
    assert.equal(calls.inspections,code==='sandbox_network_policy'?0:1);
    assert.equal(calls.delays,0);
    assert.equal(calls.destroy,1);
    assert.equal(calls.logs[0].code,code);
  }
});

test('auth denial never allocates a sandbox, and a timeout is a failed check',async()=>{
  const {ready,calls}=fixture([{...ok,timedOut:true}]);
  assert.equal((await ready('wrong')).status,401);
  assert.equal(calls.create,0);
  const response=await ready();
  assert.equal(response.status,503);
  assert.equal((await response.json()).code,'runtime_timeout');
  assert.equal(calls.destroy,1);
});

test('record a correlated stop only after entrypoint exit, empty output check and confirmed VM destruction',async()=>{
  const id='12345678-1234-1234-1234-123456789abc',base='https://store.invalid/lemo-receipts/'+id+'/';
  const proof={id,hash:'a'.repeat(64),archive:base+'archive.tar?X-Amz-Signature=fixture',stopped:base+'stopped.json?X-Amz-Signature=fixture'};
  for(const [result,opts,stopped] of [[{...ok,exitCode:1},{},true],[{...ok,timedOut:true},{},false],
    [{...ok,exitCode:1},{destroyed:false},false],[{...ok,exitCode:1},{probe:['running']},false]]){
    const f=fixture([result],{...opts,withReceipt:true});
    assert.equal((await f.render(proof)).status,422);
    assert.equal(f.inputs[0].receipt,undefined);assert.equal(f.writes.length,stopped?1:0);
    if(stopped)assert.deepEqual(JSON.parse(f.writes[0].body),{id,hash:proof.hash,sandbox_id:'vm-fixture',state:'stopped_without_output'});
  }
  const f=fixture([ok],{withReceipt:true});
  assert.equal((await f.render(proof)).status,200);assert.equal(f.writes[0].url,proof.archive);
  assert.equal(f.inputs[0].receipt,undefined);assert.deepEqual(await (await f.status(id)).json(),{state:'unknown'});
  const bad=fixture([],{withReceipt:true});
  assert.equal((await bad.render({...proof,archive:'https://other.invalid/path'})).status,422);assert.equal(bad.calls.create,0);
});

test('authenticated operation lookup observes the original in-flight render without allocating a sandbox',async()=>{
  const id='abcdef01-1234-1234-1234-123456789abc',hash='b'.repeat(64),origin='https://store.invalid/lemo-receipts/'+id+'/';
  let resolve;const completion=new Promise(r=>{resolve=r;});
  const f=fixture([completion],{withReceipt:true});
  const request=f.render({id,hash,archive:origin+'archive.tar?X-Amz-Signature=fixture',stopped:origin+'stopped.json?X-Amz-Signature=fixture'});
  while(!f.calls.renders)await new Promise(r=>setTimeout(r,1));
  assert.deepEqual(await (await f.status(id)).json(),{state:'running',id,hash,sandbox_id:'vm-fixture'});
  assert.deepEqual(await (await f.status('another')).json(),{state:'unknown'});
  assert.equal(f.calls.create,1);resolve(ok);assert.equal((await request).status,200);
});

const callId='45710c1a-7303-4a24-989f-f8bd2f3a8865';
const origin='https://store.invalid/lemo-receipts/'+callId+'/';
const receipt={id:callId,hash:'c'.repeat(64),archive:origin+'archive.tar?X-Amz-Signature=fixture',stopped:origin+'stopped.json?X-Amz-Signature=fixture'};
const settled=()=>new Promise(resolve=>setImmediate(resolve));

test('a timed out or disconnected exec can still deliver a verified archive from the original VM',async()=>{
  for(const result of [{...ok,timedOut:true},new Error('exec transport disconnected')]){
    const f=fixture([result],{withReceipt:true,probe:['complete'],uploads:[503,200]});
    const response=await f.render(receipt);
    assert.equal(response.status,200);assert.equal(await response.text(),'mock tar');
    assert.equal(f.probes.length,1);
    assert.deepEqual(f.writes.map(w=>w.url),[receipt.archive,receipt.archive]);
    assert.equal(f.writes[0].body,f.writes[1].body);
    assert.equal(f.calls.create,1);assert.equal(f.calls.renders,1);assert.equal(f.calls.destroy,1);
  }
});

test('output inherited from a checkpoint cannot be attributed to a new reservation',async()=>{
  const f=fixture([],{withReceipt:true,emptyOutput:{...ok,exitCode:1}});
  assert.equal((await f.render(receipt)).status,422);assert.equal(f.calls.renders,0);
  assert.equal(f.probes.length,0);assert.equal(f.writes.length,0);assert.equal(f.calls.destroy,1);
});

test('after an archive PUT outage, concurrent inspections recover those bytes once without rendering',async()=>{
  let accept;const accepted=new Promise(resolve=>{accept=resolve;});
  const f=fixture([ok],{withReceipt:true,uploads:[503,new Error('lost acknowledgement'),503,accepted]});
  await f.render(receipt); // The remote worker may have disconnected before reading this body.
  assert.equal(f.calls.destroy,0);
  assert.equal(f.calls.logs[0].sandbox_id,'vm-fixture');
  assert.equal((await f.render(receipt)).status,409);
  const reports=await Promise.all([f.status(callId),f.status(callId)]);
  for(const r of reports)assert.equal((await r.json()).reason,'receipt_pending');
  assert.equal(f.writes.length,4);assert.ok(f.writes.every(w=>w.url===receipt.archive&&w.body===f.writes[0].body));
  accept(200);await settled();
  assert.equal(f.calls.destroy,1);assert.equal(f.calls.renders,1);assert.equal(f.calls.create,1);
  assert.deepEqual(await (await f.status(callId)).json(),{state:'unknown'});
});

test('timeout without terminal evidence keeps the original VM through a bounded recovery window',async()=>{
  const f=fixture([{...ok,timedOut:true}],{withReceipt:true,probe:['absent','running','complete']});
  assert.equal((await f.render(receipt)).status,422);
  assert.equal(f.calls.destroy,0);assert.equal(f.writes.length,0);
  await f.status(callId);await settled();
  assert.equal(f.calls.destroy,0);assert.equal(f.writes.length,0);
  f.advance(10001);await f.status(callId);await settled();
  assert.deepEqual(f.writes.map(w=>w.url),[receipt.archive]);assert.equal(f.calls.destroy,1);
  assert.equal(f.calls.create,1);assert.equal(f.calls.renders,1);

  const expired=fixture([{...ok,timedOut:true}],{withReceipt:true,probe:['absent']});
  await expired.render(receipt);expired.advance(5*60000+1);
  assert.deepEqual(await (await expired.status(callId)).json(),{state:'unknown'});
  assert.equal(expired.probes.length,1);assert.equal(expired.writes.length,0);
  assert.equal(expired.calls.destroy,0); // Railway's idle timeout handles the VM.
});

test('a confirmed terminal marker can be persisted after a storage outage without another VM',async()=>{
  const f=fixture([{...ok,exitCode:1}],{withReceipt:true,uploads:[503,503,503,200]});
  assert.equal((await f.render(receipt)).status,422);
  assert.equal(f.calls.destroy,1);
  await f.status(callId);await settled();
  assert.equal(f.writes.length,4);assert.ok(f.writes.every(w=>w.url===receipt.stopped&&w.body===f.writes[0].body));
  assert.equal(f.calls.create,1);assert.equal(f.calls.renders,1);assert.equal(f.calls.destroy,1);
});
