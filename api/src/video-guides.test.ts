import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, beforeEach, test, type TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { Hono } from 'hono';
import type pg from 'pg';
import { ResearchBudgetError } from './firecrawl-budget.js';
import { createArenaSync } from './video-arena.js';
import { currentModelGuide } from './video-director-guides.js';
import { ensureVideoKnowledge } from './video-director-knowledge.js';
import { directorKnowledgeContext, directVideoScene, type DirectionInput } from './video-director.js';
import { approveGuides, createGuideLookups, GuideRefusal, readGuides, registerVideoGuides, type GuideState } from './video-guides.js';

const db = new PGlite();
after(() => db.close());
const run = async (sql: string, params?: any[]) => {
  const result = await db.query<any>(sql, params);
  return { ...result, rowCount: result.affectedRows ?? result.rows.length };
};
const pool = { query: run, connect: async () => ({ query: run, release() {} }) } as unknown as pg.Pool;
beforeEach(async () => {
  await db.exec(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; CREATE TABLE jobs(id uuid PRIMARY KEY);
    CREATE TABLE drafts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),parent_id uuid,status text,usage jsonb NOT NULL DEFAULT '{}',research jsonb NOT NULL DEFAULT '[]')`);
  for (const file of [
    '015_research_budget',
    '035_video_arena',
    '038_video_director',
    '039_video_model_benchmarks',
    '040_video_director_research',
    '054_video_guide_approval'
  ])
    await db.exec(await readFile(new URL('../migrations/' + file + '.sql', import.meta.url), 'utf8'));
});

const kling = {
  endpoint_id: 'fal-ai/kling-video/v3/text-to-video',
  name: 'Kling 3',
  category: 'text-to-video' as const,
  available: true,
  input_schema: { properties: { prompt: { type: 'string', maxLength: 5000, description: 'Subject and action.' } } },
  schema_hash: 'schema-1',
  audio: false,
  resolutions: ['720p'],
  durations: [5, 10],
  checked_at: new Date().toISOString(),
  source_url: 'https://fal.ai/models/fal-ai/kling-video/v3/text-to-video/api'
};
/** fal's page of a model, as readFalDocumentation gets it. */
const falPage = (endpoint: string, intro = 'A video model.') =>
  `# Video\n> ${intro}\n\`https://fal.run/${endpoint}\`\n### Input Schema\n- **\`prompt\`** Moving subject.\n### Output Schema`;
const guidePage = 'https://klingai.com/docs/prompting';
const passage = { tag: 'guide_camera', source: guidePage, text: 'Lead with framing. Evidence: Describe the opening frame.' };

test('neither the daily check nor "รีเฟรชอันดับ" sends a request that costs money', async (t) => {
  const key = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'test-only';
  t.after(() => (key === undefined ? delete process.env.OPENAI_API_KEY : (process.env.OPENAI_API_KEY = key)));
  const sha = 'a'.repeat(40);
  let intro = 'A video model.',
    names = ['Kling 3'];
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: any) => {
    const url = new URL(String(input));
    asked.push(url.host);
    return url.host === 'fal.ai'
      ? new Response(falPage(url.pathname.slice('/models/'.length, -'/llms.txt'.length), intro))
      : new Response('{}', { status: 500 });
  });
  const sync = createArenaSync(pool, {
    request: async (input) =>
      new URL(String(input)).hostname === 'huggingface.co'
        ? Response.json({ id: 'lmarena-ai/leaderboard-dataset', sha })
        : Response.json(
            {
              partial: false,
              num_rows_total: names.length,
              rows: names.map((model_name, i) => ({
                row_idx: i,
                row: { model_name, organization: 'provider', rating: 1400, rank: i + 1, category: 'overall', leaderboard_publish_date: '2026-11-09' }
              }))
            },
            { headers: { 'x-revision': sha } }
          ),
    createDiscovery: () => async (name, category) =>
      category === 'text-to-video' ? { ...kling, name, endpoint_id: 'fal-ai/' + name.toLowerCase().replaceAll(' ', '-') + '/text-to-video', price: null } : null
  });
  const versions = async () => (await db.query<any>('SELECT count(*)::int AS n FROM video_prompt_knowledge')).rows[0].n;
  /** One check, until the free documentation is stored and nothing else follows. */
  async function check(force: boolean, documents: number) {
    asked.length = 0;
    const { started, done } = await sync.begin(force);
    assert.ok(started);
    await done;
    for (let i = 0; i < 200 && (await versions()) < documents; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(await versions(), documents);
    await new Promise((r) => setTimeout(r, 100));
    return [...new Set(asked)];
  }
  assert.deepEqual(await check(false, 1), ['fal.ai'], 'a new model');
  names = ['Kling 3', 'Veo 4'];
  assert.deepEqual(await check(true, 2), ['fal.ai'], 'another new model after "รีเฟรชอันดับ"');
  intro = 'A video model with a new description.';
  await db.exec("UPDATE video_prompt_knowledge SET checked_at=now()-interval '25 hours'");
  assert.deepEqual(await check(true, 4), ['fal.ai'], 'changed documentation');
  await db.exec(`UPDATE video_model_guide_research SET refresh_month=refresh_month-interval '1 month';
    UPDATE video_arena_sync SET next_sync_at=now()`);
  assert.deepEqual(await check(false, 4), [], 'a new month');
  assert.equal((await db.query('SELECT 1 FROM video_model_guide_research')).rows.length, 0);
});

