import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createTick} from './trends/tick.js';

test('a round that loses the database leaves the next one free to go on with its job at once', async () => {
  const statements: [string, any][] = [], health: any = {}, events: string[] = [];
  let released = 0, down = 'connect';
  const pool: any = {connect: async () => {
    if (down === 'connect') throw new Error('timeout expired');
    return {release: () => { released++; }, query: async (sql: string, args: any) => {
      statements.push([sql, args]);
      if (down === 'query' && /SET state='running'/.test(sql)) throw new Error('Connection terminated unexpectedly');
      return {rows: /pg_try_advisory_lock/.test(sql) ? [{locked: true}] : []};
    }};
  }};
  const tick = createTick(pool, health, async () => {}, event => events.push(event));
  // The worker asks which jobs another process left running, under the id it works with.
  const worker = () => statements.filter(([sql]) => /r\.worker_id IS DISTINCT FROM/.test(sql)).at(-1)![1][0];

  await tick();
  assert.deepEqual([health.busy, health.error, released], [false, 'timeout expired', 0]);
  down = 'query';
  await tick();
  assert.deepEqual([health.busy, health.error, released], [false, 'Connection terminated unexpectedly', 1]);
  const before = worker();
  down = '';
  await tick();
  assert.deepEqual([health.busy, health.error, released], [false, null, 2]);
  const after = worker();
  assert.notEqual(after, before);
  await tick();
  assert.equal(worker(), after);
  assert.deepEqual(events, ['worker_error', 'worker_error']);
});
