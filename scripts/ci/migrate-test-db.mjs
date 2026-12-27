#!/usr/bin/env node
// Apply api/migrations/*.sql to a disposable test database, exactly as motion-api
// does at boot (one transaction per file, recorded in schema_migrations).
// Refuses any database whose name does not end in "_test" so it can never touch
// a real Motion Studio database.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const pg = createRequire(join(repo, 'api', 'package.json'))('pg');
const url = process.argv[2] || process.env.TEST_DATABASE_URL;
if (!url) throw new Error('usage: migrate-test-db.mjs <postgres-url>');
const name = new URL(url).pathname.slice(1);
if (!/_test$/.test(name)) throw new Error(`refusing to migrate non-test database "${name}"`);
const host = new URL(url).hostname;
if (!['127.0.0.1', 'localhost', '::1', 'postgres'].includes(host)) throw new Error(`refusing non-local host ${host}`);

const dir = join(repo, 'api', 'migrations');
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  let applied = 0;
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(f)) continue;
    await client.query('BEGIN');
    try {
      await client.query(readFileSync(join(dir, f), 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
      await client.query('COMMIT');
      applied++;
    } catch (e) {
      await client.query('ROLLBACK');
      throw new Error(`${f}: ${e.message}`);
    }
  }
  console.log(`${name}: ${applied} migrations applied, ${done.size} already present`);
} finally {
  await client.end();
}
