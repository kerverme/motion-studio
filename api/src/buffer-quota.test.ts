// Buffer's request quota: three rolling windows (15 minutes, 24 hours, 30 days) shared by every API key of the
// organisation. What the owner starts is always sent; only the background sync waits, and it never spends the API credits
// the owner bought. Many posts share one request, and a post Buffer refuses does not cost the others their answer.
// Buffer is a stand-in that counts and answers the way https://developers.buffer.com/guides/api-limits.html describes.
import { test, before, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { Hono } from 'hono';
import type pg from 'pg';

Object.assign(process.env, { BUFFER_API_KEY: 'mock-buffer', MOTION_UI_PASSWORD: 'test-password' });
for (const k of ['BUFFER_ENABLED', 'BUFFER_SYNC_DAILY_BUDGET', 'BUFFER_QUOTA_RESERVE']) delete process.env[k];
const buffer = await import('./buffer.js');
const { syncPosts, resetSyncForTests } = await import('./metrics.js');
const { registerUi } = await import('./ui.js');

const BUFFER_URL = process.env.BUFFER_API_URL || 'https://api.buffer.com';
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const db = new PGlite();
async function query(sql: string, args: any[] = []) {
  const r = await db.query(sql, args);
  return { rows: r.rows as any[], rowCount: r.affectedRows || r.rows.length };
}
const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as pg.Pool;
const app = new Hono();
registerUi(app, pool, { API_TOKEN: 'test-owner', retryJob: async () => ({ ok: true }) });
const headers = { authorization: 'Bearer test-owner', 'content-type': 'application/json' };

// ---- the stand-in for Buffer
type Span = '15m' | '24h' | '30d';
const SHAPES = ['null-data', 'partial', 'no-path', 'partial-no-path'] as const;
type Shape = typeof SHAPES[number];
const SPAN_MS: Record<Span, number> = { '15m': 15 * MIN, '24h': DAY, '30d': 30 * DAY };
type FakePost = { status: string; channelId?: string; text?: string; dueAt?: string | null; sentAt?: string | null; externalLink?: string | null; metrics?: any[]; source?: string };
const DENIED = 'Account is not allowed to perform this action'; // what production receives for posts of a channel that is gone
class FakeBuffer {
  limits: Record<Span, number> = { '15m': 150, '24h': 600, '30d': 3000 };
  counted: number[] = [];       // times of the requests that used the plan's quota
  credits: number | null = 0;   // null: the answers do not mention credits
  queries: string[] = [];       // every request received, refused ones included
  refused = 0;
  posts = new Map<string, FakePost>();
  denied = new Set<string>();
  shape: Shape = 'null-data';   // how one refused lookup shows up in a shared answer
  headerStyle: 'windows' | 'none' = 'windows';
  before: ((q: string) => Response | null) | null = null;
  made = 0;

  used(span: Span, now = Date.now()) { return this.counted.filter((t) => t > now - SPAN_MS[span]).length; }
  left(span: Span) { return this.limits[span] - this.used(span); }
  // seconds until the oldest counted request leaves the window
  reset(span: Span, now = Date.now()) {
    const first = this.counted.filter((t) => t > now - SPAN_MS[span]).sort((a, b) => a - b)[0];
    return Math.ceil(((first ?? now) + SPAN_MS[span] - now) / 1000);
  }
  headers() {
    const h = new Headers();
    if (this.headerStyle === 'none') return h;
    for (const s of ['15m', '24h', '30d'] as const) {
      const extra = s === '15m' ? 0 : this.credits ?? 0;
      h.append('RateLimit', `"${s}";r=${Math.max(0, this.left(s)) + extra};t=${this.reset(s)};pk=:b3Jn:`);
      h.append('RateLimit-Policy', `"${s}";q=${this.limits[s] + extra};w=${SPAN_MS[s] / 1000};pk=:b3Jn:`);
    }
    if (this.credits != null) h.set('Buffer-RateLimit-Credits', String(this.credits));
    return h;
  }
  answer(q: string): Response {
    this.queries.push(q);
    const special = this.before?.(q);
    if (special) return special;
    const empty = (['30d', '24h', '15m'] as const).filter((s) => this.left(s) <= 0);
    if (empty.length) {
      if (empty.includes('15m') || !(this.credits! > 0)) {
        this.refused++;
        const h = this.headers();
        h.set('Retry-After', String(Math.max(...empty.map((s) => this.reset(s)))));
        return Response.json({ errors: [{ message: 'Too many requests from this client. Please try again later.', extensions: { code: 'RATE_LIMIT_EXCEEDED', window: empty[0] } }] }, { status: 429, headers: h });
      }
      this.credits!--;
    } else this.counted.push(Date.now());
    const { data, errors } = this.resolve(q);
    return Response.json(errors ? { data, errors } : { data }, { headers: this.headers() });
  }
  view(id: string, p: FakePost, withMetrics: boolean) {
    const status = p.status === 'scheduled' && p.dueAt && Date.parse(p.dueAt) <= Date.now() ? 'sent' : p.status;
    return { id, status, text: p.text ?? 'ทดสอบ', sentAt: status === 'sent' ? p.sentAt ?? p.dueAt ?? null : null, dueAt: p.dueAt ?? null,
      externalLink: status === 'sent' ? p.externalLink ?? 'https://social.test/' + id : null, error: null,
      ...(withMetrics ? { metrics: status === 'sent' ? p.metrics ?? [{ type: 'views', value: 5, unit: 'count' }] : [], metricsUpdatedAt: new Date(Math.floor(Date.now() / DAY) * DAY).toISOString() } : {}) };
  }
  resolve(q: string): { data: any; errors?: any[] } {
    if (q.includes('organizations')) return { data: { account: { organizations: [{ id: 'org', name: 'Test' }] } } };
    if (q.includes('channels(')) return { data: { channels: CHANNELS.map(([id, service]) => ({ id, name: 'Test ' + service, service })) } };
    if (q.includes('createPost(')) {
      const id = 'made-' + ++this.made, due = q.match(/dueAt: "([^"]+)"/)?.[1];
      const now = /mode: shareNow/.test(q);
      this.posts.set(id, { status: now ? 'sent' : 'scheduled', channelId: q.match(/channelId: "([^"]+)"/)![1], source: q.match(/url: "([^"]+)"/)![1],
        dueAt: now ? null : due ?? new Date(Date.now() + 5 * HOUR).toISOString(), sentAt: now ? new Date().toISOString() : null });
      return { data: { createPost: { post: { id, status: now ? 'sending' : 'scheduled', dueAt: this.posts.get(id)!.dueAt } } } };
    }
    if (q.includes('posts(')) return { data: { posts: { edges: [...this.posts].map(([id, p]) => ({ node: { id, status: p.status, text: p.text ?? 'ทดสอบ', channelId: p.channelId ?? 'ig', createdAt: new Date().toISOString(), assets: [{ source: p.source ?? '' }] } })) } } };
    // lookups: `post` or any number of aliases. The field cannot be null, so one refused post empties the whole answer.
    const asked = lookups(q), data: Record<string, unknown> = {}, errors: any[] = [];
    for (const { alias, id } of asked) {
      const p = this.posts.get(id);
      if (this.denied.has(id)) { errors.push({ message: DENIED, path: [alias], extensions: { code: 'FORBIDDEN' } }); data[alias] = null; continue; }
      data[alias] = p ? this.view(id, p, q.includes('metrics {')) : null;
    }
    if (!errors.length) return { data };
    const told = this.shape.endsWith('no-path') ? [{ message: errors[0].message }] : errors;
    return this.shape.startsWith('partial') ? { data, errors: told } : { data: null, errors: told.slice(0, 1) };
  }
}
const CHANNELS = [['ig', 'instagram'], ['fb', 'facebook'], ['tt', 'tiktok']] as const;
const lookups = (q: string) => [...q.matchAll(/(?:(\w+): )?\bpost\(input: \{id: "([^"]+)"\}\)/g)].map((m) => ({ alias: m[1] ?? 'post', id: m[2] }));
let server = new FakeBuffer();
const count = (part: string) => server.queries.filter((q) => q.includes(part)).length;
const askedIds = () => server.queries.flatMap((q) => lookups(q).map((x) => x.id));
// `n` requests of the plan's quota already used, the oldest leaving the 30-day window after `freeInMs`
const useUp = (n: number, freeInMs: number) => { server.counted = Array.from({ length: n }, () => Date.now() - 30 * DAY + freeInMs); };
const nativeFetch = globalThis.fetch;

let seq = 900;
async function episode(handoffAge = '0 days') {
  const id = `40000000-0000-0000-0000-${String(seq++).padStart(12, '0')}`;
  await query("INSERT INTO episodes(id,number,topic,title_th,ui_status) VALUES ($1,$2,'ทดสอบโควตา','ทดสอบโควตา','ready')", [id, seq]);
  await query(`INSERT INTO publication_handoffs(episode_id,folder_id,files,created_at) VALUES($1,$2,$3, now() - $4::interval)`,
    [id, 'folder', JSON.stringify([{ name: 'clip.mp4', url: 'https://media.cloudbath.co/' + id + '.mp4' }]), handoffAge]);
  return id;
}
// A post already sent to Buffer: one row in publish_log, and the same post in the stand-in.
async function post(id: string, p: FakePost & { row?: Record<string, unknown> }) {
  const { row = {}, ...rest } = p;
  server.posts.set(id, rest);
  const ago = (v: unknown) => (typeof v === 'number' ? new Date(Date.now() - v).toISOString() : v);
  const all: Record<string, unknown> = { episode_id: await episode('60 days'), channel_id: 'ig', service: 'instagram', mode: 'addToQueue', status: 'sent', buffer_post_id: id,
    post_status: rest.status, due_at: rest.dueAt ?? null, ...row };
  all.checked_at = ago(all.checked_at); all.created_at = ago(all.created_at ?? DAY);
  const keys = Object.keys(all).filter((k) => all[k] !== undefined);
  await query(`INSERT INTO publish_log(${keys.join(',')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(',')})`, keys.map((k) => all[k]));
}
const rowOf = async (id: string) => (await query('SELECT status, post_status, external_link, due_at, checked_at, metrics FROM publish_log WHERE buffer_post_id=$1', [id])).rows[0];

async function start(t: TestContext, at: string, env: Record<string, string> = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at) });
  // Publishing looks at its new posts 5 seconds later. That look is left out here: it would run inside a later test.
  const wait = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((f: () => void, ms?: number, ...args: []) => (ms === 5000 ? 0 : wait(f, ms, ...args))) as typeof setTimeout);
  const logs = { error: t.mock.method(console, 'error', () => {}), log: t.mock.method(console, 'log', () => {}) };
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  t.after(() => { for (const k of Object.keys(env)) delete process.env[k]; });
  server = new FakeBuffer();
  buffer.resetForTests();
  resetSyncForTests();
  await query('DELETE FROM publish_log');
  await query('DELETE FROM publication_handoffs');
  return logs;
}
const later = (t: TestContext, ms: number) => t.mock.timers.setTime(Date.now() + ms);
const status = () => buffer.status() as any;
const publish = async (ep: string, channels: string[], mode = 'addToQueue') => {
  const r = await app.request('/app/api/episodes/' + ep + '/publish', { method: 'POST', headers,
    body: JSON.stringify({ confirm: true, mode, posts: channels.map((channelId) => ({ channelId, text: 'ทดสอบโพสต์' })) }) });
  return { status: r.status, body: await r.json() as any };
};

