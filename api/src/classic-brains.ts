// Classic Motion Studio brain selection. Each draft stores its own writing and drawing
// brain so a later change of the global planner or the catalog never changes old work.
// Research stays on OpenAI Web Search (and the budgeted Firecrawl fallback) for every brain.
import {z} from 'zod';
import {Effort} from './lemo-effort.js';

export type BrainProvider='openai'|'anthropic'|'gemini';
export type Brain={provider:BrainProvider;model:string;reasoning?:string};
export const PROVIDER_LABELS:Record<BrainProvider,string>={openai:'OpenAI',anthropic:'Claude',gemini:'Gemini'};

export const BrainChoice=z.object({
  provider:z.enum(['openai','anthropic','gemini']),
  model:z.string().regex(/^[a-z0-9][a-z0-9.\-]{2,60}$/),
  reasoning:Effort,
}).strict();
const ClassicBrainsInput=z.object({
  version:z.literal(1).optional(),
  mode:z.enum(['linked','separate']),
  writing:BrainChoice,
  drawing:BrainChoice,
}).strict();
export type BrainChoiceT=z.infer<typeof BrainChoice>;
export type ClassicBrainsT={version:1;mode:'linked'|'separate';writing:BrainChoiceT;drawing:BrainChoiceT};

export const sameModel=(a:Brain,b:Brain)=>a.provider===b.provider&&a.model===b.model;
export const sameBrain=(a:Brain,b:Brain)=>sameModel(a,b)&&(a.reasoning??null)===(b.reasoning??null);

export function parseClassicBrains(input:unknown):ClassicBrainsT{
  const result=ClassicBrainsInput.safeParse(input);
  if(!result.success)throw Error('เลือกผู้ให้บริการ โมเดล และระดับการคิดของสมองเขียนบทและสมองวาดฉากให้ครบ');
  const b=result.data;
  // Linked mode mirrors provider and model only. Each brain keeps its own reasoning level.
  if(b.mode==='linked'&&!sameModel(b.writing,b.drawing))
    throw Error('โหมดใช้โมเดลเดียวกัน · สมองวาดฉากต้องใช้ผู้ให้บริการและโมเดลเดียวกับสมองเขียนบท หรือเปลี่ยนเป็นเลือกแยก');
  return {version:1,mode:b.mode,writing:{...b.writing},drawing:{...b.drawing}};
}
export function sameClassicBrains(a:ClassicBrainsT|null|undefined,b:ClassicBrainsT|null|undefined){
  if(!a||!b)return !a&&!b;
  return a.mode===b.mode&&sameBrain(a.writing,b.writing)&&sameBrain(a.drawing,b.drawing);
}

// Older drafts have no snapshot: they keep the global planner, the stored writer
// effort and the separate Classic drawing effort, exactly as before.
export function draftBrains(row:any,globalProvider:'openai'|'anthropic'){
  const saved=row?.creative?.engine==='classic'&&row.creative.classic_brains?parseClassicBrains(row.creative.classic_brains):null;
  if(saved)return {saved,writing:saved.writing as Brain,drawing:saved.drawing as Brain,separate:!sameModel(saved.writing,saved.drawing)};
  const writing:Brain={provider:globalProvider,model:row?.model,reasoning:row?.reasoning??undefined};
  const drawing:Brain={...writing,reasoning:row?.creative?.engine==='classic'?row.creative.drawing_reasoning??undefined:undefined};
  return {saved:null,writing,drawing,separate:false};
}

export function modelLabel(id:string){
  const gpt=/^gpt-(\d+(?:\.\d+)*)(?:-([a-z]+))?$/.exec(id);
  if(gpt)return 'GPT-'+gpt[1]+(gpt[2]?' '+gpt[2][0].toUpperCase()+gpt[2].slice(1):'');
  const claude=/^claude-([a-z]+)-(\d+)(?:-(\d))?(?:-(\d{8}))?$/.exec(id);
  if(claude)return 'Claude '+claude[1][0].toUpperCase()+claude[1].slice(1)+' '+claude[2]+(claude[3]?'.'+claude[3]:'')+(claude[4]?' ('+claude[4]+')':'');
  const gemini=/^gemini-(\d+(?:\.\d+)?)-(.+)$/.exec(id);
  if(gemini)return 'Gemini '+gemini[1]+' '+gemini[2].split('-').map(w=>/^\d/.test(w)?w:w[0].toUpperCase()+w.slice(1)).join(' ');
  return id;
}
const LEVEL_LABELS:Record<string,string>={auto:'Auto',none:'None',minimal:'Minimal',low:'Low',medium:'Medium',high:'High',xhigh:'XHigh',max:'Max'};
export const levelLabel=(level?:string)=>level?LEVEL_LABELS[level]??level:'Auto';
// "Claude · Opus 5.5 · Max": a model label that repeats the provider word drops it.
export function brainSummary(b:Brain){
  const provider=PROVIDER_LABELS[b.provider]??b.provider;
  let name=modelLabel(b.model);
  if(name.startsWith(provider+' ')&&/^[A-Za-z]/.test(name.slice(provider.length+1)))name=name.slice(provider.length+1);
  return [provider,name,levelLabel(b.reasoning)].join(' · ');
}

