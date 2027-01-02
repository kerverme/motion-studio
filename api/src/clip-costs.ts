// Owner-facing reporting only. No amount in this module grants authorization,
// changes ledger reservations, invokes a provider, or enters a publish payload.
import type pg from 'pg';
import {IMAGE_USD, IMAGE_MODEL} from './parallax-quote.js';

export const THB_PER_USD=34;
type Basis='actual'|'estimate'|'unknown';
type Phase='recorded'|'next';
type Line={category:string;model:string;phase:Phase;basis:Basis;usd:number|null;units:number;unit:string;note:string};
type Usage=Record<string,any>;
type Call={category:string;model:string;call_key:string;status:string;actual_usd:string|number|null;usage?:Usage|null;duration?:number|null;chars?:number|null};
const amount=(v:unknown):number|null=>{
  if(typeof v!=='number'&&!(typeof v==='string'&&/^\d+(\.\d+)?$/.test(v)))return null;
  const n=Number(v);
  return Number.isFinite(n)&&n>=0?n:null;
};
const round=(n:number)=>Math.round(n*1e9)/1e9;
const n=(v:unknown)=>amount(v)??0;
// Display snapshot, standard short context per million tokens. Public rate
// cards and assumptions are documented in docs/parallax/COSTS.md.
const rates:Record<string,[number,number,number,number?]>={
  'gpt-6.3-astra':[8,40,.4,10],'gpt-6.2-astra':[8,40,.4,10],
  'gpt-6-astra':[10,50,1,12.5],'gpt-6.1-sol':[2,10,.1,2.5],
  'gpt-6.2-sol':[2,10,.1,2.5],'gpt-6.1-terra':[1,5,.05,1.25],
  'gpt-6-luna':[.1,.5,.01,.125],'gpt-5.5':[5,30,.5],
  'claude-opus-5-5':[4,20,.2,5],'claude-opus-5':[5,25,.5,6.25],
  'claude-opus-4-8':[5,25,.5,6.25],'claude-opus-4-7':[5,25,.5,6.25],
  'claude-opus-4-6':[5,25,.5,6.25],'claude-opus-4-5':[5,25,.5,6.25],
  'claude-sonnet-5':[2,10,.2,2.5],'claude-sonnet-4-6':[3,15,.3,3.75],
  'claude-sonnet-4-5':[3,15,.3,3.75],'claude-haiku-4-5':[1,5,.1,1.25],
  'gemini-3.1-pro-preview':[2,12,.2],'gemini-3-flash-preview':[.5,3,.05],
  // Anthropic list prices checked on platform.claude.com/docs/en/about-claude/pricing (2026-12-17).
  // Cache writes use the standard 1.25x five-minute rate like the other Claude rows.
  'claude-sonnet-5-5':[2,10,.1,2.5],'claude-fable-5-2':[8,40,.2,10],'claude-fable-5-1':[10,50,.25,12.5],
  // Same page, checked 2026-12-23.
  'claude-opus-5-6':[4,20,.2,5],'claude-sonnet-5-6':[2,10,.1,2.5]
};
// Rates that depend on the size of each request. Planner usage is summed over many
// requests, so these are only applied per request (see turnCost) and never to totals.
const tiers:Record<string,{limit:number;low:[number,number,number,number?];high:[number,number,number,number?]}>={
  'claude-haiku-5-5':{limit:100_000,low:[.1,.5,.01,.125],high:[.5,2.5,.05,.625]},
};
// Display only: the owner-facing price card for a model, per million tokens.
export function modelPricing(model:string){
  const rate=rates[model],tier=tiers[model];
  if(tier)return {input:tier.low[0],output:tier.low[1],cache_read:tier.low[2],cache_write:tier.low[3]??null,above_tokens:tier.limit,above:{input:tier.high[0],output:tier.high[1],cache_read:tier.high[2]}};
  if(!rate)return null;
  return {input:rate[0],output:rate[1],cache_read:rate[2],cache_write:rate[3]??null,
    ...(model==='gemini-3.1-pro-preview'?{above_tokens:200_000,above:{input:4,output:18,cache_read:.4}}:{})};
}
// The dearest rates a single request to this model can be billed at: every input token at the
// higher of the input and cache-write rates, long-request tiers included. Used to reserve a
// request's maximum cost before it is sent (planner-spend.ts). Null when the model has no rate.
export function reserveRates(model:string):{input:number;output:number}|null{
  const tier=tiers[model];
  const rows:[number,number,number,number?][]=tier?[tier.low,tier.high]:rates[model]?[rates[model]]:[];
  if(model==='gemini-3.1-pro-preview'&&rows.length)rows.push([4,18,.4]);
  if(!rows.length)return null;
  return {input:Math.max(...rows.map(r=>Math.max(r[0],r[3]??0))),output:Math.max(...rows.map(r=>r[1]))};
}
// What a finished request cost at most at those rates. The Lemo worker counts the same way (request_cost in lemo-worker/lemo_worker/coding.py).
export function reservedCost(rates:{input:number;output:number},u:Usage){
  // An hour in Claude's memory costs twice the plain price of input. The rate has 1.25 times that price: five minutes.
  return ((n(u.input_tokens)+n(u.cache_read_input_tokens)+n(u.cache_creation_input_tokens)+.6*n(u.cache_creation?.ephemeral_1h_input_tokens)+n(u.promptTokenCount))*rates.input
    +(n(u.output_tokens)+n(u.candidatesTokenCount)+n(u.thoughtsTokenCount))*rates.output)/1e6;
}
// USD estimate for one planner request from its uncached/cached/written input and output.
export function turnCost(model:string,u:{input_tokens:number;output_tokens:number;cache_read_input_tokens:number;cache_creation_input_tokens:number}){
  const prompt=n(u.input_tokens)+n(u.cache_read_input_tokens)+n(u.cache_creation_input_tokens);
  const tier=tiers[model];
  const rate=tier?(prompt>tier.limit?tier.high:tier.low):model==='gemini-3.1-pro-preview'&&prompt>200_000?[4,18,.4] as [number,number,number]:rates[model];
  if(!Array.isArray(rate)||(n(u.cache_creation_input_tokens)>0&&rate[3]==null))return null;
  return (n(u.input_tokens)*rate[0]+n(u.output_tokens)*rate[1]+n(u.cache_read_input_tokens)*rate[2]+n(u.cache_creation_input_tokens)*(rate[3]??0))/1e6;
}
function tokens(model:string,u:Usage,planner=false){
  const gemini=u.promptTokenCount!=null;
  const cached=n(u.cache_read_input_tokens??u.input_tokens_details?.cached_tokens??u.cachedContentTokenCount);
  // Studio stores uncached input separately. Raw Responses/Gemini receipts include cached input.
  const raw=amount(u.input_tokens??u.promptTokenCount);
  const input=(raw??0)-(!planner&&(model.startsWith('gpt-')||gemini)?cached:0);
  const output=amount(u.output_tokens??u.candidatesTokenCount);
  const out=(output??0)+(gemini?n(u.thoughtsTokenCount):0);
  const write=n(u.cache_creation_input_tokens),hour=n(u.cache_creation?.ephemeral_1h_input_tokens);
  const rate=model==='gemini-3.1-pro-preview'&&n(raw)>200000?[4,18,.4]:rates[model];
  const total=input+cached+write+out;
  const value=Array.isArray(rate)&&raw!=null&&output!=null&&total>0&&input>=0&&(!write||rate[3]!=null)?
    (input*rate[0]+out*rate[1]+cached*rate[2]+(write-hour)*(rate[3]??0)+hour*2*rate[0])/1e6:null; // kept for five minutes, or for an hour
  return {value,total:Math.max(0,total)};
}
function illustrationRate(resolution:string){
  return resolution==='1K'||resolution==='2K'?IMAGE_USD[resolution]:null;
}
export function audioRate(category:string,model:string){
  if(category==='narration'&&['eleven_v4','eleven_v3','eleven_multilingual_v2'].includes(model))return .08/1000;
  if(['ambience','sfx'].includes(category)&&['eleven_text_to_sound_v2','eleven_text_to_sound_v3'].includes(model))return .12/60;
  if(category==='music'&&model==='music_v1')return .15/60;
  return null;
}
function report(){
  const map=new Map<string,Line>();
  function add(category:string,model:string,units:number,unit:string,value:number|null,
    note='',phase:Phase='recorded',verified=false){
    const usd=amount(value);
    const basis:Basis=usd==null?'unknown':verified?'actual':'estimate';
    const key=JSON.stringify([category,model,unit,basis,phase,note]);
    const old=map.get(key);
    map.set(key,{category,model,units:round(n(units)+n(old?.units)),unit,phase,basis,note,
      usd:usd==null?null:round(usd+n(old?.usd))});
  }
  function planning(model:string,u:Usage={},classic=false){
    if(Array.isArray(u?.stages)&&u.stages.length){stagedPlanning(u);return;}
    const draw=u?.drawing_usage;
    if(classic&&draw){
      const split=tokens(model,draw,true);
      add('drawing',model,split.total,'โทเค็น',split.value);
      u={...u};
      for(const k of ['input_tokens','output_tokens','cache_read_input_tokens','cache_creation_input_tokens'])
        u[k]=Math.max(0,n(u[k])-n(draw[k]));
    }
    const t=tokens(model,u||{},true);
    add(classic&&!draw?'classic':'planning',model,t.total,'โทเค็น',t.value,
      classic&&!draw?'เก็บโทเค็นบทและโค้ดรวมกัน':'');
    if(n(u?.web_searches))add('search','OpenAI Web Search',n(u.web_searches),'ครั้ง',n(u.web_searches)*.01);
    if(n(u?.firecrawl_calls))add('search','Firecrawl',n(u.firecrawl_calls),'ครั้ง',null,'คิดตามแพ็กเกจ');
  }
  // Drafts with per-stage records price each stage with its own provider and model.
  // Planner tokens have no provider invoice here, so they stay estimates; promotional
  // credits (for example Claude Max) are never deducted without verified evidence.
  function stagedPlanning(u:Usage){
    for(const s of u.stages){
      const tokens=n(s.input_tokens)+n(s.output_tokens)+n(s.cache_read_input_tokens)+n(s.cache_creation_input_tokens);
      const priced=s.unpriced_turns===0&&amount(s.usd_estimate)!=null;
      const label=[s.provider==='anthropic'?'Claude':s.provider==='gemini'?'Gemini':'OpenAI',s.reasoning?'reasoning '+s.reasoning:'',
        s.provider==='anthropic'?'ราคามาตรฐาน ไม่หักเครดิตโปรโมชัน':''].filter(Boolean).join(' · ');
      add(s.stage,s.model,tokens,'โทเค็น',priced?n(s.usd_estimate):null,priced?label:'ยังไม่มีราคาอ้างอิงของโมเดลนี้ · '+label);
    }
    if(n(u?.web_searches))add('search','OpenAI Web Search',n(u.web_searches),'ครั้ง',n(u.web_searches)*.01);
    if(n(u?.firecrawl_calls))add('search','Firecrawl',n(u.firecrawl_calls),'ครั้ง',null,'คิดตามแพ็กเกจ');
  }
  function recorded(calls:Call[],context:any={}){
    for(const c of calls){
      const u=c.usage||{},key=c.call_key.split(':')[0];
      const category=c.category==='images'?({main:'main',reference:'references',pack:'layers',layer:'layers'} as Record<string,string>)[key]||'images':
        c.category==='sfx'&&key==='ambience'?'ambience':c.category;
      // The ledger frees a request that the provider refused. No invoice confirms that zero.
      const refused=c.call_key.includes(':refused:');
      const actual=amount(c.actual_usd),verified=actual!=null&&!refused;
      let units=1,unit='ครั้ง',estimate:number|null=null,note='';
      if(category==='compute'&&n(u.wall_seconds)>0){units=n(u.wall_seconds);unit='วินาที';}
      const complete=['complete','reconciled'].includes(c.status);
      if(category==='coding'||category==='painting'){
        const token=tokens(c.model,u);
        if(token.total){units=token.total;unit='โทเค็น';}
        estimate=token.value;
      }else if(c.category==='images'){
        const rate=illustrationRate(u.resolution);
        if(n(u.outputs)>0){units=n(u.outputs);unit='ภาพ';}
        if(rate&&c.model===IMAGE_MODEL&&n(u.outputs)>0){
          estimate=units*rate+(1.5*n(u.total_input_tokens)+7.5*n(u.total_thought_tokens))/1e6;
          note=u.resolution+' · '+(u.total_input_tokens==null?'เฉพาะภาพออก':'รวมโทเค็นที่รายงาน');
        }
      }else if(['narration','music','sfx','ambience'].includes(category)){
        const voice=category==='narration';
        let count=amount(u.units)??(voice?amount(c.chars):amount(c.duration));
        if(category==='music'&&count==null&&['classic','lemo'].includes(context.engine)&&n(context.voice_seconds)>0){
          count=n(context.voice_seconds)+1.8;
          note='อิงความยาวเสียงพากย์และช่วงท้ายคลิป';
        }
        // Legacy TTS metadata reports credit units, which can differ from text characters.
        // Only use the original script when every segment has a corresponding new request.
        if(voice&&count==null&&context.segments>0&&context.chars>0&&!calls.some(x=>x.chars!=null)&&
          calls.filter(x=>x.category==='narration'&&x.status==='complete'&&x.usage?.units==null&&x.actual_usd==null&&x.model===c.model).length===context.segments){
          count=context.chars/context.segments;
          note='อิงจำนวนตัวอักษรในบทที่ส่งผลิต';
        }
        const rate=audioRate(category,c.model);
        if(count!=null&&count>0){
          units=count;unit=voice?'ตัวอักษร':'วินาที';
          if(rate!=null)estimate=rate*count;
        }else if(n(u.character_cost)>0){units=n(u.character_cost);unit='เครดิต';}
      }
      if(!complete&&!verified){estimate=null;note='รอตรวจผลคำขอ';}
      if(refused)note='ผู้ให้บริการไม่รับคำขอนี้';
      add(category,c.model,units,unit,actual??estimate,verified?'':note,'recorded',verified);
    }
  }
  function finish(){
    const lines=[...map.values()];
    const actual=lines.filter(l=>l.basis==='actual'),estimated=lines.filter(l=>l.basis==='estimate');
    const sum=(items:Line[])=>items.some(l=>l.usd!=null)?round(items.reduce((s,l)=>s+n(l.usd),0)):null;
    return {usd_to_thb:THB_PER_USD,lines,usd:sum(lines),actual_usd:sum(actual),estimated_usd:sum(estimated),
      next_usd:sum(lines.filter(l=>l.phase==='next')),recorded_usd:sum(lines.filter(l=>l.phase==='recorded')),
      partial:!lines.length||lines.some(l=>l.basis==='unknown')};
  }
  return {add,planning,recorded,finish};
}
export type ClipCosts=ReturnType<ReturnType<typeof report>['finish']>;
export function quoteCosts(row:any,q:any,history:Call[]=[]):ClipCosts{
  const r=report(),px=q.resolution!=null,classic=!px&&(!row.creative||row.creative.engine==='classic');
  r.planning(row.model||q.writing_brain?.model||'',row.usage||{},classic);
  if(history.length)r.recorded(history);
  for(const item of q.items){
    const cat=item.category,units=n(item.units??item.quantity);
    if(!units)continue;
    const model=item.model||item.rate?.model||(cat==='coding'&&q.scene_brain?.model)||'';
    let value=px?null:amount(item.estimated_usd),note='',unit='ครั้ง';
    if(['main','references','layers','repair'].includes(cat)){
      unit='ภาพ';
      const rate=illustrationRate(q.resolution);
      if(rate&&model===IMAGE_MODEL)value=rate*units;
      note=q.resolution+' · เฉพาะภาพออก';
    }else if(['narration','ambience','sfx','music'].includes(cat)){
      const musicTrack=cat==='music'&&!px;
      unit=musicTrack?'เพลง':cat==='narration'?'ตัวอักษร':'วินาที';
      const rate=audioRate(cat,model);
      if(value==null&&rate!=null&&!musicTrack)value=rate*units;
    }else if(['coding','painting'].includes(cat)&&value==null){
      const rate=rates[model];
      note=Array.isArray(rate)?'รอจำนวนโทเค็น · ต่อล้านโทเค็น เข้า $'+rate[0]+' (฿'+round(rate[0]*THB_PER_USD)+') ออก $'+rate[1]+' (฿'+round(rate[1]*THB_PER_USD)+')':'รอจำนวนโทเค็นและราคา';
    }
    r.add(cat,model,units,unit,value,note,'next');
  }
  if(px)r.add('compute','Parallax',1,'งาน',amount(q.compute_usd),'','next');
  return r.finish();
}
// Older owner drafts still use the original audio pipeline with no approval ledger.
export function legacyQuote(row:any,pkg:any):ClipCosts{
  const chars=pkg.script.reduce((sum:number,s:any)=>sum+[...s.text].length,0);
  const withSpaces=chars+pkg.script.length-1;
  return quoteCosts(row,{items:[
    {category:'narration',model:pkg.voice.model_id,quantity:withSpaces<=2000?withSpaces:chars},
    {category:'sfx',model:'eleven_text_to_sound_v2',quantity:pkg.sfx.reduce((sum:number,e:any)=>sum+e.duration,0)},
    {category:'music',model:pkg.music.model_id,quantity:pkg.music.source==='generate'?1:0},
    {category:'compute',model:'Classic',quantity:1}
  ]});
}
export function completedCosts(row:any):ClipCosts{
  const r=report();
  r.planning(row.model||'',row.usage||{},row.engine==='classic'||!row.engine);
  const calls:Call[]=row.calls||[];
  r.recorded(calls,row);
  if(!calls.length)r.add('production','',n(row.used_credits),'เครดิต',null,'งานเดิมไม่มีรายการเรียกเก็บรายบริการ');
  if(row.engine==='parallax_25d'&&!calls.some(x=>x.category==='compute'))
    r.add('compute','Parallax',1,'งาน',amount(row.compute_usd));
  return r.finish();
}

