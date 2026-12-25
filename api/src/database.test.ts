import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {createServer, type AddressInfo, type Server, type Socket} from 'node:net';
import {test, type TestContext} from 'node:test';
import {setImmediate as turn, setTimeout as sleep} from 'node:timers/promises';
import type pg from 'pg';
import {databaseReady, openPool, patient} from './database.js';

/** The smallest PostgreSQL: lets everybody in and answers every statement with nothing. */
function postgres(socket: Socket) {
  const ready = Buffer.from('5a0000000549', 'hex');
  socket.on('error', () => {});
  socket.once('data', () => {
    socket.write(Buffer.concat([Buffer.from('520000000800000000', 'hex'), ready]));
    socket.on('data', () => socket.write(Buffer.concat([Buffer.from('430000000d53454c45435420', 'hex'), Buffer.from('3000', 'hex'), ready])));
  });
}
async function serve(t: TestContext, onSocket: (socket: Socket) => void) {
  const sockets: Socket[] = [];
  const server: Server = createServer(socket => { sockets.push(socket); onSocket(socket); }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return {sockets, connectionString: `postgresql://nobody@127.0.0.1:${(server.address() as AddressInfo).port}/none_test`};
}
async function until(done: () => boolean) {
  for (let i = 0; i < 400 && !done(); i++) await sleep(5);
  assert.ok(done(), 'waited two seconds');
}
const fatal = (code: string, message: string) => Object.assign(new Error(message), {severity: 'FATAL', code});

test('a connection that drops does not end the process, whether it is idle or in use', async t => {
  const {sockets, connectionString} = await serve(t, postgres);
  const lines: string[] = [];
  const pool = openPool({connectionString}, 'motion-api', line => lines.push(line));
  t.after(() => pool.end());
  await pool.query('SELECT 1');
  sockets[0].destroy();
  await until(() => pool.totalCount === 0);
  const client = await pool.connect();
  sockets[1].destroy();
  await until(() => lines.length === 2);
  await assert.rejects(client.query('SELECT 1'), /not queryable/);
  client.release();
  await pool.query('SELECT 1');
  assert.equal(sockets.length, 3);
  assert.deepEqual(lines, Array(2).fill('motion-api: PostgreSQL connection closed (Error: Connection terminated unexpectedly)'));
});

test('an address that never answers is given up after ten seconds, and a query may wait longer for a free connection', async t => {
  const {connectionString} = await serve(t, () => {});
  t.mock.timers.enable({apis: ['setTimeout']});
  const pool = openPool({connectionString}, 'motion-api');
  t.after(() => pool.end());
  let error: Error | undefined;
  pool.query('SELECT 1').catch(e => { error = e; });
  await turn();
  t.mock.timers.tick(9_999);
  await turn();
  assert.equal(error, undefined);
  t.mock.timers.tick(1);
  for (let i = 0; i < 100 && !error; i++) await turn();
  assert.match(String(error), /timeout expired/);
  assert.equal((pool as any).options.connectionTimeoutMillis, undefined);
});

/** A database that fails the first statements it gets, and a clock that is moved on until the work is done. */
async function during(t: TestContext, failures: Error[], work: (pool: pg.Pool, log: (line: string) => void) => Promise<unknown>) {
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: Date.now()});
  const statements: string[] = [], lines: string[] = [];
  const pool = {query: async (sql: string) => { statements.push(sql); if (failures.length) throw failures.shift(); return {rows: [{sql}]}; }};
  let ended = false;
  const result = work(pool as any, line => lines.push(line)).finally(() => { ended = true; });
  result.catch(() => {});
  while (!ended) { await turn(); t.mock.timers.tick(1_000); }
  return {result, statements, lines};
}
const away = () => [
  fatal('57P01', 'terminating connection due to administrator command'),
  Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:5432'), {code: 'ECONNREFUSED'}),
  new Error('timeout expired'),
  fatal('57P03', 'the database system is starting up'),
];

test('a service that starts while the database is away waits for it', async t => {
  const {result, statements, lines} = await during(t, away(), (pool, log) => databaseReady(pool, 'motion-api', log));
  await result;
  assert.equal(statements.length, 5);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^motion-api: database is away, waiting \(0s\): 57P01: terminating connection/);
  assert.match(lines[1], /^motion-api: database is back after \d+s$/);
});

test('background work runs the statement again that met the outage, but not one the database refused', async t => {
  const {result, statements} = await during(t, away(), (pool, log) => patient(pool, 'plans', log).query('UPDATE plans'));
  assert.deepEqual((await result as pg.QueryResult).rows, [{sql: 'UPDATE plans'}]);
  assert.deepEqual(statements, Array(5).fill('UPDATE plans'));
  t.mock.timers.reset();
  const refused = Object.assign(new Error('duplicate key value'), {severity: 'ERROR', code: '23505'});
  const second = await during(t, [refused], (pool, log) => patient(pool, 'plans', log).query('INSERT INTO plans'));
  await assert.rejects(second.result, /duplicate key/);
  assert.equal(second.statements.length, 1);
});

test('waiting has an end', async t => {
  const {result} = await during(t, Array.from({length: 5_000}, () => new Error('timeout expired')), (pool, log) => databaseReady(pool, 'motion-api', log));
  await assert.rejects(result, /timeout expired/);
});

test('both services open their pool here, and wait for the database before they use it', async () => {
  for (const [file, first] of [['./index.ts', 'await migrate()'], ['./trends/worker.ts', 'await pool.connect()']]) {
    const source = await readFile(new URL(file, import.meta.url), 'utf8');
    assert.match(source, /const pool ?= ?openPool\(/, file);
    assert.doesNotMatch(source, /new pg\.Pool/, file);
    const waits = source.indexOf('await databaseReady(pool');
    assert.ok(waits > 0 && waits < source.lastIndexOf(first), file);
  }
});
