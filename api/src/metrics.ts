// Follows each post sent to Buffer: publishing status, the live link, and per-post analytics (Buffer refreshes metrics about daily).
import type pg from 'pg';
import * as buffer from './buffer.js';
import {tagsIn} from './caption-rules.js';

export const KEY_METRICS = ['views', 'reach', 'impressions', 'reactions', 'comments', 'shares', 'saves', 'reposts', 'engagementRate'] as const;

const MIN_MS = 60_000, HOUR_MS = 60 * MIN_MS, DAY_MS = 24 * HOUR_MS;
let running = false;
// Bringing in posts made inside Buffer needs a listing request, so the background does it at most every 6 hours (only
// after a success) and only for clips handed off in the last 30 days, or every 30 minutes while a publish of the last
// 3 hours has no answer yet. One that fails is tried again after half an hour, then ever later. Publishing checks Buffer
// itself, and a manual refresh always reconciles.
const RECONCILE_EVERY_MS = 6 * HOUR_MS, LOST_PUBLISH_EVERY_MS = 30 * MIN_MS;
// Live posts are asked about together, so that they share requests.
const ANALYTICS_EVERY_MS = 6 * HOUR_MS;
// Most lookup requests in one round; what is left is still due in the next one. One or two more may show whether Buffer answers,
// and a manual refresh spends one more on each channel with posts that Buffer refuses to show, or some when it shows them again.
const LOOKUPS_BACKGROUND = 6, LOOKUPS_MANUAL = 10;
let lastReconcileAt = 0, lastAnalyticsAt = 0;
let listing = { failures: 0, notBefore: 0 };
let goesFirst: 'listing' | 'lookups' | null = null; // what the last round had to leave out
// Posts left out for a while, and then asked about apart from the others: one of them can empty the answer about every
// post in the same request. In memory only: after a restart they are found again.
//  - final: Buffer refuses to show them, e.g. of a channel that was removed. Asked again after an hour while the post is
//    on its way, after a day when it is live, and all of them as soon as it shows one of them again;
//  - the others Buffer failed at: again after half an hour.
// Every further time doubles the wait, up to a day or, for live posts, a week. A manual refresh neither waits nor makes
// the wait longer.
const setApart = new Map<string, { times: number; until: number; final: boolean; asked?: number }>(); // asked: by a refresh since
function leaveOut(r: DuePost, final: boolean) {
  const times = (setApart.get(r.buffer_post_id)?.times ?? 0) + 1, live = r.post_status === 'sent', first = !final ? 30 * MIN_MS : live ? DAY_MS : HOUR_MS;
  setApart.set(r.buffer_post_id, { times, final, until: Date.now() + Math.min(live ? 7 * DAY_MS : DAY_MS, first * 2 ** (times - 1)) });
  unanswered.delete(r.buffer_post_id);
}
// Posts that Buffer did not know at the last look. Once may be a hiccup, twice in a row is the end of a post.
const missing = new Set<string>();
// How often a post was in a request without an answer while Buffer answered others. Something in such a request may be
// what stops it, so these posts are asked about in ever smaller groups.
const unanswered = new Map<string, number>();
// Buffer has not answered the background at all since then. Each pause is as long as the silence so far, so an outage
// costs a handful of requests. The next request it accepts ends this, the owner's too. tried: posts asked about in vain.
let silence: { since: number; until: number; accepted: number; tried: string[] } | null = null;
export function resetSyncForTests() {
  lastReconcileAt = 0; lastAnalyticsAt = 0; running = false; listing = { failures: 0, notBefore: 0 }; goesFirst = null;
  setApart.clear(); unanswered.clear(); missing.clear(); silence = null;
}

