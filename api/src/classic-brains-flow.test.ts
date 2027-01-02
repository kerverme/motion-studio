import {readFileSync, readdirSync} from 'node:fs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {Hono} from 'hono';
import {CreativeSettings} from './creative.js';
import {CUTS, VERBS, type VerbName} from './motion-language.js';

// Mock keys only: every provider request in this file is answered by the fetch stub below.
process.env.MOTION_LLM_PROVIDER = 'openai';
process.env.OPENAI_API_KEY = 'mock-openai';
process.env.ANTHROPIC_API_KEY = 'mock-anthropic';
process.env.GEMINI_API_KEY = 'mock-gemini';
process.env.MOTION_OPENAI_WEB_SEARCH = 'true';
delete process.env.FIRECRAWL_API_KEY;
delete process.env.ANTHROPIC_BASE_URL;
delete process.env.GEMINI_BASE_URL;
const {registerStudio, Draft} = await import('../tests/studio-fixture.js');
const {DEFAULT_OPENAI_MODEL} = await import('./openai-models.js');
const {MemorySpendStore} = await import('./planner-spend.js');
const {waitsForReview} = await import('./studio-draft-queries.js');

type Provider = 'openai' | 'anthropic' | 'gemini';
type Brain = {provider: Provider; model: string; reasoning: string};
type Story = {topic: string; hero: string; hook: string; title: string; mode?: 'general'};
const STORIES: Record<string, Story> = {
  glasses: {topic: 'คนชื่อแว่นในไทยมีกี่คน', hero: 'แว่น', hook: 'คนชื่อ แว่น ในประเทศไทย มีกี่คน', title: 'คนชื่อแว่นมีกี่คนกันแน่'},
  fathers: {topic: 'ซื้อของขวัญวันพ่อ พ่อขอใบเสร็จ', hero: 'พ่อ', hook: 'ซื้อของขวัญวันพ่อ แต่พ่อขอใบเสร็จ', title: 'ของขวัญวันพ่อกับใบเสร็จ', mode: 'general'},
  salary: {topic: 'เงินเดือนแรก 18,000 หักค่าห้องแล้วเหลือเท่าไหร่', hero: 'มิว', hook: 'เงินเดือนแรก หักค่าห้องแล้วเหลือเท่าไหร่', title: 'เงินเดือนแรกเหลือเท่าไหร่', mode: 'general'},
};
const look = {hairstyle: 'short', hair_color: [20, 25, 30], skin: [200, 150, 120], top: 'shirt', top_color: [5, 70, 160], bottom: 'pants', bottom_color: [10, 10, 10], glasses: 'none', accessories: [], accessory_color: [0, 0, 0]};
const SOURCE = 'https://example.org/research';
const PHOTO = 'data:image/jpeg;base64,cmVmZXJlbmNl';

function material(story: Story, directed = false) {
  const script = [
    {id: 'open', beat: 'hook', text: story.hook},
    ...['market', 'glasses', 'monkey', 'reveal'].map(id => ({id, beat: 'rehook', text: `แต่เดี๋ยวก่อน เรื่องของ${story.hero}ยังไม่จบ เราจะตามไปดูที่ตลาด เมื่อของสำคัญหายไปแล้วใครกันที่เก็บได้ ลองสังเกตคนรอบตัวให้ดี เพราะคำตอบอาจอยู่ใกล้กว่าที่คิด`})),
    {id: 'end', beat: 'cta', text: `ถ้าคุณเป็น${story.hero} จะเริ่มจากตรงไหน ลองเล่าในคอมเมนต์ให้ฟังหน่อย`},
  ];
  const {creative} = JSON.parse(readFileSync(new URL('../../lemo-worker/tests/fixtures/nik.json', import.meta.url), 'utf8'));
  creative.scenes = script.map(s => ({...creative.scenes[0], seg: s.id, sound: {decision: 'silence', reason: 'No effects required', cues: []}}));
  const plan = {script, creative, character_notes: `${story.hero} has a round face and short hair.`,
    shots: script.map(s => ({seg: s.id, visual: `A market scene about ${story.hero}`, action: `${story.hero} reaches for the clue`, camera: 'Medium tracking shot', characters: [story.hero],
      ...(directed ? {continuity: {from: `${story.hero} is looking for the clue`, to: `${story.hero} finds the clue and follows it`},
        motion_beats: [{start: 0, end: 0.5, action: `${story.hero} points toward the clue`, purpose: 'Show where the clue went'}, {start: 0.5, end: 1, action: `${story.hero} picks up the clue`, purpose: 'Reveal who found it'}]} : {})})),
    ...(directed ? {narrative: {premise: `${story.hero} loses something at a market`, central_question: 'Where did it go?', throughline: `${story.hero} follows the clues`, payoff: `${story.hero} finds it`},
      sound_policy: {mode: 'quiet', owner_quote: 'งด SFX'}} : {})};
  const draft = Draft.parse({title_th: story.title, format: 'mystery', script,
    scenes: script.map(s => ({seg: s.id, type: 'custom', code: `def draw(c,t,p):\n  c.grad("sky","cream")\n  c.person("${story.hero}",450,700,250)`})),
    art: 'def ground(c):\n  c.rect(0,1200,1080,720,"cream")',
    cast: [{name: story.hero, portrait_code: 'def draw(c,t,p):\n  c.ellipse(0,0,80,110,"tan")'}],
    sources: [{url: SOURCE, publisher: 'Example', published: String(new Date().getUTCFullYear()), claim: 'ไม่มีสถิติทางการของเรื่องนี้', confidence: 'low'}],
    claims: [{text: `${story.hero}เป็นตัวละครสมมติ`, kind: 'assumption', source_ids: []}],
    captions: {facebook: story.hero, instagram: story.hero, tiktok: story.hero, youtube: story.hero, twitter: story.hero}});
  const {art: _art, cast: _cast, scenes: _scenes, script: _script, ...metadata} = draft;
  return {script, plan, draft, metadata};
}

