import {randomInt} from 'node:crypto';
import pg from 'pg';

// Time one attempt to connect may take. The address of a database container that was just replaced never answers, and
// without a limit the system gives up after about 130 seconds: on 2026-12-23 the page was away for 141 seconds after
// a restart that took PostgreSQL itself 6 seconds.
const CONNECT_MS = 10_000;
const PAUSE_MS = 2_000;
const WAIT_MS = 30 * 60_000;

type Log = (line: string) => void;
type Queryable = Pick<pg.Pool, 'query'>;
// ERROR is the database's answer to the statement. FATAL (57P01, 57P03) and errors of the network are not.
const isAnswer = (error: any) => error?.severity === 'ERROR';
const reason = (error: any) => `${error?.code || error?.name}: ${String(error?.message).slice(0, 200)}`;

/**
 * A pool that outlives a restart of PostgreSQL. A connection that drops is an 'error' event, and one nobody listens to
 * ends the process. pg-pool listens only while the connection is idle, and passes the error on to the pool, where
 * somebody has to listen as well (production 2026-12-12 and 2026-12-23: motion-api and the research worker ended on
 * 57P01). The next query opens a new connection.
 */
export function openPool(config: pg.PoolConfig, service: string, log: Log = console.error): pg.Pool {
  // The pool's own connectionTimeoutMillis would also limit how long a query may wait for a free connection.
  class Client extends pg.Client {
    constructor(options: pg.ClientConfig) { super({...options, password: options.password, connectionTimeoutMillis: CONNECT_MS}); }
  }
  const pool = new pg.Pool({...config, Client: Client as any});
  pool.on('error', () => {}); // The connection's own listener has said it.
  pool.on('connect', client => {
    client.once('error', error => log(`${service}: PostgreSQL connection closed (${reason(error)})`));
    client.on('error', () => {});
  });
  return pool;
}

/** Runs a statement, and while the database is away runs it again. Each attempt looks the address up again. */
async function answered<T>(run: () => Promise<T>, service: string, log: Log): Promise<T> {
  const started = Date.now(), waited = () => Math.round((Date.now() - started) / 1000);
  let said = 0;
  for (;;) {
    try {
      const result = await run();
      if (said) log(`${service}: database is back after ${waited()}s`);
      return result;
    } catch (error: any) {
      // A pool that was ended here never comes back.
      if (isAnswer(error) || /after calling end/.test(error?.message) || Date.now() - started >= WAIT_MS) throw error;
      if (Date.now() - said >= 60_000) {
        log(`${service}: database is away, waiting (${waited()}s): ${reason(error)}`);
        said = Date.now();
      }
    }
    await new Promise(resolve => setTimeout(resolve, PAUSE_MS));
  }
}

/** For the start of a service. Ending instead would use up the few restarts Railway allows. */
export async function databaseReady(pool: Queryable, service: string, log: Log = console.log): Promise<void> {
  await answered(() => pool.query('SELECT 1'), service, log);
}

/**
 * The same pool for work that goes on without a request. Nobody would ask for it again, and an answer a provider was
 * paid for exists only in memory until it is saved, so each statement waits for a database that is away. It must be a
 * statement that may run twice: the answer to the first run can be what was lost. A connection taken here is waited for
 * until it is open, and what runs on it is not repeated.
 */
export function patient(pool: pg.Pool, service: string, log: Log = console.log): pg.Pool {
  return {
    query: (...args: [any, any?]) => answered(() => pool.query(...args), service, log),
    connect: () => answered(() => pool.connect(), service, log),
  } as unknown as pg.Pool;
}

/**
 * A time that belongs to one call alone, for a statement that takes a row. Through a patient pool the statement can run
 * twice, and when the first run was stored and only its answer was lost, the row would stay taken with nobody working on
 * it. By the time written into the row the second run finds it again.
 */
export const ownTime = () => new Date().toISOString().replace('Z', String(randomInt(1000)).padStart(3, '0') + 'Z');

/** Takes the oldest waiting row of a queue. */
export async function claimNext(db: Queryable, table: string, working: string): Promise<any> {
  const mark = ownTime();
  return (await db.query(`UPDATE ${table} SET status='${working}',updated_at=$1 WHERE id=(SELECT id FROM ${table}
    WHERE status='queued' OR (status='${working}' AND updated_at=$1)
    ORDER BY status='queued',created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`, [mark])).rows[0];
}

/**
 * Saves the answer to a request that was paid for while a connection was held for its lock. A restart of the database
 * ends that connection while the provider is still working, and the answer is then saved on a new one as soon as the
 * database is back. `save` may run twice.
 */
export async function savePaid<T>(held: Queryable, pool: pg.Pool, service: string, save: (db: Queryable) => Promise<T>, log: Log = console.log): Promise<T> {
  try { return await save(held); }
  catch (error) { if (isAnswer(error)) throw error; }
  return answered(async () => {
    const client = await pool.connect();
    let ended = false;
    try { return await save(client); }
    catch (error) { ended = !isAnswer(error); throw error; }
    finally { client.release(ended); }
  }, service, log);
}
