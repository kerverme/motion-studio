import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {reserveRates} from './clip-costs.js';
import {BudgetedFirecrawl, PgResearchBudget, ResearchBudgetError} from './firecrawl-budget.js';
import {
  MemorySpendStore, PgSpendStore, SpendCapError, SpendGuard, guardedFirecrawl, imageSize, imageTokenBound, measureRequest, parseSpendCap,
  requestBound, responseCost, REQUEST_OVERHEAD_TOKENS, SEARCH_CONTENT_TOKENS, UNKNOWN_IMAGE_TOKENS, WEB_SEARCH_USD, type SpendStore,
} from './planner-spend.js';

const MIGRATION = readFileSync(new URL('../migrations/053_planner_spend_cap.sql', import.meta.url), 'utf8');

// Image headers only: the bound reads the size, never decodes pixels.
function png(width: number, height: number) {
  const b = Buffer.alloc(33);
  b.writeUInt32BE(0x89504e47, 0); b.writeUInt32BE(0x0d0a1a0a, 4); b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20);
  return b.toString('base64');
}
function jpeg(width: number, height: number) {
  // SOI, an APP0 segment, then SOF0 with height before width.
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.from('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const sof = Buffer.alloc(19); sof[0] = 0xff; sof[1] = 0xc0; sof.writeUInt16BE(17, 2); sof[4] = 8; sof.writeUInt16BE(height, 5); sof.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]).toString('base64');
}
function gif(width: number, height: number) {
  const b = Buffer.alloc(13); b.write('GIF89a', 0, 'ascii'); b.writeUInt16LE(width, 6); b.writeUInt16LE(height, 8);
  return b.toString('base64');
}
function webp(width: number, height: number) {
  const b = Buffer.alloc(30); b.write('RIFF', 0, 'ascii'); b.write('WEBP', 8, 'ascii'); b.write('VP8X', 12, 'ascii');
  b.writeUIntLE(width - 1, 24, 3); b.writeUIntLE(height - 1, 27, 3);
  return b.toString('base64');
}

test('owner cap input: USD with at most two decimals, 0.01 to 100', () => {
  for (const [input, usd] of [[5, 5], ['5', 5], ['0.29', 0.29], [0.29, 0.29], ['100', 100], ['4.5', 4.5]] as const) assert.equal(parseSpendCap(input), usd);
  for (const empty of [undefined, null, '']) assert.equal(parseSpendCap(empty), undefined);
  for (const bad of [0, -1, 100.01, '5.001', 0.001, 'abc', '5 USD', Infinity, NaN, {}, true])
    assert.throws(() => parseSpendCap(bad), /เพดานค่าใช้จ่ายต้องเป็นจำนวนเงิน 0\.01–100 ดอลลาร์/);
});

test('image sizes come from PNG, JPEG, GIF and WebP headers; an unreadable image gets the largest allowance', () => {
  assert.deepEqual(imageSize(png(1080, 1920)), {width: 1080, height: 1920});
  assert.deepEqual(imageSize(jpeg(640, 480)), {width: 640, height: 480});
  assert.deepEqual(imageSize(gif(32, 16)), {width: 32, height: 16});
  assert.deepEqual(imageSize(webp(800, 600)), {width: 800, height: 600});
  assert.equal(imageSize('ZnJhbWU='), null);
  // 1080x1920: 34 x 60 patches of 32 px, three tokens each, plus a fixed allowance.
  assert.equal(imageTokenBound(png(1080, 1920)), 3 * 34 * 60 + 1000);
  assert.ok(imageTokenBound(png(1080, 1920)) >= Math.ceil(1080 * 1920 / 750), 'at least Claude\'s documented w*h/750');
  assert.equal(imageTokenBound('ZnJhbWU='), UNKNOWN_IMAGE_TOKENS);
});

test('request size excludes image data and counts each image once, in every provider shape', () => {
  const img = png(1080, 1920), bound = imageTokenBound(img);
  const openai = measureRequest({model: 'gpt-6.2-sol', input: [{role: 'user', content: [{type: 'input_text', text: 'ดูภาพนี้'}, {type: 'input_image', image_url: `data:image/png;base64,${img}`}]}]});
  const claude = measureRequest({model: 'claude-sonnet-5-5', messages: [{role: 'user', content: [{type: 'image', source: {type: 'base64', media_type: 'image/png', data: img}}]}]});
  const gemini = measureRequest({contents: [{role: 'user', parts: [{inlineData: {mimeType: 'image/png', data: img}}]}]});
  for (const m of [openai, claude, gemini]) {
    assert.equal(m.images, 1);
    assert.equal(m.imageTokens, bound);
  }
  assert.ok(openai.textBytes < 200, 'base64 data is not counted as text');
  // Thai text: UTF-8 bytes (three per character), never fewer than its tokens.
  assert.equal(measureRequest({t: 'ก'.repeat(100)}).textBytes, JSON.stringify({t: ''}).length + 300);
});

const writerBody = (extra: object = {}) => ({model: 'gpt-6.2-sol', instructions: 'Write the script.', input: [{role: 'user', content: 'หัวข้อ'}],
  tools: [{type: 'function', name: 'plan_story'}, {type: 'web_search'}], max_output_tokens: 24000, max_tool_calls: 3, ...extra});

test('request bound: input bytes, overhead, carried conversation and web search content at the dearest input rate, plus the output limit', () => {
  const rates = reserveRates('gpt-6.2-sol')!;
  assert.deepEqual(rates, {input: 2.5, output: 10}, 'input is priced at the cache-write rate when that is higher');
  const body = writerBody(), bytes = measureRequest(body).textBytes;
  const bound = requestBound('openai', 'gpt-6.2-sol', body, {prompt_tokens: 50_000, output_tokens: 8_000});
  const input = bytes + REQUEST_OVERHEAD_TOKENS + 58_000 + 3 * SEARCH_CONTENT_TOKENS;
  assert.equal(bound.input_tokens, input);
  assert.equal(bound.output_tokens, 24000);
  assert.ok(Math.abs(bound.usd - ((input * 2.5 + 24000 * 10) / 1e6 + 3 * WEB_SEARCH_USD)) < 1e-7);
  const sonnet = requestBound('anthropic', 'claude-sonnet-5-5', {model: 'claude-sonnet-5-5', max_tokens: 20000, tools: [{name: 'draw_scene', input_schema: {}}], messages: []});
  assert.equal(sonnet.output_tokens, 20000);
  assert.ok(sonnet.usd >= 20000 * 10 / 1e6);
  assert.equal(requestBound('gemini', 'gemini-3.1-pro-preview', {generationConfig: {maxOutputTokens: 32000}, contents: []}).output_tokens, 32000);
});

test('a request whose maximum cost cannot be bounded is never reserved or sent', () => {
  assert.throws(() => requestBound('openai', 'gpt-unknown-model', writerBody()), (e: any) => e instanceof SpendCapError && /ยังไม่มีราคาอ้างอิง/.test(e.message));
  assert.throws(() => requestBound('openai', 'gpt-6.2-sol', writerBody({max_output_tokens: undefined})), /ไม่มีเพดานโทเค็นขาออก/);
  assert.throws(() => requestBound('openai', 'gpt-6.2-sol', writerBody({max_tool_calls: undefined})), /ไม่มีจำนวนครั้งสูงสุด/);
  assert.throws(() => requestBound('openai', 'gpt-6.2-sol', writerBody({tools: [{type: 'code_interpreter'}]})), /เครื่องมือของผู้ให้บริการ/);
  assert.throws(() => requestBound('anthropic', 'claude-sonnet-5-5', {max_tokens: 1000, tools: [{type: 'web_search_20260318', name: 'web_search'}]}), /เครื่องมือของผู้ให้บริการ/);
  assert.throws(() => requestBound('anthropic', 'claude-sonnet-5-5', {messages: []}), /ไม่มีเพดานโทเค็นขาออก/);
});

test('billed cost of a response, priced like the cost card', () => {
  const openai = responseCost('openai', 'gpt-6.2-sol', {usage: {input_tokens: 10_000, output_tokens: 2_000, input_tokens_details: {cached_tokens: 4_000}},
    output: [{type: 'web_search_call', action: {type: 'search'}}, {type: 'web_search_call', action: {type: 'open_page'}}, {type: 'message'}]});
  assert.equal(openai.web_calls, 2);
  assert.equal(openai.prompt_tokens, 10_000);
  assert.ok(Math.abs(openai.usd! - ((6_000 * 2 + 4_000 * 0.1 + 2_000 * 10) / 1e6 + 0.02)) < 1e-9);
  const claude = responseCost('anthropic', 'claude-sonnet-5-5', {usage: {input_tokens: 1_000, output_tokens: 500, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 2_000}});
  assert.equal(claude.prompt_tokens, 7_000);
  assert.ok(Math.abs(claude.usd! - (1_000 * 2 + 500 * 10 + 4_000 * 0.1 + 2_000 * 2.5) / 1e6) < 1e-9);
  assert.equal(responseCost('anthropic', 'not-a-priced-model', {usage: {input_tokens: 1}}).usd, null);
});

async function pgStore() {
  const db = new PGlite();
  await db.exec(MIGRATION);
  await db.exec(MIGRATION); // idempotent at boot
  const client = {query: async (sql: string, args: any[] = []) => {
    const r: any = await db.query(sql, args);
    return {rows: r.rows, rowCount: r.affectedRows ?? r.rows.length};
  }};
  return {db, store: new PgSpendStore(client as any)};
}

const L = '40000000-0000-0000-0000-000000000001', D1 = '50000000-0000-0000-0000-000000000001', D2 = '50000000-0000-0000-0000-000000000002';
const call = (over: object = {}) => ({lineage: L, draft: D1, turn: 0, key: 'main', stage: 'writing', provider: 'openai', model: 'gpt-6.2-sol', usd: 1, ...over});

// The same ledger rules for the in-memory store used by flow tests and for PostgreSQL.
for (const [name, make] of [['PostgreSQL (migration 053)', async () => (await pgStore()).store], ['in-memory', async () => new MemorySpendStore()]] as [string, () => Promise<SpendStore>][]) {
  test(`${name} ledger: reserve before sending, settle once, never exceed or raise the cap`, async () => {
    const store = await make();
    assert.equal(await store.status(L), null);
    await assert.rejects(store.reserve(call()), /ไม่พบเพดานค่าใช้จ่าย/);
    await store.ensure(L, 5);
    await store.ensure(L, 50);
    assert.equal((await store.status(L))!.cap_usd, 5, 'an existing cap is never changed');

    await store.reserve(call({usd: 2}));
    await store.reserve(call({usd: 2}));
    assert.equal((await store.status(L))!.requests, 1, 'the same call reserves once');
    await store.reserve(call({key: 'research-1', stage: 'research', usd: 2.5}));
    // 4.5 committed: a request that may cost 0.51 does not fit and is not recorded.
    await assert.rejects(store.reserve(call({turn: 1, key: 'draw-main', stage: 'drawing', provider: 'anthropic', model: 'claude-sonnet-5-5', usd: 0.51})),
      (e: any) => e instanceof SpendCapError && /ใช้และจองไว้ \$4\.50 \(฿153\) จากเพดาน \$5\.00 \(฿170\) คำขอถัดไป \(วาดฉาก\) อาจใช้ได้ถึง \$0\.51/.test(e.message));
    assert.equal((await store.status(L))!.requests, 2);

    assert.deepEqual(await store.pending(D1, 0, 'main'), {provider: 'openai', model: 'gpt-6.2-sol', reserved_usd: 2});
    assert.deepEqual([await store.perRequest(L, ['claude-sonnet-5-5', 'gpt-6.2-sol']), await store.perRequest(L, ['claude-sonnet-5-5']), await store.perRequest(D1, ['gpt-6.2-sol'])], [{least: 2, most: 2.5}, null, null]);
    assert.equal(await store.settle(D1, 0, 'main', {actual_usd: 0.4, prompt_tokens: 30_000, output_tokens: 4_000}), true);
    assert.equal(await store.settle(D1, 0, 'main', {actual_usd: 9, prompt_tokens: 1, output_tokens: 1}), false, 'settled once');
    assert.equal(await store.pending(D1, 0, 'main'), null);
    let status = (await store.status(L))!;
    assert.deepEqual([status.settled_usd, status.reserved_usd, status.committed_usd], [0.4, 2.5, 2.9]);

    // A settled request is never sent again under the same key (the planner gives every Firecrawl attempt its own key).
    await assert.rejects(store.reserve(call()), /ถูกบันทึกค่าใช้จ่ายไว้แล้ว จึงไม่ส่งซ้ำ/);
    await store.reserve(call({key: 'firecrawl:t1:a', stage: 'research', provider: 'firecrawl', model: 'firecrawl/v2/scrape', usd: 0.06}));
    await store.settle(D1, 0, 'firecrawl:t1:a', {actual_usd: 0, prompt_tokens: 0, output_tokens: 0});
    await assert.rejects(store.reserve(call({key: 'firecrawl:t1:a', stage: 'research', provider: 'firecrawl', model: 'firecrawl/v2/scrape', usd: 0.06})), /ไม่ส่งซ้ำ/);

    // The conversation's largest earlier request carries into the next bound; other keys and later turns do not.
    await store.reserve(call({draft: D2, turn: 4, usd: 0.5}));
    await store.settle(D2, 4, 'main', {actual_usd: 0.3, prompt_tokens: 80_000, output_tokens: 6_000});
    await store.reserve(call({draft: D2, turn: 5, usd: 0.5}));
    await store.settle(D2, 5, 'main', {actual_usd: 0.1, prompt_tokens: 20_000, output_tokens: 1_000});
    assert.deepEqual(await store.prior(D2, 'main', 9), {prompt_tokens: 80_000, output_tokens: 6_000});
    assert.equal(await store.prior(D2, 'main', 4), null);
    assert.equal(await store.prior(D2, 'draw-main', 9), null);
    status = (await store.status(L))!;
    assert.ok(Math.abs(status.committed_usd - 3.3) < 1e-9, 'retries and rewrites (D2) share the lineage total');

    await store.settle(D1, 0, 'research-1', {actual_usd: 0.1, prompt_tokens: 1, output_tokens: 1});
    assert.deepEqual(await store.perRequest(L, ['gpt-6.2-sol']), {least: 0.5, most: 2.5}, 'what they reserved, not what they cost');

    await store.block(L, 'first reason');
    await store.block(L, 'second reason');
    assert.equal((await store.status(L))!.blocked_reason, 'first reason');
    await assert.rejects(store.reserve(call({draft: D2, turn: 9, usd: 0.01})), /หยุดส่งคำขอของงานนี้ไว้แล้ว: first reason/);
  });
}

test('PostgreSQL ledger: the cap must be 0.01 to 100 USD and a reservation needs its cap row', async () => {
  const {db} = await pgStore();
  await assert.rejects(db.query('INSERT INTO planner_spend_caps (lineage_id, cap_usd) VALUES ($1, 0)', [L]));
  await assert.rejects(db.query('INSERT INTO planner_spend_caps (lineage_id, cap_usd) VALUES ($1, 100.01)', [L]));
  await assert.rejects(db.query(`INSERT INTO planner_spend_requests (lineage_id,draft_id,turn,call_key,stage,provider,model,reserved_usd)
    VALUES ($1,$2,0,'main','writing','openai','gpt-6.2-sol',1)`, [L, D1]));
});

test('guard: conversation requests carry their largest earlier request; a bill above the reservation stops the lineage', async () => {
  const store = new MemorySpendStore();
  await store.ensure(L, 5);
  const guard = new SpendGuard(store, L, D1);
  const body = {model: 'claude-sonnet-5-5', max_tokens: 20000, messages: [{role: 'user', content: 'x'}]};
  await guard.before(0, 'draw-main', 'drawing', 'anthropic', 'claude-sonnet-5-5', body);
  await guard.after(0, 'draw-main', {usage: {input_tokens: 2_000, output_tokens: 10_000}});
  await guard.before(1, 'draw-main', 'drawing', 'anthropic', 'claude-sonnet-5-5', body);
  const [first, second] = store.rows;
  assert.ok(Math.abs(second.usd - first.usd - 12_000 * 2.5 / 1e6) < 1e-7, 'the next turn reserves the earlier prompt and output again as input');
  await guard.before(1, 'research-1', 'research', 'openai', 'gpt-6.2-sol', writerBody());
  assert.equal(store.rows.at(-1)!.usd, requestBound('openai', 'gpt-6.2-sol', writerBody()).usd, 'research reads carry nothing');
  // Billed above its reservation: settled at the billed amount, then every later request is refused.
  await assert.rejects(guard.after(1, 'draw-main', {usage: {input_tokens: 5_000_000, output_tokens: 10}}), /เกินยอดที่จองไว้/);
  assert.equal(store.rows[1].actual_usd! > store.rows[1].usd, true);
  await assert.rejects(guard.before(2, 'draw-main', 'drawing', 'anthropic', 'claude-sonnet-5-5', body), /หยุดส่งคำขอของงานนี้ไว้แล้ว/);
});

test('guard: Firecrawl reserves its maximum, a rejected request releases its reservation, and a Firecrawl bill above it blocks', async () => {
  const store = new MemorySpendStore();
  await store.ensure(L, 5);
  const guard = new SpendGuard(store, L, D1);
  await guard.beforeFixed(0, 'firecrawl:a', 'firecrawl/v2/scrape', 0.06);
  await guard.afterFixed(0, 'firecrawl:a', 0);
  assert.deepEqual([store.rows[0].stage, store.rows[0].state, store.rows[0].actual_usd], ['research', 'settled', 0]);
  await guard.before(0, 'main', 'writing', 'openai', 'gpt-6.2-sol', writerBody());
  await guard.release(0, 'main');
  assert.deepEqual([store.rows[1].state, store.rows[1].actual_usd], ['settled', 0]);
  await guard.beforeFixed(1, 'firecrawl:b', 'firecrawl/v2/scrape', 0.06);
  await assert.rejects(guard.afterFixed(1, 'firecrawl:b', 0.08), /เกินยอดที่จองไว้/);
  assert.ok(store.caps.get(L)!.blocked_reason);
});

test('Firecrawl through the cap settles from the research ledger and Firecrawl\'s reported credits, and an overrun stops the planner', async () => {
  // The real Firecrawl ledger (migration 015) and the cap ledger (053) on PostgreSQL in WASM.
  const db = new PGlite();
  try {
    await db.exec("CREATE TABLE drafts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),parent_id uuid,status text,usage jsonb NOT NULL DEFAULT '{}',research jsonb NOT NULL DEFAULT '[]');");
    await db.exec(readFileSync(new URL('../migrations/015_research_budget.sql', import.meta.url), 'utf8'));
    await db.exec(MIGRATION);
    const client = {query: (sql: string, args: any[] = []) => db.query(sql, args), release: () => {}};
    const research = new PgResearchBudget({...client, connect: async () => client} as any);
    const job = '20000000-0000-0000-0000-000000000001', rate = 0.02;
    const reply: {body: any; status: number}[] = [];
    let sent = 0;
    const fc = new BudgetedFirecrawl(research, {apiKey: 'mock', baseUrl: 'https://mock.firecrawl', fetch: async () => {
      sent++;
      const r = reply.shift()!;
      return new Response(JSON.stringify(r.body), {status: r.status, headers: {'content-type': 'application/json'}});
    }});
    const page = (url: string, creditsUsed?: number) => ({success: true, ...(creditsUsed == null ? {} : {creditsUsed}),
      data: {markdown: 'Verified published source text.', metadata: {sourceURL: url, title: 'Report', statusCode: 200}}});
    const store = new PgSpendStore(client as any);
    await store.ensure(L, 5);
    const guard = new SpendGuard(store, L, D1);
    const ledger = async () => { const b = await research.snapshot(job); return {committed: b.committed, reported: b.reported}; };
    const scrape = (turn: number, url: string) => guardedFirecrawl(guard, turn, `firecrawl:${turn}`, 3, rate, ledger,
      () => fc.request(job, '/v2/scrape', {url}, {webAttempted: true, reason: 'The table is missing from the page read.'}));
    const row = async (turn: number) => (await db.query<any>(`SELECT state, reserved_usd::float8 AS reserved, actual_usd::float8 AS actual
      FROM planner_spend_requests WHERE draft_id=$1 AND call_key=$2`, [D1, `firecrawl:${turn}`])).rows[0];

    // Reported below the maximum: the research ledger keeps the maximum, so the cap does too.
    reply.push({status: 200, body: page('https://a.example/one', 1)});
    await scrape(1, 'https://a.example/one');
    assert.deepEqual(await row(1), {state: 'settled', reserved: 0.06, actual: 0.06});
    // A cache hit sends nothing and costs nothing.
    await scrape(2, 'https://a.example/one');
    assert.deepEqual(await row(2), {state: 'settled', reserved: 0.06, actual: 0});
    // A failed request keeps the maximum.
    reply.push({status: 500, body: {success: false}});
    await assert.rejects(scrape(3, 'https://a.example/two'), ResearchBudgetError);
    assert.deepEqual(await row(3), {state: 'settled', reserved: 0.06, actual: 0.06});
    assert.equal(sent, 2);

    // Firecrawl reports 4 credits for a 3-credit reservation: the cap records $0.08, blocks the lineage,
    // and the error is a planner stop (not a tool error the model could continue past).
    reply.push({status: 200, body: page('https://a.example/three', 4)});
    const stop = await scrape(4, 'https://a.example/three').then(() => null, (e: unknown) => e);
    assert.ok(stop instanceof SpendCapError, `expected a planner stop, got ${stop}`);
    assert.match((stop as Error).message, /ถูกคิด \$0\.08 \(฿3\) เกินยอดที่จองไว้ \$0\.06/);
    assert.deepEqual(await row(4), {state: 'settled', reserved: 0.06, actual: 0.08});
    assert.match((await store.status(L))!.blocked_reason!, /เกินยอดที่จองไว้/);
    assert.equal((await research.snapshot(job)).blocked_reason, 'cost_mismatch');
    await assert.rejects(guard.before(5, 'main', 'writing', 'openai', 'gpt-6.2-sol', writerBody()), /หยุดส่งคำขอของงานนี้ไว้แล้ว/);
    assert.equal(sent, 3);

    // The same overrun on a page with no usable text (another lineage and research job): the reported
    // charge is kept, so the cap still sees $0.08 and stops the planner instead of returning a tool error.
    const L2 = '40000000-0000-0000-0000-000000000002', job2 = '20000000-0000-0000-0000-000000000002';
    await store.ensure(L2, 5);
    const guard2 = new SpendGuard(store, L2, D2);
    const ledger2 = async () => { const b = await research.snapshot(job2); return {committed: b.committed, reported: b.reported}; };
    reply.push({status: 200, body: {success: true, creditsUsed: 4, data: {markdown: '', metadata: {statusCode: 200}}}});
    const empty = await guardedFirecrawl(guard2, 1, 'firecrawl:empty', 3, rate, ledger2,
      () => fc.request(job2, '/v2/scrape', {url: 'https://a.example/empty'}, {webAttempted: true, reason: 'The table is missing from the page read.'})).then(() => null, (e: unknown) => e);
    assert.ok(empty instanceof SpendCapError, `expected a planner stop, got ${empty}`);
    assert.equal((await db.query<any>("SELECT actual_usd::float8 AS actual FROM planner_spend_requests WHERE call_key='firecrawl:empty'")).rows[0].actual, 0.08);
    assert.match((await store.status(L2))!.blocked_reason!, /เกินยอดที่จองไว้/);
    assert.equal(sent, 4);
  } finally {
    await db.close();
  }
});
