import {z} from 'zod';
import {Effort,checkEffort,drawingDefault,levels} from './lemo-effort.js';
import {DEFAULT_OPENAI_MODEL, createOpenAIModelCatalog,isStoryModel} from './openai-models.js';

export const SceneBrain=z.object({provider:z.enum(['openai','gemini','anthropic']),reasoning:Effort.optional(),model:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/)}).strict();
export const WritingBrain=SceneBrain.extend({provider:z.enum(['openai','anthropic']),reasoning:Effort});
export type SceneBrainT=z.infer<typeof SceneBrain>;
type Entry={models:string[];status:'ready'|'unset'|'unavailable';checked_at:string|null;partial?:boolean};
type Provider=SceneBrainT['provider'];
export const keys={openai:'OPENAI_API_KEY',gemini:'GEMINI_API_KEY',anthropic:'ANTHROPIC_API_KEY'} as const;
export const brainFor=(creative:any,planner?:string):SceneBrainT=>creative?.settings?.scene_brain ?? {provider:'openai',model:planner?.startsWith('gpt-')?planner:DEFAULT_OPENAI_MODEL};

type WorkerKeys=Partial<Record<Provider,boolean>>;
// Classic draws inside motion-api, so its catalog checks motion-api keys and asks
// unknown Gemini families for documented function calling as well as structured output.
export function createSceneCatalog(env=process.env,request:typeof fetch=(url,opts)=>fetch(url,opts),workerKeys?:(refresh:boolean)=>Promise<WorkerKeys>,{classic=false}:{classic?:boolean}={}){
  const openai=createOpenAIModelCatalog({env,request});
  const last=new Map<Provider,Entry>(),pending=new Map<Provider,Promise<Entry>>(),next=new Map<Provider,number>();
  async function supportsGemini(row:any){
    const id=String(row?.name||'').replace(/^models\//,'');
    if(!/^gemini-[a-z0-9.-]{1,110}$/.test(id)||!row.supportedGenerationMethods?.includes('generateContent')
       ||row.outputTokenLimit&&row.outputTokenLimit<32000||/(?:^|-)(?:tts|audio|image|live|embedding|robotics)(?:-|$)/.test(id))return;
    if(/^gemini-(?:2\.5|3(?:\.\d+)?)-(?:flash(?:-lite)?|pro)(?:-preview(?:-\d{2}-\d{2})?|-\d{3})?$/.test(id))return id;
    // Google's Models API lists methods but omits input modalities and JSON Schema support.
    // Verify new families against their individual official model card without forwarding the account key.
    const r=await request('https://aistudio.google.com/docs/models/'+id,{headers:{Accept:'text/markdown'},redirect:'error',signal:AbortSignal.timeout(5000)});
    if(r.status===404)return;
    if(!r.ok)throw Error('Google model card unavailable');
    const card=await r.text(),code=card.match(/Model code[\s\S]{0,180}?`([a-z0-9.-]+)`/i)?.[1];
    if(code===id&&/\*\*Inputs?\*\*[^\n]*\bimages?\b/i.test(card)&&/\*\*Outputs?\*\*[^\n]*\btext\b/i.test(card)
       &&/\[\*\*Structured outputs?\*\*\]\([^)]*\)\s*\{%\s*badge type="supported"/i.test(card)
       &&(!classic||/\[\*\*Function calling\*\*\]\([^)]*\)\s*\{%\s*badge type="supported"/i.test(card)))return id;
  }
  async function list(provider:Provider):Promise<Pick<Entry,'models'|'partial'>>{
    if(provider==='openai'){
      const result=await openai(true);
      if(result.source!=='openai')throw Error('OpenAI model index unavailable');
      return {models:result.ids.filter(isStoryModel)};
    }
    const claude=provider==='anthropic',key=env[keys[provider]]!;
    const url=new URL(claude?'https://api.anthropic.com/v1/models':'https://generativelanguage.googleapis.com/v1beta/models');
    url.searchParams.set(claude?'limit':'pageSize','100');
    const seen=new Set<string>(),ids=new Set<string>();
    let partial=false;
    while(true){
      const headers:Record<string,string>=claude?{'x-api-key':key,'anthropic-version':'2023-06-01'}:{'x-goog-api-key':key};
      const r=await request(url,{headers,redirect:'error',signal:AbortSignal.timeout(8000)});
      if(!r.ok)throw Error('Model index unavailable');
      const data=await r.json(),rows=claude?data.data:data.models;
      if(!Array.isArray(rows))throw Error('Invalid model index');
      for(const row of rows){
        if(claude){
          const id=row.id,cap=row.capabilities||{};
          // When capabilities are absent use documented structured-output families only.
          const documented=/^claude-(?:sonnet|opus|haiku)-4-(?:5|6)(?:-[0-9]{8})?$/.test(id);
          if(typeof id==='string'&&/^claude-[a-z0-9-]+$/.test(id)&&(cap.image_input?.supported??documented)
             && (cap.structured_outputs?.supported??documented))ids.add(id);
        }
      }
      if(!claude){
        for(let i=0;i<rows.length;i+=4){
          const batch=await Promise.allSettled(rows.slice(i,i+4).map(supportsGemini));
          for(const card of batch){
            if(card.status==='rejected')partial=true;
            else if(card.value)ids.add(card.value);
          }
        }
      }
      const token=claude?(data.has_more?data.last_id:null):data.nextPageToken;
      if(!token){if(claude&&data.has_more)throw Error('Invalid cursor');break;}
      if(seen.has(token)||seen.size>=100)throw Error('Invalid model pagination');
      seen.add(token);url.searchParams.set(claude?'after_id':'pageToken',token);
    }
    if(partial&&!ids.size)throw Error('Google model cards unavailable');
    return {models:[...ids],...(partial?{partial:true}:{})};
  }
  async function read(provider:Provider,refresh=false,writing=false):Promise<Entry>{
    if(!env[keys[provider]])return {models:[],status:'unset',checked_at:null};
    if(workerKeys&&!writing){
      const available=await workerKeys(refresh);
      if(available[provider]===false)return {status:'unset',models:[],checked_at:null};
      if(available[provider]!==true)return {status:'unavailable',models:last.get(provider)?.models??[],checked_at:last.get(provider)?.checked_at??null};
    }
    if(!refresh&&Date.now()<(next.get(provider)??0))return last.get(provider)!;
    if(!pending.has(provider))pending.set(provider,(async()=>{
      let entry:Entry;
      try{entry={...await list(provider),status:'ready',checked_at:new Date().toISOString()};}
      catch{entry={models:last.get(provider)?.models??[],checked_at:last.get(provider)?.checked_at??null,status:'unavailable'};}
      last.set(provider,entry);next.set(provider,Date.now()+(entry.status==='ready'?300000:15000));return entry;
    })().finally(()=>pending.delete(provider)));
    return pending.get(provider)!;
  }
  return {read,async options(provider:Provider,refresh=false){
    const entry=await read(provider,refresh);
    const planner=provider==='gemini'&&!classic?null:entry.status==='ready'?entry:await read(provider,refresh,true);
    const options=(ids:string[],workflow:'drawing'|'writing')=>Object.fromEntries(ids
      .map(id=>[id,levels(provider,id,workflow,classic?'classic':'lemo')] as const).filter(([,values])=>values.length));
    return {...entry,levels:options(entry.models,'drawing'),
      drawing_defaults:Object.fromEntries(entry.models.map(id=>[id,drawingDefault(provider,id)])),
      writing:{status:planner?.status||'unset',levels:options(planner?.models||[],'writing')}};
  },async verifyWriting(brain:z.infer<typeof WritingBrain>){
    checkEffort(brain,'writing');
    const entry=await read(brain.provider,false,true);
    if(entry.status!=='ready'||!entry.models.includes(brain.model))throw Error('สมองเขียนบท · ยังยืนยันสิทธิ์ใช้ '+brain.model+' ไม่ได้ กรุณาเลือกใหม่');
  },async verifyClassic(brain:Required<SceneBrainT>,workflow:'writing'|'drawing'){
    checkEffort(brain,workflow,'classic');
    const entry=await read(brain.provider,false,true);
    const title=workflow==='writing'?'สมองเขียนบท':'สมองวาดฉาก';
    if(entry.status==='unset')throw Error(title+' · ยังไม่ได้ตั้งค่า '+keys[brain.provider]+' บน motion-api จึงใช้ผู้ให้บริการนี้ไม่ได้');
    if(entry.status!=='ready'||!entry.models.includes(brain.model))throw Error(title+' · ยังยืนยันสิทธิ์ใช้ '+brain.model+' ไม่ได้ กรุณาอัปเดตรายชื่อโมเดลแล้วเลือกใหม่');
  },async verify(brain:SceneBrainT){
    if(brain.reasoning!==undefined)checkEffort(brain,'drawing');
    const entry=await read(brain.provider);
    if(entry.status!=='ready'||!entry.models.includes(brain.model))throw Error(entry.status==='unset'?'สมองเขียนฉากยังไม่ได้ตั้งค่า':'ยังยืนยันโมเดลเขียนฉากนี้กับผู้ให้บริการไม่ได้ กรุณาอัปเดตโมเดลและตรวจใบราคาอีกครั้ง');
  }};
}
let health:WorkerKeys={},healthUntil=0,checkingHealth:Promise<WorkerKeys>|undefined;
function workerAvailability(refresh:boolean){
  if(!refresh&&Date.now()<healthUntil)return Promise.resolve(health);
  if(!checkingHealth)checkingHealth=(async()=>{
    try{
      const url=process.env.LEMO_WORKER_HEALTH_URL||'http://lemo-worker.railway.internal:8080/health';
      const r=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(4000)});
      const data=r.ok?await r.json():null;
      health=data?.service==='lemo-worker'?data.scene_provider_keys||{}:{};
    }catch{health={};}
    healthUntil=Date.now()+15000;return health;
  })().finally(()=>{checkingHealth=undefined;});
  return checkingHealth;
}
export const sceneCatalog=createSceneCatalog(process.env,(url,opts)=>fetch(url,opts),workerAvailability);
export const classicCatalog=createSceneCatalog(process.env,(url,opts)=>fetch(url,opts),undefined,{classic:true});
export function plannerProvider(env:NodeJS.ProcessEnv){
  return (env.MOTION_LLM_PROVIDER || (env.OPENAI_API_KEY?'openai':'anthropic')).toLowerCase()==='openai'?'openai':'anthropic';
}