// Posts worth asking Buffer about. Database only: no request is made to decide this.
//  - on their way (scheduled, sending, needs approval): twice a day until the planned time (the queue slot Buffer named,
//    else when the post was made). From then on it depends on how long after that time the last look was: in every round
//    for half an hour, in every second one for 3 hours, then every 6 hours, after 14 days every 3 days;
//  - live but without a link yet: every hour for 3 hours, then every 6 hours for a day;
//  - refused by the platform in the last 14 days (may be retried inside Buffer): every 6 hours;
//  - live posts, for analytics (withLive): once a day for 90 days;
//  - a manual refresh: whatever is still live in Buffer, and what was refused or gone in the last 14 days.
// Those on their way come first, then the live ones that have not been looked at for longest.
async function duePosts(pool: pg.Pool, force: boolean, limit: number, withLive: boolean) {
  const out = [...setApart].filter(([, x]) => !force && Date.now() < x.until).map(([id]) => id);
  return (await pool.query(`
    SELECT id, episode_id, channel_id, buffer_post_id, post_status, status AS row_status FROM (
      SELECT *, COALESCE(due_at, created_at) AS planned, COALESCE(sent_at, due_at, created_at) AS live_since FROM publish_log
      WHERE buffer_post_id IS NOT NULL AND buffer_post_id <> ALL($4::text[])) p
    WHERE ($1::boolean AND status = 'sent' AND post_status IS DISTINCT FROM 'deleted')
       OR ($1::boolean AND post_status IN ('error', 'deleted') AND created_at > now() - interval '14 days')
       OR (status = 'failed' AND post_status = 'error' AND created_at > now() - interval '14 days'
           AND (checked_at IS NULL OR checked_at < now() - interval '6 hours'))
       OR (status = 'sent' AND (post_status IS NULL OR post_status NOT IN ('sent', 'error', 'deleted'))
           AND (checked_at IS NULL OR checked_at < now() - CASE
             WHEN planned > now() THEN interval '12 hours'
             WHEN checked_at < planned + interval '30 minutes' THEN interval '3 minutes'
             WHEN checked_at < planned + interval '3 hours' THEN interval '15 minutes'
             WHEN checked_at < planned + interval '14 days' THEN interval '6 hours'
             ELSE interval '3 days' END))
       OR (status = 'sent' AND post_status = 'sent' AND external_link IS NULL AND (checked_at IS NULL OR (checked_at < live_since + interval '1 day'
           AND checked_at < now() - CASE WHEN checked_at < live_since + interval '3 hours' THEN interval '1 hour' ELSE interval '6 hours' END)))
       OR ($3::boolean AND status = 'sent' AND post_status = 'sent' AND created_at > now() - interval '90 days'
           AND (checked_at IS NULL OR checked_at < now() - interval '20 hours'))
    ORDER BY (post_status IS NOT DISTINCT FROM 'deleted'), (post_status IS NOT DISTINCT FROM 'sent'), checked_at NULLS FIRST, id LIMIT $2`,
    [force, limit, withLive, out])).rows as DuePost[];
}
type DuePost = { id: string; episode_id: string; channel_id: string; buffer_post_id: string; post_status: string | null; row_status: string };
const onItsWay = (r: DuePost) => r.row_status === 'sent' && !['sent', 'error', 'deleted'].includes(r.post_status ?? '');

