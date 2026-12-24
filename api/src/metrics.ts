// Follows each post sent to Buffer: publishing status, the live link, and per-post analytics (Buffer refreshes metrics about daily).
import type pg from 'pg';
import * as buffer from './buffer.js';
import {tagsIn} from './caption-rules.js';

export const KEY_METRICS = ['views', 'reach', 'impressions', 'reactions', 'comments', 'shares', 'saves', 'reposts', 'engagementRate'] as const;

const HOUR_MS = 3600_000, DAY_MS = 24 * HOUR_MS;
let running = false;
// Bringing in posts made inside Buffer needs a listing request, so the background does it at most every 6 hours (only
// after a success) and only for clips handed off in the last 30 days, or every 30 minutes while a publish of the last
// 3 hours has no answer yet. Publishing checks Buffer itself, and a manual refresh always reconciles.
const RECONCILE_EVERY_MS = 6 * HOUR_MS, LOST_PUBLISH_EVERY_MS = 30 * 60_000;
// Live posts are asked about together, so that they share requests.
const ANALYTICS_EVERY_MS = 6 * HOUR_MS;
// Most lookup requests in one round; what is left is still due in the next one.
const LOOKUPS_BACKGROUND = 6, LOOKUPS_MANUAL = 10;
let lastReconcileAt = 0, lastAnalyticsAt = 0;
// Posts Buffer refuses to show, e.g. of a channel that was removed. One of them can empty the answer about every post in
// the same request, so they are asked about apart from the others: again after an hour while the post is on its way,
// after a day when it is live, then ever less often, at least weekly. In memory only: after a restart they are found again.
const refusedPosts = new Map<string, { times: number; until: number }>();
export function resetSyncForTests() { lastReconcileAt = 0; lastAnalyticsAt = 0; running = false; refusedPosts.clear(); }

// Posts worth asking Buffer about. Database only: no request is made to decide this.
//  - on their way (scheduled, sending, needs approval): twice a day until the planned time (the queue slot Buffer named,
//    else when the post was made), every second round for the 3 hours after it, then every 6 hours, after 14 days every 3 days;
//  - refused by the platform in the last 14 days (may be retried inside Buffer): every 6 hours;
//  - live posts, for analytics (withLive): once a day for 90 days;
//  - a manual refresh: every post that is still live in Buffer.
// Posts Buffer reported as deleted are never asked about again.
async function duePosts(pool: pg.Pool, force: boolean, limit: number, withLive: boolean) {
  const apart = [...refusedPosts].filter(([, r]) => Date.now() < r.until).map(([id]) => id);
  return (await pool.query(`
    SELECT id, episode_id, buffer_post_id, post_status, status AS row_status FROM publish_log
    WHERE buffer_post_id IS NOT NULL AND COALESCE(post_status, '') <> 'deleted' AND buffer_post_id <> ALL($4::text[]) AND (
          ($1::boolean AND status = 'sent')
       OR (status = 'failed' AND post_status = 'error' AND created_at > now() - interval '14 days'
           AND (checked_at IS NULL OR checked_at < now() - interval '6 hours'))
       OR (status = 'sent' AND (post_status IS NULL OR post_status NOT IN ('sent', 'error'))
           AND (checked_at IS NULL OR checked_at < now() - CASE
             WHEN COALESCE(due_at, created_at) > now() THEN interval '12 hours'
             WHEN COALESCE(due_at, created_at) > now() - interval '3 hours' THEN interval '15 minutes'
             WHEN COALESCE(due_at, created_at) > now() - interval '14 days' THEN interval '6 hours'
             ELSE interval '3 days' END))
       OR ($3::boolean AND status = 'sent' AND post_status = 'sent' AND created_at > now() - interval '90 days'
           AND (checked_at IS NULL OR checked_at < now() - interval '20 hours')))
    ORDER BY (post_status IS NOT DISTINCT FROM 'sent'), checked_at NULLS FIRST, id LIMIT $2`, [force, limit, withLive, apart])).rows as DuePost[];
}
type DuePost = { id: string; episode_id: string; buffer_post_id: string; post_status: string | null; row_status: string };

