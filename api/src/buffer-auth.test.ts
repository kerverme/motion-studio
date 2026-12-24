// A revoked or expired Buffer API key (HTTP 401/403): the background sync backs off instead of hammering Buffer,
// never rewrites what it knows about posts, and publishing stays fail-closed. Buffer is a mocked fetch only.
import { test, before, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { Hono } from 'hono';
import type pg from 'pg';

Object.assign(process.env, { BUFFER_API_KEY: 'mock-buffer', MOTION_UI_PASSWORD: 'test-password' });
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

// Every Buffer request is answered by `reply`; `calls` records each GraphQL query in order.
type Reply = (q: string) => Response;
const ok = (data: unknown) => Response.json({ data });
const rejected = (status: number) => new Response('{"error":"unauthorized"}', { status });
// A lookup asks about many posts in one request, under the aliases p0, p1, …
const lookups = (q: string) => [...q.matchAll(/(\w+): post\(input: \{id: "([^"]+)"\}\)/g)].map((m) => ({ alias: m[1], id: m[2] }));
const found = (q: string, post: object | null) => ok(Object.fromEntries(lookups(q).map(({ alias, id }) => [alias, post && { id, ...post }])));
const accepting: Reply = (q) =>
  q.includes('organizations') ? ok({ account: { organizations: [{ id: 'org', name: 'Test' }] } })
  : q.includes('channels(') ? ok({ channels: [{ id: 'ig', name: 'Test IG', service: 'instagram' }] })
  : q.includes('posts(') ? ok({ posts: { edges: [] } })
  : q.includes('post(input') ? found(q, { status: 'sent', sentAt: '2026-12-01T00:00:00Z', metrics: [] })
  : ok({ createPost: { post: { id: 'new-post', status: 'scheduled' } } });
let reply: Reply = accepting;
let calls: string[] = [];
const nativeFetch = globalThis.fetch;

const OLD_CHECK = '2026-12-01T00:00:00.000Z';
let seq = 100;
async function episode() {
  const id = `20000000-0000-0000-0000-${String(seq++).padStart(12, '0')}`;
  await query("INSERT INTO episodes(id,number,topic,title_th,ui_status) VALUES ($1,$2,'ทดสอบ Buffer','ทดสอบ Buffer','ready')", [id, seq]);
  await query('INSERT INTO publication_handoffs(episode_id,folder_id,files) VALUES($1,$2,$3)',
    [id, 'folder', JSON.stringify([{ name: 'clip.mp4', url: 'https://media.cloudbath.co/' + id + '.mp4' }])]);
  return id;
}
// Posts already sent to Buffer and still being followed (scheduled), last checked at OLD_CHECK.
async function followedPosts(n: number) {
  const ep = await episode();
  for (let i = 0; i < n; i++) {
    await query(`INSERT INTO publish_log(episode_id,channel_id,mode,status,buffer_post_id,post_status,checked_at)
      VALUES ($1,$2,'addToQueue','sent',$3,'scheduled',$4)`, [ep, 'ch-' + i, ep + '-post-' + i, OLD_CHECK]);
  }
  return ep;
}
const rowsOf = async (ep: string) =>
  (await query('SELECT post_status, checked_at FROM publish_log WHERE episode_id=$1 ORDER BY id', [ep])).rows
    .map((r) => ({ post_status: r.post_status, checked_at: new Date(r.checked_at).toISOString() }));

// Start each test from a known clock with the breaker closed (any accepted call closes it).
async function start(t: TestContext, at: string) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at) });
  // Publishing looks at its new posts 5 seconds later. That look is left out here: it would run inside a later test.
  const wait = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((f: () => void, ms?: number, ...args: []) => (ms === 5000 ? 0 : wait(f, ms, ...args))) as typeof setTimeout);
  const logs = { error: t.mock.method(console, 'error', () => {}), log: t.mock.method(console, 'log', () => {}) };
  reply = accepting;
  buffer.resetForTests();
  resetSyncForTests();
  await query('DELETE FROM publish_log'); // rows from earlier tests must not be picked up by this test's rounds
  calls = [];
  logs.error.mock.resetCalls();
  logs.log.mock.resetCalls();
  return logs;
}
const MIN = 60_000;
const status = () => buffer.status() as any;
const authPart = (st: any) => ({ state: st.state, http: st.http, since: st.since, next_check_at: st.next_check_at });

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