// The planner request, as the provider would receive it, reduced to the fields this file checks.
type Sent = {provider: Provider; url: string; headers: Record<string, string>; body: any; model: string; level?: string; tools: string[]; text: string; role: 'writer' | 'drawer' | 'single' | 'verify'};
function inspect(url: string, init: any): Sent {
  const body = JSON.parse(String(init?.body));
  const headers = Object.fromEntries(Object.entries(init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const host = new URL(url).hostname;
  const provider: Provider = host === 'api.openai.com' ? 'openai' : host === 'api.anthropic.com' ? 'anthropic' : 'gemini';
  const tools: string[] = provider === 'gemini' ? (body.tools?.[0]?.functionDeclarations ?? []).map((d: any) => d.name) : (body.tools ?? []).map((t: any) => t.name).filter(Boolean);
  const model = provider === 'gemini' ? url.match(/models\/([^:]+):generateContent/)![1] : body.model;
  const level = provider === 'openai' ? body.reasoning?.effort : provider === 'anthropic' ? body.output_config?.effort : body.generationConfig?.thinkingConfig?.thinkingLevel?.toLowerCase();
  const verify = provider === 'openai' && String(body.instructions).startsWith('You verify source pages');
  const draws = tools.includes('draw_scene'), plans = tools.includes('plan_story');
  return {provider, url, headers, body, model, level, tools, text: JSON.stringify(body), role: verify ? 'verify' : draws && plans ? 'single' : draws ? 'drawer' : 'writer'};
}

// Native provider responses. Each carries private reasoning that must stay in its own transcript.
let seq = 0;
function reply(provider: Provider, name: string, input: unknown, secret: string) {
  const n = ++seq;
  if (provider === 'openai') return {id: `resp_${n}`, status: 'completed', output: [
    {type: 'reasoning', id: `rs_${n}`, summary: [{type: 'summary_text', text: secret}], encrypted_content: secret + '-enc'},
    {type: 'function_call', name, call_id: `call_${n}`, arguments: JSON.stringify(input)}],
    usage: {input_tokens: 1000, output_tokens: 100, input_tokens_details: {cached_tokens: 400}}};
  if (provider === 'anthropic') return {id: `msg_${n}`, type: 'message', role: 'assistant', stop_reason: 'tool_use', content: [
    {type: 'thinking', thinking: secret, signature: secret + '-sig'}, {type: 'tool_use', id: `toolu_${n}`, name, input}],
    usage: {input_tokens: 600, output_tokens: 100, cache_read_input_tokens: 400, cache_creation_input_tokens: 50}};
  return {responseId: `gem_${n}`, candidates: [{finishReason: 'STOP', content: {role: 'model', parts: [
    {text: secret, thought: true}, {functionCall: {id: `fc_${n}`, name, args: input}, thoughtSignature: secret + '-sig'}]}}],
    usageMetadata: {promptTokenCount: 1000, cachedContentTokenCount: 400, candidatesTokenCount: 60, thoughtsTokenCount: 40}};
}

let draftNumber = 0;
type Run = {id: string; status: string; failure: string; sent: Sent[]; draft: any; usage: any; creative: any[]; checkpoint: any; previews: number; spend: InstanceType<typeof MemorySpendStore>};
// Runs one Classic draft through the real Studio planner loop with a query-only database.
async function runDraft(options: {story: Story; writing: Brain; drawing: Brain; mode?: 'linked' | 'separate'; legacy?: boolean;
  respond?: (sent: Sent, decide: () => [string, unknown]) => Response | undefined; row?: Record<string, unknown>; deadline?: number;
  artErrors?: (preview: number, seg: string) => string[]; directed?: boolean; spend?: InstanceType<typeof MemorySpendStore>; spendCap?: number; lineage?: string}): Promise<Run> {
  const {story, writing, drawing} = options;
  const {script, plan, draft, metadata} = material(story, options.directed);
  const id = '10000000-0000-0000-0000-0000000000' + String(10 + draftNumber++);
  const brains = {version: 1, mode: options.mode ?? 'separate', writing, drawing};
  const row: any = {id, topic: story.topic, ...(story.mode ? {story_mode: story.mode} : {}), model: writing.model, reasoning: writing.reasoning, style: 'classic', auto_produce: false,
    characters: [{id: '20000000-0000-0000-0000-000000000001', name: story.hero, look}],
    creative: {engine: 'classic', settings: CreativeSettings.parse({engine: 'classic'}), drawing_reasoning: drawing.reasoning, ...(options.legacy ? {} : {classic_brains: brains}),
      ...(options.spendCap ? {spend_cap_usd: options.spendCap, spend_lineage: options.lineage} : {})},
    ...(options.directed ? {director_version: 1, note: 'งด SFX'} : {}), ...options.row};
  // A resumed draft starts from what its checkpoint saved.
  let status = row.status ?? 'queued', failure = '', previews = 0, plannedBoard: any = row.planner_checkpoint?.state?.storyboard ?? null;
  let artwork: any = row.planner_checkpoint?.state?.artwork ?? {cast: [], scenes: []}, readDone = !!plannedBoard;
  let finalDraft: any, usage: any, checkpoint: any = row.planner_checkpoint ?? null;
  const creative: any[] = [], sent: Sent[] = [], spend = options.spend ?? new MemorySpendStore();
  let resolveDone!: () => void;
  const done = new Promise<void>(resolve => { resolveDone = resolve; });
  const pool = {query: async (query: string, args: any[] = []) => {
    if (query.includes("WHERE status IN ('researching','writing')")) return {rows: [], rowCount: 0};
    if (query.includes('WITH candidates AS')) return {rows: status === 'queued' || (['researching', 'writing'].includes(status) && checkpoint) ? [{id}] : []};
    if (query.startsWith('SELECT removed_at FROM drafts')) return {rows: [{removed_at: null}]};
    if (query.startsWith('SELECT * FROM drafts WHERE id=')) return {rows: [{...row, status, planner_checkpoint: checkpoint}]};
    if (query.startsWith('SELECT id, draft FROM drafts')) return {rows: []};
    // The person was removed and uploaded again since the order: only the name still finds the photo.
    if (query.startsWith('SELECT reference_image, thumb')) return {rows: args.includes(story.hero) ? [{reference_image: PHOTO, thumb: null}] : []};
    if (query.startsWith('INSERT INTO research_jobs') || query.startsWith('INSERT INTO research_web_reads')) return {rows: [], rowCount: 1};
    if (query.startsWith('SELECT result,collected_at FROM research_web_reads')) return {rows: []};
    if (query.startsWith('INSERT INTO art_checks')) {
      previews++;
      assert.equal(JSON.stringify(JSON.parse(args[1])).includes('cmVmZXJlbmNl'), false, 'original photos stay out of the worker payload');
      return {rows: [{id: `check-${previews}`}]};
    }
    if (query.startsWith('SELECT status, result FROM art_checks'))
      return {rows: [{status: 'done', result: {scenes: script.map(({id: seg}) => ({seg, errors: options.artErrors?.(previews, seg) ?? [], frames: Array(seg === 'open' ? 3 : 2).fill('ZnJhbWU='),
        ...(options.directed ? {motion: {complete: true, samples: 2}, motion_strip: 'bW90aW9u'} : {})}))}}]};
    if (query.startsWith('UPDATE drafts SET artwork=')) artwork = JSON.parse(args[1]);
    else if (query.startsWith('UPDATE drafts SET creative=')) creative.push(JSON.parse(args[1]));
    else if (query.startsWith('UPDATE drafts SET storyboard=')) { plannedBoard = JSON.parse(args[1]); status = 'writing'; }
    else if (query.startsWith("UPDATE drafts SET status='researching'")) { status = 'researching'; checkpoint = JSON.parse(args[3]); }
    else if (query.startsWith("UPDATE drafts SET status='writing'")) status = 'writing';
    else if (query.startsWith('UPDATE drafts SET draft=')) { status = args[4]; finalDraft = JSON.parse(args[1]); usage = JSON.parse(args[6]); resolveDone(); }
    else if (query.startsWith("UPDATE drafts SET status='failed'")) { status = 'failed'; failure = args[1]; resolveDone(); }
    else if (query.startsWith('UPDATE drafts SET planner_checkpoint=$2,')) checkpoint = JSON.parse(args[1]);
    else if (query.startsWith("UPDATE drafts SET planner_checkpoint=(planner_checkpoint-'wait')")) checkpoint = {...checkpoint, ...JSON.parse(args[1])};
    else if (query.startsWith('UPDATE drafts SET usage=')) usage = JSON.parse(args[1]);
    else if (!query.startsWith('UPDATE drafts SET log') && !query.startsWith('UPDATE drafts SET problems')) throw new Error('Unexpected SQL: ' + query);
    return {rows: [], rowCount: 1};
  }};
  // What the next brain does follows from what Studio has saved, not from a fixed call count.
  const decide = (role: Sent['role']): [string, unknown] => {
    if (role !== 'drawer' && !plannedBoard) return readDone ? ['plan_story', plan] : ['read_page', {url: SOURCE}];
    if (role !== 'writer') {
      if (!artwork.cast?.length) return ['draw_character', {character: {...draft.cast[0], portrait_description: `${story.hero} with a round face`}}];
      if (!artwork.art) return ['save_art', {art: draft.art}];
      if (artwork.scenes.length < script.length) return ['draw_scene', {scene: draft.scenes[artwork.scenes.length]}];
      if (role === 'drawer') return ['approve_artwork', {}];
    }
    return ['submit_episode', metadata];
  };
  const nativeFetch = globalThis.fetch, nativeTimeout = globalThis.setTimeout;
  const timer = nativeTimeout(() => { failure ||= 'timed out'; resolveDone(); }, options.deadline ?? 8000);
  let fetchError: unknown;
  globalThis.fetch = (async (input: any, init: any) => {
    try {
      const request = inspect(String(input), init);
      sent.push(request);
      if (sent.length > 40) throw new Error('unbounded provider requests');
      let custom: Response | undefined;
      try { custom = options.respond?.(request, () => decide(request.role)); }
      catch (e: any) { if (e?.name === 'TimeoutError') throw Object.assign(e, {simulated: true}); throw e; }
      if (custom) return custom;
      if (request.role === 'verify') {
        readDone = true;
        return Response.json({id: 'resp_verify', status: 'completed', output: [{type: 'web_search_call', status: 'completed', action: {type: 'open_page', url: SOURCE}},
          {type: 'message', status: 'completed', content: [{type: 'output_text', text: 'SOURCE CHECK: no official count is published.'}]}], usage: {input_tokens: 50, output_tokens: 20}});
      }
      const [name, args] = decide(request.role);
      return Response.json(reply(request.provider, name, args, `${request.role.toUpperCase()}-PRIVATE-${seq + 1}`));
    } catch (e: any) { if (!e?.simulated) fetchError = e; throw e; }
  }) as typeof fetch;
  globalThis.setTimeout = ((callback: (...a: any[]) => void, ms?: number, ...rest: any[]) =>
    nativeTimeout(ms === 8000 ? () => {} : callback, ms === 1500 || ms === 8000 ? 0 : ms, ...rest)) as typeof setTimeout;
  try {
    registerStudio(new Hono(), pool as any, {guard: async (_c, next) => next(), createJob: async () => { throw new Error('must not produce'); },
      estimateCredits: () => 100, validate: () => [], researchFreshness: () => [], plannerSpend: () => spend});
    await done;
    if (fetchError) throw fetchError;
    return {id, status, failure, sent, draft: finalDraft, usage, creative, checkpoint, previews, spend};
  } finally {
    clearTimeout(timer); globalThis.fetch = nativeFetch; globalThis.setTimeout = nativeTimeout;
  }
}

const header = (s: Sent, name: string) => s.headers[name];
// Assistant/model turns, tool calls, tool results or reasoning items already in a request.
const priorTurns = (s: Sent) => s.provider === 'anthropic' ? s.body.messages.filter((m: any) => m.role !== 'user' || JSON.stringify(m).includes('tool_result')).length :
  s.provider === 'gemini' ? s.body.contents.filter((c: any) => c.role !== 'user' || c.parts.some((p: any) => p.functionResponse)).length :
  s.body.input.filter((i: any) => i.type && i.type !== 'message').length;
// Consecutive requests of one brain repeat the earlier request as their prefix (cache markers
// aside), so replayed thinking blocks and thought signatures stay bound to their conversation.
const turnsOf = (s: Sent) => JSON.parse(JSON.stringify(s.provider === 'anthropic' ? s.body.messages : s.body.contents, (k, v) => k === 'cache_control' ? undefined : v));
function assertStablePrefix(list: Sent[]) {
  for (let i = 1; i < list.length; i++) {
    const before = turnsOf(list[i - 1]), after = turnsOf(list[i]);
    assert.deepEqual(after.slice(0, before.length), before, `${list[i].role} request ${i + 1} repeats request ${i} as sent`);
  }
}
function assertWire(s: Sent, brain: Brain) {
  assert.equal(s.provider, brain.provider, `${s.role} request goes to ${brain.provider}`);
  assert.equal(s.model, brain.model);
  assert.equal(s.level, brain.reasoning === 'auto' ? undefined : brain.reasoning, `${s.role} ${brain.model} level`);
  if (s.provider === 'anthropic') {
    assert.equal(header(s, 'x-api-key'), 'mock-anthropic');
    assert.equal(header(s, 'anthropic-beta'), s.body.thinking?.block_binding ? 'thinking-binding-controls-2026-08-01' : undefined);
    assert.equal(s.body.tool_choice, undefined);
  }
  if (s.provider === 'gemini') assert.equal(header(s, 'x-goog-api-key'), 'mock-gemini');
  if (s.provider === 'openai') assert.equal(header(s, 'authorization'), 'Bearer mock-openai');
}

const WORKFLOWS: {name: string; story: string; writing: Brain; drawing: Brain; mode?: 'linked'; legacy?: boolean}[] = [
  {name: 'A: OpenAI writes, Claude draws', story: 'glasses', writing: {provider: 'openai', model: 'gpt-6.3-astra', reasoning: 'high'}, drawing: {provider: 'anthropic', model: 'claude-opus-5-5', reasoning: 'max'}},
  {name: 'B: Claude writes and draws (one model, linked)', story: 'fathers', mode: 'linked', writing: {provider: 'anthropic', model: 'claude-opus-5-5', reasoning: 'high'}, drawing: {provider: 'anthropic', model: 'claude-opus-5-5', reasoning: 'max'}},
  {name: 'B3: Gemini writes and draws (one model, linked)', story: 'glasses', mode: 'linked', writing: {provider: 'gemini', model: 'gemini-3-flash-preview', reasoning: 'minimal'}, drawing: {provider: 'gemini', model: 'gemini-3-flash-preview', reasoning: 'high'}},
  {name: 'B2: Claude Sonnet writes, Claude Opus draws', story: 'salary', writing: {provider: 'anthropic', model: 'claude-sonnet-5-5', reasoning: 'high'}, drawing: {provider: 'anthropic', model: 'claude-opus-5-5', reasoning: 'xhigh'}},
  {name: 'C: Claude writes, OpenAI draws', story: 'salary', writing: {provider: 'anthropic', model: 'claude-opus-5-5', reasoning: 'high'}, drawing: {provider: 'openai', model: 'gpt-6.2-sol', reasoning: 'xhigh'}},
  {name: 'D: OpenAI writes, Gemini draws', story: 'glasses', writing: {provider: 'openai', model: 'gpt-6.2-sol', reasoning: 'high'}, drawing: {provider: 'gemini', model: 'gemini-3.1-pro-preview', reasoning: 'high'}},
  {name: 'E: Gemini writes, Claude draws', story: 'fathers', writing: {provider: 'gemini', model: 'gemini-3.1-pro-preview', reasoning: 'high'}, drawing: {provider: 'anthropic', model: 'claude-opus-5-5', reasoning: 'max'}},
  {name: 'F: existing OpenAI-only draft without saved brains', story: 'salary', legacy: true, writing: {provider: 'openai', model: 'gpt-6.2-sol', reasoning: 'high'}, drawing: {provider: 'openai', model: 'gpt-6.2-sol', reasoning: 'xhigh'}},
];

for (const w of WORKFLOWS) test(`workflow ${w.name}: OpenAI research, provider-native requests and a ready draft`, async () => {
  const story = STORIES[w.story];
  const run = await runDraft({story, writing: w.writing, drawing: w.drawing, mode: w.mode, legacy: w.legacy});
  assert.equal(run.failure, '');
  assert.equal(run.status, 'ready');
  assert.equal(run.previews, 1, 'one worker preview, then approval of the same artwork');
  assert.equal(run.draft.title_th, story.title);
  assert.equal(run.draft.scenes.length, 6);
  assert.equal(run.draft.cast[0].name, story.hero);
  assert.equal(run.spend.rows.length, 0, 'a draft without a spend cap reserves nothing');
  const separate = !w.mode && !w.legacy;

  // Research always runs through OpenAI Web Search with the existing source-read path.
  const verify = run.sent.filter(s => s.role === 'verify');
  assert.equal(verify.length, 1);
  assert.equal(verify[0].model, w.writing.provider === 'openai' ? w.writing.model : DEFAULT_OPENAI_MODEL);

  const brainRequests = run.sent.filter(s => s.role !== 'verify');
  if (separate) {
    const writes = run.sent.filter(s => s.role === 'writer'), draws = run.sent.filter(s => s.role === 'drawer');
    assert.equal(writes.length, 3, 'writer: read_page, plan_story, submit_episode');
    assert.equal(draws.length, 9, 'drawer: portrait, helpers, six scenes, approval');
    for (const s of writes) assertWire(s, w.writing);
    for (const s of draws) assertWire(s, w.drawing);
    // The structured handoff, not the writer's transcript, starts the drawing brain.
    const first = draws[0].text;
    assert.match(first, /DRAWING HANDOFF/);
    assert.ok(first.includes(story.topic) && first.includes(SOURCE) && first.includes(story.hook), 'topic, verified source and the saved storyboard');
    assert.ok(first.includes('cmVmZXJlbmNl'), 'reference photo goes to the drawing brain');
    assert.equal(priorTurns(draws[0]), 0, 'the drawer starts without the writer\'s tool calls, results or reasoning items');
    for (const s of draws) assert.equal(s.text.includes('WRITER-PRIVATE'), false, 'writer reasoning never reaches the drawer');
    for (const s of writes) assert.equal(s.text.includes('DRAWER-PRIVATE'), false, 'drawer reasoning never reaches the writer');
    assert.ok(writes.at(-1)!.text.includes(`WRITER-PRIVATE-`), 'the writer replays its own reasoning items unchanged');
    assert.ok(draws.at(-1)!.text.includes('DRAWER-PRIVATE-'), 'the drawer replays its own reasoning items unchanged');
    assert.ok(draws.at(-1)!.tools.includes('approve_artwork'));
    assert.ok(draws.at(-1)!.text.includes('ZnJhbWU='), 'the drawer approves after seeing the preview frames');
    assert.match(writes.at(-1)!.text, /saved all artwork/);
    assert.equal(writes.at(-1)!.text.includes('no segment has beat'), false, 'the writer reads its plan result after the drawing is finished, too late to change a beat for free');
    for (const s of draws) for (const tool of ['read_page', 'plan_story', 'submit_episode', 'openai_search']) assert.equal(s.tools.includes(tool), false);
    for (const list of [writes, draws]) if (list[0].provider !== 'openai') assertStablePrefix(list);
  } else {
    assert.equal(brainRequests.length, 12, 'single conversation: read, plan, 8 assets, submit, review');
    for (const [i, s] of brainRequests.entries()) assertWire(s, i < 2 ? w.writing : w.drawing);
    if (!w.legacy && w.writing.provider !== 'openai') assertStablePrefix(brainRequests);
    // The last turn reviews the preview frames: research tools are not offered while inspecting.
    const review = brainRequests.at(-1)!;
    assert.ok(review.text.includes('ZnJhbWU='));
    if (w.mode === 'linked') assert.match(review.text, /Tools available for this step: (?![^"]*read_page)[^"]*submit_episode/);
  }

  // Drafts without a saved brain pair keep the base usage record (no per-stage lines).
  if (w.legacy) {
    assert.equal(run.usage.stages, undefined);
    assert.ok(run.usage.drawing_usage.output_tokens > 0 && run.usage.output_tokens > run.usage.drawing_usage.output_tokens);
    return;
  }
  // Stages record provider, model, reasoning, tokens and response IDs for billing.
  const stages = Object.fromEntries(run.usage.stages.map((s: any) => [s.stage, s]));
  assert.deepEqual(Object.keys(stages).sort(), ['drawing', 'research', 'writing']);
  assert.equal(stages.research.provider, 'openai');
  assert.deepEqual([stages.writing.provider, stages.writing.model, stages.writing.reasoning], [w.writing.provider, w.writing.model, w.writing.reasoning]);
  assert.deepEqual([stages.drawing.provider, stages.drawing.model, stages.drawing.reasoning], [w.drawing.provider, w.drawing.model, w.drawing.reasoning]);
  assert.equal(stages.drawing.turns + stages.writing.turns, brainRequests.length);
  assert.equal(stages.drawing.receipts.length + stages.writing.receipts.length, brainRequests.length, 'one receipt per provider response');
  for (const s of Object.values(stages) as any[]) assert.ok(s.input_tokens > 0 && s.output_tokens > 0);
  for (const c of run.creative) assert.deepEqual(c.classic_brains, {version: 1, mode: w.mode ?? 'separate', writing: w.writing, drawing: w.drawing});
});

test('a draft keeps its own brains: changing the server-wide planner does not change a queued draft', async () => {
  const writing: Brain = {provider: 'gemini', model: 'gemini-3.1-pro-preview', reasoning: 'low'};
  const drawing: Brain = {provider: 'anthropic', model: 'claude-haiku-5-5', reasoning: 'medium'};
  const run = await runDraft({story: STORIES.glasses, writing, drawing});
  assert.equal(run.status, 'ready');
  assert.ok(run.sent.filter(s => s.role !== 'verify').every(s => s.provider !== 'openai'), 'MOTION_LLM_PROVIDER=openai is not used for this draft');
});

test('missing provider key stops before any request with a Thai message', async () => {
  const saved = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    // The key is read per call from process.env through the shared env object.
    const run = await runDraft({story: STORIES.glasses, writing: {provider: 'openai', model: 'gpt-6.2-sol', reasoning: 'high'}, drawing: {provider: 'gemini', model: 'gemini-3.1-pro-preview', reasoning: 'high'}});
    assert.equal(run.status, 'failed');
    assert.match(run.failure, /GEMINI_API_KEY/);
    assert.match(run.failure, /ยังไม่ได้ตั้งค่า/);
    assert.equal(run.sent.length, 0);
  } finally { process.env.GEMINI_API_KEY = saved; }
});

for (const failure of ['timeout', 500, 429] as const) test(`drawing request ${failure} after it left the process: exactly one request, no automatic resend`, async () => {
  let drawerCalls = 0;
  const writing: Brain = {provider: 'openai', model: 'gpt-6.2-sol', reasoning: 'high'};
  const drawing: Brain = {provider: failure === 429 ? 'gemini' : 'anthropic', model: failure === 429 ? 'gemini-3.1-pro-preview' : 'claude-opus-5-5', reasoning: 'high'};
  const run = await runDraft({story: STORIES.fathers, writing, drawing, respond: sent => {
    if (sent.role !== 'drawer') return undefined;
    drawerCalls++;
    if (failure === 'timeout') throw new DOMException('The operation timed out.', 'TimeoutError');
    return new Response(JSON.stringify({error: {message: 'overloaded'}}), {status: failure});
  }});
  assert.equal(run.status, 'failed');
  assert.equal(drawerCalls, 1, 'the paid drawing request is never repeated automatically');
  // The receipt was saved before sending and has no result: a resume will not resend it.
  assert.deepEqual(run.checkpoint.calls['draw-main'], {});
  assert.ok(run.checkpoint.state.drawing.history.some((m: any) => JSON.stringify(m).includes('DRAWING HANDOFF')));
});

test('restart: an unanswered drawing receipt is not resent; a saved result resumes without a new request', async () => {
  const writing: Brain = {provider: 'openai', model: 'gpt-6.3-astra', reasoning: 'high'};
  const drawing: Brain = {provider: 'anthropic', model: 'claude-opus-5-5', reasoning: 'max'};
  // First process: the drawing request leaves, then the process dies before the answer is stored.
  let dead = false;
  const first = await runDraft({story: STORIES.salary, writing, drawing, deadline: 3000, respond: sent => {
    if (sent.role !== 'drawer' || dead) return undefined;
    dead = true;
    return new Response(JSON.stringify({error: {message: 'connection reset'}}), {status: 502});
  }});
  assert.equal(first.status, 'failed');
  const receipt = first.checkpoint;
  assert.deepEqual(receipt.calls['draw-main'], {});
  // Second process resumes the same checkpoint: Studio refuses to resend the possibly-charged request.
  const resumed = await runDraft({story: STORIES.salary, writing, drawing, row: {status: 'writing', planner_checkpoint: receipt, storyboard: receipt.state.storyboard}});
  assert.equal(resumed.status, 'failed');
  assert.match(resumed.failure, /ไม่ส่งซ้ำ/);
  assert.equal(resumed.sent.length, 0);

  // Same checkpoint with the stored answer: resume replays it and continues to a ready draft.
  const {plan, draft} = material(STORIES.salary);
  const answered = structuredClone(receipt);
  answered.calls['draw-main'] = {result: {id: 'msg_saved', type: 'message', role: 'assistant', stop_reason: 'tool_use', usage: {input_tokens: 10, output_tokens: 10},
    content: [{type: 'tool_use', id: 'toolu_saved', name: 'draw_character', input: {character: {...draft.cast[0], portrait_description: 'saved'}}}]}};
  const continued = await runDraft({story: STORIES.salary, writing, drawing, row: {status: 'writing', planner_checkpoint: answered, storyboard: plan}});
  assert.equal(continued.failure, '');
  assert.equal(continued.status, 'ready');
  const draws = continued.sent.filter(s => s.role === 'drawer');
  assert.equal(draws.length, 8, 'the saved portrait turn is not requested again');
  assert.ok(continued.sent.every(s => s.role !== 'writer' || !s.text.includes('"name":"plan_story"') || s.tools.includes('plan_story')));
  for (const s of draws) assertWire(s, drawing);
});

test('a provider refusal stops the draft with a Thai message after saving usage', async () => {
  const run = await runDraft({story: STORIES.glasses, writing: {provider: 'openai', model: 'gpt-6.2-sol', reasoning: 'high'},
    drawing: {provider: 'anthropic', model: 'claude-opus-5-5', reasoning: 'max'}, respond: sent => sent.role === 'drawer' ?
      Response.json({id: 'msg_refused', type: 'message', role: 'assistant', stop_reason: 'refusal', content: [], usage: {input_tokens: 5, output_tokens: 0}}) : undefined});
  assert.equal(run.status, 'failed');
  assert.match(run.failure, /ปฏิเสธคำขอของสมองวาดฉาก/);
  assert.equal(waitsForReview({status: run.status, error: run.failure}), false, 'nothing is drawn yet');
  assert.equal(run.sent.filter(s => s.role === 'drawer').length, 1);
  assert.deepEqual(run.usage.stages.find((s: any) => s.stage === 'drawing').receipts, ['msg_refused']);
});

for (const [name, mode, change, slow] of [
  ['Claude draws', undefined, false, false],
  ['Claude writes and draws', 'linked', false, false],
  ['Claude writes and draws, right after a change', 'linked', true, false],
  ['Claude writes and draws, right after a change that is too slow', 'linked', true, true],
] as const) test(`a refusal at the look leaves finished pictures to the owner: ${name}`, async () => {
  const claude: Brain = {provider: 'anthropic', model: 'claude-opus-5-5', reasoning: 'max'}, {draft} = material(STORIES.glasses);
  let changed = false, refusals = 0;
  const run = await runDraft({story: STORIES.glasses, writing: mode ? claude : {provider: 'openai', model: 'gpt-6.2-sol', reasoning: 'high'}, drawing: claude, mode,
    artErrors: (preview, seg) => slow && preview > 1 && seg === 'market' ? ['drawing is slow (2400 ms per frame); use fewer shapes or smaller loops'] : [],
    respond: sent => {
      if (!changed && !sent.text.includes('ZnJhbWU=')) return undefined;
      if (change && !changed) {
        changed = true;
        return Response.json(reply('anthropic', 'draw_scene', {scene: {...draft.scenes[1], code: draft.scenes[1].code!.replace('450,700,250', '460,700,240')}}, 'CHANGE'));
      }
      refusals++;
      return Response.json({id: 'msg_refused', type: 'message', role: 'assistant', stop_reason: 'refusal', content: [], usage: {input_tokens: 5, output_tokens: 0}});
    }});
  assert.equal(run.status, 'failed');
  assert.match(run.failure, /ปฏิเสธคำขอของสมอง/);
  assert.equal(refusals, 1, 'nothing is sent after a refusal');
  assert.equal(run.previews, change ? 2 : 1);
  assert.equal(waitsForReview({status: run.status, error: run.failure}), !slow);
});

for (const drawing of [{provider: 'anthropic', model: 'claude-opus-5-5', reasoning: 'max'}, {provider: 'gemini', model: 'gemini-3.1-pro-preview', reasoning: 'high'},
  {provider: 'openai', model: 'gpt-6.2-sol', reasoning: 'xhigh'}] as Brain[]) test(`a ${drawing.provider} drawing brain repairs only the failing scene; the writer's metadata is reused without a request`, async () => {
  const writing: Brain = drawing.provider === 'openai' ? {provider: 'anthropic', model: 'claude-sonnet-5-5', reasoning: 'high'} : {provider: 'openai', model: 'gpt-6.3-astra', reasoning: 'high'};
  const story = STORIES.salary, {draft} = material(story);
  let repairRequest: Sent | undefined;
  const run = await runDraft({story, writing, drawing,
    artErrors: (preview, seg) => preview === 1 && seg === 'market' ? ['drawing is slow (2400 ms per frame); use fewer shapes or smaller loops'] : [],
    respond: sent => {
      if (sent.role !== 'drawer' || !sent.text.includes('current_scene')) return undefined;
      repairRequest = sent;
      const scene = {...draft.scenes[1], code: draft.scenes[1].code!.replace('450,700,250', '460,700,240')};
      return Response.json(reply(sent.provider, 'draw_scene', {scene}, 'DRAWER-PRIVATE-repair'));
    }});
  assert.equal(run.failure, '');
  assert.equal(run.status, 'ready');
  assert.equal(run.previews, 2, 'the repaired art gets a new preview');
  assert.ok(repairRequest, 'a focused repair request was sent');
  assertWire(repairRequest!, drawing);
  assert.equal(priorTurns(repairRequest!), 0, 'the repair sees the failing shot, not the whole transcript');
  assert.match(repairRequest!.text, /2400 ms per frame/);
  if (drawing.provider === 'openai') assert.deepEqual(repairRequest!.body.tool_choice, {type: 'function', name: 'draw_scene'});
  if (drawing.provider === 'gemini') assert.deepEqual(repairRequest!.body.toolConfig.functionCallingConfig, {mode: 'ANY', allowedFunctionNames: ['draw_scene']});
  if (drawing.provider === 'anthropic') assert.match(repairRequest!.text, /requires the draw_scene tool/);
  assert.equal(run.sent.filter(s => s.role === 'writer').length, 3, 'no writer request to resubmit metadata after the repair');
  assert.equal(run.sent.filter(s => s.role === 'drawer').length, 10, 'eight assets, one repair, one approval');
  assert.match(run.draft.scenes[1].code, /460,700,240/);
  // Every finished scene also carries its movements; the drawing itself is untouched.
  assert.deepEqual(run.draft.scenes.map(({motion, ...drawn}: any) => drawn).filter((_: any, i: number) => i !== 1), draft.scenes.filter((_, i) => i !== 1), 'completed scenes are preserved');
  const repair = run.usage.stages.find((s: any) => s.stage === 'repair');
  assert.deepEqual([repair.provider, repair.model, repair.reasoning, repair.turns], [drawing.provider, drawing.model, drawing.reasoning, 1]);
});

test('directed story (new drafts): only the drawing brain, which saw the motion strips, writes motion_review', async () => {
  const story = STORIES.glasses;
  const review = `open shows ${story.hero} pointing at the clue, then picking it up; market, glasses, monkey, reveal and end follow the planned beats. There are no long holds.`;
  const run = await runDraft({story, directed: true, writing: {provider: 'openai', model: 'gpt-6.3-astra', reasoning: 'high'}, drawing: {provider: 'anthropic', model: 'claude-opus-5-5', reasoning: 'max'},
    respond: (sent, decide) => {
      const [name, args] = decide();
      if (sent.role === 'writer' && name === 'submit_episode') return Response.json(reply(sent.provider, name, {...(args as object), motion_review: 'WRITER-UNSEEN motion review written without the previews'}, 'WRITER-PRIVATE-submit'));
      if (sent.role === 'drawer' && name === 'approve_artwork') {
        assert.ok(sent.text.includes('bW90aW9u'), 'motion strips are shown to the drawing brain');
        assert.match(sent.text, /MOTION REVIEW/);
        // The strips show the drawing alone, so nothing that the engine adds may lead to a paid repair.
        assert.match(sent.text, /The engine adds the cut into the scene/);
        assert.doesNotMatch(sent.body.tools.find((t: any) => t.name === 'approve_artwork').description, /text and transition/);
        return Response.json(reply(sent.provider, name, {motion_review: review}, 'DRAWER-PRIVATE-approve'));
      }
      return undefined;
    }});
  assert.equal(run.failure, '');
  assert.equal(run.status, 'ready');
  assert.equal(run.draft.motion_review, review);
  assert.equal(JSON.stringify(run.draft).includes('WRITER-UNSEEN'), false, 'a motion review written without the previews is dropped');
  assert.equal(run.draft.storyboard.direction_version, 1);
});

test('the approved clip moves like the saved preview the owner looked at, and the page names the movements', async t => {
  const story = STORIES.fathers, {plan, draft, metadata} = material(story);
  const db = new PGlite();
  t.after(() => db.close());
  const dir = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) await db.exec(readFileSync(new URL(name, dir), 'utf8'));
  const {rows: [{id}]} = await db.query<{id: string}>(`INSERT INTO drafts(topic,status,source_type,story_mode,storyboard,artwork,planner_checkpoint,research) VALUES ($1,'failed','studio','general',$2,$3,$4,$5) RETURNING id`,
    [story.topic, JSON.stringify({...plan, story_mode: 'general'}), JSON.stringify({cast: draft.cast.map((c: any) => ({...c, portrait_description: `${story.hero} with a round face`})), art: draft.art, scenes: draft.scenes}),
      JSON.stringify({state: {classicSubmit: metadata}}), JSON.stringify([{kind: 'read', url: SOURCE, title: 'Example', published: String(new Date().getUTCFullYear()), at: new Date().toISOString()}])]);
  const query = async (sql: string, args: any[] = []) => sql.startsWith('WITH candidates AS') ? {rows: [], rowCount: 0} : (r => ({...r, rowCount: r.affectedRows || r.rows.length}))(await db.query<any>(sql, args));
  const app = new Hono(), timeout = globalThis.setTimeout;
  const timers = t.mock.method(globalThis, 'setTimeout', (fn: any, ms?: number, ...args: any[]) => ms === 8000 ? undefined : timeout(fn, ms, ...args));
  try {
    registerStudio(app, {query, connect: async () => ({query, release() {}})} as any, {guard: async (_c, next) => next(), estimateCredits: () => 1, validate: () => [], researchFreshness: () => [],
      createJob: async () => { throw Error('unexpected production'); }});
  } finally { timers.mock.restore(); }
  const path = `/app/api/studio/drafts/${id}`, post = (suffix: string, body: unknown) => app.request(path + suffix, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});

  const first = await (await post('/classic-review', {})).json() as any;
  assert.equal(first.status, 'pending', JSON.stringify(first));
  const {payload} = (await db.query<any>('SELECT payload FROM art_checks')).rows[0];
  assert.ok(payload.scenes.every((s: any) => s.motion?.enter && s.motion.camera), 'the preview is drawn with its movements');
  // An API of another version could have chosen another cut for the preview: what the owner saw counts.
  payload.scenes[1].motion.enter = CUTS.find(cut => payload.scenes.every((s: any) => s.motion.enter !== cut));
  await db.query(`UPDATE art_checks SET status='done', payload=$1, result=$2`, [JSON.stringify(payload), JSON.stringify({presentation_version: 0,
    scenes: payload.scenes.map((s: any, i: number) => ({seg: s.seg, errors: [], frames: Array(i ? 2 : 3).fill('ZnJhbWU=')}))})]);
  const approved = await post('/classic-review/approve', {review_id: first.review_id, reviewed: true});
  assert.equal(approved.status, 200, await approved.clone().text());

  const shown = await (await app.request(path)).json() as any;
  assert.equal(shown.status, 'ready');
  assert.deepEqual(shown.draft.scenes, payload.scenes);
  assert.deepEqual(shown.movements, Object.fromEntries(payload.scenes.map((s: any) => [s.seg, VERBS[s.motion.verb as VerbName].th])));
});

