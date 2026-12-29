import {costsByJob} from './clip-costs.js';
import {workforceAuthorized} from "./workforce-access.js";
// Personal web UI: password login (signed session cookie), clip list with ready/used tabs, publish to Buffer.
import type { Hono, Context, Next } from 'hono';
import type pg from 'pg';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import * as buffer from './buffer.js';
import * as notion from './notion.js';
import { analytics, syncPosts, reconcile, recheckRefused } from './metrics.js';
import {IS_STUDIO_DRAFT,DRAFT_SCENE_PROGRESS} from './studio-draft-queries.js';
import {lemoTracking} from './lemo-tracking.js';
import {OPEN_VOICE} from './voice-retry.js';
import {plannerStatus} from './planner-checkpoint.js';
import {COMMUNITY_WAITING_SQL} from './community.js';

import {removalRequest, removeStudioItems} from './studio-removal.js';
import {registerRevideo,revideoMediaUrl} from './revideo.js';
import type {RevideoStore} from './revideo-storage.js';
import {registerSocialCaptions} from './social-captions.js';
import {checkCaption,readRules,type Platform} from './caption-rules.js';
import type {ModelSource} from './openai-models.js';

const env = process.env;
const UI_PASSWORD = env.MOTION_UI_PASSWORD || '';
const SESSION_SECRET = env.MOTION_SESSION_SECRET || createHash('sha256').update(`${env.MOTION_API_TOKEN || ''}|${UI_PASSWORD}|ui`).digest('hex');
const SESSION_DAYS = 7;
const MEDIA_BASE = (env.MOTION_MEDIA_BASE || env.R2_PUBLIC_BASE_URL || 'https://media.cloudbath.co').replace(/\/$/, '');
const MEDIA_ORIGIN = (() => { try { return new URL(MEDIA_BASE).origin; } catch { return 'https://media.cloudbath.co'; } })();
const MEDIA_ORIGINS = new Set([MEDIA_ORIGIN]);
for (const endpoint of [env.UGC_R2_ENDPOINT || env.R2_ENDPOINT, env.BUCKET_ENDPOINT]) {
  if (!endpoint) continue;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
    MEDIA_ORIGINS.add(url.origin);
    if (endpoint === env.BUCKET_ENDPOINT && env.BUCKET && env.BUCKET_URL_STYLE !== 'path') {
      url.hostname = `${env.BUCKET}.${url.hostname}`;
      MEDIA_ORIGINS.add(url.origin);
    }
  } catch { /* Unconfigured or invalid endpoints cannot serve media. */ }
}
const MEDIA_SOURCES = ["'self'", ...MEDIA_ORIGINS].join(' ');
const AI_DISCLOSURE = (env.MOTION_AI_DISCLOSURE || 'true') !== 'false'; // narration is synthetic (ElevenLabs): label it where the platform supports it
// Owner-facing Thai text for each Buffer state; raw details stay in the logs and in buffer_status.
const bkk = (iso: string) => new Date(iso).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
function bufferOffNote() {
  return buffer.configured()
    ? 'ปิดการเชื่อมต่อ Buffer อยู่ (BUFFER_ENABLED) — ไม่มีการเรียก Buffer เลย · ประวัติการโพสต์และสถิติเดิมยังอยู่ครบ'
    : 'ยังไม่ได้ตั้งค่า BUFFER_API_KEY บนเซิร์ฟเวอร์';
}
const QUOTA_ROUND = { '15m': 'รอบ 15 นาที', '24h': 'รอบ 24 ชั่วโมง', '30d': 'รอบ 30 วัน' } as const;
// API credits lift the 24-hour and 30-day limits at once; the 15-minute limit only passes with time.
function quotaFailure({ window, retryAt }: buffer.BufferRateLimitError) {
  return window === '24h' || window === '30d'
    ? `โควตาคำขอ${QUOTA_ROUND[window]}ของ Buffer หมดแล้ว จะเริ่มใช้ได้อีกประมาณ ${bkk(retryAt)} น. — ถ้าต้องการโพสต์ก่อนนั้น ซื้อ API credits ใน Buffer (Settings → API) แล้วกดโพสต์ใหม่ได้ทันที`
    : `Buffer จำกัดจำนวนคำขออยู่${window ? ` (${QUOTA_ROUND[window]})` : ''} ลองใหม่หลัง ${bkk(retryAt)} น.`;
}
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));
// A Buffer failure before anything was posted: what the owner can do about it, in Thai. The raw words go to the log.
function bufferFailure(e: unknown, what: string) {
  const st = buffer.status();
  if (e instanceof buffer.BufferAuthError && e.status === 403) return { error: `Buffer ไม่อนุญาตให้ API key นี้ทำรายการนี้ (HTTP 403) — ตรวจสิทธิ์ของ key และแพ็กเกจ Buffer แล้วเปลี่ยน BUFFER_API_KEY ของ motion-api ใน Railway ถ้าจำเป็น · ยังไม่ได้โพสต์`, buffer_status: st };
  if (e instanceof buffer.BufferAuthError) return { error: `Buffer ไม่รับ API key (HTTP ${e.status}) — key หมดอายุหรือถูกยกเลิก สร้าง key ใหม่ใน Buffer แล้วเปลี่ยน BUFFER_API_KEY ของ motion-api ใน Railway · ยังไม่ได้โพสต์`, buffer_status: st };
  if (e instanceof buffer.BufferRateLimitError) return { error: quotaFailure(e) + ' · ยังไม่ได้โพสต์', buffer_status: st };
  if (e instanceof buffer.BufferDisabledError) return { error: bufferOffNote() + ' · ยังไม่ได้โพสต์', buffer_status: st };
  if (e instanceof buffer.BufferUnsortedError) return { error: 'Buffer ยังไม่ให้รายการโพสต์ล่าสุด จึงเช็กไม่ได้ว่าคลิปนี้ขึ้นไปแล้วหรือยัง — ลองใหม่ได้ในอีกสักครู่ · ถ้าลองครบ 3 ครั้งและนานเกิน 3 ชั่วโมงแล้วยังเป็นแบบนี้ ระบบจะโพสต์ให้ทั้งที่เช็กได้ไม่ครบ ก่อนถึงตอนนั้นให้ดูใน Buffer ว่ายังไม่มีคลิปนี้ · ยังไม่ได้โพสต์', buffer_status: st };
  console.error('Buffer', what || 'channels', reason(e));
  const why = !(e instanceof buffer.BufferError) ? 'ระบบขัดข้อง' : e.outcomeUnknown ? 'Buffer ไม่ตอบกลับหรือขัดข้องอยู่' : `Buffer ตอบว่า “${reason(e)}”`;
  return { error: `${what && what + ': '}${why} — ลองใหม่ได้ในอีกสักครู่ · ยังไม่ได้โพสต์`, buffer_status: st };
}