test('a guide that was paid for stays in use when fal changes the documentation of the model', async () => {
  const read = (intro: string) => async () => ({ url: 'https://fal.ai/models/' + kling.endpoint_id + '/llms.txt', text: falPage(kling.endpoint_id, intro) });
  const before = await ensureVideoKnowledge(pool, kling, { read: read('First description.'), now: new Date(Date.now() - 86_400_000) });
  // As the look-up has stored it so far.
  const stored = { ...before, version: 'guide-of-the-first-description', documents: [...before.documents, passage] };
  await db.query(
    `INSERT INTO video_model_guide_research(endpoint_id,base_version,refresh_month,status,model,enriched_profile) VALUES($1,$2,'2026-12-01','ready','test',$3)`,
    [kling.endpoint_id, before.version, JSON.stringify(stored)]
  );
  await db.query(
    `INSERT INTO video_arena_snapshots(category,models) VALUES('text-to-video',$1)`,
    [JSON.stringify([{ rank: 1, fal: kling }])]
  );
  const base = await ensureVideoKnowledge(pool, kling, { read: read('Second description.') });
  assert.notEqual(base.version, before.version);
  const guide = await currentModelGuide(pool, base);
  assert.deepEqual(guide.documents, [...base.documents, passage], 'the new documentation with the passages of the guide');
  assert.notEqual(guide.version, base.version);
  const { passages, outdated } = (await readGuides(pool)).models[0].guide!;
  assert.deepEqual({ passages, outdated }, { passages: 1, outdated: true });
  // The planner is told a version, and its cues count only when the director finds the same one.
  const [context] = await directorKnowledgeContext(pool, 'camera framing');
  assert.equal(context.knowledge_version, guide.version);
  assert.ok(context.evidence.some((e) => e.source === guidePage));
  const directed = await directVideoScene(pool, scene);
  assert.equal(directed.knowledge_version, guide.version);
  assert.match(directed.selection_reason, /คู่มือ/);
});