test('a 401 during the per-post round stops at the first rejected call and leaves checked_at and post status alone', async (t) => {
  const logs = await start(t, '2026-12-04T06:20:00Z');
  const ep = await followedPosts(3);
  // the listing calls still work; the per-post reads are refused
  reply = (q) => (q.includes('post(input') ? rejected(401) : accepting(q));
  const r: any = await syncPosts(pool);
  assert.equal(calls.filter((q) => q.includes('post(input')).length, 1, 'stops after the first rejected post read');
  assert.equal(r.checked, 0);
  assert.equal(r.failed, 0, 'a rejected key is not a per-post failure');
  assert.deepEqual(await rowsOf(ep), Array(3).fill({ post_status: 'scheduled', checked_at: OLD_CHECK }), 'no checked_at refresh, never "deleted"');
  assert.deepEqual(authPart(r.buffer_status), { state: 'auth_expired', http: 401, since: '2026-12-04T06:20:00.000Z', next_check_at: '2026-12-04T06:30:00.000Z' });
  assert.equal(logs.error.mock.callCount(), 1, 'one line when the breaker opens');
  assert.match(String(logs.error.mock.calls[0].arguments[0]), /HTTP 401.*next attempt 2026-12-04T06:30:00\.000Z/);
});

test('backoff skips the ticks inside the wait, then doubles from 10 minutes up to 6 hours', async (t) => {
  const logs = await start(t, '2026-12-04T07:00:00Z');
  const ep = await followedPosts(2);
  reply = () => rejected(401);
  let now = Date.parse('2026-12-04T07:00:00Z');
  await syncPosts(pool);
  assert.ok(calls.length >= 1 && calls.length <= 2, 'the first round makes at most the two listing calls');
  assert.equal(calls.filter((q) => q.includes('post(input')).length, 0, 'the per-post round is skipped');
  const waits: number[] = [];
  for (let round = 0; round < 8; round++) {
    const next = Date.parse(status().next_check_at);
    waits.push((next - now) / MIN);
    // ticks before the planned time do nothing at all
    calls = [];
    for (const early of [10 * MIN, 5 * MIN, 2 * MIN]) {
      if (next - early <= now) continue;
      t.mock.timers.setTime(next - early);
      const skipped: any = await syncPosts(pool);
      assert.equal(skipped.skipped, true);
    }
    assert.equal(calls.length, 0, 'no Buffer request while backing off');
    // the tick at (or a few seconds before) the planned time probes once more
    now = next - 5_000;
    t.mock.timers.setTime(now);
    await syncPosts(pool);
    assert.ok(calls.length >= 1 && calls.length <= 2, 'one probe: at most the two listing calls');
    assert.equal(calls.filter((q) => q.includes('post(input')).length, 0);
  }
  assert.deepEqual(waits, [10, 20, 40, 80, 160, 320, 360, 360]);
  assert.equal(status().since, '2026-12-04T07:00:00.000Z', 'since stays at the first rejection');
  assert.deepEqual(await rowsOf(ep), Array(2).fill({ post_status: 'scheduled', checked_at: OLD_CHECK }));
  assert.equal(logs.error.mock.callCount(), 1, 'failed probes are not logged again');
});

test('a manual refresh still tries once while backing off, without moving the schedule', async (t) => {
  await start(t, '2026-12-05T08:00:00Z');
  const ep = await followedPosts(1);
  reply = () => rejected(403);
  await syncPosts(pool);
  const planned = status().next_check_at;
  t.mock.timers.setTime(Date.parse('2026-12-05T08:03:00Z'));
  calls = [];
  const r: any = await syncPosts(pool, { force: true });
  assert.ok(calls.length >= 1 && calls.length <= 2);
  assert.equal(r.buffer_status.state, 'permission_denied');
  assert.equal(r.buffer_status.http, 403);
  assert.equal(status().next_check_at, planned);
  assert.deepEqual(await rowsOf(ep), [{ post_status: 'scheduled', checked_at: OLD_CHECK }]);
});

test('an accepted call closes the breaker, logs the recovery once and the next round syncs normally', async (t) => {
  const logs = await start(t, '2026-12-06T09:00:00Z');
  const ep = await followedPosts(2);
  reply = () => rejected(401);
  await syncPosts(pool);
  assert.equal(status().state, 'auth_expired');
  t.mock.timers.setTime(Date.parse(status().next_check_at));
  reply = accepting;
  calls = [];
  const r: any = await syncPosts(pool);
  assert.equal(r.buffer_status.state, 'connected');
  assert.equal(r.buffer_status.http, undefined);
  assert.equal(r.checked, 2);
  assert.equal(calls.filter((q) => q.includes('post(input')).length, 1, 'one request for both');
  assert.ok((await rowsOf(ep)).every((x) => x.post_status === 'sent' && x.checked_at !== OLD_CHECK));
  assert.equal(logs.log.mock.callCount(), 1);
  assert.match(String(logs.log.mock.calls[0].arguments[0]), /accepted the API key again/);
  // the next rejection starts the backoff from 10 minutes again
  reply = () => rejected(401);
  await syncPosts(pool, { force: true });
  assert.equal(Date.parse(status().next_check_at) - Date.now(), 10 * MIN);
});

