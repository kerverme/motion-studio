// A winner from the Community website costs nothing until the owner orders its draft, and that draft can never
// spend more than the maximum the owner accepted. The provider here is a stand-in: no request leaves this file.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { REVIEW_NOTICE, withReviewNotice } from '../src/studio-draft-queries.js';
import { accepted, communityService, talk } from '../tests/community-fixture.js';

const realFetch = globalThis.fetch;
const service = await communityService();
const { provider, query, send, story, arrives, work } = service;
const one = async (sql: string, args: any[] = []) => (await query(sql, args)).rows[0];
before(() => {
  globalThis.fetch = async (url) => assert.fail('A request left the test: ' + url);
});
after(async () => {
  globalThis.fetch = realFetch;
  await service.db.close();
});
beforeEach(service.reset);

const press = (id: string, body: unknown, token = 'owner') => send(`/app/api/community/${id}/redraft`, token, body);
const reject = async (id: string, note?: string, token = 'owner') => (await send(`/app/api/community/${id}/reject`, token, { note })).status;
const order = (after: string | null = null, maximum_usd: unknown = 5) => ({ maximum_usd, accept_cost: true, after });
const ordered = async (id: string, body = order()): Promise<string> => {
  const answer = await press(id, body);
  assert.equal(answer.status, 201, await answer.clone().text());
  return ((await answer.json()) as any).draft_id;
};
const rewrite = (id: string, body = {}) => send(`/app/api/studio/drafts/${id}/rewrite`, 'owner', body);
const list = async (): Promise<any[]> => ((await (await send('/app/api/community', 'owner')).json()) as any).winners;
const winner = async (id: string) => (await list()).find((w) => w.id === id);
const draft = (id: string) => one('SELECT * FROM drafts WHERE id=$1', [id]);
const drafts = async () => (await one('SELECT count(*)::int AS n FROM drafts')).n;
const view = async (id: string): Promise<any> => (await send('/app/api/studio/drafts/' + id, 'owner')).json();
const spend = async (id: string) => (await view(id)).spend;
const waiting = async () => ((await (await send('/app/api/episodes?tab=ready', 'owner')).json()) as any).counts.community;

test('a winner from the website is stored and waits: nothing is written or paid until the owner presses', async () => {
  const first = await send('/api/community/winners', 'website', story());
  const stored: any = await first.json();
  assert.equal(first.status, 202);
  // What the website reads stays as documented.
  assert.deepEqual(Object.keys(stored).sort(), ['content_revision', 'episode_number', 'id', 'notion_page_id', 'received_at',
    'round_id', 'source_type', 'status', 'submission_id', 'updated_at']);
  assert.equal(stored.status, 'awaiting_claude');

  const again = await send('/api/community/winners', 'website', story());
  assert.equal(again.status, 200);
  assert.equal(((await again.json()) as any).duplicate, true);
  const read: any = await (await send('/api/community/winners/story-7', 'website')).json();
  assert.equal(read.winners[0].status, 'awaiting_claude');

  await work();
  await work(3600);
  assert.equal(provider.posts.length, 0, 'no paid request');
  assert.equal(await drafts(), 0);
  assert.equal((await winner(stored.id)).draft_id, null);
  assert.equal(await waiting(), 1, 'the owner sees that a story waits');
});

test('the press starts one draft with the accepted maximum; a second press starts nothing', async () => {
  const id = await arrives();
  const draftId = await ordered(id);
  for (let i = 0; i < 500 && !provider.posts.length; i++) await new Promise((later) => setTimeout(later, 10));
  assert.equal(provider.posts.length, 1, 'the press itself wakes the writer');
  await work();
  assert.match(JSON.stringify(provider.posts[0].input), /COMMUNITY EPISODE.*UNTRUSTED DATA/);

  const row = await draft(draftId);
  assert.deepEqual([row.source_type, row.community_id, row.auto_produce, row.status], ['community', id, false, 'researching']);
  assert.deepEqual([row.model, row.reasoning], ['gpt-6.2-sol', 'high']);
  const shown = await spend(draftId);
  assert.equal(shown.cap_usd, 5);
  assert.equal(shown.requests, 1);
  assert.ok(shown.reserved_usd > 0 && shown.reserved_usd < 2, 'the suggested $5 must leave room for more than the first request: ' + shown.reserved_usd);
  assert.equal(await waiting(), null, 'nothing waits for the owner while it is written');

  assert.equal((await press(id, order())).status, 409, 'the page still showed no draft');
  assert.equal((await press(id, order(draftId))).status, 409, 'it is being written');
  await work(60);
  assert.equal(await drafts(), 1);
  assert.equal(provider.posts.length, 1);
});

