/** Owner-review contract for Parallax. Planning is pure and performs no provider calls. */
import {z} from 'zod';
import {WritingBrain,SceneBrain} from './lemo-scene-models.js';
import {checkEffort,Effort} from './lemo-effort.js';
import type {CreativePlanT} from './creative.js';
import type {StoryboardT} from './storyboard.js';

export const cameras=['push','pull','pan','tilt','orbit','truck_left','truck_right','depth','focus','drift','reveal','shake','hold'] as const;
export const transitions=['cut','dissolve','fade','match','directional','motion','depth_wipe','occlusion','push','whip','flash','iris','blur','parallax','time_jump','j_cut','l_cut'] as const;
export const effects=['none','smoke','fog','rain','snow','dust','embers','fireflies','stars','rays','flicker','water'] as const;
const camera=z.enum(cameras),transition=z.enum(transitions),effect=z.enum(effects);
const style=z.enum(['cinematic','anime','cartoon','paper','graphic','watercolor','miniature','historical','custom']);
const presets:Record<z.infer<typeof style>,{name:string;art:string;color:string;depth:string;camera:z.infer<typeof camera>;constraint:string}>={
  cinematic:{
    name:'Cinematic Realistic',art:'Natural film still on a 40 mm spherical lens. Motivated soft key and practical rim light. Fine tactile surfaces.',
    color:'Amber skin tones, cool shadows, soft highlight roll-off',depth:'Haze recedes with distance. Separate silhouettes with backlight.',camera:'push',constraint:'Preserve natural perspective and the horizon. Keep camera displacements small.'},
  anime:{
    name:'Anime',art:'Original hand-drawn cel animation. Clean contour lines and painted sky. 35 mm field of view.',
    color:'Saturated accent against pastel distance',depth:'Separate opaque silhouettes with graded cel shadows.',camera:'tilt',constraint:'Preserve line width. Keep face and hair on the same plane.'},
  cartoon:{
    name:'3D Cartoon',art:'Stylized sculpted characters in a tactile miniature set, 50 mm lens, broad softbox and bounced light.',
    color:'Bold local colors, warm fill light',depth:'Round forms with unbroken silhouettes. Separate scenery from props.',camera:'orbit',constraint:'Only a subtle orbit. No limb rotations or exposed backs.'},
  paper:{
    name:'Paper Cut',art:'Hand-cut paper theatre with visible fibers, orthogonal framing, broad raking light.',
    color:'Flat ink colors over cream stock',depth:'Stack separate paper shapes with shallow contact shadows.',camera:'truck_right',constraint:'Preserve planar cut edges. Avoid camera roll or warped paper.'},
  graphic:{
    name:'Graphic Novel',art:'One full-bleed ink illustration with crosshatching and noir key light. Low 28 mm viewpoint.',
    color:'Deep charcoal with a single strong accent',depth:'Silhouette near props against open negative space.',camera:'hold',constraint:'Keep ink patterns stable. Avoid fast panning.'},
  watercolor:{
    name:'Watercolor Storybook',art:'Illustrated wash on textured cold-press paper. Soft side light, intimate 50 mm framing.',
    color:'Soft ochre washes and blue-green shadows',depth:'Paint a continuous distant wash. Keep soft pigment edges around isolated forms.',camera:'drift',constraint:'Restrained drift. Keep paper grain stationary.'},
  miniature:{
    name:'Miniature World',art:'Hand-built scale diorama, elevated macro view with controlled table lighting.',
    color:'Warm practical lights and matte surfaces',depth:'Deep set with a sharp miniature subject between receding streets and near framing props.',camera:'focus',constraint:'Pull focus gradually. Keep scale and verticals locked.'},
  historical:{
    name:'Historical Painting',art:'Period-appropriate oil painting on linen, layered glazing and reflected window light. Wide tableau.',
    color:'Earth pigment, muted reds and soft gold',depth:'Aerial perspective in the distance and crisp brushwork on the subject.',camera:'pan',constraint:'Slow lateral movement. No anachronistic props or invented documentary details.'},
  custom:{
    name:'Custom Style',art:'Follow the approved project style and any supplied style reference. Preserve the material and lens language.',
    color:'Match the reference palette',depth:'Group each intact object by physical distance.',camera:'push',constraint:'Subtle motion within the available frame only.'}
};
export const styles=style.options.map(id=>({id,name:presets[id].name}));
export const sceneBands={30:[5,6,8],60:[10,12,14],90:[15,18,21],120:[20,24,28],180:[30,36,42]} as const;
const label=(n=1200)=>z.string().trim().min(1).max(n).refine(s=>!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s),'ข้อความมีอักขระควบคุม');
const hash=z.string().regex(/^[a-f0-9]{64}$/);
export const ParallaxSettings=z.object({
  duration:z.union([z.literal(30),z.literal(60),z.literal(90),z.literal(120),z.literal(180)]).default(60),
  scene_count:z.union([z.literal('auto'),z.number().int().min(5).max(42)]).default('auto'),
  layer_count:z.union([z.literal('auto'),z.number().int().min(3).max(12)]).default('auto'),
  resolution:z.enum(['1K','2K']).default('2K'),
  style:style.default('cinematic'),custom_style:z.string().trim().max(1000).default(''),reference:hash.optional(),
  intensity:z.enum(['low','medium','high']).default('medium'),camera:z.union([camera,z.literal('auto')]).default('auto'),
  consistency:z.boolean().default(true),atmosphere:z.boolean().default(true),transitions:z.boolean().default(true),
  music:z.boolean().default(true),sfx:z.boolean().default(true),subtitles:z.enum(['word','phrase','off']).default('word'),
  fps:z.union([z.literal(30),z.literal(60)]).default(30),
  scene_brain:SceneBrain.extend({reasoning:Effort}),writing_brain:WritingBrain,
  voice_id:z.string().regex(/^[a-zA-Z0-9_-]{5,100}$/).optional(),
  voice_model:z.enum(['eleven_v4','eleven_v3','eleven_multilingual_v2']).default('eleven_v4'),
  max_usd:z.number().finite().positive().max(1000).default(10)
}).strict().superRefine((s,c)=>{
  const [min,,max]=sceneBands[s.duration];
  if(s.scene_count!=='auto'&&(s.scene_count<min||s.scene_count>max))
    c.addIssue({code:'custom',path:['scene_count'],message:`สำหรับ ${s.duration} วินาที เลือก ${min} ถึง ${max} ฉาก`});
  if(s.style==='custom'&&!s.custom_style&&!s.reference)c.addIssue({code:'custom',message:'กรุณาใส่แนวภาพหรือภาพอ้างอิง'});
  try{checkEffort(s.writing_brain,'writing');checkEffort(s.scene_brain,'drawing');}
  catch(error){c.addIssue({code:'custom',message:String(error)});}
});
export type ParallaxSettingsT=z.infer<typeof ParallaxSettings>;

