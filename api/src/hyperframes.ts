import {z} from 'zod';

// No arbitrary templates, CSS or remote assets are accepted by this contract.
export const HF_VERSION='0.10.45' as const;
export type Feature='classic'|'lemo'|'parallax';
export const Accent=z.object({
  seg:z.string().regex(/^[a-z0-9_]{1,24}$/),
  effect:z.enum(['data','focus','cinematic']),
  reason:z.string().trim().min(3).max(300)
}).strict();
export const HF_INSTRUCTION=`
You have one optional pre-composited HyperFrames accent within the approved 9:16 edit.
Choose one justified shot using narrative purpose, visual complexity, emotion, camera,
speech length, sound cues, continuity, legibility, available assets and compute budget.
In creative.accent supply seg, effect and a short Thai reason. Use focus for a centered
reveal, data for a left-edge reading guide and cinematic for warm light and dust.
A cue lasts up to 1.5 s. Keep titles, faces and critical marks away from the edge.
Do not bake the cue into artwork or request any new assets. In Parallax prefer 3–4
planes for a simple shot or 5–6 for a motivated depth reveal. Never request hero
layers, native browser scenes, other media providers or extra model calls.`;

export function hfFlags(env=process.env){
  return {classic:env.HF_CLASSIC_ENABLED==='true',lemo:env.HF_LEMO_ENABLED==='true',
    parallax:env.HF_PARALLAX_ENABLED==='true',version:HF_VERSION};
}
export function checkRenderer(feature:Feature,mode:unknown,fps=30){
  if(mode===undefined)return;
  if(mode!=='hybrid'||!hfFlags()[feature]||fps!==30)
    throw Error('Hybrid ยังไม่พร้อมสำหรับงานนี้ ใช้ได้เฉพาะรุ่นที่เปิดไว้ที่ 30 fps');
}

// Plans contain only deterministic edit decisions. Pricing changes cannot invalidate
// a source, layer, audio cache key or make an existing provider call necessary.
export function hfQuote(row:any,board?:any){
  const {settings,engine,selection}=row.creative;
  if(!settings?.hf_mode)return {};
  const feature:Feature=board?'parallax':engine;
  const plan=selection?.plan??row.storyboard?.creative;
  const scenes:any[]=board?.scenes??plan?.scenes??[];
  const hint=Accent.safeParse(plan?.accent);
  const chosen=hint.success && scenes.find(s=>(s.source_id??s.seg)===hint.data.seg);
  // A legacy plan may predate the optional cue. Preserve its actual visual direction.
  const reveal=scenes.find(s=>s.beat==='reveal'||/เปิดเผย|เผยให้เห็น|reveal|focus/i.test(s.camera));
  const scene=chosen||reveal||scenes.find(s=>s.beat==='hook')||scenes[0];
  if(!scene)throw Error('ไม่มีฉากสำหรับ Hybrid');
  const atmospheric=['dust','rays','fog'].includes(scene.effect);
  const effect=chosen&&hint.success?hint.data.effect:atmospheric?'cinematic':'focus';
  const reason=chosen&&hint.success?hint.data.reason:atmospheric?'เสริมแสงตามบรรยากาศเดิมของฉาก':
    reveal?'เน้นจังหวะเปิดเผยในสตอรีบอร์ด':'เน้นภาพแรกตามสตอรีบอร์ดเดิม';
  const hyperframes={feature,renderer:'hybrid',version:HF_VERSION,effect,segments:[scene.id??scene.seg],reason};
  const ready=hfFlags()[feature]&&(!board||board.settings.fps===30);
  let rates:any={};
  try{rates=JSON.parse(process.env.HF_ESTIMATES_JSON??'{}');}catch{}
  const record=rates?.[feature];
  const verified=typeof record?.usd_per_shot==='number'&&record.usd_per_shot>0&&record.usd_per_shot<=1000&&
    record.version===HF_VERSION&&typeof record.source==='string'&&record.source.trim()&&
    Date.parse(record.checked_at)<=Date.now()&&Date.parse(record.valid_until)>Date.now();
  const estimate=verified?Math.ceil(record.usd_per_shot*1e6)/1e6:null;
  return {hyperframes,hf_cost:{license_usd:0,estimate_usd:estimate,fx:34,
    rate:verified?{source:record.source,checked_at:record.checked_at,valid_until:record.valid_until}:null,
    reason:!ready?'Hybrid ปิดอยู่หรือไม่รองรับเฟรมเรตนี้':!verified?'ยังไม่มีประมาณการค่าเครื่อง Hybrid ที่ตรวจสอบได้':''}};
}

export function hfReceipt(quote:any,calls:any[],status:string){
  if(!quote?.hyperframes)return undefined;
  const reconciled=calls.filter(x=>x.actual_usd!=null&&Number.isFinite(Number(x.actual_usd)));
  const known=reconciled.length?reconciled.reduce((n,x)=>n+Number(x.actual_usd),0):null;
  const byCategory:Record<string,number|null>={};
  for(const c of calls){
    const key=c.category??'other';
    byCategory[key]=c.actual_usd==null||byCategory[key]===null?null:(byCategory[key]??0)+Number(c.actual_usd);
  }
  return {hyperframes:quote.hyperframes,hf_cost:quote.hf_cost,known_usd:known,
    pending:calls.length-reconciled.length,by_category:byCategory,
    repairs:calls.filter(c=>c.repair_id).length,qa:status==='READY_TO_POST'?'passed':'pending'};
}
