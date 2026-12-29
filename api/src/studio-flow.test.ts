import { readFileSync } from 'node:fs';
import { CreativeSettings } from './creative.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

// Provider configuration is read on module load. No external requests are made.
process.env.MOTION_LLM_PROVIDER = 'openai';
process.env.OPENAI_API_KEY = 'mock-key';
process.env.MOTION_OPENAI_WEB_SEARCH = 'true';
delete process.env.FIRECRAWL_API_KEY;
const { registerStudio, Draft } = await import('../tests/studio-fixture.js');

for (const scenario of ['preview', 'max', 'source', 'budget-source', 'slow', 'hard-and-slow', 'budget', 'budget-repair', 'seven-looks', 'stays-slow']) test({
  max: 'Classic sends selected max only after the storyboard and keeps the writer on high',
  preview: 'pump saves one actor and shot at a time, then requires a later preview review turn',
  'budget-source': 'a response crossing the budget cannot dispatch another paid source verification',
  budget: 'crossing the token cap on the last scene repair preserves reviewable metadata and never creates a new provider request',
  'budget-repair': 'a draft whose budget ends while a scene still has to be repaired does not claim that its pictures are ready for the owner',
  'seven-looks': 'pictures that only need a look after the seventh submission are left to the owner, with the texts that were accepted',
  'hard-and-slow': 'repairs runtime and frame-budget errors one shot at a time and reviews the updated previews',
  source: 'missing source repair delivers evidence before metadata can become ready',
  slow: 'slow scenes get repaired even when the token budget would force a submit',
  'stays-slow': 'changing frame timings cannot keep the planner retrying the same slow scenes',
}[scenario]!, async () => {
  const repair = scenario === 'source' || scenario === 'budget-source';
  const staysSlow = scenario === 'stays-slow';
  const classic = scenario === 'preview'||scenario === 'max';
  const drawingLevel = scenario === 'max'?'max':'xhigh';
  const slow = !repair && !classic && scenario !== 'seven-looks';
  const script = [
    { id: 'open', beat: 'hook', text: 'คนชื่อ เบล ในประเทศไทย มีกี่คน' },
    ...['market', 'glasses', 'monkey', 'reveal'].map(id => ({ id, beat: 'rehook', text: 'แต่เดี๋ยวก่อน เรื่องของเบลยังไม่จบ เราจะตามไปดูที่ตลาด เมื่อแว่นหายไปแล้วใครกันที่เก็บได้ ลองสังเกตคนรอบตัวให้ดี เพราะคำตอบอาจอยู่ใกล้กว่าที่คิด' })),
    { id: 'end', beat: 'cta', text: 'ถ้าคุณเป็นเบล จะเริ่มตามหาจากตรงไหน ลองเล่าในคอมเมนต์ให้ฟังหน่อย' },
  ];
  const motionBeats = [
    {start:0, end:0.5, action:'Bell points toward the glasses', purpose:'Show where the object went'},
    {start:0.5, end:1, action:'Bell picks up the glasses', purpose:'Reveal who found the object'},
  ];
  const plan = {
    script,
    shots: script.map(s => ({
      seg: s.id, visual: 'Market scene with a monkey and the missing glasses', action: 'Bell reaches for glasses', camera: 'Medium tracking shot', characters: ['เบล'],
      ...(slow ? {continuity:{from:'Bell is looking for the glasses', to:'Bell finds a clue and follows it'}, motion_beats:motionBeats} : {}),
    })),
    character_notes: 'Bell has a long face and distinct hairline.',
    ...(slow ? {
      narrative:{premise:'Bell loses the glasses in a market', central_question:'Where did the glasses go?', throughline:'Bell follows the clues to find the glasses', payoff:'Bell sees who picked up the glasses'},
      sound_policy:{mode:'quiet', owner_quote:'งด SFX'},
    } : {}),
  };
  if(classic){
    const {creative}=JSON.parse(readFileSync(new URL('../../lemo-worker/tests/fixtures/nik.json',import.meta.url),'utf8'));
    creative.scenes=script.map(s=>({...creative.scenes[0],seg:s.id,sound:{decision:'silence',reason:'No effects required',cues:[]}}));
    Object.assign(plan,{creative});
  }
  const submitted = Draft.parse({ title_th: 'แว่นของเบลหายไปไหน', format: 'mystery', script,
    scenes: script.map(s => ({ seg: s.id, type: 'custom', code: 'def draw(c,t,p):\n  c.grad("sky","cream")\n  c.person("เบล",450,700,250)' })),
    art: 'def ground(c):\n  c.rect(0,1200,1080,720,"cream")',
    cast: [{ name: 'เบล', portrait_code: 'def draw(c,t,p):\n  c.ellipse(0,0,80,110,"tan")' }],
    sources: [{ url: 'https://example.org/research', publisher: 'Example', published: String(new Date().getUTCFullYear()), claim: 'ไม่มีข้อมูลจำนวนคนชื่อเบล', confidence: 'low' }],
    claims: [{ text: 'เบลเป็นชื่อของตัวละครสมมติ', kind: 'assumption', source_ids: [] }],
    captions: { facebook: 'เบล', instagram: 'เบล', tiktok: 'เบล', youtube: 'เบล', twitter: 'เบล' },
    ...(slow ? {motion_review:'open shows Bell pointing out the glasses, then picking them up. There are no long holds.'} : {}),
  });
  const look = { hairstyle: 'short', hair_color: [20, 25, 30], skin: [200, 150, 120], top: 'shirt', top_color: [5, 70, 160], bottom: 'pants', bottom_color: [10, 10, 10], glasses: 'none', accessories: [], accessory_color: [0, 0, 0] };
  let shown: any[] = [];
  let status = 'queued', calls = 0, previews = 0, finalAtCall = 0, persistedPlan: unknown, finalDraft: any, verificationCalls = 0;
  let problems: string[] = [], failure = '';
  let roundState: any;
  const checkpoints: any[] = [];
  let resolveDone!: () => void;
  const done = new Promise<void>(resolve => { resolveDone = resolve; });
  const row = { id: '10000000-0000-0000-0000-000000000001', topic: 'เรื่องเบล', model: 'gpt-6.2-sol', reasoning: 'high', characters: [{ id: '20000000-0000-0000-0000-000000000001', name: 'เบล', look }], style: 'classic', auto_produce: false, ...(slow ? {director_version:1, note:'งด SFX'} : {}) };
  if(classic)Object.assign(row,{creative:{engine:'classic',settings:CreativeSettings.parse({engine:'classic'}),drawing_reasoning:drawingLevel}});
  const requests: any[] = [];
  let fetchError: unknown;
  const sql: string[] = [];
  const pool = { query: async (query: string, args: any[] = []) => {
    sql.push(query);
    if (query.includes("WHERE status IN ('researching','writing')")) return { rows: [], rowCount: 0 };
    if (query.includes("WITH candidates AS")) return { rows: status === 'queued' ? [{ id: row.id }] : [] };
    if (query.startsWith('SELECT removed_at FROM drafts')) return {rows:[{removed_at:null}]};
    if (query.startsWith('SELECT * FROM drafts WHERE id=')) return { rows: [{ ...row, status }] };
    if (query.startsWith('SELECT id, draft FROM drafts')) return { rows: [] };
    if (query.includes('FROM planner_spend_caps')) return { rows: [] }; // no spending maximum
    if (query.startsWith('SELECT reference_image, thumb')) return { rows: [{ reference_image: 'data:image/jpeg;base64,cmVmZXJlbmNl', thumb: null }] };
    if (query.startsWith('INSERT INTO art_checks')) {
      previews++; assert.equal(calls >= 11, true, 'cannot preview before all incremental assets are saved');
      const payload = JSON.parse(args[1]);
      assert.equal(JSON.stringify(payload).includes('cmVmZXJlbmNl'), false, 'original photos stay out of worker payload');
      assert.ok(payload.cast[0].portrait_code);
      assert.equal(payload.opening_frame_cover,true);
      shown = payload.scenes;
      return { rows: [{ id: `check-${previews}` }] };
    }
    if (query.startsWith('SELECT status, result FROM art_checks')) {
      const scenes = script.map(({id}) => {
        const failed = slow && (previews === 1 || staysSlow) && ['open', 'market'].includes(id);
        return {
          seg: id,
          errors: failed && id==='open' && scenario==='hard-and-slow' ? ['ellipse() missing required fill color'] : failed ? [`drawing is slow (${id === 'open' ? 1966 + previews : 3332 + previews} ms per frame); use fewer shapes or smaller loops`] : [],
          frames: Array(id === script[0].id ? 3 : 2).fill('ZnJhbWU='),
          ...(slow && !failed ? {motion:{complete:true, samples:2}, motion_strip:'ZnJhbWU='} : {}),
        };
      });
      return {rows:[{status:'done', result:{scenes}}]};
    }
    if (query.startsWith('UPDATE drafts SET artwork=')) { checkpoints.push(JSON.parse(args[1])); if (args[2]) problems = JSON.parse(args[2]); return {rows:[],rowCount:1}; }
    if (query.startsWith('UPDATE drafts SET creative=')) { assert.equal(JSON.parse(args[1]).drawing_reasoning,drawingLevel); return {rows:[],rowCount:1}; }
    if (query.startsWith('UPDATE drafts SET storyboard=')) { persistedPlan = JSON.parse(args[1]); status = 'writing'; }
    else if (query.startsWith("UPDATE drafts SET status='researching'")) status = 'researching';
    else if (query.startsWith("UPDATE drafts SET status='writing'")) status = 'writing';
    else if (query.startsWith('UPDATE drafts SET draft=')) { status = args[4]; finalDraft = JSON.parse(args[1]); finalAtCall = calls; resolveDone(); }
    else if (query.startsWith("UPDATE drafts SET status='failed'")) { status = 'failed'; failure = args[1]; resolveDone(); }
    else if (query.startsWith('UPDATE drafts SET planner_checkpoint=$2,')) roundState=JSON.parse(args[1]).state;
    else if (query.startsWith('UPDATE drafts SET problems')) problems = JSON.parse(args[1]);
    else if (!query.startsWith('UPDATE drafts SET planner_checkpoint') && !query.startsWith('UPDATE drafts SET log') && !query.startsWith('UPDATE drafts SET usage')) throw new Error('Unexpected SQL: ' + query);
    return { rows: [], rowCount: 1 };
  } };
  const nativeFetch = globalThis.fetch, nativeTimeout = globalThis.setTimeout;
  const timeout = nativeTimeout(() => resolveDone(), 5000);
  const tool = (name: string, input: unknown, id: string) => ({ type: 'function_call', name, call_id: id, arguments: JSON.stringify(input) });
  globalThis.fetch = async (_url, init) => {
    try {
    const body = JSON.parse(String(init?.body)); requests.push(body);
    if(String(body.instructions).startsWith('You verify source pages')) {
      verificationCalls++;
      return new Response(JSON.stringify({id:'resp_verify',status:'completed',output:[{type:'web_search_call',status:'completed',action:{type:'open_page',url:'https://official.example/new-data'}},{type:'message',status:'completed',content:[{type:'output_text',text:'SOURCE CHECK: no official nickname count is published.'}]}],usage:{input_tokens:50,output_tokens:20}}),{status:200});
    }
    calls++;
    assert.equal(body.background, true);
    assert.equal(body.parallel_tool_calls, false);
    assert.ok(body.max_tool_calls <= 3);
    assert.equal(body.max_output_tokens, calls <= 2 ? 24000 : 16000);
    assert.equal(body.reasoning.effort, classic && calls>2 ? drawingLevel : 'high');
    assert.equal(body.model, row.model);
    if (calls >= 3) {
      if(calls<11) assert.ok(body.tools.some((t:any)=>t.name==='read_page'));
      // This script has no payoff: the plan result says so once, and the draft still becomes ready.
      if(calls===3) assert.match(JSON.parse(body.input.find((i:any)=>i.type==='function_call_output'&&i.call_id==='plan').output).note,/"payoff"/);
      const submit = body.tools.find((t:any)=>t.name==='submit_episode');
      if(submit) for (const key of ['script','cast','scenes','art']) assert.equal(key in submit.parameters.properties,false);
      if(calls===11){
        assert.deepEqual(body.tool_choice,{type:'function',name:'submit_episode'},'complete art must submit before any further research');
        assert.ok(!body.tools.some((t:any)=>t.name==='read_page'));
      }
    }
    let output: any[];
    if (calls === 1) output = [tool('submit_episode', submitted, 'too-early')];
    else if (calls === 2) {
      assert.ok(body.input.some((i: any) => i.type === 'function_call_output' && i.call_id === 'too-early' && i.output.includes('First call plan_story')));
      output = [{ type: 'web_search_call', status: 'completed', action: { type: 'open_page', url: 'https://example.org/research' } }, tool('plan_story', plan, 'plan')];
    } else if (calls === 3) output = [tool('draw_character', {character:{...submitted.cast[0],portrait_description:'A long-faced person with a distinct hairline'}}, 'actor')];
    else if (calls === 4) output = [tool('save_art', {art:submitted.art}, 'helpers')];
    else if (calls >= 5 && calls <= 10) output = [tool('draw_scene', {scene:submitted.scenes[calls-5]}, 'scene-'+calls)];
    else if (calls === 11) {
      const {art,cast,scenes,script:lockedScript,...metadata}=submitted;
      assert.equal(checkpoints.at(-1).scenes.length,6);
      output = Array.from({length:scenario==='seven-looks'?7:2},(_,i)=>tool('submit_episode',metadata,'draw-'+i));
    } else if (calls === 12) {
      assert.equal(status, 'writing', 'two submits in the same turn must not bypass visual review');
      if (slow) {
        assert.deepEqual(body.tool_choice, {type:'function', name:'draw_scene'});
        assert.deepEqual(body.tools.map((t:any)=>t.name),['draw_scene']);
        assert.ok(body.input.at(-1).content.includes(scenario==='hard-and-slow' ? 'ellipse()' : '1967 ms'));
        assert.ok(body.input.every((i:any)=>i.type!=='function_call'),'old tool history is omitted');
        assert.ok(!body.input.at(-1).content.includes('3333 ms'),'focus on first failing scene');
        assert.equal(body.input.some((i: any) => i.output?.includes('motion review incomplete')), false);
        output = [tool('draw_scene', {scene:submitted.scenes[0]}, 'unchanged')];
      } else {
        const shown = body.input.filter((i: any) => i.role === 'user' && Array.isArray(i.content) && i.content[0]?.text.startsWith('Preview frames'));
        assert.equal(shown.length, 1);
        assert.equal(shown[0].content.filter((c: any) => c.type === 'input_image').length, script.length * 2 + 1);
        const {art,cast,scenes,script:lockedScript,...metadata}=submitted;
        assert.equal(body.input.filter((i:any)=>i.type==='function_call_output').some((i:any)=>i.output.includes('was not retrieved')),false,'completed open_page is accepted research evidence');
        if(repair){
          const revised={...metadata,sources:[{...metadata.sources[0],url:'https://official.example/new-data'}]};
          output=[tool('submit_episode',revised,'source-a'),tool('submit_episode',revised,'source-b')];
        }else output = [tool('submit_episode', metadata, 'reviewed')];
      }
    } else if (slow && calls >= 13) {
      const {art,cast,scenes,script:lockedScript,...metadata} = submitted;
      if (calls === 13) assert.ok(body.input.at(-1).content.includes('Change the drawing code'));
      if (staysSlow || calls < 15) {
        assert.deepEqual(body.tool_choice, {type:'function', name:'draw_scene'});
        const scene = scenes[(calls - 13) % 2];
        assert.ok(scene.code);
        if(calls>16)throw Error('Unbounded scene repair '+calls);
        output = [tool('draw_scene', {scene:{...scene, code:scene.code.replace('450,700,250', `${430 + calls},700,250`)}}, 'simplify-' + calls)];
      } else {
        assert.equal(calls,15,'no model request just to resubmit metadata');
        assert.equal(body.tool_choice,'auto','visual review can identify and repair faulty art');
        assert.ok(body.tools.every((t:any)=>!['read_page','read_source_material','web_search'].includes(t.name || t.type)));
        assert.ok(body.input.some((i:any)=>Array.isArray(i.content) && i.content[0]?.text.startsWith('Preview frames')));
        assert.ok(body.input.every((i:any)=>i.type !== 'function_call' && i.type !== 'function_call_output'),'fresh inspection excludes old tool transcripts and orphan results');
        output = [tool('submit_episode', metadata, 'reviewed-repair')];
      }
    } else if(calls===13 && repair){
      assert.equal(status,'writing','duplicate submit cannot bypass evidence delivery');
      assert.equal(verificationCalls,1);
      assert.ok(body.input.some((i:any)=>i.type==='function_call_output'&&i.call_id==='source-a'&&i.output.includes('SOURCE CHECK')));
      assert.ok(body.input.some((i:any)=>i.type==='function_call_output'&&i.call_id==='source-b'&&i.output.includes('SOURCE REVIEW')));
      const {art,cast,scenes,script:lockedScript,...metadata}=submitted;
      output=[tool('submit_episode',{...metadata,sources:[{...metadata.sources[0],url:'https://official.example/new-data'}],captions:{...metadata.captions,facebook:'ตรวจแล้วไม่มีสถิติทางการของชื่อเบล'}},'source-reviewed')];
    } else throw new Error('Unexpected model turn ' + calls);
    return new Response(JSON.stringify({ id: `resp_${calls}`, status: 'completed', output, usage: { input_tokens: scenario==='budget-source' && calls===12 ? 1_200_000 : scenario==='budget' && calls===14 || scenario==='budget-repair' && calls===13 ? 250_000 : slow && calls === 11 ? 960_000 : 100, output_tokens: 100 } }), { status: 200 });
    } catch (e) { fetchError = e; throw e; }
  };
  // Accelerate only app preview polling; suppress startup inbox import in this isolated test.
  globalThis.setTimeout = ((callback: (...a: any[]) => void, ms?: number, ...args: any[]) =>
    nativeTimeout(ms === 8000 ? () => {} : callback, ms === 1500 || ms === 8000 ? 0 : ms, ...args)) as typeof setTimeout;
  try {
    registerStudio(new Hono(), pool as any, { guard: async (_c, next) => next(),
      createJob: async () => { throw new Error('must not auto-produce'); }, estimateCredits: () => 100,
      validate: () => [], researchFreshness: () => [],
    });
    await done;
    if (fetchError) throw fetchError;
    if (scenario==='budget-source') {
      assert.equal(status,'failed');
      assert.equal(calls,12);
      assert.equal(verificationCalls,0);
      return;
    }
    if (scenario==='budget') {
      assert.equal(status,'failed');
      assert.match(failure,/เปิดตรวจภาพที่บันทึกไว้/);
      assert.equal(calls,14);
      assert.equal(previews,2,'the repaired pictures are drawn once more, which costs no request, before they are called complete');
      assert.equal(roundState.artwork.scenes.length,script.length);
      assert.equal(roundState.classicSubmit.title_th,submitted.title_th);
      assert.deepEqual(roundState.sceneRepairs,[]);
      assert.deepEqual(problems,[],'the look at the pictures that is still missing is not a fault of the draft');
      return;
    }
    if (scenario==='budget-repair') {
      assert.equal(status,'failed');
      assert.match(failure,/^ครบงบโทเค็นของร่างนี้แล้ว/);
      assert.equal(calls,13);assert.equal(previews,1);
      assert.deepEqual(problems.map(problem => problem.split(':')[0]), ['custom scene market'],'the next attempt repairs this scene');
      return;
    }
    if (scenario==='seven-looks') {
      assert.equal(status,'failed');
      assert.match(failure,/เปิดตรวจภาพที่บันทึกไว้/);
      assert.equal(calls,11);assert.equal(previews,1);
      assert.equal(roundState.classicSubmit.title_th,submitted.title_th);
      assert.deepEqual(problems,[]);
      return;
    }
    if (staysSlow) {
      assert.equal(status, 'failed');
      assert.equal(calls, 16);
      assert.equal(previews, 3);
      assert.match(failure, /พบข้อผิดพลาดเดิม 3 รอบ/);
      assert.deepEqual(problems.map(problem => problem.split(':')[0]), ['custom scene open', 'custom scene market']);
      return;
    }
    assert.equal(status, 'ready');
    assert.equal(finalDraft.cover_mode, 'opening_frame');
    assert.equal(finalAtCall, slow ? 15 : repair ? 13 : 12);
    assert.equal(verificationCalls,repair?1:0);
    if(repair)assert.equal(finalDraft.sources[0].url,'https://official.example/new-data');
    assert.ok(checkpoints.length >= 9);
    assert.equal(checkpoints.at(-1).cast[0].portrait_code,submitted.cast[0].portrait_code);
    assert.equal(checkpoints.at(-1).scenes.length,6);
    assert.equal(previews, slow ? 2 : 1);
    if (slow) assert.deepEqual(finalDraft.scenes.slice(2).map(({motion, ...drawn}: any) => drawn), submitted.scenes.slice(2));
    assert.deepEqual(finalDraft.scenes, shown, 'the finished clip is drawn and moves exactly like the last preview');
    for (const part of ['verb','enter','text','items','camera']) assert.ok(finalDraft.scenes.every((s: any) => s.motion?.[part]), `every scene has its ${part}`);
    for (const part of ['enter','text','items','camera']) assert.ok(finalDraft.scenes.every((s: any, i: number) => !i || s.motion[part] !== finalDraft.scenes[i-1].motion[part]), `neighbours differ in ${part}`);
    const expectedPlan = slow ? {...plan, direction_version:1} : plan;
    assert.deepEqual(persistedPlan, expectedPlan);
    assert.deepEqual(finalDraft.storyboard, expectedPlan);
    assert.ok(requests[0].input.some((i: any) => Array.isArray(i.content) && i.content.some((c: any) => c.image_url === 'data:image/jpeg;base64,cmVmZXJlbmNl')));
  } finally {
    clearTimeout(timeout); globalThis.fetch = nativeFetch; globalThis.setTimeout = nativeTimeout;
  }
});

