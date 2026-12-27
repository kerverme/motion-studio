import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { charts, parseChart, relevantTags, usageGrowth } from './caption-hashtags.js';
import { contextKey, trendCredits } from './caption-context.js';
import { monthlySlot, checkCaption, assemble, readRules } from './caption-rules.js';
import { createOpenAIModelCatalog, registerOpenAIBrainCatalog } from './openai-models.js';

Object.assign(process.env, {
  MOTION_UI_PASSWORD: 'fixture',
  OPENAI_API_KEY: 'mock-caption',
  OPENAI_BASE_URL: 'https://caption.test',
  BUFFER_API_KEY: 'mock-buffer',
});
const { registerUi } = await import('./ui.js');
const url = process.env.CAPTION_TEST_DATABASE_URL;
const sql = url ? new pg.Pool({ connectionString: url }) : null,
  local = sql ? null : new PGlite();
async function query(statement: string, args: any[] = []) {
  if (sql) return sql.query(statement, args);
  const result = await local!.query(statement, args);
  return { rows: result.rows as any[], rowCount: result.affectedRows || result.rows.length };
}
let tail: Promise<void> = Promise.resolve();
const pool =
  sql ||
  ({
    query,
    connect: async () => {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((r) => (release = r));
      await previous;
      return { query, release };
    },
  } as pg.Pool);
const headers = { authorization: 'Bearer test', 'content-type': 'application/json' };
const nativeFetch = globalThis.fetch;
const models = createOpenAIModelCatalog();
const original = ['gpt-6.2-sol'],
  latest = 'gpt-7.1-nova';
let ids = original,
  offline = false,
  mode = 'complete',
  gets = 0,
  bufferWrites = 0,
  listCalls = 0;
const sentMessages: string[] = [];
const creates: any[] = [],
  receipts = new Map<string, any>();
const bodies: Record<string, string> = {
  instagram: 'คนก็เต้น หมาก็เอาด้วย 🐾',
  facebook: 'ขอคู่เต้นสี่ขาแบบนี้บ้าง 🐾',
  tiktok: 'มีหมาเต้นด้วย น่ารักอะ',
  twitter: 'คู่เต้นสี่ขาก็นับนะ',
  youtube: 'ได้คู่เต้นเป็นน้องหมา',
};
const tagSets: Record<string, string[]> = {
  instagram: ['#เต้นกับหมา', '#หมา'],
  facebook: ['#เต้นกับหมา'],
  tiktok: ['#เต้นกับหมา', '#น้องหมา'],
  twitter: ['#Dance'],
  youtube: ['#เต้นกับหมา'],
};
const englishBodies: Record<string, string> = {
  instagram: 'The best dance partner has four paws 🐾',
  facebook: 'Adding a dog to the dance party is always a good call.',
  tiktok: 'Dog dance break 🐾',
  twitter: 'Four paws count as a plus-one.',
  youtube: 'Dancing with a four-legged friend',
};
const englishTags = tagSets; // Verified spellings remain unchanged when the prose language changes.
const examples = Object.fromEntries(
  Object.entries(bodies).map(([p, t]) => [
    p,
    t + (['twitter', 'youtube'].includes(p) ? ' ' : '\n\n') + tagSets[p].join(' '),
  ])
);
let limitIG = 5,
  failTikTok = false,
  trendCalls = 0,
  facebookChange = '',
  downSource = '',
  hitList: unknown[] = [];
const app = new Hono();
const { requireUi } = registerUi(app, pool, {
  API_TOKEN: 'test',
  retryJob: async () => ({ ok: true }),
  models,
});
registerOpenAIBrainCatalog(app, requireUi, models);
const list = async () =>
  (await (await app.request('/app/api/episodes?tab=ready', { headers })).json()).episodes;
const json = (path: string, method: string, data: unknown) =>
  app.request(path, { method, headers, body: JSON.stringify(data) });