before(async () => {
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(new URL(f, dir), 'utf8'));
  globalThis.fetch = (async (url: any, init?: any) => String(url).startsWith(BUFFER_URL)
    ? server.answer(String(JSON.parse(String(init?.body)).query)) : nativeFetch(url, init)) as typeof fetch;
});
after(async () => { globalThis.fetch = nativeFetch; await db.close(); });

// The state of the real account on 2026-12-24: the 30-day window empty for another 9.8 days, the other two not.
const EMPTY_MONTH = 848_536_000;

test('a used-up 30-day quota stops the background until Buffer frees it, never the owner', async (t) => {
  const logs = await start(t, '2026-12-24T09:16:39Z');
  const ep = await episode();
  await post('waiting', { status: 'sending', row: { created_at: HOUR, checked_at: HOUR } });
  useUp(3000, EMPTY_MONTH);
  const r: any = await syncPosts(pool);
  assert.equal(server.queries.length, 1, 'one refused request, then the round ends');
  assert.equal(r.buffer_status.state, 'rate_limited');
  assert.equal(r.buffer_status.limited_window, '30d');
  assert.equal(r.buffer_status.next_check_at, '2027-01-03T04:58:55.000Z', 'the whole 9.8 days Buffer gave, not a shorter guess');
  assert.equal(logs.error.mock.callCount(), 1);
  assert.match(String(logs.error.mock.calls[0].arguments[0]), /30d.*2027-01-03T04:58:55\.000Z/);

  // a day of 10-minute ticks: silence
  server.queries = [];
  for (let i = 0; i < 144; i++) { later(t, 10 * MIN); assert.equal((await syncPosts(pool) as any).reason, 'quota'); }
  assert.equal(server.queries.length, 0);

  // the owner's own requests are always sent; Buffer refuses them, at no cost, and the page says why
  const refresh: any = await (await app.request('/app/api/analytics/refresh', { method: 'POST', headers })).json();
  assert.equal(server.queries.length, 1, 'a manual refresh asks Buffer');
  assert.equal(refresh.buffer_status.state, 'rate_limited');
  const ch = await app.request('/app/api/channels?refresh=1', { headers });
  assert.equal(ch.status, 502);
  assert.equal(server.queries.length, 2, 'so does the channel list');
  const refused = await publish(ep, ['ig', 'fb']);
  assert.equal(refused.status, 502);
  assert.equal(server.queries.length, 3, 'and publishing');
  assert.match(refused.body.error, /โควตา.*30 วัน.*3 ม\.ค\..*API credits.*ยังไม่ได้โพสต์/);
  assert.equal((await query('SELECT count(*)::int AS n FROM publish_log WHERE episode_id=$1', [ep])).rows[0].n, 0, 'nothing reserved');
  assert.equal(count('createPost('), 0);
  assert.equal(logs.error.mock.callCount(), 1, 'the refusals that follow are not logged again');
});

