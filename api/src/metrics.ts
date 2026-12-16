// Follows each post sent to Buffer: publishing status, the live link, and per-post analytics (Buffer refreshes metrics about daily).
import type pg from 'pg';
import * as buffer from './buffer.js';
import {tagsIn} from './caption-rules.js';

export const KEY_METRICS = ['views', 'reach', 'impressions', 'reactions', 'comments', 'shares', 'saves', 'reposts', 'engagementRate'] as const;

let running = false;
// Bringing in posts made inside Buffer needs two listing requests, so the background does it at most every 6 hours
// (only after a success) and only for clips handed off in the last 30 days. Publishing checks Buffer itself, and a
// manual refresh always reconciles.
const RECONCILE_EVERY_MS = 6 * 3600_000;
let lastReconcileAt = 0;
export function resetSyncForTests() { lastReconcileAt = 0; running = false; }

// Posts worth asking Buffer about. Database only: no request is made to decide this.
//  - waiting in Buffer (scheduled, sending, needs approval): every 20 minutes, or every 6 hours while the due time is
//    more than 2 hours away;
//  - refused by the platform in the last 14 days (may be retried inside Buffer): every 6 hours;
//  - live posts, for analytics: every 6 hours for 90 days, only while Buffer lets this key read metrics;
//  - a manual refresh: every post that is still live in Buffer.
// Posts Buffer reported as deleted are never asked about again.
async function duePosts(pool: pg.Pool, force: boolean, limit: number) {
  return (await pool.query(`
    SELECT id, episode_id, buffer_post_id, post_status, status AS row_status, metrics_updated_at FROM publish_log
    WHERE buffer_post_id IS NOT NULL AND COALESCE(post_status, '') <> 'deleted' AND (
          ($1::boolean AND status = 'sent')
       OR (status = 'failed' AND post_status = 'error' AND created_at > now() - interval '14 days'
           AND (checked_at IS NULL OR checked_at < now() - interval '6 hours'))
       OR (status = 'sent' AND (post_status IS NULL OR post_status NOT IN ('sent', 'error'))
           AND (checked_at IS NULL OR checked_at < now() - CASE WHEN due_at > now() + interval '2 hours' THEN interval '6 hours' ELSE interval '20 minutes' END))
       OR ($3::boolean AND status = 'sent' AND post_status = 'sent' AND created_at > now() - interval '90 days'
           AND (checked_at IS NULL OR checked_at < now() - interval '6 hours')))
    ORDER BY checked_at NULLS FIRST, id LIMIT $2`, [force, limit, buffer.metricsAvailable()])).rows;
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
  // Rate limit, quota reserve or the background's daily budget: wait without asking Buffer.
  if (!opts.force && buffer.backgroundWaitUntil()) return idle({ reason: 'quota' });
  running = true;
  const changed = new Set<string>();
  let checked = 0, failed = 0;
  try {
    const rows = await duePosts(pool, !!opts.force, opts.limit ?? 25);
    const reconcileDue = !!opts.force || Date.now() - lastReconcileAt >= RECONCILE_EVERY_MS;
    if (!rows.length && !reconcileDue) return idle({ reason: 'nothing_pending' });
    const round = async () => {
      if (reconcileDue) {
        try {
          for (const id of await reconcile(pool, undefined, opts.force ? undefined : 30)) changed.add(id);
          lastReconcileAt = Date.now();
        } catch (e) {
          // the key itself is rejected: every post would fail the same way, so skip the per-post round entirely
          if (e instanceof buffer.BufferAuthError) return;
          // told to wait (429, quota reserve, daily budget): the per-post reads would be held back the same way
          if (e instanceof buffer.BufferRateLimitError || e instanceof buffer.BufferBudgetError) return;
          console.error('reconcile', e instanceof Error ? e.message : e);
        }
      }
      for (const r of rows) {
        try {
          const { post } = await buffer.getPost(r.buffer_post_id);
          checked++;
          if (!post) {
            await pool.query("UPDATE publish_log SET post_status='deleted', checked_at=now() WHERE id=$1", [r.id]);
            changed.add(r.episode_id);
            continue;
          }
          const status = String(post.status || '').toLowerCase();
          const m: Record<string, number> = {};
          for (const x of post.metrics ?? []) if(typeof x.value==='number' && Number.isFinite(x.value))m[x.type]=x.value;
          const hasMetrics = Object.keys(m).length > 0;
          await pool.query(`UPDATE publish_log SET post_status=$2, sent_at=COALESCE($3::timestamptz, sent_at), external_link=COALESCE($4, external_link),
              post_error=$5, metrics=COALESCE($6::jsonb, metrics), metrics_updated_at=COALESCE($7::timestamptz, metrics_updated_at), checked_at=now(),
              caption=COALESCE($8,caption),caption_tags=COALESCE($9::text[],caption_tags) WHERE id=$1`,
            [r.id, status, post.sentAt ?? null, post.externalLink ?? null, post.error?.message ?? null, hasMetrics ? JSON.stringify(m) : null, post.metricsUpdatedAt ?? null,
              status==='sent' && typeof post.text==='string'?post.text:null,status==='sent' && typeof post.text==='string'?tagsIn(post.text):null]);
          // The platform refused the post after Buffer accepted it (e.g. Facebook permissions): record it as failed so the
          // channel can be published again from the UI once the connection is fixed.
          if (r.row_status === 'failed' && status !== 'error') {
            // retried inside Buffer and now live (or queued) again: count it as published so the UI blocks a second post
            await pool.query("UPDATE publish_log SET status='sent', error=NULL WHERE id=$1", [r.id]).catch(() => {});
            changed.add(r.episode_id);
          }
          if (status === 'error' && r.row_status !== 'failed') {
            await pool.query("UPDATE publish_log SET status='failed', error=COALESCE($2, 'rejected by the platform') WHERE id=$1", [r.id, post.error?.message ?? null]);
          }
          if (hasMetrics) {
            await pool.query('INSERT INTO metric_snapshots (publish_log_id, metrics_updated_at, metrics) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
              [r.id, post.metricsUpdatedAt ?? new Date().toISOString(), JSON.stringify(m)]);
          }
          if (status !== r.post_status || hasMetrics) changed.add(r.episode_id);
        } catch (e) {
          // Rejected key: stop the round and leave checked_at alone, so "last checked" keeps showing the last real answer.
          // A rejection is never read as "post deleted" (getPost throws instead of returning null).
          if (e instanceof buffer.BufferAuthError) break;
          // Rate limited, quota reserve or daily budget reached: stop this round; the rows stay due for the next one.
          if (e instanceof buffer.BufferRateLimitError || e instanceof buffer.BufferBudgetError || e instanceof buffer.BufferDisabledError) break;
          failed++;
          await pool.query('UPDATE publish_log SET checked_at=now() WHERE id=$1', [r.id]);
          console.error('post sync', r.buffer_post_id, e instanceof Error ? e.message : e);
        }
        await new Promise((res) => setTimeout(res, 300));
      }
    };
    await (opts.force ? round() : buffer.inBackground(round));
  } finally {
    running = false;
  }
  return { checked, failed, changed: [...changed], metrics_available: buffer.metricsAvailable(), buffer_status: buffer.status() };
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
  const [posts, chans] = await Promise.all([buffer.recentPosts({ statuses: ['needs_approval', 'scheduled', 'sending', 'sent'] }), buffer.channels()]);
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