let native: string, imported: string;
async function episode(number: number, imported: boolean) {
  const id = randomUUID(),
    job = randomUUID();
  await query(
    "INSERT INTO episodes(id,number,topic,title_th,ui_status) VALUES ($1,$2,'เต้นกับหมา','คนเต้นกับหมา','ready')",
    [id, number]
  );
  if (imported) {
    await query(
      "INSERT INTO revideo_clips(asset_id,project_id,episode_id,storage_key,sha256,bytes,caption) VALUES ($1,'project',$2,$3,'abc',25,'มาดูคนเต้นกับน้องหมากัน 🐶 บ้านไหนเคยเต้นกับน้องหมาของตัวเองบ้าง?')",
      [randomUUID(), id, 'imports/' + id]
    );
  } else {
    await query('INSERT INTO jobs(id,episode_id,package) VALUES($1,$2,$3)', [
      job,
      id,
      JSON.stringify({
        script: [{ text: 'สุนัขก้าวตามจังหวะ' }],
        captions: { instagram: 'แคปชันเดิม', facebook: 'หน้าเดิม', tiktok: 'เต้นด้วยกัน' },
      }),
    ]);
  }
  await query('INSERT INTO publication_handoffs(episode_id,job_id,files) VALUES($1,$2,$3)', [
    id,
    imported ? null : job,
    JSON.stringify([{ name: 'clip.mp4', url: 'https://media.cloudbath.co/test.mp4' }]),
  ]);
  return id;
}
function done(id: string, body: any) {
  const ctx = JSON.parse(typeof body.input === 'string' ? body.input : body.input[0].content[0].text);
  const english = ctx.output_language === 'en' && mode !== 'wrong-language';
  const captions = Object.fromEntries(
    body.text.format.schema.required.map((p: string) => {
      return [
        p,
        {
          text: (english ? englishBodies : bodies)[p],
          hashtags: (english ? englishTags : tagSets)[p].slice(
            0,
            ctx.platform_rules[p].rules.official.tagCap ?? 5
          ),
        },
      ];
    })
  );
  if (mode === 'invented')
    for (const [p, v] of Object.entries(captions) as [string, any][]) {
      v.text += ' ＃MadeUp #wrong';
      v.hashtags = [...tagSets[p], '#NewlyInvented', '#Election', ...(p === 'youtube' ? ['#Dance'] : [])];
    }
  if (mode === 'invalid') captions.twitter = 'X'.repeat(281);
  return Response.json({
    id,
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(captions) }] }],
  });
}
before(async () => {
  if (sql) {
    assert.equal((await query('SELECT current_database() AS db')).rows[0].db, 'caption_test');
    assert.equal((await query("SELECT to_regclass('episodes') AS rel")).rows[0].rel, null);
  }
  const dir = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    const statement = readFileSync(new URL(file, dir), 'utf8');
    if (sql) await sql.query(statement);
    else await local!.exec(statement);
  }
  for (const p of ['instagram', 'facebook']) {
    for (const [age, count] of [
      [26, 110],
      [1, 240],
    ]) {
      const at = new Date(Date.now() - age * 3600000).toISOString();
      const measured = tagSets[p].map((tag) => ({
        platform: p,
        tag,
        url:
          'https://www.' +
          p +
          '.com/' +
          (p === 'instagram' ? 'explore/tags/' : 'hashtag/') +
          encodeURIComponent(tag.slice(1)) +
          '/',
        count,
        unit: 'posts',
        observed_at: at,
      }));
      await query(
        "INSERT INTO caption_example_searches(id,topic_key,state,started_at,checked_at,examples,tag_measurements) VALUES($1,$2,'done',$3,$3,'[]',$4)",
        [randomUUID(), contextKey('เต้นกับหมา') + ':' + p, at, JSON.stringify(measured)]
      );
    }
  }
  native = await episode(28, false);
  imported = await episode(31, true);
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.href === downSource) return new Response('', { status: 503 });
    if (u.href === charts.tiktok.url)
      return new Response(
        '<time datetime="' +
          new Date().toISOString() +
          '"></time><section aria-labelledby="tiktok-hashtags-heading"><h2>Trending hashtags this week</h2><p>Thailand over the last 7 days</p><ol>' +
          [...tagSets.tiktok, '#Election']
            .map(
              (t, i) =>
                '<li id="hashtag-' +
                (i + 1) +
                '"><a href="https://www.tiktok.com/tag/' +
                encodeURIComponent(t.slice(1)) +
                '">' +
                t +
                '</a></li>'
            )
            .join('') +
          '</ol></section>'
      );
    if (u.href === charts.youtube.url)
      return new Response(
        '<h1>Shorts in Thailand</h1><time datetime="' +
          new Date().toISOString() +
          '"></time><span class="win-pill">Last 24 hours</span><section><h2>Popular Hashtags</h2><ul class="tag-cloud"><li>#เต้นกับหมา<span>3</span></li><li>#DogDance<span>1</span></li></ul></section>'
      );
    if (u.href === charts.twitter.url) {
      const jst = new Date(Date.now() + 8 * 3600000);
      return new Response(
        '<div id="1hour"><div class="card-header">' +
          (jst.getUTCMonth() + 1) +
          '月' +
          jst.getUTCDate() +
          '日 ' +
          jst.getUTCHours() +
          '時</div><p class="trend"><span>4.</span><a href="https://twitter.com/search?q=%23Dance">#Dance</a></p></div>'
      );
    }
    if (u.hostname === 'www.threads.com')
      return new Response('Instagram will allow up to ' + limitIG + ' hashtags in a reel or post');
    if (u.hostname === 'www.facebook.com')
      return new Response(
        u.pathname.includes('instagram')
          ? 'You can add hashtags to your photos and videos on Instagram'
          : 'Learn how to make hashtags in Facebook posts and find posts by topic.' + facebookChange
      );
    if (u.hostname === 'developers.tiktok.com')
      return new Response(
        'The maximum length is 2200 in UTF-16 runes. Hashtags deliminated by spaces or new lines',
        { status: failTikTok ? 503 : 200 }
      );
    if (u.hostname === 'docs.x.com')
      return new Response(
        'Posts on X can contain up to 280 characters Emoji weight. URLs count as 23 characters.'
      );
    if (u.hostname === 'support.google.com')
      return new Response(
        u.pathname.includes('6390658')
          ? 'no spaces; more than 60 hashtags, we ignore them'
          : 'add a title (max 100 characters)'
      );
    if (u.hostname === 'firecrawl.test') {
      if (u.pathname === '/v2/search') {
        trendCalls++;
        return Response.json({ success: true, data: { web: hitList }, creditsUsed: 2 });
      }
      assert.equal(u.pathname, '/v2/scrape');
      const target = JSON.parse(String(init?.body)).url;
      const hit = hitList.find((h: any) => h.url.replace(/\/$/, '') === target.replace(/\/$/, '')) as any;
      return Response.json({
        success: true,
        data: {
          markdown: hit?.description || '',
          metadata: { sourceURL: target, title: hit?.title, description: hit?.nativeSummary },
        },
        creditsUsed: 1,
      });
    }
    if (u.origin === 'https://api.buffer.com') {
      const gql = JSON.parse(String(init?.body)).query;
      if (gql.includes('createPost(')) {
        assert.equal(mode, 'browser');
        bufferWrites++;
        sentMessages.push(gql);
        return Response.json({
          data: { createPost: { post: { id: 'mock-' + bufferWrites, status: 'scheduled' } } },
        });
      }
      if (gql.includes('organizations'))
        return Response.json({ data: { account: { organizations: [{ id: 'org', name: 'Test' }] } } });
      if (gql.includes('channels'))
        return Response.json({
          data: {
            channels: [
              { id: 'ig', name: 'Test IG', service: 'instagram' },
              { id: 'fb', name: 'Test FB', service: 'facebook' },
            ],
          },
        });
      return Response.json({ data: { posts: { edges: [] } } });
    }
    assert.equal(u.origin, 'https://caption.test');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer mock-caption');
    if (u.pathname === '/v1/models') {
      listCalls++;
      return offline
        ? new Response(null, { status: 503 })
        : Response.json({ data: ids.map((id) => ({ id })) });
    }
    if (u.pathname === '/v1/responses' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)),
        id = 'resp_' + creates.length;
      creates.push(body);
      receipts.set(id, body);
      if (mode === 'lost') throw new Error('simulated lost receipt');
      if (mode === 'queued' || mode === 'browser') return Response.json({ id, status: 'queued' });
      return done(id, body);
    }
    assert.equal(init?.method, 'GET');
    gets++;
    const id = u.pathname.split('/').pop()!;
    assert.ok(receipts.has(id));
    if (mode === 'temporary') return Response.json({}, { status: 503 });
    return done(id, receipts.get(id));
  };
});
after(async () => {
  if (bufferWrites) await new Promise((r) => setTimeout(r, 5400));
  globalThis.fetch = nativeFetch;
  if (sql) await sql.end();
  else await local!.close();
});
const jobPath = (id: string) => '/app/api/episodes/' + id + '/captions/requests';
const input = (platforms: string[], model = latest) => ({ request_id: randomUUID(), model, platforms });

