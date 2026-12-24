// What becomes of a post when Buffer or the platform does not play along: answers that never come or say nothing, posts
// retried inside Buffer, links and numbers that come late. Nothing is posted twice, nothing is concluded from silence,
// and a hiccup costs neither the status of a post for hours nor the quota.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DAY, HOUR, MIN, app, askedIds, buffer, count, episode, headers, later, lookups, pool, post, publish, query, rowOf, server, start, status, syncPosts, useUp } from '../tests/buffer-stand-in.js';
import type { TestContext } from 'node:test';

const down = () => new Response('upstream error', { status: 502 });
const rowsOf = async (ep: string) => (await query('SELECT channel_id, status, post_status, buffer_post_id, error FROM publish_log WHERE episode_id=$1 ORDER BY id', [ep])).rows;
const tick = async (t: TestContext, n = 1) => { let r: any; for (let i = 0; i < n; i++) { later(t, 10 * MIN); r = await syncPosts(pool); } return r; };
const withNumbers = async () => (await query('SELECT count(*)::int AS n FROM publish_log WHERE metrics IS NOT NULL')).rows[0].n;
// the platform refused this post after Buffer had accepted it; TikTok videos are re-hosted, so a listing does not show our file
const refusedPost = (id: string, ep: string) => post(id, { status: 'error', error: 'video refused', channelId: 'tt', source: 'https://hosted.test/' + id + '.mp4',
  row: { episode_id: ep, channel_id: 'tt', service: 'tiktok', status: 'failed', error: 'video refused', post_error: 'video refused', created_at: 2 * HOUR, checked_at: 20 * MIN } });

test('a refused post that was retried inside Buffer: publishing the clip again does not double it', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  const ep = await episode();
  await refusedPost('retried', ep);
  Object.assign(server.posts.get('retried')!, { status: 'sent', error: undefined }); // "Share now" inside Buffer
  const { body } = await publish(ep, ['tt', 'ig']);
  assert.deepEqual(body.results.map((x: any) => x.status), ['skipped', 'sent']);
  assert.equal(count('createPost('), 1, 'only Instagram');
  assert.deepEqual((await rowsOf(ep))[0], { channel_id: 'tt', status: 'sent', post_status: 'sent', buffer_post_id: 'retried', error: null });
  assert.equal((await rowOf('retried')).external_link, 'https://social.test/retried');

  // still refused: publishing it again is what the owner wants
  const other = await episode();
  await refusedPost('refused', other);
  assert.deepEqual((await publish(other, ['tt'])).body.results.map((x: any) => x.status), ['sent']);

  // Buffer does not say what became of the first one: nothing is posted
  const third = await episode();
  await refusedPost('unknown', third);
  server.queries = [];
  server.before = (q) => (q.includes('post(input') ? down() : null);
  const res = await publish(third, ['tt', 'ig']);
  assert.equal(res.status, 502);
  assert.match(res.body.error, /ยังไม่ได้โพสต์/);
  assert.equal(count('createPost('), 0);
  assert.equal((await rowsOf(third)).length, 1, 'nothing reserved');
  // a post Buffer no longer shows cannot be out again: that does not keep the clip from being published
  server.before = null;
  server.denied = new Set(['unknown']);
  assert.deepEqual((await publish(third, ['tt'])).body.results.map((x: any) => x.status), ['sent']);
});

test('a refused post that was retried inside Buffer: a manual refresh and the listing both notice', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  const ep = await episode(), other = await episode();
  await refusedPost('one', ep);
  Object.assign(server.posts.get('one')!, { status: 'sent', error: undefined });
  await syncPosts(pool, { force: true });
  assert.deepEqual((await rowsOf(ep))[0], { channel_id: 'tt', status: 'sent', post_status: 'sent', buffer_post_id: 'one', error: null });
  assert.equal((await rowOf('one')).external_link, 'https://social.test/one');
  // the background finds it in its listing, hours before the post itself is due for a look
  await refusedPost('two', other);
  Object.assign(server.posts.get('two')!, { status: 'scheduled', error: undefined });
  later(t, 6 * HOUR);
  await query("UPDATE publish_log SET checked_at=now() WHERE buffer_post_id='two'");
  await syncPosts(pool);
  assert.deepEqual((await rowsOf(other))[0], { channel_id: 'tt', status: 'sent', post_status: 'scheduled', buffer_post_id: 'two', error: null });
});

