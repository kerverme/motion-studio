import type pg from 'pg';

/**
 * An idle pooled connection fails when PostgreSQL restarts (57P01), a DNS or
 * network blip drops it (ETIMEDOUT, EAI_AGAIN) or the server closes it. pg-pool
 * discards that client and emits 'error' on the pool. With no listener Node
 * treats it as an uncaught exception and the whole service exits, interrupting
 * in-process work (production 2026-12-12 16:12:05: motion-api and the trend
 * research workers all exited on 57P01). Log it and carry on: the next query
 * opens a fresh connection.
 */
export function logIdleClientErrors<T extends pg.Pool>(pool: T, service: string, log: (line: string) => void = console.error): T {
  pool.on('error', (error: Error & {code?: string}) => {
    log(`${service}: idle PostgreSQL connection closed (${error.code || error.name}): ${String(error.message).slice(0, 200)}`);
  });
  return pool;
}