test('the refreshed OpenAI catalog drives a grounded, platform-scoped generation; save merges without publishing', async () => {
  const catalog = '/app/api/studio/openai-models';
  const read = async (refresh = false) =>
    await (await app.request(catalog + (refresh ? '?refresh=1' : ''), { headers })).json();
  assert.deepEqual(
    (await read()).models.map((m: any) => m.id),
    original
  );
  ids = [...original, latest, 'gpt-image-1'];
  const fresh = await read(true);
  assert.deepEqual(
    fresh.models.map((m: any) => m.id),
    [...original, latest]
  );
  offline = true;
  const cached = await read(true);
  offline = false;
  assert.equal(cached.model_catalog.source, 'cached');
  assert.equal(cached.model_catalog.checked_at, fresh.model_catalog.checked_at);
  assert.equal(creates.length, 0);
  const path = jobPath(native);
  assert.equal((await app.request(path, { method: 'POST' })).status, 401);
  assert.equal((await json(path, 'POST', input(['twitter'], 'not-in-catalog'))).status, 422);
  const req = input(['twitter', 'instagram']);
  const [one, two] = await Promise.all([json(path, 'POST', req), json(path, 'POST', req)]);
  assert.equal(one.status, 200);
  assert.equal(two.status, 200);
  assert.equal(creates.length, 1);
  const result = await (await json(path, 'POST', req)).json();
  assert.equal(result.model, latest);
  assert.equal(creates[0].model, latest);
  assert.equal(creates[0].background, true);
  assert.match(creates[0].input, /สุนัขก้าวตามจังหวะ/);
  assert.doesNotMatch(creates[0].input, /clip\.mp4|Bearer /);
  assert.deepEqual(result.captions, { instagram: examples.instagram, twitter: examples.twitter });
  assert.equal((await json(path, 'POST', { ...req, platforms: ['facebook'] })).status, 409);
  const editor = path.replace('/requests', '');
  assert.equal((await json(editor, 'PATCH', { captions: { linkedin: 'invalid' } })).status, 422);
  assert.equal((await json(editor, 'PATCH', { captions: { twitter: 'ย'.repeat(281) } })).status, 422);
  assert.equal((await json(editor, 'PATCH', { captions: result.captions, approve_voice: true })).status, 200);
  const patches = await Promise.all([
    json(editor, 'PATCH', { captions: { facebook: 'แก้เฉพาะเฟซบุ๊ก #น้องหมา' } }),
    json(editor, 'PATCH', { captions: { youtube: 'ชื่อคลิป #คู่เต้น' } }),
  ]);
  assert.ok(patches.every((p) => p.ok));
  const ep = (await list()).find((e: any) => e.id === native);
  assert.deepEqual(ep.captions, {
    ...result.captions,
    facebook: 'แก้เฉพาะเฟซบุ๊ก #น้องหมา',
    tiktok: 'เต้นด้วยกัน',
    youtube: 'ชื่อคลิป #คู่เต้น',
  });
  assert.equal(bufferWrites, 0);
});

test('an imported shared caption, per-channel overrides and the legacy edit remain compatible', async () => {
  const prefix = '/app/api/episodes/' + imported;
  await json(prefix + '/captions', 'PATCH', {
    captions: { instagram: 'IG #หมา', youtube: 'ชื่อทั้งหมด #คู่เต้น' },
  });
  let ep = (await list()).find((e: any) => e.id === imported);
  assert.equal(ep.captions.instagram, 'IG #หมา');
  assert.equal(ep.captions.facebook, 'มาดูคนเต้นกับน้องหมากัน 🐶 บ้านไหนเคยเต้นกับน้องหมาของตัวเองบ้าง?');
  await json(prefix + '/revideo-caption', 'PATCH', { caption: 'คนเต้นกับหมา' });
  ep = (await list()).find((e: any) => e.id === imported);
  assert.equal(ep.captions.instagram, 'คนเต้นกับหมา');
  assert.equal(ep.captions.youtube, 'ชื่อทั้งหมด #คู่เต้น');
  const res = await (await json(jobPath(imported), 'POST', input(['facebook']))).json();
  assert.equal(res.captions.facebook, examples.facebook);
  assert.match(creates.at(-1).input, /คนเต้นกับหมา/);
  await query("UPDATE episodes SET ui_status='used' WHERE id=$1", [imported]);
  assert.equal((await json(jobPath(imported), 'POST', input(['twitter']))).status, 409);
  assert.equal(
    (await json(prefix + '/captions', 'PATCH', { captions: { instagram: 'x #หมา' } })).status,
    409
  );
  await query("UPDATE episodes SET ui_status='ready' WHERE id=$1", [imported]);
});

test('a reload or second tab resumes the same accepted response; an ambiguous POST and invalid output never retry', async () => {
  const path = jobPath(native),
    req = input(['instagram']),
    count = creates.length;
  mode = 'queued';
  const first = await (await json(path, 'POST', req)).json();
  assert.equal(first.state, 'pending');
  const conflict = await json(path, 'POST', input(['facebook']));
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).active_id, req.request_id);
  assert.equal((await list()).find((e: any) => e.id === native).caption_request_id, req.request_id);
  const check = async () => {
    await query('UPDATE episode_caption_requests SET poll_after=now() WHERE id=$1', [req.request_id]);
    return (await app.request(path + '/' + req.request_id, { headers })).json();
  };
  const previousGets = gets;
  mode = 'temporary';
  assert.equal((await check()).state, 'pending');
  mode = 'complete';
  assert.equal((await check()).state, 'done');
  assert.equal(gets, previousGets + 2);
  assert.equal(creates.length, count + 1);
  mode = 'lost';
  const lost = input(['twitter']);
  assert.equal((await (await json(path, 'POST', lost)).json()).state, 'unknown');
  assert.equal((await (await json(path, 'POST', lost)).json()).state, 'unknown');
  mode = 'invalid';
  assert.equal((await (await json(path, 'POST', input(['twitter']))).json()).state, 'failed');
  assert.equal(creates.length, count + 3);
  mode = 'complete';
});