test('a lost publish is found in Buffer whatever the age of the clip, and the clip counts as used', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  const ep = await episode('40 days');
  let made = 0;
  server.before = (q) => { if (!q.includes('createPost(') || made++) return null; server.resolve(q); throw new TypeError('fetch failed'); };
  const { body } = await publish(ep, ['ig', 'fb']);
  assert.deepEqual(body.results.map((x: any) => x.status), ['uncertain', 'not_sent']);
  const uiStatus = async () => (await query('SELECT ui_status FROM episodes WHERE id=$1', [ep])).rows[0].ui_status;
  assert.equal(await uiStatus(), 'ready');
  await tick(t, 4);
  assert.deepEqual(await rowsOf(ep), [{ channel_id: 'ig', status: 'sent', post_status: 'scheduled', buffer_post_id: 'made-1', error: null }]);
  assert.equal(await uiStatus(), 'used');
  assert.equal(count('createPost('), 1);
});

test('a listing that finds the new post before the answer is lost wins over "not sent"', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  for (const answer of [() => { throw new TypeError('fetch failed'); }, () => Response.json({ data: { createPost: { message: 'This post already exists' } } })]) {
    const ep = await episode();
    server.before = async (q) => {
      if (!q.includes('createPost(')) return null;
      server.resolve(q);                      // Buffer makes the post,
      await syncPosts(pool, { force: true }); // a refresh in another tab finds it,
      return answer();                        // and only then this request ends without a post
    };
    const { body } = await publish(ep, ['ig']);
    const [row] = await rowsOf(ep);
    assert.deepEqual(row, { channel_id: 'ig', status: 'sent', post_status: 'scheduled', buffer_post_id: 'made-' + server.made, error: null });
    assert.deepEqual(body.results.map((x: any) => [x.status, x.buffer_post_id]), [['sent', row.buffer_post_id]]);
    assert.equal(body.moved_to_used, true);
  }
});

test('only a clear "no" from Buffer means that nothing was posted', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  const send = async (answer: () => Response) => {
    const ep = await episode();
    server.queries = [];
    server.before = (q) => (q.includes('createPost(') ? answer() : null);
    const { body } = await publish(ep, ['ig', 'fb']);
    server.before = null;
    return { said: body.results.map((x: any) => x.status).join(' '), row: (await rowsOf(ep))[0].status, sent: count('createPost(') };
  };
  const errors = (list: unknown, status = 200) => () => Response.json({ data: null, errors: list }, { status });
  for (const [name, answer] of Object.entries({
    'an internal error': errors([{ message: 'Internal server error' }]),
    'the documented code for one': errors([{ message: 'Something failed', extensions: { code: 'UNEXPECTED' } }]),
    'a field of the new post failed': errors([{ message: 'Cannot return null for non-nullable field Post.status.', path: ['createPost', 'post', 'status'] }]),
    'a field Buffer does not let us read': errors([{ message: 'Not authorized', path: ['createPost', 'post', 'dueAt'], extensions: { code: 'FORBIDDEN' } }]),
    'words nobody knows': errors([{ message: 'Oops' }]),
    'errors that are not a list': errors({ message: 'Internal server error' }),
    'no data': () => Response.json({ data: null }),
    'an empty object': () => Response.json({}),
    'a result of an unknown kind': () => Response.json({ data: { createPost: {} } }),
    'HTTP 408': () => new Response('Request Timeout', { status: 408 }),
    'HTTP 200 without JSON': () => new Response('<html>'),
  })) assert.deepEqual(await send(answer), { said: 'uncertain not_sent', row: 'pending', sent: 1 }, name);
  for (const [name, answer] of Object.entries({
    'the refusal Buffer documents': () => Response.json({ data: { createPost: { message: 'Video is too long for this channel' } } }),
    'not allowed': errors([{ message: 'Account is not allowed to perform this action', path: ['createPost'] }]),
    'a code that says no': errors([{ message: 'Nope', extensions: { code: 'NOT_FOUND' } }]),
    'HTTP 400': errors([{ message: 'Syntax Error: Expected Name' }], 400),
    'HTTP 413': () => new Response('Payload Too Large', { status: 413 }),
  })) assert.deepEqual(await send(answer), { said: 'failed failed', row: 'failed', sent: 2 }, name);
});