function safeEq(a: string, b: string) {
  const x = createHash('sha256').update(a).digest(), y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
}
const sign = (v: string) => createHmac('sha256', SESSION_SECRET).update(v).digest('hex');

function makeSession() {
  const exp = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400;
  const nonce = randomBytes(8).toString('hex');
  const body = `${exp}.${nonce}`;
  return `${body}.${sign(body)}`;
}
function validSession(tok: string) {
  const [exp, nonce, sig] = tok.split('.');
  if (!exp || !nonce || !sig) return false;
  if (!safeEq(sig, sign(`${exp}.${nonce}`))) return false;
  return Number(exp) > Math.floor(Date.now() / 1000);
}
function cookie(c: Context, name: string) {
  const h = c.req.header('cookie') || '';
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}
const isHttps = (c: Context) => (c.req.header('x-forwarded-proto') || '').split(',')[0] === 'https' || (env.MOTION_PUBLIC_URL || '').startsWith('https');
const clientIp = (c: Context) => (c.req.header('x-forwarded-for') || '').split(',')[0].trim() || 'local';

// login throttling (in memory; single replica)
const fails = new Map<string, { n: number; until: number }>();

function titleOf(row: any) {
  return row.title_th as string;
}

export function registerUi(app: Hono, pool: pg.Pool, deps: { API_TOKEN: string; retryJob: (id: string) => Promise<{ ok: boolean; status?: string; error?: string }>; revideoStore?:()=>RevideoStore; models?:ModelSource }) {
  const html = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'ui.html'), 'utf8');
  app.get('/app/parallax.js',c=>{c.header('Content-Type','application/javascript; charset=utf-8');c.header('Cache-Control','no-store');return c.body(readFileSync(join(dirname(fileURLToPath(import.meta.url)),'parallax-ui.js'),'utf8'));});
  app.get('/app/trend-search.js',c=>{c.header('Content-Type','application/javascript; charset=utf-8');c.header('Cache-Control','no-store');return c.body(readFileSync(join(dirname(fileURLToPath(import.meta.url)),'trend-search-ui.js'),'utf8'));});
  app.get('/app/social-captions.js',c=>{c.header('Content-Type','application/javascript; charset=utf-8');c.header('Cache-Control','no-store');return c.body(readFileSync(join(dirname(fileURLToPath(import.meta.url)),'social-caption-ui.js'),'utf8'));});
  app.get('/app/text-video.js',c=>{c.header('Content-Type','application/javascript; charset=utf-8');c.header('Cache-Control','no-store');return c.body(readFileSync(join(dirname(fileURLToPath(import.meta.url)),'text-video-ui.js'),'utf8'));});
  app.get('/app/ugc.js',c=>{c.header('Content-Type','application/javascript; charset=utf-8');c.header('Cache-Control','no-store');return c.body(readFileSync(join(dirname(fileURLToPath(import.meta.url)),'ugc-ui.js'),'utf8'));});

  async function requireUi(c: Context, next: Next) {
    if (workforceAuthorized(c.req.method,c.req.path,c.req.header("authorization") || "")) { c.set("workforceRead", true); return next(); }
    if (!UI_PASSWORD) return c.json({ error: 'ui disabled: MOTION_UI_PASSWORD is not set' }, 503);
    const bearer = (c.req.header('authorization') || '').replace(/^Bearer /, '');
    const okBearer = !!deps.API_TOKEN && !!bearer && safeEq(bearer, deps.API_TOKEN);
    if (!okBearer && !validSession(cookie(c, 'ms'))) return c.json({ error: 'unauthorized' }, 401);
    if (!['GET','HEAD'].includes(c.req.method) && !okBearer && c.req.header('x-motion-ui') !== '1') return c.json({ error: 'bad request' }, 400); // CSRF guard on top of SameSite=Strict
    await next();
  }

  registerRevideo(app,pool,requireUi,deps.revideoStore);
  registerSocialCaptions(app,pool,requireUi,deps.models);
  app.get('/app', (c) => {
    c.header('cache-control', 'no-store');
    c.header('x-frame-options', 'DENY');
    c.header('referrer-policy', 'no-referrer');
    c.header('content-security-policy', `default-src 'self'; img-src ${MEDIA_SOURCES} data:; media-src ${MEDIA_SOURCES}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'`);
    return c.html(html);
  });

  app.post('/app/api/login', async (c) => {
    if (!UI_PASSWORD) return c.json({ error: 'ui disabled: MOTION_UI_PASSWORD is not set' }, 503);
    if (c.req.header('x-motion-ui') !== '1') return c.json({ error: 'bad request' }, 400);
    const ip = clientIp(c);
    const f = fails.get(ip);
    if (f && f.until > Date.now()) return c.json({ error: 'too many attempts, try again later' }, 429);
    const body = await c.req.json().catch(() => ({}));
    const pw = typeof body?.password === 'string' ? body.password : '';
    if (!safeEq(pw, UI_PASSWORD)) {
      const n = (f?.n ?? 0) + 1;
      fails.set(ip, n >= 5 ? { n: 0, until: Date.now() + 15 * 60_000 } : { n, until: 0 });
      await new Promise((r) => setTimeout(r, 800));
      return c.json({ error: 'wrong password' }, 401);
    }
    fails.delete(ip);
    const secure = isHttps(c) ? '; Secure' : '';
    c.header('set-cookie', `ms=${encodeURIComponent(makeSession())}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}${secure}`);
    return c.json({ ok: true });
  });

  app.post('/app/api/logout', (c) => {
    c.header('set-cookie', `ms=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${isHttps(c) ? '; Secure' : ''}`);
    return c.json({ ok: true });
  });

  app.get('/app/api/me', async (c) => {
    const authed = !!UI_PASSWORD && validSession(cookie(c, 'ms'));
    return c.json({ authed, ui_enabled: !!UI_PASSWORD });
  });

  // ---- clips
  // A deduplicated render can be linked to later drafts. Its original idempotency key identifies the creator.
  // Chat imports stored an author in model; their import marker must not be presented as model provenance.
  const CLIP_SQL = `
    SELECT j.id AS cost_job_id, CASE WHEN j.kind='lemo_director' THEN j.id END AS parallax_job, e.id, e.number, e.title_th, e.topic, e.ui_status, e.used_at, e.created_at, e.notion_page_id, e.notion_synced_at, e.notion_error,
           h.files, h.created_at AS delivered_at, j.package->'captions' AS captions, sc.captions AS social_captions,
           (SELECT CASE WHEN state IN ('submitting','pending') OR (state='done' AND editorial IS NOT NULL AND reviewed_at IS NULL) THEN id END
              FROM episode_caption_requests WHERE episode_id=e.id ORDER BY created_at DESC LIMIT 1) AS caption_request_id,
           j.package->'thumbnail'->>'mode' AS thumbnail_mode,
           EXTRACT(EPOCH FROM (COALESCE(j.finished_at, h.created_at) - j.created_at))::int AS produce_seconds, j.package->>'series_tag' AS series_tag,
           CASE WHEN rv.episode_id IS NOT NULL THEN 'revideo' ELSE j.source_type END AS source_type, rv.media_id AS revideo_media_id, rv.caption AS revideo_caption,
           CASE WHEN j.kind='text_video' THEN j.package->>'generation_model'
                WHEN j.package ? 'creative' THEN j.package->'creative'->>'model'
                WHEN creator.log @> '[{"msg":"นำเข้าร่างที่เขียนในแชท (ค้นข้อมูลด้วย Firecrawl แล้ว)"}]'::jsonb
                THEN NULL ELSE NULLIF(creator.model, 'claude-chat') END AS generation_model,
           COALESCE(rv.video_model,j.package->>'video_model') AS video_model,
           COALESCE((SELECT json_agg(json_build_object('id', p.id, 'channel_id', p.channel_id, 'channel_name', p.channel_name, 'service', p.service, 'mode', p.mode,
                     'due_at', p.due_at, 'status', p.status, 'error', COALESCE(p.post_error, p.error), 'created_at', p.created_at,
                     'post_status', p.post_status, 'link', p.external_link, 'sent_at', p.sent_at, 'metrics', p.metrics) ORDER BY p.id DESC)
                     FROM publish_log p WHERE p.episode_id = e.id), '[]'::json) AS publications
    FROM episodes e
    LEFT JOIN revideo_clips rv ON rv.episode_id=e.id
    LEFT JOIN episode_social_captions sc ON sc.episode_id=e.id
    JOIN LATERAL (SELECT * FROM publication_handoffs WHERE episode_id = e.id ORDER BY id DESC LIMIT 1) h ON true
    LEFT JOIN jobs j ON j.id = h.job_id
    LEFT JOIN drafts creator ON j.idempotency_key = 'draft:' || creator.id::text`;

  function shape(r: any) {
    const files: any[] = Array.isArray(r.files) ? r.files : [];
    const video = files.find((f) => String(f.name).endsWith('.mp4'));
    const thumb = files.find((f) => String(f.name).endsWith('_thumbnail.png'));
    const caps = (r.revideo_caption != null ? Object.fromEntries(buffer.SERVICES.map(service=>[service,r.revideo_caption])) : r.captions || {}) as Record<string, string>;
    return {
      id: r.id, number: r.number, title: titleOf(r), generation_model: typeof r.generation_model === 'string' && r.generation_model.trim() ? r.generation_model.trim() : null, topic: r.topic, series_tag: r.series_tag, ui_status: r.ui_status, used_at: r.used_at, delivered_at: r.delivered_at, produce_seconds: r.produce_seconds ?? null, source_type: r.source_type ?? 'studio',
      video_model: r.video_model || null,
      thumbnail_offset_ms: buffer.thumbnailOffsetFor(r.thumbnail_mode),
      video_url: r.parallax_job && video ? video.link || '/app/api/parallax-media/'+r.parallax_job+'/video' : video?.url ?? null, preview_url: r.parallax_job ? '/app/api/parallax-media/'+r.parallax_job+'/video' : r.revideo_media_id ? '/media/revideo/'+r.revideo_media_id+'/video.mp4' : null,
      thumbnail_url: r.parallax_job ? '/app/api/parallax-media/'+r.parallax_job+'/thumb' : thumb?.url ?? null, video_bytes: video?.bytes ?? null,
      caption_request_id: r.caption_request_id ?? null,
      captions: {
        facebook: caps.facebook ?? '', instagram: caps.instagram ?? '', tiktok: caps.tiktok ?? '',
        twitter: caps.twitter ?? caps.tiktok ?? caps.instagram ?? '', youtube: caps.youtube ?? '',
        ...r.social_captions,
      },
      publications: r.publications,
      notion: { url: r.notion_page_id ? `https://www.notion.so/${String(r.notion_page_id).replace(/-/g, '')}` : null, synced_at: r.notion_synced_at, error: r.notion_error },
    };
  }

  app.get('/app/api/episodes', requireUi, async (c) => {
    const tab = c.req.query('tab') === 'used' ? 'used' : 'ready';
    const r = await pool.query(`${CLIP_SQL} WHERE e.ui_status = $1 ORDER BY e.number DESC NULLS LAST LIMIT 200`, [tab]);
    const cnt = (await pool.query(`SELECT e.ui_status, count(*)::int AS n FROM episodes e WHERE EXISTS (SELECT 1 FROM publication_handoffs h WHERE h.episode_id = e.id) GROUP BY 1`)).rows;
    const working = (await pool.query("SELECT count(*)::int AS n FROM jobs WHERE kind IN ('episode','text_video','lemo','lemo_director') AND package#>>'{creative,engine}' IS DISTINCT FROM 'parallax_trial' AND NOT COALESCE(package ? 'ugc',false) AND status NOT IN ('READY_TO_POST','CANCELLED')")).rows[0].n;
    const community = (await pool.query(COMMUNITY_WAITING_SQL)).rows[0].n || null;
    const counts = { ready: cnt.find((x) => x.ui_status === 'ready')?.n ?? 0, used: cnt.find((x) => x.ui_status === 'used')?.n ?? 0, working, community };
    const costs=await costsByJob(pool,r.rows.filter(x=>x.source_type!=='revideo').map(x=>x.cost_job_id));
    return c.json({episodes:r.rows.map(x=>({...shape(x),costs:costs.get(x.cost_job_id)})).filter(e=>e.video_url),counts});
  });

  app.post('/app/api/episodes/:id/used', requireUi, async (c) => {
    const id = c.req.param('id');
    if (!/^[0-9a-f-]{36}$/.test(id)) return c.json({ error: 'bad id' }, 400);
    const body = await c.req.json().catch(() => ({}));
    const used = body?.used !== false;
    const r = await pool.query('UPDATE episodes SET ui_status=$2, used_at=CASE WHEN $2=\'used\' THEN now() ELSE NULL END WHERE id=$1 AND ui_status <> \'deleted\' RETURNING id', [id, used ? 'used' : 'ready']);
    if (!r.rowCount) return c.json({ error: 'not found' }, 404);
    notion.syncLater(pool, [id]);
    return c.json({ ok: true, ui_status: used ? 'used' : 'ready' });
  });

  app.delete('/app/api/episodes/:id', requireUi, async (c) => {
    const id = c.req.param('id');
    if (!/^[0-9a-f-]{36}$/.test(id)) return c.json({error:'bad id'},400);
    const body = await c.req.json().catch(() => ({}));
    if (body.confirm !== true) return c.json({error:'confirmation required'},422);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Shares the episode lock with publication reservation below.
      const row = (await client.query('SELECT ui_status FROM episodes WHERE id=$1 FOR UPDATE',[id])).rows[0];
      if (!row) { await client.query('ROLLBACK'); return c.json({error:'not found'},404); }
      if (!['ready','deleted'].includes(row.ui_status)) { await client.query('ROLLBACK'); return c.json({error:'ลบได้เฉพาะคลิปในพร้อมใช้'},409); }
      const posts = await client.query("SELECT 1 FROM publish_log WHERE episode_id=$1 AND status IN ('pending','sent') LIMIT 1",[id]);
      if (row.ui_status !== 'deleted' && posts.rowCount) { await client.query('ROLLBACK'); return c.json({error:'คลิปนี้ส่งเข้า Buffer แล้ว ตรวจรายการโพสต์ก่อนลบ'},409); }
      await client.query("UPDATE episodes SET ui_status='deleted', deleted_at=COALESCE(deleted_at,now()), notion_synced_at=NULL, notion_error=NULL, updated_at=now() WHERE id=$1",[id]);
      await client.query('COMMIT');
    } catch (err) { await client.query('ROLLBACK'); throw err; }
    finally { client.release(); }
    const sync = await notion.syncEpisode(pool,id);
    return c.json({ok:true,ui_status:'deleted',notion:sync});
  });

  app.post('/app/api/studio/remove', requireUi, async c => {
    const input = removalRequest.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({error:'เลือกรายการและยืนยันการลบ'},422);
    const result = await removeStudioItems(pool,input.data);
    return result.ok ? c.json(result) : c.json(result,409);
  });

  // ---- jobs in progress / failed
  // voice_unsaved: paid_once in worker/motion_worker/pipeline.py keeps ELEVEN_INFLIGHT until the paid audio is saved.
  app.get('/app/api/working', requireUi, async (c) => {
    const r = await pool.query(`SELECT j.id, j.kind, j.status, j.stage, j.progress, j.error, j.attempts, j.max_attempts, j.created_at, j.updated_at, j.locked_until,
        COALESCE(e.title_th, j.package->>'title_th') AS title,
        d.id AS draft_id, COALESCE(d.model,j.package->>'generation_model') AS draft_model, d.reasoning AS draft_reasoning,
        j.package->'text_video'->>'plan_id' AS text_video_plan_id, j.package->>'video_model' AS video_model,
        COALESCE((SELECT json_agg(x ORDER BY x.id) FROM (SELECT id, status, level, message, created_at FROM job_events WHERE job_id=j.id ORDER BY id DESC LIMIT 8) x), '[]'::json) AS events,
        (SELECT max(created_at) FROM job_events WHERE job_id=j.id) AS last_event_at,
        (j.locked_by IS NOT NULL AND j.locked_until>now()) IS TRUE AS claimed,
        CASE WHEN j.kind='lemo' THEN j.package#>'{creative,selection,plan,scenes}' END AS planned_scenes,
        CASE WHEN j.kind='lemo' THEN jsonb_build_object(
          'GENERATING_AUDIO',jsonb_build_object('narration_key',j.stage_results#>'{GENERATING_AUDIO,narration_key}'),
          'BUILDING_TIMELINE',jsonb_build_object('timeline_key',j.stage_results#>'{BUILDING_TIMELINE,timeline_key}'),
          'LEMO_RENDER',j.stage_results->'LEMO_RENDER','LEMO_ACTIVITY',j.stage_results->'LEMO_ACTIVITY',
          'LEMO_RECOVERY',(j.stage_results->'LEMO_RECOVERY')-'quote'-'original_quote',
          'LEMO_REPAIR',jsonb_strip_nulls(jsonb_build_object('approval_id',j.stage_results#>'{LEMO_REPAIR,approval_id}')),
          'LEMO_RECOVERY_INCIDENT',j.stage_results->'LEMO_RECOVERY_INCIDENT',
          'TYPOGRAPHY_REPAIR',j.stage_results ? 'TYPOGRAPHY_REPAIR','CAPTION_REPAIR',j.stage_results ? 'CAPTION_REPAIR') END AS tracking_stages,
        CASE WHEN j.kind='lemo' THEN (SELECT count(*)::integer FROM creative_calls WHERE job_id=j.id AND actual_usd IS NULL
          AND status IN ('started','uncertain','complete')) END AS pending_costs,
        j.kind IN ('lemo','episode') AND j.status='FAILED' AND j.stage_results#>>'{GENERATING_AUDIO,narration_key}' IS NULL
          AND EXISTS(SELECT 1 FROM creative_calls c WHERE c.job_id=j.id AND ${OPEN_VOICE}) AS open_voice,
        COALESCE(j.stage_results->'ELEVEN_INFLIGHT','{}')<>'{}' AS voice_unsaved
      FROM jobs j LEFT JOIN episodes e ON e.id = j.episode_id LEFT JOIN drafts d ON d.job_id = j.id
      WHERE j.removed_at IS NULL AND j.kind IN ('episode','text_video','lemo','lemo_director') AND j.package#>>'{creative,engine}' IS DISTINCT FROM 'parallax_trial' AND NOT COALESCE(j.package ? 'ugc',false) AND (j.status NOT IN ('READY_TO_POST','CANCELLED')
         OR (j.status='CANCELLED' AND j.updated_at > now() - interval '2 days'))
      ORDER BY j.created_at DESC LIMIT 30`);
    // drafts an LLM is writing right now (the only place an LLM runs)
    const dr = await pool.query(`SELECT id, topic, status, model, reasoning, target_seconds, creative ? 'parallax' AS parallax, log, created_at, updated_at, planner_checkpoint->'wait' AS planner_wait, ${DRAFT_SCENE_PROGRESS} FROM drafts d
      WHERE status IN ('queued','researching','writing') AND removed_at IS NULL AND ${IS_STUDIO_DRAFT} ORDER BY created_at DESC LIMIT 5`);
    c.header('Cache-Control','no-store');
    const jobs=r.rows.map(({claimed,planned_scenes,tracking_stages,pending_costs,...job})=>job.kind==='lemo'?
      {...job,tracking:lemoTracking({...job,claimed,planned_scenes,stage_results:tracking_stages,pending_costs})}:job);
    return c.json({ jobs, drafts: dr.rows.map(({planner_wait,...x}: any) =>
      ({ ...x, planning:plannerStatus(x.status,planner_wait),log: Array.isArray(x.log) ? x.log.slice(-6) : [] })), now: new Date().toISOString() });
  });

  app.post('/app/api/jobs/:id/retry', requireUi, async (c) => {
    const res = await deps.retryJob(c.req.param('id'));
    return c.json(res, res.ok ? 200 : 409);
  });

  // ---- Buffer
  app.get('/app/api/channels', requireUi, async (c) => {
    // switched off or no key: answer from memory, without a request to Buffer
    if (!buffer.enabled()) return c.json({ configured: buffer.configured(), enabled: false, channels: [], note: bufferOffNote(), buffer_status: buffer.status() });
    try {
      const org = await buffer.organization();
      const list = await buffer.channels(c.req.query('refresh') === '1');
      const known = list.filter((ch) => (buffer.SERVICES as readonly string[]).includes(buffer.normService(ch.service)));
      // Locked (over the plan's channel limit) and disconnected channels stay out of the panel: Buffer would refuse the post.
      const supported = known.filter((ch) => !buffer.unavailableReason(ch))
        .map((ch) => ({ id: ch.id, name: ch.displayName || ch.name, service: buffer.normService(ch.service), avatar: ch.avatar ?? null }));
      const unavailable = known.filter((ch) => buffer.unavailableReason(ch))
        .map((ch) => ({ id: ch.id, name: ch.displayName || ch.name, service: buffer.normService(ch.service), reason: buffer.unavailableReason(ch) }));
      const missing = buffer.SERVICES.filter((s) => !known.some((ch) => buffer.normService(ch.service) === s));
      return c.json({ configured: true, enabled: true, organization: org.name, channels: supported, not_connected: missing, unavailable, buffer_status: buffer.status() });
    } catch (e) {
      return c.json({ configured: true, enabled: true, channels: [], ...bufferFailure(e, '') }, 502); // the page says what failed
    }
  });

  const PublishBody = z.object({
    confirm: z.literal(true),
    mode: z.enum(['shareNow', 'addToQueue', 'customScheduled']),
    dueAt: z.string().optional(),
    posts: z.array(z.object({ channelId: z.string().min(1).max(200), text: z.string().max(16000) })).min(1).max(8),
  });

  app.post('/app/api/episodes/:id/publish', requireUi, async (c) => {
    if (!buffer.enabled()) return c.json({ error: bufferOffNote() + ' · ยังไม่ได้โพสต์', buffer_status: buffer.status() }, 503);
    const id = c.req.param('id');
    if (!/^[0-9a-f-]{36}$/.test(id)) return c.json({ error: 'bad id' }, 400);
    const parsed = PublishBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid request (confirmation required)', issues: parsed.error.issues.slice(0, 5) }, 422);
    const body = parsed.data;
    let dueIso: string | undefined;
    if (body.mode === 'customScheduled') {
      const t = body.dueAt ? new Date(body.dueAt) : null;
      if (!t || isNaN(t.getTime())) return c.json({ error: 'dueAt is required for scheduled posts' }, 422);
      if (t.getTime() < Date.now() + 2 * 60_000) return c.json({ error: 'scheduled time must be at least 2 minutes in the future' }, 422);
      if (t.getTime() > Date.now() + 365 * 86400_000) return c.json({ error: 'scheduled time is too far away' }, 422);
      dueIso = t.toISOString();
    }
    const r = await pool.query(`${CLIP_SQL} WHERE e.id = $1`, [id]);
    if (!r.rowCount) return c.json({ error: 'episode not found' }, 404);
    const ep = shape(r.rows[0]);
    if (ep.ui_status === 'deleted') return c.json({error:'คลิปนี้ถูกลบแล้ว ไม่สามารถโพสต์ได้'},409);
    const importedMedia=r.rows[0].revideo_media_id && ep.video_url===revideoMediaUrl(r.rows[0].revideo_media_id);
    if (!ep.video_url || !ep.video_url.startsWith('https://') || (!importedMedia && !ep.video_url.startsWith(MEDIA_BASE + '/'))) {
      return c.json({ error: 'video is not on the permanent public media domain', video_url: ep.video_url }, 422);
    }
    let live: buffer.Channel[];
    try { live = await buffer.channels(true); } catch (e) { return c.json(bufferFailure(e, 'โหลดช่องจาก Buffer ไม่ได้'), 502); }

    const seen = new Set<string>();
    const rules=await readRules(pool);
    const plan: { ch: buffer.Channel; text: string }[] = [];
    for (const p of body.posts) {
      if (seen.has(p.channelId)) return c.json({ error: 'duplicate channel in request' }, 422);
      seen.add(p.channelId);
      const ch = live.find((x) => x.id === p.channelId);
      if (!ch) return c.json({ error: `unknown Buffer channel ${p.channelId}` }, 422);
      const svc = buffer.normService(ch.service);
      if (!(buffer.SERVICES as readonly string[]).includes(svc)) return c.json({ error: `${ch.service} is not supported by this tool` }, 422);
      const blocked = buffer.unavailableReason(ch);
      if (blocked) return c.json({ error: `${svc} · ช่องนี้${blocked === 'locked' ? 'ถูกล็อกใน Buffer (เกินจำนวนช่องของแพ็กเกจ)' : 'หลุดการเชื่อมต่อใน Buffer'} จึงโพสต์ไม่ได้ ไม่มีอะไรถูกโพสต์` }, 422);
      const issue=checkCaption(p.text,rules[svc as Platform].rules).error;
      if(issue)return c.json({error:svc+' · '+issue},422);
      plan.push({ ch, text: p.text });
    }

    // Last line of defence against double posting: ask Buffer itself whether this video is already on each channel.
    let existing: buffer.BufferPostSummary[];
    try {
      const refused = await recheckRefused(pool, id, plan.map((x) => x.ch.id));
      existing = (await buffer.recentPosts({ channelIds: plan.map((x) => x.ch.id), statuses: ['needs_approval', 'scheduled', 'sending', 'sent'], sure: true }))
        .filter((p) => refused.includes(p.id) || buffer.postUsesVideo(p, ep.video_url!));
      if (existing.length) await reconcile(pool, id).catch(() => []);
    } catch (e) {
      return c.json(bufferFailure(e, 'ตรวจโพสต์เดิมใน Buffer ไม่ได้'), 502);
    }

    const results: any[] = [];
    let stop = ''; // Buffer stopped answering, its quota is used up or nothing can be reserved: why the remaining channels are not sent in this request
    for (const { ch, text } of plan) {
      if (stop) {
        results.push({ channel_id: ch.id, service: buffer.normService(ch.service), status: 'not_sent', error: stop });
        continue;
      }
      if (existing.some((p) => p.channelId === ch.id)) {
        results.push({ channel_id: ch.id, service: buffer.normService(ch.service), status: 'skipped', error: 'this clip is already on this channel in Buffer' });
        continue;
      }
      const svc = buffer.normService(ch.service);
      const ins = await pool.query(
        `INSERT INTO publish_log (episode_id, channel_id, channel_name, service, mode, due_at, caption, status,caption_tags,caption_rule_version)
         SELECT e.id,$2,$3,$4,$5,$6,$7,'pending',$8,COALESCE(a.rule_version,$9)
         FROM episodes e LEFT JOIN caption_approvals a ON a.episode_id=e.id AND a.platform=$4 WHERE e.id=$1 AND e.ui_status <> 'deleted'
         FOR UPDATE OF e ON CONFLICT DO NOTHING RETURNING id`,
        [id, ch.id, ch.displayName || ch.name, svc, body.mode, dueIso ?? null, text,checkCaption(text,rules[svc as Platform].rules).tags,rules[svc as Platform].version])
        .catch((e) => { console.error('publish: nothing reserved, nothing sent', ch.id, reason(e)); return null; });
      if (!ins) {
        stop = 'ยังไม่ได้ส่ง เพราะระบบบันทึกการโพสต์ไม่ได้ในตอนนี้ — ลองใหม่ภายหลัง';
        results.push({ channel_id: ch.id, service: svc, status: 'not_sent', error: stop });
        continue;
      }
      if (!ins.rowCount) { results.push({ channel_id: ch.id, service: svc, status: 'skipped', error: 'already published or pending for this channel' }); continue; }
      const logId = ins.rows[0].id;
      let post: Awaited<ReturnType<typeof buffer.createPost>>;
      try {
        post = await buffer.createPost({ channel: ch, text, videoUrl: ep.video_url, mode: body.mode, dueAt: dueIso, thumbnailOffsetMs: ep.thumbnail_offset_ms, aiDisclosure: AI_DISCLOSURE });
      } catch (e) {
        let status = 'failed', shown = reason(e), note = shown.slice(0, 500);
        if (e instanceof buffer.BufferError && e.outcomeUnknown) {
          // The request left but no answer came back, or one that does not say whether the post exists. Keep the row
          // 'pending' so this channel is not offered again; the next reconcile attaches the post if Buffer has it, or the
          // owner checks Buffer and clears the row. Never resent automatically.
          console.error('Buffer createPost outcome unknown', logId, reason(e));
          const said = e.said && `Buffer ตอบว่า “${e.said.slice(0, 200)}”`;
          status = 'uncertain';
          note = `ยังไม่รู้ผล: ${said || 'Buffer ไม่ตอบกลับตอนส่งโพสต์'} ระบบจะหาโพสต์นี้ใน Buffer ให้`;
          shown = `${said || 'Buffer ไม่ตอบกลับ'} — ยังไม่รู้ว่าโพสต์แล้วหรือยัง ตรวจใน Buffer ก่อน แล้วค่อยล้างสถานะค้าง`;
          stop = `ยังไม่ได้ส่ง เพราะ Buffer ${said ? 'ตอบไม่ชัด' : 'ไม่ตอบกลับ'}ในช่องก่อนหน้า — ลองใหม่ภายหลัง`;
        } else if (e instanceof buffer.BufferRateLimitError) {
          // Buffer would refuse the other channels too. What was sent stays sent; publishing again sends only the rest.
          note = `โควตาคำขอ${e.window ? QUOTA_ROUND[e.window] : ''}ของ Buffer หมด ยังไม่มีอะไรถูกส่งไป Buffer`;
          shown = quotaFailure(e);
          stop = 'ยังไม่ได้ส่ง เพราะโควตาคำขอของ Buffer หมดก่อนถึงช่องนี้';
        } else if (e instanceof buffer.BufferAuthError) {
          note = `Buffer ไม่รับ API key (HTTP ${e.status}) ยังไม่มีอะไรถูกส่งไป Buffer`;
          shown = bufferFailure(e, '').error;
        }
        // A listing that ran meanwhile may have found the post and completed the row: then it is out, whatever this
        // request came back with. A row that cannot be written stays 'pending', which keeps the channel taken.
        const found = await pool.query(`UPDATE publish_log SET error=$2, status=$3 WHERE id=$1 AND status='pending' RETURNING id`, [logId, note, status === 'failed' ? 'failed' : 'pending'])
          .then(async (r) => r.rowCount ? null : (await pool.query("SELECT buffer_post_id FROM publish_log WHERE id=$1 AND status='sent'", [logId])).rows[0])
          .catch((err) => { console.error('publish: outcome not stored', logId, reason(err)); return null; });
        results.push(found ? { channel_id: ch.id, service: svc, status: 'sent', buffer_post_id: found.buffer_post_id } : { channel_id: ch.id, service: svc, status, error: shown });
        if (!stop) await new Promise((res) => setTimeout(res, 400));
        continue;
      }
      // Buffer has the post: nothing from here on may make it look failed. When it cannot be written down, even at the
      // second try, the row stays 'pending' until a listing finds the post.
      const store = () => pool.query("UPDATE publish_log SET status='sent', buffer_post_id=$2, error=NULL WHERE id=$1", [logId, post.id]);
      await store().catch(store).catch((e) => console.error('publish: this post is in Buffer but not in publish_log', logId, post.id, reason(e)));
      // Buffer has just said how a waiting post stands and when it is due: the sync need not ask again right away.
      if (post.status && !/^(sent|error)$/i.test(post.status)) await pool.query('UPDATE publish_log SET post_status=lower($2), due_at=COALESCE($3::timestamptz, due_at), checked_at=now() WHERE id=$1',
        [logId, post.status, post.dueAt ?? null]).catch((e) => console.error('publish: status of a new post not stored', logId, reason(e)));
      results.push({ channel_id: ch.id, service: svc, status: 'sent', buffer_post_id: post.id });
      await new Promise((res) => setTimeout(res, 400));
    }
    const anySent = results.some((x) => x.status === 'sent');
    if (anySent) await pool.query("UPDATE episodes SET ui_status='used', used_at=COALESCE(used_at, now()) WHERE id=$1 AND ui_status <> 'deleted'", [id])
      .catch((e) => console.error('publish: clip not moved to used', id, reason(e)));
    if (anySent) setTimeout(() => { syncPosts(pool, { limit: 10 }).then((x) => notion.syncLater(pool, [id, ...x.changed])).catch(() => notion.syncLater(pool, [id])); }, 5000);
    return c.json({ ok: results.every((x) => x.status === 'sent' || x.status === 'skipped'), moved_to_used: anySent, results });
  });

  // ---- analytics + integrations
  app.get('/app/api/analytics', requireUi, async (c) => {
    const days = Math.min(90, Math.max(7, Number(c.req.query('days') || 30)));
    return c.json(await analytics(pool, days));
  });

  app.post('/app/api/analytics/refresh', requireUi, async (c) => {
    const r = await syncPosts(pool, { limit: 100, force: true });
    notion.syncLater(pool, r.changed);
    return c.json(r);
  });

  app.get('/app/api/integrations', requireUi, async (c) => {
    const n = (await pool.query(`SELECT count(*) FILTER (WHERE notion_page_id IS NOT NULL)::int AS linked, count(*) FILTER (WHERE notion_error IS NOT NULL)::int AS errors,
      max(notion_synced_at) AS last, (array_agg(notion_error) FILTER (WHERE notion_error IS NOT NULL))[1] AS error FROM episodes`)).rows[0];
    return c.json({
      buffer: { configured: buffer.configured(), enabled: buffer.enabled(), flag: buffer.flag(), metrics_available: buffer.metricsAvailable(), status: buffer.status() },
      notion: { configured: notion.configured(), linked: n.linked, errors: n.errors, last_synced_at: n.last, error: n.error },
      alerts: { configured: !!env.MOTION_ALERT_WEBHOOK_URL },
    });
  });

  app.post('/app/api/notion/sync', requireUi, async (c) => c.json(await notion.syncAll(pool)));

  // A 'pending' row is left only if Buffer never answered, or its answer could not be recorded.
  // It blocks re-posting on purpose; after checking Buffer the owner can clear it here.
  app.post('/app/api/publications/:id/clear', requireUi, async (c) => {
    const n = Number(c.req.param('id'));
    if (!Number.isInteger(n)) return c.json({ error: 'bad id' }, 400);
    const r = await pool.query("UPDATE publish_log SET status='failed', error='ไม่ได้คำตอบที่ชัดจาก Buffer และล้างสถานะค้างเองแล้ว' WHERE id=$1 AND status='pending' RETURNING id", [n]);
    return c.json({ ok: r.rowCount === 1 });
  });

  // JSON export of everything worth keeping (poor man's backup, next to Railway's own Postgres backups)
  app.get('/app/api/export', requireUi, async (c) => {
    const q = async (sql: string) => (await pool.query(sql)).rows;
    const data = {
      exported_at: new Date().toISOString(),
      episodes: await q('SELECT * FROM episodes ORDER BY number NULLS LAST'),
      social_captions: await q('SELECT episode_id,captions FROM episode_social_captions'),
      scripts: await q('SELECT * FROM scripts'),
      research_sources: await q('SELECT * FROM research_sources'),
      publication_handoffs: await q('SELECT * FROM publication_handoffs'),
      drafts: (await q("SELECT to_jsonb(d) - 'planner_checkpoint' AS record FROM drafts AS d")).map(row => row.record),
      publish_log: await q('SELECT * FROM publish_log'),
    };
    c.header('content-disposition', `attachment; filename="motion-studio-export-${new Date().toISOString().slice(0, 10)}.json"`);
    return c.json(data);
  });
  return { requireUi };
}
