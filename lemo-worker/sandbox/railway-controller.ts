// Deploy as a private Railway Function. No public domain, database or provider keys.
import {Sandbox} from 'railway@3.16.0';
import {timingSafeEqual} from 'node:crypto';
const env=Bun.env,MAX_OUTPUT=96*1024*1024;
const OUTPUT='/tmp/lemo-output.tar', RETENTION_MS=5*60*1000;
let busy=false;
type Receipt={id:string;hash:string;archive:string;stopped:string};
let active:{id:string;hash:string;sandbox_id:string}|undefined;
type Pending={receipt:Receipt;box:Sandbox;until:number;nextCheck:number;archive?:Uint8Array;stopped?:string;checking?:Promise<void>};
const pending=new Map<string,Pending>();
function receiptFor(raw:unknown):Receipt|undefined{
  if(!raw)return;
  const r=raw as Receipt;
  if(!/^[a-f0-9-]{36}$/.test(r.id)||!/^[a-f0-9]{64}$/.test(r.hash)||!env.LEMO_RECEIPT_BUCKET_ORIGIN)throw Error('Invalid receipt configuration');
  for(const [name,link] of [['archive.tar',r.archive],['stopped.json',r.stopped]]){
    const url=new URL(link);
    if(url.protocol!=='https:'||url.origin!==env.LEMO_RECEIPT_BUCKET_ORIGIN||url.username||url.password
      ||!url.pathname.endsWith('/lemo-receipts/'+r.id+'/'+name)||!url.searchParams.has('X-Amz-Signature'))throw Error('Invalid receipt destination');
  }
  return r;
}
async function record(url:string,data:BodyInit){
  // Each retry writes precisely the same bytes to the same reservation object.
  for(let attempt=0;attempt<3;attempt++){
    try{
      const res=await fetch(url,{method:'PUT',body:data,redirect:'error',signal:AbortSignal.timeout(8000)});
      if(res.ok)return;
      if(res.status!==408&&res.status!==429&&res.status<500)break;
    }catch{/* A lost acknowledgement can safely repeat this PUT. */}
    if(attempt<2)await Bun.sleep(300*(attempt+1));
  }
  throw Error('Receipt storage unavailable');
}
async function readArchive(box:Sandbox){
  const info=await box.files.stat(OUTPUT);
  if(info.isDir||info.size>MAX_OUTPUT||info.size<=0)throw Error('Invalid renderer output size');
  const bytes=await box.files.read(OUTPUT,{format:'bytes',length:MAX_OUTPUT+1});
  if(bytes.length!==info.size)throw Error('Incomplete renderer output');
  return bytes;
}
// The fixed entrypoint writes its tar only after the renderer has validated it.
// An SDK timeout can race that write. Inspect the original VM, after that exact
// entrypoint has exited, and revalidate the completed tar with its pinned code.
const inspectOutput=`cd /opt/lemo/sandbox && python3 -c 'import json
from executor import validate_archive
from pathlib import Path
image=Path("/opt/lemo/image-id.txt").read_text().strip()
def producer_running():
    for path in Path("/proc").glob("[0-9]*/cmdline"):
        try: args=path.read_bytes().split(b"\\x00")
        except (FileNotFoundError,ProcessLookupError): continue
        if args[1:3]==[b"/opt/lemo/sandbox/railway_job.py",b"render"]: return True
    return False
p=Path("/tmp/lemo-output.tar")
state="running"
if not producer_running():
    state="absent"
    if p.exists():
        if not p.is_file() or not 0<p.stat().st_size<=100663296: raise ValueError("invalid output size")
        validate_archive(p.read_bytes())
        state="complete"
print(json.dumps({"image":image,"state":state}))'`;
async function inspectArchive(box:Sandbox){
  const result=await box.exec(inspectOutput,{timeoutSec:15,maxOutputBytes:1024});
  if(result.exitCode!==0||result.truncated||result.timedOut)throw Error('Cannot verify original renderer output');
  const proof=JSON.parse(result.stdout);
  if(proof.image!==env.LEMO_SANDBOX_IMAGE)throw Error('Renderer image differs from approved image');
  return proof.state as string;
}
async function destroy(box:Sandbox){
  try{await box.destroy();return true;}catch(error:any){
    console.error(JSON.stringify({event:'sandbox_cleanup_pending',id:box.id,type:error.name}));return false;
  }
}
function remember(receipt:Receipt,box:Sandbox,archive?:Uint8Array,stopped?:string){
  const entry:Pending={receipt,box,archive,stopped,until:Date.now()+RETENTION_MS,nextCheck:0};
  pending.set(receipt.id,entry);
  // The VM also has a five-minute provider idle timeout, including across a
  // Function restart. Keep the correlation in Railway logs for operators.
  console.error(JSON.stringify({event:'render_receipt_pending',id:receipt.id,hash:receipt.hash,sandbox_id:box.id,until:entry.until}));
  setTimeout(()=>{if(pending.get(receipt.id)===entry)pending.delete(receipt.id);},RETENTION_MS).unref();
}
async function recoverPending(entry:Pending){
  if(entry.stopped){await record(entry.receipt.stopped,entry.stopped);}
  else{
    if(!entry.archive){
      if(await inspectArchive(entry.box)!=='complete')return;
      entry.archive=await readArchive(entry.box);
    }
    await record(entry.receipt.archive,entry.archive);
    await destroy(entry.box);
  }
  pending.delete(entry.receipt.id);
}
const configured=()=>Boolean(env.RAILWAY_TOKEN&&env.LEMO_SANDBOX_CHECKPOINT&&env.LEMO_SANDBOX_IMAGE&&env.LEMO_EXECUTOR_TOKEN&&env.LEMO_TLS_CERT&&env.LEMO_TLS_KEY);
function authorized(req:Request){
  const supplied=Buffer.from(req.headers.get('authorization')||''),expected=Buffer.from('Bearer '+(env.LEMO_EXECUTOR_TOKEN||''));
  return Boolean(env.LEMO_EXECUTOR_TOKEN)&&supplied.length===expected.length&&timingSafeEqual(supplied,expected);
}
class ReadinessFailure extends Error {
  constructor(readonly code:string,readonly status=422){super(code);}
}
async function waitForDocker(box:Sandbox){
  // The checkpoint preserves files, not a running daemon. Both ready and render
  // boot a fresh VM. Wait here before running the pinned security verifier.
  const ping=()=>box.exec('docker info --format "{{.ServerVersion}}"',{timeoutSec:8,maxOutputBytes:1024});
  let result=await ping();
  if(result.exitCode!==0||result.timedOut){
    await Bun.sleep(2000);
    result=await ping();
  }
  if(result.exitCode!==0||result.timedOut)throw new ReadinessFailure('runtime_unavailable',503);
}
async function inspectRuntime(box:Sandbox){
  // The pinned verifier can spend 10s inspecting Docker, 25s starting the
  // probe, 10s inspecting its cgroup and 10s cleaning up.
  const result=await box.exec('python3 /opt/lemo/sandbox/railway_job.py ready',{timeoutSec:65,maxOutputBytes:16000});
  if(result.timedOut)throw new ReadinessFailure('runtime_timeout',503);
  if(result.truncated)throw new ReadinessFailure('runtime_probe_failed');
  if(result.exitCode!==0){
    if(result.stderr.trimEnd().endsWith('Docker runtime cannot be inspected'))throw new ReadinessFailure('runtime_unavailable',503);
    if(/cgroup|Kernel (CPU|memory)|[qQ]uota/.test(result.stderr))throw new ReadinessFailure('runtime_limits_unverified');
    throw new ReadinessFailure('runtime_probe_failed');
  }
  const metadata=JSON.parse(result.stdout);
  if(metadata?.ready!==true)throw new ReadinessFailure('runtime_probe_failed');
  return metadata;
}
async function sandboxOperation(mode:'ready'|'render',spec?:unknown,receipt?:Receipt){
  if(busy)throw Error('Renderer busy');
  busy=true;let box:Sandbox|undefined,submitted=false,exited=false,confirmedEmpty=false,retained=false;
  let imageMismatch=false;
  try{
    box=await Sandbox.create(env.LEMO_SANDBOX_CHECKPOINT!,{
      token:env.RAILWAY_TOKEN!,authType:'project-token',environmentId:env.RAILWAY_ENVIRONMENT_ID!,
      resources:{cpu:2,memoryGB:4},networkIsolation:'ISOLATED',idleTimeoutMinutes:5,env:{},
    });
    if(box.networkIsolation!=='ISOLATED'||box.domains.length)throw new ReadinessFailure('sandbox_network_policy');
    if(receipt){
      active={id:receipt.id,hash:receipt.hash,sandbox_id:box.id};
      console.log(JSON.stringify({event:'render_sandbox',...active}));
    }
    await waitForDocker(box);
    if(mode==='ready'){
      const metadata=await inspectRuntime(box);
      if(metadata.image!==env.LEMO_SANDBOX_IMAGE)throw new ReadinessFailure('renderer_image_mismatch');
      return {metadata};
    }
    if(receipt){
      const empty=await box.exec('test ! -e /tmp/lemo-output.tar',{timeoutSec:10,maxOutputBytes:128});
      if(empty.exitCode!==0||empty.timedOut||empty.truncated)throw Error('Cannot confirm an empty output path for this reservation');
    }
    await box.files.write('/tmp/lemo-input.json',JSON.stringify(spec),{mode:0o600});
    submitted=true;
    const result=await box.exec('python3 /opt/lemo/sandbox/railway_job.py render',{timeoutSec:330,maxOutputBytes:16000});
    exited=Number.isInteger(result.exitCode)&&!result.timedOut&&!result.truncated;
    if(result.exitCode!==0||result.timedOut||result.truncated){
      throw Error('Sandbox '+mode+' failed: '+result.stderr.slice(-1200));
    }
    const metadata=JSON.parse(result.stdout);
    if(metadata.image!==env.LEMO_SANDBOX_IMAGE){imageMismatch=true;throw Error('Renderer image differs from approved image');}
    const archive=await readArchive(box);
    if(receipt)try{await record(receipt.archive,archive);}catch{retained=true;remember(receipt,box,archive);}
    return {metadata,archive};
  }catch(error:any){
    if(receipt&&box&&submitted&&!imageMismatch){
      let archive:Uint8Array|undefined;
      try{
        const state=await inspectArchive(box);
        confirmedEmpty=exited&&state==='absent';
        if(state==='complete')archive=await readArchive(box);
      }catch{/* Missing, changing or unreadable output is not proof of absence. */}
      if(archive){
        try{await record(receipt.archive,archive);}catch{retained=true;remember(receipt,box,archive);}
        return {metadata:{image:env.LEMO_SANDBOX_IMAGE},archive};
      }
      if(!confirmedEmpty){retained=true;remember(receipt,box);}
    }
    if(mode==='render'||error instanceof ReadinessFailure)throw error;
    if(error?.name==='RailwayAuthError')throw new ReadinessFailure('sandbox_authorization');
    if(['RailwayConnectionError','SandboxTimeoutError','ExecNotStartedError','ExecInterruptedError'].includes(error?.name)){
      throw new ReadinessFailure('sandbox_unavailable',503);
    }
    throw new ReadinessFailure(box?'runtime_probe_failed':'checkpoint_restore_failed');
  }finally{
    if(box&&!retained){
      const destroyed=await destroy(box);
      if(receipt&&destroyed&&confirmedEmpty){
        const stopped=JSON.stringify({id:receipt.id,hash:receipt.hash,sandbox_id:box.id,state:'stopped_without_output'});
        try{await record(receipt.stopped,stopped);}catch{remember(receipt,box,undefined,stopped);}
      }
    }
    active=undefined;
    busy=false;
  }
}
async function handle(req:Request){
  if(!authorized(req))return Response.json({error:'Unauthorized',code:'executor_auth'},{status:401});
  if(!configured())return Response.json({error:'Executor not configured',code:'executor_config'},{status:503});
  const path=new URL(req.url).pathname;
  if(req.method==='GET'&&path.startsWith('/operations/')){
    const id=path.slice('/operations/'.length);
    if(active?.id===id)return Response.json({state:'running',...active});
    const entry=pending.get(id);
    if(!entry||Date.now()>=entry.until)return Response.json({state:'unknown'});
    // This lookup can deliver the original bytes. It never creates a sandbox
    // or dispatches a rendering process. Concurrent lookups share the attempt.
    if(!entry.checking&&Date.now()>=entry.nextCheck){
      entry.nextCheck=Date.now()+10000;
      entry.checking=recoverPending(entry).catch(()=>{}).finally(()=>{entry.checking=undefined;});
    }
    // Storage can outlive a client GET timeout. Subsequent inspections look up
    // the same receipt key, including after the Function has restarted.
    return Response.json({state:'unknown',id,hash:entry.receipt.hash,sandbox_id:entry.box.id,reason:'receipt_pending'});
  }
  if(busy)return Response.json({error:'Renderer busy; retain job checkpoint',code:'executor_busy'},{status:409});
  if(pending.size>=2)return Response.json({error:'Recovering existing renderer output',code:'executor_busy'},{status:409});
  try{
    if(req.method==='GET'&&path==='/ready'){
      const ready=(await sandboxOperation('ready')).metadata;
      return Response.json(env.LEMO_RECEIPT_BUCKET_ORIGIN?{...ready,render_receipts:1}:ready);
    }
    if(req.method!=='POST'||path!=='/render')return Response.json({error:'Not found'},{status:404});
    const raw=await req.text();if(Buffer.byteLength(raw)>800000)return Response.json({error:'Input too large'},{status:413});
    const spec=JSON.parse(raw);
    if(typeof spec.html!=='string'||spec.html.length>600000||![360,540,1080].includes(spec.width)||spec.height!==spec.width*16/9||spec.fps!==30||!Number.isFinite(spec.duration)||spec.duration<=0||spec.duration>40)return Response.json({error:'Invalid render specification'},{status:422});
    const receipt=receiptFor(spec.receipt);delete spec.receipt;
    if(receipt&&pending.has(receipt.id))return Response.json({error:'Original renderer output pending',code:'executor_busy'},{status:409});
    const result=await sandboxOperation('render',spec,receipt);
    console.log(JSON.stringify({event:'render_complete',seconds:result.metadata.wall_seconds,bytes:result.archive!.length,image:result.metadata.image}));
    return new Response(result.archive!,{headers:{'content-type':'application/x-tar'}});
  }catch(error:any){
    if(path==='/ready' && error instanceof ReadinessFailure){
      console.error(JSON.stringify({event:'executor_readiness_failed',code:error.code,status:error.status}));
      return Response.json({ready:false,code:error.code},{status:error.status});
    }
    console.error(JSON.stringify({event:'render_error',type:error.name}));
    return Response.json({error:String(error.message).slice(0,1600)},{status:422});
  }
}
// The plaintext listener exposes health only, for Railway's healthcheck.
Bun.serve({port:Number(env.PORT||8080),hostname:'::',fetch:req=>new URL(req.url).pathname==='/health'?Response.json({service:'lemo-render-executor',configured:configured(),busy}):new Response('Not found',{status:404})});
if(env.LEMO_TLS_CERT&&env.LEMO_TLS_KEY)Bun.serve({port:8443,hostname:'::',tls:{cert:env.LEMO_TLS_CERT,key:env.LEMO_TLS_KEY},idleTimeout:255,maxRequestBodySize:800000,fetch:(req,server)=>{server.timeout(req,0);return handle(req);}});