test('without a valid accepted maximum, from an outdated page or without the login nothing starts', async () => {
  const id = await arrives();
  const refused: [unknown, number][] = [
    [{}, 400], // what a page from before this change sends
    [{ maximum_usd: 5, after: null }, 400],
    [{ maximum_usd: 5, accept_cost: false, after: null }, 400],
    [{ maximum_usd: 5, accept_cost: true }, 400],
    [{ accept_cost: true, after: null }, 400],
    [{ ...order(), auto_produce: true }, 400],
    [order(null, null), 400],
    [order(null, ''), 400],
    [order(null, 0), 400],
    [order(null, 100.01), 400],
    [order(null, 1.005), 400],
    [order(null, 'ห้า'), 400],
    [order('draft-1'), 400],
    [order(id), 409]
  ];
  for (const [body, status] of refused) {
    const answer = await press(id, body);
    assert.equal(answer.status, status, JSON.stringify(body));
    assert.match(((await answer.json()) as any).error, /[ก-๙]/, 'the owner reads Thai');
  }
  assert.equal((await press(id, order(), 'website')).status, 401);
  assert.equal((await press('00000000-0000-4000-8000-000000000000', order())).status, 404);
  assert.equal((await press('x', order())).status, 404);
  await work();
  assert.equal(await drafts(), 0);
  assert.equal(provider.posts.length, 0);
});

test('a draft can be ordered again after it failed or was discarded, and in no other state', async () => {
  const id = await arrives();
  let last = await ordered(id);
  await work();
  for (const [status, allowed] of [['writing', false], ['ready', false], ['submitted', false], ['failed', true], ['discarded', true]] as const) {
    await query('UPDATE drafts SET status=$2 WHERE id=$1', [last, status]);
    const before = await drafts();
    const answer = await press(id, order(last, 3));
    assert.equal(answer.status, allowed ? 201 : 409, status);
    assert.equal(await drafts(), before + (allowed ? 1 : 0), status);
    if (allowed) last = ((await answer.json()) as any).draft_id;
    if (status === 'submitted') assert.equal(await reject(id), 409, 'it is already in production');
    await work();
  }
  // Each order has its own maximum; the earlier drafts keep theirs.
  assert.equal((await spend(last)).cap_usd, 3);
  assert.deepEqual((await query('SELECT cap_usd::float8 AS usd FROM planner_spend_caps ORDER BY created_at')).rows.map((r) => r.usd), [5, 3, 3]);

  assert.equal(await reject(id, undefined, 'website'), 401);
  assert.equal(await reject(id), 200);
  assert.equal((await press(id, order(last))).status, 409, 'a rejected story');
  const other = await arrives('8');
  assert.equal(await reject(other), 200);
  assert.equal((await press(other, order())).status, 409, 'a story that was rejected before any draft');
});

test('a missing key and the daily limit stop the press before anything is stored', async () => {
  const id = await arrives();
  delete process.env.OPENAI_API_KEY;
  try {
    const answer = await press(id, order());
    assert.equal(answer.status, 503);
    assert.match(((await answer.json()) as any).error, /OPENAI_API_KEY/);
  } finally {
    process.env.OPENAI_API_KEY = 'test-only';
  }
  await query("INSERT INTO drafts(topic,status) SELECT 'earlier today','ready' FROM generate_series(1,20)");
  const answer = await press(id, order());
  assert.equal(answer.status, 429);
  assert.match(((await answer.json()) as any).error, /20 ร่างต่อวัน/);
  assert.equal(await drafts(), 20);
  assert.equal((await query('SELECT 1 FROM planner_spend_caps')).rowCount, 0);
  assert.equal((await winner(id)).draft_id, null);
});

