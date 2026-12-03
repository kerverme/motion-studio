import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import pg from 'pg';
import { registerTrendRoutes } from './trends/routes.js';
import { processResearchQueue } from './trends/run-job.js';
import { rankedWebResults } from './trends/top-five-results.js';

const pgUrl = process.env.TOP_FIVE_TEST_DATABASE_URL,
  sql = pgUrl ? new pg.Pool({ connectionString: pgUrl }) : null;
const local = sql ? null : new PGlite();
async function query(statement: string, args: any[] = []) {
  if (sql) return sql.query(statement, args);
  const v = await local!.query(statement, args);
  return { rows: v.rows as any[], rowCount: v.affectedRows || v.rows.length };
}
let tail = Promise.resolve();
const pool =
  sql ||
  ({
    query,
    connect: async () => {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((done) => (release = done));
      await previous;
      return { query, release };
    },
  } as pg.Pool);
const app = new Hono(),
  path = '/app/api/studio/trends',
  model = 'gpt-6.2-sol',
  original = globalThis.fetch;
const post = (body: any) =>
  app.request(path + '/refresh', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const current = async () => (await app.request(path + '/current')).json() as Promise<any>;
const job = async (id: string) => (await app.request(path + '/runs/' + id)).json() as Promise<any>;
const tick = () => processResearchQueue(pool, pool, randomUUID(), () => {});
const due = (id: string) =>
  query("UPDATE trend_research_runs SET details=details-'next_poll_at' WHERE id=$1", [id]);
let state = 'queued',
  failCreate = false,
  badCitations = false;
const calls: string[] = [],
  bodies: any[] = [];
const links = [1, 2, 3, 4, 5].map((i) => 'https://example.org/article-' + i);
const webLinks = links.map((_, i) => 'https://web.example.com/story-' + i);
let searchStatus = 200,
  scrapeStatus = 200,
  searchLinks = links,
  webSources = links.slice(0, 1),
  ideaUrls = links;
const receiptReads: URL[] = [];
function resetProviders() {
  searchStatus = scrapeStatus = 200;
  searchLinks = ideaUrls = links;
  webSources = links.slice(0, 1);
  state = 'completed';
}
before(async () => {
  if (sql)
    assert.equal((await sql.query('select current_database() as name')).rows[0].name, 'trend_search_test');
  for (const f of readdirSync(new URL('../migrations/', import.meta.url))
    .filter((x) => x.endsWith('.sql'))
    .sort()) {
    const source = readFileSync(new URL('../migrations/' + f, import.meta.url), 'utf8');
    if (sql) await sql.query(source);
    else await local!.exec(source);
  }
  Object.assign(process.env, {
    MOTION_TREND_RESEARCH_ENABLED: '1',
    FIRECRAWL_API_KEY: 'fixture',
    FIRECRAWL_API_URL: 'https://firecrawl.test',
    OPENAI_API_KEY: 'fixture',
    OPENAI_BASE_URL: 'https://openai.test',
  });
  registerTrendRoutes(
    app,
    pool,
    async (_c, next) => next(),
    async () => ({ ids: [model, 'gpt-6.1-terra'], source: 'openai', checked_at: new Date().toISOString() })
  );
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url)),
      method = init?.method || 'GET';
    calls.push(method + ' ' + u.hostname + u.pathname);
    if (u.hostname === 'firecrawl.test') {
      const input = JSON.parse(String(init?.body));
      if (u.pathname === '/v2/search') {
        assert.equal(input.tbs, input.query.includes('3 อาทิตย์ย้อนหลัง') ? undefined : 'qdr:w');
        if (searchStatus !== 200) return new Response('Forbidden', { status: searchStatus });
        assert.equal(input.limit, 5);
        return Response.json({
          success: true,
          creditsUsed: 2,
          data: {
            web: searchLinks.map((url, i) => ({
              url,
              title: 'รายงาน ' + i,
              description: 'หลักฐานล่าสุดเกี่ยวกับคำค้น ' + input.query,
            })),
          },
        });
      }
      assert.equal(u.pathname, '/v2/scrape');
      if (scrapeStatus !== 200) return Response.json({ success: false }, { status: scrapeStatus });
      assert.deepEqual(input.formats, ['markdown']);
      return Response.json({
        success: true,
        creditsUsed: 1,
        data: { markdown: 'เนื้อหาที่อ่านได้จากต้นทาง', metadata: { sourceURL: input.url } },
      });
    }
    assert.equal(u.hostname, 'openai.test');
    if (method === 'POST') {
      assert.equal(u.pathname, '/v1/responses');
      bodies.push(JSON.parse(String(init!.body)));
      if (failCreate) throw Error('connection lost after provider received POST');
    }
    const id = method === 'GET' ? u.pathname.split('/').pop() : 'resp_fixture_' + bodies.length;
    if (method === 'GET') receiptReads.push(u);
    const requestedSources =
      method === 'GET' ? u.searchParams.getAll('include[]') : JSON.parse(String(init?.body)).include || [];
    if (method === 'GET' && state === 'transient') return new Response('{}', { status: 503 });
    const topics = ideaUrls.map((url, i) => ({
      title: 'ไอเดียที่ ' + (i + 1),
      reason: 'ประเด็นจากแหล่งข้อมูลที่พบ',
      urls: [badCitations && i >= 2 ? 'https://unknown.test/unseen' : url],
    }));
    return Response.json({
      id,
      status: state,
      created_at: Math.floor(Date.now() / 1000),
      ...(state === 'completed'
        ? {
            usage: { input_tokens: 55, output_tokens: 81 },
            output: [
              {
                type: 'web_search_call',
                status: 'completed',
                action: {
                  type: 'search',
                  query: 'คลิปที่กำลังเป็นกระแส',
                  ...(requestedSources.includes('web_search_call.action.sources')
                    ? { sources: webSources.map((url, i) => ({ url, title: 'รายงานเว็บ ' + i })) }
                    : {}),
                },
              },
              {
                type: 'message',
                content: [{ type: 'output_text', text: JSON.stringify({ ideas: topics }) }],
              },
            ],
          }
        : {}),
    });
  };
});
after(async () => {
  globalThis.fetch = original;
  if (sql) await sql.end();
  else await local!.close();
});
const input = (q: string) => ({ mode: 'web_top5', model, request_id: randomUUID(), query: q });
test('one search and model response survive concurrent tabs, a restart, a slow queue and a transient GET; Top 5 is retained', async () => {
  const a = input('หาคอนเทน viral'),
    b = { ...a, request_id: randomUUID() };
  const [one, two] = await Promise.all([post(a), post(b)]);
  const id = ((await one.json()) as any).id;
  assert.equal(((await two.json()) as any).id, id);
  assert.equal(
    ((await (await post({ ...input('คำค้นจากอีกแท็บ'), model: 'gpt-6.1-terra' })).json()) as any).id,
    id
  );
  assert.equal(
    (
      (await (
        await post({ ...input('แท็บที่ยังใช้รายชื่อโมเดลเก่า'), model: 'retired-model' })
      ).json()) as any
    ).id,
    id
  );
  assert.equal((await query('SELECT count(*)::int AS n FROM trend_alexandria_jobs')).rows[0].n, 1);
  await tick();
  let live = (await current()).current;
  assert.equal(live.id, id);
  assert.equal(live.provider_status, 'queued');
  assert.equal(live.query, a.query);
  assert.equal(calls.filter((p) => p === 'POST firecrawl.test/v2/search').length, 1);
  assert.equal(calls.filter((p) => p === 'POST firecrawl.test/v2/scrape').length, 3);
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].model, model);
  assert.equal(bodies[0].max_tool_calls, 1);
  assert.deepEqual(
    bodies[0].tools.map((t: any) => t.type),
    ['web_search']
  );
  assert.equal((await job(b.request_id)).id, id);
  await tick();
  assert.equal(calls.filter((c) => c.startsWith('GET')).length, 0);
  await query("UPDATE trend_provider_calls SET created_at=now()-interval '2 days' WHERE research_run_id=$1", [
    id,
  ]);
  for (const status of ['queued', 'transient', 'in_progress', 'completed']) {
    state = status;
    await due(id);
    await tick();
  }
  const finished = await job(id);
  assert.equal(finished.status, 'done');
  assert.equal(finished.results.length, 5);
  assert.deepEqual(
    finished.results.map((t: any) => t.sources[0].url),
    links
  );
  assert.ok(finished.budget.committed <= 25);
  assert.equal(bodies.length, 1);
  assert.equal(calls.filter((p) => p === 'GET openai.test/v1/responses/resp_fixture_1').length, 4);
  const n = calls.length;
  assert.deepEqual((await current()).current.results, finished.results);
  assert.equal(((await (await post(a)).json()) as any).id, id);
  assert.equal(calls.length, n);
  const next = (await (await post(input('ไอเดียอีกรอบ'))).json()) as any;
  assert.notEqual(next.id, id);
  assert.equal((await current()).last_result.id, id);
  badCitations = true;
  await tick();
  badCitations = false;
  assert.equal((await job(next.id)).status, 'partial');
  assert.equal((await job(next.id)).results.length, 2);
});
test('unknown OpenAI POST and interrupted Firecrawl submission do not spend twice', async () => {
  const req = input('ไม่ทราบผล');
  const j = (await (await post(req)).json()) as any;
  await query('UPDATE trend_alexandria_jobs SET checkpoint=$2 WHERE run_id=$1', [
    j.id,
    JSON.stringify({ web_steps: { search: { state: 'started', sources: [] } } }),
  ]);
  const before = calls.length,
    n = bodies.length;
  failCreate = true;
  await tick();
  failCreate = false;
  assert.equal((await job(j.id)).status, 'failed');
  assert.equal(bodies.length, n + 1);
  assert.deepEqual(calls.slice(before), ['POST openai.test/v1/responses']);
  assert.equal(
    (await app.request(path + '/runs/' + j.id + '/retry', { method: 'POST', body: '{}' })).status,
    409
  );
  // A new session / request ID after the ten-minute click window still finds this uncertain send.
  await query(
    "UPDATE trend_research_runs SET request_key='older-window:'||id, created_at=now()-interval '2 days' WHERE id=$1",
    [j.id]
  );
  assert.equal(((await (await post({ ...req, request_id: randomUUID() })).json()) as any).id, j.id);
  // Even forced queue recovery after a crash must not replay an unknown acceptance.
  await query("UPDATE trend_alexandria_jobs SET state='queued' WHERE run_id=$1", [j.id]);
  await tick();
  assert.match((await job(j.id)).error, /คิดเงินซ้ำ/);
  assert.equal(bodies.length, n + 1);
  const history = await current();
  assert.equal((history.last_result ?? history.current).results.length, 2);
});
test('403 switches to native web search only; a restart retrieves source metadata on the same accepted response', async () => {
  const before = calls.length,
    n = bodies.length,
    nReads = receiptReads.length;
  searchStatus = 403;
  webSources = ideaUrls = webLinks;
  state = 'queued';
  try {
    const request = input('ประเด็นในไทย 3 อาทิตย์ย้อนหลัง');
    const j = (await (await post(request)).json()) as any;
    await tick();
    const id = j.id;
    assert.equal(bodies.length, n + 1);
    assert.equal(bodies[n].tools[0].type, 'web_search');
    assert.equal(bodies[n].tools[0].search_context_size, 'medium');
    assert.equal(JSON.parse(bodies[n].input).firecrawl, 'limited');
    await due(id);
    state = 'completed';
    await tick();
    const finished = await job(id);
    assert.equal(finished.status, 'done');
    assert.equal(finished.results.length, 5);
    assert.deepEqual(
      finished.results.map((i: any) => i.sources[0].url),
      webLinks
    );
    assert.ok(finished.results.every((i: any) => i.sources[0].provider === 'OpenAI Web Search'));
    assert.deepEqual(finished.source_report, {
      firecrawl_sources: 0,
      openai_sources: 5,
      openai_searches: 1,
      proposed: 5,
    });
    assert.deepEqual(finished.warnings, ['Firecrawl ค้นข้อมูลไม่ได้ (HTTP 403)']);
    assert.equal(((await (await post(request)).json()) as any).id, id);
    assert.equal((await current()).current.id, id);
    await tick();
    assert.deepEqual(
      calls.slice(before).map((x) => x.split('/resp_fixture_')[0]),
      ['POST firecrawl.test/v2/search', 'POST openai.test/v1/responses', 'GET openai.test/v1/responses']
    );
    assert.deepEqual(
      receiptReads.slice(nReads).map((u) => u.searchParams.getAll('include[]')),
      [['web_search_call.action.sources']]
    );
    assert.equal(finished.budget.committed, 12);
  } finally {
    resetProviders();
  }
});
test('denied page reads stop further Firecrawl submissions and keep both independent providers', async () => {
  const before = calls.length;
  searchLinks = links.map((url) => url + '-denied');
  webSources = webLinks;
  ideaUrls = ['F1', ...webLinks.slice(1)];
  scrapeStatus = 403;
  try {
    const j = (await (await post(input('บางหน้างดเข้าถึง'))).json()) as any;
    await tick();
    const finished = await job(j.id);
    assert.equal(finished.results.length, 5);
    assert.equal(finished.source_report.firecrawl_sources, 5);
    assert.equal(finished.source_report.openai_sources, 5);
    assert.equal(finished.results[0].sources[0].url, searchLinks[0]);
    assert.equal(finished.results[1].sources[0].provider, 'OpenAI Web Search');
    assert.deepEqual(finished.warnings, ['Firecrawl อ่านบางหน้าไม่ได้ (HTTP 403)']);
    assert.equal(calls.slice(before).filter((x) => x === 'POST firecrawl.test/v2/scrape').length, 1);
    assert.equal(finished.budget.committed, 15);
  } finally {
    resetProviders();
  }
});
test('no corroborating sources gives an honest empty result and keeps the last successful list', async () => {
  searchStatus = 403;
  webSources = [];
  ideaUrls = webLinks;
  try {
    const j = (await (await post(input('คำค้นที่ไม่มีหลักฐาน'))).json()) as any;
    await tick();
    const finished = await job(j.id);
    assert.equal(finished.status, 'partial');
    assert.deepEqual(finished.results, []);
    assert.deepEqual(finished.source_leads, []);
    assert.equal(finished.source_report.openai_searches, 1);
    assert.equal(finished.source_report.openai_sources, 0);
    assert.equal((await current()).last_result.results.length, 5);
  } finally {
    resetProviders();
  }
});
test('pre-fix empty job is repaired by GET on its archived receipt with the original timestamp and budget', async () => {
  const j = (await (await post(input('ผลเก่าที่หลักฐานขาดตอนอ่านกลับ'))).json()) as any;
  const receipt = 'resp_old_evidence',
    finished = new Date(Date.now() - 86400_000).toISOString(),
    epoch = Date.parse(finished) / 1000;
  const saved = {
    id: receipt,
    status: 'completed',
    created_at: epoch,
    output: [
      { type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'คำค้นเดิม' } },
      {
        type: 'message',
        content: [
          {
            type: 'output_text',
            text: JSON.stringify({
              ideas: webLinks.map((url, i) => ({ title: 'เรื่อง ' + i, reason: 'หลักฐานเดิม', urls: [url] })),
            }),
          },
        ],
      },
    ],
  };
  const oldSteps = {
    search: {
      state: 'done',
      sources: [],
      warning: 'Firecrawl HTTP 403; no automatic retry, reserved maximum retained.',
    },
  };
  await query(
    "UPDATE trend_research_runs SET status='partial',eligible_count=0,finished_at=$2,details=$3 WHERE id=$1",
    [j.id, finished, JSON.stringify({ engine: 'web_top5', ranked: [], budget: { committed: 12 } })]
  );
  await query("UPDATE trend_alexandria_jobs SET state='partial',checkpoint=$2 WHERE run_id=$1", [
    j.id,
    JSON.stringify({ web_steps: oldSteps }),
  ]);
  await query(
    "INSERT INTO trend_provider_calls(research_run_id,call_key,model,status,response_id,api_usage) VALUES($1,$2,$3,'done',$4,$5)",
    [j.id, j.id + ':top_five', model, receipt, JSON.stringify({ response: saved })]
  );
  const before = calls.length;
  webSources = webLinks;
  state = 'transient';
  try {
    await tick();
    await tick();
    assert.equal(calls.length, before + 1);
    await query("UPDATE trend_research_runs SET details=details-'web_recheck_after' WHERE id=$1", [j.id]);
    state = 'completed';
    await tick();
    await tick();
    const fixed = await job(j.id);
    assert.equal(fixed.status, 'done');
    assert.equal(fixed.results.length, 5);
    assert.equal(fixed.finished_at, finished);
    assert.deepEqual(
      fixed.results.map((i: any) => i.sources[0].checked_at),
      webLinks.map(() => finished)
    );
    assert.deepEqual(fixed.warnings, ['Firecrawl ค้นข้อมูลไม่ได้ (HTTP 403)']);
    assert.deepEqual(calls.slice(before), Array(2).fill('GET openai.test/v1/responses/' + receipt));
  } finally {
    resetProviders();
  }
});
test('annotation metadata can support only the idea it marks; other model-supplied links require an observed match', () => {
  const proposal = [
    { title: 'ใจความแรก', reason: 'ข้อความจากแหล่งที่เปิดจริง', urls: ['https://unseen.example/bad'] },
    { title: 'ใจความถัดไป', reason: 'ข้อความที่ยังไม่ยืนยัน', urls: [] },
  ];
  const text = JSON.stringify({ ideas: proposal });
  const start = text.indexOf(proposal[0].reason);
  const response = {
    status: 'completed',
    created_at: 1700000000,
    output: [
      {
        type: 'web_search_call',
        status: 'completed',
        action: { type: 'search', sources: [{ url: webLinks[1] }] },
      },
      {
        type: 'message',
        content: [
          {
            type: 'output_text',
            text,
            annotations: [
              {
                type: 'url_citation',
                url: webLinks[0],
                start_index: start,
                end_index: start + proposal[0].reason.length,
              },
            ],
          },
        ],
      },
    ],
  };
  const v = rankedWebResults({}, response, model);
  assert.equal(v.eligible_count, 1);
  assert.deepEqual(
    v.details.ranked[0].sources.map((s) => s.url),
    [webLinks[0]]
  );
});
test(
  'desktop and mobile restore the run and ranked list through the published Studio panel',
  { skip: !process.env.TOP_FIVE_TEST_BROWSER },
  async () => {
    // Real route, queue, PostgreSQL and production UI assets. Only the paid providers are substituted.
    const models = [
      { id: model, label: 'GPT-6.2 Sol' },
      { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
    ];
    const settings = {
      enabled: true,
      research_model: model,
      models,
      model_catalog: { source: 'openai', checked_at: new Date().toISOString() },
    };
    const fixture = new Hono();
    fixture.route('/', app);
    fixture.get('/app', (c) => c.html(readFileSync(new URL('./ui.html', import.meta.url), 'utf8')));
    for (const [route, file] of Object.entries({
      'trend-search': 'trend-search-ui',
      'text-video': 'text-video-ui',
      'social-captions': 'social-caption-ui',
      ugc: 'ugc-ui',
    }))
      fixture.get('/app/' + route + '.js', (c) =>
        c.body(readFileSync(new URL('./' + file + '.js', import.meta.url), 'utf8'), 200, {
          'content-type': 'application/javascript',
        })
      );
    fixture.get('/app/api/me', (c) => c.json({ authed: true, ui_enabled: true }));
    fixture.get('/app/api/studio/status', (c) =>
      c.json({
        provider: 'openai',
        llm: true,
        web_search: true,
        model,
        models,
        model_catalog: settings.model_catalog,
        reasoning_levels: ['high'],
        reasoning: 'high',
        formats: {},
        daily_limit: 20,
        drafts_today: 0,
        max_credits: 4500,
        trend_research: settings,
      })
    );
    fixture.get('/app/api/episodes', (c) => c.json({ counts: {}, episodes: [] }));
    fixture.get('/app/api/studio/drafts', (c) => c.json({ drafts: [] }));
    fixture.get('/app/api/studio/characters', (c) => c.json({ characters: [] }));
    fixture.get('/app/api/studio/openai-models', (c) => c.json(settings));
    fixture.get('/app/api/studio/styles', (c) => c.json({ styles: [] }));
    fixture.get('/app/api/studio/music', (c) => c.json({ tracks: [] }));
    fixture.get('/app/api/*', (c) => c.json({}));
    fixture.post('/fixture/tick/:status', async (c) => {
      state = c.req.param('status');
      const j = (await current()).current;
      if (j) {
        // Exercise a real blocked-provider response in the mobile page run.
        if (j.query.endsWith('390')) {
          searchStatus = 403;
          webSources = ideaUrls = webLinks;
        }
        try {
          await due(j.id);
          await tick();
        } finally {
          resetProviders();
        }
      }
      return c.json({ ok: true });
    });
    let listening!: (port: number) => void;
    const ready = new Promise<number>((resolve) => {
      listening = resolve;
    });
    const server = serve({ fetch: fixture.fetch, hostname: '127.0.0.1', port: 0 }, (address) =>
      listening(address.port)
    );
    const port = await ready;
    const prior = bodies.length;
    try {
      const script = fileURLToPath(new URL('../tests/trend-search.browser.cjs', import.meta.url));
      await promisify(execFile)(process.execPath, [script, 'http://127.0.0.1:' + port], { timeout: 120000 });
      assert.equal(bodies.length, prior + 2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
);