// ---------------------------------------------------------------- spend cap (smoke-test pair)
const SMOKE = {writing: {provider: 'openai', model: 'gpt-6.2-sol', reasoning: 'high'} as Brain, drawing: {provider: 'anthropic', model: 'claude-sonnet-5-5', reasoning: 'high'} as Brain};
let lineageNumber = 0;
const newLineage = () => '30000000-0000-0000-0000-0000000000' + String(10 + lineageNumber++);
const ledger = (run: Run, lineage: string) => run.spend.rows.filter(r => r.lineage === lineage);
// A provider response for the decided tool with the given usage (within the reservation unless a test says otherwise).
const billed = (sent: Sent, decide: () => [string, unknown], usage: Record<string, number>) => {
  const [name, args] = decide();
  return Response.json({...reply(sent.provider, name, args, 'DRAWER-PRIVATE-billed'), usage});
};

test('spend cap $5 with GPT-6.2 Sol High writing and Claude Sonnet 5.5 High drawing: every request is reserved first and settled from its usage', async () => {
  const lineage = newLineage();
  const run = await runDraft({story: STORIES.glasses, ...SMOKE, spendCap: 5, lineage});
  assert.equal(run.failure, '');
  assert.equal(run.status, 'ready');
  const rows = ledger(run, lineage);
  assert.equal(rows.length, run.sent.length, 'one ledger row for each provider request, research included');
  assert.ok(rows.every(r => r.state === 'settled' && r.draft === run.id));
  assert.ok(rows.every(r => r.actual_usd! <= r.usd), 'every bill fits the amount reserved before sending');
  assert.deepEqual([...new Set(rows.map(r => r.stage))].sort(), ['drawing', 'research', 'writing']);
  for (const r of rows) assert.equal(r.model, r.provider === 'openai' ? 'gpt-6.2-sol' : 'claude-sonnet-5-5');
  const status = (await run.spend.status(lineage))!;
  assert.equal(status.cap_usd, 5);
  assert.equal(status.reserved_usd, 0);
  assert.ok(status.committed_usd <= 5);
  // Tokens are priced like the cost card. The ledger charges $0.01 for every web_search_call item
  // (page opens included; the mock source check makes one), where the card counts searches only.
  const card = run.usage.stages.reduce((sum: number, s: any) => sum + s.usd_estimate, 0) + 0.01 * run.usage.web_searches;
  const webCalls = run.sent.filter(s => s.role === 'verify').length;
  assert.equal(run.usage.web_searches, 0);
  assert.ok(Math.abs(status.settled_usd - card - 0.01 * webCalls) < 1e-6, `ledger ${status.settled_usd} = cost card ${card} + ${webCalls} page open`);
});

