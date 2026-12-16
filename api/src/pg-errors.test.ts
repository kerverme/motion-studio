import assert from 'node:assert/strict';
import {test} from 'node:test';
import pg from 'pg';
import {logIdleClientErrors} from './pg-errors.js';

const terminated = () => Object.assign(new Error('terminating connection due to administrator command'), {code: '57P01'});

test('an idle-client error without a pool listener is fatal to the process', () => {
  const pool = new pg.Pool({connectionString: 'postgresql://nobody@127.0.0.1:1/none_test'});
  assert.throws(() => pool.emit('error', terminated(), {} as pg.PoolClient), /administrator command/);
});

test('with the listener the error is logged once and the pool keeps working', async () => {
  const lines: string[] = [];
  const pool = logIdleClientErrors(new pg.Pool({connectionString: 'postgresql://nobody@127.0.0.1:1/none_test'}), 'motion-api', l => lines.push(l));
  assert.equal(pool.emit('error', terminated(), {} as pg.PoolClient), true);
  assert.deepEqual(lines, ['motion-api: idle PostgreSQL connection closed (57P01): terminating connection due to administrator command']);
  await pool.end();
});

test('entrypoints register the listener on their pools', async () => {
  const {readFile} = await import('node:fs/promises');
  for (const file of ['./index.ts', './trends/worker.ts']) {
    const source = await readFile(new URL(file, import.meta.url), 'utf8');
    assert.match(source, /logIdleClientErrors\(new pg\.Pool\(/, file);
  }
});