test('API credits: the owner publishes at once, and the background never spends them', async (t) => {
  await start(t, '2026-12-24T09:16:39Z');
  const ep = await episode();
  await post('waiting', { status: 'sending', row: { created_at: HOUR, checked_at: HOUR } });
  useUp(3000, EMPTY_MONTH);
  await syncPosts(pool);
  server.credits = 1000; // bought in Buffer; nothing in this app is restarted or switched
  later(t, 5 * MIN);
  const sent = await publish(ep, ['ig', 'fb', 'tt']);
  assert.equal(sent.status, 200);
  assert.deepEqual(sent.body.results.map((x: any) => x.status), ['sent', 'sent', 'sent']);
  const paid = 1000 - server.credits;
  assert.ok(paid >= 5 && paid <= 6, `the publish itself: ${paid} requests`);

  const st = status();
  assert.equal(st.state, 'connected', 'Buffer accepts requests again');
  assert.equal(st.quota.credits, server.credits);
  const month = st.quota.windows.find((w: any) => w.window === '30d');
  assert.deepEqual({ limit: month.limit, remaining: month.remaining }, { limit: 3000, remaining: 0 }, 'credits are not mistaken for quota of the plan');
  assert.equal(st.background_wait.window, '30d');
  assert.equal(st.background_wait.until, '2027-01-03T04:58:55.000Z');
  server.queries = [];
  for (let i = 0; i < 200; i++) { later(t, 10 * MIN); assert.equal((await syncPosts(pool) as any).reason, 'quota'); }
  assert.equal(server.queries.length, 0, 'not one credit is spent by the background');
  // the owner can still look at the posts of today whenever they like
  await syncPosts(pool, { force: true });
  assert.ok(server.queries.length >= 1 && server.queries.length <= 3);
  assert.equal((await rowOf('made-1')).post_status, 'sent');
});