/** Puts models on the leaderboard and stores their documentation, as the daily check does. */
async function board(...names: string[]) {
  const models = names.map((name) => {
    const endpoint_id = 'fal-ai/kling-' + name.toLowerCase().replaceAll(' ', '-') + '/text-to-video';
    return { ...kling, name, endpoint_id, source_url: 'https://fal.ai/models/' + endpoint_id + '/api' };
  });
  for (const model of models)
    await ensureVideoKnowledge(pool, model, { read: async () => ({ url: model.source_url, text: falPage(model.endpoint_id) }) });
  await db.query(
    `INSERT INTO video_arena_snapshots(category,models) VALUES('text-to-video',$1) ON CONFLICT(category) DO UPDATE SET models=excluded.models`,
    [JSON.stringify(models.map((fal, i) => ({ rank: i + 1, name: fal.name, fal })))]
  );
  return models;
}
const finding = { category: 'camera', url: guidePage, quote: 'Describe the opening frame.', advice: 'Lead with framing.' };
const thirdParty = 'https://unrelated.example/third-party-page';
/** OpenAI's finished answer after a search that found two pages. `opened`: its own tool has read the maker's page, otherwise Firecrawl has to. */
const answer = (endpoint_id: string, findings: any[] = [finding], opened = true, page = guidePage) => ({
  status: 'completed',
  usage: { input_tokens: 10_000, output_tokens: 500 },
  output: [
    { type: 'web_search_call', status: 'completed', action: { ...(opened ? { type: 'open_page', url: page } : { type: 'search' }), sources: [{ url: page }, { url: thirdParty }] } },
    { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ endpoint_id, findings }) }] }
  ]
});
type Script = {
  /** OpenAI's reaction to a new request: accepted unless said otherwise. */
  create?: (endpoint: string, body: any) => Response | Error | undefined | Promise<undefined>;
  read?: (endpoint: string) => Record<string, unknown> | number | Error;
  /** Firecrawl's answer. */
  page?: (url: string) => Response | undefined;
};
/** Stand-ins for OpenAI and Firecrawl, and no waiting. Returns the requests that cost money, in their order. */
function providers(t: TestContext, script: Script = {}) {
  const paid: string[] = [];
  const env = { OPENAI_API_KEY: 'test-only', FIRECRAWL_API_KEY: 'test-only' };
  for (const [name, value] of Object.entries(env)) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => (before === undefined ? delete process.env[name] : (process.env[name] = before)));
  }
  const timer = setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn: any, ms?: number, ...args: any[]) => timer(fn, Math.min(ms ?? 0, 20), ...args));
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (input: any, init: any) => {
    const url = new URL(String(input)),
      body = init?.body && JSON.parse(init.body);
    if (url.host === 'api.firecrawl.dev') {
      paid.push('page ' + body.url);
      return script.page?.(body.url) ?? Response.json({ success: true, creditsUsed: 1, data: { markdown: 'Describe the opening frame.', metadata: { statusCode: 200 } } });
    }
    assert.equal(url.host, 'api.openai.com');
    if (init.method === 'POST') {
      const { endpoint_id } = JSON.parse(body.input);
      paid.push(endpoint_id);
      const result = await script.create?.(endpoint_id, body);
      if (result instanceof Error) throw result;
      return result ?? Response.json({ id: 'resp_' + Buffer.from(endpoint_id).toString('hex'), status: 'queued' });
    }
    const id = url.pathname.split('/').at(-1)!,
      endpoint = Buffer.from(id.slice(5), 'hex').toString();
    const result = script.read?.(endpoint) ?? answer(endpoint);
    if (result instanceof Error) throw result;
    return typeof result === 'number' ? Response.json({}, { status: result }) : Response.json({ id, ...result });
  });
  return paid;
}
const last = (state: GuideState, i = 0) => {
  const { status, paid, reason } = state.models[i].last!;
  return { status, paid, reason };
};
/** Stores look-ups as a press does, without starting them. An earlier version may have written another request than this one would. */
async function approved(...names: string[]) {
  const models = await board(...names);
  for (const m of models)
    await db.query(
      `INSERT INTO video_model_guide_research(endpoint_id,base_version,refresh_month,status,model,request,approved_at)
      SELECT endpoint_id,version,date_trunc('month',now()),'submitting','gpt-6.2-sol',$2,now() FROM video_prompt_knowledge WHERE endpoint_id=$1`,
      [m.endpoint_id, JSON.stringify({ model: 'as-approved', input: JSON.stringify({ endpoint_id: m.endpoint_id }) })]
    );
  return models.map((m) => m.endpoint_id);
}