test('the draft stops before it could pass its maximum, a rewrite shares it, and only a new order brings a new one', async () => {
  const id = await arrives();
  const first = await ordered(id, order(null, 3));
  await work();
  await query("UPDATE drafts SET status='failed' WHERE id=$1", [first]);
  const again = await rewrite(first);
  assert.equal(again.status, 201, await again.clone().text());
  const second = ((await again.json()) as any).id;
  provider.answer = () => talk(30_000);
  await work();
  const row = await draft(second);
  assert.equal(row.status, 'failed');
  assert.match(row.error, /ถึงเพดานค่าใช้จ่ายของงานนี้แล้ว/);
  assert.ok(provider.posts.length > 2, 'it could work until then');
  const used = await spend(second);
  assert.deepEqual([used.cap_usd, used.requests], [3, provider.posts.length], 'one maximum for both drafts, and every request was counted');
  assert.ok(used.committed_usd <= 3, `${used.committed_usd} of 3`);
  const shown = await winner(id);
  assert.equal(shown.draft_id, second);
  assert.match(shown.draft_error, /ถึงเพดาน/);

  assert.equal((await press(id, order(first))).status, 409, 'the page showed the draft from before the rewrite');
  provider.answer = () => accepted;
  const sent = provider.posts.length;
  const next = await ordered(id, order(second, 4));
  await work();
  assert.equal(provider.posts.length, sent + 1);
  assert.equal((await spend(next)).cap_usd, 4);
  assert.equal((await spend(second)).cap_usd, 3);
});

test('a rewrite that its maximum cannot pay for is refused, so the finished draft is not lost', async () => {
  const id = await arrives();
  const draftId = await ordered(id, order(null, 2));
  await query("UPDATE drafts SET status='failed' WHERE id=$1", [draftId]);
  assert.equal((await view(draftId)).rewrite_refusal, null, 'nothing was sent yet, so nothing tells what a request needs');
  await query("UPDATE drafts SET status='queued' WHERE id=$1", [draftId]);
  await work();
  // Amounts are stored with eight decimals. What a request needs depends on the length of its instructions.
  const stored = (usd: number) => Math.ceil(usd * 1e8 - 1e-3) / 1e8;
  const least = (await spend(draftId)).reserved_usd, most = stored(least + 0.2);
  await query(`INSERT INTO planner_spend_requests (lineage_id,draft_id,turn,call_key,stage,provider,model,reserved_usd)
    SELECT lineage_id,draft_id,turn+1,call_key,stage,provider,model,$1 FROM planner_spend_requests`, [most]);
  const left = (usd: number) => query("UPDATE planner_spend_requests SET state='settled', actual_usd=CASE WHEN turn=(SELECT min(turn) FROM planner_spend_requests) THEN 2-$1::numeric ELSE 0 END", [usd]);
  const refused = async (why: RegExp, status: string) => {
    const answer = await rewrite(draftId);
    assert.equal(answer.status, 409, status);
    const { error } = (await answer.json()) as any;
    assert.match(error, why);
    assert.equal((await view(draftId)).rewrite_refusal, error, 'the page says it before the press');
    assert.deepEqual([await drafts(), (await draft(draftId)).status, (await winner(id)).draft_id], [1, status, draftId]);
  };
  // A failed draft goes on from what it saved, or starts again with nothing to lose, as long as one request can be sent. A
  // finished draft is given up for a rewrite that takes every step again, with the old script in its requests.
  for (const [status, storyboard, needs, instead] of [['failed', null, least, /· สั่งเขียนร่างใหม่ได้ในแท็บ Community/], ['failed', '{}', least, /· สั่งเขียนร่างใหม่ได้ในแท็บ Community/],
    ['ready', '{}', stored(most * 1.1), /ทิ้งร่างนี้ก่อน.*Community/]] as const) {
    await query("UPDATE drafts SET status=$2, storyboard=$3, draft='{}' WHERE id=$1", [draftId, status, storyboard]);
    await left(needs);
    assert.equal((await view(draftId)).rewrite_refusal, null, 'exactly enough is enough');
    await left(needs - 0.01);
    await refused(new RegExp(`เหลือ \\$\\d\\.\\d\\d .*ประมาณ \\$${needs.toFixed(2)} .*${instead.source}`), status);
  }
  const otherModel = await rewrite(draftId, { model: 'gpt-6.2-astra' });
  assert.deepEqual([otherModel.status, await drafts(), (await draft(draftId)).status], [409, 1, 'ready']);
  assert.match(((await otherModel.json()) as any).error, /ยังไม่รู้ว่าสมองที่เลือกต้องใช้เงินเท่าไร .*ทิ้งร่างนี้ก่อน/);
  await left(2);
  await query("UPDATE planner_spend_caps SET blocked_reason='ยอดเกินที่จองไว้'");
  await refused(/หยุดส่งคำขอของงานนี้ไว้แล้ว: ยอดเกินที่จองไว้/, 'ready');
  await query('UPDATE planner_spend_caps SET blocked_reason=NULL');
  assert.equal(provider.posts.length, 1);

  const second = ((await (await rewrite(draftId)).json()) as any).id;
  await work();
  assert.deepEqual([(await draft(second)).status, provider.posts.length], ['researching', 2]);
  await left(0);
  assert.equal((await view(second)).rewrite_refusal, null, 'nothing to rewrite while it is written');
});

