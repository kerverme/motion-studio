// Buffer as an optional integration on any plan, including Free: BUFFER_ENABLED switches it off without touching the key,
// the background sync stays inside Buffer's rolling limits (Retry-After, rate-limit headers, its own daily budget) and
// makes no request when nothing is pending, and a publish whose answer never came back is never sent again.
// The three quota windows, API credits and shared lookups are in buffer-quota.test.ts.
// Buffer is a mocked fetch only; every request is counted.
import { test, before, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { Hono } from 'hono';
import type pg from 'pg';

Object.assign(process.env, { BUFFER_API_KEY: 'mock-buffer', MOTION_UI_PASSWORD: 'test-password' });
delete process.env.BUFFER_ENABLED;
const buffer = await import('./buffer.js');
const { syncPosts, resetSyncForTests } = await import('./metrics.js');
const { registerUi } = await import('./ui.js');

const BUFFER_URL = process.env.BUFFER_API_URL || 'https://api.buffer.com';
const db = new PGlite();
async function query(sql: string, args: any[] = []) {
  const r = await db.query(sql, args);
  return { rows: r.rows as any[], rowCount: r.affectedRows || r.rows.length };
}
const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as pg.Pool;
const app = new Hono();
registerUi(app, pool, { API_TOKEN: 'test-owner', retryJob: async () => ({ ok: true }) });
const headers = { authorization: 'Bearer test-owner', 'content-type': 'application/json' };
const get = async (path: string) => (await app.request(path, { headers })).json() as Promise<any>;

type Reply = (q: string) => Response;
const ok = (data: unknown, h: Record<string, string> = {}) => Response.json({ data }, { headers: h });
// A lookup asks about many posts in one request, under the aliases p0, p1, …
const lookups = (q: string) => [...q.matchAll(/(\w+): post\(input: \{id: "([^"]+)"\}\)/g)].map((m) => ({ alias: m[1], id: m[2] }));
const found = (q: string, post: object | null) => ok(Object.fromEntries(lookups(q).map(({ alias, id }) => [alias, post && { id, ...post }])));
let posts: any[] = [];
const accepting: Reply = (q) =>
  q.includes('organizations') ? ok({ account: { organizations: [{ id: 'org', name: 'Test' }] } })
  : q.includes('channels(') ? ok({ channels: [{ id: 'ig', name: 'Test IG', service: 'instagram' }, { id: 'tt', name: 'Test TikTok', service: 'tiktok' }] })
  : q.includes('posts(') ? ok({ posts: { edges: posts.map((node) => ({ node })) } })
  : q.includes('post(input') ? found(q, { status: 'sent', sentAt: '2026-12-01T00:00:00Z', metrics: [{ type: 'views', value: 5, unit: 'count' }] })
  : ok({ createPost: { post: { id: 'new-post', status: 'scheduled' } } });
let reply: Reply = accepting;
let calls: string[] = [];
const nativeFetch = globalThis.fetch;
const count = (part: string) => calls.filter((q) => q.includes(part)).length;

let seq = 500;
async function episode(handoffAge = '0 days') {
  const id = `30000000-0000-0000-0000-${String(seq++).padStart(12, '0')}`;
  await query("INSERT INTO episodes(id,number,topic,title_th,ui_status) VALUES ($1,$2,'ทดสอบ Free','ทดสอบ Free','ready')", [id, seq]);
  await query(`INSERT INTO publication_handoffs(episode_id,folder_id,files,created_at) VALUES($1,$2,$3, now() - $4::interval)`,
    [id, 'folder', JSON.stringify([{ name: 'clip.mp4', url: 'https://media.cloudbath.co/' + id + '.mp4' }]), handoffAge]);
  return id;
}
async function logRow(ep: string, ch: string, cols: Record<string, unknown>) {
  const all = { episode_id: ep, channel_id: ch, mode: 'addToQueue', status: 'sent', ...cols };
  const keys = Object.keys(all);
  const sqlVals = keys.map((k, i) => (k === 'checked_at' || k === 'created_at') && typeof all[k as keyof typeof all] === 'string' && /ago$/.test(String(all[k as keyof typeof all]))
    ? `now() - $${i + 1}::interval` : `$${i + 1}`);
  const vals = keys.map((k) => { const v = all[k as keyof typeof all]; return typeof v === 'string' && /ago$/.test(v) ? v.replace(/ ago$/, '') : v; });
  return (await query(`INSERT INTO publish_log(${keys.join(',')}) VALUES (${sqlVals.join(',')}) RETURNING id`, vals)).rows[0].id;
}

async function start(t: TestContext, at: string, env: Record<string, string | undefined> = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at) });
  // Publishing looks at its new posts 5 seconds later. That look is left out here: it would run inside a later test.
  const wait = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((f: () => void, ms?: number, ...args: []) => (ms === 5000 ? 0 : wait(f, ms, ...args))) as typeof setTimeout);
  const logs = { error: t.mock.method(console, 'error', () => {}), log: t.mock.method(console, 'log', () => {}) };
  for (const k of ['BUFFER_ENABLED', 'BUFFER_SYNC_DAILY_BUDGET', 'BUFFER_QUOTA_RESERVE']) delete process.env[k];
  process.env.BUFFER_API_KEY = 'mock-buffer';
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  t.after(() => { for (const k of ['BUFFER_ENABLED', 'BUFFER_SYNC_DAILY_BUDGET', 'BUFFER_QUOTA_RESERVE']) delete process.env[k]; process.env.BUFFER_API_KEY = 'mock-buffer'; });
  reply = accepting;
  posts = [];
  buffer.resetForTests();
  resetSyncForTests();
  await query('DELETE FROM publish_log');
  await query('DELETE FROM publication_handoffs');
  calls = [];
  return logs;
}