// Buffer's answer about one post, written to publish_log. Returns whether the clip has news.
async function record(pool: pg.Pool, r: DuePost, post: buffer.PostInfo | null): Promise<boolean> {
  if (!post) {
    await pool.query("UPDATE publish_log SET post_status='deleted', checked_at=now() WHERE id=$1", [r.id]);
    return true;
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
    // retried inside Buffer and now live (or queued) again: count it as published so the UI blocks a second post
    await pool.query("UPDATE publish_log SET status='sent', error=NULL WHERE id=$1", [r.id]).catch(() => {});
    news = true;
  }
  if (status === 'error' && r.row_status !== 'failed') {
    await pool.query("UPDATE publish_log SET status='failed', error=COALESCE($2, 'rejected by the platform') WHERE id=$1", [r.id, post.error?.message ?? null]);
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
  // Switched off or no key: not a single request, and nothing in publish_log changes.
  if (!buffer.enabled()) return idle({ reason: 'disabled' });
  if (running) return idle({ reason: 'running' });
  // Rejected API key: the background rounds wait for the breaker's next attempt (buffer.authPaused).
  // A manual refresh (force) still tries once; it stops at the first rejection like any other round.
  if (!opts.force && buffer.authPaused()) return idle({ reason: 'auth' });
  // Used-up quota, the share kept for publishing or the background's daily budget: wait without asking Buffer.
  if (!opts.force && buffer.backgroundWait()) return idle({ reason: 'quota' });
  running = true;
  const changed = new Set<string>();
  let checked = 0, failed = 0;
  try {
    const now = Date.now(), lookups = opts.force ? LOOKUPS_MANUAL : LOOKUPS_BACKGROUND;
    const limit = opts.limit ?? lookups * buffer.LOOKUP_BATCH;
    const withLive = !opts.force && buffer.metricsAvailable() && now - lastAnalyticsAt >= ANALYTICS_EVERY_MS;
    const rows = await duePosts(pool, !!opts.force, limit, withLive);
    const reconcileDue = !!opts.force || now - lastReconcileAt >= RECONCILE_EVERY_MS
      || (now - lastReconcileAt >= LOST_PUBLISH_EVERY_MS && await publishWithoutAnswer(pool));
    if (!rows.length && !reconcileDue) return idle({ reason: 'nothing_pending' });
    const round = async () => {
      if (reconcileDue) {
        try {
          for (const id of await reconcile(pool, undefined, opts.force ? undefined : 30)) changed.add(id);
          lastReconcileAt = now;
        } catch (e) {
          // a rejected key, a used-up quota or a wait would stop the lookups in the same way
          if (buffer.endsRound(e)) return;
          console.error('reconcile', e instanceof Error ? e.message : e);
        }
      }
      const byPost = new Map(rows.map((r) => [r.buffer_post_id, r]));
      const ids = [...byPost.keys()], apart = ids.filter((id) => refusedPosts.has(id));
      let lost = 0, noAnswer = '';
      try {
        for await (const a of buffer.lookupPosts([ids.filter((id) => !refusedPosts.has(id)), apart], lookups)) {
          const r = byPost.get(a.id)!;
          try {
            if ('post' in a) {
              if (await record(pool, r, a.post)) changed.add(r.episode_id);
              refusedPosts.delete(a.id);
              checked++;
              continue;
            }
            if (a.lost) { lost++; noAnswer = a.failed; } else {
              const times = (refusedPosts.get(a.id)?.times ?? 0) + 1;
              refusedPosts.set(a.id, { times, until: Date.now() + Math.min(7 * DAY_MS, (r.post_status === 'sent' ? DAY_MS : HOUR_MS) * 2 ** (times - 1)) });
              console.error('post sync', a.id, a.failed);
            }
          } catch (e) {
            console.error('post sync', a.id, e instanceof Error ? e.message : e);
          }
          failed++;
          await pool.query('UPDATE publish_log SET checked_at=now() WHERE id=$1', [r.id]);
        }
        if (withLive && !lost && checked + failed === byPost.size && rows.length < limit) lastAnalyticsAt = now; // every live post has had its turn
      } catch (e) {
        // Rejected key, used-up quota, share kept for publishing or daily budget: the rest stays due for a later round.
        // checked_at is left alone, so "last checked" keeps showing the last real answer, and nothing is read as deleted.
        if (!buffer.endsRound(e)) throw e;
      }
      if (lost) console.error('post sync', `no answer about ${lost} posts:`, noAnswer);
    };
    await (opts.force ? round() : buffer.inBackground(round));
  } finally {
    running = false;
  }
  return { checked, failed, changed: [...changed], metrics_available: buffer.metricsAvailable(), buffer_status: buffer.status() };
}

// A publish of the last 3 hours whose answer from Buffer never came back: only a listing can tell whether the post exists.
async function publishWithoutAnswer(pool: pg.Pool) {
  return !!(await pool.query("SELECT 1 FROM publish_log WHERE status='pending' AND buffer_post_id IS NULL AND created_at > now() - interval '3 hours' LIMIT 1")).rowCount;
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
// withinDays limits the background to recent hand-offs; with no recent clip it makes no request at all.
export async function reconcile(pool: pg.Pool, onlyEpisode?: string, withinDays?: number): Promise<string[]> {
  const where = onlyEpisode ? 'WHERE h.episode_id = $1' : withinDays ? `WHERE h.created_at > now() - make_interval(days => $1::int)` : '';
  const args: unknown[] = onlyEpisode ? [onlyEpisode] : withinDays ? [withinDays] : [];
  const eps = (await pool.query(`SELECT DISTINCT ON (h.episode_id) h.episode_id, h.files FROM publication_handoffs h
     ${where} ORDER BY h.episode_id, h.id DESC`, args)).rows
    .map((r) => ({ id: r.episode_id as string, url: ((Array.isArray(r.files) ? r.files : []).find((f: any) => String(f.name).endsWith('.mp4'))?.url ?? null) as string | null }))
    .filter((e) => e.url);
  if (!eps.length) return [];
  const posts = await buffer.recentPosts({ statuses: ['needs_approval', 'scheduled', 'sending', 'sent'] });
  let chans: buffer.Channel[] | null = null; // asked for only when there is a post to add
  const changed: string[] = [];
  for (const p of posts) {
    const ep = eps.find((e) => buffer.postUsesVideo(p, e.url!));
    if (!ep) continue;
    const known = await pool.query('SELECT 1 FROM publish_log WHERE buffer_post_id=$1', [p.id]);
    if (known.rowCount) continue;
    // A publish whose answer never came back left a 'pending' row: the post did reach Buffer, so record it on that row.
    const att = await pool.query(`UPDATE publish_log SET status='sent', buffer_post_id=$1, post_status=$2, error=NULL
       WHERE episode_id=$3 AND channel_id=$4 AND status='pending' AND buffer_post_id IS NULL RETURNING id`, [p.id, p.status, ep.id, p.channelId]);
    if (att.rowCount) { changed.push(ep.id); continue; }
    chans ??= await buffer.channels();
    const ch = chans.find((c) => c.id === p.channelId);
    const ins = await pool.query(
      `INSERT INTO publish_log (episode_id, channel_id, channel_name, service, mode, status, buffer_post_id, post_status, created_at, caption, caption_tags)
       VALUES ($1,$2,$3,$4,'external','sent',$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id`,
      [ep.id, p.channelId, ch ? ch.displayName || ch.name : null, ch ? buffer.normService(ch.service) : null, p.id, p.status, p.createdAt, p.text??null,typeof p.text==='string'?tagsIn(p.text):null]);
    if (ins.rowCount) {
      changed.push(ep.id);
      await pool.query("UPDATE episodes SET ui_status='used', used_at=COALESCE(used_at, now()) WHERE id=$1 AND ui_status <> 'deleted'", [ep.id]);
    }
  }
  return changed;
}