test('a request that was accepted while the database was away is saved and read later, not left without its receipt', async () => {
  const path = jobPath(native),
    req = input(['instagram']),
    count = creates.length,
    provider = globalThis.fetch,
    connected = pool.query;
  // The database goes away with the provider's answer and comes back a moment later.
  const outage = async (work: () => Response | Promise<Response>) => {
    globalThis.fetch = async (...args) => {
      const answer = await provider(...args);
      pool.query = async () => {
        throw new Error('Connection terminated unexpectedly');
      };
      setTimeout(() => (pool.query = connected), 300);
      return answer;
    };
    try {
      return await (await work()).json();
    } finally {
      globalThis.fetch = provider;
      pool.query = connected;
    }
  };
  mode = 'queued';
  assert.equal((await outage(() => json(path, 'POST', req))).state, 'pending');
  await query('UPDATE episode_caption_requests SET poll_after=now() WHERE id=$1', [req.request_id]);
  mode = 'complete';
  assert.equal((await outage(() => app.request(path + '/' + req.request_id, { headers }))).state, 'done');
  assert.equal(creates.length, count + 1);
});

test(
  'desktop and mobile use the centered Ready dialog and pass saved per-platform edits to the Buffer review',
  { skip: !process.env.CAPTION_TEST_BROWSER },
  async () => {
    const browserClip = await episode(131, true);
    mode = 'browser';
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const port = (server.address() as AddressInfo).port,
      count = creates.length,
      lists = listCalls;
    try {
      const file = fileURLToPath(new URL('../tests/social-captions.browser.cjs', import.meta.url));
      await promisify(execFile)(process.execPath, [file, 'http://127.0.0.1:' + port, browserClip], {
        timeout: 75_000,
      });
      assert.equal(creates.length, count + 2);
      assert.equal(creates[count].model, latest);
      assert.equal(creates[count].text.format.schema.required.length, 1);
      assert.equal(creates[count + 1].text.format.schema.required.length, 5);
      assert.equal(JSON.parse(creates[count].input).output_language, 'en');
      assert.equal(JSON.parse(creates[count + 1].input).output_language, 'th');
      assert.ok(listCalls > lists);
      assert.equal(bufferWrites, 2);
      const logs = (
        await query(
          'SELECT service,caption,caption_tags,caption_rule_version,buffer_post_id FROM publish_log WHERE episode_id=$1 ORDER BY service',
          [browserClip]
        )
      ).rows;
      assert.deepEqual(
        logs.map((p) => [p.service, p.caption, p.caption_tags]),
        [
          ['facebook', 'เล่าให้เพื่อนฟัง · Facebook #สี่ขา', ['#สี่ขา']],
          ['instagram', 'ฉบับส่ง Buffer · IG #คู่เต้น', ['#คู่เต้น']],
        ]
      );
      for (const l of logs) {
        assert.ok(sentMessages.some((s) => s.includes(JSON.stringify(l.caption))));
        assert.ok(l.caption_rule_version >= 1);
        assert.match(l.buffer_post_id, /mock-/);
      }
      mode = 'complete';
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
);

test('Bangkok monthly slot is idempotent; jobs keep their booked rules while new jobs see the verified change', async () => {
  const { reviewRules } = await import('./caption-rules.js');
  assert.equal(monthlySlot(new Date('2026-12-01T01:59:59Z')), 'month:2026-11');
  assert.equal(monthlySlot(new Date('2026-12-01T02:00:00Z')), 'month:2026-12');
  const clip = await episode(132, true),
    path = jobPath(clip),
    req = input(['instagram']);
  mode = 'queued';
  const queued = await (await json(path, 'POST', req)).json();
  assert.equal(queued.rule_versions.instagram, 1);
  await readRules(pool);
  await query('UPDATE caption_rule_heads SET source_signature=NULL');
  const original = await reviewRules(pool, 'fixture:baseline');
  limitIG = 1;
  failTikTok = true;
  const revised = await reviewRules(pool, 'month:2026-12');
  assert.equal(revised.instagram.version, 2);
  assert.equal(revised.instagram.rules.official.tagCap, 1);
  assert.equal(revised.tiktok.version, 1);
  assert.equal(String(revised.tiktok.checked_at), String(original.tiktok.checked_at));
  assert.ok(revised.tiktok.problem);
  assert.equal(revised.youtube.version, 1);
  assert.equal(revised.youtube.problem, null);
  assert.equal((await reviewRules(pool, 'month:2026-12')).instagram.version, 2);
  await query('UPDATE episode_caption_requests SET poll_after=now() WHERE id=$1', [req.request_id]);
  mode = 'complete';
  const old = await (await app.request(path + '/' + req.request_id, { headers })).json();
  assert.equal(old.captions.instagram, examples.instagram);
  assert.equal(old.rule_versions.instagram, 1);
  const next = await (await json(path, 'POST', input(['instagram', 'tiktok']))).json();
  assert.equal(next.rule_versions.instagram, 2);
  assert.equal(next.rule_versions.tiktok, 1);
  assert.ok(next.captions.instagram.endsWith('#เต้นกับหมา'));
  assert.ok(!next.captions.instagram.includes('#หมา'));
  const reqBody = creates.at(-1);
  assert.equal(JSON.parse(reqBody.input).platform_rules.instagram.version, 2);
  assert.deepEqual(JSON.parse(reqBody.input).output_limits.instagram, {
    total_limit: 2200,
    unit: 'codepoints',
    min_tags: 0,
    max_tags: 1,
  });
  failTikTok = false;
  limitIG = 5;
  const refreshed = await app.request('/app/api/caption-rules/refresh', {
    method: 'POST',
    headers: { ...headers, 'idempotency-key': randomUUID() },
  });
  assert.equal(refreshed.status, 200);
  assert.equal((await refreshed.json()).rules.instagram.version, 3);
});

test('five Thai platform outputs share the EP031 facts; hashtags, Unicode, owner examples and optional visual input are validated', async () => {
  const clip = await episode(133, true),
    path = jobPath(clip),
    prior = creates.length;
  const requested = ['instagram', 'facebook', 'tiktok', 'twitter', 'youtube'];
  const req = { ...input(requested), style: 'คุยเหมือนเพื่อน', audience: 'teens' };
  const result = await (await json(path, 'POST', req)).json();
  assert.deepEqual(result.captions, examples);
  assert.equal(creates.length, prior + 1);
  const ctx = JSON.parse(creates.at(-1).input);
  assert.equal(ctx.output_language, 'th');
  assert.equal(ctx.channel, undefined);
  assert.doesNotMatch(creates.at(-1).instructions, /@neewhatif/);
  assert.equal(ctx.image, false);
  const editor = '/app/api/episodes/' + clip + '/captions';
  const savePart = async (platforms: string[]) =>
    json(editor, 'PATCH', {
      captions: Object.fromEntries(platforms.map((p) => [p, result.captions[p]])),
      request_ids: Object.fromEntries(platforms.map((p) => [p, result.id])),
      approve_voice: true,
    });
  assert.equal((await savePart(['instagram'])).status, 200);
  assert.equal((await list()).find((e: any) => e.id === clip).caption_request_id, result.id);
  const recovered = await (await app.request(path + '/' + result.id, { headers })).json();
  assert.deepEqual(recovered.reviewed_platforms, ['instagram']);
  assert.equal((await savePart(requested.filter((p) => p !== 'instagram'))).status, 200);
  assert.equal((await list()).find((e: any) => e.id === clip).caption_request_id, null);
  assert.equal(ctx.requested_style, req.style);
  assert.equal(ctx.audience, 'วัยรุ่น');
  assert.match(ctx.facts.imported_caption, /บ้านไหนเคยเต้น/);
  assert.ok(ctx.owner_examples.instagram.length);
  assert.ok(ctx.owner_examples.instagram.some((s: any) => s.platform === 'instagram'));
  const rules = await readRules(pool);
  assert.equal(
    checkCaption('👨‍👩‍👧‍👦 https://example.com/very/long/long/long/path #ไทย', rules.twitter.rules).length,
    31
  );
  for (const tags of [[], ['#'], ['#หมา', '#หมา'], ['#เต้น กับหมา'], ['##หมา']])
    assert.throws(() => assemble({ text: 'เต้นกัน', hashtags: tags }, rules.instagram.rules, 'instagram'));
  assert.throws(() =>
    assemble({ text: 'วันนี้'.repeat(60), hashtags: ['#เต้น'] }, rules.youtube.rules, 'youtube')
  );
  assert.equal((await json(path, 'POST', { ...input(['tiktok']), preview: 'thumbnail' })).status, 422);
  const frame =
    'data:image/jpeg;base64,' +
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAEAAQDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABAf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCCAUkN/9k=';
  const withFrame = await (
    await json(path, 'POST', { ...input(['facebook']), preview: 'frame', frame })
  ).json();
  assert.equal(withFrame.state, 'done');
  assert.equal(creates.at(-1).input[0].content[1].image_url, frame);
  const stored = (await query('SELECT editorial FROM episode_caption_requests WHERE id=$1', [withFrame.id]))
    .rows[0].editorial;
  assert.ok(stored.source_types.includes('preview_frame'));
  assert.ok(!JSON.stringify(stored).includes('data:image'));
});

test('a queued five-channel English job keeps its language, natural writing examples and receipt', async () => {
  const ref = await episode(165, true);
  const englishSample = 'This dance partner has paws. #DogDance';
  assert.equal(
    (
      await json('/app/api/episodes/' + ref + '/captions', 'PATCH', {
        captions: { instagram: englishSample, facebook: 'Did you know dogs can dance? #Dogs' },
        approve_voice: true,
      })
    ).status,
    200
  );
  const clip = await episode(166, true),
    path = jobPath(clip);
  const req = { ...input(['facebook', 'twitter', 'instagram', 'youtube', 'tiktok']), language: 'en' };
  const before = creates.length;
  mode = 'queued';
  const started = await (await json(path, 'POST', req)).json();
  assert.equal(started.state, 'pending');
  assert.equal(started.language, 'en');
  assert.equal((await (await json(path, 'POST', req)).json()).id, started.id);
  assert.equal((await json(path, 'POST', { ...req, language: 'th' })).status, 409);
  const submitted = creates.at(-1),
    context = JSON.parse(submitted.input);
  assert.equal(submitted.model, req.model);
  assert.match(submitted.instructions, /casual, idiomatic English/);
  assert.doesNotMatch(submitted.instructions, /@neewhatif/);
  assert.equal(context.output_language, 'en');
  assert.equal(context.facts.title, 'คนเต้นกับหมา');
  assert.ok(context.owner_examples.instagram.some((s: any) => s.text === englishSample));
  assert.doesNotMatch(JSON.stringify(context.owner_examples), /Did you know|[ก-ฮ]/u);
  const stored = await query('SELECT editorial,response_id FROM episode_caption_requests WHERE id=$1', [
    req.request_id,
  ]);
  assert.equal(stored.rows[0].editorial.language, 'en');
  assert.ok(stored.rows[0].response_id);
  await query('UPDATE episode_caption_requests SET poll_after=now() WHERE id=$1', [req.request_id]);
  mode = 'complete';
  const done = await (await app.request(path + '/' + req.request_id, { headers })).json();
  assert.equal(done.language, 'en');
  for (const p of req.platforms) {
    const separator = p === 'youtube' || p === 'twitter' ? ' ' : '\n\n';
    assert.equal(done.captions[p], englishBodies[p] + separator + englishTags[p].join(' '));
  }
  assert.equal(creates.length, before + 1);
  assert.equal((await json(path, 'POST', { ...input(['facebook']), language: 'fr' })).status, 422);
  assert.equal(creates.length, before + 1);
  mode = 'wrong-language';
  const wrong = { ...input(['facebook']), language: 'en' };
  const failed = await (await json(path, 'POST', wrong)).json();
  assert.equal(failed.state, 'failed');
  assert.match(failed.error, /ภาษาอังกฤษ/);
  await json(path, 'POST', wrong);
  assert.equal(creates.length, before + 2);
  mode = 'complete';
});

test('pre-language Thai requests replay with their existing option hash; links and tags cannot determine the language', async () => {
  const clip = await episode(167, true),
    path = jobPath(clip),
    count = creates.length;
  const req = input(['tiktok']);
  const result = await (await json(path, 'POST', req)).json();
  const preUpgradeHash = createHash('sha256')
    .update(
      JSON.stringify({
        request_id: req.request_id,
        model: req.model,
        platforms: req.platforms,
        style: '',
        audience: 'regular',
        preview: 'none',
      })
    )
    .digest('hex');
  await query(
    "UPDATE episode_caption_requests SET editorial=(editorial-'language') || jsonb_build_object('options_hash',$2::text) WHERE id=$1",
    [req.request_id, preUpgradeHash]
  );
  for (const request of [req, { ...req, language: 'th' }]) {
    const replay = await (await json(path, 'POST', request)).json();
    assert.equal(replay.id, result.id);
    assert.equal(replay.language, 'th');
    assert.deepEqual(replay.captions, result.captions);
  }
  assert.equal((await json(path, 'POST', { ...req, language: 'en' })).status, 409);
  assert.equal(creates.length, count + 1);
  const rule = (await readRules(pool)).facebook.rules;
  const line = (text: string, language: 'th' | 'en', tag: string) =>
    assemble({ text, hashtags: [tag] }, rule, 'facebook', language);
  assert.throws(() => line('🐾 https://dog.test', 'en', '#Dogs'), /ภาษาอังกฤษ/);
  assert.throws(() => line('คู่เต้นคนโปรด PS5', 'en', '#Dogs'), /ภาษาอังกฤษ/);
  assert.throws(() => line('A dance break', 'th', '#คู่เต้น'), /ภาษาไทย/);
  assert.match(line('Dancing with น้องเบล today', 'en', '#Dance'), /น้องเบล/);
  assert.match(line('ได้เวลาเล่น GTA VI แล้ว', 'th', '#GTAVI'), /GTA VI/);
});

test('optional research uses one approved search, reuses timestamped empty results and never holds up generation', async () => {
  const p = '/app/api/episodes/' + native + '/captions',
    id = randomUUID();
  const original = process.env.FIRECRAWL_API_KEY;
  process.env.FIRECRAWL_API_KEY = 'mock';
  process.env.FIRECRAWL_API_URL = 'https://firecrawl.test';
  const search = (nonce: string, amount: number) =>
    app.request(p + '/examples', {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': nonce },
      body: JSON.stringify({ confirm_credits: amount }),
    });
  assert.equal((await search(id, 0)).status, 422);
  assert.equal(trendCalls, 0);
  const one = (await (await search(id, trendCredits)).json()).search;
  assert.equal(one.state, 'done');
  assert.deepEqual(one.examples, []);
  const two = (await (await search(randomUUID(), trendCredits)).json()).search;
  assert.ok(two.cached);
  assert.equal(two.checked_at, one.checked_at);
  assert.equal(trendCalls, 1);
  const result = await (await json(jobPath(native), 'POST', input(['tiktok']))).json();
  assert.equal(result.state, 'done');
  assert.equal(trendCalls, 1);
  if (original) process.env.FIRECRAWL_API_KEY = original;
  else delete process.env.FIRECRAWL_API_KEY;
});

test('changed unrecognised official advice needs review, then reaches the generator without a release', async () => {
  const endpoint = '/app/api/caption-rules/refresh';
  const refresh = async () =>
    (
      await (
        await app.request(endpoint, {
          method: 'POST',
          headers: { ...headers, 'idempotency-key': randomUUID() },
        })
      ).json()
    ).rules.facebook;
  const baseline = await refresh();
  facebookChange = ' We recommend hashtags that add context to a local subject.';
  const pending = await refresh();
  assert.equal(baseline.version, pending.version);
  assert.ok(pending.review);
  assert.ok(pending.problem);
  const p = '/app/api/caption-rules/facebook/review',
    note = 'ใช้แฮชแท็กที่บอกบริบทของเรื่องในพื้นที่';
  const accepted = await json(p, 'POST', { signature: pending.review.signature, guidance: note });
  assert.equal(accepted.status, 200);
  const fb = (await accepted.json()).rules.facebook;
  assert.equal(fb.version, baseline.version + 1);
  assert.equal(fb.review, null);
  assert.equal((await json(p, 'POST', { signature: pending.review.signature, guidance: note })).status, 409);
  const out = await (await json(jobPath(native), 'POST', input(['facebook']))).json();
  assert.equal(out.rule_versions.facebook, fb.version);
  assert.equal(JSON.parse(creates.at(-1).input).platform_rules.facebook.rules.reviewed_guidance, note);
  assert.ok(!creates.at(-1).input.includes('We recommend hashtags'));
});

test('evidence stays within country, topic and platform; tag totals and clip metrics stay separate', async () => {
  process.env.FIRECRAWL_API_KEY = 'mock';
  process.env.FIRECRAWL_API_URL = 'https://firecrawl.test';
  const e = await episode(145, false);
  await query("UPDATE episodes SET topic='แก้วเก็บความเย็น' WHERE id=$1", [e]);
  hitList = [
    {
      url: 'https://www.tiktok.com/@shop/video/1234',
      title: 'แก้วเก็บความเย็น',
      description: 'คนไทยเลือกแก้วแบบไหน ทำไมถึงชอบใบนี้? 1,260 views',
    },
    {
      url: 'https://www.tiktok.com/tag/cup',
      title: 'แก้วเก็บความเย็น',
      description: 'ในไทย เลือกแก้วแบบไหน 150 posts',
    },
    {
      url: 'https://www.tiktok.com/@other/video/2234',
      title: 'แก้ว',
      description: 'รีวิวแก้ว ควรใช้ฝาแบบไหน',
    },
    { url: 'https://www.example.com/video/1', title: 'แก้วในไทย', description: 'คนไทยชอบแก้วแบบไหน?' },
  ];
  const p = '/app/api/episodes/' + e + '/captions',
    r = await app.request(p + '/examples', {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ confirm_credits: trendCredits }),
    });
  assert.equal(r.status, 200);
  const stored = (await r.json()).search;
  assert.equal(stored.examples.length, 2);
  assert.deepEqual(
    stored.examples.map((s: any) => [s.scope, s.metrics]),
    [
      ['post', { views: 1260 }],
      ['hashtag', { posts: 150 }],
    ]
  );
  const queries = trendCalls;
  await json(jobPath(e), 'POST', input(['tiktok', 'instagram', 'twitter', 'facebook', 'youtube']));
  assert.equal(trendCalls, queries);
  const ctx = JSON.parse(creates.at(-1).input);
  assert.equal(ctx.writing_examples.length, 1);
  assert.ok(ctx.writing_examples.every((e: any) => !e.technique.includes('คำถาม')));
  assert.ok(!JSON.stringify(ctx.writing_examples).includes('1,260'));
  assert.ok(!JSON.stringify(ctx.writing_examples).includes('ทำไมถึงชอบใบนี้'));
  delete process.env.FIRECRAWL_API_KEY;
  hitList = [];
});