before(async () => {
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(new URL(f, dir), 'utf8'));
  globalThis.fetch = (async (url: any, init?: any) => {
    if (!String(url).startsWith(BUFFER_URL)) return nativeFetch(url, init);
    const q = String(JSON.parse(String(init?.body)).query);
    calls.push(q);
    return reply(q);
  }) as typeof fetch;
});
after(async () => {
  globalThis.fetch = nativeFetch;
  await db.close();
});

const publishReq = (ep: string, channels: string[]) => app.request('/app/api/episodes/' + ep + '/publish', { method: 'POST', headers,
  body: JSON.stringify({ confirm: true, mode: 'addToQueue', posts: channels.map((channelId) => ({ channelId, text: 'ทดสอบโพสต์' })) }) });

test('BUFFER_ENABLED=false: zero Buffer requests anywhere, the key and every historical row stay', async (t) => {
  await start(t, '2026-12-10T08:00:00Z', { BUFFER_ENABLED: 'false' });
  const ep = await episode();
  const id = await logRow(ep, 'ig', { service: 'instagram', buffer_post_id: 'old-post', post_status: 'scheduled', checked_at: '3 days ago',
    metrics: JSON.stringify({ views: 1234 }), metrics_updated_at: '2026-12-01T00:00:00Z' });
  await query('INSERT INTO metric_snapshots (publish_log_id, metrics_updated_at, metrics) VALUES ($1,$2,$3)', [id, '2026-12-01T00:00:00Z', JSON.stringify({ views: 1234 })]);

  for (let round = 0; round < 3; round++) assert.equal((await syncPosts(pool) as any).reason, 'disabled');
  assert.equal((await syncPosts(pool, { force: true }) as any).reason, 'disabled');
  const refresh = await (await app.request('/app/api/analytics/refresh', { method: 'POST', headers })).json() as any;
  assert.equal(refresh.skipped, true);
  assert.equal(refresh.buffer_status.state, 'disabled');

  const ch = await get('/app/api/channels?refresh=1');
  assert.equal(ch.enabled, false);
  assert.equal(ch.configured, true, 'the key is still there');
  assert.deepEqual(ch.channels, []);
  assert.match(ch.note, /^ปิดการเชื่อมต่อ Buffer อยู่ \(BUFFER_ENABLED\).*ประวัติการโพสต์และสถิติเดิมยังอยู่ครบ/);

  const res = await publishReq(ep, ['tt']);
  assert.equal(res.status, 503);
  const body: any = await res.json();
  assert.match(body.error, /^ปิดการเชื่อมต่อ Buffer อยู่.*ยังไม่ได้โพสต์$/);
  await assert.rejects(buffer.lookupPosts([['x']], 1).next(), buffer.BufferDisabledError);

  const integ = await get('/app/api/integrations');
  assert.equal(integ.buffer.configured, true);
  assert.equal(integ.buffer.enabled, false);
  assert.equal(integ.buffer.flag, 'off');
  assert.equal(integ.buffer.status.state, 'disabled');

  // history is untouched and still reported
  const a = await get('/app/api/analytics?days=30');
  assert.equal(a.platforms.find((p: any) => p.service === 'instagram').totals.views, 1234);
  assert.equal(a.buffer_enabled, false);
  const row = (await query('SELECT status, post_status, buffer_post_id FROM publish_log WHERE id=$1', [id])).rows[0];
  assert.deepEqual(row, { status: 'sent', post_status: 'scheduled', buffer_post_id: 'old-post' });
  assert.equal((await query('SELECT count(*)::int AS n FROM publish_log')).rows[0].n, 1, 'nothing reserved by the refused publish');

  assert.equal(calls.length, 0, 'not a single Buffer request');
});

