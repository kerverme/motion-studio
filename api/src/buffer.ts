// Buffer GraphQL client (https://developers.buffer.com). The API key lives only in the BUFFER_API_KEY env var.
// createPost is never retried automatically: a retry after an ambiguous failure could publish twice.
import { AsyncLocalStorage } from 'node:async_hooks';

const env = process.env;
const API_URL = env.BUFFER_API_URL || 'https://api.buffer.com';

// isLocked: still connected, but over the plan's channel limit (Buffer Free allows 3), so Buffer refuses to post to it.
export type Channel = { id: string; name: string; displayName?: string | null; service: string; avatar?: string | null; isLocked?: boolean | null; isDisconnected?: boolean | null };
export type PublishMode = 'shareNow' | 'addToQueue' | 'customScheduled';

// The mode belongs to the delivered job, not the current global default.
export function thumbnailOffsetFor(mode: unknown): number {
  return mode === 'opening_frame' ? 0 : 1500;
}

// ---- configuration
// BUFFER_ENABLED switches the whole integration without touching the key: 'false' means no Buffer request of any kind
// (background sync, channel list, publishing), while publish_log, metric snapshots and the analytics page keep every
// historical row. 'true' turns it on. Unset keeps the earlier behaviour (on whenever BUFFER_API_KEY is set), so this
// release changes nothing until the owner sets the flag. Any other value counts as off: a typo must not start polling.
export type Flag = 'on' | 'off' | 'unset' | 'invalid';
export function flag(): Flag {
  const v = (env.BUFFER_ENABLED ?? '').trim().toLowerCase();
  if (!v) return 'unset';
  if (['1', 'true', 'on', 'yes', 'enabled'].includes(v)) return 'on';
  if (['0', 'false', 'off', 'no', 'disabled'].includes(v)) return 'off';
  return 'invalid';
}
// The key is present (it may still be switched off).
export function configured() {
  return !!env.BUFFER_API_KEY;
}
// Buffer may be called at all.
export function enabled() {
  const f = flag();
  return configured() && (f === 'on' || f === 'unset');
}

// Serialise a JS value as a GraphQL literal. Keys listed in ENUM_KEYS carry enum values that must not be quoted.
const ENUM_KEYS = new Set(['schedulingType', 'mode', 'type']);
function lit(v: unknown, key = ''): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'string') return ENUM_KEYS.has(key) ? v.replace(/[^A-Za-z0-9_]/g, '') : JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return '[' + v.map((x) => lit(x)).join(', ') + ']';
  if (typeof v === 'object') {
    return '{' + Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).map(([k, x]) => `${k}: ${lit(x, k)}`).join(', ') + '}';
  }
  throw new Error('unsupported literal');
}

// outcomeUnknown: the request left this process but no usable answer came back (timeout, dropped connection, HTTP 5xx,
// unreadable 2xx). For createPost that means the post may exist in Buffer, so it must not be offered again until checked.
export class BufferError extends Error {
  constructor(message: string, public status?: number, public retryable = false, public outcomeUnknown = false) {
    super(message);
  }
}

// HTTP 401/403: Buffer refused the API key itself (revoked, expired or replaced). It says nothing about any post.
export class BufferAuthError extends BufferError {
  constructor(status: number) {
    super(`Buffer rejected the API key (HTTP ${status})`, status, false);
  }
}

// BUFFER_ENABLED is off or the key is missing. Thrown before any request is made.
export class BufferDisabledError extends BufferError {
  constructor() {
    super(configured() ? 'Buffer is switched off (BUFFER_ENABLED)' : 'BUFFER_API_KEY is not set on motion-api');
  }
}

// Buffer refused a request because one of its quota windows is used up (HTTP 429 or RATE_LIMIT_EXCEEDED). Buffer answered,
// so a refused createPost was not published. window: which quota, when Buffer said so.
export class BufferRateLimitError extends BufferError {
  constructor(public retryAt: string, public window: QuotaWindow | null = null) {
    super(`Buffer request quota used up${window ? ` (${window})` : ''}; next attempt after ${retryAt}`, 429, false);
  }
}

