// Only exact model IDs. A Models API listing establishes access, not reasoning support.
// Sources, API-specific restrictions and review date: docs/lemo/visual-audit/README.md.
import {z} from 'zod';

export const Effort=z.enum(['auto','none','minimal','low','medium','high','xhigh','max']);
export type Workflow='writing'|'drawing';
type Provider='openai'|'gemini'|'anthropic';
const basic=['low','medium','high'];
const extended=[...basic,'xhigh'];
const full=[...extended,'max'];
const rules: Record<Provider,Map<string,string[]>>={openai:new Map(),gemini:new Map(),anthropic:new Map()};
function group(provider:Provider, ids:string[], levels:string[]){
  for(const id of ids)rules[provider].set(id,levels);
}
group('openai',['gpt-6.3-astra','gpt-6.2-astra','gpt-6.2-sol','gpt-6.1-sol','gpt-6-astra'],full);
group('openai',['gpt-6.1-terra','gpt-6-luna','gpt-6-sol','gpt-5.6-luna','gpt-5.6-sol','gpt-5.6-terra'],['none',...full]);
group('openai',['gpt-5.5','gpt-5.4','gpt-5.4-mini','gpt-5.4-nano','gpt-5.2'],['none',...extended]);
group('openai',['gpt-5.1'],['none',...basic]);

group('gemini',['gemini-4-hydrogen','gemini-4-neon'],extended);
group('gemini',['gemini-2.5-flash-lite','gemini-4-argon','gemini-4-carbon','gemini-3.8-flash','gemini-3.1-pro-preview'],basic);
group('gemini',['gemini-3.6-flash','gemini-3.5-flash-lite','gemini-3.1-flash-lite','gemini-3-flash-preview'],['minimal',...basic]);
group('gemini',['gemini-3-pro-preview'],['low','high']);
// Models exposing a budget or no confirmed generateContent level use provider defaults.
group('gemini',['gemini-2.5-flash','gemini-2.5-pro','gemini-3.1-flash-lite-preview',
  'gemini-3.5-flash','gemini-3.7-flash'],['auto']);

group('anthropic',['claude-fable-5-2','claude-mythos-5-2','claude-fable-5-1','claude-mythos-5-1',
  'claude-fable-5','claude-mythos-5','claude-opus-5-6','claude-opus-5-5','claude-opus-5','claude-opus-4-8','claude-opus-4-7',
  'claude-sonnet-5-6','claude-sonnet-5-5','claude-sonnet-5','claude-haiku-5-5'],full);
group('anthropic',['claude-opus-4-6','claude-sonnet-4-6','claude-mythos-preview'],[...basic,'max']);
group('anthropic',['claude-opus-4-5','claude-opus-4-5-20251101'],basic);
group('anthropic',['claude-sonnet-4-5','claude-haiku-4-5','claude-sonnet-4-5-20250929','claude-haiku-4-5-20251001'],['auto']);

// Exact IDs with documented levels for one provider (used by the provider × level tests).
export const documentedModels=(provider:Provider)=>[...rules[provider].keys()];

// Classic runs every brain inside the Studio planner, which has a Gemini adapter.
// Lemo and Parallax keep their existing writer providers until their owners opt in.
export type Planner='lemo'|'classic';
export function levels(provider:Provider, model:string, workflow:Workflow, planner:Planner='lemo'):string[]{
  if(workflow==='writing' && provider==='gemini' && planner!=='classic')return [];
  const values=rules[provider].get(model);
  if(!values)return [];
  // Existing Claude and Gemini jobs omit the effort field. Keep that choice
  // explicit and omit the wire parameter for provider-default execution.
  if(provider!=='openai'&&!values.includes('auto'))return [...values,'auto'];
  // The planner must be able to use web search. Never disable reasoning there.
  return workflow==='writing'?values.filter(x=>x!=='none'):[...values];
}

// Defaults apply only when choosing a drawing model for a new draft.
// Never upgrade to max or infer capabilities from a similar model name.
export function drawingDefault(provider:Provider,model:string){
  const allowed=levels(provider,model,'drawing');
  return ['xhigh','high','auto','medium','low'].find(level=>allowed.includes(level));
}

export function drawingOptions(provider:Provider,model:string){
  return {drawing_levels:levels(provider,model,'drawing'),drawing_default:drawingDefault(provider,model)};
}

export function checkEffort(brain:{provider:Provider;model:string;reasoning?:string},workflow:Workflow,planner:Planner='lemo'){
  if(!brain.reasoning||!levels(brain.provider,brain.model,workflow,planner).includes(brain.reasoning))
    throw Error((workflow==='writing'?'สมองเขียนบท':'สมองวาดฉาก')+' · '+brain.model+' ไม่รองรับระดับ '+(brain.reasoning||'ที่เลือก')+' กรุณาเลือกใหม่');
}
