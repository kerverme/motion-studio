import type { Context, Hono, Next } from 'hono';
import type pg from 'pg';
import { z } from 'zod';
import { patient } from './database.js';
import { RESEARCH_CREDIT_LIMIT } from './firecrawl-budget.js';
import { DEFAULT_OPENAI_MODEL } from './openai-models.js';
import { firecrawlUsdPerCredit, requestBound, responseCost, SpendCapError } from './planner-spend.js';
import {
  closeLookup,
  guideRequest,
  paidGuide,
  readLookup,
  sendLookup,
  type GuideOptions,
  type Lookup
} from './video-director-guides.js';

// A guide holds the prompting advice of a video model's maker. Looking one up costs money (OpenAI web search and
// Firecrawl), so nothing here starts without the owner: the page shows the most it can cost, and each press stores the
// exact requests before the first one is sent. The guides that exist stay in use meanwhile.

type Db = Pick<pg.Pool, 'query'>;
type Guide = {
  endpoint_id: string;
  name: string;
  category: string;
  source_url: string;
  /** fal's documentation as it is stored now. A look-up belongs to it. */
  version: string | null;
  /** fal did not answer for this model at the last check of the leaderboard. The next check asks again. */
  unread: boolean;
  guide: { found_at: string; passages: number; outdated: boolean } | null;
  last: {
    id: string;
    at: string;
    status: 'waiting' | 'running' | 'ready' | 'failed' | 'unknown';
    paid: 'yes' | 'no' | 'maybe';
    reason: string | null;
  } | null;
};
export type GuideState = {
  models: Guide[];
  /** The most one look-up can cost, in whole cents. */
  maximum_usd: number | null;
  /** What the look-ups so far have cost on average, at most. */
  usual_usd: number | null;
  /** Why no look-up can be sent now. */
  blocked: string | null;
};
const cents = (usd: number) => Math.round(usd * 100);

/** Everything the page shows. Reads the database only. */
export async function readGuides(db: Db, key = process.env.OPENAI_API_KEY): Promise<GuideState> {
  const { rows } = await db.query(`WITH ranked AS (
      SELECT DISTINCT ON (m->>'endpoint_id') m->>'endpoint_id' AS endpoint_id,m->>'name' AS name,m->>'category' AS category,
        m->>'source_url' AS source_url,m->>'schema_hash' AS schema_hash,problem IS NOT NULL AS unread,(entry->>'rank')::int AS rank
      FROM video_arena_snapshots CROSS JOIN LATERAL jsonb_array_elements(models) entry
      CROSS JOIN LATERAL (VALUES (entry->'fal',entry->>'fal_error'),(entry->'video_to_video',entry->>'video_to_video_error')) found(m,problem)
      WHERE COALESCE(m->>'endpoint_available',m->>'available')='true'
        AND m->>'schema_hash'<>'' AND jsonb_typeof(m->'input_schema'->'properties')='object'
      ORDER BY m->>'endpoint_id',problem IS NOT NULL,(entry->>'rank')::int
    )
    SELECT r.*,k.version,guide.base_version AS guide_version,guide.checked_at AS guide_at,jsonb_array_length(guide.passages) AS passages,
      last.id AS last_id,last.checked_at AS last_at,last.status AS last_status,last.error,last.response_id,last.usage,last.approved_at,last.sent_at,last.id=guide.id AS last_is_guide
    FROM ranked r
    LEFT JOIN LATERAL (SELECT version FROM video_prompt_knowledge
      WHERE endpoint_id=r.endpoint_id AND schema_hash=r.schema_hash ORDER BY checked_at DESC LIMIT 1) k ON true
    LEFT JOIN LATERAL ${paidGuide('r.endpoint_id')} guide ON true
    LEFT JOIN LATERAL (SELECT * FROM video_model_guide_research WHERE endpoint_id=r.endpoint_id
      ORDER BY approved_at IS NOT NULL AND status IN ('submitting','researching') DESC,checked_at DESC LIMIT 1) last ON true
    ORDER BY r.rank,r.name,r.endpoint_id`);
  const models = rows.map((row): Guide => ({
    endpoint_id: row.endpoint_id,
    name: row.name,
    category: row.category,
    source_url: row.source_url,
    version: row.unread ? null : row.version,
    unread: row.unread,
    guide: row.guide_version
      ? { found_at: new Date(row.guide_at).toISOString(), passages: row.passages, outdated: row.guide_version !== row.version }
      : null,
    last: row.last_id ? { id: row.last_id, at: new Date(row.last_at).toISOString(), ...outcome(row) } : null
  }));
  let maximum: number | null = null,
    blocked = key ? null : 'ยังไม่ได้ตั้งค่ากุญแจ OpenAI จึงค้นคู่มือไม่ได้';
  try {
    const openai = rows.map((row) => requestBound('openai', DEFAULT_OPENAI_MODEL, guideRequest(row, DEFAULT_OPENAI_MODEL)).usd);
    if (openai.length) maximum = Math.ceil((Math.max(...openai) + RESEARCH_CREDIT_LIMIT * firecrawlUsdPerCredit()) * 100) / 100;
  } catch (e) {
    if (!(e instanceof SpendCapError)) throw e;
    blocked ??= e.message;
  }
  return { models, maximum_usd: maximum, usual_usd: await usualCost(db), blocked };
}