test('one press sends one request for each model and keeps what the pages of its maker confirm', async (t) => {
  let withOpenAI = 0,
    most = 0;
  const asked = new Set<string>();
  const findings = [{ ...finding, url: thirdParty }, { ...finding, url: guidePage + '-never-found' }, { category: 'camera' }, finding, finding];
  const paid = providers(t, {
    create: () => void (most = Math.max(most, ++withOpenAI)),
    read: (endpoint) => {
      if (!asked.has(endpoint)) return asked.add(endpoint), { status: 'in_progress' };
      withOpenAI--;
      return answer(endpoint, findings, !endpoint.includes('v1'));
    }
  });
  const names = ['V1', 'V2', 'V3', 'V4', 'V5'];
  const models = await board(...names);
  const app = new Hono();
  registerVideoGuides(app, pool, async (c, next) => (c.req.header('x-owner') === 'yes' ? await next() : c.json({}, 401)));
  const path = '/app/api/video-intelligence/guides';
  const call = async (body?: unknown) => {
    const response = await app.request(path, { headers: { 'x-owner': 'yes' }, ...(body ? { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() };
  };
  assert.equal((await app.request(path)).status, 401);
  assert.equal((await app.request(path, { method: 'POST', body: '{}' })).status, 401);

  const before = (await call()).data as GuideState;
  assert.deepEqual(before.models.map((m) => [m.name, m.guide, m.last]), names.map((name) => [name, null, null]));
  assert.ok(before.maximum_usd! > 0.5 && before.maximum_usd! < 2, 'the searches, the answer and 25 Firecrawl credits');
  assert.equal(before.usual_usd, null);
  const press = { lookups: before.models.map((m) => ({ endpoint_id: m.endpoint_id, after: null })), maximum_usd: before.maximum_usd! * 5, accept_cost: true };
  for (const wrong of ['{', { ...press, accept_cost: false }, { ...press, lookups: [press.lookups[0], press.lookups[0]] }, { ...press, lookups: [] }])
    assert.equal((await call(wrong)).status, 400);
  assert.equal(paid.length, 0, 'nothing is sent before the press');

  assert.equal((await call(press)).status, 202);
  let state!: GuideState;
  for (let i = 0; i < 200; i++) {
    state = (await call()).data;
    if (state.models.every((m) => m.last!.status === 'ready')) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.deepEqual(state.models.map((m) => [m.last!.status, m.guide!.passages, m.guide!.outdated]), Array(5).fill(['ready', 1, false]));
  assert.deepEqual(paid.filter((p) => !p.startsWith('page ')).sort(), models.map((m) => m.endpoint_id).sort());
  assert.deepEqual(paid.filter((p) => p.startsWith('page ')), ['page ' + guidePage], 'only the page that OpenAI had not opened, and none that is unofficial or was not in its search');
  assert.equal(most, 3, 'look-ups with OpenAI at the same time');
  // 10,000 tokens in, 500 out and one search, plus one Firecrawl credit for one of the five.
  assert.ok(Math.abs(state.usual_usd! - (0.02 + 0.005 + 0.01 + 0.02 / 5)) < 1e-9, String(state.usual_usd));
  // The version is the one plans of the earlier versions keep: the documentation and its passages in this order of fields.
  const base = (await db.query<any>('SELECT profile FROM video_prompt_knowledge WHERE endpoint_id=$1', [models[1].endpoint_id])).rows[0].profile;
  const guide = await currentModelGuide(pool, base);
  assert.deepEqual(guide.documents, [...base.documents, passage]);
  assert.equal(guide.version, createHash('sha256').update(JSON.stringify([base.version, [{ tag: passage.tag, source: passage.source, text: passage.text }]])).digest('hex'));
  await new Promise((r) => setTimeout(r, 100)); // The last round finds nothing open.
});

test('a second press, an old picture, a lower maximum and a model without documentation send nothing', async (t) => {
  let advice = finding.advice;
  const paid = providers(t, { read: (endpoint) => answer(endpoint, [{ ...finding, advice }]) });
  const [kling3] = await board('Kling 3');
  const state = await readGuides(pool);
  const press = { lookups: [{ endpoint_id: kling3.endpoint_id, after: null }], maximum_usd: state.maximum_usd!, accept_cost: true };
  await assert.rejects(approveGuides(pool, { ...press, maximum_usd: state.maximum_usd! - 0.01 }), GuideRefusal);
  await assert.rejects(approveGuides(pool, press, ''), /กุญแจ OpenAI/);
  await assert.rejects(approveGuides(pool, { ...press, lookups: [{ endpoint_id: 'fal-ai/gone', after: null }] }), GuideRefusal);
  await approveGuides(pool, press);
  await assert.rejects(approveGuides(pool, press), GuideRefusal, 'the same press again');
  const waiting = await readGuides(pool);
  assert.deepEqual(last(waiting), { status: 'waiting', paid: 'no', reason: null });
  const again = { ...press, lookups: [{ endpoint_id: kling3.endpoint_id, after: waiting.models[0].last!.id }] };
  await assert.rejects(approveGuides(pool, again), GuideRefusal, 'a look-up is waiting');
  assert.equal((await db.query('SELECT 1 FROM video_model_guide_research')).rows.length, 1);
  await createGuideLookups(pool).work();
  assert.deepEqual(paid, [kling3.endpoint_id]);
  // The result is on the page now, and the owner may pay for another look-up of the same month. The newer guide counts.
  advice = 'Name the lens first.';
  await assert.rejects(approveGuides(pool, press), GuideRefusal, 'the page still shows no look-up');
  await approveGuides(pool, { ...press, lookups: [{ endpoint_id: kling3.endpoint_id, after: (await readGuides(pool)).models[0].last!.id }] });
  await createGuideLookups(pool).work();
  assert.deepEqual(paid, [kling3.endpoint_id, kling3.endpoint_id]);
  const base = (await db.query<any>('SELECT profile FROM video_prompt_knowledge')).rows[0].profile;
  const added = (await currentModelGuide(pool, base)).documents.slice(base.documents.length);
  assert.deepEqual(added.map((d) => d.text), ['Name the lens first. Evidence: Describe the opening frame.']);
  const months = (await db.query<any>(`SELECT (refresh_month-date_trunc('month',now())::date)::int AS day FROM video_model_guide_research ORDER BY 1`)).rows;
  assert.deepEqual(months.map((r) => r.day), [0, 1], 'an earlier version finds the first look-up of the month and does not pay again');
  // Models that fal does not offer now have no place in the card.
  const entries = [
    { rank: 2, fal: { ...kling, endpoint_id: 'fal-ai/closed', available: false } },
    { rank: 3, fal: { ...kling, endpoint_id: 'fal-ai/broken' }, fal_error: 'HTTP 500' },
    { rank: 4, fal: null, fal_error: 'No match' },
    { rank: 5, fal: null, fal_error: 'No match', video_to_video: { ...kling, name: 'Editor', endpoint_id: 'fal-ai/editor', category: 'video-to-video' } }
  ];
  await db.query('UPDATE video_arena_snapshots SET models=models||$1::jsonb', [JSON.stringify(entries)]);
  assert.deepEqual((await readGuides(pool)).models.map((m) => m.name), ['Kling 3', 'Editor']);
  // A model that has just appeared: fal's documentation is not stored yet.
  await db.exec("UPDATE video_arena_snapshots SET models=jsonb_set(models,'{0,fal,schema_hash}','\"new\"')");
  await assert.rejects(approveGuides(pool, { ...press, lookups: [{ endpoint_id: kling3.endpoint_id, after: (await readGuides(pool)).models[0].last!.id }] }), /fal\.ai/);
});

test('two services send each request once, a lost answer is not asked for again, and a refusal costs nothing', async (t) => {
  const refusal = (code: string, status: number) => Response.json({ error: { code } }, { status });
  const paid = providers(t, {
    create: (endpoint) =>
      endpoint.includes('lost') ? new TypeError('fetch failed') : endpoint.includes('gateway') ? refusal('bad_gateway', 502) :
        endpoint.includes('credit') ? refusal('insufficient_quota', 429) : endpoint.includes('wrong') ? refusal('invalid_request_error', 400) :
          // By the time its answer comes, the other service has given it up.
          db.query("UPDATE video_model_guide_research SET status='unknown' WHERE endpoint_id=$1", [endpoint]).then(() => undefined)
  });
  const endpoints = await approved('Lost', 'Gateway', 'Credit', 'Wrong', 'Late');
  await Promise.all([createGuideLookups(pool).work(), createGuideLookups(pool).work()]);
  await createGuideLookups(pool).work();
  assert.deepEqual(paid.sort(), endpoints.sort());
  const state = await readGuides(pool);
  const unclear = { status: 'unknown', paid: 'maybe', reason: 'ส่งคำขอแล้ว แต่ไม่ได้รับคำตอบจาก OpenAI ว่ารับหรือไม่' };
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => last(state, i)), [
    unclear,
    unclear,
    { status: 'failed', paid: 'no', reason: 'เครดิต OpenAI หมด' },
    { status: 'failed', paid: 'no', reason: 'OpenAI ไม่รับคำขอ (HTTP 400: invalid_request_error)' },
    { status: 'ready', paid: 'yes', reason: null }
  ]);
});

test('a restart reads the accepted look-ups, sends the waiting ones and never a request that was on its way', async (t) => {
  const paid = providers(t, {
    create: (_endpoint, body) => void assert.equal(body.model, 'as-approved'),
    read: (endpoint) => (endpoint.includes('slow') ? { status: 'in_progress' } : answer(endpoint))
  });
  const [accepted, waiting, cut, sending, old, overnight, slow] = await approved('Accepted', 'Waiting', 'Cut', 'Sending', 'Old', 'Overnight', 'Slow');
  const set = (endpoint: string, sql: string) => db.query(`UPDATE video_model_guide_research SET ${sql} WHERE endpoint_id=$1`, [endpoint]);
  const response = (endpoint: string) => `status='researching',response_id='resp_${Buffer.from(endpoint).toString('hex')}'`;
  await set(accepted, response(accepted) + ',sent_at=now()');
  await set(overnight, response(overnight) + ",sent_at=now()-interval '25 hours'"); // The service was away for a day.
  await set(slow, response(slow) + ",sent_at=now()-interval '20 minutes'"); // Asked again with the next tick of the minute.
  await set(cut, "sent_at=now()-interval '16 minutes'");
  await set(sending, "sent_at=now()-interval '1 minute'"); // The service that is being replaced may still get its answer.
  await set(old, "approved_at=now()-interval '25 hours'");
  let rounds = 0;
  const timer = setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn: any, ms?: number, ...args: any[]) => {
    // Another process has the last open one, so this would go on until that one ends.
    if (ms === 7 && ++rounds === 5) void set(sending, response(sending));
    return timer(fn, ms, ...args);
  });
  await createGuideLookups(pool, { pauseMs: 7 }).work();
  assert.deepEqual(paid, [waiting]);
  const state = await readGuides(pool);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((i) => last(state, i)), [
    { status: 'ready', paid: 'yes', reason: null },
    { status: 'ready', paid: 'yes', reason: null },
    { status: 'unknown', paid: 'maybe', reason: 'บริการหยุดระหว่างส่งคำขอ จึงไม่ทราบว่า OpenAI รับหรือไม่' },
    { status: 'ready', paid: 'yes', reason: null },
    { status: 'failed', paid: 'no', reason: 'ไม่ได้ผลภายใน 24 ชั่วโมง' },
    { status: 'ready', paid: 'yes', reason: null },
    { status: 'running', paid: 'maybe', reason: null }
  ]);
});

