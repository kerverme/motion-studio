// The real page, Studio and Community routes, put together like index.ts does it, on an in-memory database and with a
// stand-in for the provider. No request leaves the process. Used by src/community.test.ts and community.browser.cjs.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { Hono } from 'hono';
import type pg from 'pg';

Object.assign(process.env, {
  MOTION_LLM_PROVIDER: 'openai',
  OPENAI_API_KEY: 'test-only',
  MOTION_COMMUNITY_TOKEN: 'website',
  MOTION_UI_PASSWORD: 'test-only'
});
for (const name of ['FIRECRAWL_API_KEY', 'MOTION_LLM_MODEL', 'MOTION_MAX_DRAFTS_PER_DAY']) delete process.env[name];

/** The provider took the request and is still working on it. */
export const accepted = { status: 'in_progress', output: [] };
/** An answer without a tool call: the writer asks again, until its rounds or its maximum are used up. */
export const talk = (output_tokens: number) => ({
  status: 'completed',
  usage: { input_tokens: 20_000, output_tokens },
  output: [{ type: 'message', content: [{ type: 'output_text', text: 'I am thinking about the story.' }] }]
});

export async function communityService() {
  const { registerCommunity } = await import('../src/community.js');
  const { FALLBACK_MODELS } = await import('../src/openai-models.js');
  const { registerProductTrends } = await import('../src/product-trends.js');
  const { registerStudio } = await import('../src/studio.js');
  const { registerTextVideo } = await import('../src/text-video.js');
  const { registerUgc } = await import('../src/ugc.js');
  const { registerUi } = await import('../src/ui.js');

  const db = new PGlite();
  const query = async (sql: string, args: any[] = []) => {
    const r = await db.query<any>(sql, args);
    return { rows: r.rows, rowCount: r.affectedRows || r.rows.length };
  };
  /** Something that happens once, from another tab, between the read of a story and the writes that follow. */
  const meanwhile = { once: null as null | (() => Promise<unknown>) };
  const locked = async (sql: string, args?: any[]) => {
    const read = await query(sql, args), happens = meanwhile.once;
    if (happens && sql.startsWith('SELECT w.*')) { meanwhile.once = null; await happens(); }
    return read;
  };
  const pool = { query, connect: async () => ({ query: locked, release() {} }) } as unknown as pg.Pool;
  const dir = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(new URL(file, dir), 'utf8'));

  /** The paid requests so far, how often an answer was asked for, and the next answer. */
  const provider = { posts: [] as any[], reads: 0, answer: (): any => accepted };
  const plannerFetch = (async (_url: any, init: any) => {
    if (init.method === 'POST') provider.posts.push(JSON.parse(init.body));
    else provider.reads++;
    return Response.json({ id: 'resp_' + provider.posts.length, created_at: 1, ...(await provider.answer()) });
  }) as typeof fetch;

  const app = new Hono();
  let clock = 0;
  let running: Promise<void> = Promise.resolve();
  const later = globalThis.setTimeout;
  // Eight seconds after its start the service imports the drafts of the repository. They have no part in this.
  globalThis.setTimeout = ((fn: any, ms?: number, ...args: any[]) => (ms === 8000 ? undefined : later(fn, ms, ...args))) as any;
  let studio: ReturnType<typeof registerStudio>;
  try {
    const ui = registerUi(app, pool, { API_TOKEN: 'owner', retryJob: async () => ({ ok: false }) });
    studio = registerStudio(app, pool, {
      guard: ui.requireUi,
      models: FALLBACK_MODELS as any,
      plannerSession: (session) => (running = session(pool)),
      plannerFetch,
      plannerNow: () => Date.now() + clock,
      estimateCredits: () => 1,
      researchFreshness: () => [],
      validate: () => [],
      createJob: async () => assert.fail('nothing may be produced')
    });
    registerCommunity(app, pool, { guard: ui.requireUi, newDraft: studio.newCommunityDraft, pump: studio.pump });
    const tab = { guard: ui.requireUi, models: FALLBACK_MODELS as any };
    registerTextVideo(app, pool, tab);
    registerProductTrends(app, pool, tab);
    registerUgc(app, pool, { ...tab, workerGuard: ui.requireUi, storage: null, references: null });
  } finally {
    globalThis.setTimeout = later;
  }

  const send = (path: string, token: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') =>
    app.request(path, {
      method,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
  const story = (round = '7') => ({
    feature: 'community',
    submission_id: 'story-' + round,
    notion_page_id: 'notion-page-' + round,
    round_id: 'round-' + round,
    content_revision: 1,
    winner: { title: 'ถ้าแมวเป็นเจ้านายหนึ่งวัน', nickname: 'ส้ม', details: 'แมวสั่งงานทั้งออฟฟิศ', traits: ['ขี้เล่น'], place: 'ออฟฟิศ', anecdote: '' },
    consent_status: 'verified',
    verified_vote_count: 42
  });

  return {
    app, db, query, provider, send, story, meanwhile,
    /** The website sends the winner of a round. */
    async arrives(round?: string): Promise<string> {
      const answer = await send('/api/community/winners', 'website', story(round));
      assert.equal(answer.status, 202);
      return ((await answer.json()) as any).id;
    },
    /** Lets the queue finish what is due, after some more seconds have passed. */
    async work(seconds = 0) {
      clock += seconds * 1000;
      await running;
      await new Promise(setImmediate);
      await studio.pump();
    },
    async reset() {
      await running;
      await db.exec('TRUNCATE community_winners, drafts, planner_spend_caps, planner_spend_requests CASCADE');
      Object.assign(provider, { posts: [], reads: 0, answer: () => accepted });
    }
  };
}