// The background sync has to wait (backgroundWait). Thrown before any request is made, and never for something the owner started.
export class BufferWaitError extends BufferError {
  constructor(public retryAt: string) {
    super(`Buffer background sync waits until ${retryAt}`);
  }
}

// These say something about the key or the quota, not about one post: whatever is left of a round waits for the next one.
export function endsRound(e: unknown) {
  return e instanceof BufferAuthError || e instanceof BufferRateLimitError || e instanceof BufferWaitError || e instanceof BufferDisabledError;
}

// Circuit breaker for a rejected key. The background sync skips its rounds while the key is known to be rejected:
// the first rejection waits 10 minutes, every further rejected attempt doubles the wait up to 6 hours, and any
// accepted call closes the breaker. Kept in memory only: after a restart the first call simply probes again.
const AUTH_BACKOFF_MIN_MS = 10 * 60_000;
const AUTH_BACKOFF_MAX_MS = 6 * 3600_000;
const AUTH_EARLY_MS = 60_000; // a 10-minute tick that lands a little before the planned time still counts as the retry
let authBlock: { http: number; since: number; attempts: number; nextCheckAt: number } | null = null;

export function authPaused(now = Date.now()) {
  return !!authBlock && now < authBlock.nextCheckAt - AUTH_EARLY_MS;
}

export function authStatus() {
  if (!authBlock) return { ok: true as const };
  return { ok: false as const, code: 'auth_rejected' as const, http: authBlock.http,
    since: new Date(authBlock.since).toISOString(), next_check_at: new Date(authBlock.nextCheckAt).toISOString() };
}

function noteRejected(http: number, now = Date.now()) {
  if (authBlock && authPaused(now)) { authBlock.http = http; return; } // another call inside the same wait: schedule unchanged
  const attempts = (authBlock?.attempts ?? 0) + 1;
  const wait = Math.min(AUTH_BACKOFF_MAX_MS, AUTH_BACKOFF_MIN_MS * 2 ** (attempts - 1));
  const entering = !authBlock;
  authBlock = { http, since: authBlock?.since ?? now, attempts, nextCheckAt: now + wait };
  if (entering) console.error(`Buffer rejected the API key (HTTP ${http}); background sync paused, next attempt ${new Date(authBlock.nextCheckAt).toISOString()}`);
}

let lastOkAt = 0;
// quotaRead: this answer said how much of each window is left.
function noteAccepted(now: number, quotaRead: boolean) {
  lastOkAt = now;
  if (refusal) {
    refusal.passed = true;
    const named = !refusal.window || quota?.windows.some((w) => w.window === refusal!.window);
    if (quotaRead && named && !quota!.windows.some((w) => heldUntil(w, now))) refusal = null; // room everywhere: a larger plan, or the window has moved on
  }
  if (!authBlock) return;
  console.log(`Buffer accepted the API key again (was HTTP ${authBlock.http} since ${new Date(authBlock.since).toISOString()}); background sync resumed`);
  authBlock = null;
}

// ---- rate limits and quota
// Buffer counts every request of the organisation's API keys and MCP connections over three rolling windows (15 minutes,
// 24 hours, 30 days), says in its answers how much of each is left, and refuses with HTTP 429 when one is used up. A
// refused request costs nothing and does not lengthen the wait (https://developers.buffer.com/guides/api-limits.html).
// So what the owner starts is always sent: the quota may have been topped up since the last refusal. The background sync waits
//  - after a refusal, until the time Buffer gave, even when the owner's requests go through again: bought API credits
//    may be paying for those, and the sync must not spend them;
//  - while a window has no more left than the share kept for publishing;
//  - when it has made its own number of requests within 24 hours.
const MIN_MS = 60_000, HOUR_MS = 60 * MIN_MS, DAY_MS = 24 * HOUR_MS;
const REFUSED_WAIT_MS = 15 * MIN_MS, REFUSED_WAIT_MAX_MS = 6 * HOUR_MS; // when Buffer names no time: doubled at each refusal
const TOLD_MAX_MS = 31 * DAY_MS; // no window is longer than 30 days