test('a look-up that brings nothing ends with its reason, and the guide found before stays in use', async (t) => {
  const docsPage = 'https://klingai.com/docs/camera';
  const paid = providers(t, {
    read: (endpoint) =>
      endpoint.includes('failed') ? { status: 'failed', error: { code: 'server_error' } } :
      endpoint.includes('cut') ? { status: 'incomplete', usage: { input_tokens: 1, output_tokens: 2400 }, output: [] } :
      endpoint.includes('gone') ? 404 :
      endpoint.includes('words') ? { ...answer(endpoint), output: [{ type: 'message', content: [{ type: 'output_text', text: 'Sorry.' }] }] } :
      endpoint.includes('other') ? answer('fal-ai/another-model') :
      endpoint.includes('weak') ? answer(endpoint, [{ ...finding, quote: 'This sentence is on no page.' }], false) :
      endpoint.includes('empty') ? answer(endpoint, [{ ...finding, url: docsPage }], false, docsPage) :
      answer(endpoint, []),
    page: (url) => (url === docsPage ? Response.json({ success: false }, { status: 402 }) : undefined)
  });
  const names = ['Failed', 'Cut', 'Gone', 'Words', 'Nothing', 'Other', 'Weak', 'Empty'];
  const endpoints = await approved(...names);
  await db.query(
    `INSERT INTO video_model_guide_research(endpoint_id,base_version,refresh_month,status,model,enriched_profile,checked_at)
    SELECT endpoint_id,version,'2026-11-01','ready','gpt-6.2-sol',jsonb_set(profile,'{documents}',profile->'documents'||$1::jsonb),now()-interval '30 days' FROM video_prompt_knowledge`,
    [JSON.stringify([passage])]
  );
  await createGuideLookups(pool).work();
  await createGuideLookups(pool).work();
  assert.deepEqual(paid.sort(), [...endpoints, 'page ' + docsPage, 'page ' + guidePage].sort());
  const state = await readGuides(pool);
  assert.deepEqual(names.map((_, i) => last(state, i)), [
    { status: 'failed', paid: 'maybe', reason: 'OpenAI ทำงานไม่สำเร็จ' },
    { status: 'failed', paid: 'yes', reason: 'คำตอบของ OpenAI ถูกตัดก่อนจบ' },
    { status: 'failed', paid: 'maybe', reason: 'OpenAI ไม่มีคำตอบของคำขอนี้แล้ว' },
    { status: 'failed', paid: 'yes', reason: 'คำตอบของ OpenAI ไม่อยู่ในรูปแบบที่ใช้ได้' },
    { status: 'ready', paid: 'yes', reason: 'ไม่พบคำแนะนำของรุ่นนี้ในเว็บของผู้ผลิต' },
    { status: 'failed', paid: 'yes', reason: 'คำตอบของ OpenAI ไม่อยู่ในรูปแบบที่ใช้ได้' },
    { status: 'ready', paid: 'yes', reason: 'พบคำแนะนำ แต่ยืนยันกับหน้าเว็บของผู้ผลิตไม่ได้' },
    { status: 'ready', paid: 'yes', reason: 'เครดิต Firecrawl หมด จึงอ่านหน้าเว็บของผู้ผลิตไม่ได้' }
  ]);
  assert.deepEqual(state.models.map((m) => m.guide!.passages), Array(8).fill(1));
  // Only what OpenAI has reported counts, so neither the first nor the third. One page was read, for one credit.
  assert.ok(Math.abs(state.usual_usd! - (0.024002 + 0.025 + 4 * 0.035 + 0.02) / 6) < 1e-9, String(state.usual_usd));
});

