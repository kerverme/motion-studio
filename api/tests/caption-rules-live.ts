/** Free public-source smoke check. Uses an in-memory database and no provider account. */
import { PGlite } from '@electric-sql/pglite';
import { readdirSync, readFileSync } from 'node:fs';
import type pg from 'pg';
import { monthlySlot, reviewRules } from '../src/caption-rules.js';

const db = new PGlite(),
  dir = new URL('../migrations/', import.meta.url);
try {
  for (const f of readdirSync(dir)
    .filter((n) => n.endsWith('.sql'))
    .sort())
    await db.exec(readFileSync(new URL(f, dir), 'utf8'));
  const query = async (q: string, v: any[] = []) => {
    const result = await db.query(q, v);
    return { rows: result.rows, rowCount: result.affectedRows || result.rows.length };
  };
  let tail = Promise.resolve();
  const connect = async () => {
    const prev = tail;
    let release!: () => void;
    tail = new Promise<void>((r) => (release = r));
    await prev;
    return { query, release };
  };
  const rules = await reviewRules({ query, connect } as unknown as pg.Pool, monthlySlot());
  for (const r of Object.values(rules))
    console.log(
      r.platform,
      'v' + r.version,
      r.problem || 'verified',
      r.checked_at,
      r.source_signature,
      r.sources.join(' ')
    );
  if (Object.values(rules).some((r) => r.problem)) process.exitCode = 1;
} finally {
  await db.close();
}