test('a post Buffer accepted is never written down as failed, even when the database is away at that moment', async (t) => {
  const logs = await start(t, '2026-12-10T08:00:00Z');
  let away = 0;
  t.mock.method(pool, 'query', (async (sql: string, args: any[]) => {
    if (away > 0 && /^\s*UPDATE publish_log/.test(sql)) { away--; throw new Error('Connection terminated unexpectedly'); }
    return query(sql, args);
  }) as any);
  const send = async (failures: number) => {
    const ep = await episode();
    server.before = (q) => { if (q.includes('createPost(')) away = failures; return null; };
    const { body } = await publish(ep, ['ig']);
    away = 0;
    server.before = null;
    return { ep, body };
  };
  const short = await send(1);
  assert.deepEqual(short.body.results.map((x: any) => x.status), ['sent']);
  assert.equal((await rowsOf(short.ep))[0].status, 'sent', 'the second try writes it');
  const long = await send(10);
  assert.deepEqual(long.body.results.map((x: any) => x.status), ['sent'], 'the owner is told what Buffer said');
  assert.equal((await rowsOf(long.ep))[0].status, 'pending', 'the channel stays taken');
  assert.ok(logs.error.mock.calls.some((c) => (c.arguments as unknown[]).includes('made-2')), 'the log names the post');
  assert.deepEqual((await publish(long.ep, ['ig'])).body.results.map((x: any) => x.status), ['skipped']);
  await syncPosts(pool, { force: true });
  assert.deepEqual(await rowsOf(long.ep), [{ channel_id: 'ig', status: 'sent', post_status: 'scheduled', buffer_post_id: 'made-2', error: null }]);
  assert.equal(count('createPost('), 2);
});

test('a database that fails while publishing: nothing is sent that cannot be reserved, and the owner still gets every result', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  let away: RegExp | null = null;
  t.mock.method(pool, 'query', (async (sql: string, args: any[]) => {
    if (away?.test(sql)) throw new Error('Connection terminated unexpectedly');
    return query(sql, args);
  }) as any);
  const said = (r: { body: any }) => r.body.results.map((x: any) => x.status);
  const ep = await episode();
  away = /INSERT INTO publish_log/;
  const none = await publish(ep, ['ig', 'fb']);
  assert.deepEqual(said(none), ['not_sent', 'not_sent']);
  assert.match(none.body.results[0].error, /ยังไม่ได้ส่ง/);
  assert.equal(count('createPost('), 0);

  away = /UPDATE episodes SET ui_status/;
  assert.deepEqual(said(await publish(ep, ['ig', 'fb'])), ['sent', 'sent']);

  // Buffer refuses the first channel, and that cannot be written down: the channel stays taken, the other one is sent
  const other = await episode();
  away = /UPDATE publish_log SET error/;
  let n = 0;
  server.before = (q) => (q.includes('createPost(') && !n++ ? Response.json({ data: { createPost: { message: 'Video is too long' } } }) : null);
  const res = await publish(other, ['ig', 'fb']);
  assert.deepEqual(said(res), ['failed', 'sent']);
  assert.equal(res.body.results[0].error, 'Video is too long');
  assert.deepEqual((await rowsOf(other)).map((r) => r.status), ['pending', 'sent']);
});

test('one lost answer delays the status of a post by one round, not by hours', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await post('new', { status: 'sent', row: { post_status: 'sending', created_at: 5 * MIN, checked_at: 5 * MIN } });
  for (let i = 0; i < 30; i++) await post('live' + i, { status: 'sent', row: { created_at: 5 * DAY, checked_at: 2 * DAY } });
  const before = (await rowOf('new')).checked_at;
  server.before = (q) => (q.includes('post(input') ? down() : null);
  const r: any = await syncPosts(pool);
  assert.equal(r.checked, 0);
  assert.equal(count('post(input'), 2, 'a read is tried twice, then the round ends');
  assert.deepEqual([(await rowOf('new')).post_status, (await rowOf('new')).checked_at], ['sending', before], 'no answer is not a look');
  server.before = null;
  await tick(t);
  assert.equal((await rowOf('new')).post_status, 'sent');
  assert.equal(await withNumbers(), 31, 'nor do the others wait for tomorrow');
});