test('a larger plan ends the wait as soon as Buffer reports room in every window', async (t) => {
  await start(t, '2026-12-24T09:16:39Z');
  await post('waiting', { status: 'sent', row: { post_status: 'sending', created_at: HOUR, checked_at: HOUR } });
  useUp(3000, EMPTY_MONTH);
  await syncPosts(pool);
  server.limits = { '15m': 450, '24h': 1800, '30d': 9000 };
  later(t, 10 * MIN);
  assert.equal((await syncPosts(pool) as any).reason, 'quota', 'the background does not know yet');
  await app.request('/app/api/channels?refresh=1', { headers }); // the owner opens the publish dialog
  assert.equal(status().state, 'connected');
  assert.equal(status().background_wait, null);
  const r: any = await syncPosts(pool);
  assert.equal(r.checked, 1);
  assert.equal((await rowOf('waiting')).post_status, 'sent');
});

test('an accepted answer without a word about the quota leaves the background waiting', async (t) => {
  await start(t, '2026-12-24T09:16:39Z');
  await post('waiting', { status: 'sending', row: { created_at: HOUR, checked_at: HOUR } });
  server.headerStyle = 'none';
  useUp(3000, EMPTY_MONTH);
  await syncPosts(pool);
  assert.equal(status().next_check_at, '2027-01-03T04:58:55.000Z', 'Retry-After alone is enough');
  server.counted = [];
  await app.request('/app/api/channels?refresh=1', { headers });
  assert.equal(status().state, 'connected');
  // nor does an answer that has room in the other windows and says nothing about the one that was refused
  server.before = () => Response.json({ data: { channels: [] } }, { headers: { ratelimit: '"15m";r=149;t=900, "24h";r=599;t=86400' } });
  await app.request('/app/api/channels?refresh=1', { headers });
  server.before = null;
  assert.deepEqual(status().quota.windows.map((w: any) => w.window), ['15m', '24h']);
  server.queries = [];
  assert.equal((await syncPosts(pool) as any).reason, 'quota');
  assert.equal(server.queries.length, 0);
  t.mock.timers.setTime(Date.parse('2027-01-03T04:58:55Z'));
  assert.equal((await syncPosts(pool) as any).checked, 1);
});

test('the documented header forms are read: names of any kind, any order, and the older single window', async (t) => {
  await start(t, '2026-12-24T10:00:00Z');
  const read = async (h: Record<string, string>) => {
    buffer.resetForTests();
    server.before = () => Response.json({ data: { account: { organizations: [{ id: 'org', name: 'Test' }] } } }, { headers: h });
    await buffer.organization();
    server.before = null;
    return status().quota;
  };
  assert.deepEqual(await read({
    ratelimit: '"3000-in-30day"; r=2100; t=1000, "150-in-15min"; r=145; t=464, "600-in-1day"; r=240; t=24274',
    'ratelimit-policy': '"150-in-15min"; q=150; w=900; pk=:YSxi:, "600-in-1day"; q=600; w=86400; pk=:YSxi:, "3000-in-30day"; q=3000; w=2592000; pk=:YSxi:',
  }), { seen_at: '2026-12-24T10:00:00.000Z', credits: 0, windows: [
    { window: '15m', limit: 150, remaining: 145, reset_at: '2026-12-24T10:07:44.000Z' },
    { window: '24h', limit: 600, remaining: 240, reset_at: '2026-12-24T16:44:34.000Z' },
    { window: '30d', limit: 3000, remaining: 2100, reset_at: '2026-12-24T10:16:40.000Z' },
  ] });
  // names alone, without the policy header
  assert.deepEqual((await read({ ratelimit: '"15m";r=1;t=60, "24h";r=2;t=120, "30d";r=3;t=180' })).windows.map((w: any) => [w.window, w.remaining, w.limit]),
    [['15m', 1, null], ['24h', 2, null], ['30d', 3, null]]);
  // the older form: one window, no name
  assert.deepEqual(await read({ 'ratelimit-limit': '100', 'ratelimit-remaining': '64', 'ratelimit-reset': '2026-12-24T10:15:00Z' }),
    { seen_at: '2026-12-24T10:00:00.000Z', credits: 0, windows: [{ window: null, limit: 100, remaining: 64, reset_at: '2026-12-24T10:15:00.000Z' }] });
  assert.equal(await read({ ratelimit: 'garbage;;=, "x"' }), null, 'an unknown form is ignored');
});