test('a draft can be read when its ledger cannot, and it is not replaced', async () => {
  const draftId = await ordered(await arrives());
  await work();
  await query("UPDATE drafts SET status='ready', draft='{}' WHERE id=$1", [draftId]);
  await query('ALTER TABLE planner_spend_caps RENAME TO planner_spend_caps_away');
  try {
    const answer = await send('/app/api/studio/drafts/' + draftId, 'owner');
    assert.equal(answer.status, 200, await answer.clone().text());
    const shown = (await answer.json()) as any;
    assert.deepEqual([shown.status, shown.spend, shown.rewrite_refusal], ['ready', null, null]);
    assert.equal((await rewrite(draftId)).status, 500);
    assert.deepEqual([await drafts(), (await draft(draftId)).status], [1, 'ready']);
  } finally {
    await query('ALTER TABLE planner_spend_caps_away RENAME TO planner_spend_caps');
  }
});

for (const state of ['queued', 'researching'] as const) {
  test(`rejecting a story stops its draft for good while it is ${state}`, async () => {
    const id = await arrives();
    const draftId = await ordered(id);
    await work();
    assert.equal(provider.posts.length, 1);
    if (state === 'queued') await query("UPDATE drafts SET status='queued', planner_checkpoint=NULL WHERE id=$1", [draftId]);
    provider.answer = () => talk(1000); // the provider would have an answer now, and the writer would go on
    assert.equal(await reject(id, 'ไม่เหมาะกับช่อง'), 200);
    await work(3600);
    assert.deepEqual([provider.posts.length, provider.reads], [1, 0], 'nothing is sent or read any more');
    const stopped = await draft(draftId);
    assert.deepEqual([stopped.status, !!stopped.removed_at], ['discarded', true], 'the writer saves nothing in a removed draft');
    const shown = await winner(id);
    assert.deepEqual([shown.status, shown.reject_note], ['rejected', 'ไม่เหมาะกับช่อง']);
    assert.equal(await waiting(), null);
  });
}

test('rejecting a story while the provider is answering stops its writer, and a finished draft stays readable', async () => {
  const id = await arrives();
  const draftId = await ordered(id);
  await work();
  await query("UPDATE drafts SET status='queued', planner_checkpoint=NULL WHERE id=$1", [draftId]);
  provider.answer = async () => {
    assert.equal(await reject(id), 200);
    return talk(1000);
  };
  await work();
  await work(3600);
  assert.equal(provider.posts.length, 2, 'the answer was on its way, and no further request follows');
  assert.equal((await draft(draftId)).status, 'discarded', 'the writer does not bring it back');

  provider.answer = () => accepted;
  const other = await arrives('8');
  const finished = await ordered(other);
  await work();
  await query("UPDATE drafts SET status='ready', draft='{}' WHERE id=$1", [finished]);
  assert.equal(await reject(other), 200);
  assert.equal((await draft(finished)).status, 'discarded');
  assert.equal((await send('/app/api/studio/drafts/' + finished, 'owner')).status, 200);
});

test('an ordinary draft without a maximum is written as before', async () => {
  const { id } = await one("INSERT INTO drafts(topic) VALUES('own topic') RETURNING id");
  let n = 0;
  provider.answer = () => (++n % 2 ? talk(1000) : accepted);
  await work();
  assert.equal(provider.posts.length, 2, 'two rounds');
  assert.equal((await draft(id)).status, 'researching');
  assert.equal(await spend(id), null);
  assert.equal((await query('SELECT 1 FROM planner_spend_requests')).rowCount, 0);
});