test('Buffer is down for two hours: a handful of requests, and the sync catches up afterwards', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await episode();
  for (let i = 0; i < 40; i++) await post('w' + i, { status: 'sent', row: { post_status: 'sending', created_at: 90 * MIN, checked_at: 20 * MIN } });
  server.before = down;
  await syncPosts(pool);
  const r = await tick(t, 11);
  assert.equal(r.skipped, true);
  assert.ok(server.queries.length <= 6, server.queries.length + ' requests');
  assert.equal((await query("SELECT count(*)::int AS n FROM publish_log WHERE post_status='sending'")).rows[0].n, 40, 'nothing is concluded');
  server.before = null;
  server.queries = [];
  let known = 0;
  for (let i = 1; i <= 9 && !known; i++) { await tick(t); if ((await query("SELECT count(*)::int AS n FROM publish_log WHERE post_status='sent'")).rows[0].n === 40) known = i * 10; }
  assert.ok(known && known <= 70, `all 40 known ${known} minutes later`);
  assert.ok(server.queries.length <= 12, server.queries.length + ' requests to catch up');
});

test('Buffer is down for three days: the sync is back within six hours after that', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await post('w', { status: 'sent', row: { post_status: 'sending', created_at: 20 * MIN, checked_at: 20 * MIN } });
  server.before = down;
  await syncPosts(pool);
  await tick(t, 3 * 144);
  assert.ok(server.queries.length <= 25, server.queries.length + ' requests in three days');
  server.before = null;
  await tick(t, 37);
  assert.equal((await rowOf('w')).post_status, 'sent');
});

test('the owner reaching Buffer ends the pause at once; a manual refresh never waits', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await post('w', { status: 'sent', row: { post_status: 'sending', created_at: 20 * MIN, checked_at: 20 * MIN } });
  server.before = down;
  await syncPosts(pool);
  await tick(t, 2);
  assert.equal((await syncPosts(pool) as any).reason, 'no_answer');
  const failed = await (await app.request('/app/api/analytics/refresh', { method: 'POST', headers })).json() as any;
  assert.equal(failed.no_answer, true, 'the page can say so');
  server.before = null;
  await app.request('/app/api/channels?refresh=1', { headers });
  await tick(t);
  assert.equal((await rowOf('w')).post_status, 'sent');
});

test('a listing that keeps failing is asked for ever less often and does not hold up the lookups', async (t) => {
  for (const answer of [down, () => Response.json({ data: null, errors: [{ message: 'Internal server error' }] })]) {
    await start(t, '2026-12-10T08:00:00Z');
    await episode();
    await post('soon', { status: 'scheduled', dueAt: '2026-12-10T20:00:00Z', row: { created_at: HOUR, checked_at: 13 * HOUR } });
    server.before = (q) => (q.includes('posts(') ? answer() : null);
    await syncPosts(pool);
    await tick(t, 143);
    assert.ok(count('posts(') <= 12, count('posts(') + ' listings in a day');
    assert.ok(server.queries.length <= 24, server.queries.length + ' requests in a day');
    assert.equal((await rowOf('soon')).post_status, 'sent');
    if (answer !== down) { // Buffer does answer: a manual refresh still reads the posts
      await post('new', { status: 'sent', row: { post_status: 'sending', created_at: MIN, checked_at: MIN } });
      assert.equal((await syncPosts(pool, { force: true }) as any).no_answer, undefined);
      assert.equal((await rowOf('new')).post_status, 'sent');
    }
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('one post that breaks every request it is in costs the others only a few rounds', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  for (let i = 0; i < 25; i++) await post('p' + i, { status: 'sent', row: { created_at: 5 * DAY, checked_at: 2 * DAY } });
  server.before = (q) => (lookups(q).some((x) => x.id === 'p24') ? new Response('', { status: 500 }) : null);
  await syncPosts(pool);
  await tick(t, 36);
  assert.equal(await withNumbers(), 24, 'all others have been read within six hours');
  server.queries = [];
  await tick(t, 7 * 144);
  const alone = server.queries.filter((q) => lookups(q).some((x) => x.id === 'p24'));
  assert.ok(alone.every((q) => lookups(q).length === 1), 'it is asked about on its own');
  assert.ok(alone.length <= 14, `${alone.length} requests for it in a week`);
});

test('the sync may send one request a day: lookups and the listing take turns', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await episode();
  await post('w', { status: 'sending', row: { created_at: 30 * MIN, checked_at: 30 * MIN } });
  useUp(2450, 25 * DAY); // less than a fifth of the month is left
  await syncPosts(pool);
  await tick(t, 8 * 144);
  assert.ok(server.queries.length <= 10, server.queries.length + ' requests in eight days');
  assert.ok(count('post(input') >= 3 && count('posts(') >= 2, `${count('post(input')} lookups, ${count('posts(')} listings`);
});

test('one request a day: the numbers of live posts get their turn as well', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await episode();
  for (const id of ['x', 'y']) await post(id, { status: 'sent', row: { external_link: 'https://social.test/' + id, created_at: 5 * DAY, checked_at: 2 * DAY } });
  useUp(2450, 25 * DAY);
  await syncPosts(pool);
  await tick(t, 8 * 144);
  assert.ok(server.queries.length <= 10, server.queries.length + ' requests in eight days');
  assert.ok(count('post(input') >= 3 && count('posts(') >= 2, `${count('post(input')} lookups, ${count('posts(')} listings`);
});