test('the flag: unset keeps the earlier behaviour, unknown values count as off, no key means not configured', async (t) => {
  await start(t, '2026-12-10T09:00:00Z');
  assert.equal(buffer.flag(), 'unset');
  assert.equal(buffer.enabled(), true);
  assert.equal(buffer.status().state, 'unchecked');
  for (const [v, f, on] of [['true', 'on', true], ['1', 'on', true], ['off', 'off', false], ['flase', 'invalid', false]] as const) {
    process.env.BUFFER_ENABLED = v;
    assert.equal(buffer.flag(), f, v);
    assert.equal(buffer.enabled(), on, v);
  }
  process.env.BUFFER_ENABLED = 'flase';
  assert.equal(buffer.status().state, 'disabled', 'a typo never starts polling');
  process.env.BUFFER_ENABLED = 'true';
  delete process.env.BUFFER_API_KEY;
  assert.equal(buffer.status().state, 'not_configured');
  assert.equal((await syncPosts(pool) as any).reason, 'disabled');
  const ch = await get('/app/api/channels');
  assert.equal(ch.configured, false);
  assert.equal(ch.note, 'ยังไม่ได้ตั้งค่า BUFFER_API_KEY บนเซิร์ฟเวอร์');
  assert.equal(calls.length, 0);
});

test('no pending posts: a background round makes no request at all', async (t) => {
  await start(t, '2026-12-10T10:00:00Z');
  // only an old hand-off and finished posts: nothing to ask Buffer about
  const old = await episode('40 days');
  await logRow(old, 'ig', { buffer_post_id: 'done-1', post_status: 'sent', external_link: 'https://social.test/done-1', created_at: '40 days ago', checked_at: '1 hour ago' });
  await logRow(old, 'tt', { buffer_post_id: 'gone-1', post_status: 'deleted', checked_at: '30 days ago' });
  let r: any = await syncPosts(pool);
  assert.equal(calls.length, 0, 'no recent clip to reconcile and nothing due');
  assert.equal(r.checked, 0);

  // a recent clip: the reconcile listing runs once per 6 hours, and the rounds in between stay silent
  const ep = await episode();
  t.mock.timers.setTime(Date.parse('2026-12-10T16:00:00Z'));
  await query('UPDATE publish_log SET checked_at = now()'); // PGlite's clock follows the mocked Date
  r = await syncPosts(pool);
  assert.equal(count('posts('), 1, 'one reconcile listing');
  assert.equal(count('post(input'), 0, 'no per-post reads');
  calls = [];
  for (let i = 1; i <= 6; i++) {
    t.mock.timers.setTime(Date.parse('2026-12-10T16:00:00Z') + i * 10 * 60_000);
    r = await syncPosts(pool);
    assert.equal(r.reason, 'nothing_pending');
  }
  assert.equal(calls.length, 0, 'an hour of 10-minute ticks with nothing pending: zero requests');

  // a new scheduled post is followed again
  await logRow(ep, 'ig', { buffer_post_id: 'queued-1', post_status: 'scheduled' });
  r = await syncPosts(pool);
  assert.equal(count('post(input'), 1);
  assert.equal(r.checked, 1);
});