test('an answer that was paid for survives a database restart, a busy page reader and an OpenAI outage', async (t) => {
  let outage = true;
  const paid = providers(t, { read: (endpoint) => (outage ? ((outage = false), 503) : answer(endpoint, [finding, { ...finding, advice: 'Name one camera move.' }])) });
  const [endpoint] = await approved('Kling 3');
  // The connection drops after each kind of write has been stored, so every one of them runs twice.
  const cut = new Set<string>();
  const shaky = {
    ...pool,
    query: async (sql: string, params?: any[]) => {
      const result = await run(sql, params);
      const kind = /^UPDATE video_model_guide_research SET \w+/.exec(sql)?.[0];
      if (kind && !cut.has(kind)) {
        cut.add(kind);
        throw new Error('Connection terminated unexpectedly');
      }
      return result;
    }
  } as unknown as pg.Pool;
  t.mock.method(console, 'log', () => {});
  let pages = 0;
  const lookups = createGuideLookups(shaky, {
    verify: async (_db, _id, _response, citations) => {
      pages++;
      if (pages === 2) throw new ResearchBudgetError('busy', 'Another Firecrawl request is in progress; no request was sent.');
      if (pages === 3) throw new Error('Connection terminated unexpectedly');
      return { sources: citations, evidence: citations.map((c) => ({ url: c.url, claim: c.claim!, method: 'openai_page' as const, checked_at: new Date().toISOString() })) };
    }
  });
  await lookups.work(); // Until OpenAI cannot be reached.
  assert.deepEqual([last(await readGuides(pool)).status, pages], ['running', 0]);
  await lookups.work(); // Until the database connection is lost while a page is checked.
  assert.equal(pages, 3);
  await lookups.work();
  assert.deepEqual(paid, [endpoint]);
  assert.equal(cut.size, 4, [...cut].join());
  const state = await readGuides(pool);
  assert.deepEqual(last(state), { status: 'ready', paid: 'yes', reason: null });
  assert.equal(state.models[0].guide!.passages, 2);
});