test('an owner who uses Buffer every day does not cost the sync its daily look', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await post('w', { status: 'scheduled', dueAt: '2026-12-20T08:00:00Z', row: { created_at: HOUR, checked_at: HOUR } });
  useUp(2450, 25 * DAY);
  await syncPosts(pool);
  server.queries = [];
  for (let half = 0; half < 12; half++) {
    await app.request('/app/api/channels?refresh=1', { headers });
    await tick(t, 72);
  }
  const own = server.queries.filter((q) => /channels\(|organizations/.test(q)).length;
  assert.ok(server.queries.length - own >= 5, `${server.queries.length - own} looks in six days`);
  assert.ok(server.queries.length - own <= 7, `${server.queries.length - own} looks in six days`);
});

test('a post made inside Buffer: its link is there a round after the listing found it, even without numbers', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  const ep = await episode();
  await post('old', { status: 'sent', row: { external_link: 'https://social.test/old', created_at: 5 * DAY, checked_at: 2 * DAY } });
  server.before = (q) => { // a plan without metrics
    const asked = lookups(q).filter((x) => x.metrics);
    if (!asked.length) return null;
    const { data } = server.resolve(q);
    for (const x of asked) data[x.alias].metrics = null;
    return Response.json({ data, errors: asked.map((x) => ({ message: 'You do not have permission to view insights', path: [x.alias, 'metrics'] })) });
  };
  await post('old2', { status: 'sent', row: { external_link: 'https://social.test/old2', created_at: 5 * DAY, checked_at: 2 * DAY } });
  await syncPosts(pool);
  assert.equal(status().metrics_available, false);
  server.posts.set('own', { status: 'sent', channelId: 'ig', source: 'https://media.cloudbath.co/' + ep + '.mp4' });
  await tick(t, 36);
  assert.equal((await rowOf('own')).post_status, 'sent', 'found by the listing after six hours');
  await tick(t, 1);
  assert.equal((await rowOf('own')).external_link, 'https://social.test/own');
});

test('a passing error about one post: half an hour, or the next manual refresh', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  const hiccup = (id: string) => { let n = 0; server.before = (q) => { const x = lookups(q).find((l) => l.id === id); return x && !n++ ? Response.json({ data: null, errors: [{ message: 'Internal server error', path: [x.alias] }] }) : null; }; };
  for (const id of ['a', 'b']) await post(id, { status: 'sent', row: { post_status: 'sending', created_at: 4 * HOUR, checked_at: 7 * HOUR } });
  hiccup('a');
  await syncPosts(pool);
  assert.deepEqual([(await rowOf('a')).post_status, (await rowOf('b')).post_status], ['sending', 'sent']);
  await syncPosts(pool, { force: true });
  assert.equal((await rowOf('a')).post_status, 'sent', 'a refresh asks again');
  await post('c', { status: 'sent', row: { post_status: 'sending', created_at: 4 * HOUR, checked_at: 7 * HOUR } });
  hiccup('c');
  await syncPosts(pool);
  assert.equal((await rowOf('c')).post_status, 'sending');
  await tick(t, 3);
  assert.equal((await rowOf('c')).post_status, 'sent');
});