test('a 401 or 403 is never read as a deleted post; only an accepted empty answer is', async (t) => {
  await start(t, '2026-12-07T10:00:00Z');
  for (const code of [401, 403]) {
    reply = () => rejected(code);
    calls = [];
    await assert.rejects(buffer.lookupPosts([['gone']], 5).next(), (e: unknown) => e instanceof buffer.BufferAuthError && e.status === code);
    assert.equal(calls.length, 1, 'no second attempt without metrics');
  }
  const ep = await followedPosts(1);
  t.mock.timers.setTime(Date.parse('2026-12-08T10:00:00Z'));
  reply = (q) => (q.includes('post(input') ? rejected(403) : accepting(q));
  await syncPosts(pool, { force: true });
  assert.deepEqual(await rowsOf(ep), [{ post_status: 'scheduled', checked_at: OLD_CHECK }]);
  reply = (q) => (q.includes('post(input') ? found(q, null) : accepting(q));
  await syncPosts(pool, { force: true });
  assert.equal((await rowsOf(ep))[0].post_status, 'deleted');
});

test('publishing stays fail-closed: a rejected key is never resent, and the owner sees the Thai fix', async (t) => {
  await start(t, '2026-12-09T11:00:00Z');
  const ep = await episode();
  const publish = () => app.request('/app/api/episodes/' + ep + '/publish', { method: 'POST', headers,
    body: JSON.stringify({ confirm: true, mode: 'addToQueue', posts: [{ channelId: 'ig', text: 'ทดสอบโพสต์' }] }) });
  const creates = () => calls.filter((q) => q.includes('createPost(')).length;

  // the key is revoked between the duplicate check and the post itself
  reply = (q) => (q.includes('createPost(') ? rejected(401) : accepting(q));
  const res = await publish();
  assert.equal(res.status, 200);
  const body: any = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.results[0].status, 'failed');
  assert.equal(creates(), 1, 'sent exactly once, no automatic resend');
  const log = (await query('SELECT status FROM publish_log WHERE episode_id=$1', [ep])).rows;
  assert.deepEqual(log.map((r) => r.status), ['failed']);

  // with the key rejected up front nothing reaches createPost and nothing is reserved
  reply = () => rejected(401);
  const again = await publish();
  assert.equal(again.status, 502);
  const err: any = await again.json();
  assert.match(err.error, /^Buffer ไม่รับ API key \(HTTP 401\).*BUFFER_API_KEY.*ยังไม่ได้โพสต์/);
  assert.equal(err.buffer_status.state, 'auth_expired');
  assert.equal(creates(), 1);
  assert.equal((await query('SELECT count(*)::int AS n FROM publish_log WHERE episode_id=$1', [ep])).rows[0].n, 1);

  // the badge reads the same status instead of "connected"
  const integ: any = await (await app.request('/app/api/integrations', { headers })).json();
  assert.equal(integ.buffer.configured, true);
  assert.deepEqual(authPart(integ.buffer.status), { state: 'auth_expired', http: 401, since: '2026-12-09T11:00:00.000Z', next_check_at: '2026-12-09T11:10:00.000Z' });
  const ch: any = await (await app.request('/app/api/channels?refresh=1', { headers })).json();
  assert.equal(ch.buffer_status.state, 'auth_expired');
});

test('the UI shows the rejected key in Thai in place of "connected" and in the publish dialog', () => {
  const html = readFileSync(new URL('./ui.html', import.meta.url), 'utf8');
  const fmtD = (d: string) => new Date(d).toLocaleString('th-TH', { day: 'numeric', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' });
  const src = html.slice(html.indexOf('const BUFFER_CHIP'), html.indexOf('function h(tag'));
  const { bufferNote, bufferChip, bufferUrgent } = new Function('fmtD', src + 'return { bufferNote, bufferChip, bufferUrgent };')(fmtD);
  const st = { state: 'auth_expired', http: 401, since: '2026-12-04T06:28:52Z', next_check_at: '2026-12-04T06:38:52Z' };
  assert.equal(bufferNote(st), 'Buffer ไม่รับ API key (HTTP 401) ตั้งแต่ ' + fmtD('2026-12-04T06:28:52Z')
    + ' — key หมดอายุหรือถูกยกเลิก สร้าง key ใหม่ใน Buffer แล้วเปลี่ยน BUFFER_API_KEY ของ motion-api ใน Railway · ยังไม่มีการโพสต์ซ้ำ');
  assert.deepEqual(bufferChip(st), ['bad', 'Key หมดอายุ']);
  assert.equal(bufferUrgent(st), true);
  assert.equal(bufferNote({ state: 'connected' }), '');
  assert.match(html, /keyNote \? h\('div',\{class:urgent\?'bad':'sub',role:urgent\?'alert':null\},keyNote\)/);
  assert.match(html, /const note = keyNote \|\|/);
});
