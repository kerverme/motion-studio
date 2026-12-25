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
// said: Buffer's own words, when it did answer.
export class BufferError extends Error {
  constructor(message: string, public status?: number, public retryable = false, public outcomeUnknown = false, public said = '') {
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

// Buffer gives no list that is sure to have the newest posts, so a clip that is about to be published may be out already.
export class BufferUnsortedError extends BufferError {}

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

let lastOkAt = 0, acceptedCount = 0;
// quotaRead: this answer said how much of each window is left.
function noteAccepted(now: number, quotaRead: boolean) {
  lastOkAt = now;
  acceptedCount++;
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
const background = new AsyncLocalStorage<{ once: boolean }>();

// A whole number set by the owner, or null when the variable is unset or not a number.
const intEnv = (name: string) => {
  const v = (env[name] ?? '').trim(), n = Number(v);
  return v !== '' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
};
// Unless the owner sets a number, both follow the plan Buffer reports: the sync spreads at most half of the 30-day quota
// over the days (60 requests a day at most), and a fifth of every window is left for publishing.
const dailyBudget = () => intEnv('BUFFER_SYNC_DAILY_BUDGET') ?? Math.min(60, Math.floor((quota?.windows.find((w) => w.window === '30d')?.limit ?? 3600) / 60));
const reserveOf = (w: Window) => Math.min(intEnv('BUFFER_QUOTA_RESERVE') ?? Math.max(10, Math.floor((w.limit ?? 0) / 5)),
  w.limit == null ? Infinity : Math.floor(w.limit / 2)); // one number for windows of 150 and 3,000: never more than half of either

// Retry-After is either delay-seconds or an HTTP-date.
export function parseRetryAfter(v: string | null | undefined, now = Date.now()): number | null {
  const s = (v ?? '').trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return now + Math.min(Number(s) * 1000, TOLD_MAX_MS);
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.min(Math.max(t, now), now + TOLD_MAX_MS) : null;
}
// A rate-limit reset may be epoch seconds, epoch milliseconds, seconds from now or a date. One that lies further ahead than
// the window is long says nothing.
export function parseReset(v: string | null | undefined, now = Date.now(), longest = TOLD_MAX_MS): number | null {
  const s = (v ?? '').trim(), n = /^\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
  const t = !s ? NaN : Number.isNaN(n) ? Date.parse(s) : n > 1e12 ? n : n > 1e9 ? n * 1000 : now + n * 1000;
  return Number.isFinite(t) && t <= now + longest + MIN_MS ? t : null;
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
    // credits never lift the 15-minute limit; numbers well below the credits cannot include them (the two may be counted a
    // request or so apart)
    const bought = window === '15m' || left < credits - 10 || (limit != null && limit <= credits) ? 0 : credits;
    const at = parseReset(reset == null ? null : String(reset), now, window ? LENGTH_MS[window] : undefined);
    return [{ window, limit: limit == null ? null : limit - bought, remaining: Math.max(0, left - bought), resetAt: at != null && at >= now ? at : now + lookAgainMs(window) }];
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
const LENGTH_MS: Record<QuotaWindow, number> = { '15m': 15 * MIN_MS, '24h': DAY_MS, '30d': 30 * DAY_MS };
// Until when the sync leaves this window to the owner, or null when it may use it. While something is left it looks once
// a day, however often the owner uses Buffer; a window that is used up is left alone until Buffer's reset time.
function heldUntil(w: Window, now: number): number | null {
  if (w.remaining > reserveOf(w)) return null;
  const again = quota!.seenAt + lookAgainMs(w.window), until = Math.max(w.resetAt, again);
  const at = w.remaining > 0 ? Math.min(until, Math.max(again, (backgroundLog.at(-1) ?? 0) + DAY_MS)) : until;
  return at > now ? at : null;
}

type GqlError = { message?: string; path?: (string | number)[]; extensions?: { code?: string; window?: string; limitType?: string; retryAfter?: number; retryAfterSeconds?: number } };
function refused(h: Headers, why: GqlError | undefined, quotaRead: boolean, now: number) {
  const ext = why?.extensions;
  const empty = quotaRead ? quota!.windows.filter((w) => w.remaining <= 0).sort((a, b) => b.resetAt - a.resetAt)[0] : undefined;
  const window = windowOf(null, String(ext?.window ?? ext?.limitType ?? '')) ?? empty?.window ?? null;
  const told = parseRetryAfter(h.get('retry-after') ?? String(ext?.retryAfterSeconds ?? ext?.retryAfter ?? ''), now) ?? empty?.resetAt
    ?? parseReset(header(h, 'ratelimit-reset', 'x-ratelimit-reset'), now);
  const hits = refusal && now < refusal.until + HOUR_MS ? refusal.hits + 1 : 1;
  const until = told && told > now ? told : now + Math.min(REFUSED_WAIT_MAX_MS, REFUSED_WAIT_MS * 2 ** (hits - 1));
  const entering = !refusal || now >= refusal.until;
  refusal = { since: entering ? now : refusal!.since, until, hits, window, passed: false };
  const e = new BufferRateLimitError(new Date(until).toISOString(), window);
  if (entering) console.error(`${e.message}; the background sync waits until then`);
  return e;
}

// Runs fn as background work: its requests wait and count as described above. once: no request is sent a second time when
// Buffer does not answer it, because it did not answer the last round either.
export function inBackground<T>(fn: () => Promise<T>, once = false): Promise<T> {
  return background.run({ once }, fn);
}
// How many requests Buffer has accepted so far, whoever sent them.
export const accepted = () => acceptedCount;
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
  // Buffer's reset time is when the oldest request leaves the window, often minutes away. With the time it was read, a number
  // is worth showing for longer than that; "nothing left" is not.
  const shown = (w: Window) => w.resetAt > now || (w.remaining > 0 && now < quota!.seenAt + Math.min(DAY_MS, w.window ? LENGTH_MS[w.window] : lookAgainMs(null)));
  const f = flag(), wait = backgroundWait(now), windows = (quota?.windows ?? []).filter(shown);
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
  orgCache = null; chCache = null; metricsDeniedUntil = 0; metricsLeftOut.clear(); stopped = []; ownWillDo = ownFirst = false;
}

const errorText = (errors: GqlError[]) => errors.map((e) => e.message ?? 'error').join('; ').slice(0, 500);
const withCodes = (errors: GqlError[]) => errors.map((e) => errorText([e]) + (e.extensions?.code ? ` [${e.extensions.code}]` : '')).join('; ').slice(0, 500); // for the log
// Whether an error is Buffer's decision, which stays the same when asked again, rather than something that went wrong on
// its side. By a code that says so (UNAUTHORIZED, FORBIDDEN, NOT_FOUND, …), else by its words.
const ACCESS = /not allowed|not authori[sz]ed|unauthori[sz]ed|forbidden|permission|denied/i;
const GONE = /not[ _]?found|could not find|does not exist|no longer exists/i, NO_ACCESS = new RegExp(`${ACCESS.source}|${GONE.source}`, 'i');
const TROUBLE = /UNEXPECTED|INTERNAL|UNAVAILABLE|TIMEOUT|GATEWAY|timed out|try again|went wrong|unknown error|network error|socket hang up|ECONN|(status|http|code|error)\W{0,3}5\d\d\b/i;
const RULE = /invalid|required|too (long|many|large|short)|limit|not supported|unsupported|must (be|have|contain|not)|duplicate|exceed/i;
// a GraphQL server gives INTERNAL_SERVER_ERROR to every error without a code of its own, "not allowed" included
const codeOf = (e: GqlError) => String(e.extensions?.code ?? '').replace(/^INTERNAL_SERVER_ERROR$/i, '');
function saysNo(e: GqlError) {
  const code = codeOf(e), words = e.message ?? '';
  if (/^(UNAUTH|FORBIDDEN|NOT_?FOUND|LIMIT|INVALID|BAD_(REQUEST|USER_INPUT)|GRAPHQL_)/i.test(code) || ACCESS.test(words)) return true;
  return !TROUBLE.test(code + ' ' + words) && (GONE.test(words) || RULE.test(words));
}
// "Not found" about the post itself, not about the channel it was for.
const saysGone = (e: GqlError) => saysNo(e) && GONE.test(codeOf(e) + ' ' + e.message) && !/channel|profile|account|organi[sz]ation/i.test(e.message ?? '');

// Sends one GraphQL document and returns Buffer's answer: data, errors, or both. No answer, an unreadable one, a refused
// key and a used-up quota throw. usable: errors that are an answer even when they come with HTTP 5xx.
async function ask<T>(query: string, tries = 1, usable: (errors: GqlError[]) => boolean = () => false): Promise<{ data: T | null; errors: GqlError[]; status: number }> {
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
      let body: { data?: T | null; errors?: unknown } | null = null;
      try { body = JSON.parse(text); } catch { /* handled below */ }
      const errors = (body?.errors == null ? [] : [body.errors].flat()).map((e): GqlError => (e && typeof e === 'object' ? e : { message: String(e) }));
      // no "no" from Buffer in any of these: a post it was asked to make may exist
      const now = Date.now(), down = r.status >= 500, unknown = r.status < 400 || r.status === 408 || down;
      const quotaRead = readQuota(r.headers, now);
      const limited = errors.find((e) => e.extensions?.code === 'RATE_LIMIT_EXCEEDED');
      if (r.status === 429 || limited) throw refused(r.headers, limited ?? errors[0], quotaRead, now);
      if (r.status === 401 || r.status === 403) { noteRejected(r.status, now); throw new BufferAuthError(r.status); }
      if (r.ok) noteAccepted(now, quotaRead);
      if (!body) throw new BufferError(`Buffer returned HTTP ${r.status} (not JSON)`, r.status, down, unknown);
      if ((down && !usable(errors)) || (!errors.length && (!r.ok || !body.data))) throw new BufferError(errorText(errors) || `Buffer HTTP ${r.status}`, r.status, down, unknown, errorText(errors));
      return { data: body.data ?? null, errors, status: r.status };
    } catch (e) {
      if (i >= tries || !(e instanceof BufferError) || !e.retryable || background.getStore()?.once) throw e;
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
  return `mutation { createPost(input: ${lit(buildInput(p))}) { __typename ... on PostActionSuccess { post { id status dueAt } } ... on MutationError { message } } }`;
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
// Posts whose metrics emptied the answer about every post in the request: they are asked about without them for a week.
const metricsLeftOut = new Map<string, number>();

// Buffer counts requests, not posts, and takes up to 30 aliases in one document.
export const LOOKUP_BATCH = 25;
//  - post null: Buffer accepted the key and answered, without any error, that there is no such post;
//  - failed: Buffer's error about this one post (final: its decision, not a passing failure; gone: it says "not found");
//  - lost: no usable answer to the request, so nothing is known about the post (named: by an error, which may mean that
//    Buffer fails at this one). This ends the lookups.
export type PostAnswer = { id: string; post: PostInfo | null } | { id: string; failed: string; final: boolean; gone: boolean } | { id: string; lost: string; named: boolean };
const lookup = (ids: string[], metrics: Set<string>) => `query { ${ids.map((id, i) => `p${i}: post(input: {id: ${JSON.stringify(id)}}) {`
  + ` id status text sentAt dueAt externalLink error { message }${metrics.has(id) ? ' metrics { type value unit } metricsUpdatedAt' : ''} }`).join(' ')} }`;

// Asks Buffer about posts, LOOKUP_BATCH in one request, and yields the answers as they come in. Posts of different groups
// never share a request. At most maxRequests are sent; nothing is known about a post that was not yielded. A rejected key
// and a used-up quota throw (endsRound).
// One refused post can empty the answer about all others, so the refused one is set aside and the rest is asked again. An
// error that names no post counts as the refusal of one of them only when it speaks of access; else the request failed.
export async function* lookupPosts(groups: string[][], maxRequests: number, tries = 2): AsyncGenerator<PostAnswer> {
  const todo: { ids: string[]; plain?: boolean }[] = [];
  for (const ids of groups) for (let i = 0; i < ids.length; i += LOOKUP_BATCH) todo.push({ ids: ids.slice(i, i + LOOKUP_BATCH) });
  const refused = new Set<string>(); // posts whose metrics Buffer would not give in this run
  let metricsRead = false;
  // Posts named by an answer that told nothing about any post, with Buffer's words. It fails at these, or at everything and
  // names some: asking about the others tells.
  const suspects = new Map<string, string>();
  const blamed = () => [...suspects].map(([id, failed]): PostAnswer => ({ id, failed, final: false, gone: false }));
  for (let sent = 0; todo.length && sent < maxRequests; sent++) {
    const { ids: batch, plain } = todo.shift()!, now = Date.now();
    const asked = new Set(plain || !metricsAvailable(now) ? [] : batch.filter((id) => now >= (metricsLeftOut.get(id) ?? 0)));
    const lost = (why: string) => [...new Set([...suspects.keys(), ...batch])].map((id): PostAnswer => ({ id, lost: why, named: suspects.has(id) }));
    let data: Record<string, PostInfo | null> | null, errors: GqlError[];
    try {
      ({ data, errors } = await ask<Record<string, PostInfo | null>>(lookup(batch, asked), tries, (errors) => errors.some((e) => e.path?.length || NO_ACCESS.test(e.message ?? ''))));
    } catch (e) {
      if (endsRound(e) || !(e instanceof BufferError)) { yield* blamed(); throw e; }
      yield* lost(e.message);
      return;
    }
    const about = (i: number) => errors.find((e) => e.path?.[0] === 'p' + i);
    const found = batch.filter((_, i) => data?.['p' + i]);
    // Metrics refused: for the posts Buffer names, or for whatever the request asked about. Without a single post in the
    // answer it is asked again without them, for those posts or, when that keeps happening, for all.
    const noMetrics = batch.filter((id, i) => { const e = asked.has(id) && about(i); return !!e && (String(e.path![1]).startsWith('metrics') || (!data?.['p' + i] && METRICS_REFUSED.test(e.message ?? ''))); });
    for (const id of noMetrics) refused.add(id);
    if (found.some((id) => asked.has(id) && !noMetrics.includes(id))) metricsRead = true;
    if (!found.length && asked.size && (noMetrics.length || errors.some((e) => !e.path?.length && MAYBE_METRICS.test(e.message ?? '')))) {
      for (const id of noMetrics) metricsLeftOut.set(id, now + 7 * DAY_MS);
      todo.unshift({ ids: batch, plain: !noMetrics.length || (!metricsRead && refused.size > noMetrics.length + 1) });
      continue;
    }
    if (found.length && !metricsRead && (plain || refused.size > 1)) {
      metricsDeniedUntil = now + DAY_MS;
      for (const id of refused) metricsLeftOut.delete(id); // it was not about these posts
    }
    const named = batch.filter((_, i) => about(i)), decides = named.length ? saysNo : (e: GqlError) => NO_ACCESS.test(e.message ?? '');
    if (!found.length && !(errors.length ? errors.some(decides) : batch.some((_, i) => data?.['p' + i] !== undefined))) { // nothing about any post
      const first = !suspects.size;
      for (const [i, id] of batch.entries()) { const why = about(i); if (why) suspects.set(id, withCodes([why])); }
      const others = batch.filter((id) => !suspects.has(id));
      if (first && suspects.size && others.length) { todo.unshift({ ids: others, plain }); continue; }
      yield* lost(withCodes(errors) || 'no answer');
      return;
    }
    yield* blamed();
    suspects.clear();
    const rest: string[] = [];
    for (const [i, id] of batch.entries()) {
      const post = data?.['p' + i], why = about(i);
      if (post) yield { id, post };
      else if (why) yield { id, failed: withCodes([why]), final: saysNo(why), gone: saysGone(why) };
      else if (post === null && !errors.length) yield { id, post: null };
      else rest.push(id);
    }
    if (!rest.length) continue;
    if (rest.length < batch.length) { todo.unshift({ ids: rest }); continue; }
    // no access, and the errors do not say to which post
    if (rest.length === 1) yield { id: rest[0], failed: withCodes(errors), final: true, gone: false };
    else todo.unshift({ ids: rest.slice(0, Math.ceil(rest.length / 2)) }, { ids: rest.slice(Math.ceil(rest.length / 2)) });
  }
}
const METRICS_REFUSED = /scope|insight|metric|analytics|\bplan\b/i, MAYBE_METRICS = new RegExp(METRICS_REFUSED.source + '|permission|forbidden|not authori[sz]ed', 'i');

export type BufferPostSummary = { id: string; status: string; text?:string|null; channelId: string; createdAt: string; assets: { source?: string | null; thumbnail?: string | null }[] };

// Recent posts of the organisation (optionally per channel), the newest first. Used to detect a clip that is already in
// Buffer, whether it was posted from this UI, retried inside Buffer, or posted by hand.
// When Buffer does not sort them, a list in its own order is as good if nothing can be missing from it: it is far from full
// (Buffer may leave out posts this key may not see) or has the newest first anyway. For a publish (sure) any other has to
// do only when it is all there is: Buffer answers that it does not know the order, or this has stopped three publishes in
// a day, the first of them three hours ago. Its own list then does until a publish gets a sorted one again.
// The background takes what it gets. As it may have one request only, it begins with the other list than the last time
// until Buffer sorts one.
let stopped: number[] = [], ownWillDo = false, ownFirst = false;
const NEWEST_FIRST = 'sort: [{field: createdAt, direction: desc}], ', NAMES_IT = /sort|createdAt|direction|\bdesc\b/i;
const NOT_KNOWN = /not defined|not exist|\bunknown\b|\bexpected\b|cannot represent|invalid|not supported/i; // what a GraphQL server says of an argument
export async function recentPosts(opts: { channelIds?: string[]; statuses?: string[]; sure?: boolean } = {}): Promise<BufferPostSummary[]> {
  const org = await organization(), first = 100; // the most Buffer gives
  const st = (opts.statuses ?? ['needs_approval', 'scheduled', 'sending', 'sent', 'error']).map((s) => s.replace(/[^a-z_]/g, '')).join(', ');
  const ch = opts.channelIds?.length ? `, channelIds: ${JSON.stringify(opts.channelIds)}` : '';
  const list = async (sort: string) => {
    const d = await gql<{ posts: { edges: { node: BufferPostSummary }[] } }>(`query { posts(first: ${first}, input: {organizationId: ${JSON.stringify(org.id)}, ${sort}`
      + `filter: {status: [${st}]${ch}}}) { edges { node { id status text channelId createdAt assets { source thumbnail } } } } }`);
    return d.posts.edges.map((e) => ({ ...e.node, status: String(e.node.status || '').toLowerCase() }));
  };
  const order = !background.getStore() ? [NEWEST_FIRST, '', NEWEST_FIRST] : ownFirst ? ['', NEWEST_FIRST] : [NEWEST_FIRST, ''];
  if (!background.getStore() || !backgroundWait()) ownFirst = !!order[0];
  let own: BufferPostSummary[] = [], enough = false, failed: BufferError | null = null;
  for (const sort of order) {
    try {
      const posts = await list(sort);
      if (sort) { if (opts.sure) { stopped = []; ownWillDo = false; } ownFirst = false; return posts; }
      own = posts;
      enough = posts.length < 0.8 * first || posts.every((p, i) => !i || Date.parse(p.createdAt) <= Date.parse(posts[i - 1].createdAt));
      if (enough) break;
    } catch (e) {
      if (own.length && e instanceof BufferWaitError) break;
      if (!sort || endsRound(e) || !(e instanceof BufferError)) throw e;
      failed = e;
      if (e.retryable && !own.length) await new Promise((res) => setTimeout(res, 1500));
    }
  }
  if (failed) {
    console.error('Buffer gives no list with the newest posts first, only one in its own order:', failed.message);
    const words = failed.message, notKnown = !failed.retryable && NAMES_IT.test(words) && NOT_KNOWN.test(words) && !TROUBLE.test(words);
    if (opts.sure && !enough && !notKnown && !ownWillDo) {
      const now = Date.now();
      stopped = [...stopped.filter((at) => at > now - DAY_MS), now];
      ownWillDo = stopped.length >= 3 && now >= stopped[0] + 3 * HOUR_MS;
      if (!ownWillDo) throw new BufferUnsortedError(words);
    }
  }
  return own;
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
  const { data, errors, status } = await ask<{ createPost?: { __typename?: string; post?: { id: string; status?: string; dueAt?: string | null }; message?: string } | null }>(buildMutation(p));
  const made = data?.createPost;
  if (made?.post) return made.post; // it exists, even when Buffer could not tell one of its fields
  // Only a clear "no" means that nothing was posted. Buffer's own trouble comes in the form of a refusal as well (as an
  // UnexpectedError, or in the words of its old API), and an error inside the result comes after the post was made.
  const no = made?.message ? saysNo({ message: made.message, extensions: { code: made.__typename } }) || !(/^Unexpected/.test(made.__typename ?? '') || TROUBLE.test(made.message))
    : (status >= 400 && status !== 408) || (errors.length > 0 && errors.every((e) => saysNo(e) && e.path?.[1] == null));
  const said = made?.message || errorText(errors);
  throw new BufferError(said || 'Buffer gave no result', status, false, !no, said);
}