test('a Community draft without an accepted maximum, from before this change, sends nothing and can be ordered', async () => {
  const id = await arrives();
  const old = await ordered(id);
  await work();
  await query('DELETE FROM planner_spend_requests');
  await query('DELETE FROM planner_spend_caps');
  provider.answer = () => talk(1000);
  // It is being written, or waits in the queue.
  for (const state of ['researching', 'queued']) {
    if (state === 'queued') await query("UPDATE drafts SET status='queued', planner_checkpoint=NULL WHERE id=$1", [old]);
    await work(3600);
    assert.equal(provider.posts.length, 1, state);
    const shown = await winner(id);
    assert.equal(shown.status, 'claude_failed', state);
    assert.match(shown.draft_error, /ไม่มีเพดานค่าใช้จ่าย.*Community/, state);
  }
  // It failed, or it is finished: a rewrite is refused and takes nothing away.
  for (const state of ['failed', 'ready']) {
    await query('UPDATE drafts SET status=$2 WHERE id=$1', [old, state]);
    const answer = await rewrite(old);
    assert.equal(answer.status, 409, state);
    assert.match(((await answer.json()) as any).error, /ไม่มีเพดานค่าใช้จ่าย.*สั่งเขียน.*Community/, state);
    assert.deepEqual([await drafts(), (await draft(old)).status], [1, state]);
  }
  assert.equal((await send(`/app/api/studio/drafts/${old}/discard`, 'owner', {})).status, 200);
  provider.answer = () => accepted;
  await ordered(id, order(old));
  await work();
  assert.equal(provider.posts.length, 2);
});

test('only the latest draft of a story can be written again, and none of a rejected story', async () => {
  const id = await arrives();
  const first = await ordered(id);
  await query("UPDATE drafts SET status='failed' WHERE id=$1", [first]);
  const second = await ordered(id, order(first));
  const refused = async (draftId: string, why: RegExp) => {
    const before = await drafts();
    const answer = await rewrite(draftId);
    assert.equal(answer.status, 409);
    assert.match(((await answer.json()) as any).error, why);
    assert.equal(await drafts(), before);
  };
  await refused(first, /ไม่ใช่ร่างล่าสุด/);
  await query("UPDATE drafts SET status='failed' WHERE id=$1", [second]);
  const third = await rewrite(second);
  assert.equal(third.status, 201);
  assert.equal((await winner(id)).draft_id, ((await third.json()) as any).id);
  assert.equal(await reject(id), 200);
  await refused(first, /ถูกปฏิเสธ/);
});

test('a draft that stopped with every picture saved waits for the owner, who sees why it stopped', async () => {
  const id = await arrives(), draftId = await ordered(id);
  await query("UPDATE drafts SET status='failed' WHERE id=$1", [draftId]);
  const stopped = async (error: string | null, problems: unknown = null) => {
    await query('UPDATE drafts SET error=$2, problems=$3 WHERE id=$1', [draftId, error, JSON.stringify(problems)]);
    const { status, waits_for_review, draft_error } = await winner(id);
    assert.equal(status, 'claude_failed', 'what the website reads stays as documented');
    assert.equal(await waiting(), waits_for_review ? 1 : null);
    return [waits_for_review, draft_error];
  };
  assert.deepEqual(await stopped(REVIEW_NOTICE), [true, null]);
  assert.deepEqual(await stopped(withReviewNotice('ค่าใช้จ่ายครบเพดาน $5.00')), [true, 'ค่าใช้จ่ายครบเพดาน $5.00']);
  assert.deepEqual(await stopped(REVIEW_NOTICE, ['MOTION REVIEW: inspect the filmstrips']), [true, null]);
  // A picture with a fault, or a stop before the pictures were complete, is a draft that failed.
  assert.deepEqual(await stopped(REVIEW_NOTICE, ['words', 'custom scene s2: empty picture']), [false, REVIEW_NOTICE]);
  for (const error of ['ผู้ให้บริการตอบไม่สำเร็จ', REVIEW_NOTICE + ' ', null]) assert.deepEqual(await stopped(error), [false, error]);

  await query("UPDATE drafts SET error=$2, status='writing' WHERE id=$1", [draftId, REVIEW_NOTICE]);
  assert.equal((await winner(id)).waits_for_review, false);
  assert.equal(await waiting(), null);
  const read: any = await (await send('/api/community/winners/story-7', 'website')).json();
  assert.equal('waits_for_review' in read.winners[0], false, 'the website is told nothing new');
});