test('writing experiment uses two related posts on the same service at comparable ages and only reported metrics', async () => {
  const e = await episode(152, false),
    other = await episode(153, false),
    outlier = await episode(154, false);
  const sample = async (ep: string, channel: string, service: string, age: number, metrics: object) => {
    const log = (
      await query(
        `INSERT INTO publish_log(episode_id,channel_id,service,status,post_status,mode,sent_at,caption)
      VALUES($1,$2,$3,'sent','sent','addToQueue',now()-interval '5 days','คนเต้นกับหมา #คู่เต้น') RETURNING id`,
        [ep, channel, service]
      )
    ).rows[0].id;
    await query(
      "INSERT INTO metric_snapshots(publish_log_id,metrics_updated_at,metrics) SELECT id,sent_at+$2*interval '1 hour',$3 FROM publish_log WHERE id=$1",
      [log, age, JSON.stringify(metrics)]
    );
  };
  await sample(e, 'ig-1', 'instagram', 24, { shares: 0 });
  await sample(other, 'ig-2', 'instagram', 25, { shares: 8 });
  await sample(outlier, 'late', 'instagram', 95, { shares: 300 });
  await sample(e, 'fb', 'facebook', 24, { reach: 10 });
  const result = await (
    await app.request('/app/api/episodes/' + native + '/captions/guide', { headers })
  ).json();
  const exp = result.experiments.instagram;
  assert.equal(exp.metric, 'shares');
  assert.deepEqual(
    exp.posts.map((p: any) => p.value).sort((a: number, b: number) => a - b),
    [0, 8]
  );
  assert.equal(result.experiments.facebook, undefined);
});
test('only recent, related, same-platform tags survive the model, with explicit native or chart evidence', async () => {
  const e = await episode(170, false),
    path = jobPath(e);
  const request = input(['instagram', 'facebook', 'tiktok', 'twitter', 'youtube']);
  const before = creates.length;
  mode = 'invented';
  try {
    const job = await (await json(path, 'POST', request)).json();
    assert.deepEqual(job.captions, examples);
    const submitted = creates.at(-1),
      ctx = JSON.parse(submitted.input);
    assert.deepEqual(ctx.verified_hashtags.twitter, ['#Dance']);
    assert.deepEqual(ctx.verified_hashtags.youtube, ['#เต้นกับหมา']);
    assert.deepEqual(
      submitted.text.format.schema.properties.youtube.properties.hashtags.items.enum,
      ctx.verified_hashtags.youtube
    );
    assert.equal(job.hashtag_evidence.twitter[0].rank, 4);
    assert.equal(job.hashtag_evidence.youtube[0].posts, 3);
    assert.equal(job.hashtag_evidence.instagram[0].before, 110);
    assert.equal(job.hashtag_evidence.facebook[0].after, 240);
    assert.ok(job.hashtag_evidence.instagram[0].source_url.includes('instagram.com/'));
    assert.ok(!JSON.stringify(job.captions).match(/Election|NewlyInvented/));
    // Old, unreviewed results predate evidence. Their owner-edited saved captions are independent.
    await query("UPDATE episode_caption_requests SET editorial=editorial-'hashtag_evidence' WHERE id=$1", [
      job.id,
    ]);
    const recovered = await (await app.request(path + '/' + job.id, { headers })).json();
    assert.deepEqual(recovered.captions, bodies);
    assert.equal(creates.length, before + 1);
    await query("UPDATE episodes SET title_th='นาฬิกาดาราศาสตร์',topic='นาฬิกาดาราศาสตร์' WHERE id=$1", [e]);
    await query("UPDATE jobs SET package=package-'script' WHERE episode_id=$1", [e]);
    const unrelated = await (await json(path, 'POST', input(request.platforms))).json();
    assert.deepEqual(unrelated.captions, bodies);
    assert.deepEqual(unrelated.hashtag_evidence.youtube, []);
    assert.equal(
      (await json(path.replace('/requests', ''), 'PATCH', { captions: unrelated.captions })).status,
      200
    );
  } finally {
    mode = 'complete';
  }
});

