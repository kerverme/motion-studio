import { createHash, randomBytes } from 'node:crypto';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type pg from 'pg';
import { z } from 'zod';
import { parseByteRange } from './byte-range.js';
import { RevideoIntegrityError, revideoStore, type RevideoStore } from './revideo-storage.js';

declare module 'hono' {
  interface ContextVariableMap {
    revideoFile: { key: string; bytes: number };
  }
}

const finishPicker = 'https://video.cloudbath.co/static/motion-picker.html';
const uuid = z.string().uuid();
const clipSchema = z
  .object({
    asset_id: uuid,
    project_id: z.string().regex(/^p_[a-f0-9]{16}$/),
    job_id: uuid.nullable(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    bytes: z
      .number()
      .int()
      .positive()
      .max(5 * 1024 ** 3),
    title: z.string().trim().min(1).max(300),
    model: z.string().trim().min(1).max(240).nullable(),
  })
  .strict();
type Clip = z.infer<typeof clipSchema>;
type Db = Pick<pg.Pool, 'query'>;
const keyFor = (clip: Clip) => `imports/revideo/${clip.asset_id}/${clip.sha256}.mp4`;
const secretHash = (s: string) => createHash('sha256').update(s).digest('hex');
export function revideoMediaUrl(id: string) {
  return new URL(
    '/media/revideo/' + id + '/video.mp4',
    process.env.MOTION_PUBLIC_URL || 'https://studio.cloudbath.co'
  ).href;
}
const fail = (status: 400 | 401 | 404 | 409 | 410 | 422 | 503, message: string): never => {
  throw new HTTPException(status, { message });
};

async function imported(db: Db, clip: Clip) {
  const r = (
    await db.query(
      `SELECT c.episode_id,c.project_id,c.bytes,c.sha256,e.ui_status FROM revideo_clips c
    JOIN episodes e ON e.id=c.episode_id WHERE c.asset_id=$1`,
      [clip.asset_id]
    )
  ).rows[0];
  if (!r) return null;
  if (r.project_id !== clip.project_id || r.sha256 !== clip.sha256 || Number(r.bytes) !== clip.bytes)
    fail(409, 'ไฟล์ที่ใช้รหัสนี้ต่างจากฉบับที่นำเข้าไว้แล้ว');
  return { episode_id: r.episode_id as string, ui_status: r.ui_status as string };
}

async function deliver(pool: pg.Pool, ticketId: string, hash: string, clip: Clip) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Only the short episode/handoff transaction takes the lock. The MP4 has already been verified.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('revideo:'||$1,0))", [clip.asset_id]);
    const ticket = await client.query(
      'SELECT id FROM revideo_import_tickets WHERE id=$1 AND secret_hash=$2 AND expires_at>now() FOR UPDATE',
      [ticketId, hash]
    );
    if (!ticket.rowCount) fail(410, 'สิทธิ์นำเข้าหมดอายุแล้ว เปิดคลิปเดิมจากหน้า พร้อมใช้ ได้อีกครั้ง');
    let result = await imported(client, clip);
    const already = !!result;
    if (!result) {
      const counter = (
        await client.query("UPDATE counters SET value=value+1 WHERE name='episode_number' RETURNING value")
      ).rows[0];
      const ep = (
        await client.query(
          "INSERT INTO episodes(number,title_th,topic,status,ui_status) VALUES($1,$2,$2,'READY_TO_POST','ready') RETURNING id",
          [counter.value, clip.title]
        )
      ).rows[0];
      const saved = (
        await client.query(
          `INSERT INTO revideo_clips(asset_id,project_id,source_job_id,episode_id,storage_key,sha256,bytes,video_model,caption)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING media_id`,
          [
            clip.asset_id,
            clip.project_id,
            clip.job_id,
            ep.id,
            keyFor(clip),
            clip.sha256,
            clip.bytes,
            clip.model,
            clip.title,
          ]
        )
      ).rows[0];
      const file = {
        name: 'revideo-' + clip.asset_id + '.mp4',
        url: revideoMediaUrl(saved.media_id),
        bytes: clip.bytes,
        sha256: clip.sha256,
        verified: true,
      };
      await client.query(
        "INSERT INTO publication_handoffs(episode_id,destination,files) VALUES($1,'revideo',$2)",
        [ep.id, JSON.stringify([file])]
      );
      result = { episode_id: ep.id, ui_status: 'ready' };
    }
    await client.query('UPDATE revideo_import_tickets SET episode_id=$2 WHERE id=$1', [
      ticketId,
      result.episode_id,
    ]);
    await client.query('COMMIT');
    return { ...result, already_imported: already };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export function registerRevideo(
  app: Hono,
  pool: pg.Pool,
  guard: MiddlewareHandler,
  createStore: () => RevideoStore = revideoStore
) {
  let store: RevideoStore | undefined;
  const getStore = () => (store ??= createStore());
  const internal = '/integrations/revideo/imports/:id';
  // Send storage or DB errors to the UI without exposing signed URLs or credentials.
  const safe = (handler: (c: Context) => Promise<Response>) => async (c: Context) => {
    c.header('Cache-Control', 'private, no-store');
    try {
      return await handler(c);
    } catch (e) {
      if (e instanceof HTTPException) return c.json({ error: e.message }, e.status);
      if (e instanceof RevideoIntegrityError) return c.json({ error: e.message }, 409);
      return c.json({ error: 'ติดต่อคลังคลิปไม่ได้ กรุณาลองนำเข้าคลิปเดิม' }, 503);
    }
  };
  app.post(
    '/app/api/revideo/imports',
    guard,
    safe(async (c) => {
      getStore();
      const secret = randomBytes(32).toString('base64url');
      await pool.query('DELETE FROM revideo_import_tickets WHERE expires_at<=now()');
      const t = (
        await pool.query(
          "INSERT INTO revideo_import_tickets(secret_hash,expires_at) VALUES($1,now()+interval '1 hour') RETURNING id",
          [secretHash(secret)]
        )
      ).rows[0];
      return c.json({ id: t.id, picker_url: finishPicker + '#' + t.id + '.' + secret }, 201);
    })
  );

  async function ticket(c: Context) {
    const token = (c.req.header('authorization') || '').match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
    const id = c.req.param('id');
    if (!token || !uuid.safeParse(id).success)
      throw new HTTPException(401, { message: 'สิทธิ์นำเข้าไม่ถูกต้อง' });
    const hash = secretHash(token);
    const r = (
      await pool.query(
        'SELECT selection FROM revideo_import_tickets WHERE id=$1 AND secret_hash=$2 AND expires_at>now()',
        [id, hash]
      )
    ).rows[0];
    if (!r) fail(410, 'สิทธิ์นำเข้าหมดอายุหรือไม่ถูกต้อง เปิดใหม่จากหน้า พร้อมใช้');
    return { id, hash, clip: r.selection as Clip | null };
  }

  app.post(
    internal + '/prepare',
    safe(async (c) => {
      const t = await ticket(c);
      const parsed = clipSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success)
        return c.json({ error: 'ข้อมูลผลงาน Re:Video ไม่ครบหรือไฟล์เกินขนาดที่จัดเก็บได้' }, 422);
      const clip = parsed.data;
      const held = await pool.query(
        `UPDATE revideo_import_tickets SET selection=COALESCE(selection,$3::jsonb)
      WHERE id=$1 AND secret_hash=$2 AND expires_at>now() AND (selection IS NULL OR
      (selection->>'asset_id'=$4 AND selection->>'project_id'=$5 AND selection->>'sha256'=$6 AND selection->>'bytes'=$7)) RETURNING id`,
        [t.id, t.hash, JSON.stringify(clip), clip.asset_id, clip.project_id, clip.sha256, String(clip.bytes)]
      );
      if (!held.rowCount)
        fail(409, 'สิทธิ์นี้ผูกกับคลิปที่เลือกไว้แล้ว กรุณาเปิดการนำเข้าใหม่สำหรับคลิปอื่น');
      const existing = await imported(pool, clip);
      if (existing) return c.json({ step: 'done', ...(await deliver(pool, t.id, t.hash, clip)) });
      return c.json({ step: 'transfer', ...(await getStore().prepare(keyFor(clip), clip)) });
    })
  );
  app.post(
    internal + '/complete',
    safe(async (c) => {
      const t = await ticket(c),
        clip = t.clip;
      if (!clip) return c.json({ error: 'กรุณาเลือกผลงานจาก Re:Video ก่อน' }, 409);
      if (!(await imported(pool, clip))) await getStore().verify(keyFor(clip), clip);
      return c.json({ step: 'done', ...(await deliver(pool, t.id, t.hash, clip)) });
    })
  );

  app.patch(
    '/app/api/episodes/:id/revideo-caption',
    guard,
    safe(async (c) => {
      const id = c.req.param('id');
      const body = z
        .object({ caption: z.string().trim().min(1).max(2200) })
        .strict()
        .safeParse(await c.req.json().catch(() => null));
      if (!uuid.safeParse(id).success || !body.success)
        return c.json({ error: 'ใส่แคปชันไม่เกิน 2,200 ตัวอักษร' }, 422);
      const saved = await pool.query(
        `WITH ready AS (SELECT id FROM episodes WHERE id=$1 AND ui_status='ready' FOR UPDATE),
         saved AS (UPDATE revideo_clips c SET caption=$2 FROM ready WHERE c.episode_id=ready.id RETURNING c.episode_id),
         cleared AS (UPDATE episode_social_captions s SET captions=s.captions - ARRAY['instagram','facebook','tiktok','twitter']
           FROM saved WHERE s.episode_id=saved.episode_id),
         legacy_edits AS (UPDATE caption_approvals a SET caption=$2,request_id=NULL,rule_version=NULL,approved=false
           FROM saved WHERE a.episode_id=saved.episode_id AND a.platform IN ('instagram','facebook','tiktok','twitter') AND a.caption<>$2)
         SELECT episode_id FROM saved`,
        [id, body.data.caption]
      );
      if (!saved.rowCount) fail(409, 'คลิปนี้ไม่ได้อยู่ในพร้อมใช้');
      return c.json({ caption: body.data.caption });
    })
  );

  // The permanent handoff URL stays owner-only until a confirmed Buffer post has a pending/sent ledger entry.
  app.get(
    '/media/revideo/:id/video.mp4',
    async (c, next) => {
      c.header('Cache-Control', 'private, no-store');
      const id = c.req.param('id');
      if (!uuid.safeParse(id).success) return c.notFound();
      const r = (
        await pool.query(
          `SELECT c.storage_key,c.bytes,EXISTS(SELECT FROM publish_log p WHERE p.episode_id=e.id AND p.status IN ('pending','sent')) AS shared
      FROM revideo_clips c JOIN episodes e ON e.id=c.episode_id WHERE c.media_id=$1 AND e.ui_status<>'deleted'`,
          [id]
        )
      ).rows[0];
      if (!r) return c.notFound();
      c.set('revideoFile', { key: r.storage_key as string, bytes: Number(r.bytes) });
      if (!r.shared) return guard(c, next);
      await next();
    },
    safe(async (c) => {
      const file = c.get('revideoFile');
      let range;
      try {
        range = parseByteRange(c.req.header('range'), file.bytes);
      } catch {
        c.header('Content-Range', 'bytes */' + file.bytes);
        return c.body(null, 416);
      }
      const body = c.req.method === 'HEAD' ? null : await getStore().read(file.key, range);
      c.header('Content-Type', 'video/mp4');
      if (c.req.query('download') === '1') {
        c.header('Content-Disposition', `attachment; filename="revideo-${c.req.param('id')}.mp4"`);
      }
      c.header('X-Content-Type-Options', 'nosniff');
      c.header('Accept-Ranges', 'bytes');
      c.header('Content-Length', String(range ? range.end - range.start + 1 : file.bytes));
      if (range) c.header('Content-Range', `bytes ${range.start}-${range.end}/${file.bytes}`);
      return c.body(body, range ? 206 : 200);
    })
  );
}