function outcome(row: any): Omit<NonNullable<Guide['last']>, 'id' | 'at'> {
  // Started by an earlier version without a press, and never read again.
  const abandoned = !row.approved_at && ['submitting', 'researching'].includes(row.last_status);
  if (abandoned) return { status: 'unknown', paid: 'maybe', reason: 'ระบบรุ่นก่อนเริ่มค้นไว้ แต่ไม่ได้อ่านผล' };
  if (row.last_status === 'submitting' && !row.sent_at) return { status: 'waiting', paid: 'no', reason: null };
  if (['submitting', 'researching'].includes(row.last_status)) return { status: 'running', paid: 'maybe', reason: null };
  if (row.last_status === 'ready') return { status: 'ready', paid: 'yes', reason: row.last_is_guide ? null : (row.error ?? 'ค้นแล้วแต่ไม่ได้คำแนะนำที่ยืนยันได้') };
  if (row.last_status === 'failed') return { status: 'failed', paid: !row.response_id ? 'no' : row.usage?.input_tokens ? 'yes' : 'maybe', reason: row.error ?? 'ค้นไม่สำเร็จ' };
  return { status: 'unknown', paid: 'maybe', reason: row.error ?? 'ไม่ทราบว่า OpenAI รับคำขอหรือไม่' };
}

async function usualCost(db: Db) {
  // A page without a reported cost counts in full.
  const { rows } = await db.query(`SELECT g.model,g.usage,(SELECT COALESCE(sum(COALESCE(reported_credits,reserved_credits)),0)::int FROM firecrawl_requests WHERE research_job_id=g.id) AS credits
    FROM video_model_guide_research g WHERE (g.usage->>'input_tokens')::int>0 ORDER BY g.checked_at DESC LIMIT 100`);
  const costs = rows.flatMap((row) => {
    // Earlier versions did not count the searches. Three is the most a look-up may make.
    const output = Array(row.usage.web_search_calls ?? 3).fill({ type: 'web_search_call' });
    const openai = responseCost('openai', row.model, { usage: row.usage, output }).usd;
    return openai == null ? [] : [openai + row.credits * firecrawlUsdPerCredit()];
  });
  return costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : null;
}

const Approval = z
  .object({
    /** `after` is the last look-up the owner saw. When another one exists by now, the press was made on an old picture. */
    lookups: z.array(z.object({ endpoint_id: z.string().min(1).max(230), after: z.string().uuid().nullable() }).strict()).min(1).max(100),
    maximum_usd: z.number().finite().positive(),
    accept_cost: z.literal(true)
  })
  .strict()
  .refine((value) => new Set(value.lookups.map((l) => l.endpoint_id)).size === value.lookups.length);
/** The press does not fit what is stored by now. Nothing was approved or sent. */
export class GuideRefusal extends Error {}