test('deleted posts are never polled again; refused posts are polled every 6 hours, posts that wait for their time twice a day', async (t) => {
  await start(t, '2026-12-10T11:00:00Z');
  const ep = await episode('40 days');
  await logRow(ep, 'a', { buffer_post_id: 'deleted', post_status: 'deleted', checked_at: '7 hours ago' });
  await logRow(ep, 'b', { status: 'failed', buffer_post_id: 'err-recent', post_status: 'error', checked_at: '1 hour ago' });
  await logRow(ep, 'c', { status: 'failed', buffer_post_id: 'err-due', post_status: 'error', checked_at: '7 hours ago' });
  await logRow(ep, 'd', { buffer_post_id: 'far-future', post_status: 'scheduled', checked_at: '11 hours ago', due_at: '2099-01-01T00:00:00Z' });
  await logRow(ep, 'f', { buffer_post_id: 'far-due', post_status: 'scheduled', checked_at: '13 hours ago', due_at: '2099-01-01T00:00:00Z' });
  await logRow(ep, 'e', { buffer_post_id: 'soon', post_status: 'scheduled', checked_at: '30 minutes ago' });
  await syncPosts(pool);
  assert.deepEqual(calls.flatMap((q) => lookups(q).map((x) => x.id)).sort(), ['err-due', 'far-due', 'soon']);
});

test('Free plan without analytics: metrics are asked once a day, live posts are not polled for them', async (t) => {
  await start(t, '2026-12-10T12:00:00Z');
  const ep = await episode('40 days');
  await logRow(ep, 'ig', { buffer_post_id: 'live-1', post_status: 'sent', created_at: '5 days ago', checked_at: '1 day ago' });
  await logRow(ep, 'tt', { buffer_post_id: 'live-2', post_status: 'sent', created_at: '5 days ago', checked_at: '1 day ago' });
  reply = (q) => q.includes('metrics {') ? Response.json({ errors: [{ message: 'Your plan does not include analytics (insights scope)' }] })
    : q.includes('post(input') ? found(q, { status: 'sent' }) : accepting(q);
  let r: any = await syncPosts(pool);
  assert.equal(r.metrics_available, false);
  assert.equal(count('metrics {'), 1, 'the refusal is learned on the first read');
  // the next round, hours later: live posts are final and metrics are not readable, so nothing is asked
  t.mock.timers.setTime(Date.parse('2026-12-10T19:00:00Z'));
  await query("UPDATE publish_log SET checked_at = now() - interval '1 day'");
  calls = [];
  r = await syncPosts(pool);
  assert.equal(calls.length, 0);
  // a day later metrics are tried again
  t.mock.timers.setTime(Date.parse('2026-12-11T12:00:01Z'));
  assert.equal(buffer.metricsAvailable(), true);
});