// Buffer's answer about one post, written to publish_log. Returns whether the clip has news.
async function record(pool: pg.Pool, r: DuePost, post: buffer.PostInfo | null): Promise<boolean> {
  if (!post) {
    // Buffer may not know a post it has only just made: in the first half hour that says nothing, and the next round asks again
    const gone = await pool.query("UPDATE publish_log SET post_status='deleted', checked_at=now() WHERE id=$1 AND created_at <= now() - interval '30 minutes' RETURNING id", [r.id]);
    if (!gone.rowCount) await pool.query('UPDATE publish_log SET checked_at=NULL WHERE id=$1', [r.id]);
    return !!gone.rowCount && r.post_status !== 'deleted';
  }
  const status = String(post.status || '').toLowerCase();
  const m: Record<string, number> = {};
  for (const x of post.metrics ?? []) if(typeof x.value==='number' && Number.isFinite(x.value))m[x.type]=x.value;
  const hasMetrics = Object.keys(m).length > 0;
  // due_at follows the post while it waits: Buffer names the queue slot, and the owner may move it there
  await pool.query(`UPDATE publish_log SET post_status=$2, sent_at=COALESCE($3::timestamptz, sent_at), external_link=COALESCE($4, external_link),
      post_error=$5, metrics=COALESCE($6::jsonb, metrics), metrics_updated_at=COALESCE($7::timestamptz, metrics_updated_at), checked_at=now(),
      caption=COALESCE($8,caption),caption_tags=COALESCE($9::text[],caption_tags),due_at=COALESCE($10::timestamptz, due_at) WHERE id=$1`,
    [r.id, status, post.sentAt ?? null, post.externalLink ?? null, post.error?.message ?? null, hasMetrics ? JSON.stringify(m) : null, post.metricsUpdatedAt ?? null,
      status==='sent' && typeof post.text==='string'?post.text:null,status==='sent' && typeof post.text==='string'?tagsIn(post.text):null,
      status === 'sent' || status === 'error' ? null : post.dueAt ?? null]);
  let news = status !== r.post_status || hasMetrics;
  // The platform refused the post after Buffer accepted it (e.g. Facebook permissions): record it as failed so the
  // channel can be published again from the UI once the connection is fixed.
  if (r.row_status === 'failed' && status !== 'error') {
    // retried inside Buffer and now live (or queued) again: count it as published so the UI blocks a second post. This
    // fails when another post has taken the channel since; then that one blocks it.
    await pool.query("UPDATE publish_log SET status='sent', error=NULL WHERE id=$1", [r.id]).catch(() => {});
    news = true;
  }
  if (status === 'error' && r.row_status !== 'failed') {
    await pool.query("UPDATE publish_log SET status='failed', error=COALESCE($2, 'แพลตฟอร์มปฏิเสธโพสต์นี้') WHERE id=$1", [r.id, post.error?.message ?? null]);
  }
  if (hasMetrics) {
    await pool.query('INSERT INTO metric_snapshots (publish_log_id, metrics_updated_at, metrics) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
      [r.id, post.metricsUpdatedAt ?? new Date().toISOString(), JSON.stringify(m)]);
  }
  return news;
}