test('spend cap reached mid-run: the next request is not sent and nothing is reserved beyond the cap', async () => {
  const lineage = newLineage();
  const run = await runDraft({story: STORIES.fathers, ...SMOKE, spendCap: 2, lineage,
    respond: (sent, decide) => sent.role === 'drawer' ? billed(sent, decide, {input_tokens: 5000, output_tokens: 15000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0}) : undefined});
  assert.equal(run.status, 'failed');
  assert.match(run.failure, /ถึงเพดานค่าใช้จ่ายของงานนี้แล้ว/);
  assert.match(run.failure, /จากเพดาน \$2\.00 \(฿68\)/);
  assert.match(run.failure, /วาดฉาก/);
  const rows = ledger(run, lineage), draws = run.sent.filter(s => s.role === 'drawer');
  assert.equal(rows.length, run.sent.length, 'the refused request was neither sent nor reserved');
  assert.ok(draws.length >= 2 && draws.length < 9, `stopped part-way through drawing (${draws.length} drawing requests)`);
  const status = (await run.spend.status(lineage))!;
  assert.ok(status.committed_usd <= 2 && status.settled_usd > 0.3);
});

test('a tiny cap stops before the first request with a Thai message', async () => {
  const lineage = newLineage();
  const run = await runDraft({story: STORIES.glasses, ...SMOKE, spendCap: 0.01, lineage});
  assert.equal(run.status, 'failed');
  assert.match(run.failure, /ถึงเพดานค่าใช้จ่ายของงานนี้แล้ว: ใช้และจองไว้ \$0\.00 \(฿0\) จากเพดาน \$0\.01/);
  assert.equal(run.sent.length, 0);
  assert.equal(ledger(run, lineage).length, 0);
});