test('look-ups that earlier versions started by themselves are shown and never continued', async (t) => {
  const paid = providers(t);
  await approved('Accepted', 'Sending', 'Empty');
  await db.exec(`UPDATE video_model_guide_research SET approved_at=NULL,request=NULL;
    UPDATE video_model_guide_research SET status='researching',response_id='resp_1' WHERE endpoint_id LIKE '%accepted%';
    UPDATE video_model_guide_research SET status='ready',usage='{"input_tokens":10000,"output_tokens":500}',enriched_profile=
      (SELECT profile FROM video_prompt_knowledge k WHERE k.endpoint_id=video_model_guide_research.endpoint_id) WHERE endpoint_id LIKE '%empty%'`);
  await createGuideLookups(pool).work();
  assert.deepEqual(paid, []);
  const state = await readGuides(pool);
  const abandoned = { status: 'unknown', paid: 'maybe', reason: 'ระบบรุ่นก่อนเริ่มค้นไว้ แต่ไม่ได้อ่านผล' };
  assert.deepEqual([0, 1, 2].map((i) => last(state, i)), [abandoned, abandoned, { status: 'ready', paid: 'yes', reason: 'ค้นแล้วแต่ไม่ได้คำแนะนำที่ยืนยันได้' }]);
  assert.deepEqual(state.models.map((m) => m.guide), [null, null, null]);
  assert.ok(Math.abs(state.usual_usd! - (0.02 + 0.005 + 0.03)) < 1e-9, 'without a count of the searches, the most there can have been');
});