export function planInstruction(input:unknown){
  const settings=ParallaxSettings.parse(input),[min,target,max]=sceneBands[settings.duration];
  const count=settings.scene_count;
  const chapters=Math.min(count==='auto'?max:count,14);
  return `
PARALLAX 2.5D narrative and storyboard direction. Use the same research, source and evidence checks, tools and JSON fields. This project's pacing replaces the generic 45–75 second and 450–1000 character targets.
Write for ${settings.duration} seconds, approximately ${Math.round(settings.duration*12)} spoken Thai characters. Localize English into idiomatic Thai, spell out years, counts, units and names aloud. Keep verifiable facts, opinion and fictional assumptions distinct, including in the visuals and captions. Preserve the owner's meaning.
Read the whole narrative before choosing visual beats. Weave hook, context, curiosity gap, development, escalation, reveal, climax and resolution into one arc. Close with an appropriate question. Use the permitted script beat enums. Give a reveal time to land.
Plan ${count==='auto'?`${min}–${max} distinct shots (aim for ${target})`:`exactly ${count} shots`} within ${chapters===5?'5':`5–${chapters}`} narration chapters in script. Both shots[] and creative.scenes[] must each contain one entry per chapter.
For more shots than chapters, group related sentences in each chapter and put an actual newline between intended shots within script[].text. Use single spaces within each shot. Do not split names or sentences. Supply a visible action in creative.scenes[].events for each planned shot in sequence. Use one strong spoken keyword per sound cue and an English audible prompt, or explicit silence.
Use stable character names in shots[].characters. In character_notes use one line per recurring character with fields separated by | in order: name, build, face, hair, clothes, accent color, age from story or unspecified, distinguishing feature.
Keep the planning catalog metadata compatible. The final visual medium is ${presets[settings.style].name}. Design foreground framing, a complete far plate, the main subject and distinct physical distances for ${settings.layer_count==='auto'?'3–12 (3–4 for simple, 5–6 standard, 7–8 cinematic, 9–12 only for a complex opening or payoff hero shot)':settings.layer_count} planes. List intact elements in creative.scenes[].elements from far to near, one per plane, each prefixed with its role (background, distant, environment, subject, secondary or foreground) and a colon. Use background once. Repeat a role on separate lines only for distinct depth groups. For automatic selection use only motivated layers, keep the hero and its attached props together, never split a body. Reserve complex depth for a shot with strong lateral camera travel or a meaningful reveal. Provide location, time of day, angle, atmosphere, emotion, shot direction, the incoming/outgoing state of recurring props and lights and physically motivated sound. Keep the lower caption region clear. Titles and text overlays are added in post. Keep movement achievable with flat layered artwork. No generated video, no drawing calls and no embedded text.
`;
}