test('chart updates retain the actual observation date on failure; past entries and isolated totals do not qualify', async () => {
  const p = '/app/api/episodes/' + native + '/captions/guide';
  const first = await (await app.request(p, { headers })).json();
  assert.ok(first.hashtags.youtube.length);
  downSource = charts.youtube.url;
  try {
    await query(
      "UPDATE caption_hashtag_charts SET next_check_at=now()-interval '2 hours' WHERE platform='youtube'"
    );
    const next = await (await app.request(p, { headers })).json();
    assert.match(next.hashtag_sources.youtube.problem, /503/);
    assert.equal(next.hashtag_sources.youtube.observed_at, first.hashtag_sources.youtube.observed_at);
    assert.deepEqual(next.hashtags.youtube, first.hashtags.youtube);
  } finally {
    downSource = '';
  }
  const now = Date.now(),
    at = (age: number) => new Date(now - age * 3600000).toISOString();
  assert.deepEqual(
    relevantTags([{ ...first.hashtags.twitter[0], observed_at: at(240) }], { title: 'เต้น' }, now).twitter,
    []
  );
  assert.deepEqual(
    relevantTags(
      [{ ...first.hashtags.twitter[0], tag: '#DogParty' }],
      { title: 'หมา', imported_caption: '#DogParty' },
      now
    ).twitter,
    []
  );
  const sample = {
    platform: 'instagram' as const,
    tag: '#หมา',
    url: 'https://www.instagram.com/popular/dog/',
    unit: 'posts' as const,
    count: 700,
    observed_at: at(0),
  };
  assert.deepEqual(usageGrowth([sample], now), []);
  assert.deepEqual(usageGrowth([sample, { ...sample, count: 690, observed_at: at(24) }], now), []);
  assert.deepEqual(
    usageGrowth([sample, { ...sample, count: 500, platform: 'facebook', observed_at: at(24) }], now),
    []
  );
  assert.deepEqual(
    usageGrowth([sample, { ...sample, count: 100, unit: 'reels', observed_at: at(24) }], now),
    []
  );
  assert.deepEqual(usageGrowth([sample, { ...sample, count: 400, observed_at: at(1) }], now), []);
  assert.equal(
    usageGrowth([sample, { ...sample, count: 400, observed_at: at(24) }], now)[0].signal,
    'usage_growth'
  );
  const nativeVideo = (owner: string, id: number, tags: string) =>
    '<li id="video-' +
    id +
    '"><a href="https://www.tiktok.com/@' +
    owner +
    '/video/' +
    id +
    '">' +
    tags +
    '</a></li>';
  const daily =
    '<section aria-labelledby="tiktok-videos-heading"><h2>Most viewed in the last 24 hours</h2><p>Thailand</p>' +
    nativeVideo('alpha', 11, '#Food #Food #OneCreator') +
    nativeVideo('alpha', 12, '#OneCreator') +
    nativeVideo('beta', 13, '#Food') +
    '</section>';
  const weekly =
    '<section aria-labelledby="tiktok-hashtags-heading"><h2>Trending hashtags this week</h2><p>Thailand</p><li id="hashtag-1"><a href="https://www.tiktok.com/tag/FYP">#FYP</a></li></section>';
  const observed = parseChart('tiktok', '<time datetime="' + at(1) + '"></time>' + weekly + daily, now);
  assert.deepEqual(
    observed.entries.map((e) => [e.tag, e.signal, e.signal === 'chart_posts' && e.posts]),
    [['#Food', 'chart_posts', 2]]
  );
  assert.throws(() => parseChart('youtube', '<time datetime="' + at(1000) + '"></time>'));
});