test('retries and rewrites share the cap: earlier spend and unresolved reservations count, and a later draft cannot raise it', async () => {
  const lineage = newLineage(), spend = new MemorySpendStore();
  await spend.ensure(lineage, 5);
  spend.rows.push({lineage, draft: 'earlier-attempt', turn: 2, key: 'main', stage: 'writing', provider: 'openai', model: 'gpt-6.2-sol', usd: 4, state: 'settled', actual_usd: 3.9, prompt_tokens: 1, output_tokens: 1});
  // An earlier drawing request whose outcome is unknown stays counted at its full reservation.
  spend.rows.push({lineage, draft: 'earlier-attempt', turn: 3, key: 'draw-main', stage: 'drawing', provider: 'anthropic', model: 'claude-sonnet-5-5', usd: 0.9, state: 'reserved'});
  const run = await runDraft({story: STORIES.salary, ...SMOKE, spendCap: 50, lineage, spend});
  assert.equal(run.status, 'failed');
  assert.match(run.failure, /ใช้และจองไว้ \$4\.80 \(฿163\) จากเพดาน \$5\.00 \(฿170\)/);
  assert.equal(run.sent.length, 0);
  assert.equal((await spend.status(lineage))!.cap_usd, 5, 'an existing cap is never raised');
});

test('a drawing request that times out after leaving the process keeps its full reservation counted', async () => {
  const lineage = newLineage();
  let drawerCalls = 0;
  const run = await runDraft({story: STORIES.fathers, ...SMOKE, spendCap: 5, lineage, respond: sent => {
    if (sent.role !== 'drawer') return undefined;
    drawerCalls++;
    throw new DOMException('The operation timed out.', 'TimeoutError');
  }});
  assert.equal(run.status, 'failed');
  assert.equal(drawerCalls, 1);
  const row = ledger(run, lineage).find(r => r.key === 'draw-main')!;
  assert.equal(row.state, 'reserved');
  assert.ok(row.usd > 0.2, 'reserved at least the output limit at the output rate');
  assert.equal((await run.spend.status(lineage))!.reserved_usd, row.usd);
});