test('the background leaves a fifth of each window for publishing and looks again once a day', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  const ep = await episode();
  await post('waiting', { status: 'sending', row: { created_at: 30 * MIN, checked_at: 30 * MIN } });
  useUp(2399, 20 * DAY); // 601 left before this round, 600 after its first request: exactly the reserve
  await syncPosts(pool);
  assert.equal(server.queries.length, 1);
  assert.equal(status().state, 'connected', 'a low quota is not an error');
  assert.deepEqual(status().background_wait, { until: '2026-12-11T08:00:00.000Z', why: 'reserve', window: '30d' });
  server.queries = [];
  for (let i = 0; i < 143; i++) { later(t, 10 * MIN); assert.equal((await syncPosts(pool) as any).reason, 'quota'); }
  assert.equal(server.queries.length, 0);
  const sent = await publish(ep, ['ig']);
  assert.equal(sent.body.ok, true, 'the reserve is there for the owner');
  // that answer brought fresh numbers, so the next look is a day after it
  assert.equal(status().background_wait.why, 'reserve');
  server.queries = [];
  later(t, DAY);
  await syncPosts(pool);
  assert.equal(server.queries.length, 1, 'one look, and the reserve holds again');
});

test('the 15-minute and 24-hour windows are kept free in the same way', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await post('waiting', { status: 'sending', row: { created_at: 30 * MIN, checked_at: 30 * MIN } });
  server.counted = Array.from({ length: 125 }, () => Date.now() - 5 * MIN); // 25 of 150 left for another 10 minutes
  await syncPosts(pool);
  assert.deepEqual(status().background_wait, { until: '2026-12-10T08:15:00.000Z', why: 'reserve', window: '15m' });
  later(t, 21 * MIN);
  assert.equal(status().background_wait, null);
  server.counted = Array.from({ length: 480 }, () => Date.now() - 23.9 * HOUR); // 120 of 600 left, free in 6 minutes
  await syncPosts(pool);
  assert.equal(status().background_wait.window, '24h');
  assert.equal(status().background_wait.until, new Date(Date.now() + HOUR).toISOString(), 'a window that frees up bit by bit is not asked every few minutes');
});

test('the daily budget of the background follows the plan: half of the 30-day quota, 60 at most', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  const budget = async (month: number) => {
    buffer.resetForTests();
    server.limits['30d'] = month;
    await buffer.channels(true);
    return status().background_budget_24h;
  };
  assert.equal(await budget(1000), 16, 'Free with one channel');
  assert.equal(await budget(3000), 50, 'Free with three channels');
  assert.equal(await budget(9000), 60, 'a paid plan');
  process.env.BUFFER_SYNC_DAILY_BUDGET = '7';
  t.after(() => { delete process.env.BUFFER_SYNC_DAILY_BUDGET; });
  assert.equal(await budget(3000), 7, 'a number the owner set is used as it is');
});

test('one request asks about up to 25 posts', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  for (let i = 0; i < 30; i++) await post('w' + i, { status: 'sent', sentAt: '2026-12-10T07:00:00Z', row: { post_status: 'sending', created_at: 2 * HOUR, checked_at: HOUR } });
  const r: any = await syncPosts(pool);
  assert.equal(r.checked, 30);
  assert.equal(count('post(input'), 2);
  assert.deepEqual(server.queries.map((q) => lookups(q).length).filter(Boolean), [25, 5]);
  const rows = (await query('SELECT DISTINCT post_status, metrics FROM publish_log')).rows;
  assert.deepEqual(rows, [{ post_status: 'sent', metrics: { views: 5 } }]);
  assert.equal((await rowOf('w7')).external_link, 'https://social.test/w7', 'every answer lands on its own post');
});

for (const shape of SHAPES) {
  test(`a post Buffer refuses does not cost the others their answer (${shape})`, async (t) => {
    const logs = await start(t, '2026-12-10T08:00:00Z');
    server.shape = shape;
    for (let i = 0; i < 12; i++) await post('p' + i, { status: 'sent', sentAt: '2026-12-08T07:00:00Z', row: { created_at: 2 * DAY, checked_at: DAY } });
    server.denied = new Set(['p3', 'p8']);
    // the background may need more than one round to find them: a round sends a handful of requests at most
    for (let i = 0; i < 4; i++) { const before = server.queries.length; await syncPosts(pool); assert.ok(server.queries.length - before <= 7); later(t, 10 * MIN); }
    const rows = (await query('SELECT buffer_post_id AS id, status, post_status, metrics FROM publish_log ORDER BY id')).rows;
    assert.equal(rows.filter((r) => r.metrics?.views === 5).length, 10, 'all others were answered');
    for (const id of ['p3', 'p8']) assert.deepEqual(rows.find((r) => r.id === id), { id, status: 'sent', post_status: 'sent', metrics: null }, 'nothing is concluded about the refused ones');
    assert.ok(server.queries.length <= { 'null-data': 4, partial: 2, 'no-path': 14, 'partial-no-path': 5 }[shape] + 1, `${server.queries.length} requests`);
    assert.equal(logs.error.mock.calls.filter((c) => String(c.arguments[0]) === 'post sync').length, 2);

    // from then on they are asked about on their own: a day later, then ever less often, at least weekly
    const asked: number[] = [];
    for (let day = 1; day <= 30; day++) {
      server.queries = [];
      for (let i = 0; i < 4; i++) { later(t, 6 * HOUR); await syncPosts(pool); }
      if (askedIds().includes('p3')) asked.push(day);
      const others = server.queries.filter((q) => lookups(q).some((x) => !server.denied.has(x.id)));
      assert.ok(others.every((q) => !lookups(q).some((x) => server.denied.has(x.id))), 'never in the same request as the others');
    }
    assert.deepEqual(asked, [1, 3, 7, 14, 21, 28], 'days on which a refused post was asked about');
  });
}