test('channel-specific collection only records exact tag-header counts, with the original source time', async () => {
  const e = await episode(171, false),
    topic = 'ร้านกาแฟ';
  await query('UPDATE episodes SET topic=$2 WHERE id=$1', [e, topic]);
  process.env.FIRECRAWL_API_KEY = 'mock';
  process.env.FIRECRAWL_API_URL = 'https://firecrawl.test';
  const p = '/app/api/episodes/' + e + '/captions/examples';
  const item = (service: string, tag: string, summary: string) => ({
    url:
      'https://www.' +
      service +
      '.com/' +
      (service === 'instagram' ? 'explore/tags/' : 'hashtag/') +
      tag +
      '/',
    title: topic + ' ประเทศไทย',
    description: 'รีวิวร้านกาแฟในไทย',
    nativeSummary: summary,
  });
  hitList = [
    item('facebook', 'coffee', '#coffee 8,000 posts'),
    item('instagram', 'coffee', '#coffee · 1,200 posts'),
    item('instagram', 'brew', '#brew โปรโมชั่นคลิปของร้าน 2,000 posts'),
    item('instagram', 'latte', '#latte 1.4K posts'),
  ];
  try {
    const r = await app.request(p, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ platform: 'instagram', confirm_credits: trendCredits }),
    });
    const s = (await r.json()).search;
    assert.equal(s.state, 'done', s.problem);
    assert.deepEqual(
      s.tag_measurements.map((t: any) => [t.platform, t.tag, t.count]),
      [['instagram', '#coffee', 1200]]
    );
    assert.ok(s.tag_measurements[0].observed_at);
    assert.equal((await app.request(p + '/' + s.id, { headers })).status, 200);
  } finally {
    hitList = [];
    delete process.env.FIRECRAWL_API_KEY;
  }
});