test('HTTP 429 with Retry-After: no immediate retry, the background waits until the time Buffer gave, then it resumes', async (t) => {
  const logs = await start(t, '2026-12-10T13:00:00Z');
  const ep = await episode();
  await logRow(ep, 'ig', { buffer_post_id: 'q-1', post_status: 'scheduled' });
  await buffer.organization();
  reply = (q) => (/posts?\(/.test(q) ? new Response('{"errors":[{"message":"Too many requests"}]}', { status: 429, headers: { 'retry-after': '120' } }) : accepting(q));
  let r: any = await syncPosts(pool);
  assert.equal(count('post(input'), 1, 'a 429 is not retried, even on a read that allows two tries');
  assert.equal(count('posts('), 0, 'the round stops: the listing is not sent');
  assert.equal(r.buffer_status.state, 'rate_limited');
  assert.equal(r.buffer_status.next_check_at, '2026-12-10T13:02:00.000Z');
  assert.equal(logs.error.mock.callCount(), 1);

  calls = [];
  t.mock.timers.setTime(Date.parse('2026-12-10T13:01:00Z'));
  assert.equal((await syncPosts(pool) as any).reason, 'quota');
  assert.equal(calls.length, 0, 'the background sends nothing while waiting');
  // what the owner starts is sent, once each: a refused request costs nothing, and the quota may have been topped up
  await syncPosts(pool, { force: true });
  assert.equal(calls.length, 1);
  const res = await publishReq(ep, ['tt']);
  assert.equal(res.status, 502);
  assert.match((await res.json() as any).error, /^Buffer จำกัดจำนวนคำขออยู่ ลองใหม่หลัง .* · ยังไม่ได้โพสต์$/);
  assert.equal(count('createPost('), 0);
  assert.equal(logs.error.mock.callCount(), 1, 'one line per wait');
  assert.equal((await get('/app/api/integrations')).buffer.status.state, 'rate_limited');

  reply = accepting;
  t.mock.timers.setTime(Date.parse('2026-12-10T13:03:00Z')); // two minutes after the last refusal
  r = await syncPosts(pool);
  assert.equal(r.checked, 1);
  assert.equal(r.buffer_status.state, 'connected');
});

test('Retry-After as an HTTP-date, rate-limit reset formats and RATE_LIMIT_EXCEEDED in the body', async (t) => {
  await start(t, '2026-12-10T14:00:00Z');
  const now = Date.now();
  assert.equal(buffer.parseRetryAfter('Thu, 10 Dec 2026 14:05:00 GMT', now), Date.parse('2026-12-10T14:05:00Z'));
  assert.equal(buffer.parseRetryAfter('30', now), now + 30_000);
  assert.equal(buffer.parseRetryAfter('soon', now), null);
  assert.equal(buffer.parseReset(String(Date.parse('2026-12-10T15:00:00Z') / 1000), now), Date.parse('2026-12-10T15:00:00Z'));
  assert.equal(buffer.parseReset(String(Date.parse('2026-12-10T15:00:00Z')), now), Date.parse('2026-12-10T15:00:00Z'));
  assert.equal(buffer.parseReset('900', now), now + 900_000);
  assert.equal(buffer.parseReset('2026-12-10T15:00:00Z', now), Date.parse('2026-12-10T15:00:00Z'));

  reply = () => Response.json({ errors: [{ message: 'rate limited', extensions: { code: 'RATE_LIMIT_EXCEEDED' } }] }, { headers: { 'x-ratelimit-reset': '600' } });
  await assert.rejects(buffer.channels(true), (e: unknown) => e instanceof buffer.BufferRateLimitError && e.retryAt === '2026-12-10T14:10:00.000Z');
  assert.equal(calls.length, 1, 'the organization lookup only: the channel list was never sent');
  assert.equal(buffer.status().state, 'rate_limited');
});

test('rate-limit headers: the background keeps a reserve for publishing; an empty quota stops only the background', async (t) => {
  await start(t, '2026-12-10T15:00:00Z');
  const ep = await episode();
  await logRow(ep, 'ig', { buffer_post_id: 'q-1', post_status: 'scheduled' });
  await logRow(ep, 'tt', { buffer_post_id: 'q-2', post_status: 'scheduled' });
  const reset = String(Date.parse('2026-12-10T15:30:00Z') / 1000);
  let remaining = 22;
  reply = (q) => { const r = accepting(q); const h = new Headers(r.headers); h.set('x-ratelimit-limit', '100'); h.set('x-ratelimit-remaining', String(--remaining)); h.set('x-ratelimit-reset', reset);
    return new Response(r.body, { status: r.status, headers: h }); };
  const r: any = await syncPosts(pool);
  // the lookup of both posts (21), organization (20 -> a fifth is left, the share for publishing): the listing waits for the reset
  assert.equal(count('post(input'), 1);
  assert.equal(count('posts('), 0);
  assert.deepEqual(r.buffer_status.quota.windows, [{ window: null, limit: 100, remaining: 20, reset_at: '2026-12-10T15:30:00.000Z' }]);
  assert.deepEqual(r.buffer_status.background_wait, { until: '2026-12-10T15:30:00.000Z', why: 'reserve', window: null });
  assert.equal(r.buffer_status.state, 'connected', 'a low quota is not an error');
  calls = [];
  assert.equal((await syncPosts(pool) as any).reason, 'quota');
  assert.equal(calls.length, 0);
  // the owner can still publish inside the reserve
  const res = await publishReq(ep, ['tt']);
  assert.equal(res.status, 200);
  assert.equal(count('createPost('), 0, 'tt already has a live row: skipped, not resent');
  // an exhausted quota is shown, but the owner's next request is still sent: Buffer decides
  remaining = 1;
  await buffer.channels(true);
  assert.equal(buffer.status().state, 'rate_limited');
  assert.equal(buffer.backgroundWait()?.why, 'refused');
  calls = [];
  await buffer.channels(true);
  assert.equal(calls.length, 1);
  // a reserve the owner set is used as it is
  remaining = 6;
  process.env.BUFFER_QUOTA_RESERVE = '5';
  await buffer.channels(true);
  assert.equal(buffer.backgroundWait()?.why, 'reserve');
  process.env.BUFFER_QUOTA_RESERVE = '4';
  assert.equal(buffer.backgroundWait(), null);
  delete process.env.BUFFER_QUOTA_RESERVE;
  assert.equal(buffer.backgroundWait()?.why, 'reserve');
  t.mock.timers.setTime(Date.parse('2026-12-10T15:30:01Z'));
  assert.equal(buffer.backgroundWait(), null, 'free again after the reset');
  assert.equal(buffer.status().state, 'connected');
});

test('the background daily budget caps requests per rolling 24 hours', async (t) => {
  await start(t, '2026-12-10T16:00:00Z', { BUFFER_SYNC_DAILY_BUDGET: '2' });
  const ep = await episode('40 days');
  for (let i = 0; i < 60; i++) await logRow(ep, 'ch' + i, { buffer_post_id: 'b-' + i, post_status: 'scheduled' });
  let r: any = await syncPosts(pool);
  assert.equal(calls.length, 2, 'stops at the budget');
  assert.equal(r.checked, 50);
  assert.equal(r.buffer_status.background_requests_24h, 2);
  assert.deepEqual(r.buffer_status.background_wait, { until: '2026-12-11T16:00:00.000Z', why: 'budget', window: null });
  calls = [];
  t.mock.timers.setTime(Date.parse('2026-12-11T15:00:00Z'));
  assert.equal((await syncPosts(pool) as any).reason, 'quota');
  assert.equal(calls.length, 0);
  // the owner's manual refresh is not part of the background budget
  r = await syncPosts(pool, { force: true });
  assert.ok(r.checked > 0);
  calls = [];
  t.mock.timers.setTime(Date.parse('2026-12-11T16:00:01Z'));
  await query("UPDATE publish_log SET checked_at = now() - interval '1 day'"); // live now: due for their daily metrics read
  r = await syncPosts(pool);
  assert.equal(calls.length, 2, 'a day later the background resumes, within the budget again');
});

test('a publish whose answer never came back stays pending: no resend, the rest wait, reconcile attaches the post', async (t) => {
  const logs = await start(t, '2026-12-10T17:00:00Z');
  const ep = await episode();
  reply = (q) => { if (q.includes('createPost(')) throw new TypeError('fetch failed'); return accepting(q); };
  const res = await publishReq(ep, ['ig', 'tt']);
  const body: any = await res.json();
  assert.equal(body.ok, false);
  assert.deepEqual(body.results.map((x: any) => x.status), ['uncertain', 'not_sent']);
  assert.match(body.results[0].error, /^Buffer ไม่ตอบกลับ — ยังไม่รู้ว่าโพสต์แล้วหรือยัง/);
  assert.equal(count('createPost('), 1, 'exactly one request, the second channel was not sent');
  assert.equal(body.moved_to_used, false);
  let rows = (await query('SELECT channel_id, status, buffer_post_id FROM publish_log WHERE episode_id=$1 ORDER BY id', [ep])).rows;
  assert.deepEqual(rows, [{ channel_id: 'ig', status: 'pending', buffer_post_id: null }]);
  assert.ok(logs.error.mock.calls.some((c) => /outcome unknown/.test(String(c.arguments[0]))));

  // the owner presses publish again: the pending row blocks Instagram, TikTok goes out once
  reply = accepting;
  const again: any = await (await publishReq(ep, ['ig', 'tt'])).json();
  assert.deepEqual(again.results.map((x: any) => x.status), ['skipped', 'sent']);
  assert.equal(count('createPost('), 2, 'Instagram was never resent');

  // Buffer did create the Instagram post: the next reconcile records it on the pending row, by reading only
  posts = [{ id: 'ig-post', status: 'scheduled', channelId: 'ig', createdAt: '2026-12-10T17:00:00Z', text: 'ทดสอบโพสต์',
    assets: [{ source: 'https://media.cloudbath.co/' + ep + '.mp4' }] }];
  await syncPosts(pool, { force: true });
  rows = (await query("SELECT status, buffer_post_id, error FROM publish_log WHERE episode_id=$1 AND channel_id='ig'", [ep])).rows;
  assert.deepEqual(rows, [{ status: 'sent', buffer_post_id: 'ig-post', error: null }]);
  assert.equal(count('createPost('), 2);
});

test('HTTP 5xx on createPost is also an unknown outcome; a refusal by Buffer is a plain failure that may be retried', async (t) => {
  await start(t, '2026-12-10T18:00:00Z');
  const ep = await episode();
  reply = (q) => (q.includes('createPost(') ? new Response('upstream error', { status: 502 }) : accepting(q));
  let body: any = await (await publishReq(ep, ['ig'])).json();
  assert.equal(body.results[0].status, 'uncertain');
  assert.equal(count('createPost('), 1, 'a 5xx is never retried for createPost');
  const ep2 = await episode();
  reply = (q) => (q.includes('createPost(') ? ok({ createPost: { message: 'Video is too long for this channel' } }) : accepting(q));
  body = await (await publishReq(ep2, ['ig'])).json();
  assert.equal(body.results[0].status, 'failed');
  assert.equal((await query('SELECT status FROM publish_log WHERE episode_id=$1', [ep2])).rows[0].status, 'failed');
});

test('the UI names every Buffer state in Thai', () => {
  const html = readFileSync(new URL('./ui.html', import.meta.url), 'utf8');
  const fmtD = (d: string) => new Date(d).toLocaleString('th-TH', { day: 'numeric', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' });
  const fmtN = (v: number) => String(v);
  const src = html.slice(html.indexOf('const BUFFER_CHIP'), html.indexOf('function h(tag'));
  const { bufferNote, bufferChip, bufferQuota } = new Function('fmtD', 'fmtN', src + 'return { bufferNote, bufferChip, bufferQuota };')(fmtD, fmtN);
  const chips = Object.fromEntries(['disabled', 'not_configured', 'unchecked', 'connected', 'auth_expired', 'permission_denied', 'rate_limited']
    .map((state) => [state, bufferChip({ state })[1]]));
  assert.deepEqual(chips, { disabled: 'ปิดใช้งาน', not_configured: 'ยังไม่ได้ตั้งค่า', unchecked: 'ตั้งค่าแล้ว · ยังไม่ได้ตรวจสอบ', connected: 'เชื่อมแล้ว',
    auth_expired: 'Key หมดอายุ', permission_denied: 'ไม่มีสิทธิ์', rate_limited: 'ให้รอสักครู่' });
  assert.match(bufferNote({ state: 'disabled' }), /^ปิดการเชื่อมต่อ Buffer อยู่ .*ประวัติการโพสต์และสถิติเดิมยังอยู่ครบ$/);
  assert.match(bufferNote({ state: 'permission_denied', http: 403, since: '2026-12-04T06:28:52Z' }), /^Buffer ไม่อนุญาตให้ API key นี้ \(HTTP 403\)/);
  assert.equal(bufferNote({ state: 'rate_limited', next_check_at: '2026-12-10T13:02:00Z' }),
    'Buffer จำกัดจำนวนคำขออยู่ — ลองใหม่ได้หลัง ' + fmtD('2026-12-10T13:02:00Z') + ' · ไม่มีโพสต์ซ้ำ');
  assert.equal(bufferNote({ state: 'connected' }), '');
  assert.equal(bufferQuota({ state: 'connected', enabled: true, quota: { seen_at: '2026-12-10T13:02:00Z', credits: 0, windows: [{ window: null, remaining: 9, limit: 100, reset_at: '2026-12-10T14:00:00Z' }] },
    background_wait: null, background_requests_24h: 3, background_budget_24h: 60 }),
    'โควตาคำขอของ Buffer: เหลือ 9/100 (ณ ' + fmtD('2026-12-10T13:02:00Z') + ') · ซิงก์เบื้องหลังใช้ 3/60 คำขอใน 24 ชม.');
  assert.equal(bufferQuota({ state: 'unchecked', enabled: true, quota: null, background_wait: null, background_requests_24h: 0, background_budget_24h: 60 }),
    'ซิงก์เบื้องหลังใช้ 0/60 คำขอใน 24 ชม.');
  assert.equal(bufferQuota({ state: 'disabled', enabled: false }), '');
  assert.match(html, /disabled:C\.enabled===false,on:\{click:review\}/, 'the publish dialog cannot be submitted while Buffer is off');
});