test('a bill above its reservation stops the lineage: no further request in this draft or in a rewrite', async () => {
  const lineage = newLineage(), spend = new MemorySpendStore();
  const run = await runDraft({story: STORIES.glasses, ...SMOKE, spendCap: 5, lineage, spend,
    respond: (sent, decide) => sent.role === 'drawer' ? billed(sent, decide, {input_tokens: 3_000_000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0}) : undefined});
  assert.equal(run.status, 'failed');
  assert.match(run.failure, /เกินยอดที่จองไว้/);
  assert.equal(run.sent.filter(s => s.role === 'drawer').length, 1);
  assert.match(spend.caps.get(lineage)!.blocked_reason!, /claude-sonnet-5-5/);
  const rewrite = await runDraft({story: STORIES.glasses, ...SMOKE, spendCap: 5, lineage, spend});
  assert.equal(rewrite.status, 'failed');
  assert.match(rewrite.failure, /หยุดส่งคำขอของงานนี้ไว้แล้ว/);
  assert.equal(rewrite.sent.length, 0);
});

test('a scene repair is reserved and counted under the cap', async () => {
  const lineage = newLineage();
  const {draft} = material(STORIES.salary);
  const run = await runDraft({story: STORIES.salary, ...SMOKE, spendCap: 5, lineage,
    artErrors: (preview, seg) => preview === 1 && seg === 'market' ? ['drawing is slow (2400 ms per frame); use fewer shapes or smaller loops'] : [],
    respond: sent => sent.role === 'drawer' && sent.text.includes('current_scene')
      ? Response.json(reply(sent.provider, 'draw_scene', {scene: {...draft.scenes[1], code: draft.scenes[1].code!.replace('450,700,250', '460,700,240')}}, 'DRAWER-PRIVATE-repair')) : undefined});
  assert.equal(run.failure, '');
  assert.equal(run.status, 'ready');
  const rows = ledger(run, lineage);
  assert.equal(rows.length, run.sent.length);
  const repair = rows.filter(r => r.stage === 'repair');
  assert.equal(repair.length, 1);
  assert.deepEqual([repair[0].provider, repair[0].model, repair[0].state], ['anthropic', 'claude-sonnet-5-5', 'settled']);
});