/** Stores one look-up for each model of the press, or none. */
export async function approveGuides(pool: pg.Pool, input: unknown, key = process.env.OPENAI_API_KEY): Promise<void> {
  const { lookups, maximum_usd } = Approval.parse(input);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // One press after the other: the second finds what the first has stored.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('video-guides'))");
    const state = await readGuides(client, key);
    if (state.blocked || state.maximum_usd === null) throw new GuideRefusal(state.blocked ?? 'ยังไม่มีรายชื่อโมเดลให้ค้นคู่มือ');
    if (cents(state.maximum_usd) * lookups.length > cents(maximum_usd))
      throw new GuideRefusal('ค่าใช้จ่ายสูงสุดเปลี่ยนไปแล้ว โปรดตรวจยอดใหม่แล้วยืนยันอีกครั้ง');
    for (const { endpoint_id, after } of lookups) {
      const model = state.models.find((m) => m.endpoint_id === endpoint_id);
      if (!model?.version) throw new GuideRefusal('บางรุ่นที่เลือกไม่อยู่ในอันดับแล้ว หรือยังอ่านข้อมูลจาก fal.ai ไม่เสร็จ โปรดเลือกใหม่');
      if ((model.last?.id ?? null) !== after || ['waiting', 'running'].includes(model.last?.status ?? ''))
        throw new GuideRefusal('บางรุ่นที่เลือกมีการค้นใหม่กว่าที่หน้านี้แสดง โปรดตรวจผลล่าสุดก่อน');
      // The first look-up of a month carries its first day: there an earlier version finds it and does not pay again.
      await client.query(
        `INSERT INTO video_model_guide_research(endpoint_id,base_version,refresh_month,status,model,request,approved_at)
        SELECT $1,$2,GREATEST(date_trunc('month',now())::date,max(refresh_month)+1),'submitting',$3,$4,now()
        FROM video_model_guide_research WHERE endpoint_id=$1 AND base_version=$2`,
        [endpoint_id, model.version, DEFAULT_OPENAI_MODEL, JSON.stringify(guideRequest(model, DEFAULT_OPENAI_MODEL))]
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// As many as the daily check sent at a time.
const TOGETHER = 3;
export function createGuideLookups(pool: pg.Pool, opts: GuideOptions & { pauseMs?: number } = {}) {
  // An answer of OpenAI has been paid for, so saving it waits for the database.
  const db = patient(pool, 'model guides');
  let working = false;

  /**
   * One step for each approved look-up that is not finished, those that were sent first: when one of them cannot be read
   * now, no other one is sent for 15 minutes. False: nothing left, or nothing to gain from asking again soon.
   */
  async function round() {
    const { rows } = await db.query<Lookup & { sent: boolean; late: boolean }>(`SELECT id,endpoint_id,base_version,request,response_id,
        usage IS NOT NULL AS billed,sent_at IS NOT NULL AS sent,COALESCE(sent_at<now()-interval '15 minutes',false) AS late,
        COALESCE(sent_at,approved_at)<now()-interval '24 hours' AS expired
      FROM video_model_guide_research WHERE approved_at IS NOT NULL AND status IN ('submitting','researching') ORDER BY sent_at IS NULL,approved_at,id`);
    let sent = rows.filter((job) => job.sent && !job.late).length,
      smooth = true;
    for (const job of rows) {
      try {
        if (job.response_id) smooth = ((await readLookup(db, job, opts)) || job.late) && smooth;
        else if (job.late) await closeLookup(db, job.id, 'unknown', 'บริการหยุดระหว่างส่งคำขอ จึงไม่ทราบว่า OpenAI รับหรือไม่');
        else if (!job.sent && !job.expired && smooth && sent < TOGETHER) {
          sent++;
          await sendLookup(db, job, opts);
        }
      } catch (e: any) {
        smooth &&= job.late;
        console.warn('Model guide look-up interrupted', job.endpoint_id, e?.code ?? e?.name);
      }
      if (job.expired) await closeLookup(db, job.id, 'failed', 'ไม่ได้ผลภายใน 24 ชั่วโมง');
    }
    return smooth && rows.some((job) => !job.late);
  }

  /** Works until no approved look-up is open, also after a restart. */
  async function work() {
    if (working) return;
    working = true;
    try {
      while (await round()) await new Promise((resolve) => setTimeout(resolve, opts.pauseMs ?? 3_000));
    } finally {
      working = false;
    }
  }
  return { work };
}

export function registerVideoGuides(app: Hono, pool: pg.Pool, guard: (c: Context, next: Next) => Promise<any>) {
  const lookups = createGuideLookups(pool);
  const work = () => void lookups.work().catch(() => console.error('Model guide look-ups unavailable'));
  app.get('/app/api/video-intelligence/guides', guard, async (c) => c.json(await readGuides(pool)));
  app.post('/app/api/video-intelligence/guides', guard, async (c) => {
    try {
      await approveGuides(pool, await c.req.json());
    } catch (e) {
      if (e instanceof GuideRefusal) return c.json({ error: e.message }, 409);
      if (e instanceof z.ZodError || e instanceof SyntaxError) return c.json({ error: 'คำขอไม่ครบ จึงยังไม่ได้ส่งอะไรและไม่มีค่าใช้จ่าย โปรดโหลดหน้าใหม่' }, 400);
      throw e;
    }
    work();
    return c.json(await readGuides(pool), 202);
  });
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    start() {
      if (timer) return;
      work();
      timer = setInterval(work, 60_000);
      timer.unref();
    }
  };
}