export async function syncPosts(pool: pg.Pool, opts: { limit?: number; force?: boolean } = {}) {
  const idle = (extra: Record<string, unknown> = {}) =>
    ({ checked: 0, failed: 0, changed: [] as string[], skipped: true, ...extra, metrics_available: buffer.metricsAvailable(), buffer_status: buffer.status() });
  const force = !!opts.force, now = Date.now();
  // Switched off or no key: not a single request, and nothing in publish_log changes.
  if (!buffer.enabled()) return idle({ reason: 'disabled' });
  if (running) return idle({ reason: 'running' });
  // Rejected API key: the background rounds wait for the breaker's next attempt (buffer.authPaused).
  // A manual refresh (force) still tries once; it stops at the first rejection like any other round.
  if (!force && buffer.authPaused()) return idle({ reason: 'auth' });
  // Used-up quota, the share kept for publishing or the background's daily budget: wait without asking Buffer.
  if (!force && buffer.backgroundWait()) return idle({ reason: 'quota' });
  if (silence && buffer.accepted() !== silence.accepted) silence = null;
  if (!force && silence && now < silence.until - MIN_MS) return idle({ reason: 'no_answer' }); // a tick may come a little early
  running = true;
  const changed = new Set<string>(), lost = new Map<string, boolean>(); // posts without any answer, and whether an error named them
  let probe: string | undefined; // a post asked about only to see whether Buffer answers
  let checked = 0, failed = 0;
  let heard = false, noAnswer = false; // whether a request of this round got a usable answer, or none at all
  try {
    const lookups = force ? LOOKUPS_MANUAL : LOOKUPS_BACKGROUND, limit = opts.limit ?? lookups * buffer.LOOKUP_BATCH;
    const withLive = !force && buffer.metricsAvailable() && now - lastAnalyticsAt >= ANALYTICS_EVERY_MS;
    const rows = await duePosts(pool, force, limit, withLive);
    const lostAt = force ? 0 : await publishWithoutAnswer(pool);
    const listingDue = force || (now >= listing.notBefore - MIN_MS && now - lastReconcileAt >= (lostAt > now - 3 * HOUR_MS ? LOST_PUBLISH_EVERY_MS : RECONCILE_EVERY_MS));
    if (!rows.length && !listingDue) return idle({ reason: 'nothing_pending' });
    // A publish without an answer that no listing has looked for yet matters most. Otherwise, whatever comes second may find
    // the quota used up or Buffer silent, and then it goes first in the next round; else a post on its way matters more than
    // what was made inside Buffer. A listing that keeps failing holds up nothing.
    const listingFirst = force || (!listing.failures && lostAt > lastReconcileAt)
      || (goesFirst ? goesFirst === 'listing' : !listing.failures && !rows.some(onItsWay));

    // Both return false when the round ends here.
    const list = async () => {
      const before = buffer.accepted();
      try {
        for (const id of await reconcile(pool, undefined, force ? undefined : 30)) changed.add(id);
        lastReconcileAt = now;
        listing = { failures: 0, notBefore: 0 };
        if (buffer.accepted() > before) heard = true; // without a recent clip it asks nothing
        return true;
      } catch (e) {
        // a rejected key, a used-up quota or a wait would stop the lookups in the same way
        if (buffer.endsRound(e)) return false;
        const failures = listing.failures + 1;
        listing = { failures, notBefore: now + Math.min(RECONCILE_EVERY_MS, LOST_PUBLISH_EVERY_MS * 2 ** (failures - 1)) };
        console.error('reconcile', e instanceof Error ? e.message : e);
        noAnswer = e instanceof buffer.BufferError && e.outcomeUnknown;
        return force || !noAnswer; // the owner asked for the posts, and those may still be answered
      }
    };
    const lookUp = async () => {
      const byPost = new Map(rows.map((r) => [r.buffer_post_id, r]));
      const missed = (id: string) => unanswered.get(id) ?? 0, final = (id: string) => setApart.get(id)?.final;
      let why = '';
      const look = async (groups: string[][], max: number) => {
        // The background asks once and then about another post (below). For the owner it is worth a second try.
        for await (const a of buffer.lookupPosts(groups, max, force ? 2 : 1)) {
          const r = byPost.get(a.id)!;
          if ('lost' in a) { lost.set(a.id, a.named); why = a.lost; failed++; continue; }
          heard = true;
          try {
            // "Not found" about a post that is not out yet is the same as no post. One that is live may only be too old for
            // what the plan shows.
            if ('post' in a || (a.gone && r.post_status !== 'sent')) {
              const post = 'post' in a ? a.post : null;
              // the owner's refresh is taken at its word: the post was probably deleted a moment ago
              if (post || force || missing.has(a.id)) {
                missing.delete(a.id);
                if (await record(pool, r, post)) changed.add(r.episode_id);
              } else {
                missing.add(a.id);
                await pool.query('UPDATE publish_log SET checked_at=NULL WHERE id=$1', [r.id]);
              }
              if (post && final(a.id)) for (const x of setApart.values()) if (x.final) x.until = 0;
              setApart.delete(a.id); unanswered.delete(a.id);
              checked++;
              continue;
            }
            if (!force || !setApart.has(a.id)) leaveOut(r, a.final);
            console.error('post sync', a.id, a.failed);
            failed++;
            if (!a.final) continue; // it stays due
          } catch (e) {
            console.error('post sync', a.id, e instanceof Error ? e.message : e);
            failed++;
          }
          await pool.query('UPDATE publish_log SET checked_at=now() WHERE id=$1', [r.id]);
        }
      };
      // Whether it is Buffer that gives no answer or the posts that are due: the same question about another post tells, a
      // different one each time, and rather a live one, because only those have numbers and Buffer may fail at just these.
      // Nothing is written down, and the post keeps its turn.
      const answers = async () => {
        probe = (await pool.query(`SELECT buffer_post_id AS id FROM publish_log WHERE buffer_post_id <> ALL($1::text[])
          ORDER BY array_position($2::text[], buffer_post_id) NULLS FIRST, (post_status IS NOT DISTINCT FROM 'sent') DESC, checked_at DESC NULLS LAST LIMIT 1`, [[...lost.keys(), ...setApart.keys()], silence?.tried ?? []])).rows[0]?.id;
        if (!probe) return;
        // during a pause a second request is worth it: Buffer may have answered the first, only not with the numbers
        for await (const a of buffer.lookupPosts([[probe]], silence ? 2 : 1, 1)) {
          if ('lost' in a) console.error('post sync', 'Buffer does not answer:', a.lost); else heard = true;
        }
        return heard;
      };
      try {
        if (silence && !heard && !force && await answers() === false) { noAnswer = true; return false; }
        const ids = [...byPost.keys()], refused = ids.filter(final), groups: string[][] = [];
        // The more often there was no answer about a post, the fewer others share its request.
        const share = (some: string[], times: (id: string) => number) => {
          some.sort((a, b) => times(a) - times(b));
          while (some.length) {
            const n = times(some[0]), size = Math.max(1, buffer.LOOKUP_BATCH >> n);
            groups.push(some.splice(0, Math.min(size, some.filter((id) => times(id) === n).length)));
          }
        };
        // Posts on their way and live ones do not share a request until one of them is set apart: Buffer may refuse to show
        // several of the live ones, and an answer may tell no more than which one it refuses first.
        for (const way of [true, false]) share(ids.filter((id) => !setApart.has(id) && onItsWay(byPost.get(id)!) === way), missed);
        share(ids.filter((id) => final(id) === false), (id) => setApart.get(id)!.times);
        if (!force) groups.push(refused);
        await look(groups, lookups);
        if (!heard && !force) await answers();
        // For a refresh one post per channel tells whether Buffer shows the refused ones again: the newest, and the next time
        // another one, because a post may stay refused for a reason of its own.
        if (force) for (const channel of new Set(refused.map((id) => byPost.get(id)!.channel_id))) {
          const asked = (id: string) => setApart.get(id)!.asked ?? 0;
          const [one, ...others] = refused.filter((id) => byPost.get(id)!.channel_id === channel)
            .sort((a, b) => asked(a) - asked(b) || Number(byPost.get(b)!.id) - Number(byPost.get(a)!.id));
          if (lost.size) break;
          setApart.get(one)!.asked = asked(one) + 1;
          await look([[one]], 1);
          if (!setApart.has(one)) await look([others], LOOKUPS_MANUAL);
        }
      } catch (e) {
        // Rejected key, used-up quota, share kept for publishing or daily budget: the rest stays due for a later round.
        // checked_at is left alone, so "last checked" keeps showing the last real answer, and nothing is read as deleted.
        if (!buffer.endsRound(e)) throw e;
        return false;
      }
      if (!lost.size) {
        if (withLive && checked + failed === byPost.size && rows.length < limit) lastAnalyticsAt = now; // every live post has had its turn
        return true;
      }
      console.error('post sync', `no answer about ${lost.size} posts:`, why);
      if (!heard) { noAnswer = true; return false; }
      // Buffer answers, so it fails at one of these posts, or at those it named
      if (!force) for (const [id, named] of lost) {
        if (named || lost.size === 1 || setApart.has(id)) leaveOut(byPost.get(id)!, false);
        else unanswered.set(id, missed(id) + 1);
      }
      return false;
    };
    const steps = [...(listingDue ? [['listing', list] as const] : []), ...(rows.length ? [['lookups', lookUp] as const] : [])];
    if (!listingFirst) steps.reverse();
    const round = async () => {
      goesFirst = null;
      for (const [i, [, step]] of steps.entries()) {
        if (await step() && (force || !buffer.backgroundWait())) continue;
        goesFirst = steps[i + 1]?.[0] ?? null;
        return;
      }
    };
    await (force ? round() : buffer.inBackground(round, !!silence));
    if (heard) silence = null;
    else if (!force && noAnswer && (silence || lost.size)) {
      const since = silence?.since ?? now, inVain = [...lost.keys(), ...(probe ? [probe] : [])];
      silence = { since, until: now + Math.min(6 * HOUR_MS, now - since), accepted: buffer.accepted(),
        tried: [...(silence?.tried ?? []).filter((id) => !inVain.includes(id)), ...inVain] };
    }
  } finally {
    running = false;
  }
  return { checked, failed, changed: [...changed], ...(noAnswer && !heard ? { no_answer: true } : {}), metrics_available: buffer.metricsAvailable(), buffer_status: buffer.status() };
}