test('a post Buffer refuses is recognised whatever the HTTP status of the answer', async (t) => {
  for (const code of [200, 400, 500]) {
    await start(t, '2026-12-10T08:00:00Z');
    for (let i = 0; i < 6; i++) await post('p' + i, { status: 'sent', row: { created_at: 5 * DAY, checked_at: 2 * DAY } });
    server.before = (q) => { const x = lookups(q).find((l) => l.id === 'p2'); return x ? Response.json({ data: null, errors: [{ message: 'Account is not allowed to perform this action', path: [x.alias] }] }, { status: code }) : null; };
    await syncPosts(pool);
    assert.equal(await withNumbers(), 5, 'HTTP ' + code);
    assert.equal(server.queries.length, 2);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

for (const [shape, answers] of Object.entries({
  'its numbers are missing from the answer': (errors: any[], data: any) => ({ data, errors }),
  'it empties the whole answer': (errors: any[]) => ({ data: null, errors: errors.slice(0, 1) }),
})) {
  test(`posts whose numbers cannot be read do not cost the others theirs (${shape})`, async (t) => {
    await start(t, '2026-12-10T08:00:00Z');
    for (let i = 0; i < 40; i++) await post('live' + i, { status: 'sent', row: { created_at: 5 * DAY, checked_at: 2 * DAY } });
    const without = new Set(['live3', 'live11']);
    server.before = (q) => {
      const asked = lookups(q).filter((x) => without.has(x.id) && x.metrics);
      if (!asked.length) return null;
      const { data } = server.resolve(q);
      for (const x of asked) data[x.alias].metrics = null;
      return Response.json(answers(asked.map((x) => ({ message: 'You do not have permission to view insights', path: [x.alias, 'metrics'] })), data));
    };
    await syncPosts(pool);
    await tick(t, 2);
    assert.equal(await withNumbers(), 38);
    assert.equal(status().metrics_available, true);
    assert.equal((await query("SELECT count(*)::int AS n FROM publish_log WHERE external_link IS NOT NULL")).rows[0].n, 40, 'their status and link are read all the same');
    assert.ok(server.queries.length <= 5, server.queries.length + ' requests');
    server.queries = [];
    await tick(t, 144);
    assert.ok(server.queries.length <= 10, server.queries.length + ' requests the day after');
  });
}

test('a plan without numbers is not taken for posts without numbers: after an upgrade they are all read', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  for (let i = 0; i < 10; i++) await post('live' + i, { status: 'sent', row: { created_at: 5 * DAY, checked_at: 2 * DAY } });
  server.before = (q) => {
    const first = lookups(q).find((x) => x.metrics);
    return first ? Response.json({ data: null, errors: [{ message: 'Your plan does not include insights', path: [first.alias, 'metrics'] }] }) : null;
  };
  await syncPosts(pool);
  assert.equal(status().metrics_available, false);
  assert.ok(server.queries.length <= 4, server.queries.length + ' requests to find out');
  server.before = null;
  await tick(t, 150);
  assert.equal(await withNumbers(), 10);
});

test('a request that fails as a whole blames no post and is not cut into pieces', async (t) => {
  const logs = await start(t, '2026-12-10T08:00:00Z');
  for (let i = 0; i < 25; i++) await post('live' + i, { status: 'sent', row: { created_at: 5 * DAY, checked_at: 2 * DAY } });
  server.before = (q) => (q.includes('post(input') ? Response.json({ data: null, errors: [{ message: 'Internal server error' }] }) : null);
  await syncPosts(pool);
  await tick(t, 5);
  assert.ok(count('post(input') <= 4, count('post(input') + ' lookups in 50 minutes');
  assert.equal(logs.error.mock.calls.filter((c) => /^live/.test(String(c.arguments[1]))).length, 0);
  server.before = null;
  await tick(t, 12);
  assert.equal(await withNumbers(), 25);

  // a field Buffer has renamed: only the numbers are lost
  await start2(t);
  for (let i = 0; i < 5; i++) await post('w' + i, { status: 'sent', row: { post_status: 'sending', created_at: 30 * MIN, checked_at: 30 * MIN } });
  server.before = (q) => (q.includes('metricsUpdatedAt') ? Response.json({ errors: [{ message: 'Cannot query field "metricsUpdatedAt" on type "Post".' }] }, { status: 400 }) : null);
  await syncPosts(pool);
  assert.equal(count('post(input'), 2);
  assert.equal((await query("SELECT count(*)::int AS n FROM publish_log WHERE post_status='sent'")).rows[0].n, 5);
});
async function start2(t: TestContext) { t.mock.timers.reset(); t.mock.restoreAll(); return start(t, '2026-12-11T08:00:00Z'); }

test('the link of a post that is out is asked for until it is there, not a day later', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await post('tk', { status: 'sent', row: { post_status: 'sending', created_at: 1, checked_at: 1 } });
  const ready = Date.now() + 30 * MIN;
  server.before = (q) => {
    if (Date.now() >= ready || !q.includes('post(input')) return null;
    const { data } = server.resolve(q);
    for (const k of Object.keys(data)) data[k].externalLink = null;
    return Response.json({ data });
  };
  await tick(t, 1);
  assert.deepEqual([(await rowOf('tk')).post_status, (await rowOf('tk')).external_link], ['sent', null]);
  await tick(t, 9);
  assert.equal((await rowOf('tk')).external_link, 'https://social.test/tk');
  // a platform that never gives a link is not asked for it for ever
  server.before = (q) => { if (!q.includes('post(input')) return null; const { data } = server.resolve(q); for (const k of Object.keys(data)) data[k].externalLink = null; return Response.json({ data }); };
  await post('never', { status: 'sent', row: { post_status: 'sent', sent_at: new Date().toISOString(), created_at: 1, checked_at: 1 } });
  server.queries = [];
  await tick(t, 2 * 144);
  assert.ok(askedIds().filter((id) => id === 'never').length <= 9, askedIds().filter((id) => id === 'never').length + ' looks in two days');
});

test('one "no such post" is not the last word', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  const ep = await episode();
  const { body } = await publish(ep, ['ig'], 'shareNow');
  const id = body.results[0].buffer_post_id, real = server.posts.get(id)!;
  server.posts.delete(id); // Buffer does not know its own post for the first minutes
  await tick(t);
  assert.notEqual((await rowOf(id)).post_status, 'deleted', 'nothing is concluded about a post made ten minutes ago');
  server.posts.set(id, real);
  await tick(t);
  assert.equal((await rowOf(id)).post_status, 'sent');
  // later it does count, until a listing shows the post again
  server.posts.delete(id);
  await syncPosts(pool, { force: true });
  later(t, HOUR);
  await syncPosts(pool, { force: true });
  assert.equal((await rowOf(id)).post_status, 'deleted');
  server.posts.set(id, real);
  await tick(t, 40);
  assert.equal((await rowOf(id)).post_status, 'sent', 'the background lists the posts every six hours');
  // an older one comes back with a manual refresh
  await post('older', { status: 'sent', row: { post_status: 'deleted', created_at: 3 * DAY, checked_at: 2 * DAY } });
  await post('listed', { status: 'sent', row: { post_status: 'deleted', created_at: 20 * DAY, checked_at: 9 * DAY } });
  server.queries = [];
  await tick(t);
  assert.ok(!askedIds().includes('older'));
  await syncPosts(pool, { force: true });
  assert.deepEqual([(await rowOf('older')).post_status, (await rowOf('listed')).post_status], ['sent', 'sent']);
});