export type QuotaWindow = '15m' | '24h' | '30d';
// limit and remaining are the plan's own: Buffer adds bought credits to both, and they are taken out again when read.
type Window = { window: QuotaWindow | null; limit: number | null; remaining: number; resetAt: number };
let quota: { seenAt: number; credits: number; windows: Window[] } | null = null;
// passed: a request of the owner was accepted since, so only the background is still waiting
let refusal: { since: number; until: number; hits: number; window: QuotaWindow | null; passed: boolean } | null = null;
let backgroundLog: number[] = [];
const background = new AsyncLocalStorage<boolean>();

// A whole number set by the owner, or null when the variable is unset or not a number.
const intEnv = (name: string) => {
  const v = (env[name] ?? '').trim(), n = Number(v);
  return v !== '' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
};
// Unless the owner sets a number, both follow the plan Buffer reports: the sync spreads at most half of the 30-day quota
// over the days (60 requests a day at most), and a fifth of every window is left for publishing.
const dailyBudget = () => intEnv('BUFFER_SYNC_DAILY_BUDGET') ?? Math.min(60, Math.floor((quota?.windows.find((w) => w.window === '30d')?.limit ?? 3600) / 60));
const reserveOf = (w: Window) => intEnv('BUFFER_QUOTA_RESERVE') ?? Math.max(10, Math.floor((w.limit ?? 0) / 5));

// Retry-After is either delay-seconds or an HTTP-date.
export function parseRetryAfter(v: string | null | undefined, now = Date.now()): number | null {
  const s = (v ?? '').trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return now + Math.min(Number(s) * 1000, TOLD_MAX_MS);
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.min(Math.max(t, now), now + TOLD_MAX_MS) : null;
}
// A rate-limit reset may be epoch seconds, epoch milliseconds, seconds from now or a date.
export function parseReset(v: string | null | undefined, now = Date.now()): number | null {
  const s = (v ?? '').trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (n > 1e12) return n;
    if (n > 1e9) return n * 1000;
    return now + n * 1000;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}