// When the latest publish was made whose answer from Buffer never came back, or 0. Only a listing can tell whether the post exists.
async function publishWithoutAnswer(pool: pg.Pool): Promise<number> {
  const at = (await pool.query("SELECT max(created_at) AS at FROM publish_log WHERE status='pending' AND buffer_post_id IS NULL AND created_at > now() - interval '30 days'")).rows[0].at;
  return at ? new Date(at).getTime() : 0;
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
function reportedSum(rows:Record<string,number>[],key:string){
  const known=rows.map(m=>m[key]).filter(Number.isFinite);
  return known.length?sum(known):null;
}

export async function analytics(pool: pg.Pool, days = 30) {
  const posts = (await pool.query(`
    SELECT p.id, p.episode_id, p.service, p.channel_name, p.mode, p.status, p.post_status, p.external_link, p.sent_at, p.due_at, p.created_at,
           p.post_error, p.error, p.metrics, p.metrics_updated_at, e.number, e.title_th
    FROM publish_log p JOIN episodes e ON e.id = p.episode_id
    WHERE p.status IN ('sent', 'pending', 'failed') ORDER BY p.id DESC`)).rows;

  const live = posts.filter((p) => p.status === 'sent');
  const services = ['instagram', 'facebook', 'tiktok', 'twitter'];
  const platforms = services.map((s) => {
    const ps = live.filter((p) => p.service === s);
    const withM = ps.filter((p) => p.metrics);
    const tot: Record<string, number | null> = {};
    for (const k of KEY_METRICS) {
      const vals = withM.map((p) => p.metrics[k]).filter((v: unknown) => typeof v === 'number') as number[];
      tot[k] = vals.length ? (k === 'engagementRate' ? Math.round((sum(vals) / vals.length) * 100) / 100 : sum(vals)) : null;
    }
    return {
      service: s, posts: ps.length,
      published: ps.filter((p) => p.post_status === 'sent').length,
      waiting: ps.filter((p) => p.post_status !== 'sent' && p.post_status !== 'error').length,
      errors: ps.filter((p) => p.post_status === 'error').length
        + posts.filter((p) => p.service === s && p.status === 'failed' && !live.some((l) => l.episode_id === p.episode_id && l.service === s)).length,
      with_metrics: withM.length, totals: tot,
    };
  });

  // daily cumulative views/reactions across all posts, from snapshots (carry the last known value forward)
  const snaps = (await pool.query(`
    SELECT s.publish_log_id, s.metrics, COALESCE(s.metrics_updated_at, s.captured_at) AS at
    FROM metric_snapshots s WHERE COALESCE(s.metrics_updated_at, s.captured_at) > now() - ($1 || ' days')::interval - interval '60 days'
    ORDER BY at`, [String(days)])).rows;
  const series: { date: string; views: number|null; reactions: number|null; comments: number|null }[] = [];
  if (snaps.length) {
    // start at the first day we actually have numbers for: days before that are unknown, not zero
    const windowStart = Date.now() - (days - 1) * 86400_000;
    const firstAt = new Date(snaps[0].at).getTime();
    const start = new Date(Math.max(windowStart, new Date(new Date(firstAt).toISOString().slice(0, 10) + 'T00:00:00Z').getTime()));
    const n = Math.max(1, Math.round((Date.now() - start.getTime()) / 86400_000) + 1);
    for (let i = 0; i < Math.min(n, days); i++) {
      const d = new Date(start.getTime() + i * 86400_000);
      const end = new Date(d.toISOString().slice(0, 10) + 'T23:59:59.999Z').getTime();
      const last = new Map<string, any>();
      for (const s of snaps) if (new Date(s.at).getTime() <= end) last.set(String(s.publish_log_id), s.metrics);
      const vals = [...last.values()];
      series.push({ date: d.toISOString().slice(0, 10), views: reportedSum(vals,'views'), reactions: reportedSum(vals,'reactions'), comments: reportedSum(vals,'comments') });
    }
  }

  // per clip
  const byEp = new Map<string, any>();
  for (const p of posts) {
    if (!byEp.has(p.episode_id)) byEp.set(p.episode_id, { episode_id: p.episode_id, number: p.number, title: p.title_th, posts: [] });
    byEp.get(p.episode_id).posts.push({
      id: p.id, service: p.service, channel: p.channel_name, status: p.status, post_status: p.post_status, link: p.external_link,
      sent_at: p.sent_at, due_at: p.due_at, created_at: p.created_at, error: p.post_error || p.error, metrics: p.metrics, metrics_updated_at: p.metrics_updated_at,
    });
  }
  const clips = [...byEp.values()].map((c) => {
    const ms = c.posts.filter((p: any) => p.metrics).map((p: any) => p.metrics);
    return { ...c, totals: { views: reportedSum(ms,'views'), reactions: reportedSum(ms,'reactions'),
      comments: reportedSum(ms,'comments'), shares: reportedSum(ms,'shares') } };
  });

  const last = (await pool.query('SELECT max(checked_at) AS checked, max(metrics_updated_at) AS metrics FROM publish_log')).rows[0];
  return { platforms, series, clips, last_checked_at: last.checked, last_metrics_at: last.metrics, metrics_available: buffer.metricsAvailable(), buffer_configured: buffer.configured(), buffer_enabled: buffer.enabled(), buffer_status: buffer.status() };
}

// Brings posts that exist in Buffer but not in publish_log (retried or posted inside Buffer) into the log,
// so a clip that is already live on a channel can never be offered for that channel again.
// withinDays limits the background to recent hand-offs, and to clips with a publish that has no answer yet; without such
// a clip it makes no request at all.
export async function reconcile(pool: pg.Pool, onlyEpisode?: string, withinDays?: number): Promise<string[]> {
  const where = onlyEpisode ? 'WHERE h.episode_id = $1' : withinDays ? `WHERE h.created_at > now() - make_interval(days => $1::int) OR EXISTS (
       SELECT 1 FROM publish_log p WHERE p.episode_id = h.episode_id AND p.status = 'pending' AND p.buffer_post_id IS NULL AND p.created_at > now() - make_interval(days => $1::int))` : '';
  const args: unknown[] = onlyEpisode ? [onlyEpisode] : withinDays ? [withinDays] : [];
  const eps = (await pool.query(`SELECT DISTINCT ON (h.episode_id) h.episode_id, h.files FROM publication_handoffs h
     ${where} ORDER BY h.episode_id, h.id DESC`, args)).rows
    .map((r) => ({ id: r.episode_id as string, url: ((Array.isArray(r.files) ? r.files : []).find((f: any) => String(f.name).endsWith('.mp4'))?.url ?? null) as string | null }))
    .filter((e) => e.url);
  if (!eps.length) return [];
  const posts = await buffer.recentPosts({ statuses: ['needs_approval', 'scheduled', 'sending', 'sent'] });
  const known = new Map((await pool.query('SELECT id, episode_id, buffer_post_id, status, post_status FROM publish_log WHERE buffer_post_id = ANY($1::text[])', [posts.map((p) => p.id)])).rows
    .map((r) => [r.buffer_post_id as string, r]));
  // name and service of a channel: from an earlier post, else from Buffer
  const channel = async (id: string) => {
    const row = (await pool.query('SELECT channel_name AS name, service FROM publish_log WHERE channel_id=$1 AND channel_name IS NOT NULL AND service IS NOT NULL ORDER BY id DESC LIMIT 1', [id])).rows[0];
    if (row) return row as { name: string; service: string };
    const ch = (await buffer.channels()).find((c) => c.id === id);
    return ch ? { name: ch.displayName || ch.name, service: buffer.normService(ch.service) } : null;
  };
  const changed: string[] = [];
  for (const p of posts) {
    const row = known.get(p.id);
    if (row) {
      // refused by the platform or gone at the last look, and in this list now: it was retried inside Buffer
      if (row.status !== 'failed' && row.post_status !== 'deleted') continue;
      const back = await pool.query("UPDATE publish_log SET status='sent', post_status=$2, error=NULL, post_error=NULL WHERE id=$1 RETURNING id", [row.id, p.status]).catch(() => null);
      if (back?.rowCount) changed.push(row.episode_id); // else another post has taken the channel since
      continue;
    }
    const ep = eps.find((e) => buffer.postUsesVideo(p, e.url!));
    if (!ep) continue;
    // A publish whose answer never came back left a 'pending' row: the post did reach Buffer, so record it on that row.
    let added = await pool.query(`UPDATE publish_log SET status='sent', buffer_post_id=$1, post_status=$2, error=NULL
       WHERE episode_id=$3 AND channel_id=$4 AND status='pending' AND buffer_post_id IS NULL RETURNING id`, [p.id, p.status, ep.id, p.channelId]);
    if (!added.rowCount) {
      const ch = await channel(p.channelId);
      added = await pool.query(
        `INSERT INTO publish_log (episode_id, channel_id, channel_name, service, mode, status, buffer_post_id, post_status, created_at, caption, caption_tags)
         VALUES ($1,$2,$3,$4,'external','sent',$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id`,
        [ep.id, p.channelId, ch?.name ?? null, ch?.service ?? null, p.id, p.status, p.createdAt, p.text??null,typeof p.text==='string'?tagsIn(p.text):null]);
    }
    if (!added.rowCount) continue;
    changed.push(ep.id);
    await pool.query("UPDATE episodes SET ui_status='used', used_at=COALESCE(used_at, now()) WHERE id=$1 AND ui_status <> 'deleted'", [ep.id]);
  }
  return changed;
}

// Before a clip is published again on channels whose platform refused it: the refused posts may have been retried inside
// Buffer since, and then they are out. Returns these posts. Buffer may fail at one of them for good, and that must not hold
// up the clip: the list of what is out, which is asked for next, shows it too.
export async function recheckRefused(pool: pg.Pool, episodeId: string, channelIds: string[]): Promise<string[]> {
  const rows = (await pool.query(`SELECT id, episode_id, channel_id, buffer_post_id, post_status, status AS row_status FROM publish_log f
    WHERE episode_id = $1 AND channel_id = ANY($2::text[]) AND status = 'failed' AND buffer_post_id IS NOT NULL AND post_status IS DISTINCT FROM 'deleted'
      AND NOT EXISTS (SELECT 1 FROM publish_log l WHERE l.episode_id = f.episode_id AND l.channel_id = f.channel_id AND l.status IN ('pending', 'sent'))`, [episodeId, channelIds])).rows as DuePost[];
  const byPost = new Map(rows.map((r) => [r.buffer_post_id, r]));
  for await (const a of buffer.lookupPosts([[...byPost.keys()]], LOOKUPS_MANUAL, 1)) if ('post' in a) await record(pool, byPost.get(a.id)!, a.post);
  return [...byPost.keys()];
}
