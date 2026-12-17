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

// Buffer's rate limit (HTTP 429 or RATE_LIMIT_EXCEEDED), or a request held back because Buffer already said to wait
// (sent=false). Buffer answered, so a refused createPost was not published.
export class BufferRateLimitError extends BufferError {
  constructor(public retryAt: string, public sent: boolean) {
    super(`Buffer rate limit reached; next attempt after ${retryAt}`, 429, false);
  }
}

// The background sync's own share of the quota is used up. Thrown before any request is made.
export class BufferBudgetError extends BufferError {
  constructor(public retryAt: string) {
    super(`Buffer background budget used up until ${retryAt}`);
  }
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
function noteAccepted(now = Date.now()) {
  lastOkAt = now;
  if (!authBlock) return;
  console.log(`Buffer accepted the API key again (was HTTP ${authBlock.http} since ${new Date(authBlock.since).toISOString()}); background sync resumed`);
  authBlock = null;
}

// ---- rate limits and quota
// Buffer limits requests per client over rolling windows and answers HTTP 429 with Retry-After when one is used up.
// Every request waits out a known Retry-After (or rate-limit reset) instead of trying again; the background sync also
// keeps BUFFER_QUOTA_RESERVE requests of the reported remaining quota for the owner's own publishing, and makes at most
// BUFFER_SYNC_DAILY_BUDGET requests per rolling 24 hours (default 60, within the Free plan's published daily limit).
const RATE_DEFAULT_MS = 15 * 60_000;
const RATE_MAX_MS = 6 * 3600_000;
const RETRY_AFTER_MAX_MS = 7 * 86400_000;
const DAY_MS = 86400_000;
let rateBlock: { since: number; until: number; hits: number } | null = null;
let quota: { limit: number | null; remaining: number; resetAt: number | null; seenAt: number } | null = null;
let backgroundLog: number[] = [];
const background = new AsyncLocalStorage<boolean>();

const intEnv = (name: string, dflt: number) => {
  const n = Number(env[name]);
  return env[name] != null && env[name] !== '' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : dflt;
};
const dailyBudget = () => intEnv('BUFFER_SYNC_DAILY_BUDGET', 60);
const quotaReserve = () => intEnv('BUFFER_QUOTA_RESERVE', 10);

// Retry-After is either delay-seconds or an HTTP-date.
export function parseRetryAfter(v: string | null | undefined, now = Date.now()): number | null {
  const s = (v ?? '').trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return now + Math.min(Number(s) * 1000, RETRY_AFTER_MAX_MS);
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.min(Math.max(t, now), now + RETRY_AFTER_MAX_MS) : null;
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
function readQuota(h: Headers, now: number) {
  const rem = header(h, 'x-ratelimit-remaining', 'ratelimit-remaining');
  if (rem == null || !Number.isFinite(Number(rem))) return;
  const lim = header(h, 'x-ratelimit-limit', 'ratelimit-limit');
  quota = { remaining: Number(rem), limit: lim != null && Number.isFinite(Number(lim)) ? Number(lim) : null,
    resetAt: parseReset(header(h, 'x-ratelimit-reset', 'ratelimit-reset'), now), seenAt: now };
}
function noteRateLimited(h: Headers | null, now = Date.now()) {
  const hits = rateBlock && now < rateBlock.until + 3600_000 ? rateBlock.hits + 1 : 1;
  const told = h ? parseRetryAfter(h.get('retry-after'), now) ?? parseReset(header(h, 'x-ratelimit-reset', 'ratelimit-reset'), now) : null;
  const until = told && told > now ? told : now + Math.min(RATE_MAX_MS, RATE_DEFAULT_MS * 2 ** (hits - 1));
  const entering = !rateBlock || now >= rateBlock.until;
  rateBlock = { since: entering ? now : rateBlock!.since, until, hits };
  if (entering) console.error(`Buffer rate limit reached (HTTP 429); Buffer requests paused until ${new Date(until).toISOString()}`);
  return until;
}
function quotaResetAt(now: number) {
  if (!quota) return null;
  const at = quota.resetAt ?? quota.seenAt + RATE_DEFAULT_MS;
  return at > now ? at : null;
}

// Runs fn as background work: its Buffer requests count against the daily budget and keep the quota reserve free.
export function inBackground<T>(fn: () => Promise<T>): Promise<T> {
  return background.run(true, fn);
}
// When the background sync may next send a request, or null when it may now. Makes no request.
export function backgroundWaitUntil(now = Date.now()): number | null {
  if (rateBlock && now < rateBlock.until) return rateBlock.until;
  const reset = quotaResetAt(now);
  if (reset && quota!.remaining <= quotaReserve()) return reset;
  backgroundLog = backgroundLog.filter((t) => t > now - DAY_MS);
  if (backgroundLog.length >= dailyBudget()) return (backgroundLog[0] ?? now) + DAY_MS;
  return null;
}

// Checked before every request; throws instead of sending when Buffer is off or has told us to wait.
function gate(now: number) {
  if (!enabled()) throw new BufferDisabledError();
  if (rateBlock && now < rateBlock.until) throw new BufferRateLimitError(new Date(rateBlock.until).toISOString(), false);
  const reset = quotaResetAt(now);
  if (reset && quota!.remaining <= 0) throw new BufferRateLimitError(new Date(reset).toISOString(), false);
  if (background.getStore()) {
    const wait = backgroundWaitUntil(now);
    if (wait) throw new BufferBudgetError(new Date(wait).toISOString());
    backgroundLog.push(now);
  }
}

export type BufferState = 'disabled' | 'not_configured' | 'unchecked' | 'connected' | 'auth_expired' | 'permission_denied' | 'rate_limited';
// One status for the API and the UI. Makes no request.
export function status(now = Date.now()) {
  const f = flag();
  const reset = quotaResetAt(now);
  const base = {
    enabled: enabled(), flag: f, configured: configured(), metrics_available: metricsAvailable(now),
    last_ok_at: lastOkAt ? new Date(lastOkAt).toISOString() : null,
    quota: quota ? { limit: quota.limit, remaining: quota.remaining, reset_at: reset ? new Date(reset).toISOString() : null } : null,
    background_requests_24h: backgroundLog.filter((t) => t > now - DAY_MS).length, background_budget_24h: dailyBudget(),
  };
  if (f === 'off' || f === 'invalid') return { ...base, state: 'disabled' as BufferState };
  if (!configured()) return { ...base, state: 'not_configured' as BufferState };
  if (authBlock) {
    return { ...base, state: (authBlock.http === 403 ? 'permission_denied' : 'auth_expired') as BufferState, http: authBlock.http,
      since: new Date(authBlock.since).toISOString(), next_check_at: new Date(authBlock.nextCheckAt).toISOString() };
  }
  const limitedUntil = rateBlock && now < rateBlock.until ? rateBlock.until : reset && quota!.remaining <= 0 ? reset : null;
  if (limitedUntil) {
    const since = rateBlock && now < rateBlock.until ? rateBlock.since : quota!.seenAt;
    return { ...base, state: 'rate_limited' as BufferState, since: new Date(since).toISOString(),
      next_check_at: new Date(limitedUntil).toISOString() };
  }
  return { ...base, state: (lastOkAt ? 'connected' : 'unchecked') as BufferState };
}

// For tests: forget everything learned at runtime (breaker, rate limits, budget, caches).
export function resetForTests() {
  authBlock = null; rateBlock = null; quota = null; backgroundLog = []; lastOkAt = 0;
  orgCache = null; orgLoading = null; chCache = null; metricsDeniedUntil = 0;
}

const rateLimitedBody = (body: { errors?: { message?: string; extensions?: { code?: string } }[] }) =>
  (body.errors ?? []).some((e) => e?.extensions?.code === 'RATE_LIMIT_EXCEEDED');

async function gql<T>(query: string, tries = 1): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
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
      const now = Date.now();
      readQuota(r.headers, now);
      const text = await r.text().catch(() => '');
      if (r.status === 429) throw new BufferRateLimitError(new Date(noteRateLimited(r.headers, now)).toISOString(), true);
      if (r.status === 401 || r.status === 403) { noteRejected(r.status, now); throw new BufferAuthError(r.status); }
      if (r.ok) noteAccepted(now);
      let body: { data?: T; errors?: { message: string; extensions?: { code?: string } }[] };
      try { body = JSON.parse(text); } catch { throw new BufferError(`Buffer returned HTTP ${r.status} (not JSON)`, r.status, r.status >= 500, r.ok || r.status >= 500); }
      if (rateLimitedBody(body)) throw new BufferRateLimitError(new Date(noteRateLimited(r.headers, now)).toISOString(), true);
      if (body.errors?.length) throw new BufferError(body.errors.map((e) => e.message).join('; ').slice(0, 500), r.status);
      if (!r.ok || !body.data) throw new BufferError(`Buffer HTTP ${r.status}`, r.status, r.status >= 500, r.status >= 500);
      return body.data;
    } catch (e) {
      last = e;
      const retryable = e instanceof BufferError ? e.retryable : false;
      if (!retryable || i === tries - 1) break;
      await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
    }
  }
  throw last instanceof Error ? last : new BufferError(String(last));
}