function header(h: Headers, ...names: string[]) {
  for (const n of names) { const v = h.get(n); if (v != null && v.trim() !== '') return v; }
  return null;
}
// Which window a length in seconds, or else a name such as "24h", "600-in-1day" or "15m", stands for.
function windowOf(seconds: number | null, name = ''): QuotaWindow | null {
  if (seconds != null) return seconds <= 3600 ? '15m' : seconds <= 2 * 86400 ? '24h' : '30d';
  return /(^|\D)15[\s_-]*m/i.test(name) ? '15m' : /(^|\D)(24[\s_-]*h|1[\s_-]*d)/i.test(name) ? '24h' : /(^|\D)30[\s_-]*d/i.test(name) ? '30d' : null;
}
// `"15m";r=145;t=464, "24h";r=240;t=24274`: one entry per window, with numeric parameters.
function limitEntries(v: string | null) {
  return ((v ?? '').match(/(?:"(?:[^"\\]|\\.)*"|[^",])+/g) ?? []).map((part) => ({
    name: (part.match(/^\s*"((?:[^"\\]|\\.)*)"/)?.[1] ?? part.split(';')[0]).trim(),
    num: (key: string) => { const m = part.match(new RegExp(`;\\s*${key}\\s*=\\s*(-?\\d+(?:\\.\\d+)?)`, 'i')); return m ? Number(m[1]) : null; },
  }));
}
// RateLimit has what is left of each window (r) and when it frees up (t); RateLimit-Policy has the quota (q) and the length (w).
// An older form describes a single window without naming it. Returns false when the answer says nothing usable.
function readQuota(h: Headers, now: number): boolean {
  const policies = limitEntries(h.get('ratelimit-policy'));
  const credits = Math.max(0, Number(h.get('buffer-ratelimit-credits')) || 0);
  let windows = limitEntries(h.get('ratelimit')).flatMap((x): Window[] => {
    const left = x.num('r'), reset = x.num('t');
    if (left == null) return [];
    const policy = policies.find((p) => p.name === x.name);
    const window = windowOf(policy?.num('w') ?? null, x.name), limit = policy?.num('q') ?? null;
    const bought = window === '15m' ? 0 : credits; // credits never lift the 15-minute limit
    return [{ window, limit: limit == null ? null : Math.max(0, limit - bought), remaining: Math.max(0, left - bought), resetAt: now + (reset != null ? reset * 1000 : lookAgainMs(window)) }];
  }).sort((a, b) => lookAgainMs(a.window) - lookAgainMs(b.window));
  if (!windows.length) {
    const left = header(h, 'ratelimit-remaining', 'x-ratelimit-remaining'), limit = header(h, 'ratelimit-limit', 'x-ratelimit-limit');
    if (left == null || !Number.isFinite(Number(left))) return false;
    windows = [{ window: null, limit: limit != null && Number.isFinite(Number(limit)) ? Number(limit) : null, remaining: Math.max(0, Number(left)),
      resetAt: parseReset(header(h, 'ratelimit-reset', 'x-ratelimit-reset'), now) ?? now + lookAgainMs(null) }];
  }
  quota = { seenAt: now, credits, windows };
  return true;
}
// A rolling window frees up bit by bit, so its reset time may be minutes away again and again: how long the sync leaves
// a window alone at least.
const lookAgainMs = (w: QuotaWindow | null) => (w === '30d' ? 6 * HOUR_MS : w === '24h' ? HOUR_MS : 15 * MIN_MS);
// Until when the sync leaves this window to the owner, or null when it may use it. While something is left it looks once
// a day; a window that is used up is left alone until Buffer's reset time.
function heldUntil(w: Window, now: number): number | null {
  if (w.remaining > reserveOf(w)) return null;
  const until = Math.max(w.resetAt, quota!.seenAt + lookAgainMs(w.window));
  const at = w.remaining > 0 ? Math.min(until, quota!.seenAt + DAY_MS) : until;
  return at > now ? at : null;
}

type GqlError = { message?: string; path?: (string | number)[]; extensions?: { code?: string; window?: string; limitType?: string; retryAfter?: number } };
function refused(h: Headers, why: GqlError | undefined, quotaRead: boolean, now: number) {
  const ext = why?.extensions;
  const empty = quotaRead ? quota!.windows.filter((w) => w.remaining <= 0).sort((a, b) => b.resetAt - a.resetAt)[0] : undefined;
  const window = windowOf(null, String(ext?.window ?? ext?.limitType ?? '')) ?? empty?.window ?? null;
  const told = parseRetryAfter(h.get('retry-after') ?? (ext?.retryAfter != null ? String(ext.retryAfter) : null), now) ?? empty?.resetAt
    ?? parseReset(header(h, 'ratelimit-reset', 'x-ratelimit-reset'), now);
  const hits = refusal && now < refusal.until + HOUR_MS ? refusal.hits + 1 : 1;
  const until = told && told > now ? told : now + Math.min(REFUSED_WAIT_MAX_MS, REFUSED_WAIT_MS * 2 ** (hits - 1));
  const entering = !refusal || now >= refusal.until;
  refusal = { since: entering ? now : refusal!.since, until, hits, window, passed: false };
  const e = new BufferRateLimitError(new Date(until).toISOString(), window);
  if (entering) console.error(`${e.message}; the background sync waits until then`);
  return e;
}