test('a request the provider rejects before processing (HTTP 400) releases its reservation', async () => {
  const lineage = newLineage();
  const run = await runDraft({story: STORIES.glasses, ...SMOKE, spendCap: 5, lineage,
    respond: sent => sent.role === 'writer' ? new Response(JSON.stringify({error: {message: 'invalid request'}}), {status: 400}) : undefined});
  assert.equal(run.status, 'failed');
  const rows = ledger(run, lineage);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].state, rows[0].actual_usd], ['settled', 0]);
});

test('a plan with fewer sounds than production needs comes back before anything is drawn', async () => {
  const writing: Brain = {provider: 'anthropic', model: 'claude-opus-5-5', reasoning: 'medium'};
  const drawing: Brain = {provider: 'anthropic', model: 'claude-sonnet-5-5', reasoning: 'high'};
  // The sounds sent with the episode texts are enough. Production does not use them: it takes those of the plan.
  const heard = ['market', 'glasses', 'monkey'];
  const sfx = heard.flatMap((seg, i) => [0, 1].map(offset => ({sfx: ['tick', 'ding', 'whoosh'][i], seg, at: 'ตลาด', offset, gain: 0.35, purpose: 'The receipt lands on the counter'})));
  const withSounds = (creative: any) => ({...creative, scenes: creative.scenes.map((scene: any) => !heard.includes(scene.seg) ? scene :
    {...scene, sound: {decision: 'effects', reason: 'The receipt is seen', cues: [0, 1].map(offset => ({id: 'bill' + offset, word: 'ตลาด', offset, action: 'บิลตก', prompt: `A receipt lands near the ${scene.seg}`, duration: 1}))}})});
  let plans = 0;
  const run = await runDraft({story: STORIES.fathers, writing, drawing, directed: true, row: {note: ''}, respond: (sent, decide) => {
    const [name, args]: any = decide();
    if (name === 'submit_episode') return Response.json(reply(sent.provider, name, {...args, sfx}, 'WRITER-PRIVATE-texts'));
    if (name === 'approve_artwork') return Response.json(reply(sent.provider, name, {motion_review: 'open: พ่อ points toward the clue; market: พ่อ picks it up, short hold on the receipt.'}, 'DRAWER-PRIVATE-review'));
    if (name !== 'plan_story') return undefined;
    // The first plan asks for designed sounds and has none.
    const creative = ++plans > 1 ? withSounds(args.creative) : args.creative;
    return Response.json(reply(sent.provider, name, {...args, creative, sound_policy: {mode: 'designed'}}, 'WRITER-PRIVATE-plan'));
  }});
  assert.equal(run.failure, '');
  assert.equal(run.status, 'ready');
  assert.equal(plans, 2, 'the silent plan is not accepted');
  const told = run.sent.findIndex(s => /needs at least 6 distinct motivated cues in the production plan/.test(s.text));
  assert.equal(run.sent[told]?.role, 'writer', 'the writing brain reads what is missing');
  assert.ok(run.sent.slice(0, told).every(s => s.role !== 'drawer'), 'no picture was paid for before that');
});