test('a terminal provider refusal keeps completed scene checkpoints and an explicit rewrite copies them', async () => {
  const script = ['open','first','second','end'].map((id,i) => ({id,text:'เรื่องของเบลในประเทศไทย',beat:i===0?'hook':i===3?'cta':'info'}));
  const plan = {script,shots:script.map(s=>({seg:s.id,visual:'A newly drawn street scene',action:'Walks down the street',camera:'Medium shot',characters:['เบล']})),character_notes:'A long face with a distinctive hairline'};
  const portrait = {name:'เบล',portrait_description:'A long face',portrait_code:'def draw(c,t,p):\n  c.ellipse(0,0,80,110,"tan")'};
  let status='queued', calls=0, artwork:any, savedPlan:any, lastError='', copied:any;
  const row:any={id:'10000000-0000-0000-0000-000000000002',topic:'เรื่องเบล',model:'gpt-6-astra',reasoning:'high',characters:[],style:'classic',auto_produce:false};
  let resolveDone!:()=>void;
  const done=new Promise<void>(resolve=>{resolveDone=resolve;});
  const pool={query:async(query:string,args:any[]=[])=>{
    if(query.includes("WHERE status IN ('researching','writing')"))return{rows:[],rowCount:0};
    if(query.includes("WITH candidates AS"))return{rows:status==='queued'?[{id:row.id}]:[]};
    if(query.startsWith('SELECT * FROM drafts WHERE id='))return{rows:[{...row,status,storyboard:savedPlan,artwork}]};
    if(query.startsWith('SELECT id, draft FROM drafts'))return{rows:[]};
    if(query.startsWith('WITH rewrite_source')){
      copied={plan:JSON.parse(args[24]),artwork:JSON.parse(args[25]),problems:JSON.parse(args[29])};return{rows:[{id:'10000000-0000-0000-0000-000000000003'}]};
    }
    if(query.startsWith('UPDATE drafts SET artwork='))artwork=JSON.parse(args[1]);
    if(query.startsWith('UPDATE drafts SET storyboard=')){savedPlan=JSON.parse(args[1]);status='writing';}
    if(query.startsWith("UPDATE drafts SET status='researching'"))status='researching';
    if(query.startsWith("UPDATE drafts SET status='failed'")){status='failed';lastError=args[1];resolveDone();}
    return{rows:[],rowCount:1};
  }};
  const nativeFetch=globalThis.fetch,nativeTimeout=globalThis.setTimeout;
  const timeout=nativeTimeout(resolveDone,5000);
  const tool=(name:string,input:unknown,id:string)=>({type:'function_call',name,call_id:id,arguments:JSON.stringify(input)});
  const app=new Hono();
  let fetchError:unknown;
  globalThis.fetch=async(url,init)=>{
    try{
      assert.equal(init?.method,'POST');
      calls++;
      const body=JSON.parse(String(init?.body));
      assert.equal(body.background,true);
      const output=calls===1?[tool('plan_story',plan,'plan')]:calls===2?[tool('draw_character',{character:portrait},'actor')]:
        calls===3||calls===4?[tool('draw_scene',{scene:{seg:script[calls-3].id,type:'custom',code:'def draw(c,t,p):\n  c.person("เบล",540,600,240)'}},'shot-'+calls)]:[];
      if(calls===5)return new Response(JSON.stringify({id:'resp_rejected',status:'failed',error:{code:'content_policy'}}),{status:200});
      return new Response(JSON.stringify({id:'resp_'+calls,status:'completed',output,usage:{input_tokens:10,output_tokens:10}}),{status:200});
    }catch(e){fetchError=e;throw e;}
  };
  globalThis.setTimeout=((callback:(...args:any[])=>void,ms?:number,...args:any[])=>{
    return nativeTimeout(ms===8000?()=>{}:callback,ms===8000||ms===1500?0:ms,...args);
  }) as typeof setTimeout;
  try{
    registerStudio(app,pool as any,{guard:async(_c,next)=>next(),createJob:async()=>{throw new Error('must not produce');},estimateCredits:()=>100,validate:()=>[],researchFreshness:()=>[]});
    await done;
    if(fetchError)throw fetchError;
    assert.equal(status,'failed');
    assert.equal(calls,5,'does not create a duplicate provider response after failure');
    assert.match(lastError,/content_policy/);
    assert.equal(artwork.scenes.length,2);
    assert.equal(artwork.cast[0].portrait_code,portrait.portrait_code);
    const slow = 'custom scene open: drawing is slow (1967 ms per frame); use fewer shapes or smaller loops';
    row.problems = [slow, 'motion review incomplete for open'];
    const response=await app.request('/app/api/studio/drafts/'+row.id+'/rewrite',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
    assert.equal(response.status,201);
    assert.deepEqual(copied.plan,plan);
    assert.equal(copied.artwork.scenes.length,2,'retry resumes completed scenes');
    assert.deepEqual(copied.problems, [slow]);
  }finally{
    clearTimeout(timeout);globalThis.fetch=nativeFetch;globalThis.setTimeout=nativeTimeout;
  }
});
