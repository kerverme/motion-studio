import {isDeepStrictEqual} from 'node:util';
import type pg from 'pg';
import {KEPT_TYPOGRAPHY,LEMO_TYPOGRAPHY_VERSION} from './creative.js';

// A new version of a Lemo clip draws and pays only for the scenes that change. The worker decides that by the same
// comparison in lemo-worker/lemo_worker/previous.py. Change both together.
export type SceneState='kept'|'requested'|'edited'|'unfinished';
type Job={id:string;error:string|null;package:any;stage_results:any};
type DB=pg.Pool|pg.PoolClient;

/** The newest movie of every finished scene. While a text repair runs, it has the others only in its copy of the old result. */
export function finishedScenes(job:Job){
  const stages=job.stage_results||{};
  return new Map<string,any>([stages.TYPOGRAPHY_REPAIR?.previous,stages].flatMap(s=>s?.LEMO_RENDER?.scenes||[]).map((s:any)=>[s.seg,s]));
}

/** This version of a clip and the ones before it, newest first. */
async function* versions(db:DB,id:string):AsyncGenerator<Job>{
  for(let next=id;next;){
    const job=(await db.query('SELECT id,error,package,stage_results FROM jobs WHERE id=$1',[next])).rows[0];
    if(!job)return;
    yield job;
    next=job.package?.creative?.reference_job;
  }
}

/** The job whose pictures a new version continues from. A version that stopped before its first picture shows those of the one before it. */
export async function pictureSource(db:DB,id:string):Promise<Job|undefined>{
  let first:Job|undefined;
  for await(const job of versions(db,id)){
    if(finishedScenes(job).size)return job;
    first??=job;
  }
  return first;
}

/** For each planned scene the version that has its newest movie, or an open request for one. A version that stopped does not have
 *  every movie it was going to keep. Those are looked for in the versions before it. Versions from the release before this one also
 *  list requests which an earlier version has already answered. */
export async function lastDrawn(db:DB,creative:any):Promise<Map<string,Job>|null>{
  const found=new Map<string,Job>();let first:Job|undefined,wanted:string[]=creative.selection.plan.scenes.map((s:any)=>s.seg);
  for await(const job of versions(db,creative.reference_job)){
    first??=job;
    const movies=finishedScenes(job),requests=job.package.creative.scene_repairs||{};
    for(const seg of wanted){
      const later=found.get(seg);
      if(later?movies.has(seg)&&answers(movies.get(seg),job.package,later.package,seg):movies.has(seg)||requests[seg])found.set(seg,job);
    }
    wanted=wanted.filter(seg=>!movies.has(seg));
    if(!wanted.length)break;
  }
  if(!first)return null;
  // Nobody has drawn these yet.
  for(const seg of wanted)if(!found.has(seg))found.set(seg,first);
  return found;
}

const nonce=(pkg:any,seg:string)=>pkg.creative.scene_nonces?.[seg]??null;

/** Whether this movie of an earlier version is the picture that a later version asked for: the same request, but not where it starts from. */
function answers(movie:any,before:any,pkg:any,seg:string){
  return nonce(before,seg)===nonce(pkg,seg)&&movie.source_key!==pkg.creative.scene_repairs[seg].source_key;
}

/** What a picture of a story in one world shows of its world. The other fields are about words and sound. */
function painted(world:any){
  if(!world)return null;
  const {beds,refrain,idea,measure:{badge,unit,...measure},...rest}=world;
  return {...rest,measure};
}

function ingredients(pkg:any,seg:string){
  const creative=pkg.creative,plan=creative.selection.plan,i=plan.scenes.findIndex((s:any)=>s.seg===seg);
  if(i<0)return null;
  // Its sound is mixed later, its words are written over it, and Studio makes cuts and dissolves itself.
  const {sound,transition,lettering,hush,rest,...direction}=plan.scenes[i];
  return {
    drawn:{direction,line:pkg.script.find((line:any)=>line.id===seg)??null,identity:plan.identity,style:creative.selection.selected.id,
      voice:pkg.voice??null,visual_version:creative.visual_version||1,world:painted(plan.world),stage_version:creative.stage_version??null},
    // Only a match cut is drawn, into the scenes on both sides of it. In a story that stays in one world the camera marks make it.
    matches:plan.world?[]:[i-1,i].filter(j=>plan.scenes[j]?.transition==='match cut'),
  };
}

export function sceneStates(pkg:any,drawn:Map<string,Job>):{seg:string;state:SceneState}[]{
  const next=JSON.parse(JSON.stringify(pkg));
  return next.creative.selection.plan.scenes.map(({seg}:any)=>{
    const job=drawn.get(seg)!,before=job.package,now=ingredients(next,seg)!,old=ingredients(before,seg);
    const state=nonce(next,seg)!==nonce(before,seg)?'requested'
      :!old||!isDeepStrictEqual(now.drawn,old.drawn)||now.matches.some(j=>!old.matches.includes(j))?'edited'
      :finishedScenes(job).has(seg)?'kept':'unfinished';
    return {seg,state};
  });
}

/** What a new picture of a scene starts from: the picture in the clip, or the request that never became one. */
export function startingPoint(job:Job,seg:string){
  const seen=finishedScenes(job).get(seg);
  return seen?{source_key:seen.source_key,video_key:seen.video_key}:job.package.creative.scene_repairs?.[seg];
}

/** What the approved job of a new version takes over from the versions before it, besides the finished movies. */
export function continuation(pkg:any,drawn:Map<string,Job>){
  const states=sceneStates(pkg,drawn);
  const scene_repairs=Object.fromEntries(states.filter(({state})=>state!=='kept').flatMap(({seg,state})=>{
    // An unfinished scene repeats its request to the letter, because the answer may be paid for already.
    const entry=state==='requested'?pkg.creative.scene_repairs?.[seg]:startingPoint(drawn.get(seg)!,seg);
    return entry?[[seg,state==='edited'?{...entry,edited:true}:entry]]:[];
  }));
  // The text rules are part of every drawing request. Keep them where a paid answer may still wait for its scene.
  const open=states.find(({state})=>state==='unfinished'),job=open&&drawn.get(open.seg);
  const text=job?.stage_results?.TYPOGRAPHY_REPAIR?.version??job?.package.creative.typography_version;
  const typography_version=KEPT_TYPOGRAPHY.includes(text)?text:LEMO_TYPOGRAPHY_VERSION;
  return {scene_repairs,typography_version};
}