test('no answer to a lookup: the round ends, nothing is concluded, the posts wait their usual time', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  for (let i = 0; i < 30; i++) await post('w' + i, { status: 'sent', row: { post_status: 'sending', created_at: HOUR, checked_at: HOUR } });
  server.before = (q) => (q.includes('post(input') ? new Response('upstream error', { status: 502 }) : null);
  const r: any = await syncPosts(pool);
  assert.equal(r.checked, 0);
  assert.equal(r.failed, 25);
  assert.equal(count('post(input'), 2, 'the read is tried twice, the next batch is not sent');
  assert.equal((await rowOf('w0')).post_status, 'sending');
  server.before = null;
  server.queries = [];
  later(t, 10 * MIN);
  assert.equal((await syncPosts(pool) as any).checked, 5, 'the batch that was never sent goes first');
  later(t, 10 * MIN);
  assert.equal((await syncPosts(pool) as any).checked, 25);
});

test('metrics Buffer will not give are learned once; a refusal of one post is not mistaken for that', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  for (const id of ['a', 'b', 'c']) await post(id, { status: 'sent', row: { created_at: 2 * DAY, checked_at: DAY } });
  const denied = { message: 'You do not have permission to view insights for this post', extensions: { code: 'FORBIDDEN' } };
  // one post is refused in words that sound like a missing scope, the metrics of the others are readable
  server.before = (q) => { const x = lookups(q).find((l) => l.id === 'b'); return x ? Response.json({ data: null, errors: [{ ...denied, path: [x.alias] }] }) : null; };
  let r: any = await syncPosts(pool);
  assert.equal(r.metrics_available, true);
  assert.deepEqual((await rowOf('a')).metrics, { views: 5 });
  assert.equal((await rowOf('b')).metrics, null);
  // the key may not read metrics at all
  server.before = (q) => (q.includes('metrics {') ? Response.json({ data: null, errors: [denied] }) : null);
  later(t, DAY);
  server.queries = [];
  r = await syncPosts(pool);
  assert.equal(r.metrics_available, false);
  assert.equal(count('metrics {'), 1);
  assert.equal((await rowOf('c')).post_status, 'sent', 'the status is still followed');
});

test('a post is asked about when its time has come, not while it waits in the queue', async (t) => {
  await start(t, '2026-12-10T08:03:00Z');
  const ep = await episode();
  const due = '2026-12-12T14:00:00.000Z';
  server.before = (q) => { if (q.includes('createPost(')) server.before = null; return null; };
  const sent = await publish(ep, ['ig']);
  assert.equal(sent.body.ok, true);
  const id = sent.body.results[0].buffer_post_id;
  assert.equal(new Date((await rowOf(id)).due_at).toISOString(), server.posts.get(id)!.dueAt, 'Buffer names the queue slot when it accepts the post');
  // the owner moves it inside Buffer: noticed at one of the two looks a day
  server.posts.get(id)!.dueAt = due;
  await query('UPDATE publish_log SET due_at=$2 WHERE buffer_post_id=$1', [id, '2026-12-11T20:00:00Z']);
  const at: string[] = [];
  while (Date.now() < Date.parse('2026-12-13T08:00:00Z')) {
    server.queries = [];
    await syncPosts(pool);
    if (askedIds().includes(id)) at.push(new Date().toISOString().slice(5, 16));
    later(t, 10 * MIN);
  }
  assert.equal((await rowOf(id)).post_status, 'sent');
  assert.equal(new Date((await rowOf(id)).due_at).toISOString(), due);
  assert.equal(at.filter((x) => x >= '12-12T14:00').length, 1, 'read once when it went out: ' + at.join(', '));
  assert.ok(at.length <= 6, 'two and a half days in the queue: ' + at.join(', '));
  assert.ok(at.find((x) => x >= '12-12T14:00')! <= '12-12T14:10', 'and within one tick');
});