// Runs fn as background work: its requests wait and count as described above.
export function inBackground<T>(fn: () => Promise<T>): Promise<T> {
  return background.run(true, fn);
}
// Why and until when the background sync sends nothing, or null when it may. Makes no request.
export type BackgroundWait = { until: number; why: 'refused' | 'reserve' | 'budget'; window: QuotaWindow | null };
export function backgroundWait(now = Date.now()): BackgroundWait | null {
  const waits: BackgroundWait[] = [];
  if (refusal && now < refusal.until) waits.push({ until: refusal.until, why: 'refused', window: refusal.window });
  for (const w of quota?.windows ?? []) {
    const until = heldUntil(w, now);
    if (until) waits.push({ until, why: w.remaining > 0 ? 'reserve' : 'refused', window: w.window });
  }
  backgroundLog = backgroundLog.filter((t) => t > now - DAY_MS);
  if (backgroundLog.length >= dailyBudget()) waits.push({ until: (backgroundLog[0] ?? now) + DAY_MS, why: 'budget', window: null });
  return waits.reduce<BackgroundWait | null>((a, b) => (!a || b.until > a.until ? b : a), null);
}
// The window that stops the owner too, by Buffer's last answer: one it refused, or one it reported empty with nothing to go on.
function usedUp(now: number): { since: number; until: number; window: QuotaWindow | null } | null {
  const said = refusal && !refusal.passed && now < refusal.until ? [refusal] : [];
  const empty = (quota?.windows ?? []).filter((w) => w.remaining <= 0 && w.resetAt > now && w.window !== said[0]?.window && (w.window === '15m' || !quota!.credits))
    .map((w) => ({ since: quota!.seenAt, until: w.resetAt, window: w.window }));
  return [...said, ...empty].sort((a, b) => b.until - a.until)[0] ?? null;
}

// Checked before every request.
function gate(now: number) {
  if (!enabled()) throw new BufferDisabledError();
  if (!background.getStore()) return;
  const wait = backgroundWait(now);
  if (wait) throw new BufferWaitError(new Date(wait.until).toISOString());
  backgroundLog.push(now);
}

export type BufferState = 'disabled' | 'not_configured' | 'unchecked' | 'connected' | 'auth_expired' | 'permission_denied' | 'rate_limited';
// One status for the API and the UI. Makes no request.
export function status(now = Date.now()) {
  const iso = (t: number) => new Date(t).toISOString();
  const f = flag(), wait = backgroundWait(now), windows = (quota?.windows ?? []).filter((w) => w.resetAt > now); // past its reset a number says nothing
  const base = {
    enabled: enabled(), flag: f, configured: configured(), metrics_available: metricsAvailable(now),
    last_ok_at: lastOkAt ? iso(lastOkAt) : null,
    quota: windows.length ? { seen_at: iso(quota!.seenAt), credits: quota!.credits,
      windows: windows.map((w) => ({ window: w.window, limit: w.limit, remaining: w.remaining, reset_at: iso(w.resetAt) })) } : null,
    background_requests_24h: backgroundLog.length, background_budget_24h: dailyBudget(),
    background_wait: wait && { until: iso(wait.until), why: wait.why, window: wait.window },
  };
  if (f === 'off' || f === 'invalid') return { ...base, state: 'disabled' as BufferState };
  if (!configured()) return { ...base, state: 'not_configured' as BufferState };
  if (authBlock) {
    return { ...base, state: (authBlock.http === 403 ? 'permission_denied' : 'auth_expired') as BufferState, http: authBlock.http,
      since: iso(authBlock.since), next_check_at: iso(authBlock.nextCheckAt) };
  }
  const empty = usedUp(now);
  if (empty) return { ...base, state: 'rate_limited' as BufferState, limited_window: empty.window, since: iso(empty.since), next_check_at: iso(empty.until) };
  return { ...base, state: (lastOkAt ? 'connected' : 'unchecked') as BufferState };
}

// For tests: forget everything learned at runtime (breaker, quota, budget, caches).
export function resetForTests() {
  authBlock = null; refusal = null; quota = null; backgroundLog = []; lastOkAt = 0;
  orgCache = null; chCache = null; metricsDeniedUntil = 0;
}

