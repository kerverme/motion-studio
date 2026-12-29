// Wire helpers for the Studio planner's Claude and Gemini adapters. The planner keeps
// one provider-neutral tool list; these helpers only translate requests and receipts.

// Output ceilings per request, including reasoning tokens. Claude replies are streamed, so a
// thinking model has room for its reasoning plus a complete plan_story with the creative plan.
export const OUTPUT_LIMITS={
  openai:{writing:24000,drawing:16000},
  anthropic:{writing:32000,drawing:32000},
  gemini:{writing:24000,drawing:32000},
} as const;

// Exact IDs that accept thinking {type:'adaptive'} (Claude 4.6 and later families).
// Older or unknown IDs omit the field and keep the provider default.
const ADAPTIVE=new Set(['claude-fable-5-2','claude-mythos-5-2','claude-fable-5-1','claude-mythos-5-1','claude-fable-5','claude-mythos-5',
  'claude-opus-5-6','claude-opus-5-5','claude-opus-5','claude-opus-4-8','claude-opus-4-7','claude-opus-4-6',
  'claude-sonnet-5-6','claude-sonnet-5-5','claude-sonnet-5','claude-sonnet-4-6','claude-haiku-5-5']);
export const adaptiveThinking=(model:string)=>ADAPTIVE.has(model);
// These models check that a replayed thinking block belongs to an unchanged prefix. Studio
// asks the API to drop a block that no longer matches (beta thinking-binding-controls-2026-08-01)
// instead of failing the request; the visible tool calls and results stay in the transcript.
const BOUND=new Set(['claude-fable-5-2','claude-mythos-5-2','claude-fable-5-1','claude-mythos-5-1','claude-opus-5-6','claude-opus-5-5',
  'claude-sonnet-5-6','claude-sonnet-5-5','claude-haiku-5-5']);
export const boundThinking=(model:string)=>BOUND.has(model);
// These models think even when a request omits `thinking`, and reject a forced tool_choice
// while thinking (HTTP 400). Studio asks for the tool in text instead.
const THINKS=new Set(['claude-fable-5-2','claude-mythos-5-2','claude-fable-5-1','claude-mythos-5-1','claude-fable-5','claude-mythos-5',
  'claude-opus-5-6','claude-opus-5-5','claude-opus-5','claude-sonnet-5-6','claude-sonnet-5-5','claude-sonnet-5','claude-haiku-5-5']);
export const thinksByDefault=(model:string)=>THINKS.has(model);

// Tool calls of a Claude reply. A reply that stopped at max_tokens can end inside its last
// block: when that block is a tool call, its input is incomplete and must not be run.
export function claudeToolUses(resp:any){
  const content:any[]=resp?.content||[];
  return content.flatMap((b:any,i:number)=>b?.type!=='tool_use'?[]:[{id:b.id,name:b.name,
    input:resp?.stop_reason==='max_tokens'&&i===content.length-1?{__truncated:true}:b.input}]);
}

type Tool={name:string;description:string;input_schema:any};
export const geminiTools=(tools:Tool[])=>tools.length?[{functionDeclarations:tools.map(t=>({name:t.name,description:t.description,parametersJsonSchema:t.input_schema}))}]:undefined;

// Studio composes user turns as {role,content}; Gemini expects {role,parts}. Adjacent
// turns of the same role are joined so a tool response and a note form one user turn.
export function geminiContents(list:any[]){
  const out:any[]=[];
  for(const item of list){
    let turn=item;
    if(!Array.isArray(item?.parts)){
      const content=item?.content;
      const parts=typeof content==='string'?[{text:content}]:Array.isArray(content)?content.map((c:any)=>
        c.type==='text'||c.type==='input_text'?{text:c.text}:
        c.type==='image'?{inlineData:{mimeType:c.source?.media_type||'image/jpeg',data:c.source?.data}}:
        c.type==='input_image'?imagePart(c.image_url):{text:JSON.stringify(c)}):[{text:String(content??'')}];
      turn={role:item?.role==='assistant'||item?.role==='model'?'model':'user',parts};
    }
    const last=out.at(-1);
    if(last&&last.role===turn.role&&turn.role==='user')last.parts=[...last.parts,...turn.parts];
    else out.push({role:turn.role,parts:[...turn.parts]});
  }
  return out;
}
export function imagePart(data:string){
  const uri=data.startsWith('data:');
  return {inlineData:{mimeType:uri?data.slice(5,data.indexOf(';')):'image/jpeg',data:uri?data.slice(data.indexOf(',')+1):data}};
}

export function geminiUsage(meta:any){
  const prompt=Number(meta?.promptTokenCount||0),cached=Number(meta?.cachedContentTokenCount||0);
  // Thinking tokens are billed as output. Prompt tokens include implicitly cached tokens.
  return {input_tokens:Math.max(0,prompt-cached),output_tokens:Number(meta?.candidatesTokenCount||0)+Number(meta?.thoughtsTokenCount||0),
    cache_read_input_tokens:cached,cache_creation_input_tokens:0};
}

// fetch gives up after five minutes without a byte, and Gemini sends nothing before the whole answer is written. Google's own library
// (@google/genai) switches that limit off in the same way. The time limit of the request stays: Google ends one after ten minutes too.
const patient={dispatch:(options:object,handler:object)=>
  (globalThis as any)[Symbol.for('undici.globalDispatcher.1')].dispatch({...options,headersTimeout:0,bodyTimeout:0},handler)};

// One POST per call. A 429 or any other failure is returned to the planner, which
// records it and stops; an unknown outcome is never sent again automatically.
export async function geminiRequest(body:any,model:string,options:{apiKey?:string;baseUrl?:string;fetch?:typeof fetch;timeoutMs?:number}){
  if(!options.apiKey)throw new Error('GEMINI_API_KEY is not set on motion-api');
  if(!/^gemini-[a-z0-9.-]{1,110}$/.test(model))throw new Error('Gemini model id is invalid');
  const base=(options.baseUrl||'https://generativelanguage.googleapis.com').replace(/\/$/,'');
  const request=options.fetch??fetch;
  const r=await request(`${base}/v1beta/models/${model}:generateContent`,{method:'POST',redirect:'error',
    headers:{'x-goog-api-key':options.apiKey,'content-type':'application/json'},body:JSON.stringify(body),
    signal:AbortSignal.timeout(options.timeoutMs??600_000),dispatcher:patient} as RequestInit);
  const j:any=await r.json().catch(()=>({}));
  if(!r.ok)throw new Error(`Gemini ${r.status}: ${String(j.error?.message||'').slice(0,300)}`);
  return j;
}
