import {readFileSync} from 'node:fs';

const {creative:direction}=JSON.parse(readFileSync(new URL('../../lemo-worker/tests/fixtures/nik.json',import.meta.url),'utf8'));
/** Narration of `n` characters. */
export const words=(n:number)=>'ก'.repeat(n);
/** A complete invented plan: a hook of 40 characters and `count - 1` more segments of `chars` characters. */
export const board=(count:number,chars:number)=>{
  const script=Array.from({length:count},(_,i)=>({id:'s'+(i+1),text:words(i?chars:40),
    beat:!i?'hook':i===count-1?'cta':i===count-2?'payoff':(count-i)%2?'rehook':'info'}));
  return {script,character_notes:'A quiet scene with no characters.',
    shots:script.map(s=>({seg:s.id,visual:'Light moves over the surface of the water.',camera:'Wide shot',action:'The reflection moves.',characters:[]})),
    creative:{...direction,scenes:script.map(s=>({...direction.scenes[0],seg:s.id,sound:{decision:'silence',reason:'No effect is needed.',cues:[]}}))}};
};

const EFFECTS=['small water splash on a pond','soft wind over the reeds','wooden boat knock on a pier','bell of a far temple'];
/** The same plan with everything that a draft of today asks for: a thread through the story, movement, subjects and layouts, and
 * `cues` sounds in each of the first `loud` scenes. */
export const directed=(count:number,chars:number,{loud=count,cues=1}={})=>{
  const b=board(count,chars);
  return {...b,sound_policy:{mode:'designed'},
    narrative:{premise:'Light changes on the water',central_question:'Why does it change?',throughline:'The light is followed',payoff:'The answer is the wind'},
    shots:b.shots.map((s,i)=>({...s,layout:!i?'hook':i===count-1?'outro':i%2?'illustration':'list',subjects:[{id:'light',description:'Light on the surface of the water'}],
      continuity:{from:'The light rests on the water',to:'The light moves on to the next place'},
      motion_beats:[{start:0,end:.5,action:'The reflection moves to the left',purpose:'Show the change'},{start:.5,end:1,action:'The reflection breaks up',purpose:'Show the wind'}]})),
    creative:{...b.creative,scenes:b.creative.scenes.map((s:any,i:number)=>i>=loud?s:{...s,sound:{decision:'effects',reason:'A sound is heard.',
      cues:Array.from({length:cues},(_,k)=>({id:'c'+k,word:'กก',occurrence:k*3,offset:0,gain:.35,duration:1,prompt:EFFECTS[(i+k)%4],action:'A drop hits the water in the picture'}))}})}};
};