const errorText = (errors: GqlError[]) => errors.map((e) => e?.message ?? 'error').join('; ').slice(0, 500);

// Sends one GraphQL document and returns Buffer's answer: data, errors, or both. No answer, an unreadable one, a refused
// key and a used-up quota throw.
async function ask<T>(query: string, tries = 1): Promise<{ data: T | null; errors: GqlError[]; status: number }> {
  for (let i = 1; ; i++) {
    try {
      gate(Date.now());
      let r: Response;
      try {
        r = await fetch(API_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${env.BUFFER_API_KEY}` },
          body: JSON.stringify({ query }),
          signal: AbortSignal.timeout(30_000),
        });
      } catch (e) {
        // the request may have reached Buffer: the outcome is unknown
        throw new BufferError(`Buffer did not answer (${e instanceof Error ? e.name : 'error'})`, undefined, true, true);
      }
      const text = await r.text().catch(() => '');
      let body: { data?: T | null; errors?: GqlError[] } | null = null;
      try { body = JSON.parse(text); } catch { /* handled below */ }
      const now = Date.now(), errors = body?.errors ?? [], down = r.status >= 500;
      const quotaRead = readQuota(r.headers, now);
      const limited = errors.find((e) => e?.extensions?.code === 'RATE_LIMIT_EXCEEDED');
      if (r.status === 429 || limited) throw refused(r.headers, limited ?? errors[0], quotaRead, now);
      if (r.status === 401 || r.status === 403) { noteRejected(r.status, now); throw new BufferAuthError(r.status); }
      if (r.ok) noteAccepted(now, quotaRead);
      if (!body) throw new BufferError(`Buffer returned HTTP ${r.status} (not JSON)`, r.status, down, r.ok || down);
      if (down || (!errors.length && (!r.ok || !body.data))) throw new BufferError(errors.length ? errorText(errors) : `Buffer HTTP ${r.status}`, r.status, down, down);
      return { data: body.data ?? null, errors, status: r.status };
    } catch (e) {
      if (i >= tries || !(e instanceof BufferError) || !e.retryable) throw e;
      await new Promise((res) => setTimeout(res, 1500 * i));
    }
  }
}
// The usual case: any error means there is no result.
async function gql<T>(query: string, tries = 1): Promise<T> {
  const { data, errors, status } = await ask<T>(query, tries);
  if (errors.length) throw new BufferError(errorText(errors), status);
  return data as T;
}

let orgCache: { id: string; name: string } | null = null;
export async function organization() {
  if (orgCache) return orgCache;
  const d = await gql<{ account: { organizations: { id: string; name: string }[] } }>('query { account { organizations { id name } } }', 2);
  const orgs = d.account.organizations;
  if (!orgs.length) throw new BufferError('No Buffer organization found for this API key');
  const want = env.BUFFER_ORGANIZATION_ID;
  const org = (want ? orgs.find((o) => o.id === want) : orgs[0]) ?? orgs[0];
  orgCache = org;
  return org;
}

let chCache: { at: number; list: Channel[] } | null = null;
export async function channels(force = false): Promise<Channel[]> {
  if (!force && chCache && Date.now() - chCache.at < 60_000) return chCache.list;
  const org = await organization();
  const d = await gql<{ channels: Channel[] }>(`query { channels(input: {organizationId: ${JSON.stringify(org.id)}}) { id name displayName service avatar isLocked isDisconnected } }`, 2);
  chCache = { at: Date.now(), list: d.channels };
  return d.channels;
}

export const SERVICES = ['instagram', 'facebook', 'tiktok', 'twitter'] as const;
// Why Buffer will not post to this channel, or null when it will.
export function unavailableReason(ch: Channel): 'locked' | 'disconnected' | null {
  return ch.isLocked ? 'locked' : ch.isDisconnected ? 'disconnected' : null;
}
export function normService(s: string) {
  const x = (s || '').toLowerCase();
  return x === 'x' ? 'twitter' : x;
}

export type PostRequest = {
  channel: Channel;
  text: string;
  videoUrl: string;
  mode: PublishMode;
  dueAt?: string;
  thumbnailOffsetMs?: number;
  aiDisclosure?: boolean;
};

export function buildInput(p: PostRequest) {
  const svc = normService(p.channel.service);
  const input: Record<string, unknown> = {
    text: p.text,
    channelId: p.channel.id,
    schedulingType: 'automatic',
    mode: p.mode,
    assets: [{ video: { url: p.videoUrl, ...(p.thumbnailOffsetMs != null && svc !== 'facebook' && svc !== 'twitter' ? { metadata: { thumbnailOffset: p.thumbnailOffsetMs } } : {}) } }],
  };
  if (p.mode === 'customScheduled') input.dueAt = p.dueAt;
  if (svc === 'instagram') input.metadata = { instagram: { type: 'reel', shouldShareToFeed: true, ...(p.aiDisclosure ? { isAiGenerated: true } : {}) } };
  else if (svc === 'facebook') input.metadata = { facebook: { type: 'reel' } };
  else if (svc === 'tiktok') input.metadata = { tiktok: { ...(p.aiDisclosure ? { isAiGenerated: true } : {}) } };
  return input;
}

export function buildMutation(p: PostRequest) {
  return `mutation { createPost(input: ${lit(buildInput(p))}) { ... on PostActionSuccess { post { id status dueAt } } ... on MutationError { message } } }`;
}

export type PostInfo = {
  id: string; status: string; text?: string | null; sentAt?: string | null; dueAt?: string | null; externalLink?: string | null;
  error?: { message: string } | null; metrics?: { type: string; value: number; unit: string }[] | null; metricsUpdatedAt?: string | null;
};

// Reading metrics needs the insightsRead scope on the API key, which a Free plan may not have. When Buffer refuses
// them, keep tracking post status without metrics and ask again after a day rather than spending quota every hour.
let metricsDeniedUntil = 0;
export function metricsAvailable(now = Date.now()) {
  return now >= metricsDeniedUntil;
}

// Buffer counts requests, not posts, and takes up to 30 aliases in one document.
export const LOOKUP_BATCH = 25;
export type PostAnswer = { id: string; post: PostInfo | null } | { id: string; failed: string; lost: boolean };
const lookup = (ids: string[], withMetrics: boolean) => `query { ${ids.map((id, i) => `p${i}: post(input: {id: ${JSON.stringify(id)}}) {`
  + ` id status text sentAt dueAt externalLink error { message }${withMetrics ? ' metrics { type value unit } metricsUpdatedAt' : ''} }`).join(' ')} }`;

// Asks Buffer about posts, LOOKUP_BATCH in one request, and yields the answers as they come in. Posts of different groups
// never share a request. At most maxRequests are sent; a post that was not yielded has not been asked about.
//  - post null: Buffer accepted the key and answered, without any error, that there is no such post (then marked deleted);
//  - failed: Buffer's error about this one post, or (lost) no usable answer to the request, which ends the round;
//  - a rejected key and a used-up quota throw (endsRound).
// One refused post can empty the answer about all others, so the refused one is set aside and the rest is asked again.
export async function* lookupPosts(groups: string[][], maxRequests: number): AsyncGenerator<PostAnswer> {
  const todo: { ids: string[]; plain?: boolean }[] = [];
  for (const ids of groups) for (let i = 0; i < ids.length; i += LOOKUP_BATCH) todo.push({ ids: ids.slice(i, i + LOOKUP_BATCH) });
  for (let sent = 0; todo.length && sent < maxRequests; sent++) {
    const { ids: batch, plain } = todo.shift()!, withMetrics = !plain && metricsAvailable();
    let data: Record<string, PostInfo | null> | null, errors: GqlError[];
    try {
      ({ data, errors } = await ask<Record<string, PostInfo | null>>(lookup(batch, withMetrics), 2));
    } catch (e) {
      if (endsRound(e) || !(e instanceof BufferError)) throw e;
      for (const id of batch) yield { id, failed: e.message, lost: true };
      return;
    }
    const found = batch.some((_, i) => data?.['p' + i]);
    if (!found && withMetrics && errors.some((e) => e.path?.includes('metrics') || /scope|insight|permission|forbidden|not authori[sz]ed|plan/i.test(e.message ?? ''))) {
      todo.unshift({ ids: batch, plain: true }); // perhaps only the metrics are refused: ask for the same posts without them
      continue;
    }
    if (found && (plain || errors.some((e) => String(e.path?.[1]).startsWith('metrics')))) metricsDeniedUntil = Date.now() + DAY_MS;
    const blamed = new Map(errors.map((e) => [String(e.path?.[0]), e.message ?? 'refused']));
    const rest: string[] = [];
    for (const [i, id] of batch.entries()) {
      const post = data?.['p' + i], why = blamed.get('p' + i);
      if (post) yield { id, post };
      else if (why != null) yield { id, failed: why, lost: false };
      else if (post === null && !errors.length) yield { id, post: null };
      else rest.push(id);
    }
    if (!rest.length) continue;
    if (rest.length < batch.length) todo.unshift({ ids: rest });
    else if (rest.length === 1) yield { id: rest[0], failed: errorText(errors) || 'no answer', lost: false };
    else todo.unshift({ ids: rest.slice(0, Math.ceil(rest.length / 2)) }, { ids: rest.slice(Math.ceil(rest.length / 2)) }); // the errors do not say which post
  }
}

export type BufferPostSummary = { id: string; status: string; text?:string|null; channelId: string; createdAt: string; assets: { source?: string | null; thumbnail?: string | null }[] };

// Recent posts of the organisation (optionally per channel). Used to detect a clip that is already in Buffer,
// whether it was posted from this UI, retried inside Buffer, or posted by hand.
export async function recentPosts(opts: { channelIds?: string[]; statuses?: string[]; first?: number } = {}): Promise<BufferPostSummary[]> {
  const org = await organization();
  const st = (opts.statuses ?? ['needs_approval', 'scheduled', 'sending', 'sent', 'error']).map((s) => s.replace(/[^a-z_]/g, '')).join(', ');
  const ch = opts.channelIds?.length ? `, channelIds: ${JSON.stringify(opts.channelIds)}` : '';
  const q = `query { posts(first: ${opts.first ?? 100}, input: {organizationId: ${JSON.stringify(org.id)}, filter: {status: [${st}]${ch}}}) { edges { node { id status text channelId createdAt assets { source thumbnail } } } } }`;
  const d = await gql<{ posts: { edges: { node: BufferPostSummary }[] } }>(q, 2);
  return d.posts.edges.map((e) => ({ ...e.node, status: String(e.node.status || '').toLowerCase() }));
}

// Buffer may re-host the video (TikTok), so also look for our URL inside the thumbnail link it generates.
export function postUsesVideo(p: BufferPostSummary, videoUrl: string) {
  const enc = encodeURIComponent(videoUrl);
  let dec = videoUrl;
  try { dec = decodeURI(videoUrl); } catch { /* keep */ }
  return (p.assets || []).some((a) => {
    const src = a.source || '', th = a.thumbnail || '';
    return src === videoUrl || src === dec || th.includes(enc) || th.includes(encodeURIComponent(dec));
  });
}

export async function createPost(p: PostRequest): Promise<{ id: string; status?: string; dueAt?: string | null }> {
  const { data, errors, status } = await ask<{ createPost?: { post?: { id: string; status?: string; dueAt?: string | null }; message?: string } | null }>(buildMutation(p));
  const made = data?.createPost;
  if (made?.post) return made.post; // it exists, even when Buffer could not tell one of its fields
  throw new BufferError(made?.message || errorText(errors) || 'Buffer refused the post', status);
}