test('a plan_story cut off at the output limit, or sent without creative, gets a clear correction and the draft still finishes', async () => {
  const writing: Brain = {provider: 'anthropic', model: 'claude-opus-5-5', reasoning: 'medium'};
  const drawing: Brain = {provider: 'anthropic', model: 'claude-sonnet-5-5', reasoning: 'high'};
  let planCalls = 0;
  const run = await runDraft({story: STORIES.fathers, writing, drawing, respond: (sent, decide) => {
    const [name, args]: any = decide();
    if (sent.role !== 'writer' || name !== 'plan_story' || ++planCalls > 2) return undefined;
    const {creative: _c, ...withoutCreative} = args;
    const body: any = reply('anthropic', name, withoutCreative, 'WRITER-PRIVATE-cut');
    if (planCalls === 1) body.stop_reason = 'max_tokens';
    return Response.json(body);
  }});
  assert.equal(run.failure, '');
  assert.equal(run.status, 'ready');
  const writes = run.sent.filter(s => s.role === 'writer');
  assert.match(writes[2].text, /plan_story call was cut off at the output limit/, 'the cut-off call is not run as a plan');
  assert.match(writes[3].text, /creative: Required\. Include the complete creative object/, 'a missing creative object is named');
  assert.equal(writes.some(s => s.text.includes('arguments: Required')), false);
  for (const s of writes) assert.ok(s.body.max_tokens >= 32000);
});