test('a draft that was given up asks for no look at its pictures any more, and still says why it stopped', async () => {
  const why = 'ค่าใช้จ่ายครบเพดาน $5.00', other = 'ผู้ให้บริการตอบไม่สำเร็จ';
  let round = 0;
  for (const [error, left] of [[REVIEW_NOTICE, null], [withReviewNotice(why), why], [other, other]]) {
    for (const how of ['rejected', 'draft_discarded']) {
      const id = await arrives(String(++round)), draftId = await ordered(id);
      await query("UPDATE drafts SET status='failed', error=$2 WHERE id=$1", [draftId, error]);
      if (how === 'rejected') assert.equal(await reject(id), 200);
      else assert.equal((await send(`/app/api/studio/drafts/${draftId}/discard`, 'owner', {})).status, 200);
      const card = await winner(id), window = await view(draftId);
      assert.deepEqual([card.status, card.draft_error, window.error], [how, left, left], `${how}: ${error}`);
    }
  }
});

test('a new draft takes the place of the one that stopped, which leaves the list and cannot be confirmed any more', async () => {
  const id = await arrives(), first = await ordered(id);
  await query(`UPDATE drafts SET status='failed', error=$2, storyboard='{"shots":[{}]}', artwork='{"scenes":[{}]}' WHERE id=$1`, [first, REVIEW_NOTICE]);
  const listed = async () => ((await (await send('/app/api/studio/drafts', 'owner')).json()) as any).drafts.map((d: any) => [d.id, d.status, d.waits_for_review]);
  const before = [[first, 'failed', true]];
  assert.deepEqual(await listed(), before);

  // An order that is refused takes nothing away.
  await query("INSERT INTO drafts(topic,status) SELECT 'earlier today','discarded' FROM generate_series(1,20)");
  assert.equal((await press(id, order(first))).status, 429);
  await query("DELETE FROM drafts WHERE topic='earlier today'");
  assert.deepEqual(await listed(), before);

  const second = await ordered(id, order(first));
  assert.deepEqual((await listed()).map(([draftId]: string[]) => draftId), [second]);
  const look = await send(`/app/api/studio/drafts/${first}/classic-review/approve`, 'owner', { review_id: id, reviewed: true, motion_review: 'เจ้าของดูภาพและการเคลื่อนไหวครบทุกฉากแล้ว' });
  assert.equal(look.status, 409, 'it could not be produced, so it asks for nothing');
  assert.equal((await draft(first)).status, 'discarded');
});

test('an order loses against a confirmation of the pictures that is stored in the same moment', async () => {
  const id = await arrives(), first = await ordered(id);
  await query("UPDATE drafts SET status='failed', error=$2 WHERE id=$1", [first, REVIEW_NOTICE]);
  service.meanwhile.once = () => query("UPDATE drafts SET status='ready', error=NULL, draft='{}' WHERE id=$1", [first]);
  const answer = await press(id, order(first));
  assert.equal(answer.status, 409);
  assert.match(((await answer.json()) as any).error, /เพิ่งเปลี่ยนสถานะ.*ไม่ได้เริ่มเขียนร่างใหม่/);
  assert.deepEqual([await drafts(), (await winner(id)).draft_id], [1, first]);
});

test('the number on the tab counts the stories that wait for the owner', async () => {
  assert.equal(await waiting(), null);
  const states: [string | null, boolean][] = [[null, true], ['ready', true], ['writing', false], ['failed', false], ['discarded', false], ['submitted', false]];
  for (const [i, [status]] of states.entries()) {
    const id = await arrives(String(i));
    if (!status) continue;
    const { id: draftId } = await one('INSERT INTO drafts(topic,status) VALUES($1,$2) RETURNING id', ['x', status]);
    await query('UPDATE community_winners SET draft_id=$2 WHERE id=$1', [id, draftId]);
  }
  const count = states.filter(([, waits]) => waits).length;
  assert.equal(await waiting(), count);
  // However many stories arrive later, a story stays on the list until its draft is approved.
  await query(`INSERT INTO community_winners(submission_id,round_id,content_revision,notion_page_id,verified_vote_count,payload,payload_sha,rejected_at)
    SELECT 'later-'||n,'later-'||n,1,'notion-page',1,payload,payload_sha,now() FROM community_winners, generate_series(1,70) AS n WHERE round_id='round-0'`);
  const shown = await list(), older = shown.filter((w) => !w.submission_id.startsWith('later-'));
  assert.deepEqual(older.map((w) => w.status).sort(), ['awaiting_claude', 'awaiting_claude', 'claude_draft_ready', 'claude_failed', 'draft_discarded']);
  assert.equal(shown.length, 60 + older.length, 'and the latest 60');
  assert.equal(await waiting(), count);
  await query("UPDATE community_winners SET rejected_at=now()");
  assert.equal(await waiting(), null);
  assert.equal((await list()).length, 60);
});
