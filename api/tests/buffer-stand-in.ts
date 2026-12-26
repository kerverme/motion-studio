// A stand-in for Buffer behind the real routes and the real sync, with publish_log in PGlite: for the Buffer tests in src/.
// It counts requests over the three windows and answers the way https://developers.buffer.com/guides/api-limits.html
// describes. Nothing leaves the process.
import { before, after, type TestContext } from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { Hono } from 'hono';
import type pg from 'pg';

Object.assign(process.env, { BUFFER_API_KEY: 'mock-buffer', MOTION_UI_PASSWORD: 'test-password' });
for (const k of ['BUFFER_ENABLED', 'BUFFER_SYNC_DAILY_BUDGET', 'BUFFER_QUOTA_RESERVE']) delete process.env[k];
export const buffer = await import('../src/buffer.js');
export const { syncPosts, resetSyncForTests } = await import('../src/metrics.js');
const { registerUi } = await import('../src/ui.js');

const BUFFER_URL = process.env.BUFFER_API_URL || 'https://api.buffer.com';
export const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
export const db = new PGlite();
export async function query(sql: string, args: any[] = []) {
  const r = await db.query(sql, args);
  return { rows: r.rows as any[], rowCount: r.affectedRows || r.rows.length };
}
export const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as pg.Pool;
export const app = new Hono();
registerUi(app, pool, { API_TOKEN: 'test-owner', retryJob: async () => ({ ok: true }) });
export const headers = { authorization: 'Bearer test-owner', 'content-type': 'application/json' };

// ---- the stand-in for Buffer
type Span = '15m' | '24h' | '30d';
export const SHAPES = ['null-data', 'partial', 'no-path', 'partial-no-path'] as const;
export type Shape = typeof SHAPES[number];
const SPAN_MS: Record<Span, number> = { '15m': 15 * MIN, '24h': DAY, '30d': 30 * DAY };
export type FakePost = { status: string; createdAt?: string; channelId?: string; text?: string; dueAt?: string | null; sentAt?: string | null; externalLink?: string | null; metrics?: any[]; source?: string; thumbnail?: string; error?: string };
export const DENIED = 'Account is not allowed to perform this action'; // what production receives for posts of a channel that is gone
export class FakeBuffer {
  limits: Record<Span, number> = { '15m': 150, '24h': 600, '30d': 3000 };
  counted: number[] = [];       // times of the requests that used the plan's quota
  credits: number | null = 0;   // null: the answers do not mention credits
  queries: string[] = [];       // every request received, refused ones included
  refused = 0;
  posts = new Map<string, FakePost>();
  denied = new Set<string>();
  shape: Shape = 'null-data';   // how one refused lookup shows up in a shared answer
  headerStyle: 'windows' | 'none' = 'windows';
  before: ((q: string) => Response | null | Promise<Response | null>) | null = null; // answers in the place of Buffer, or throws
  made = 0;

