import {hfQuote} from './hyperframes.js';
// Only server-computed, revision-bound work may reach the existing creative ledger.
import {hash} from './creative.js';
import type {BoardT} from './parallax-board.js';

export const IMAGE_MODEL='gemini-nano-banana-3';
// Official Standard Developer API, USD per output. See docs/parallax/PROVIDER.md.
// Input and reasoning are additional. Operator ceilings include that overhead.
export const IMAGE_USD={'1K':0.0336,'2K':0.0504};
type Category='images'|'painting'|'narration'|'music'|'sfx';
type Unit={key:string;provider:string;model:string;category:Category;units:number;cap:number;reuse?:string};
export type Receipt={id:string;call_key:string;status:string;reserved_usd:string;actual_usd:string|null;has_result:boolean};
const round=(n:number)=>Math.max(0,Math.ceil(n*1e6-1e-8)/1e6);
export function priceSettings(){
  try{return JSON.parse(process.env.PARALLAX_CAPS_JSON||'{}')||{};}catch{return {};}
}

// 131,072 input tokens and 8,192 reasoning tokens at the reviewed USD per million rates.
// This is a conservative approval floor per output, not a promise of the billed amount.
export function minimumImageCap(tier:keyof typeof IMAGE_USD){
  return round(IMAGE_USD[tier]+(131072*1.50+8192*7.50)/1e6);
}
export function quoteFor(row:any,board:BoardT,history:Receipt[],blocked:string,caps=priceSettings()){
  const {settings:s,scenes,characters,style_bible}=board;
  const state=row.creative.parallax,brain=s.scene_brain,voice={voice_id:s.voice_id||process.env.MOTION_DEFAULT_VOICE_ID||'bcdIY58WBBzAMmef52NW',model_id:s.voice_model,language_code:'th'};
  const packed=state.packed??(process.env.PARALLAX_PACKED_VERIFIED==='true');
  const rates:Record<Category,number>={
    images:caps?.images?.[s.resolution],painting:caps?.painting?.[brain.provider]?.[brain.model]?.[brain.reasoning],
    narration:caps?.narration?.[s.voice_model],music:caps?.music?.music_v1,sfx:caps?.sfx?.eleven_text_to_sound_v3
  };
  const plan:Record<string,Unit>={}, items=new Map<string,{category:string;units:number;usd:number|null;reused:number;model:string}>();
  const allocations:Record<string,number>={},scene_usd:Record<string,number|null>={};
  const completed=new Map(history.filter(h=>h.has_result&&['complete','reconciled'].includes(h.status)).map(h=>[h.call_key,h.id]));
  const variants:Record<string,string>=state.variants||{};
  const missing=new Set<string>();
  function add(name:string,cat:Category,model:string,units:number,input:any,label:string=cat,scene?:string){
    const provider=cat==='images'?'gemini':cat==='painting'?brain.provider:'elevenlabs';
    const key=name+':'+hash([1,provider,model,units,input,variants[name]||null]);
    const reuse=completed.get(key);
    const value=rates[cat];
    const rated=Number.isFinite(value)&&value>0&&value<=1000&&(cat!=='images'||value>=minimumImageCap(s.resolution));
    const cap=reuse||!rated?0:round(units*value);
    if(!reuse&&!rated)missing.add(cat);
    plan[name]={key,provider,model,category:cat,units,cap,...(reuse?{reuse}:{})};
    allocations[cat]=round((allocations[cat]||0)+cap);
    const item=items.get(label)||{category:label,units:0,usd:0,reused:0,model};
    if(reuse)item.reused+=units;
    else item.units+=units;
    item.usd=item.usd===null||!rated&&!reuse?null:round(item.usd+cap);
    items.set(label,item);
    if(scene)scene_usd[scene]=scene_usd[scene]===null||(!rated&&!reuse)?null:round((scene_usd[scene]||0)+cap);
    return key;
  }
  const common=[s.resolution,s.reference??null,style_bible];
  const refs=new Map(characters.map(ch=>[ch.id,add('reference:'+ch.id,'images',IMAGE_MODEL,1,[common,ch],'references')]));
  for(const x of scenes){
    const id=x.id, layers=x.layers.map(l=>[l.id,l.description]);
    const paint=add('paint:'+id,'painting',brain.model,1,[brain,common,x.prompt,x.visual,x.text,x.location,x.emotion,x.characters,layers,
      x.characters.map(k=>refs.get(k)),row.storyboard.script],'painting',id);
    const main=add('main:'+id,'images',IMAGE_MODEL,1,[common,paint],'main',id);
    const bundle=packed&&layers.length<=6; // Gemini's native split supports 3–6 images.
    if(bundle)add('pack:'+id,'images',IMAGE_MODEL,layers.length,[main,layers],'layers',id);
    for(const l of x.layers){
      const name='layer:'+id+':'+l.id;
      if(!bundle||variants[name])add(name,'images',IMAGE_MODEL,1,[main,layers,l.id],variants[name]?'repair':'layers',id);
    }
    add('audio:'+id,'narration',voice.model_id,[...x.text].length,[voice,x.text,x.beat],'narration',id);
    if(s.sfx)for(const part of ['sfx','ambience'] as const)if(x[part])
      add(part+':'+id,'sfx','eleven_text_to_sound_v3',part==='sfx'?2:5,x[part],part,id);
  }
  if(s.music)add('music','music','music_v1',s.duration,scenes.map(x=>x.music||x.beat));
  // The draft carries completed local estimates separately from provider invoices.
  const previousHF=round(state.hf_previous_usd??0);
  const used=round(history.reduce((n,x)=>n+Number(x.actual_usd??x.reserved_usd),previousHF));
  const pending=history.some(x=>['started','uncertain','reserved'].includes(x.status));
  const hf=hfQuote(row,board);
  if(hf.hf_cost?.estimate_usd)allocations.compute=hf.hf_cost.estimate_usd;
  const total=round(Object.values(allocations).reduce((a,b)=>a+b,0));
  const reason=blocked||hf.hf_cost?.reason||(pending?'มีคำขอเดิมที่ต้องตรวจยอดและผลลัพธ์ก่อนเริ่มใหม่':
    missing.size?'ยังไม่ได้ยืนยันเพดานค่าใช้จ่าย '+[...missing].join(', '):
    round(used+total)>s.max_usd?'วงเงินคงเหลือไม่เพียงพอ กรุณาปรับงบหรือแผนงาน':'');
  // Writing uses Studio's separate consent and token budget. Show a subtotal only for verified rate cards.
  const billing=caps?.planning?.[s.writing_brain.provider]?.[s.writing_brain.model];
  const u=row.usage;
  const charges=['input_tokens','output_tokens','cache_read_input_tokens','cache_creation_input_tokens','web_searches','firecrawl_calls']
    .filter(k=>u?.[k]>0);
  const planning_usd=charges.length&&charges.every(k=>Number.isFinite(billing?.[k])&&billing[k]>=0)?
    round(charges.reduce((total,k)=>total+billing[k]*u[k]/(k.endsWith('tokens')?1e6:1),0)):null;
  const infra=caps?.render_per_second?.[s.fps]?.[s.resolution];
  const compute_usd=Number.isFinite(infra)&&infra>0?round(infra*s.duration):null;
  const quote={...hf,...(previousHF?{hf_previous_usd:previousHF}:{}),planning_usd,compute_usd,items:[...items.values()],max_usd:s.max_usd,estimated_usd:missing.size?null:total,scene_usd,
    previous_usd:used,available:!reason,reason,allocations,packed,unit_image_usd:IMAGE_USD[s.resolution],resolution:s.resolution,
    output_images:Object.values(plan).reduce((n,u)=>n+(u.category==='images'&&!u.reuse?u.units:0),0),
    planning_usage:row.usage||{},currency:'USD'};
  const revision=hash({...hf,draft_id:row.id,board,voice,plan,variants,used,packed,version:state.version||0,script:row.storyboard.script});
  return {revision,quote,plan,voice,packed,variants};
}