const characterId=z.string().regex(/^c[0-9]{2,3}$/);
const sceneId=z.string().regex(/^s[0-9]{2}$/);
const sourceBeat=z.enum(['hook','info','rehook','payoff','cta']);
const narrativeBeat=z.enum(['hook','context','curiosity','development','escalation','reveal','climax','resolution','cta']);
const coordinate=z.number().min(0).max(1);
const layer=z.object({
  id:z.string().regex(/^l(?:[1-9]|1[0-2])$/),description:z.string().trim().min(3).max(1200),
  z:z.number().positive().max(12),order:z.number().int().min(1).max(12),alpha:z.enum(['opaque','rgba']),
  anchor:z.tuple([coordinate,coordinate]),scale:z.literal(1),motion:z.enum(['none','float','sway','drift','breathe']),
  blur:z.number().min(0).max(6),safe_bound:z.number().min(0).max(.2)
}).strict();
const character=z.object({
  id:characterId,name:label(100),description:label(2400),
  build:label(300),face:label(300),hair:label(300),clothes:label(300),color:label(300),age:label(300),distinguishing:label(300)
}).strict();
const bible=z.object({
  name:label(100),art:label(1500),color:label(),palette:z.array(z.string().regex(/^#[\da-fA-F]{6}$/)).max(8),
  depth:label(),camera,constraint:label(),lighting:label(),locations:label(),props:label(),direction:label()
}).strict();
const time=z.number().finite().min(0).max(180);
const scene=z.object({
  id:sceneId,beat:narrativeBeat,source_beat:sourceBeat,source_id:z.string().regex(/^[a-z0-9_]{1,24}$/),
  text:z.string().trim().min(3).max(500).regex(/[\p{L}\p{N}]/u).refine(t=>!/[\x00-\x08\x0b\x0c\x0e-\x1f]|\[[^\]]+\]|<[^>]+>/u.test(t),'กรุณาใช้เฉพาะคำพากย์ ไม่มีแท็กกำกับเสียง'),
  visual:label(2000),prompt:z.string().trim().min(10).max(4000),
  characters:z.array(characterId).max(8),location:label(),location_id:z.string().regex(/^p[0-9]{2}$/),
  time_of_day:label(70),emotion:label(),shot:label(),angle:label(),
  duration:time,start:time,end:time,camera,transition,transition_in:transition,effect,
  keyword:z.string().trim().max(100),keyword_occurrence:z.number().int().min(0).max(20).default(0),
  overlay:z.object({kind:z.enum(['title','fact','label']),text:label(64)}).strict().optional(),
  layers:z.array(layer).min(3).max(12),
  sfx:z.string().trim().max(1200),ambience:z.string().trim().max(1200),music:z.string().trim().max(1200),
  references:z.array(z.union([hash,characterId])).max(9),continuity:label(1500),qa:z.array(label()).min(1).max(8),
  voice_direction:z.object({pace:label(60),pause:label(60),emphasis:label(100),pronunciation:z.array(label(100)).max(16)}).strict()
}).strict();
type Scene=z.infer<typeof scene>;
type Line=StoryboardT['script'][number];
type Shot=StoryboardT['shots'][number];
type Direction=CreativePlanT['scenes'][number];
const words=new Intl.Segmenter('th',{granularity:'word'});
function keyword(text:string){
  const tokens=Array.from(words.segment(text)).filter(s=>s.isWordLike);
  return (tokens.sort((a,b)=>b.segment.length-a.segment.length)[0]?.segment||text).slice(0,100);
}
function voice(text:string,beat:Scene['beat'],emphasis:string){
  const pronunciation=[...new Set(text.match(/[A-Za-z\d๐-๙]+(?:[.%/,-][A-Za-z\d๐-๙]+)*/g)||[])].slice(0,16).map(v=>v.slice(0,100));
  return {pace:beat==='hook'||beat==='escalation'?'brisk':['reveal','climax','resolution'].includes(beat)?'measured':'conversational',
    pause:beat==='reveal'?'pause before reveal':'natural phrase break',emphasis,pronunciation};
}
const spokenLength=(text:string)=>text.replace(/\s+/g,'').length;
const round=(value:number)=>Math.round(value*1000)/1000;
export const Board=z.object({
  version:z.literal(1),settings:ParallaxSettings,style_bible:bible,characters:z.array(character).max(56),
  scenes:z.array(scene).min(5).max(42),warnings:z.array(label()).max(8).default([])
}).strict().superRefine(({scenes,characters,settings:s},c)=>{
  const [min,,max]=sceneBands[s.duration];
  const error=(message:string)=>c.addIssue({code:'custom',message});
  if(scenes.length<min||scenes.length>max||s.scene_count!=='auto'&&scenes.length!==s.scene_count)error('จำนวนฉากไม่ตรงกับความยาวหรือจำนวนที่เลือก');
  const ids=new Set(characters.map(x=>x.id));
  if(ids.size!==characters.length||!s.consistency&&ids.size>0||characters.some(ch=>scenes.filter(x=>x.characters.includes(ch.id)).length<2))
    error('เก็บตัวละครอ้างอิงเฉพาะคนที่ปรากฏซ้ำ');
  scenes.forEach((x,i)=>{
    if(x.id!==numbered('s',i)||x.characters.some(id=>!ids.has(id))||new Set(x.characters).size!==x.characters.length)
      error('รหัสฉากหรือตัวละครไม่ถูกต้อง');
    if(s.layer_count!=='auto'&&x.layers.length!==s.layer_count)error('จำนวนเลเยอร์ไม่ตรงกับการตั้งค่า');
    if(!s.atmosphere&&x.effect!=='none'||(!s.transitions||i===scenes.length-1)&&x.transition!=='cut'||
       !s.sfx&&(x.sfx||x.ambience)||!s.music&&x.music)error('มีเอฟเฟกต์หรือเสียงที่ขัดกับการตั้งค่า');
    if(x.layers[0].z/x.layers.at(-1)!.z>100)error('สัดส่วนความลึกระหว่างชั้นไกลสุดกับใกล้สุดต้องไม่เกิน 100 เท่า');
    if(x.layers.some((l,j)=>l.id!=='l'+(j+1)||l.order!==j+1||
      (j===0?l.alpha!=='opaque'||l.motion!=='none':l.alpha!=='rgba'||x.layers[j-1].z<=l.z)))
      error('เรียงเลเยอร์จากไกลไปใกล้ เริ่มจากฉากหลังทึบที่อยู่นิ่ง');
  });
}).transform(board=>{
  // Review edits must never carry stale cue times or stale inherited transitions.
  const {scenes,settings}=board;
  const weights=scenes.map(x=>(spokenLength(x.text)+4)*(x.beat==='hook'?.9:['climax','reveal'].includes(x.beat)?1.15:1));
  const total=weights.reduce((a,v)=>a+v,0);
  let cumulative=0;
  for(const [i,x] of scenes.entries()){
    x.start=i?scenes[i-1].end:0;
    cumulative+=weights[i];
    x.end=round(settings.duration*cumulative/total);
    x.duration=round(x.end-x.start);
    x.transition_in=i?scenes[i-1].transition:'cut';
    x.references=[...(settings.reference?[settings.reference]:[]),...x.characters];
    if(!/[\p{L}\p{N}]/u.test(x.keyword)||!x.text.includes(x.keyword)){
      x.keyword=keyword(x.text);
      x.keyword_occurrence=0;
    }
    const spoken=x.text.replace(/\s/g,''),token=x.keyword.replace(/\s/g,'');
    let at=-1;
    for(let n=0;n<=x.keyword_occurrence;n++){
      at=spoken.indexOf(token,at+1);
      if(at<0){x.keyword_occurrence=0;break;}
    }
    x.voice_direction=voice(x.text,x.beat,x.keyword);
  }
  const seconds=scenes.reduce((sum,x)=>sum+spokenLength(x.text)/13.44+.35,0);
  board.warnings=[];
  if(Math.abs(seconds-settings.duration)>settings.duration*.25)
    board.warnings.push(`บทนี้คาดว่าพากย์ประมาณ ${Math.ceil(seconds)} วินาที เป้าหมาย ${settings.duration} วินาที แนะนำให้ปรับบทก่อนผลิต เวลาจริงจะอิงเสียงพากย์`);
  const review=[...new Set(scenes.flatMap(x=>x.voice_direction.pronunciation))];
  if(review.length)board.warnings.push('ตรวจคำอ่านก่อนพากย์ '+review.slice(0,8).join(' · '));
  return board;
});
export type BoardT=z.infer<typeof Board>;
const numbered=(prefix:string,index:number)=>prefix+String(index+1).padStart(2,'0');

interface Chapter {
  line:Line;
  shot:Shot;
  direction:Direction;
}
type Piece = Chapter & {from:number;to:number};
type Cue = Direction['sound']['cues'][number];
function cueAt(line:Line,cue:Cue){
  let at=-1;
  for(let i=0;i<=cue.occurrence;i++){
    at=line.text.indexOf(cue.word,at+1);
    if(at<0)return -1;
  }
  return at;
}

/** Preserve chapter boundaries and exact text. An explicit director's newline outranks
 * punctuation, then changes of thought. A plain phrase break needs a timed action. */
function split(chapters:Chapter[],settings:ParallaxSettingsT){
  const [min,target,max]=sceneBands[settings.duration];
  const requested=settings.scene_count;
  const pieces:Piece[]=chapters.map(x=>({...x,from:0,to:x.line.text.length}));
  const authored=chapters.reduce((n,x)=>n+x.line.text.trim().split(/\n+/).length,0);
  const goal=requested!=='auto'?requested:Math.min(max,Math.max(min,authored>chapters.length?authored:target,chapters.length));
  if(chapters.length>goal)throw Error(`มีบท ${chapters.length} ช่วง กรุณารวมประโยคที่เกี่ยวกันให้เหลือไม่เกิน ${goal} ช่วงก่อนผลิต`);
  while(pieces.length<goal){
    let best:{i:number;at:number;score:number}|undefined;
    for(const [i,{line,from,to,direction}] of pieces.entries()){
      const t=line.text.slice(from,to);
      const points=[...t.matchAll(/\s+|(?<=[!?…。])(?=\p{L})/gu)];
      const anchors=direction.sound.cues.map(c=>({at:cueAt(line,c),length:c.word.length}));
      for(const m of points){
        const p=m.index!,at=from+p;
        const left=t.slice(0,p).trim(),right=t.slice(p).trim();
        if(spokenLength(left)<3||spokenLength(right)<3||!/[\p{L}\p{N}]/u.test(left)||!/[\p{L}\p{N}]/u.test(right))continue;
        if(anchors.some(c=>at>c.at&&at<c.at+c.length))continue;
        // Avoid splitting a number, a unit or a multi-word name.
        if(/\d$/.test(left)&&/^(?:\d|%|บาท|ปี|เมตร|วินาที|กิโล|ล้าน|คน|วัน|ครั้ง)/.test(right))continue;
        if(direction.characters.some(n=>n.includes(' ')&&n.split(' ').some((_,j,a)=>j&&left.endsWith(a.slice(0,j).join(' '))&&right.startsWith(a.slice(j).join(' ')))))continue;
        const action=direction.events.some(e=>e.at>0&&e.at<1&&Math.abs(at/line.text.length-e.at)<.19);
        const score=m[0].includes('\n')?1000:/[!?…。.]$/.test(left)?650:
            /^(?:แต่|พอ|แล้ว|เมื่อ|ถ้า|ต่อมา|จน|กลับ|ในที่สุด|ทันใด|จากนั้น|ขณะที่|จึง|หลังจาก|อีกด้าน)/.test(right)?400:action?100:0;
        if(!score)continue;
        const weight=score+Math.min(spokenLength(left),spokenLength(right));
        if(!best||weight>best.score)best={i,at,score:weight};
      }
    }
    if(!best)break;
    const current=pieces[best.i];
    pieces.splice(best.i,1,{...current,to:best.at},{...current,from:best.at});
  }
  if(pieces.length<min||requested!=='auto'&&pieces.length!==goal)
    throw Error(`บทมีจังหวะตัดที่เหมาะสมเพียง ${pieces.length} ฉาก กรุณาเพิ่มประโยคและขึ้นบรรทัดใหม่ระหว่างฉากให้ครบ ${goal} ฉากก่อนผลิต`);
  return pieces;
}
const cut=(s:string,n:number)=>s.slice(0,n).replace(/[\uD800-\uDBFF]$/,'').trim();
const unique=(items:string[])=>[...new Set(items.map(s=>s.trim()).filter(Boolean))];
function cast(pieces:Piece[],story:StoryboardT,plan:CreativePlanT,enabled:boolean) {
  if(!enabled)return [];
  const names=unique(pieces.flatMap(p=>p.shot.characters)).filter(name=>pieces.filter(p=>p.shot.characters.includes(name)).length>1);
  const notes=story.character_notes.split('\n').map(s=>s.split('|').map(v=>cut(v,300)));
  return names.map((name,i)=>{
    const fields=notes.find(parts=>parts[0]===name);
    const detail=(n:number)=>fields?.[n]||'Use the continuity notes';
    const description=cut([name,fields?.slice(1).join(', ')||story.character_notes,plan.identity.characters].join('\n'),2400);
    return {id:numbered('c',i),name,description,build:detail(1),face:detail(2),hair:detail(3),clothes:detail(4),
      color:detail(5),age:fields?.[6]||'unspecified',distinguishing:detail(7)};
  });
}
function subjectMotion(value:string,character:boolean):z.infer<typeof layer>['motion']{
  if(character)return 'breathe';
  if(/ใบไม้|กิ่งไม้|ทุ่งหญ้า|leaves|branch|foliage/i.test(value))return 'sway';
  if(/เมฆ|หมอก|cloud|mist|smoke/i.test(value))return 'drift';
  if(/ลอย|บอลลูน|floating|balloon/i.test(value))return 'float';
  return 'none';
}
function planes({direction,shot}:Piece,s:ParallaxSettingsT,beat:Scene["beat"]):Scene['layers'] {
  // Preserve each separately storyboarded plane. Repeated roles can represent
  // multiple distances, but two descriptions of the same object cannot add depth.
  const groups=new Map<string,string[]>();
  const roles=new Map<string,string>();
  const rest:string[]=[];
  for(const element of unique(direction.elements)){
    const match=/^(background|distant|environment|subject|secondary|foreground)\s*[:：]\s*(.+)/i.exec(element);
    if(match){
      const role=match[1].toLowerCase();
      groups.set(role,unique([...(groups.get(role)||[]),match[2].trim()]));
      roles.set(role,groups.get(role)!.join(', '));
    }else rest.push(element);
  }
  const hero=['hook','climax','reveal'].includes(beat);
  const cap=hero?12:8;
  const candidates=unique([...groups.entries()].flatMap(([role,list])=>role==='background'?[list.join(', ')]:list).concat(rest));
  const count=s.layer_count==='auto'?Math.min(cap,Math.max(3,
    candidates.length>=7?candidates.length:roles.size||Math.min(5,rest.length+1))):s.layer_count;
  if(count>6){
    const plate=roles.get('background')||direction.location;
    const entries=unique(['distant','environment','subject','secondary','foreground'].flatMap(role=>{
      const values=groups.get(role)||[];
      if(role==='environment')return [...values,...rest.slice(0,-1)];
      if(role==='foreground')return [...values,...rest.slice(-1)];
      return values;
    }).filter(v=>v!==plate));
    // A manually requested high count may exceed the writer's brief. Give
    // the director distinct depth bands to resolve against the owner prompt.
    const extra=['far skyline','distant silhouettes','far terrain','back of the set','middle distance',
      'near scenery','hero silhouette and attached props','independent moving subject','near props',
      'near framing objects','closest edge silhouette'];
    const desc=[plate,...entries];
    while(desc.length<count){
      const j=1+Math.floor((desc.length-1)*.5);
      desc.splice(j,0,'Resolve a separate intact group from this shot at '+extra.splice(Math.min(j-1,extra.length-1),1)[0]+'. '+shot.visual);
    }
    if(desc.length>count)desc.splice(count-1,Infinity,desc.slice(count-1).join(', '));
    return desc.map((group,j)=>({
      id:'l'+(j+1),order:j+1,z:count-j,
      description:cut((j?'Intact group '+(j+1)+', original coordinates. ':'Complete opaque plate. Inpaint all occluded areas. ')+group,1200),
      anchor:[.5,.5],scale:1,alpha:j?'rgba':'opaque',
      motion:j?subjectMotion(group,!!groups.get('subject')?.includes(group)&&shot.characters.length>0):'none',
      blur:j===count-1?.85:j===1?.35:0,safe_bound:j?.02:0
    }));
  }
  const order=['background',...(count>=5?['distant']:[]),...(count>=4?['environment']:[]),
    'subject',...(count>=6?['secondary']:[]),'foreground'];
  const other=roles.get('subject')||rest.shift()||shot.subjects?.[0]?.description||shot.visual;
  const near=roles.get('foreground')||rest.pop();
  const environment=roles.get('environment')||rest.join(', ');
  const details:Record<string,string>={
    background:'Complete opaque inpainted plate, clear every occluded region. '+(roles.get('background')||direction.location),
    distant:'Distant intact silhouettes. '+(roles.get('distant')||direction.location),
    environment:'Middle distance set. '+[environment||direction.location,count<5?roles.get('distant'):''].filter(Boolean).join(', '),
    subject:'Primary subject, entire silhouette. '+[other,count<6?roles.get('secondary'):''].filter(Boolean).join(', '),
    secondary:'Independent moving prop or second subject. '+(roles.get('secondary')||shot.subjects?.[1]?.description||shot.action),
    foreground:'Near framing object at a lateral edge. '+(near||direction.composition)
  };
  if(count===3)details.background+=' Include the distant and middle set '+[roles.get('distant'),environment].filter(Boolean).join(', ');
  return order.map((role,j)=>({
    id:'l'+(j+1),order:j+1,z:count-j,description:cut(details[role],1200),anchor:[.5,.5],
    scale:1,alpha:j?'rgba':'opaque',motion:j?subjectMotion(details[role],role==='subject'&&shot.characters.length>0):'none',
    blur:role==='foreground'?.85:role==='distant'?.35:0,safe_bound:j?.02:0
  }));
}
const atmosphere:[Scene['effect'],RegExp][]=[
  ['fireflies',/หิ่งห้อย|firefl/i],['snow',/หิมะ|snow/i],['rain',/ฝนตก|พายุฝน|สายฝน|\brain/i],
  ['embers',/ประกายไฟ|กองไฟ|ember|campfire/i],['smoke',/ควัน|smoke/i],['fog',/หมอก|fog|mist/i],
  ['flicker',/ไฟดับ|ดับลง|ไฟกะพริบ|blackout|flicker/i],['rays',/ลำแสง|แสงลอด|light rays/i],
  ['water',/สายน้ำ|ลำธาร|ระลอก|ทะเล|stream|river|ocean/i],['stars',/ดวงดาว|อวกาศ|กาแล็กซี|stars|galax/i],['dust',/ฝุ่น|dust/i]
];
function moment(text:string){
  if(/รุ่งเช้า|อรุณ|dawn|sunrise/i.test(text))return 'dawn';
  if(/พลบค่ำ|ยามเย็น|อาทิตย์ตก|dusk|sunset/i.test(text))return 'dusk';
  if(/กลางคืน|กลางดึก|ค่ำคืน|night/i.test(text))return 'night';
  if(/กลางวัน|ตอนเที่ยง|daylight|noon/i.test(text))return 'day';
  return 'preserve established lighting';
}
function beatOf(p:Piece,i:number,n:number):Scene['beat']{
  if(!i)return 'hook';
  if(i===n-1)return p.line.beat==='cta'?'cta':'resolution';
  if(p.line.beat==='payoff')return p.from===0?'reveal':'climax';
  if(p.line.beat==='rehook')return i/n<.6?'curiosity':'escalation';
  if(i/n<=.25)return 'context';
  if(i/n>.8)return 'climax';
  return i/n>.6?'escalation':'development';
}
function selectCamera(p:Piece,beat:Scene['beat'],s:ParallaxSettingsT,prior?:Scene):Scene['camera']{
  if(s.camera!=='auto')return s.camera;
  const intent=p.direction.camera+' '+p.shot.camera+' '+p.direction.emotion;
  const rules:[Scene['camera'],RegExp][]=[
    ['focus',/เปลี่ยนโฟกัส|rack focus/i],['tilt',/เงย|ก้ม|tilt/i],['truck_left',/ไปซ้าย|track left/i],
    ['truck_right',/ไปขวา|track right/i],['drift',/ระทึก|ลึกลับ|suspense|drift/i],['hold',/เศร้า|หยุดนิ่ง|still camera|mourning/i],
    ['pan',/แพน|\bpan\b/i],['orbit',/โค้ง|orbit/i],['pull',/ถอย|pull out/i],['depth',/เคลื่อนผ่าน|depth push/i]
  ];
  const candidate=rules.find(([,r])=>r.test(intent))?.[0];
  const narrative:Record<Scene['beat'],Scene['camera']>={
    hook:'push',context:'pan',curiosity:'drift',development:presets[s.style].camera,escalation:'depth',reveal:'pull',
    climax:'reveal',resolution:'hold',cta:'hold'
  };
  const primary=candidate||narrative[beat];
  if(prior?.camera!==primary)return primary;
  return narrative[beat]!==primary?narrative[beat]:primary==='hold'?'drift':'hold';
}
function handoff(a:Scene,b:Scene,direction:Direction):Scene['transition'] {
  const same=a.location_id===b.location_id;
  const shared=a.characters.some(id=>b.characters.includes(id));
  if(same&&a.time_of_day!==b.time_of_day&&!a.time_of_day.includes('preserve')&&!b.time_of_day.includes('preserve'))return 'time_jump';
  if(!same&&b.ambience)return 'j_cut';
  if(!same&&a.ambience)return 'l_cut';
  if(b.beat==='reveal'&&['push','depth'].includes(a.camera))return 'push';
  if(b.beat==='resolution'&&a.emotion!==b.emotion)return 'dissolve';
  if(shared&&same&&/match|ต่อเนื่อง/i.test(direction.transition))return 'match';
  if(/dissolve|ละลาย/i.test(direction.transition)&&same)return 'dissolve';
  if(a.camera===b.camera&&a.camera.startsWith('truck_'))return 'directional';
  return 'cut';
}
function score(beat:Scene['beat'],emotion:string){
  const mood=/ลึกลับ|mystery/i.test(emotion)?'mystery':/ขำ|สนุก|playful|comedy/i.test(emotion)?'playful':
    /ระทึก|suspense/i.test(emotion)?'suspense':/เศร้า|อบอุ่น|emotional/i.test(emotion)?'emotional':'documentary';
  const arc=beat==='hook'?'sparse opening':['climax','reveal'].includes(beat)?'restrained rise and release':
    ['resolution','cta'].includes(beat)?'resolve to quiet tail':'develop the same motif under speech';
  return arc+', original instrumental '+mood+' score, no vocals';
}
function artPrompt(b:BoardT['style_bible'],shot:Shot,d:Direction,action:string,layers:Scene['layers']){
  const brief=[
    'Create one vertical 9:16 keyframe. No lettering, logos, digits or captions. Reserve the bottom quarter for native subtitles, keep focal details inside the center 70%, and fill every edge with 15% extra camera travel.',
    b.art,b.color,b.palette.join(', '),b.depth,b.constraint,
    'Lighting '+cut(b.lighting,140),'Location '+cut(d.location,150),'Framing '+cut(d.shot,100),
    'Composition '+cut(d.composition,180),'Visual subject '+cut(shot.visual,250),
    'Freeze the moment '+cut(action,200),'Maintain shot continuity '+cut(shot.continuity?.from||b.props,120),
    'Compose these separate physical planes, far to near, in one unified image. '
  ].join('\n');
  const perLayer=Math.min(100,Math.floor((4000-brief.length)/layers.length)-3);
  // Full descriptions travel separately to the director. Keep every layer visible in the editable brief.
  return brief+layers.map(l=>cut(l.description,perLayer)).join(' / ');
}

export function makeBoard(row:any):BoardT{
  const settings=ParallaxSettings.parse(row.parallax.settings);
  // The writer's plan has already passed Storyboard and chooseStyle. Match by
  // stable segment ID, never by a user-supplied scene/file path.
  const story:StoryboardT=row.storyboard??row.draft?.storyboard;
  const plan:CreativePlanT=story?.creative??row.creative?.selection?.plan;
  if(!story?.script?.length||!plan?.scenes?.length)throw Error('รอแผนภาพและบทที่ตรวจแล้วก่อนวางฉาก');
  const chapters=story.script.map(line=>{
    const shot=story.shots.find(x=>x.seg===line.id),direction=plan.scenes.find(x=>x.seg===line.id);
    if(!shot||!direction)throw Error('แผนภาพไม่ครบตามบท กรุณาตรวจฉาก '+line.id);
    return {line,shot,direction};
  });
  const pieces=split(chapters,settings),characters=cast(pieces,story,plan,settings.consistency);
  const locations=unique(pieces.map(p=>p.direction.location));
  const style_bible={...presets[settings.style],
    lighting:plan.identity.lighting,locations:plan.identity.locations,props:plan.identity.props,
    direction:plan.identity.direction,palette:plan.identity.palette
  };
  const title=String(row.draft?.title_th||'').trim();
  if(settings.style==='custom'&&settings.custom_style)style_bible.art+=' '+settings.custom_style;
  const scenes:Scene[]=[];
  for(const [i,p] of pieces.entries()){
    const {line,shot,direction:d,from,to}=p;
    const text=line.text.slice(from,to).trim(),beat=beatOf(p,i,pieces.length);
    const group=pieces.filter(x=>x.line.id===line.id);
    const events=[...d.events].sort((a,b)=>a.at-b.at);
    const momentAt=(from+to)/(2*line.text.length);
    const action=group.length>1&&events.length>=group.length
      ? events[Math.floor(group.indexOf(p)*events.length/group.length)].action
      : events.filter(event=>event.at<=momentAt).at(-1)?.action||shot.action;
    const visual=cut(shot.visual+' · '+action,2000);
    const context=visual+' '+text+' '+d.location;
    const layers=planes(p,settings,beat);
    const cue=d.sound.cues.find(c=>{const a=cueAt(line,c);return a>=from&&a+c.word.length<=to;});
    const word=cue?.word||keyword(text);
    // Worker matches occurrences against the compact per-shot transcript.
    const prefix=cue?line.text.slice(from,cueAt(line,cue)).replace(/\s/g,''):'';
    const compact=text.replace(/\s/g,''),spoken=word.replace(/\s/g,'');
    let occurrence=0;
    for(let at=compact.indexOf(spoken);at>=0&&at<prefix.length&&occurrence<20;at=compact.indexOf(spoken,at+1))occurrence++;
    const sound=settings.sfx&&story.sound_policy?.mode!=='quiet'?cue?.prompt||'':'';
    const allowed=settings.atmosphere&&from===0;
    const vfx=allowed?atmosphere.find(([,rule])=>rule.test(context))?.[0]||'none':'none';
    const ids=characters.filter(c=>shot.characters.includes(c.name)).map(c=>c.id);
    scenes.push({
      id:numbered('s',i),beat,source_id:line.id,source_beat:line.beat,text,visual,prompt:artPrompt(style_bible,shot,d,action,layers),
      characters:ids,location:d.location,location_id:numbered('p',locations.indexOf(d.location)),time_of_day:moment(context),
      emotion:d.emotion,shot:d.shot,angle:shot.camera,duration:0,start:0,end:0,camera:selectCamera(p,beat,settings,scenes[i-1]),
      transition:'cut',transition_in:'cut',effect:vfx===scenes[i-1]?.effect?'none':vfx,keyword:word,keyword_occurrence:occurrence,layers,
      ...(i===0&&title&&title.length<=64?{overlay:{kind:'title' as const,text:title}}:{}),
      sfx:d.sound.decision==='effects'?sound:'',ambience:d.sound.decision==='ambience'?sound:'',
      music:settings.music?score(beat,d.emotion):'',references:[],voice_direction:voice(text,beat,word),
      continuity:shot.continuity?[shot.continuity.from,shot.continuity.to].join(' → '):plan.identity.props,
      qa:['Keep the referenced subjects and color keys','Preserve occluded background and alpha edges','Check safe zone and depth order']
    });
  }
  // No back-to-back surprise cuts. Keep the final frame unobscured.
  if(settings.transitions)for(let i=0;i<scenes.length-1;i++){
    if(i===0||scenes[i-1].transition==='cut')scenes[i].transition=handoff(scenes[i],scenes[i+1],pieces[i].direction);
  }
  return Board.parse({version:1,settings,style_bible,characters,scenes});
}
