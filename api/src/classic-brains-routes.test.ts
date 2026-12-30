import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Hono} from 'hono';

// Distinctive mock key values: no response may ever contain them.
process.env.MOTION_LLM_PROVIDER = 'openai';
process.env.OPENAI_API_KEY = 'sk-SECRET-openai-value';
process.env.ANTHROPIC_API_KEY = 'sk-ant-SECRET-value';
process.env.GEMINI_API_KEY = 'gm-SECRET-value';
process.env.MOTION_OPENAI_WEB_SEARCH = 'true';
delete process.env.FIRECRAWL_API_KEY;
const {registerStudio} = await import('../tests/studio-fixture.js');
const {createSceneCatalog} = await import('./lemo-scene-models.js');
const {CreativeSettings} = await import('./creative.js');
const {MemorySpendStore} = await import('./planner-spend.js');

const SECRETS = ['sk-SECRET-openai-value', 'sk-ant-SECRET-value', 'gm-SECRET-value'];
// Read-only model listings from each provider's official Models API, answered locally.
function catalog(env: Record<string, string | undefined>, seen: string[] = []) {
  return createSceneCatalog(env as NodeJS.ProcessEnv, (async (input: any, init: any) => {
    const url = new URL(String(input));
    seen.push(url.hostname);
    assert.ok(!init?.method || init.method === 'GET', 'model discovery is read-only');
    if (url.hostname === 'api.openai.com') return Response.json({data: [{id: 'gpt-6.3-astra'}, {id: 'gpt-6.2-sol'}, {id: 'gpt-image-2'}]});
    if (url.hostname === 'api.anthropic.com') return Response.json({has_more: false, data: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']
      .map(id => ({id, capabilities: {structured_outputs: {supported: true}, image_input: {supported: true}}}))});
    if (url.hostname === 'generativelanguage.googleapis.com') return Response.json({models: [
      {name: 'models/gemini-3.1-pro-preview', supportedGenerationMethods: ['generateContent'], outputTokenLimit: 65536},
      {name: 'models/gemini-3-flash-preview', supportedGenerationMethods: ['generateContent'], outputTokenLimit: 65536},
      {name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent']}]});
    throw new Error('unexpected host ' + url.hostname);
  }) as typeof fetch, undefined, {classic: true});
}

const writing = {provider: 'openai', model: 'gpt-6.3-astra', reasoning: 'high'};
const drawing = {provider: 'anthropic', model: 'claude-opus-5-5', reasoning: 'max'};
const separate = {mode: 'separate', writing, drawing};

function app(env: Record<string, string | undefined>, draft?: any, spend = new MemorySpendStore()) {
  const inserts: any[][] = [], rewrites: any[][] = [], keys = new Map<string, {id: string; request_hash: string}>();
  const pool = {query: async (sql: string, args: any[] = []) => {
    if (sql.includes('WITH candidates AS') || sql.includes("WHERE status IN ('researching','writing')")) return {rows: [], rowCount: 0};
    if (sql.startsWith('SELECT count(*)::int AS n FROM drafts')) return {rows: [{n: 0}]};
    if (sql.startsWith('SELECT id, request_hash FROM drafts WHERE request_key=')) return {rows: keys.has(args[0]) ? [keys.get(args[0])] : []};
    if (sql.startsWith('SELECT * FROM drafts WHERE id=') || sql.startsWith('SELECT d.*, j.status AS job_status')) return {rows: draft ? [draft] : []};
    if (sql.startsWith('INSERT INTO drafts')) {
      if (args[10] && keys.has(args[10])) return {rows: []};
      inserts.push(args);
      const id = `30000000-0000-0000-0000-00000000000${inserts.length}`;
      if (args[10]) keys.set(args[10], {id, request_hash: args[11]});
      return {rows: [{id}]};
    }
    if (sql.startsWith('WITH rewrite_source')) { rewrites.push(args); return {rows: [{id: '40000000-0000-0000-0000-000000000001'}]}; }
    return {rows: [], rowCount: 1};
  }};
  const hono = new Hono();
  const timeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: any, ms?: number, ...rest: any[]) => ms === 8000 ? undefined : timeout(fn, ms, ...rest)) as typeof setTimeout;
  try {
    registerStudio(hono, pool as any, {guard: async (_c, next) => next(), estimateCredits: () => 1, validate: () => [], researchFreshness: () => [],
      createJob: async () => { throw new Error('must not produce'); }, brainCatalog: catalog(env), plannerSpend: () => spend});
  } finally { globalThis.setTimeout = timeout; }
  const post = (path: string, body: unknown, key?: string) => hono.request(path, {method: 'POST', body: JSON.stringify(body),
    headers: {'content-type': 'application/json', ...(key ? {'idempotency-key': key} : {})}});
  return {hono, post, inserts, rewrites};
}
const create = (extra: Record<string, unknown> = {}) => ({topic: 'คนชื่อแว่นในไทยมีกี่คน', creative: {engine: 'classic'}, classic_brains: separate, ...extra});

test('brain-models lists each provider from its Models API, names keys without values and explains what is missing', async () => {
  const env = {OPENAI_API_KEY: 'sk-SECRET-openai-value', ANTHROPIC_API_KEY: 'sk-ant-SECRET-value'};
  const {hono} = app(env);
  const response = await hono.request('/app/api/studio/brain-models');
  assert.equal(response.status, 200);
  const text = await response.text();
  for (const secret of SECRETS) assert.equal(text.includes(secret), false, 'no key value is returned');
  const data = JSON.parse(text);
  assert.deepEqual(Object.keys(data.providers).sort(), ['anthropic', 'gemini', 'openai']);
  assert.equal(data.providers.gemini.status, 'unset');
  assert.equal(data.providers.gemini.key_name, 'GEMINI_API_KEY');
  assert.match(data.providers.gemini.message, /ยังไม่ได้ตั้งค่า GEMINI_API_KEY/);
  assert.equal(data.providers.openai.message, null);
  assert.deepEqual(Object.keys(data.providers.openai.writing.levels).sort(), ['gpt-6.2-sol', 'gpt-6.3-astra'], 'image models are not offered');
  assert.deepEqual(data.providers.anthropic.levels['claude-opus-5-5'], ['low', 'medium', 'high', 'xhigh', 'max', 'auto']);
  assert.equal(data.labels['claude-opus-5-5'], 'Claude Opus 5.5');
  assert.equal(data.labels['gpt-6.3-astra'], 'GPT-6.3 Astra');
  assert.ok(data.pricing['claude-opus-5-5'], 'priced models carry their rates for the cost ceiling');
  assert.equal(data.usd_to_thb, 34);
  assert.deepEqual(data.research, {provider: 'openai', web_search: true, firecrawl_credit_limit: 25});
  assert.ok(data.unsupported_levels.light);
  for (const entry of Object.values(data.providers) as any[]) for (const levels of Object.values({...entry.levels, ...entry.writing.levels}) as string[][])
    assert.equal(levels.includes('light'), false);

  // Gemini with a key: only generateContent models with documented levels, writing allowed for Classic.
  const withGemini = app({...env, GEMINI_API_KEY: 'gm-SECRET-value'});
  const gemini = (await (await withGemini.hono.request('/app/api/studio/brain-models?refresh=1')).json()).providers.gemini;
  assert.equal(gemini.status, 'ready');
  assert.deepEqual(gemini.writing.levels['gemini-3-flash-preview'], ['minimal', 'low', 'medium', 'high', 'auto']);
  assert.equal('text-embedding-004' in gemini.levels, false);
});

test('create stores the brain pair per draft and rejects inconsistent, unsupported or unconfigured choices in Thai', async () => {
  const env = {OPENAI_API_KEY: 'x', ANTHROPIC_API_KEY: 'y'};
  const {post, inserts} = app(env);
  const cases: [unknown, RegExp][] = [
    [create({classic_brains: {mode: 'linked', writing, drawing}}), /โหมดใช้โมเดลเดียวกัน/],
    [create({classic_brains: {...separate, drawing: {...drawing, reasoning: 'light'}}}), /ระดับการคิด/],
    [create({classic_brains: {...separate, drawing: {provider: 'gemini', model: 'gemini-3.1-pro-preview', reasoning: 'high'}}}), /GEMINI_API_KEY/],
    [create({classic_brains: {...separate, drawing: {provider: 'openai', model: 'gpt-6.3-astra', reasoning: 'minimal'}}}), /ไม่รองรับระดับ/],
    [create({creative: undefined}), /เฉพาะ Classic/],
    [create({model: 'gpt-6.2-sol'}), /ไม่ตรงกับโมเดล/],
    [create({drawing_reasoning: 'high'}), /ไม่ตรงกับโมเดล/],
  ];
  for (const [body, message] of cases) {
    const response = await post('/app/api/studio/drafts', body);
    assert.equal(response.status, 422, JSON.stringify(body));
    assert.match((await response.json()).error, message);
  }
  assert.equal(inserts.length, 0, 'nothing is queued for a rejected choice');

  const ok = await post('/app/api/studio/drafts', create({model: writing.model, reasoning: writing.reasoning, drawing_reasoning: drawing.reasoning}));
  assert.equal(ok.status, 201, await ok.clone().text());
  const [row] = inserts;
  assert.deepEqual([row[3], row[4]], [writing.model, writing.reasoning], 'the draft row keeps the writing brain');
  const creative = JSON.parse(row[18]);
  assert.deepEqual(creative.classic_brains, {version: 1, ...separate});
  assert.equal(creative.drawing_reasoning, 'max');
  assert.equal(creative.engine, 'classic');
});

test('a double click with the same idempotency key queues one draft; a different body under that key is refused', async () => {
  const {post, inserts} = app({OPENAI_API_KEY: 'x', ANTHROPIC_API_KEY: 'y'});
  const key = 'classic-brains-click-0001';
  const [a, b] = await Promise.all([post('/app/api/studio/drafts', create(), key), post('/app/api/studio/drafts', create(), key)]);
  assert.deepEqual([a.status, b.status], [201, 201]);
  assert.equal((await a.json()).id, (await b.json()).id);
  assert.equal(inserts.length, 1);
  const changed = await post('/app/api/studio/drafts', create({classic_brains: {...separate, drawing: {...drawing, reasoning: 'xhigh'}}}), key);
  assert.equal(changed.status, 409);
});

test('rewrite keeps the saved brains; changing them needs explicit confirmation and reuses completed work', async () => {
  const storyboard = {script: [{id: 'open', text: 'x', beat: 'hook'}], shots: [{seg: 'open', visual: 'v', action: 'a', camera: 'c', characters: []}]};
  const artwork = {cast: [{name: 'แว่น', portrait_code: 'def draw(c,t,p): pass'}], scenes: [{seg: 'open', type: 'custom', code: 'def draw(c,t,p): pass'}]};
  const draft = {id: '50000000-0000-0000-0000-000000000001', status: 'failed', topic: 'คนชื่อแว่นในไทยมีกี่คน', model: writing.model, reasoning: writing.reasoning,
    creative: {engine: 'classic', settings: CreativeSettings.parse({engine: 'classic'}), drawing_reasoning: 'max', classic_brains: {version: 1, ...separate}},
    storyboard, artwork, research: [], characters: [], problems: [], narration_style: null, narration_custom: null, presenter_kind: 'legacy'};
  const {post, rewrites} = app({OPENAI_API_KEY: 'x', ANTHROPIC_API_KEY: 'y', GEMINI_API_KEY: 'z'}, draft);
  const path = `/app/api/studio/drafts/${draft.id}/rewrite`;

  const kept = await post(path, {});
  assert.equal(kept.status, 201, await kept.clone().text());
  assert.deepEqual(JSON.parse(rewrites[0][22]).classic_brains, draft.creative.classic_brains, 'a plain retry keeps the original brains');
  assert.equal(rewrites[0][4], writing.model);

  const same = await post(path, {classic_brains: separate});
  assert.equal(same.status, 201, 'the same pair needs no confirmation');

  const next = {mode: 'separate', writing: {provider: 'gemini', model: 'gemini-3.1-pro-preview', reasoning: 'high'}, drawing: {...drawing, reasoning: 'xhigh'}};
  const unconfirmed = await post(path, {classic_brains: next});
  assert.equal(unconfirmed.status, 409);
  const body = await unconfirmed.json();
  assert.equal(body.needs_confirmation, 'brain_change');
  assert.match(body.error, /ยืนยันการเปลี่ยนสมอง/);
  assert.equal(rewrites.length, 2, 'no draft is queued before confirmation');

  const confirmed = await post(path, {classic_brains: next, confirm_brain_change: true});
  assert.equal(confirmed.status, 201, await confirmed.clone().text());
  const args = rewrites[2];
  assert.deepEqual([args[4], args[5]], ['gemini-3.1-pro-preview', 'high']);
  const creative = JSON.parse(args[22]);
  assert.deepEqual(creative.classic_brains, {version: 1, ...next});
  assert.equal(creative.drawing_reasoning, 'xhigh');
  assert.deepEqual(JSON.parse(args[24]), storyboard, 'the saved storyboard is reused');
  assert.deepEqual(JSON.parse(args[25]), artwork, 'completed characters and scenes are reused');
});

test('create accepts an optional spend cap for Classic brain drafts only, with its own lineage, and never auto-produces', async () => {
  const {post, inserts} = app({OPENAI_API_KEY: 'x', ANTHROPIC_API_KEY: 'y'});
  const cases: [unknown, RegExp][] = [
    [create({spend_cap_usd: 0}), /เพดานค่าใช้จ่ายต้องเป็นจำนวนเงิน 0\.01–100 ดอลลาร์/],
    [create({spend_cap_usd: '5.001'}), /ทศนิยมไม่เกิน 2 ตำแหน่ง/],
    [create({spend_cap_usd: 101}), /0\.01–100/],
    [create({classic_brains: undefined, spend_cap_usd: 5}), /เฉพาะ Classic ที่เลือกสมองเขียนบทและสมองวาดฉาก/],
  ];
  for (const [body, message] of cases) {
    const response = await post('/app/api/studio/drafts', body);
    assert.equal(response.status, 422, JSON.stringify(body));
    assert.match((await response.json()).error, message);
  }
  assert.equal(inserts.length, 0);
  const smoke = {mode: 'separate', writing: {provider: 'openai', model: 'gpt-6.2-sol', reasoning: 'high'}, drawing: {provider: 'anthropic', model: 'claude-sonnet-5-5', reasoning: 'high'}};
  const ok = await post('/app/api/studio/drafts', create({classic_brains: smoke, spend_cap_usd: '5', auto_produce: true}));
  assert.equal(ok.status, 201, await ok.clone().text());
  const creative = JSON.parse(inserts[0][18]);
  assert.equal(creative.spend_cap_usd, 5);
  assert.match(creative.spend_lineage, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(inserts[0][2], false, 'auto-production stays off');
  const second = await post('/app/api/studio/drafts', create({classic_brains: smoke, spend_cap_usd: 5}));
  assert.equal(second.status, 201);
  assert.notEqual(JSON.parse(inserts[1][18]).spend_lineage, creative.spend_lineage, 'each new draft has its own cap');
  assert.equal(JSON.parse(inserts[1][18]).spend_cap_usd, 5);
  const uncapped = await post('/app/api/studio/drafts', create());
  assert.equal(uncapped.status, 201);
  assert.equal('spend_cap_usd' in JSON.parse(inserts[2][18]), false);
});

test('rewrite keeps the lineage cap and cannot change or add one', async () => {
  const lineage = '60000000-0000-0000-0000-000000000001';
  const capped = {id: '50000000-0000-0000-0000-000000000009', status: 'failed', topic: 'คนชื่อแว่นในไทยมีกี่คน', model: writing.model, reasoning: writing.reasoning,
    creative: {engine: 'classic', settings: CreativeSettings.parse({engine: 'classic'}), drawing_reasoning: 'max', classic_brains: {version: 1, ...separate}, spend_cap_usd: 5, spend_lineage: lineage},
    research: [], characters: [], problems: [], narration_style: null, narration_custom: null, presenter_kind: 'legacy'};
  const {post, rewrites} = app({OPENAI_API_KEY: 'x', ANTHROPIC_API_KEY: 'y'}, capped);
  const path = `/app/api/studio/drafts/${capped.id}/rewrite`;
  for (const body of [{}, {spend_cap_usd: 5}, {creative: {mode: 'auto'}}]) {
    const response = await post(path, body);
    assert.equal(response.status, 201, JSON.stringify(body) + await response.clone().text());
    const creative = JSON.parse(rewrites.at(-1)![22]);
    assert.deepEqual([creative.spend_cap_usd, creative.spend_lineage], [5, lineage], JSON.stringify(body));
  }
  for (const value of [10, 4.99]) {
    const response = await post(path, {spend_cap_usd: value});
    assert.equal(response.status, 422);
    assert.match((await response.json()).error, /เพดานค่าใช้จ่ายของงานนี้ตั้งไว้แล้ว/);
  }
  const plain = {...capped, creative: {...capped.creative, spend_cap_usd: undefined, spend_lineage: undefined}};
  const other = app({OPENAI_API_KEY: 'x', ANTHROPIC_API_KEY: 'y'}, plain);
  const added = await other.post(`/app/api/studio/drafts/${plain.id}/rewrite`, {spend_cap_usd: 5});
  assert.equal(added.status, 422);
  assert.match((await added.json()).error, /ตั้งเพดานค่าใช้จ่ายได้ตอนสร้างร่างใหม่เท่านั้น/);
  assert.equal(other.rewrites.length, 0);
});

test('a rewrite that its cap cannot pay for is refused before it replaces the draft', async () => {
  const lineage = '60000000-0000-0000-0000-000000000003', spend = new MemorySpendStore();
  const brains = (over: object = {}) => ({...separate, ...over});
  const finished = {id: '50000000-0000-0000-0000-000000000012', status: 'ready', topic: 'x', model: writing.model, reasoning: writing.reasoning,
    creative: {engine: 'classic', settings: CreativeSettings.parse({engine: 'classic'}), classic_brains: {version: 1, ...separate}, spend_cap_usd: 5, spend_lineage: lineage},
    storyboard: {}, log: [], research: [], characters: [], problems: [], narration_style: null, narration_custom: null, presenter_kind: 'legacy'};
  const stopped = {...finished, status: 'failed'};
  const drawnBy = (brain: object) => ({...stopped, creative: {...finished.creative, classic_brains: {version: 1, ...brains({drawing: brain})}}});
  await spend.ensure(lineage, 5);
  // $0.50 is left. Two other brains: one worked on this lineage before, one did not.
  const cheap = {...writing, model: 'gpt-6.2-sol'}, unused = {...drawing, model: 'claude-haiku-5-5', reasoning: 'high'};
  for (const [stage, brain, usd, actual_usd] of [['writing', writing, 0.9, 3.5], ['approval', writing, 1.1, 0], ['drawing', drawing, 1.2, 1], ['repair', drawing, 1, 0], ['before', cheap, 0.3, 0]] as const)
    spend.rows.push({lineage, draft: finished.id, turn: 0, key: stage, stage, provider: brain.provider, model: brain.model, usd, state: 'settled', actual_usd, prompt_tokens: 1, output_tokens: 1});
  const env = {OPENAI_API_KEY: 'x', ANTHROPIC_API_KEY: 'y'};
  const rewrite = async (row: any, body: any) => {
    const {post, rewrites} = app(env, row, spend);
    const response = await post(`/app/api/studio/drafts/${finished.id}/rewrite`, body);
    return [response.status, rewrites.length, ((await response.json()) as any).error ?? ''];
  };
  const change = (over: object) => ({classic_brains: brains(over), confirm_brain_change: true}), note = {note: 'ขอตลกกว่านี้'};
  const all = /เหลือ \$0\.50 .*ประมาณ \$1\.32 .*สร้างร่างใหม่/, one = /เหลือ \$0\.50 .*ประมาณ \$0\.90 .*สร้างร่างใหม่/, unknown = /ยังไม่รู้ว่าสมองที่เลือกต้องใช้เงินเท่าไร .*สร้างร่างใหม่/;
  for (const [what, row, body, refusal] of [
    // Finished work is given up: a rewrite takes every step again, so the largest request of its brains counts, with a tenth more.
    ['a finished draft', finished, {}, all],
    ['a finished draft without a storyboard', {...finished, storyboard: null}, {}, all],
    ['a finished draft, another writer', finished, change({writing: cheap}), unknown],
    ['a finished draft, another drawer', finished, change({drawing: cheap}), unknown],
    ['a finished draft that was approved by hand before its new drawer sent anything', {...drawnBy(unused), status: 'ready'}, {}, unknown],
    ['a stopped draft with another note loses its pictures', stopped, note, all],
    ['another note and another brain', stopped, {...note, ...change({writing: cheap})}, unknown],
    // A stopped draft goes on, or has nothing to lose: refused only when not even the smallest request of its brains fits.
    ['a stopped draft', stopped, {}, one],
    ['a stopped draft without pictures, another note', {...stopped, storyboard: null}, note, one],
    // One request for a plan of three minutes may answer 2.5 times as much as one for a minute. The drawer sends one scene per answer,
    // whatever the length. A shorter clip saves nothing for sure.
    ['a finished draft becomes a longer clip', finished, {target_seconds: 180}, /เหลือ \$0\.50 .*ประมาณ \$3\.03 .*สร้างร่างใหม่/],
    ['a stopped draft becomes a longer clip', stopped, {target_seconds: 180}, /เหลือ \$0\.50 .*ประมาณ \$3\.03 .*สร้างร่างใหม่/],
    ['a stopped draft without pictures becomes a longer clip', {...stopped, storyboard: null}, {target_seconds: 180}, /เหลือ \$0\.50 .*ประมาณ \$1\.00 .*สร้างร่างใหม่/],
    ['one brain for both answers more in every step', drawnBy(writing), {target_seconds: 180}, /เหลือ \$0\.50 .*ประมาณ \$3\.03 .*สร้างร่างใหม่/],
    ['a stopped draft becomes a longer clip, its dear drawer has paid work left', {...drawnBy(drawing), model: cheap.model, creative: {...finished.creative, classic_brains: {version: 1, ...brains({writing: cheap})}}}, {target_seconds: 180}, /เหลือ \$0\.50 .*ประมาณ \$1\.32 .*สร้างร่างใหม่/],
    // An answer of Claude has 32,000 tokens for a minute and 64,000, the most of its models, for three.
    ['a clip by Claude becomes longer', {...finished, model: drawing.model, reasoning: drawing.reasoning, creative: {...finished.creative, classic_brains: {version: 1, mode: 'linked', writing: drawing, drawing}}}, {target_seconds: 180}, /เหลือ \$0\.50 .*ประมาณ \$2\.64 .*สร้างร่างใหม่/],
    ['a finished long draft becomes a shorter clip', {...finished, target_seconds: 180}, {target_seconds: 30}, all],
    ['a finished long draft keeps its length', {...finished, target_seconds: 180}, {}, all],
    ['a stopped draft with a cheaper drawer', drawnBy(cheap), {}, null],
    ['its drawer has sent nothing yet', drawnBy(unused), {}, null],
    // What the brains asked for before says nothing about the work that is left for another one.
    ['another writer goes on', stopped, change({writing: cheap}), null],
    ['another drawer goes on', stopped, change({drawing: unused}), null],
    ['the writer draws the rest', stopped, change({drawing: writing}), null],
  ] as [string, any, any, RegExp | null][]) {
    const [status, stored, error] = await rewrite(row, body);
    assert.deepEqual([status, stored], refusal ? [409, 0] : [201, 1], what + ': ' + error);
    assert.match(error, refusal ?? /^$/, what);
  }
  const view = async (row: any) => ((await (await app(env, row, spend).hono.request(`/app/api/studio/drafts/${finished.id}`)).json()) as any).rewrite_refusal;
  assert.match(await view(finished), all, 'the page says it before the press');
  assert.match(await view(stopped), one);
  assert.equal(await view(drawnBy(cheap)), null);
  // Nothing at all is sent for a lineage that was stopped.
  await spend.block(lineage, 'ตรวจยอด');
  const blocked = await rewrite(stopped, change({writing: cheap}));
  assert.deepEqual(blocked.slice(0, 2), [409, 0]);
  assert.match(blocked[2], /ตรวจยอด/);
});

test('draft view shows the cap, spend, reservations and a block reason of the lineage', async () => {
  const lineage = '60000000-0000-0000-0000-000000000002', spend = new MemorySpendStore();
  const draft = {id: '50000000-0000-0000-0000-000000000010', status: 'failed', topic: 'x', model: writing.model, reasoning: writing.reasoning, log: [], problems: [], research: [],
    creative: {engine: 'classic', settings: CreativeSettings.parse({engine: 'classic'}), classic_brains: {version: 1, ...separate}, spend_cap_usd: 5, spend_lineage: lineage}};
  const view = async (store = spend, row: any = draft) => (await app({OPENAI_API_KEY: 'x', ANTHROPIC_API_KEY: 'y'}, row, store).hono.request(`/app/api/studio/drafts/${draft.id}`)).json();
  // Before the planner creates the ledger row, the view shows the saved cap with nothing used.
  assert.deepEqual((await view()).spend, {lineage_id: lineage, cap_usd: 5, committed_usd: 0, settled_usd: 0, reserved_usd: 0, remaining_usd: 5, blocked_reason: null, requests: 0, usd_to_thb: 34});
  await spend.ensure(lineage, 5);
  spend.rows.push({lineage, draft: draft.id, turn: 0, key: 'main', stage: 'writing', provider: 'openai', model: 'gpt-6.2-sol', usd: 1, state: 'settled', actual_usd: 0.25, prompt_tokens: 1, output_tokens: 1},
    {lineage, draft: draft.id, turn: 1, key: 'draw-main', stage: 'drawing', provider: 'anthropic', model: 'claude-sonnet-5-5', usd: 0.5, state: 'reserved'});
  await spend.block(lineage, 'ตรวจยอด');
  const shown = (await view()).spend;
  assert.deepEqual([shown.cap_usd, shown.settled_usd, shown.reserved_usd, shown.committed_usd, shown.remaining_usd, shown.blocked_reason, shown.requests], [5, 0.25, 0.5, 0.75, 4.25, 'ตรวจยอด', 2]);
  // A draft of a Community winner has no creative settings. Its maximum belongs to its research job.
  const community = {...draft, creative: null, research_job_id: lineage};
  assert.deepEqual((await view(spend, community)).spend, shown);
  assert.equal((await view(spend, {...community, research_job_id: draft.id})).spend, null, 'a draft whose lineage has no maximum');
});

test('draft view names the saved brains and every stage model without a catalog load', async () => {
  const draft = {id: '50000000-0000-0000-0000-000000000011', status: 'ready', topic: 'x', model: 'gpt-6.2-sol', reasoning: 'high', log: [], problems: [], research: [],
    usage: {stages: [{stage: 'research', provider: 'openai', model: 'gpt-6.2-sol'}, {stage: 'drawing', provider: 'anthropic', model: 'claude-sonnet-5-5'},
      {stage: 'drawing', provider: 'gemini', model: 'gemini-3.1-pro-preview'}]},
    creative: {engine: 'classic', settings: CreativeSettings.parse({engine: 'classic'}), classic_brains: {version: 1, mode: 'separate',
      writing: {provider: 'openai', model: 'gpt-6.2-sol', reasoning: 'high'}, drawing: {provider: 'anthropic', model: 'claude-sonnet-5-5', reasoning: 'high'}}}};
  const view = async (row: any) => (await app({OPENAI_API_KEY: 'x', ANTHROPIC_API_KEY: 'y'}, row).hono.request(`/app/api/studio/drafts/${row.id}`)).json();
  assert.deepEqual((await view(draft)).brain_labels, {'gpt-6.2-sol': 'GPT-6.2 Sol', 'claude-sonnet-5-5': 'Claude Sonnet 5.5', 'gemini-3.1-pro-preview': 'Gemini 3.1 Pro Preview'});
  assert.equal((await view({...draft, creative: {...draft.creative, classic_brains: undefined}})).brain_labels, null, 'drafts without saved brains have no labels');
});
