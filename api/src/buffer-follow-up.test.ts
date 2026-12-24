// What becomes of a post when Buffer or the platform does not play along: answers that never come or say nothing, posts
// retried inside Buffer, links and numbers that come late. Nothing is posted twice, nothing is concluded from silence,
// and a hiccup costs neither the status of a post for hours nor the quota.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DAY, HOUR, MIN, SHAPES, app, askedIds, buffer, count, episode, headers, later, looks, lookups, pool, post, publish, query, resetSyncForTests, rowOf, server, start, status, syncPosts, useUp } from '../tests/buffer-stand-in.js';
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

  // Buffer does not answer: nothing is posted
  const third = await episode();
  await refusedPost('unknown', third);
  server.queries = [];
  server.before = (q) => (/posts?\(/.test(q) ? down() : null);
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

test('a refused post Buffer cannot say anything about: its list of what is out decides, and the clip is not stuck', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  const about = (message: string, code?: string) => (alias: string) => Response.json({ data: null, errors: [{ message, path: [alias], ...(code ? { extensions: { code } } : {}) }] });
  for (const [i, answer] of [down, about('An unexpected error occurred', 'UNEXPECTED'), about('Could not find post')].entries()) {
    const ep = await episode(), other = await episode();
    await refusedPost('refused' + i, ep);
    await refusedPost('retried' + i, other);
    Object.assign(server.posts.get('retried' + i)!, { status: 'sent', error: undefined });
    server.before = (q) => { const x = lookups(q)[0]; return x ? answer(x.alias) : null; }; // the list still works
    assert.deepEqual((await publish(ep, ['tt', 'ig'])).body.results?.map((x: any) => x.status), ['sent', 'sent'], 'answer ' + i);
    assert.deepEqual((await publish(other, ['tt', 'ig'])).body.results?.map((x: any) => x.status), ['skipped', 'sent'], 'answer ' + i);
    assert.deepEqual((await rowsOf(other))[0], { channel_id: 'tt', status: 'sent', post_status: 'sent', buffer_post_id: 'retried' + i, error: null });
    server.before = null;
  }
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
    'its own trouble in the form of a refusal': () => Response.json({ data: { createPost: { __typename: 'UnexpectedError', message: 'Could not create the post' } } }),
    'the same without its type': () => Response.json({ data: { createPost: { message: 'An unexpected error occurred. Please try again later.' } } }),
    'its old API did not answer it': () => Response.json({ data: { createPost: { __typename: 'RestProxyError', message: 'Request failed with status code 502' } } }),
    'the network in between did not': () => Response.json({ data: { createPost: { __typename: 'RestProxyError', message: 'Request failed with status code 522' } } }),
    'its old API does not know': () => Response.json({ data: { createPost: { __typename: 'RestProxyError', message: 'An unknown error occurred' } } }),
    'a gateway in between': errors([{ message: 'Bad gateway', path: ['createPost'], extensions: { code: 'BAD_GATEWAY' } }]),
  })) assert.deepEqual(await send(answer), { said: 'uncertain not_sent', row: 'pending', sent: 1 }, name);
  for (const [name, answer] of Object.entries({
    'the refusal Buffer documents': () => Response.json({ data: { createPost: { message: 'Video is too long for this channel' } } }),
    'not allowed': errors([{ message: 'Account is not allowed to perform this action', path: ['createPost'] }]),
    'a code that says no': errors([{ message: 'Nope', extensions: { code: 'NOT_FOUND' } }]),
    'HTTP 400': errors([{ message: 'Syntax Error: Expected Name' }], 400),
    'HTTP 413': () => new Response('Payload Too Large', { status: 413 }),
    'a refusal that asks to try again': () => Response.json({ data: { createPost: { __typename: 'InvalidInputError', message: 'Unexpected format. Convert the video and try again' } } }),
    'a refusal passed on from its old API': () => Response.json({ data: { createPost: { __typename: 'RestProxyError', message: 'Video is too long' } } }),
    'another one': () => Response.json({ data: { createPost: { __typename: 'RestProxyError', message: "You can't post this here" } } }),
    'a rule of the platform': errors([{ message: 'Reels must be between 3 and 90 seconds long.', path: ['createPost'] }]),
    'a file it does not take': errors([{ message: 'Media filetype not supported', path: ['createPost'], extensions: { code: 'INTERNAL_SERVER_ERROR' } }]),
    'a clear reason with that code': errors([{ message: 'Invalid post: the video is too long', path: ['createPost'], extensions: { code: 'INTERNAL_SERVER_ERROR' } }]),
    'not allowed, with the code a GraphQL server gives to anything': errors([{ message: 'Account is not allowed to perform this action', path: ['createPost'], extensions: { code: 'INTERNAL_SERVER_ERROR' } }]),
  })) assert.deepEqual(await send(answer), { said: 'failed failed', row: 'failed', sent: 2 }, name);
  assert.match(buffer.buildMutation({ channel: { id: 'ig', name: 'x', service: 'instagram' }, text: '', videoUrl: '', mode: 'shareNow' }), /\{ __typename /, 'Buffer is asked which of them it is');
});