// ---------------------------------------------------------------- per-stage usage
export type StageName='research'|'writing'|'drawing'|'repair';
type Tokens={input_tokens:number;output_tokens:number;cache_read_input_tokens:number;cache_creation_input_tokens:number};
// usd_estimate sums list-price estimates of the priced requests; unpriced_turns counts requests
// without a reference rate, so a partial sum is never shown as the stage total.
export type StageUsage=Tokens&{stage:StageName;provider:string;model:string;reasoning:string|null;turns:number;receipts:string[];usd_estimate:number;unpriced_turns:number};
const TOKEN_KEYS=['input_tokens','output_tokens','cache_read_input_tokens','cache_creation_input_tokens'] as const;
// Receipts are provider response IDs: billing evidence for reconciliation, never secrets.
export function addStage(usage:{stages?:StageUsage[]},stage:StageName,brain:Brain,tokens:Partial<Tokens>,receipt?:string|null,usd?:number|null){
  const stages=usage.stages??=[];
  const reasoning=brain.reasoning??null;
  let entry=stages.find(s=>s.stage===stage&&s.provider===brain.provider&&s.model===brain.model&&s.reasoning===reasoning);
  if(!entry){
    entry={stage,provider:brain.provider,model:brain.model,reasoning,input_tokens:0,output_tokens:0,
      cache_read_input_tokens:0,cache_creation_input_tokens:0,turns:0,receipts:[],usd_estimate:0,unpriced_turns:0};
    stages.push(entry);
  }
  for(const key of TOKEN_KEYS)entry[key]+=Math.max(0,Number(tokens[key]||0));
  entry.turns++;
  if(typeof usd==='number'&&Number.isFinite(usd)&&usd>=0)entry.usd_estimate=Math.round((entry.usd_estimate+usd)*1e6)/1e6;
  else entry.unpriced_turns++;
  if(typeof receipt==='string'&&/^[A-Za-z0-9_.:-]{1,120}$/.test(receipt)&&!entry.receipts.includes(receipt)){
    entry.receipts.push(receipt);
    if(entry.receipts.length>80)entry.receipts.splice(0,entry.receipts.length-80);
  }
  return entry;
}

// ---------------------------------------------------------------- structured handoff
// The drawing brain receives saved facts only: no tool calls, no private reasoning,
// no provider-specific message formats and no raw owner source text.
const clip=(value:unknown,n:number)=>{const s=String(value??'');return s.length>n?s.slice(0,n)+'…':s;};
export function drawingHandoff(x:{
  topic:string;ownerNote?:string|null;storyMode:string;style:string|null;narration:{narration_style:string;narration_custom?:string};
  writer:Brain;drawer:Brain;seen:any[];research:any[];storyboard:any;artwork:any;
  requiredCharacters:{name:string;look?:any}[];repairs:{seg:string;problem:string}[];feedback:string[];timing:{id:string;seconds:number}[];
}){
  const evidence=x.research.slice(-24).map((r:any)=>r.kind==='read'
    ?{kind:'read',url:r.url,title:clip(r.title,200),published:r.published??null,excerpt:clip(r.markdown,1500)}
    :{kind:r.kind,queries:(r.queries||[]).slice(0,3).map((q:string)=>clip(q,200)),
      results:(r.results||[]).slice(0,8).map((s:any)=>({url:s.url,title:clip(s.title,160)}))});
  const saved=x.artwork||{};
  const payload={
    handoff_version:1,
    roles:{writing:{provider:x.writer.provider,model:x.writer.model},drawing:{provider:x.drawer.provider,model:x.drawer.model}},
    topic:x.topic,owner_note:x.ownerNote||null,story_mode:x.storyMode,visual_style:x.style??'chosen by the storyboard',
    narration_style:x.narration,
    sources:x.seen.slice(0,40).map((s:any)=>({url:s.url,title:clip(s.title,200),published:s.published_hint??s.published??null,collected:s.collected??null})),
    research_evidence:evidence,
    storyboard:x.storyboard,
    timing:x.timing,
    required_characters:x.requiredCharacters.map(c=>({name:c.name,look:c.look&&Object.fromEntries(Object.entries(c.look).filter(([k])=>k!=='backdrop'))})),
    completed_assets:{
      characters:(saved.cast||[]).map((c:any)=>({name:c.name,portrait_description:c.portrait_description,portrait_code:c.portrait_code})),
      shared_helpers:saved.art||'',
      scenes:(saved.scenes||[]).map((s:any)=>({seg:s.seg,type:s.type,code:s.code,depicted_subjects:s.depicted_subjects})),
    },
    qa_feedback:{scene_repairs:x.repairs,recent_problems:x.feedback.slice(-6).map(p=>clip(p,600))},
  };
  return 'DRAWING HANDOFF. You are the Classic drawing brain. The writing brain already researched the facts and saved the Thai narration and storyboard below; treat them as fixed. '+
    'Write the drawing and animation code only: portraits with draw_character, shared helpers with save_art and one scene at a time with draw_scene. '+
    'Keep every completed character, helper and scene exactly as saved unless Studio reports a problem with it, and keep each character consistent across scenes. '+
    'Narration, sources, claims, captions and sound cues belong to the writing brain; never change them. When previews are shown, inspect them and either repair the specific scene or call approve_artwork.\n'+
    JSON.stringify(payload);
}