test('batch apply is atomic, compares owner edits, and replays without changing a later saved caption', async () => {
  const e = await episode(172, true),
    p = '/app/api/episodes/' + e + '/captions';
  const request = input(['instagram', 'facebook', 'tiktok', 'twitter', 'youtube']);
  const before = creates.length,
    sent = bufferWrites;
  const result = await (await json(p + '/requests', 'POST', request)).json();
  const expected = Object.fromEntries(request.platforms.map((p) => [p, null]));
  const apply = (captions = result.captions, expected_saved = expected) =>
    json(p, 'PATCH', { captions, apply_batch: result.id, expected_saved, approve_voice: true });
  assert.equal((await apply({ ...result.captions, youtube: 'ชื่ออื่น' })).status, 409);
  assert.equal(
    (await query('SELECT 1 FROM episode_social_captions WHERE episode_id=$1', [e])).rows.length,
    0
  );
  await json(p, 'PATCH', { captions: { facebook: 'เจ้าของแก้ระหว่างเปิดสองแท็บ' } });
  const stale = await apply();
  assert.equal(stale.status, 409);
  const actual = (await stale.json()).latest_saved;
  assert.equal(actual.instagram, undefined);
  const payload = { ...expected, ...actual };
  const saved = await Promise.all([apply(result.captions, payload), apply(result.captions, payload)]);
  assert.ok(saved.every((r) => r.status === 200));
  assert.deepEqual((await saved[0].json()).captions, result.captions);
  await json(p, 'PATCH', { captions: { twitter: 'เจ้าของแก้ภายหลัง' } });
  const replay = await (await apply()).json();
  assert.equal(replay.captions.twitter, 'เจ้าของแก้ภายหลัง');
  const flags = (
    await query('SELECT reviewed_platforms,reviewed_at FROM episode_caption_requests WHERE id=$1', [
      result.id,
    ])
  ).rows[0];
  assert.equal(flags.reviewed_platforms.length, 5);
  assert.ok(flags.reviewed_at);
  assert.equal(creates.length, before + 1);
  assert.equal(bufferWrites, sent);
});