  used(span: Span, now = Date.now()) { return this.counted.filter((t) => t > now - SPAN_MS[span]).length; }
  left(span: Span) { return this.limits[span] - this.used(span); }
  // seconds until the oldest counted request leaves the window
  reset(span: Span, now = Date.now()) {
    const first = this.counted.filter((t) => t > now - SPAN_MS[span]).sort((a, b) => a - b)[0];
    return Math.ceil(((first ?? now) + SPAN_MS[span] - now) / 1000);
  }
  headers() {
    const h = new Headers();
    if (this.headerStyle === 'none') return h;
    for (const s of ['15m', '24h', '30d'] as const) {
      const extra = s === '15m' ? 0 : this.credits ?? 0;
      h.append('RateLimit', `"${s}";r=${Math.max(0, this.left(s)) + extra};t=${this.reset(s)};pk=:b3Jn:`);
      h.append('RateLimit-Policy', `"${s}";q=${this.limits[s] + extra};w=${SPAN_MS[s] / 1000};pk=:b3Jn:`);
    }
    if (this.credits != null) h.set('Buffer-RateLimit-Credits', String(this.credits));
    return h;
  }
  async answer(q: string): Promise<Response> {
    this.queries.push(q);
    const special = await this.before?.(q);
    if (special) return special;
    const empty = (['30d', '24h', '15m'] as const).filter((s) => this.left(s) <= 0);
    if (empty.length) {
      if (empty.includes('15m') || !(this.credits! > 0)) {
        this.refused++;
        const h = this.headers();
        h.set('Retry-After', String(Math.max(...empty.map((s) => this.reset(s)))));
        return Response.json({ errors: [{ message: 'Too many requests from this client. Please try again later.', extensions: { code: 'RATE_LIMIT_EXCEEDED', window: empty[0] } }] }, { status: 429, headers: h });
      }
      this.credits!--;
    } else this.counted.push(Date.now());
    const { data, errors } = this.resolve(q);
    return Response.json(errors ? { data, errors } : { data }, { headers: this.headers() });
  }
  view(id: string, p: FakePost, withMetrics: boolean) {
    const status = p.status === 'scheduled' && p.dueAt && Date.parse(p.dueAt) <= Date.now() ? 'sent' : p.status;
    return { id, status, text: p.text ?? 'ทดสอบ', sentAt: status === 'sent' ? p.sentAt ?? p.dueAt ?? null : null, dueAt: p.dueAt ?? null,
      externalLink: status === 'sent' ? p.externalLink ?? 'https://social.test/' + id : null, error: p.error ? { message: p.error } : null,
      ...(withMetrics ? { metrics: status === 'sent' ? p.metrics ?? [{ type: 'views', value: 5, unit: 'count' }] : [], metricsUpdatedAt: new Date(Math.floor(Date.now() / DAY) * DAY).toISOString() } : {}) };
  }
  resolve(q: string): { data: any; errors?: any[] } {
    if (q.includes('organizations')) return { data: { account: { organizations: [{ id: 'org', name: 'Test' }] } } };
    if (q.includes('channels(')) return { data: { channels: CHANNELS.map(([id, service]) => ({ id, name: 'Test ' + service, service })) } };
    if (q.includes('createPost(')) {
      const id = 'made-' + ++this.made, due = q.match(/dueAt: "([^"]+)"/)?.[1];
      const now = /mode: shareNow/.test(q);
      this.posts.set(id, { status: now ? 'sent' : 'scheduled', createdAt: new Date().toISOString(), channelId: q.match(/channelId: "([^"]+)"/)![1], source: q.match(/url: "([^"]+)"/)![1],
        dueAt: now ? null : due ?? new Date(Date.now() + 5 * HOUR).toISOString(), sentAt: now ? new Date().toISOString() : null });
      return { data: { createPost: { post: { id, status: now ? 'sending' : 'scheduled', dueAt: this.posts.get(id)!.dueAt } } } };
    }
    if (q.includes('posts(')) {
      const wanted = q.match(/status: \[([^\]]*)\]/)![1].split(',').map((s) => s.trim()), only = q.match(/channelIds: (\[[^\]]*\])/)?.[1];
      const nodes = [...this.posts].map(([id, p]) => ({ id, status: this.view(id, p, false).status, text: p.text ?? 'ทดสอบ', channelId: p.channelId ?? 'ig', createdAt: p.createdAt ?? new Date().toISOString(),
        assets: [{ source: p.source ?? '', thumbnail: p.thumbnail ?? null }] })).filter((n) => wanted.includes(n.status) && (!only || JSON.parse(only).includes(n.channelId)));
      // Buffer does not say which come first when it is not told
      nodes.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      if (q.includes('sort: [{field: createdAt, direction: desc}]')) nodes.reverse();
      return { data: { posts: { edges: nodes.slice(0, Number(q.match(/first: (\d+)/)![1])).map((node) => ({ node })) } } };
    }
    // lookups: `post` or any number of aliases. The field cannot be null, so one refused post empties the whole answer.
    const asked = lookups(q), data: Record<string, unknown> = {}, errors: any[] = [];
    for (const { alias, id, metrics } of asked) {
      const p = this.posts.get(id);
      if (this.denied.has(id)) { errors.push({ message: DENIED, path: [alias], extensions: { code: 'FORBIDDEN' } }); data[alias] = null; continue; }
      data[alias] = p ? this.view(id, p, metrics) : null;
    }
    if (!errors.length) return { data };
    const told = this.shape.endsWith('no-path') ? [{ message: errors[0].message }] : errors;
    return this.shape.startsWith('partial') ? { data, errors: told } : { data: null, errors: told.slice(0, 1) };
  }
}
const CHANNELS = [['ig', 'instagram'], ['fb', 'facebook'], ['tt', 'tiktok']] as const;
// which posts a query asks about, under which name, and whether it wants their numbers
export const lookups = (q: string) => [...q.matchAll(/(?:(\w+): )?\bpost\(input: \{id: "([^"]+)"\}\) \{((?:[^{}]|\{[^{}]*\})*)\}/g)].map((m) => ({ alias: m[1] ?? 'post', id: m[2], metrics: m[3].includes('metrics {') }));
export let server = new FakeBuffer();
export const count = (part: string) => server.queries.filter((q) => q.includes(part)).length;
export const askedIds = () => server.queries.flatMap((q) => lookups(q).map((x) => x.id));
// `n` requests of the plan's quota already used, the oldest leaving the 30-day window after `freeInMs`
export const useUp = (n: number, freeInMs: number) => { server.counted = Array.from({ length: n }, () => Date.now() - 30 * DAY + freeInMs); };
const nativeFetch = globalThis.fetch;

let seq = 900;
export async function episode(handoffAge = '0 days') {
  const id = `40000000-0000-0000-0000-${String(seq++).padStart(12, '0')}`;
  await query("INSERT INTO episodes(id,number,topic,title_th,ui_status) VALUES ($1,$2,'ทดสอบโควตา','ทดสอบโควตา','ready')", [id, seq]);
  await query(`INSERT INTO publication_handoffs(episode_id,folder_id,files,created_at) VALUES($1,$2,$3, now() - $4::interval)`,
    [id, 'folder', JSON.stringify([{ name: 'clip.mp4', url: 'https://media.cloudbath.co/' + id + '.mp4' }]), handoffAge]);
  return id;
}
// A post already sent to Buffer: one row in publish_log, and the same post in the stand-in.
export async function post(id: string, p: FakePost & { row?: Record<string, unknown> }) {
  const { row = {}, ...rest } = p;
  const ago = (v: unknown) => (typeof v === 'number' ? new Date(Date.now() - v).toISOString() : v);
  server.posts.set(id, { createdAt: ago(row.created_at ?? DAY) as string, ...rest });
  const all: Record<string, unknown> = { episode_id: await episode('60 days'), channel_id: 'ig', service: 'instagram', mode: 'addToQueue', status: 'sent', buffer_post_id: id,
    post_status: rest.status, due_at: rest.dueAt ?? null, ...row };
  all.checked_at = ago(all.checked_at); all.created_at = ago(all.created_at ?? DAY);
  const keys = Object.keys(all).filter((k) => all[k] !== undefined);
  await query(`INSERT INTO publish_log(${keys.join(',')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(',')})`, keys.map((k) => all[k]));
}
export const rowOf = async (id: string) => (await query('SELECT status, post_status, external_link, due_at, checked_at, metrics FROM publish_log WHERE buffer_post_id=$1', [id])).rows[0];

export let looks: (() => void)[] = []; // what publishing wants to do 5 seconds later
export async function start(t: TestContext, at: string, env: Record<string, string> = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at) });
  // Publishing looks at its new posts 5 seconds later. A test has to do that itself: it would run inside a later one.
  looks = [];
  const wait = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((f: () => void, ms?: number, ...args: []) => (ms === 5000 ? looks.push(f) : wait(f, ms, ...args))) as typeof setTimeout);
  const logs = { error: t.mock.method(console, 'error', () => {}), log: t.mock.method(console, 'log', () => {}) };
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  t.after(() => { for (const k of Object.keys(env)) delete process.env[k]; });
  server = new FakeBuffer();
  buffer.resetForTests();
  resetSyncForTests();
  await query('DELETE FROM publish_log');
  await query('DELETE FROM publication_handoffs');
  return logs;
}
export const later = (t: TestContext, ms: number) => t.mock.timers.setTime(Date.now() + ms);
export const status = () => buffer.status() as any;
export const publish = async (ep: string, channels: string[], mode = 'addToQueue') => {
  const r = await app.request('/app/api/episodes/' + ep + '/publish', { method: 'POST', headers,
    body: JSON.stringify({ confirm: true, mode, posts: channels.map((channelId) => ({ channelId, text: 'ทดสอบโพสต์' })) }) });
  return { status: r.status, body: await r.json() as any };
};

before(async () => {
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(new URL(f, dir), 'utf8'));
  globalThis.fetch = (async (url: any, init?: any) => String(url).startsWith(BUFFER_URL)
    ? server.answer(String(JSON.parse(String(init?.body)).query)) : nativeFetch(url, init)) as typeof fetch;
});
after(async () => { globalThis.fetch = nativeFetch; await db.close(); });