const scene: DirectionInput = {
  index: 0,
  mode: 'best_value',
  budget_usd: 5,
  resolution: '720p',
  candidates: [{ ...kling, rank: 1, estimated_usd: 1 } as any],
  bible: {
    characters: [{ id: 'C1', description: 'Courier in a blue jacket' }],
    locations: [{ id: 'L1', description: 'Tiled station platform' }],
    props: [{ id: 'P1', description: 'Brown leather wallet' }],
    visual_style: 'Softly painted panels',
    lighting: 'Diffuse skylight',
    continuity_rules: ['Keep the courier screen left.']
  },
  scene: {
    id: 'shot_01',
    narration: 'กระเป๋าสตางค์หล่นจากมือ',
    visual_prompt: 'A courier bumps the barrier and a brown wallet slips from his fingers.',
    end_frame: 'The wallet rests against the barrier.',
    direction: {
      scene_type: 'action',
      duration_seconds: 5,
      purpose: 'Establish accidental loss',
      subjects: ['C1', 'P1'],
      setting: 'L1',
      camera: 'Medium shot with a slow pan',
      lighting: 'Diffuse skylight',
      actions: [{ id: 'bump', actor: 'C1', action: 'The courier bumps the barrier.', after: [] }],
      opening_state: 'The courier approaches the barrier.',
      closing_state: 'The wallet rests against the barrier.'
    }
  }
};