let orgCache: { id: string; name: string } | null = null;
let orgLoading: Promise<{ id: string; name: string }> | null = null;
// Callers that start together (the channel list and the post listing) share one lookup.
export async function organization() {
  if (orgCache) return orgCache;
  orgLoading ??= (async () => {
    const d = await gql<{ account: { organizations: { id: string; name: string }[] } }>('query { account { organizations { id name } } }', 2);
    const orgs = d.account.organizations;
    if (!orgs.length) throw new BufferError('No Buffer organization found for this API key');
    const want = env.BUFFER_ORGANIZATION_ID;
    const org = (want ? orgs.find((o) => o.id === want) : orgs[0]) ?? orgs[0];
    orgCache = org;
    return org;
  })().finally(() => { orgLoading = null; });
  return orgLoading;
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
// post is null only when Buffer accepted the key and answered that the post does not exist (it is then marked deleted).
// A rejected key (HTTP 401/403) or any GraphQL error always throws instead.
export async function getPost(id: string): Promise<{ post: PostInfo | null; metrics: boolean }> {
  const base = 'id status text sentAt dueAt externalLink error { message }';
  const q = (withM: boolean) => `query { post(input: {id: ${JSON.stringify(id)}}) { ${base}${withM ? ' metrics { type value unit } metricsUpdatedAt' : ''} } }`;
  if (metricsAvailable()) {
    try {
      const d = await gql<{ post: PostInfo | null }>(q(true), 2);
      return { post: d.post, metrics: true };
    } catch (e) {
      if (e instanceof BufferAuthError) throw e; // the whole key is rejected: never retry or read it as a missing scope
      const msg = e instanceof Error ? e.message : String(e);
      if (!(e instanceof BufferError) || e.status == null || e.outcomeUnknown || e instanceof BufferRateLimitError
        || !/scope|insight|permission|forbidden|not authori[sz]ed|plan/i.test(msg)) throw e;
      metricsDeniedUntil = Date.now() + DAY_MS;
    }
  }
  const d = await gql<{ post: PostInfo | null }>(q(false), 2);
  return { post: d.post, metrics: false };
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
  const d = await gql<{ createPost: { post?: { id: string; status?: string; dueAt?: string | null }; message?: string } }>(buildMutation(p), 1);
  if (d.createPost.post) return d.createPost.post;
  throw new BufferError(d.createPost.message || 'Buffer refused the post');
}