test('an unclear answer: the owner reads what Buffer said about the post, and it stays with the clip', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  const error = { message: 'Reels must be between 3 and 90 seconds long.', extensions: { code: 'UNEXPECTED' } };
  for (const answer of [() => Response.json({ data: { createPost: { __typename: 'UnexpectedError', message: error.message } } }),
    () => Response.json({ data: null, errors: [error] }), () => Response.json({ errors: [error] }, { status: 500 })]) {
    const ep = await episode();
    server.before = (q) => (q.includes('createPost(') ? answer() : null);
    const { body } = await publish(ep, ['ig', 'fb']);
    assert.deepEqual(body.results.map((x: any) => x.status), ['uncertain', 'not_sent']);
    const [row] = await rowsOf(ep);
    for (const words of [body.results[0].error, row.error]) assert.match(words, /ยังไม่(แน่|รู้).*“Reels must be between 3 and 90 seconds long\.”|“Reels must be between 3 and 90 seconds long\.”.*ยังไม่(แน่|รู้)/);
    assert.match(body.results[0].error, /ตรวจใน Buffer/);
    assert.doesNotMatch(body.results.map((x: any) => x.error).join(' '), /ไม่ตอบกลับ/, 'it did answer');
  }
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
  assert.equal(count('post(input'), 2, 'one more post is asked about, then the round ends');
  assert.deepEqual([(await rowOf('new')).post_status, (await rowOf('new')).checked_at], ['sending', before], 'no answer is not a look');
  server.before = null;
  await tick(t);
  assert.equal((await rowOf('new')).post_status, 'sent');
  assert.equal(await withNumbers(), 31, 'nor do the others wait for tomorrow');
  // a refresh asks a second time at once
  let n = 0;
  server.before = (q) => (q.includes('post(input') && !n++ ? down() : null);
  assert.equal((await syncPosts(pool, { force: true }) as any).checked, 31);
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

test('Buffer fails at every post and names one or all of them: no post is blamed, and the requests of the day last', async (t) => {
  const error = (alias: string) => ({ message: 'Internal server error', path: [alias], extensions: { code: 'INTERNAL_SERVER_ERROR' } });
  for (const [shape, answer] of Object.entries({
    'one error empties the answer': (asked: string[]) => ({ data: null, errors: [error(asked[0])] }),
    'an error for each': (asked: string[]) => ({ data: Object.fromEntries(asked.map((a) => [a, null])), errors: asked.map(error) }),
  })) {
    const logs = await start(t, '2026-12-10T08:00:00Z');
    for (let i = 0; i < 40; i++) await post('w' + i, { status: 'sent', row: { post_status: 'sending', created_at: 90 * MIN, checked_at: 20 * MIN } });
    server.before = (q) => (q.includes('post(input') ? Response.json(answer(lookups(q).map((x) => x.alias))) : null);
    await syncPosts(pool);
    await tick(t, 11);
    assert.ok(count('post(input') <= 7, `${shape}: ${count('post(input')} lookups in two hours`);
    assert.equal(logs.error.mock.calls.filter((c) => /^w\d/.test(String(c.arguments[1]))).length, 0, shape + ': no post is blamed');
    server.before = null;
    let known = 0;
    for (let i = 1; i <= 9 && !known; i++) { await tick(t); if ((await query("SELECT count(*)::int AS n FROM publish_log WHERE post_status='sent'")).rows[0].n === 40) known = i * 10; }
    assert.ok(known && known <= 70, `${shape}: all 40 known ${known} minutes later`);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('only the numbers of live posts are down: that is an outage as well, whatever Buffer says about other posts', async (t) => {
  for (const kind of ['refused by the platform', 'deleted']) {
    await start(t, '2026-12-10T08:00:00Z');
    for (let i = 0; i < 40; i++) await post('live' + i, { status: 'sent', row: { external_link: 'https://social.test/' + i, created_at: (5 + i) * DAY, checked_at: 21 * HOUR } });
    // looked at last, and without numbers
    const row = { created_at: 3 * DAY, checked_at: HOUR };
    if (kind === 'deleted') { await post('other', { status: 'sent', row: { ...row, post_status: 'deleted' } }); server.posts.delete('other'); }
    else await post('other', { status: 'error', error: 'video refused', row: { ...row, status: 'failed' } });
    server.before = (q) => (lookups(q).some((x) => x.metrics && x.id.startsWith('live')) ? new Response('gateway timeout', { status: 504 }) : null);
    await syncPosts(pool);
    await tick(t, 17);
    assert.ok(server.queries.length <= 12, `${kind}: ${server.queries.length} requests in three hours`);
    server.before = null;
    await tick(t, 24);
    assert.equal(await withNumbers(), 40, kind);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('a key that may not read numbers: the sync is back after an outage, though a restart has made it forget that', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  for (let i = 0; i < 5; i++) await post('live' + i, { status: 'sent', row: { external_link: 'https://social.test/' + i, created_at: 5 * DAY, checked_at: 2 * HOUR } });
  await post('w', { status: 'scheduled', dueAt: '2026-12-10T09:00:00Z', row: { created_at: HOUR, checked_at: MIN } });
  server.before = down;
  await tick(t, 12);
  server.before = (q) => (q.includes('metrics {') ? Response.json({ data: null, errors: [{ message: 'Insights scope required', extensions: { code: 'FORBIDDEN' } }] }) : null);
  await tick(t, 12);
  assert.equal((await rowOf('w')).post_status, 'sent', 'two hours later at the latest');
});

test('one channel fails inside Buffer for a day: its posts share their requests', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await buffer.channels(true);
  for (let i = 0; i < 9; i++) {
    await post('tt' + i, { status: 'sent', channelId: 'tt', row: { channel_id: 'tt', post_status: 'sending', created_at: 4 * HOUR, checked_at: 7 * HOUR } });
    await post('ig' + i, { status: 'sent', row: { post_status: 'sending', created_at: 4 * HOUR, checked_at: 7 * HOUR } });
  }
  server.before = (q) => {
    const bad = lookups(q).filter((x) => x.id.startsWith('tt'));
    if (!bad.length) return null;
    const { data } = server.resolve(q);
    for (const x of bad) data[x.alias] = null;
    return Response.json({ data, errors: bad.map((x) => ({ message: 'Internal server error', path: [x.alias] })) }, { headers: server.headers() });
  };
  await syncPosts(pool);
  assert.equal((await query("SELECT count(*)::int AS n FROM publish_log WHERE post_status='sent'")).rows[0].n, 9, 'the others are read at once');
  await tick(t, 144);
  const spent = server.queries.filter((q) => lookups(q).some((x) => x.id.startsWith('tt'))).length;
  assert.ok(spent <= 26, spent + ' requests about them in a day');
  // it works again, but for one post, which now breaks every request it is in
  server.before = (q) => (lookups(q).some((x) => x.id === 'tt3') ? down() : null);
  await tick(t, 144);
  assert.equal((await query("SELECT count(*)::int AS n FROM publish_log WHERE post_status='sent'")).rows[0].n, 17);
});

test('Buffer is down for three days: the sync is back within six hours after that', async (t) => {
  for (const [checked_at, refused] of [[20 * MIN], [null], [20 * MIN, true]] as const) { // the only post: looked at before, never, or one Buffer would not show
    await start(t, '2026-12-10T08:00:00Z');
    await post('w', { status: 'sent', row: { post_status: 'sending', created_at: 20 * MIN, checked_at } });
    if (refused) {
      server.denied.add('w');
      await syncPosts(pool);
      server.denied.clear();
      later(t, 10 * MIN);
    }
    server.before = down;
    await syncPosts(pool);
    await tick(t, 3 * 144);
    assert.ok(server.queries.length <= 25, server.queries.length + ' requests in three days');
    server.before = null;
    await tick(t, 37);
    assert.equal((await rowOf('w')).post_status, 'sent');
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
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

test('a refresh in vain does not make the pause of the background longer', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await buffer.channels(true);
  await episode();
  await post('older', { status: 'sent', row: { post_status: 'deleted', created_at: 20 * DAY, checked_at: 19 * DAY } });
  server.posts.delete('older');
  for (const id of ['old1', 'old2']) await post(id, { status: 'sent', row: { channel_id: id, external_link: 'https://social.test/' + id, created_at: 10 * DAY, checked_at: DAY } });
  server.denied = new Set(['old1', 'old2']); // their channels were removed
  await syncPosts(pool);
  await post('w', { status: 'sent', row: { post_status: 'sending', created_at: 20 * MIN, checked_at: 20 * MIN } });
  server.before = down;
  later(t, 10 * MIN);
  await syncPosts(pool); // 08:10, then 08:20, 08:30, 08:50, 09:30 and 10:50
  await tick(t, 15);
  server.queries = [];
  await syncPosts(pool, { force: true });
  assert.ok(server.queries.length <= 4, 'the list and the posts, twice each');
  server.before = null;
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
    // a manual refresh still reads the posts
    await post('new', { status: 'sent', row: { post_status: 'sending', created_at: MIN, checked_at: MIN } });
    assert.equal((await syncPosts(pool, { force: true }) as any).no_answer, undefined);
    assert.equal((await rowOf('new')).post_status, 'sent');
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('one post that breaks every request it is in costs the others only a few rounds', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  for (let i = 0; i < 25; i++) await post('p' + i, { status: 'sent', row: { created_at: 5 * DAY, checked_at: 2 * DAY } });
  server.before = (q) => (lookups(q).some((x) => x.id === 'p24') ? new Response('', { status: 500 }) : null);
  await syncPosts(pool);
  await tick(t, 2);
  assert.equal(await withNumbers(), 24, 'all others have been read within twenty minutes');
  await tick(t, 34);
  server.queries = [];
  await tick(t, 7 * 144);
  const alone = server.queries.filter((q) => lookups(q).some((x) => x.id === 'p24'));
  assert.ok(alone.every((q) => lookups(q).length === 1), 'it is asked about on its own');
  assert.ok(alone.length <= 14, `${alone.length} requests for it in a week`);
});

test('posts Buffer fails at, the only ones due through the night, are not taken for an outage', async (t) => {
  const named = (asked: string[]) => Response.json({ data: null, errors: asked.map((a) => ({ message: 'An unexpected error occurred', path: [a], extensions: { code: 'UNEXPECTED' } })) });
  let answers = 0;
  const firstNamed = (asked: string[]) => (answers++ ? down() : named(asked));
  for (const answer of [down, named, firstNamed]) for (const slot of [6, 12]) for (const n of [1, 2]) { // hours until the next post goes out
    await start(t, '2026-12-10T16:00:00Z');
    answers = 0;
    await post('live', { status: 'sent', row: { external_link: 'https://social.test/live', created_at: 5 * DAY, checked_at: HOUR } });
    for (let i = 0; i < n; i++) await post('bad' + i, { status: 'scheduled', dueAt: new Date().toISOString(), row: { created_at: DAY, checked_at: HOUR } });
    await post('next', { status: 'scheduled', dueAt: new Date(Date.now() + slot * HOUR).toISOString(), row: { created_at: HOUR, checked_at: MIN } });
    server.before = (q) => { const bad = lookups(q).filter((l) => l.id.startsWith('bad')); return bad.length ? answer(bad.map((x) => x.alias)) : null; };
    await syncPosts(pool);
    await tick(t, 2);
    if (answer !== down) assert.equal(askedIds().filter((id) => id.startsWith('bad')).length, n, 'Buffer has said which ones: they are left alone for half an hour');
    await tick(t, slot * 6);
    assert.equal((await rowOf('next')).post_status, 'sent', `${n} broken, known within 20 minutes, ${slot} hours later`);
    assert.ok(server.queries.length <= 16 * n, `${server.queries.length} requests, ${n} broken`);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('posts Buffer fails at and names in one answer do not cost the others theirs', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  for (let i = 0; i < 40; i++) await post('p' + i, { status: 'sent', row: { created_at: 5 * DAY, checked_at: 2 * DAY } });
  const bad = new Set(['p3', 'p7', 'p11', 'p30']); // three in the first request, one in the second
  server.before = (q) => {
    const named = lookups(q).filter((x) => bad.has(x.id));
    return named.length ? Response.json({ data: null, errors: named.map((x) => ({ message: 'Internal server error', path: [x.alias] })) }) : null;
  };
  await syncPosts(pool);
  assert.deepEqual([await withNumbers(), server.queries.length], [36, 4]);
  await tick(t, 144);
  assert.ok(server.queries.length <= 24, server.queries.length + ' requests in a day');
  bad.clear();
  await tick(t, 144);
  assert.equal(await withNumbers(), 40);
});

test('after an outage the first post asked about may be a broken one: another one is asked about each time', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  for (const [i, id] of ['broken', 'good', 'due'].entries()) await post(id, { status: 'sent', row: { external_link: 'https://social.test/' + id, created_at: 5 * DAY, checked_at: (i + 1) * HOUR } });
  await query("UPDATE publish_log SET post_status='sending', external_link=NULL, due_at=now() WHERE buffer_post_id='due'");
  server.before = down;
  await syncPosts(pool);
  await tick(t, 6);
  server.before = (q) => (lookups(q).some((x) => x.id === 'broken') ? down() : null);
  await tick(t, 18);
  assert.equal((await rowOf('due')).post_status, 'sent');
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

test('one request a day: a publish without an answer is looked for before anything else', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await post('w', { status: 'scheduled', dueAt: '2026-12-30T08:00:00Z', row: { created_at: HOUR, checked_at: DAY } });
  useUp(2450, 25 * DAY);
  await syncPosts(pool);
  for (let i = 0; i < 3; i++) {
    await tick(t, 60);
    const ep = await episode();
    let made = 0;
    server.before = (q) => { if (!q.includes('createPost(') || made++) return null; server.resolve(q); throw new TypeError('fetch failed'); };
    assert.deepEqual((await publish(ep, ['ig'])).body.results.map((x: any) => x.status), ['uncertain']);
    await tick(t, 144);
    assert.deepEqual((await rowsOf(ep)).map((r) => r.status), ['sent'], `publish ${i + 1}: found within a day`);
  }
  // one that never reached Buffer does not keep the lookups from their turn
  server.before = (q) => { if (q.includes('createPost(')) throw new TypeError('fetch failed'); return null; };
  await publish(await episode(), ['ig']);
  server.queries = [];
  await tick(t, 6 * 144);
  assert.ok(count('post(input') >= 2 && count('posts(') >= 2, `${count('post(input')} lookups, ${count('posts(')} listings`);
});

test('one request a day: a post Buffer fails at does not hold up the others for good', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  for (const id of ['bad', 'w']) await post(id, { status: 'sending', row: { created_at: 30 * MIN, checked_at: 30 * MIN } });
  useUp(2450, 25 * DAY);
  server.before = (q) => { const x = lookups(q).find((l) => l.id === 'bad'); return x ? Response.json({ data: null, errors: [{ message: 'Internal server error', path: [x.alias] }] }, { headers: server.headers() }) : null; };
  await buffer.organization();
  Object.assign(server.posts.get('w')!, { status: 'sent' });
  await syncPosts(pool);
  await tick(t, 4 * 144);
  assert.equal((await rowOf('w')).post_status, 'sent');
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

test('a few requests a day: old posts Buffer refuses to show do not hold up the news about a new clip', async (t) => {
  await start(t, '2027-01-03T06:00:00Z');
  for (let i = 0; i < 10; i++) { await post('no' + i, { status: 'sent', row: { created_at: 20 * DAY, checked_at: 12 * DAY } }); server.denied.add('no' + i); }
  server.counted = Array.from({ length: 2950 }, (_, i) => Date.now() - 30 * DAY + i * DAY / 150); // 150 requests become free each day
  for (let day = 0; day < 3; day++) {
    const { body } = await publish(await episode(), ['ig'], 'shareNow');
    server.queries = [];
    await tick(t, 144);
    assert.equal((await rowOf(body.results[0].buffer_post_id)).post_status, 'sent', `clip ${day + 1}, a day later`);
  }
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
  for (const empties of [true, false]) { // whether the error costs the others in the same request their answer
    await start(t, '2026-12-10T08:00:00Z');
    const due = (id: string) => post(id, { status: 'sent', row: { post_status: 'sending', created_at: 4 * HOUR, checked_at: 7 * HOUR } });
    const hiccup = (id: string) => {
      let n = 0;
      server.before = (q) => {
        const x = lookups(q).find((l) => l.id === id);
        if (!x || n++) return null;
        return Response.json({ data: empties ? null : { ...server.resolve(q).data, [x.alias]: null }, errors: [{ message: 'Internal server error', path: [x.alias] }] });
      };
    };
    for (const id of ['a', 'b']) await due(id);
    hiccup('a');
    await syncPosts(pool);
    assert.deepEqual([(await rowOf('a')).post_status, (await rowOf('b')).post_status], ['sending', 'sent']);
    await syncPosts(pool, { force: true });
    assert.equal((await rowOf('a')).post_status, 'sent', 'a refresh asks again');
    for (const id of empties ? ['c'] : ['c', 'd']) await due(id);
    hiccup('c');
    await syncPosts(pool);
    assert.equal((await rowOf('c')).post_status, 'sending');
    await tick(t, 3);
    assert.equal((await rowOf('c')).post_status, 'sent');
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('a post Buffer refuses is recognised whatever the HTTP status or the code of the answer', async (t) => {
  const words = 'Account is not allowed to perform this action';
  for (const [code, message, extensions] of [[200, words], [400, words], [500, words], [200, words, { code: 'INTERNAL_SERVER_ERROR' }], [200, 'Nope', { code: 'FORBIDDEN' }]] as const) {
    const logs = await start(t, '2026-12-10T08:00:00Z');
    for (let i = 0; i < 6; i++) await post('p' + i, { status: 'sent', row: { created_at: 5 * DAY, checked_at: 2 * DAY } });
    server.before = (q) => { const x = lookups(q).find((l) => l.id === 'p2'); return x ? Response.json({ data: null, errors: [{ message, path: [x.alias], extensions }] }, { status: code }) : null; };
    await syncPosts(pool);
    assert.equal(await withNumbers(), 5, 'HTTP ' + code);
    assert.equal(server.queries.length, 2);
    assert.deepEqual(logs.error.mock.calls.map((c) => c.arguments), [['post sync', 'p2', message + (extensions ? ` [${extensions.code}]` : '')]], 'the log tells why, with the code that decided it');
    await tick(t, 120);
    assert.equal(server.queries.length, 2, 'a refusal is not asked about again within the day');
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('a post on its way that Buffer refuses to show: asked about again an hour later, and at least once a day', async (t) => {
  for (const [hours, within] of [[0, 1], [6 * 24, 30]]) {
    await start(t, '2026-12-10T08:00:00Z');
    await post('w', { status: 'sent', row: { post_status: 'sending', created_at: 5 * MIN, checked_at: 5 * MIN } });
    server.denied.add('w');
    await syncPosts(pool);
    for (let press = 0; press < 5; press++) await syncPosts(pool, { force: true }); // this does not make it longer
    server.queries = [];
    await tick(t, 4);
    assert.deepEqual(askedIds(), [], 'not within the hour');
    await tick(t, Math.max(0, hours * 6 - 4));
    server.denied.clear();
    await tick(t, within * 6);
    assert.equal((await rowOf('w')).post_status, 'sent', `refused for ${hours} hours`);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('posts Buffer refused to show for days: a refresh asks about them all, and one that answers brings back the others', async (t) => {
  for (const refresh of [true, false]) {
    await start(t, '2026-12-10T08:00:00Z');
    await post('new', { status: 'sent', channelId: 'tt', row: { channel_id: 'tt', post_status: 'sending', created_at: 5 * MIN, checked_at: 5 * MIN } });
    for (let i = 0; i < 6; i++) await post('tt' + i, { status: 'sent', channelId: 'tt', row: { channel_id: 'tt', external_link: 'https://social.test/tt' + i, created_at: 10 * DAY, checked_at: DAY } });
    server.denied = new Set(server.posts.keys()); // the channel has lost its connection
    await syncPosts(pool);
    await tick(t, 3.5 * 144); // the live ones are next asked about on the seventh day
    assert.equal(await withNumbers(), 0);
    server.denied.clear(); // the owner has repaired it
    if (refresh) assert.equal((await syncPosts(pool, { force: true }) as any).checked, 7);
    else await tick(t, 144 + 72);
    assert.deepEqual([(await rowOf('new')).post_status, await withNumbers()], ['sent', 7], refresh ? 'after a refresh' : 'within a day and a half');
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('a repaired channel, one post of which stays refused: a refresh brings back the others', async (t) => {
  for (const shape of SHAPES) for (const still of ['tt0', 'tt8', 'new']) {
    await start(t, '2026-12-10T08:00:00Z');
    server.shape = shape;
    for (let i = 0; i < 9; i++) for (const channel_id of ['ig', 'tt']) {
      await post(channel_id + i, { status: 'sent', channelId: channel_id, row: { channel_id, external_link: 'https://social.test/' + channel_id + i, created_at: 10 * DAY, checked_at: DAY } });
    }
    await post('new', { status: 'sent', channelId: 'tt', row: { channel_id: 'tt', post_status: 'sending', created_at: 5 * MIN, checked_at: 5 * MIN } });
    server.denied = new Set([...server.posts.keys()].filter((id) => !id.startsWith('ig')));
    await syncPosts(pool);
    await tick(t, 3 * 144);
    server.denied = new Set([still]);
    server.queries = [];
    let checked = (await syncPosts(pool, { force: true }) as any).checked;
    if (still === 'new') { // the post it asked about to find out is the one that stays refused: the next time it is another one
      assert.equal(count('post(input'), 2);
      checked = (await syncPosts(pool, { force: true }) as any).checked;
    }
    assert.equal(checked, 18, `${shape}, all but ${still}`);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('a refresh asks once per channel about refused posts, whoever has found them', async (t) => {
  for (const force of [false, true]) {
    await start(t, '2026-12-10T08:00:00Z');
    await episode();
    await buffer.channels(true);
    for (let i = 0; i < 20; i++) await post('p' + i, { status: 'sent', row: { external_link: 'https://social.test/p' + i, created_at: 10 * DAY, checked_at: DAY } });
    for (let i = 0; i < 12; i++) await post('gone' + i, { status: 'sent', row: { channel_id: i % 2 ? 'old1' : 'old2', external_link: 'https://social.test/g' + i, created_at: 10 * DAY, checked_at: DAY } });
    for (let i = 0; i < 12; i++) server.denied.add('gone' + i);
    for (let i = 0; i < 3; i++) { later(t, 10 * MIN); await syncPosts(pool, { force }); }
    assert.equal(await withNumbers(), 20);
    for (let press = 0; press < 6; press++) {
      server.queries = [];
      later(t, MIN);
      await syncPosts(pool, { force: true });
      assert.ok(server.queries.length <= 4, `${server.queries.length} requests: a listing, the live posts and one for each of two channels`);
    }
    server.queries = [];
    server.denied.clear();
    await tick(t, 2 * 144);
    assert.equal(await withNumbers(), 32, 'seen again two days later');
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('a request that fails as a whole: finding out whether Buffer is down does not take more than one more', async (t) => {
  for (const code of [400, 200]) {
    await start(t, '2026-12-10T08:00:00Z');
    for (let i = 0; i < 30; i++) await post('live' + i, { status: 'sent', row: { external_link: 'https://social.test/' + i, created_at: 5 * DAY, checked_at: 2 * DAY } });
    server.before = (q) => (q.includes('post(input') ? Response.json({ errors: [{ message: 'Cannot query field "metricsUpdatedAt" on type "Post".', extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } }] }, { status: code }) : null);
    await syncPosts(pool);
    assert.deepEqual(server.queries.map((q) => lookups(q).length), [25, 25, 1], 'with and without numbers, then one more post');
    await tick(t);
    assert.deepEqual(server.queries.slice(3).map((q) => lookups(q).map((x) => x.metrics)), [[true], [false]], 'in the pause: one post, with and without numbers');
    server.before = null;
    await tick(t, 6);
    assert.equal(status().metrics_available, true);
    assert.equal(await withNumbers(), 30);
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

test('a passing "not found" about a waiting post does not take it off the page', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await post('w', { status: 'scheduled', dueAt: '2026-12-12T08:00:00Z', row: { created_at: 2 * DAY, checked_at: 13 * HOUR } });
  const real = server.posts.get('w')!, missing = (q: string) => { const x = lookups(q).find((l) => l.id === 'w'); return x ? Response.json({ data: null, errors: [{ message: 'Post not found', path: [x.alias], extensions: { code: 'NOT_FOUND' } }] }) : null; };
  for (const once of [() => { server.before = missing; }, () => { server.posts.delete('w'); }]) {
    once();
    await syncPosts(pool);
    assert.equal((await rowOf('w')).post_status, 'scheduled', 'asked again before it counts');
    server.before = null;
    server.posts.set('w', real);
    server.queries = [];
    await tick(t);
    assert.deepEqual([askedIds(), (await rowOf('w')).post_status], [['w'], 'scheduled']);
    later(t, 13 * HOUR);
  }
  // twice in a row, a round apart: it was deleted inside Buffer, and nobody asks about it any more
  server.posts.delete('w');
  await syncPosts(pool);
  await tick(t);
  assert.equal((await rowOf('w')).post_status, 'deleted');
  server.queries = [];
  await tick(t, 100);
  assert.ok(!askedIds().includes('w'));
});

test('"not found" as an error means the same as no post, and says nothing about one that is live', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  const hidden = new Set<string>();
  server.before = (q) => { const x = lookups(q).find((l) => hidden.has(l.id)); return x ? Response.json({ data: null, errors: [{ message: 'Post not found', path: [x.alias], extensions: { code: 'NOT_FOUND' } }] }) : null; };
  const id = (await publish(await episode(), ['ig'], 'shareNow')).body.results[0].buffer_post_id;
  hidden.add(id); // not known to Buffer yet, and the owner presses refresh right away
  await syncPosts(pool, { force: true });
  hidden.clear();
  await tick(t);
  assert.equal((await rowOf(id)).post_status, 'sent', 'the next round asks again');
  await post('dropped', { status: 'scheduled', dueAt: '2026-12-10T09:00:00Z', row: { created_at: 2 * DAY, checked_at: 13 * HOUR } });
  await post('old', { status: 'sent', row: { external_link: 'https://social.test/old', created_at: 40 * DAY, checked_at: DAY } }); // the Free plan shows 30 days
  hidden.add('dropped').add('old');
  for (const id of hidden) server.posts.delete(id); // the list does not show them either
  later(t, 6 * HOUR);
  await syncPosts(pool);
  await tick(t);
  assert.deepEqual([(await rowOf('dropped')).post_status, (await rowOf('old')).post_status], ['deleted', 'sent']);
  server.queries = [];
  await tick(t, 144);
  assert.ok(!askedIds().includes('dropped'));
  assert.equal((await rowOf('old')).post_status, 'sent', 'however often Buffer says so');
  // only when it is about the post: its channel may be missing, or everything
  for (const [i, error] of [(path: string[]) => ({ message: 'Channel not found', path }), () => ({ message: 'Not found' }), (path: string[]) => ({ message: 'You are not allowed to see this', path })].entries()) {
    await post('w' + i, { status: 'scheduled', dueAt: new Date().toISOString(), row: { created_at: DAY, checked_at: 13 * HOUR } });
    server.before = (q) => { const x = lookups(q).find((l) => l.id === 'w' + i); return x ? Response.json({ data: null, errors: [error([x.alias])] }) : null; };
    await syncPosts(pool);
    await tick(t, 7);
    assert.ok(askedIds().filter((id) => id === 'w' + i).length >= 2);
    assert.equal((await rowOf('w' + i)).post_status, 'scheduled');
  }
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
  // numbers that were counted a request later than the credits still include them
  const spent = (await read({ ratelimit: '"30d";r=4998;t=864000', 'ratelimit-policy': '"30d";q=8000;w=2592000', 'buffer-ratelimit-credits': '5000' }));
  assert.deepEqual([spent.quota.windows[0].remaining, spent.quota.windows[0].limit, spent.background_wait?.until], [0, 3000, '2027-01-03T10:00:00.000Z']);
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

test('the newest posts come first in the list of what is out, whatever order Buffer would choose', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await buffer.channels(true);
  for (let i = 0; i < 150; i++) server.posts.set('by-hand-' + i, { status: 'sent', channelId: 'ig', createdAt: new Date(Date.now() - DAY - i * HOUR).toISOString() });
  const ep = await episode();
  server.posts.set('also-by-hand', { status: 'sent', channelId: 'ig', source: `https://media.cloudbath.co/${ep}.mp4`, createdAt: new Date().toISOString() });
  assert.deepEqual((await publish(ep, ['ig'])).body.results.map((x: any) => x.status), ['skipped']);
  assert.equal(count('posts('), count('sort:'));
});

test('a hiccup or an outage does not hide the newest posts: a clip that is in Buffer already is not posted again', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await buffer.channels(true);
  for (let i = 0; i < 150; i++) server.posts.set('by-hand-' + i, { status: 'sent', channelId: 'ig', createdAt: new Date(Date.now() - DAY - i * HOUR).toISOString() });
  for (const [name, answer] of Object.entries({ 'without words': down, 'with some': () => Response.json({ data: null, errors: [{ message: 'Internal server error' }] }) })) {
    const ep = await episode();
    server.posts.set('also-by-hand-' + name, { status: 'sent', channelId: 'ig', source: `https://media.cloudbath.co/${ep}.mp4`, createdAt: new Date().toISOString() });
    server.before = (q) => (q.includes('posts(') ? answer() : null);
    assert.equal((await publish(ep, ['ig'])).status, 502, name);
    server.before = null;
    assert.deepEqual((await publish(ep, ['ig'])).body.results.map((x: any) => x.status), ['skipped'], 'after an outage ' + name);
  }
  const ep = await episode();
  server.posts.set('also-by-hand', { status: 'sent', channelId: 'ig', source: `https://media.cloudbath.co/${ep}.mp4`, createdAt: new Date().toISOString() });
  let hiccups = 1;
  server.before = (q) => (q.includes('posts(') && hiccups-- > 0 ? down() : null);
  assert.deepEqual((await publish(ep, ['ig'])).body.results.map((x: any) => x.status), ['skipped'], 'a hiccup');
  // it fails at the newest twice, but not at the list in between, which is no substitute, not even right after a restart
  for (const answer of [down, () => Response.json({ data: null, errors: [{ message: 'Internal server error' }] })]) {
    buffer.resetForTests();
    let tries = 0;
    server.before = (q) => (q.includes('posts(') && [1, 3].includes(++tries) ? answer() : null);
    assert.equal((await publish(ep, ['ig'])).status, 502, 'two hiccups');
    assert.deepEqual((await publish(ep, ['ig'])).body.results.map((x: any) => x.status), ['skipped'], 'and then none');
  }
  // nor when the background had the same bad luck hours before: two hiccups are no trouble that lasts
  buffer.resetForTests();
  await buffer.channels(true);
  server.before = (q) => (q.includes('sort:') ? down() : null);
  server.queries = [];
  await tick(t, 40);
  assert.ok(count('sort:') && count('posts(') > count('sort:'), 'the background got the other list');
  later(t, 5 * HOUR);
  let tries = 0;
  server.before = (q) => (q.includes('posts(') && [1, 3].includes(++tries) ? down() : null);
  const stopped = await publish(ep, ['ig']);
  assert.equal(stopped.status, 502, 'two hiccups hours after another');
  assert.match(stopped.body.error, /เช็กไม่ได้ว่าคลิปนี้.*3 ครั้ง.*3 ชั่วโมง.*ดูใน Buffer.*ยังไม่ได้โพสต์/);
  // Buffer may leave posts this key may not see out of a full page: what is missing from it is behind it
  buffer.resetForTests();
  hiccups = 1;
  server.before = (q) => {
    if (!q.includes('posts(')) return null;
    if (hiccups-- > 0) return down();
    const all = server.resolve(q);
    if (!q.includes('sort:')) all.data.posts.edges.splice(0, 10);
    return Response.json(all);
  };
  assert.deepEqual((await publish(ep, ['ig'])).body.results.map((x: any) => x.status), ['skipped'], 'a page with gaps');
  // the quota runs out before the newest can be asked for again: nothing is posted on the strength of the other list
  const quota = () => Response.json({ errors: [{ message: 'Too many requests', extensions: { code: 'RATE_LIMIT_EXCEEDED', window: '15m' } }] }, { status: 429, headers: { 'Retry-After': '60' } });
  let lists = 0;
  buffer.resetForTests();
  server.before = (q) => (q.includes('posts(') ? [down, () => null, quota][lists++]() : null);
  const refused = await publish(ep, ['ig']);
  assert.equal(refused.status, 502);
  assert.match(refused.body.error, /จำกัดจำนวนคำขอ/);
  assert.equal(lists, 3);
  assert.equal(count('createPost('), 0);
});

test('after an outage Buffer is asked for the newest posts again, even when it fails at them once more', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await buffer.channels(true);
  const ep = await episode();
  for (let i = 0; i < 150; i++) server.posts.set('by-hand-' + i, { status: 'sent', channelId: 'ig', createdAt: new Date(Date.now() - DAY - i * HOUR).toISOString() });
  server.posts.get('by-hand-149')!.source = `https://media.cloudbath.co/${ep}.mp4`;
  const lists = async (ticks: number) => { server.queries = []; await tick(t, ticks); return server.queries.filter((q) => q.includes('posts(')).map((q) => q.includes('sort:')); };
  server.before = (q) => (q.includes('posts(') ? down() : null);
  await syncPosts(pool);
  let refusals = 1;
  server.before = (q) => (q.includes('sort:') && refusals-- > 0 ? Response.json({ data: null, errors: [{ message: 'An unexpected error occurred' }] }) : null);
  assert.deepEqual(await lists(4), [false, true]);
  assert.equal((await rowsOf(ep)).length, 1, 'what is in the other list is seen');
  assert.deepEqual(await lists(36), [true], 'six hours later');
});

test('a publish whose answer got lost in an outage is found right after it, however many posts there are and however few requests', async (t) => {
  for (const few of [false, true]) {
    await start(t, '2026-12-10T08:00:00Z');
    await buffer.channels(true);
    if (!few) for (let i = 0; i < 150; i++) server.posts.set('by-hand-' + i, { status: 'sent', channelId: 'ig', createdAt: new Date(Date.now() - DAY - i * HOUR).toISOString() });
    const ep = await episode();
    server.before = (q) => { if (q.includes('createPost(')) server.resolve(q); return /createPost\(|posts?\(/.test(q) && server.posts.has('made-1') ? down() : null; };
    assert.equal((await publish(ep, ['ig'])).body.results[0].status, 'uncertain');
    await tick(t, 30);
    assert.equal((await rowsOf(ep))[0].status, 'pending');
    if (few) useUp(2450, 25 * DAY); // one request a day for the background from now on
    server.before = null;
    later(t, few ? DAY : 6 * HOUR); // the longest pause, or so long that Buffer has not sorted a list for a day
    await tick(t, 2);
    assert.deepEqual((await rowsOf(ep)).map((r) => [r.status, r.buffer_post_id]), [['sent', 'made-1']], few ? 'one request a day' : 'many posts');
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('a Buffer that does not sort the list stops a publish for a few hours at most, and only when a post may be missing from its own list', async (t) => {
  const errors = (message: string, code: string) => ({ errors: [{ message, extensions: { code } }] });
  for (const [name, [pause, answer]] of Object.entries<[number, () => Response]>({
    'it says something': [0, () => Response.json({ data: null, ...errors('An unexpected error occurred', 'UNEXPECTED') })],
    'it says nothing': [0, () => new Response('Bad Request', { status: 400 })],
    'it fails at it': [1, () => Response.json(errors('Internal server error', 'INTERNAL_SERVER_ERROR'), { status: 500 })],
    'it does not answer': [1, () => { throw new TypeError('fetch failed'); }],
  })) {
    const logs = await start(t, '2026-12-10T08:00:00Z');
    await buffer.channels(true);
    const lists = async (expected: string | number = 'sent', clip?: string) => {
      server.queries = [];
      const { status, body } = await publish(clip ?? await episode(), ['ig']);
      assert.equal(body.results?.[0].status ?? status, expected, name);
      return server.queries.filter((q) => q.includes('posts(')).map((q) => q.includes('sort:'));
    };
    const told = () => logs.error.mock.calls.filter((c) => /newest posts first/.test(String(c.arguments[0]))).length;
    const pauses = () => (globalThis.setTimeout as any).mock.calls.filter((c: any) => c.arguments[1] === 1500).length;
    const old = (n: number) => { for (let i = 0; i < n; i++) server.posts.set('by-hand-' + i, { status: 'sent', channelId: 'ig', createdAt: new Date(Date.now() - DAY - i * HOUR).toISOString() }); };
    const trouble = (q: string) => (q.includes('sort:') ? answer() : null);
    server.before = trouble;
    old(79);
    assert.deepEqual(await lists(), [true, false], name + ', nothing is missing from a list that is far from full');
    assert.equal(told(), 1, 'the log tells');
    assert.equal(pauses(), pause, 'time for a hiccup to pass');
    buffer.resetForTests();
    // with the one just published it is eighty: three hours of nothing else
    assert.deepEqual(await lists(502), [true, false, true], name + ', the newest may be missing');
    assert.equal(pauses(), 2 * pause, 'just once');
    for (const _ of [1, 2, 3]) await lists(502);
    later(t, 3 * HOUR - MIN);
    assert.deepEqual(await lists(502), [true, false, true], name + ', nearly three hours later');
    later(t, 2 * MIN);
    assert.deepEqual(await lists(), [true, false, true], name + ', three hours later');
    later(t, 3 * DAY);
    assert.deepEqual(await lists(), [true, false, true], name + ', days later');
    server.before = null;
    assert.deepEqual(await lists(), [true], name + ', and now it does');
    server.before = trouble;
    for (const _ of [1, 2, 3]) assert.deepEqual(await lists(502), [true, false, true], name + ', the time starts anew');
    server.before = null;
    await lists();
    // and three failed publishes
    server.before = trouble;
    await lists(502);
    later(t, 20 * HOUR);
    assert.deepEqual(await lists(502), [true, false, true], name + ', the second time that day');
    assert.deepEqual(await lists(), [true, false, true], name + ', the third');
    // an earlier trouble says nothing about this one
    server.before = null;
    await lists();
    server.before = trouble;
    for (const _ of [1, 2, 3]) await lists(502);
    later(t, DAY + MIN);
    for (const _ of [1, 2, 3]) assert.deepEqual(await lists(502), [true, false, true], name + ', a day later');
    // Buffer gives no list at all: it is not about the order
    server.before = null;
    await lists();
    const before = told();
    server.before = (q) => (q.includes('posts(') ? answer() : null);
    for (const _ of [1, 2, 3]) assert.deepEqual(await lists(502), [true, false], name);
    assert.equal(told(), before);
    later(t, 4 * HOUR);
    server.before = trouble;
    assert.deepEqual(await lists(502), [true, false, true], name + ', an outage is no proof');
    // its own order has the newest first anyway
    server.before = (q) => trouble(q) ?? (q.includes('posts(') ? Response.json(server.resolve(q.replace('filter:', 'sort: [{field: createdAt, direction: desc}], filter:'))) : null);
    buffer.resetForTests();
    assert.deepEqual(await lists(), [true, false], name + ', the newest come first');
    const clip = await episode();
    server.posts.set('also-by-hand', { status: 'sent', channelId: 'ig', source: `https://media.cloudbath.co/${clip}.mp4`, createdAt: new Date().toISOString() });
    assert.deepEqual((await lists('skipped', clip)).slice(0, 2), [true, false], name + ', and are looked at');
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('a Buffer that does not know the order stops no publish: its own list is all there is', async (t) => {
  for (const message of ['Field "sort" is not defined by type "PostsInput".', 'Value "createdAt" does not exist in "Fields" enum.', 'Unknown argument: direction', 'Enum "Order" cannot represent value: desc',
    'Expected value of type "PostSortInput"', 'Argument sort has an invalid value', 'sort is not supported here']) {
    await start(t, '2026-12-10T08:00:00Z');
    await buffer.channels(true);
    for (let i = 0; i < 150; i++) server.posts.set('by-hand-' + i, { status: 'sent', channelId: 'ig', createdAt: new Date(Date.now() - DAY - i * HOUR).toISOString() });
    let answers = Infinity;
    server.before = (q) => (q.includes('sort:') && answers-- > 0 ? Response.json({ errors: [{ message, extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } }] }, { status: 400 }) : null);
    const asked = async (ep: string) => {
      server.queries = [];
      const { body } = await publish(ep, ['ig']);
      return [body.results.map((x: any) => x.status).join(), ...server.queries.filter((q) => q.includes('posts(')).map((q) => q.includes('sort:'))].slice(0, 4);
    };
    assert.deepEqual(await asked(await episode()), ['sent', true, false, true], message);
    const old = await episode(), fresh = await episode();
    server.posts.get('by-hand-149')!.source = `https://media.cloudbath.co/${old}.mp4`;
    server.posts.set('also-by-hand', { status: 'sent', channelId: 'ig', source: `https://media.cloudbath.co/${fresh}.mp4`, createdAt: new Date().toISOString() });
    assert.equal((await asked(old))[0], 'skipped', 'what is in it counts');
    // saying so once and sorting the next moment is no "no"
    answers = 1;
    assert.deepEqual(await asked(fresh), ['skipped', true, false, true], message);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('an error that only happens to name a part of the order is trouble like any other', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await buffer.channels(true);
  for (let i = 0; i < 150; i++) server.posts.set('by-hand-' + i, { status: 'sent', channelId: 'ig', createdAt: new Date(Date.now() - DAY - i * HOUR).toISOString() });
  const ep = await episode();
  server.posts.set('also-by-hand', { status: 'sent', channelId: 'ig', source: `https://media.cloudbath.co/${ep}.mp4`, createdAt: new Date().toISOString() });
  for (const [status, message] of [
    [500, 'Executor error during find command :: caused by :: Sort exceeded memory limit of 104857600 bytes'],
    [200, 'Executor error during find command :: caused by :: Sort exceeded memory limit of 104857600 bytes'],
    [200, 'select * from posts order by created_at desc - canceling statement due to statement timeout'],
    [200, 'Cannot return null for non-nullable field Post.createdAt.'],
    [503, 'The sorting service sent an invalid answer'],
    [200, 'Something went wrong: invalid sort key'],
    [200, 'Invalid request'],
  ] as const) {
    server.before = (q) => (q.includes('sort:') ? Response.json({ data: null, errors: [{ message }] }, { status }) : null);
    assert.equal((await publish(ep, ['ig'])).status, 502, status + ' ' + message);
    server.before = null;
    assert.deepEqual((await publish(ep, ['ig'])).body.results.map((x: any) => x.status), ['skipped']);
  }
});

test('a Buffer that sorts for the background but not for a publish does not stop publishing for good', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await buffer.channels(true);
  for (let i = 0; i < 150; i++) server.posts.set('by-hand-' + i, { status: 'sent', channelId: 'ig', createdAt: new Date(Date.now() - DAY - i * HOUR).toISOString() });
  const ep = await episode();
  server.before = (q) => (q.includes('sort:') && q.includes('channelIds') ? down() : null);
  for (const _ of [1, 2]) {
    server.queries = [];
    await tick(t, 40);
    assert.ok(count('sort:'), 'the background goes on');
    assert.equal((await publish(ep, ['ig'])).status, 502);
  }
  await tick(t, 40);
  assert.deepEqual((await publish(ep, ['ig'])).body.results.map((x: any) => x.status), ['sent']);
});

test('after a restart the only request of the day may be spent on something else: the newest posts are asked for in the next', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await buffer.channels(true);
  for (let i = 0; i < 150; i++) server.posts.set('by-hand-' + i, { status: 'sent', channelId: 'ig', createdAt: new Date(Date.now() - DAY - i * HOUR).toISOString() });
  const ep = await episode();
  server.before = (q) => { if (!q.includes('createPost(')) return null; server.resolve(q); return down(); };
  assert.equal((await publish(ep, ['ig'])).body.results[0].status, 'uncertain');
  server.before = null;
  useUp(2450, 25 * DAY); // one request a day for the background
  buffer.resetForTests();
  resetSyncForTests();
  for (const asked of ['organizations', 'sort:']) {
    server.queries = [];
    await tick(t, 2);
    assert.deepEqual(server.queries.map((q) => q.includes(asked)), [true], asked);
    later(t, DAY);
  }
  assert.equal((await rowsOf(ep))[0].status, 'sent');
});

test('while Buffer does not sort, one request a day is enough to find a publish whose answer got lost, or a clip posted by hand', async (t) => {
  for (const byHand of [false, true]) {
    await start(t, '2026-12-10T08:00:00Z');
    await buffer.channels(true);
    useUp(2450, 25 * DAY); // one request a day for the background
    await buffer.channels(true);
    server.before = (q) => { if (q.includes('sort:')) return down(); if (!q.includes('createPost(')) return null; server.resolve(q); return down(); };
    const ep = await episode();
    if (byHand) {
      await post('earlier', { status: 'sent', row: { channel_name: 'Test instagram', created_at: 40 * DAY, checked_at: HOUR } });
      server.posts.set('made-1', { status: 'sent', channelId: 'ig', source: `https://media.cloudbath.co/${ep}.mp4` });
      later(t, DAY);
      await tick(t, 2); // finds out that Buffer does not sort
      assert.equal(count('sort:'), 1);
    } else assert.equal((await publish(ep, ['ig'])).body.results[0].status, 'uncertain');
    server.queries = [];
    const days = byHand ? 3 : 1; // a clip posted by hand takes turns with the numbers of the live posts
    for (let i = 0; i < days; i++) { later(t, DAY); await tick(t, 2); }
    assert.equal(server.queries.length, days);
    assert.deepEqual((await rowsOf(ep)).map((r) => [r.status, r.buffer_post_id]), [['sent', 'made-1']], byHand ? 'posted by hand' : 'answer lost');
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('with one request a day the two lists take turns: a post that Buffer\'s own order hides is found once Buffer sorts again', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await buffer.channels(true);
  for (let i = 0; i < 150; i++) server.posts.set('by-hand-' + i, { status: 'sent', channelId: 'ig', createdAt: new Date(Date.now() - DAY - i * HOUR).toISOString() });
  const ep = await episode(), other = await episode();
  server.posts.get('by-hand-149')!.source = `https://media.cloudbath.co/${other}.mp4`;
  server.before = (q) => { if (!q.includes('createPost(')) return null; server.resolve(q); return down(); };
  assert.equal((await publish(ep, ['ig'])).body.results[0].status, 'uncertain');
  useUp(2450, 25 * DAY);
  await buffer.channels(true);
  server.before = (q) => (q.includes('sort:') ? down() : null);
  const lists: boolean[] = [];
  for (let day = 1; day < 12 && lists.length < 5; day++) {
    if (lists.length === 3) server.before = null;
    server.queries = [];
    later(t, DAY);
    await tick(t, 2);
    assert.equal(server.queries.length, 1);
    lists.push(...server.queries.filter((q) => q.includes('posts(')).map((q) => q.includes('sort:')));
    assert.equal((await rowsOf(other)).length, lists.length < 2 ? 0 : 1, 'what is in the list is seen');
    assert.equal((await rowsOf(ep))[0].status, lists.length < 5 ? 'pending' : 'sent', 'day ' + day);
  }
  assert.deepEqual(lists, [true, false, true, false, true]);
});

test('the look five seconds after publishing asks only about what Buffer has not just said', async (t) => {
  await start(t, '2026-12-10T08:00:00Z');
  await buffer.channels(true);
  const now = async (tell: boolean) => {
    server.before = tell ? null : (q) => {
      if (!q.includes('createPost(')) return null;
      const { data } = server.resolve(q);
      delete data.createPost.post.status;
      return Response.json({ data }, { headers: server.headers() });
    };
    const id = (await publish(await episode(), ['ig'], 'shareNow')).body.results[0].buffer_post_id;
    server.queries = [];
    later(t, 5000);
    looks.pop()!();
    for (let i = 0; i < 40 && (await rowOf(id)).post_status !== 'sent'; i++) await new Promise((r) => setTimeout(r, 10));
    return [askedIds(), (await rowOf(id)).post_status, id];
  };
  const [asked, state, id] = await now(false);
  assert.deepEqual([asked, state], [[id], 'sent']);
  assert.deepEqual((await now(true)).slice(0, 2), [[], 'sending'], 'the next round asks');
});