test('"post now": the first full round after it knows the result', async (t) => {
  for (const wait of [1, 4, 6, 9]) { // minutes between the last round and the publish
    await start(t, '2026-12-10T08:00:00Z');
    await syncPosts(pool);
    later(t, wait * MIN);
    const made = Date.now(), { body } = await publish(await episode(), ['ig', 'fb'], 'shareNow');
    const [ig, fb] = body.results.map((x: any) => x.buffer_post_id);
    Object.assign(server.posts.get(fb)!, { status: 'error', error: 'permission' });
    let known = 0;
    for (let i = 1; i <= 6 && !known; i++) {
      t.mock.timers.setTime(Date.parse('2026-12-10T08:00:00Z') + i * 10 * MIN);
      await syncPosts(pool);
      if ((await rowOf(ig)).external_link && (await rowOf(fb)).status === 'failed') known = (Date.now() - made) / MIN;
    }
    assert.ok(known && known <= 13, `published ${wait} minutes after a round: known after ${known} minutes`);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('numbers in Buffer’s headers that cannot be true do not stop the sync for weeks', async (t) => {
  await start(t, '2026-12-24T10:00:00Z');
  const read = async (h: Record<string, string>, code = 200) => {
    buffer.resetForTests();
    server.before = () => Response.json(code === 200 ? { data: { account: { organizations: [{ id: 'org', name: 'Test' }] } } } : { errors: [{ message: 'Too many' }] }, { status: code, headers: h });
    await buffer.organization().catch(() => {});
    server.before = null;
    return status();
  };
  const policy = { 'ratelimit-policy': '"15m";q=150;w=900, "24h";q=600;w=86400, "30d";q=3000;w=2592000' };
  const until = async (ratelimit: string) => (await read({ ratelimit, ...policy })).background_wait?.until;
  assert.equal(await until('"30d";r=0;t=1798952335'), '2027-01-03T04:58:55.000Z', 'epoch seconds');
  assert.equal(await until('"30d";r=0;t=1798952335000'), '2027-01-03T04:58:55.000Z', 'epoch milliseconds');
  assert.equal(await until('"15m";r=0;t=464000'), '2026-12-24T10:15:00.000Z', 'longer than the window itself: looked at again after it');
  assert.equal(await until('"30d";r=0;t=1767416335'), '2026-12-24T16:00:00.000Z', 'a time in the past');
  assert.equal((await read({ 'x-ratelimit-reset': '900000000' }, 429)).next_check_at, '2026-12-24T10:15:00.000Z', 'a reset in 28 years');
  // credits that are not part of the numbers are not taken out of them
  const month = (await read({ ratelimit: '"30d";r=2900;t=5000', ...policy, 'buffer-ratelimit-credits': '5000' })).quota.windows[0];
  assert.deepEqual([month.remaining, month.limit], [2900, 3000]);
  // the refusal Buffer documents for its other limits
  server.before = () => Response.json({ errors: [{ message: 'Slow down', extensions: { code: 'RATE_LIMIT_EXCEEDED', retryAfterSeconds: 90 } }] });
  buffer.resetForTests();
  await assert.rejects(buffer.organization(), (e: any) => e.retryAt === '2026-12-24T10:01:30.000Z');
});

test('a reserve larger than a window leaves the sync half of it', async (t) => {
  await start(t, '2026-12-10T08:00:00Z', { BUFFER_QUOTA_RESERVE: '300' });
  await post('w', { status: 'sent', row: { post_status: 'sending', created_at: 30 * MIN, checked_at: 30 * MIN } });
  await syncPosts(pool);
  assert.equal(status().background_wait, null, '150 requests in 15 minutes cannot keep 300 free');
  useUp(2750, 20 * DAY);
  await post('x', { status: 'sent', row: { post_status: 'sending', created_at: 30 * MIN, checked_at: 30 * MIN } });
  await syncPosts(pool);
  assert.equal(status().background_wait.window, '30d');
});

test('what the owner reads about a failure is Thai; the raw words go to the log', async (t) => {
  const logs = await start(t, '2026-12-10T08:00:00Z');
  const thai = (s: string) => { assert.match(s, /[ก-๙]/, s); assert.doesNotMatch(s, /cannot|nothing was|did not answer|outcome|manually|HTTP \d+ \(/i, s); };
  const ep = await episode();
  server.before = () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
  thai((await (await app.request('/app/api/channels?refresh=1', { headers })).json() as any).error);
  thai((await publish(ep, ['ig'])).body.error);
  server.before = (q) => (q.includes('posts(') ? down() : null);
  const { body } = await publish(ep, ['ig']);
  thai(body.error);
  assert.match(body.error, /ยังไม่ได้โพสต์/);
  server.before = (q) => (q.includes('createPost(') ? down() : null);
  thai((await publish(ep, ['ig'])).body.results[0].error);
  thai((await rowsOf(ep))[0].error);
  assert.ok(logs.error.mock.calls.some((c) => /outcome unknown/.test(String(c.arguments[0])) && /502/.test(c.arguments.join(' '))));
  const id = (await query('SELECT id FROM publish_log WHERE episode_id=$1', [ep])).rows[0].id;
  await app.request(`/app/api/publications/${id}/clear`, { method: 'POST', headers });
  const [row] = await rowsOf(ep);
  assert.equal(row.status, 'failed');
  thai(row.error);
  assert.doesNotMatch(row.error, /จะหา/, 'nobody is looking for it any more');
});

test('a post found by the listing needs no other request when its channel is known', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  const ep = await episode();
  await post('earlier', { status: 'sent', row: { channel_name: 'Test instagram', created_at: 40 * DAY, checked_at: HOUR } });
  server.posts.set('by-hand', { status: 'sent', channelId: 'ig', source: 'https://media.cloudbath.co/' + ep + '.mp4' });
  await buffer.organization();
  server.queries = [];
  await syncPosts(pool);
  assert.deepEqual((await query("SELECT channel_name, service, status FROM publish_log WHERE buffer_post_id='by-hand'")).rows, [{ channel_name: 'Test instagram', service: 'instagram', status: 'sent' }]);
  assert.equal(count('channels('), 0);
});