test('what Buffer says about a new post never turns a sent post into a failed one', async (t) => {
  await start(t, '2026-12-10T08:03:00Z');
  const answer = (post: object, errors?: object[]) => { server.before = (q) => (q.includes('createPost(') ? Response.json({ data: { createPost: { post } }, errors }) : null); };
  // a planned time nobody can read: the post exists, so its channel must not be offered again
  answer({ id: 'odd', status: 'scheduled', dueAt: 'soon' });
  const odd = await episode();
  assert.deepEqual((await publish(odd, ['ig'])).body.results.map((x: any) => x.status), ['sent']);
  assert.equal((await rowOf('odd')).status, 'sent');
  assert.equal((await publish(odd, ['ig'])).body.results[0].status, 'skipped');
  // the post was made, and Buffer could not tell one of its fields
  answer({ id: 'part', status: 'scheduled', dueAt: null }, [{ message: 'Internal server error', path: ['createPost', 'post', 'dueAt'] }]);
  assert.deepEqual((await publish(await episode(), ['ig'])).body.results.map((x: any) => x.status), ['sent']);
  assert.equal((await rowOf('part')).status, 'sent');
  // already out: asked about right away, for its link, instead of with tomorrow's numbers
  answer({ id: 'out', status: 'sent', dueAt: null });
  server.posts.set('out', { status: 'sent' });
  await publish(await episode(), ['ig']);
  server.before = null;
  server.queries = [];
  await syncPosts(pool);
  assert.ok(askedIds().includes('out'));
  assert.equal((await rowOf('out')).external_link, 'https://social.test/out');
});

test('numbers of live posts are read together, once a day', async (t) => {
  await start(t, '2026-12-10T00:05:00Z');
  // last read at 60 different times, so that they fall due one after the other
  const read = new Map<string, number>();
  for (let i = 0; i < 60; i++) { await post('live' + i, { status: 'sent', row: { created_at: 5 * DAY, checked_at: i * 20 * MIN } }); read.set('live' + i, Date.now() - i * 20 * MIN); }
  const perDay: number[] = [];
  let longest = 0;
  for (let day = 0; day < 4; day++) {
    let n = 0;
    for (let i = 0; i < 144; i++) {
      server.queries = [];
      await syncPosts(pool);
      n += server.queries.length;
      for (const id of askedIds()) { longest = Math.max(longest, Date.now() - read.get(id)!); read.set(id, Date.now()); }
      later(t, 10 * MIN);
    }
    perDay.push(n);
  }
  assert.ok(perDay.every((n) => n <= 6), 'requests a day for 60 posts: ' + perDay.join(', '));
  assert.ok(longest <= 27 * HOUR, `the longest time between two readings of a post: ${longest / HOUR} hours`);
});

test('a quota that runs out while publishing: Buffer is not asked for the remaining channels, nothing is sent twice', async (t) => {
  await start(t, '2026-12-24T09:16:39Z');
  const ep = await episode();
  useUp(2996, EMPTY_MONTH); // organisation, channels, duplicate check, first channel
  const { body } = await publish(ep, ['ig', 'fb', 'tt']);
  assert.deepEqual(body.results.map((x: any) => x.status), ['sent', 'failed', 'not_sent']);
  assert.equal(count('createPost('), 2, 'the third channel is not tried');
  assert.match(body.results[1].error, /โควตา.*30 วัน.*3 ม\.ค\..*API credits/);
  assert.match(body.results[2].error, /^ยังไม่ได้ส่ง.*โควตา/);
  const rows = (await query('SELECT channel_id, status, error FROM publish_log WHERE episode_id=$1 ORDER BY id', [ep])).rows;
  assert.deepEqual(rows.map((r) => [r.channel_id, r.status]), [['ig', 'sent'], ['fb', 'failed']]);
  assert.match(rows[1].error, /^โควตา.*ยังไม่มีอะไรถูกส่งไป Buffer$/, 'the page shows this next time');
  // credits bought: the two missing channels go out, the first one is not repeated
  server.credits = 1000;
  const again = await publish(ep, ['ig', 'fb', 'tt']);
  assert.deepEqual(again.body.results.map((x: any) => x.status), ['skipped', 'sent', 'sent']);
  assert.deepEqual([...server.posts.values()].map((p) => p.channelId).sort(), ['fb', 'ig', 'tt']);
});

test('a publish whose answer was lost is looked for every half hour, not only every six hours', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await syncPosts(pool);
  const ep = await episode();
  let lost = 0;
  server.before = (q) => { if (!q.includes('createPost(') || lost++) return null; server.resolve(q); throw new TypeError('fetch failed'); };
  const { body } = await publish(ep, ['ig']);
  assert.equal(body.results[0].status, 'uncertain');
  later(t, 30 * MIN);
  await syncPosts(pool);
  const row = (await query('SELECT status, buffer_post_id FROM publish_log WHERE episode_id=$1', [ep])).rows[0];
  assert.deepEqual(row, { status: 'sent', buffer_post_id: 'made-1' });
  assert.equal(count('createPost('), 1);
});

test('HTTP 5xx on createPost is an unknown outcome even when the answer is a GraphQL error', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  const ep = await episode();
  server.before = (q) => (q.includes('createPost(') ? Response.json({ errors: [{ message: 'Internal server error' }] }, { status: 500 }) : null);
  const { body } = await publish(ep, ['ig', 'fb']);
  assert.deepEqual(body.results.map((x: any) => x.status), ['uncertain', 'not_sent']);
  assert.equal(count('createPost('), 1);
});

