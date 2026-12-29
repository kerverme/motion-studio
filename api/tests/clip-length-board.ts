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