// One batched query per visible page. Use the immutable producing job, not the
// latest draft with the same title. A later repair must not change an older clip.
export async function costsByJob(pool:pg.Pool,ids:(string|undefined)[]){
  const keys=[...new Set(ids.filter(id=>id&&/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)))];
  const costs=new Map<string,ClipCosts>();
  if(!keys.length)return costs;
  const result=await pool.query(`SELECT j.id,j.used_credits,j.package#>>'{creative,engine}' AS engine,
    COALESCE(j.package#>>'{creative,model}',d.model) AS model,
    COALESCE(a.quote->'planning_usage',j.package#>'{creative,planning_usage}',d.usage) AS usage,
    a.quote->'compute_usd' AS compute_usd,
    j.stage_results#>'{GENERATING_AUDIO,narration_duration}' AS voice_seconds,
    (SELECT SUM(char_length(t->>'text'))::int FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(j.package->'script')='array' THEN j.package->'script' ELSE '[]'::jsonb END) t) AS chars,
    CASE WHEN jsonb_typeof(j.package->'script')='array' THEN jsonb_array_length(j.package->'script') END AS segments,
    (SELECT jsonb_agg(jsonb_build_object('category',c.category,'model',c.model,'call_key',c.call_key,
       'actual_usd',c.actual_usd,'status',c.status,'usage',c.usage,'duration',c.result->'duration',
       'chars',CASE WHEN c.category='narration' AND c.usage->'units' IS NULL AND c.job_id=j.id THEN
         (SELECT char_length(j.package->'script'->(m.ord::int-1)->>'text')
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(j.stage_results#>'{GENERATING_AUDIO,narration_manifest}')='array'
            THEN j.stage_results#>'{GENERATING_AUDIO,narration_manifest}' ELSE '[]'::jsonb END) WITH ORDINALITY AS m(v,ord)
          WHERE m.v->>'audio_key'=c.result->>'audio_key' ORDER BY m.ord LIMIT 1) END) ORDER BY c.created_at,c.id)
       FROM creative_calls c WHERE c.job_id=j.id OR (j.kind='lemo_director' AND c.job_id IN
         (SELECT prior.job_id FROM creative_approvals prior WHERE prior.draft_id=a.draft_id AND prior.created_at<a.created_at))) AS calls
    FROM jobs j LEFT JOIN creative_approvals a ON a.job_id=j.id
    LEFT JOIN drafts d ON d.id=a.draft_id OR (a.id IS NULL AND j.idempotency_key='draft:'||d.id::text)
    WHERE j.id=ANY($1::uuid[]) AND j.kind IN ('episode','lemo','lemo_director')
      AND j.package#>>'{creative,engine}' IS DISTINCT FROM 'parallax_trial'
      AND NOT COALESCE(j.package ? 'ugc',false)`,[keys]);
  for(const row of result.rows)costs.set(row.id,completedCosts(row));
  return costs;
}