test('a week of normal use on the Free plan', async (t) => {
  await start(t, '2026-12-10T00:05:00Z');
  // as in production: 25 live posts of the last weeks, 10 of them refused by Buffer
  for (let i = 0; i < 25; i++) await post('old' + i, { status: 'sent', row: { created_at: (10 + i) * DAY, checked_at: HOUR } });
  server.denied = new Set(Array.from({ length: 10 }, (_, i) => 'old' + i * 2));
  const background: number[] = [];
  let owner = 0;
  for (let day = 0; day < 7; day++) {
    let n = 0;
    for (let tick = 0; tick < 144; tick++) {
      const at = server.queries.length;
      if (tick === 60 || tick === 90) { // two clips a day, three channels each, through Buffer's queue
        const { body } = await publish(await episode(), ['ig', 'fb', 'tt']);
        assert.equal(body.ok, true);
      }
      owner += server.queries.length - at;
      const from = server.queries.length;
      await syncPosts(pool);
      n += server.queries.length - from;
      later(t, 10 * MIN);
    }
    background.push(n);
  }
  assert.equal(server.refused, 0);
  const total = background.reduce((a, b) => a + b, 0);
  assert.ok(background.every((n) => n <= 50), 'requests of the background per day: ' + background.join(', '));
  assert.ok(total <= 7 * 30, `the background made ${total} requests in a week (${background.join(', ')}), the owner ${owner}`);
  const open = (await query("SELECT count(*)::int AS n FROM publish_log WHERE mode='addToQueue' AND buffer_post_id LIKE 'made-%' AND post_status='sent'")).rows[0].n;
  assert.ok(open >= 7 * 6 - 3, `${open} of 42 posts are known to be out`);
});

test('the page explains an empty quota in Thai: which window, until when, and the way to post sooner', () => {
  const html = readFileSync(new URL('./ui.html', import.meta.url), 'utf8');
  const fmtD = (d: string) => new Date(d).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' });
  const fmtN = (v: number) => new Intl.NumberFormat('th-TH').format(v);
  const src = html.slice(html.indexOf('const BUFFER_CHIP'), html.indexOf('function h(tag'));
  const { bufferNote, bufferChip, bufferQuota, bufferUrgent } = new Function('fmtD', 'fmtN', src + 'return { bufferNote, bufferChip, bufferQuota, bufferUrgent };')(fmtD, fmtN);
  const st = { enabled: true, state: 'rate_limited', limited_window: '30d', since: '2026-12-24T09:16:39Z', next_check_at: '2027-01-03T04:58:55Z', background_requests_24h: 1, background_budget_24h: 50,
    background_wait: { until: '2027-01-03T04:58:55Z', why: 'refused', window: '30d' },
    quota: { seen_at: '2026-12-24T09:16:39Z', credits: 0, windows: [{ window: '15m', limit: 150, remaining: 145, reset_at: '2026-12-24T09:24:23Z' }, { window: '24h', limit: 600, remaining: 240, reset_at: '2026-12-24T16:01:13Z' }, { window: '30d', limit: 3000, remaining: 0, reset_at: '2027-01-03T04:58:55Z' }] } };
  assert.deepEqual(bufferChip(st), ['bad', 'โควตาหมด']);
  assert.equal(bufferUrgent(st), true);
  assert.match(bufferNote(st), /^โควตาคำขอรอบ 30 วันของ Buffer หมดแล้ว.*3 ม\.ค\. 70 11:58.*API credits.*โพสต์ได้ทันที.*ไม่มีโพสต์ซ้ำ$/);
  assert.match(bufferNote({ ...st, limited_window: '24h' }), /^โควตาคำขอรอบ 24 ชั่วโมงของ Buffer หมดแล้ว/);
  assert.deepEqual(bufferChip({ ...st, limited_window: '15m' }), ['wait', 'ให้รอสักครู่']);
  assert.equal(bufferUrgent({ ...st, limited_window: '15m' }), false);
  assert.doesNotMatch(bufferNote({ ...st, limited_window: '15m' }), /API credits/, 'credits do not lift the 15-minute limit');
  const line = bufferQuota(st);
  assert.match(line, /24 ชั่วโมง เหลือ 240\/600/);
  assert.match(line, /30 วัน เหลือ 0\/3,000/);
  assert.doesNotMatch(line, /15 นาที/, 'only shown when it is the one that is empty');
  assert.match(line, /ซิงก์เบื้องหลังพักถึง 3 ม\.ค\. 70 11:58/);
  const paid = { ...st, state: 'connected', quota: { ...st.quota, credits: 995 } };
  assert.equal(bufferNote(paid), '');
  assert.match(bufferQuota(paid), /API credits เหลือ 995/);
  assert.match(bufferQuota(paid), /ไม่ใช้ API credits/);
  assert.match(bufferQuota({ ...paid, quota: { ...st.quota, credits: 0 }, background_wait: { ...st.background_wait, why: 'reserve' } }), /เก็บโควตาที่เหลือไว้ให้การโพสต์/);
  assert.match(bufferQuota({ ...paid, background_wait: null }), /ซิงก์เบื้องหลังใช้ 1\/50 คำขอใน 24 ชม\./);
});
