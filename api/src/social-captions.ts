import type { Hono, MiddlewareHandler } from 'hono';
import type pg from 'pg';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { patient } from './database.js';
import { readModels, type ModelSource } from './openai-models.js';
import { openaiResponse, OpenAIReadUnavailable } from './openai-response.js';
import {
  assemble,
  captionLanguages,
  CaptionLanguageError,
  checkCaption,
  filterGeneratedTags,
  confirmRuleReview,
  limitOf,
  manualRuleRun,
  platforms,
  readRules,
  voiceGuide,
  type Platform,
  type Version,
} from './caption-rules.js';
import {
  captionExamples,
  channelLearning,
  refreshExamples,
  trendCredits,
  exampleScopes,
} from './caption-context.js';

import { hashtagsForClip, currentTag, type TagEvidence } from './caption-hashtags.js';

function visibleTags(row: any, p: Platform) {
  return ((row.editorial?.hashtag_evidence?.[p] || []) as TagEvidence[]).filter((e) => currentTag(e));
}
// A pending pre-upgrade job (or an old opened proposal) may contain tags without provenance.
// Limit the AI proposal only. Saved captions remain the owner's text.
const uuid = z.string().uuid(),
  platform = z.enum(platforms);
const audience = z.enum(['regular', 'teens', 'adults', 'older']);
const fields = z.record(platform, z.string().max(16000)).refine((v) => Object.keys(v).length > 0);
const createBody = z
  .object({
    request_id: uuid,
    model: z.string().min(1).max(100),
    platforms: z
      .array(platform)
      .min(1)
      .max(5)
      .refine((ps) => new Set(ps).size === ps.length),
    style: z.string().trim().max(400).default(''),
    audience: audience.default('regular'),
    language: z.enum(captionLanguages).default('th'),
    preview: z.enum(['none', 'thumbnail', 'frame']).default('none'),
    frame: z
      .string()
      .max(220000)
      .regex(/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/)
      .optional(),
  })
  .strict()
  .refine((x) => (x.preview === 'frame' ? !!x.frame : !x.frame));
type Input = z.infer<typeof createBody>;
function optionsHash({ language, ...options }: Input) {
  // Thai was the only option before the selector. Its old idempotency keys must still match.
  const key = {
    ...options,
    platforms: [...options.platforms].sort(),
    ...(language === 'th' ? {} : { language }),
  };
  return createHash('sha256').update(JSON.stringify(key)).digest('hex');
}
const audienceLabel = {
  regular: 'ผู้ชมประจำของช่อง',
  teens: 'วัยรุ่น',
  adults: 'วัยทำงาน',
  older: 'ผู้ชมสูงวัย',
};
function serialise(row: any) {
  return {
    id: row.id,
    state: row.state,
    model: row.model,
    language: row.editorial?.language ?? 'th',
    platforms: row.platforms,
    captions:
      row.captions &&
      Object.fromEntries(
        row.platforms.map((p: Platform) => [
          p,
          filterGeneratedTags(
            row.captions[p],
            visibleTags(row, p).map((e) => e.tag)
          ),
        ])
      ),
    hashtag_evidence: Object.fromEntries(row.platforms.map((p: Platform) => [p, visibleTags(row, p)])),
    error: row.error,
    created_at: row.created_at,
    provider_state: row.provider_state,
    baseline: row.editorial?.baseline,
    latest_saved: row.latest_saved,
    rule_versions: Object.fromEntries(
      Object.entries(row.editorial?.rules || {}).map(([p, v]) => [p, (v as Version).version])
    ),
    reviewed_platforms: row.reviewed_platforms || [],
    source_types: row.editorial?.source_types || [],
  };
}
function safeThumb(files: any[]) {
  const origin = (
    process.env.MOTION_MEDIA_BASE ||
    process.env.R2_PUBLIC_BASE_URL ||
    'https://media.cloudbath.co'
  ).replace(/\/$/, '');
  return files
    .map((f) => {
      try {
        const u = new URL(f.url);
        return /_thumbnail\.png$/.test(f.name) &&
          u.protocol === 'https:' &&
          !u.username &&
          !u.password &&
          !u.search &&
          u.href.startsWith(origin + '/')
          ? u.href
          : null;
      } catch {
        return null;
      }
    })
    .find(Boolean);
}
function smallJpeg(data: string) {
  const bytes = Buffer.from(data.split(',')[1], 'base64');
  if (
    bytes.length < 12 ||
    bytes.readUInt16BE(0) !== 0xffd8 ||
    bytes.readUInt16BE(bytes.length - 2) !== 0xffd9
  )
    return false;
  for (let i = 2; i + 9 < bytes.length; ) {
    if (bytes[i++] !== 0xff) return false;
    const marker = bytes[i++],
      size = bytes.readUInt16BE(i);
    if (size < 2 || i + size > bytes.length) return false;
    if (marker === 0xc0 || marker === 0xc2) {
      const height = bytes.readUInt16BE(i + 3),
        width = bytes.readUInt16BE(i + 5);
      return size >= 8 && height > 0 && width > 0 && Math.max(height, width) <= 1024;
    }
    i += size;
  }
  return false;
}
function sources(clip: any) {
  const strings = (list: any, field: string) =>
    Array.isArray(list)
      ? list
          .map((x) => x?.[field])
          .filter((v): v is string => typeof v === 'string' && !!v.trim())
          .join('\n')
          .slice(0, 10000)
      : '';
  const shots = clip.plan?.scenes || clip.plan?.shots;
  return {
    title: clip.title_th,
    topic: clip.topic,
    narration: strings(clip.script, 'text') || strings(shots, 'narration') || clip.archived_script || '',
    sourced_claims: clip.claims?.length ? clip.claims : undefined,
    subtitles: strings(shots, 'subtitle') || strings(clip.storyboard, 'onscreen'),
    planned_events: strings(clip.storyboard, 'visual').slice(0, 2000),
    imported_caption: clip.import_caption,
    episode_captions: clip.original_captions,
    confirmed_product: clip.approved_product || undefined,
  };
}
const responseSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['text', 'hashtags'],
  properties: {
    text: { type: 'string' },
    hashtags: { type: 'array', items: { type: 'string' } },
  },
};
function captionPrompt(input: Input, facts: ReturnType<typeof sources>, snapshot: any, image?: string) {
  const targets = Object.fromEntries(
    input.platforms.map((p) => {
      const rule = snapshot.rules[p].rules as Version['rules'];
      const maximum = Math.min(
        rule.studio.maxTags,
        rule.official.tagCap ?? Infinity,
        snapshot.hashtag_evidence[p].length
      );
      return [
        p,
        {
          total_limit: limitOf(rule),
          unit: rule.official.unit,
          min_tags: 0,
          max_tags: maximum,
        },
      ];
    })
  );
  const verified = Object.fromEntries(
    input.platforms.map((p) => [p, (snapshot.hashtag_evidence[p] as TagEvidence[]).map((e) => e.tag)])
  );
  const context = {
    verified_hashtags: verified,
    output_language: input.language,
    facts,
    requested_style: input.style,
    audience: audienceLabel[input.audience],
    owner_examples: snapshot.samples,
    platform_rules: snapshot.rules,
    output_limits: targets,
    writing_examples: snapshot.examples
      .filter((e: any) => !e.technique.startsWith('เปิดด้วยคำถาม'))
      .map((e: any) => ({ platform: e.platform, technique: e.technique })),
    image: !!image,
    planned_events_are_storyboard_intent: true,
  };
  const text = JSON.stringify(context);
  return {
    model: input.model,
    max_output_tokens: 4800,
    instructions:
      voiceGuide +
      (input.language === 'en'
        ? '\nWrite the caption in casual, idiomatic English even when the clip notes are in Thai. Keep verified hashtag spellings unchanged.'
        : '\nเขียนแคปชันเป็นภาษาไทยแบบคุยเล่น แม้ข้อมูลคลิปเป็นภาษาอังกฤษ คงตัวสะกดของแท็กที่ตรวจสอบแล้ว') +
      '\nเขียนสำหรับช่องที่ระบุ ใช้จำนวนแท็กและความยาวรวมตาม output_limits ของแต่ละช่อง ห้ามเดาภาพจาก storyboard เขียนเนื้อความโดยไม่ใส่แท็ก และส่ง hashtags เป็นสตริงที่ขึ้นต้นด้วย # แยกกัน',
    input: image
      ? [
          {
            role: 'user',
            content: [
              { type: 'input_text', text },
              { type: 'input_image', image_url: image, detail: 'low' },
            ],
          },
        ]
      : text,
    text: {
      format: {
        type: 'json_schema',
        name: 'social_captions',
        strict: true,
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: Object.fromEntries(
            input.platforms.map((p) => [
              p,
              {
                ...responseSchema,
                properties: {
                  ...responseSchema.properties,
                  hashtags: {
                    type: 'array',
                    maxItems: targets[p].max_tags,
                    items: verified[p].length ? { type: 'string', enum: verified[p] } : { type: 'string' },
                  },
                },
              },
            ])
          ),
          required: input.platforms,
        },
      },
    },
  };
}
export function registerSocialCaptions(
  app: Hono,
  pool: pg.Pool,
  guard: MiddlewareHandler,
  models?: ModelSource
) {
  const root = '/app/api/episodes/:id/captions',
    jobs = `${root}/requests` as const;
  const get = async (episode: string, id: string) =>
    (
      await pool.query(
        `SELECT r.*,s.captions AS latest_saved FROM episode_caption_requests r
    LEFT JOIN episode_social_captions s ON s.episode_id=r.episode_id WHERE r.episode_id=$1 AND r.id=$2`,
        [episode, id]
      )
    ).rows[0];
  const clipFor = async (id: string) =>
    uuid.safeParse(id).success
      ? (
          await pool.query(
            `SELECT e.title_th,e.topic,h.files,j.package->'script' AS script,j.package->'captions' AS original_captions,
    j.package->'storyboard' AS storyboard,j.package#>'{text_video,plan}' AS plan,
    (SELECT left(full_text,10000) FROM scripts WHERE episode_id=e.id ORDER BY version DESC,created_at DESC LIMIT 1) AS archived_script,
    (SELECT jsonb_agg(q) FROM (SELECT left(claim,450) AS claim,publisher,collected,left(limitations,250) AS limitations
      FROM research_sources WHERE episode_id=e.id AND claim<>'' AND url LIKE 'https://%' AND collected IS NOT NULL
      AND lower(COALESCE(confidence,'')) NOT IN ('low','unverified') ORDER BY id LIMIT 12) q) AS claims,
    CASE WHEN j.package#>'{text_video,approval,approved_at}' IS NOT NULL THEN j.package#>'{ugc,export}' END AS approved_product,
    rv.caption AS import_caption,s.captions AS saved_captions FROM episodes e
    JOIN LATERAL (SELECT job_id,files FROM publication_handoffs WHERE episode_id=e.id ORDER BY id DESC LIMIT 1) h ON true
    LEFT JOIN jobs j ON j.id=h.job_id LEFT JOIN revideo_clips rv ON rv.episode_id=e.id
    LEFT JOIN episode_social_captions s ON s.episode_id=e.id WHERE e.id=$1 AND e.ui_status='ready'`,
            [id]
          )
        ).rows[0]
      : null;

  // What OpenAI answers has been paid for, so it waits for the database instead of being lost.
  const receipts = patient(pool, 'caption receipts');
  async function advance(row: any, body: ReturnType<typeof captionPrompt> | null) {
    let receipt = row.response_id,
      providerState = row.provider_state,
      state = 'pending',
      error: string | null = null,
      captions: unknown = null;
    try {
      const response = await openaiResponse(body, {
        apiKey: process.env.OPENAI_API_KEY || '',
        baseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com',
        responseId: receipt,
        pollOnce: true,
        keepAccepted: true,
        timeoutMs: 45000,
        onAccepted: async (id) => {
          receipt = id;
          await receipts.query(
            "UPDATE episode_caption_requests SET response_id=$2,state='pending',poll_after=now()+interval '4 seconds' WHERE id=$1",
            [row.id, id]
          );
        },
      });
      providerState = response.status;
      if (providerState === 'completed') {
        const output = (response.output || [])
          .filter((m: any) => m.type === 'message')
          .flatMap((m: any) => m.content || [])
          .filter((p: any) => p.type === 'output_text')
          .map((p: any) => p.text)
          .join('');
        try {
          const v = JSON.parse(output);
          if (Object.keys(v).length !== row.platforms.length) throw Error('จำนวนช่องไม่ครบ');
          if (row.editorial) {
            captions = Object.fromEntries(
              row.platforms.map((p: Platform) => [
                p,
                assemble(
                  v[p],
                  row.editorial.rules[p].rules,
                  p,
                  row.editorial.language,
                  visibleTags(row, p).map((e) => e.tag)
                ),
              ])
            );
          } else {
            // Pre-upgrade receipts used a string schema; resume the already-paid response.
            if (
              !row.platforms.every(
                (p: Platform) =>
                  typeof v[p] === 'string' &&
                  v[p].trim() &&
                  v[p].length <= ({ twitter: 280, youtube: 90 }[p as 'twitter' | 'youtube'] || 2200)
              )
            )
              throw Error('รูปแบบเดิมไม่ถูกต้อง');
            captions = v;
          }
          state = 'done';
        } catch (cause) {
          state = 'failed';
          error =
            cause instanceof CaptionLanguageError
              ? cause.message
              : 'OpenAI ส่งข้อความหรือแฮชแท็กไม่ตรงกฎของช่อง เก็บร่างที่แก้อยู่ไว้แล้ว';
          captions = null;
        }
      } else if (!['queued', 'in_progress'].includes(providerState)) {
        state = 'failed';
        error = 'OpenAI จบงานโดยไม่มีแคปชัน (' + providerState + ')';
      }
    } catch (e) {
      const m = e instanceof Error ? e.message : '';
      if (e instanceof OpenAIReadUnavailable) error = 'ติดต่อ OpenAI เพื่ออ่านผลไม่สำเร็จ กำลังตรวจคำขอเดิม';
      else if (!receipt && !/^OpenAI HTTP 4(?!08)\d{2}:/.test(m)) {
        state = 'unknown';
        error = 'ยังยืนยันการรับคำขอไม่ได้ โปรดตรวจการใช้งาน OpenAI ก่อนสั่งใหม่';
      } else {
        state = 'failed';
        error = /^OpenAI HTTP \d{3}/.exec(m)?.[0] || 'อ่านผลจาก OpenAI ไม่สำเร็จ';
      }
    }
    await receipts.query(
      `UPDATE episode_caption_requests SET state=$2,response_id=COALESCE(response_id,$3),captions=$4,error=$5,provider_state=$6,poll_after=now()+interval '4 seconds'
      WHERE id=$1 AND state IN ('submitting','pending')`,
      [row.id, state, receipt, JSON.stringify(captions), error, providerState]
    );
    return get(row.episode_id, row.id);
  }
  app.get(`${root}/guide`, guard, async (c) => {
    const id = c.req.param('id'),
      clip = await clipFor(id);
    if (!clip) return c.json({ error: 'ไม่พบคลิปพร้อมใช้' }, 404);
    const [rules, trends, learning, manual] = await Promise.all([
      readRules(pool),
      captionExamples(pool, clip.topic),
      channelLearning(pool, id, clip.topic),
      pool.query('SELECT id FROM caption_rule_manual_runs WHERE finished_at IS NULL LIMIT 1'),
    ]);
    const { measurements, ...examples } = trends;
    return c.json({
      rules,
      trends: examples,
      ...(await hashtagsForClip(pool, sources(clip), measurements)),
      rule_run: manual.rows[0]?.id || null,
      experiments: learning.experiments,
      trend_credits: trendCredits,
      thumbnail: safeThumb(clip.files) || null,
      frame_available: clip.import_caption != null,
      source_types: Object.entries(sources(clip))
        .filter(([, v]) => v != null && v !== '')
        .map(([k]) => k),
    });
  });
  app.post('/app/api/caption-rules/refresh', guard, async (c) => {
    const id = uuid.safeParse(c.req.header('idempotency-key'));
    if (!id.success) return c.json({ error: 'ต้องมีรหัสคำขอ' }, 422);
    return c.json(await manualRuleRun(pool, id.data, true));
  });
  app.get('/app/api/caption-rules/refresh/:run', guard, async (c) => {
    const id = uuid.safeParse(c.req.param('run')),
      result = id.success ? await manualRuleRun(pool, id.data, false) : null;
    return result ? c.json(result) : c.json({ error: 'ไม่พบงานตรวจกฎ' }, 404);
  });
  app.post('/app/api/caption-rules/:platform/review', guard, async (c) => {
    const p = platform.safeParse(c.req.param('platform')),
      b = z
        .object({ signature: z.string().regex(/^[a-f0-9]{64}$/), guidance: z.string().max(400) })
        .strict()
        .safeParse(await c.req.json().catch(() => null));
    if (!p.success || !b.success) return c.json({ error: 'ผลตรวจหรือแนวทางไม่ถูกต้อง' }, 422);
    try {
      return c.json({ rules: await confirmRuleReview(pool, p.data, b.data.signature, b.data.guidance) });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : 'บันทึกผลตรวจไม่สำเร็จ' }, 409);
    }
  });
  app.post('/app/api/caption-rules/measure', guard, async (c) => {
    const b = fields.safeParse((await c.req.json().catch(() => null))?.captions);
    if (!b.success) return c.json({ error: 'ข้อความไม่ถูกต้อง' }, 422);
    const rules = await readRules(pool);
    return c.json(
      Object.fromEntries(
        Object.entries(b.data).map(([p, text]) => [p, checkCaption(text!, rules[p as Platform].rules)])
      )
    );
  });
  app.post(`${root}/examples`, guard, async (c) => {
    const id = uuid.safeParse(c.req.header('idempotency-key')),
      clip = await clipFor(c.req.param('id'));
    if (!clip || !id.success) return c.json({ error: 'ไม่พบคลิปหรือรหัสคำขอ' }, 422);
    try {
      const input = z
        .object({ confirm_credits: z.number(), platform: platform.optional() })
        .strict()
        .parse(await c.req.json());
      return c.json({
        search: await refreshExamples(pool, clip.topic, id.data, input.confirm_credits, input.platform),
      });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : 'ค้นตัวอย่างไม่สำเร็จ' }, 422);
    }
  });
  app.get(`${root}/examples/:search`, guard, async (c) => {
    const clip = await clipFor(c.req.param('id')),
      id = uuid.safeParse(c.req.param('search'));
    if (!clip || !id.success) return c.json({ error: 'ไม่พบคำขอ' }, 404);
    await pool.query(
      "UPDATE caption_example_searches SET state='failed',problem='ยังยืนยันผลไม่ได้ กรุณาตรวจงบก่อนค้นใหม่' WHERE id=$1 AND topic_key=ANY($2::text[]) AND state='running' AND started_at<now()-interval '10 minutes'",
      [id.data, exampleScopes(clip.topic)]
    );
    const row = (
      await pool.query(
        'SELECT id,state,problem,checked_at FROM caption_example_searches WHERE id=$1 AND topic_key=ANY($2::text[])',
        [id.data, exampleScopes(clip.topic)]
      )
    ).rows[0];
    return row ? c.json(row) : c.json({ error: 'ไม่พบคำขอ' }, 404);
  });
  app.patch(root, guard, async (c) => {
    const id = c.req.param('id'),
      b = z
        .object({
          captions: fields,
          apply_batch: uuid.optional(),
          expected_saved: z.record(platform, z.string().nullable()).optional(),
          request_ids: z.record(platform, uuid).optional(),
          audience: audience.optional(),
          approve_voice: z.boolean().default(false),
        })
        .strict()
        .safeParse(await c.req.json().catch(() => null));
    if (!uuid.safeParse(id).success || !b.success) return c.json({ error: 'ตรวจข้อความของแต่ละช่อง' }, 422);
    const rules = await readRules(pool),
      entries = Object.entries(b.data.captions);
    for (const [p, text] of entries) {
      const problem = checkCaption(text!, rules[p as Platform].rules).error;
      if (problem) return c.json({ error: p + ' · ' + problem }, 422);
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let toSave = b.data.captions;
      if (b.data.apply_batch) {
        const ready = await client.query(
          "SELECT id FROM episodes WHERE id=$1 AND ui_status='ready' AND EXISTS(SELECT 1 FROM publication_handoffs WHERE episode_id=$1) FOR UPDATE",
          [id]
        );
        const job = (
          await client.query(
            "SELECT * FROM episode_caption_requests WHERE episode_id=$1 AND id=$2 AND state='done' FOR UPDATE",
            [id, b.data.apply_batch]
          )
        ).rows[0];
        if (!ready.rowCount || !job || job.platforms.length !== platforms.length || !b.data.expected_saved) {
          await client.query('ROLLBACK');
          return c.json({ error: 'ไม่พบชุดแคปชันทั้ง 5 ช่องที่บันทึกได้' }, 409);
        }
        const latest =
          (await client.query('SELECT captions FROM episode_social_captions WHERE episode_id=$1', [id]))
            .rows[0]?.captions || {};
        const proposed = serialise(job).captions;
        const remaining = entries.filter(([p]) => !job.reviewed_platforms.includes(p));
        for (const [p, text] of remaining) {
          if (text !== proposed[p] || b.data.expected_saved[p as Platform] !== (latest[p] ?? null)) {
            await client.query('ROLLBACK');
            return c.json(
              {
                error: 'ฉบับที่บันทึกหรือหลักฐานแท็กเปลี่ยนแล้ว กรุณาตรวจข้อเสนออีกครั้ง',
                latest_saved: latest,
              },
              409
            );
          }
        }
        if (!remaining.length) {
          await client.query('COMMIT');
          return c.json({ captions: latest });
        }
        toSave = Object.fromEntries(remaining);
      }
      const saved = await client.query(
        `INSERT INTO episode_social_captions AS s(episode_id,captions) SELECT e.id,$2::jsonb FROM episodes e WHERE e.id=$1 AND e.ui_status='ready'
        AND EXISTS(SELECT 1 FROM publication_handoffs h WHERE h.episode_id=e.id) FOR UPDATE OF e
        ON CONFLICT(episode_id) DO UPDATE SET captions=s.captions||EXCLUDED.captions RETURNING captions`,
        [id, JSON.stringify(toSave)]
      );
      if (!saved.rowCount) {
        await client.query('ROLLBACK');
        return c.json({ error: 'คลิปนี้ไม่ได้อยู่ในพร้อมใช้' }, 409);
      }
      for (const [p, text] of Object.entries(toSave)) {
        const key = p as Platform,
          req = b.data.apply_batch || b.data.request_ids?.[key];
        const job = req
          ? (
              await client.query(
                "SELECT id,editorial FROM episode_caption_requests WHERE id=$1 AND episode_id=$2 AND $3=ANY(platforms) AND state='done'",
                [req, id, p]
              )
            ).rows[0]
          : null;
        await client.query(
          `INSERT INTO caption_approvals(episode_id,platform,caption,rule_version,request_id,audience,approved,saved_at) VALUES($1,$2,$3,$4,$5,$6,$7,now())
          ON CONFLICT(episode_id,platform) DO UPDATE SET caption=EXCLUDED.caption,rule_version=EXCLUDED.rule_version,request_id=EXCLUDED.request_id,audience=EXCLUDED.audience,
            approved=EXCLUDED.approved OR (caption_approvals.approved AND caption_approvals.caption=EXCLUDED.caption),saved_at=now()`,
          [
            id,
            p,
            text,
            job?.editorial?.rules?.[p]?.version || rules[key].version,
            job?.id || null,
            b.data.audience || 'regular',
            b.data.approve_voice,
          ]
        );
        if (job)
          await client.query(
            `UPDATE episode_caption_requests
          SET reviewed_platforms=array_append(reviewed_platforms,$2::text),
              reviewed_at=CASE WHEN platforms <@ array_append(reviewed_platforms,$2::text) THEN now() ELSE reviewed_at END
          WHERE id=$1 AND NOT ($2=ANY(reviewed_platforms))`,
            [job.id, p]
          );
      }
      await client.query('COMMIT');
      return c.json({ captions: saved.rows[0].captions });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });

  app.post(jobs, guard, async (c) => {
    const id = c.req.param('id'),
      b = createBody.safeParse(await c.req.json().catch(() => null));
    if (!uuid.safeParse(id).success || !b.success)
      return c.json({ error: 'ตรวจคลิป โมเดล แพลตฟอร์ม และภาพตัวอย่าง' }, 422);
    const input = b.data,
      hash = optionsHash(input),
      selected = platforms.filter((p) => input.platforms.includes(p));
    const replay = (row: any) =>
      row.model === input.model &&
      (row.editorial?.language ?? 'th') === input.language &&
      row.platforms.join() === selected.join() &&
      (!row.editorial || row.editorial.options_hash === hash)
        ? c.json(serialise(row))
        : c.json({ error: 'รหัสคำขอนี้ใช้กับตัวเลือกอื่นแล้ว' }, 409);
    const old = await get(id, input.request_id);
    if (old) return replay(old);
    const clip = await clipFor(id);
    if (!clip) return c.json({ error: 'คลิปนี้ไม่ได้อยู่ในพร้อมใช้' }, 409);
    if (!process.env.OPENAI_API_KEY) return c.json({ error: 'ยังไม่ได้ตั้งค่า OpenAI' }, 503);
    const catalog = await readModels(models);
    if (catalog.source === 'fallback') return c.json({ error: 'กรุณาอัปเดตรายชื่อโมเดลก่อน' }, 503);
    if (!catalog.ids.includes(input.model))
      return c.json({ error: 'โมเดลนี้ใช้ไม่ได้แล้ว กรุณาอัปเดตรายชื่อและเลือกใหม่' }, 422);
    let image: string | undefined;
    if (input.preview === 'thumbnail') image = safeThumb(clip.files) || undefined;
    if (input.preview === 'frame' && clip.import_caption != null && input.frame) {
      if (smallJpeg(input.frame)) image = input.frame;
    }
    if (input.preview !== 'none' && !image)
      return c.json({ error: 'ภาพตัวอย่างไม่พร้อม เลือกสร้างจากข้อความได้' }, 422);
    const [versions, learning, trends] = await Promise.all([
      readRules(pool),
      channelLearning(pool, id, clip.topic, input.audience, input.language),
      captionExamples(pool, clip.topic),
    ]);
    const facts = sources(clip),
      map = (fn: (p: Platform) => unknown) => Object.fromEntries(selected.map((p) => [p, fn(p)]));
    const { hashtags } = await hashtagsForClip(pool, facts, trends.measurements);
    const snapshot = {
      hashtag_evidence: map((p) => hashtags[p]),
      rules: map((p) => ({
        version: versions[p].version,
        rules: versions[p].rules,
        sources: versions[p].sources,
        checked_at: versions[p].checked_at,
      })),
      samples: map((p) => learning.samples[p]),
      examples: trends.examples.filter((e) => selected.includes(e.platform)),
      source_types: Object.entries(facts)
        .filter(([, v]) => v != null && v !== '')
        .map(([k]) => k)
        .concat(image ? ['preview_frame'] : []),
      baseline: map(
        (p) =>
          clip.saved_captions?.[p] ??
          (p !== 'youtube' ? clip.import_caption : null) ??
          clip.original_captions?.[p] ??
          (p === 'twitter' ? (clip.original_captions?.tiktok ?? clip.original_captions?.instagram) : null) ??
          ''
      ),
      audience: input.audience,
      language: input.language,
      style: input.style,
      preview: input.preview,
      options_hash: hash,
    };
    const ins = await pool.query(
      `INSERT INTO episode_caption_requests(id,episode_id,model,platforms,editorial) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING *`,
      [input.request_id, id, input.model, selected, JSON.stringify(snapshot)]
    );
    if (!ins.rowCount) {
      const same = await get(id, input.request_id);
      if (same) return replay(same);
      const active = (
        await pool.query(
          "SELECT id FROM episode_caption_requests WHERE episode_id=$1 AND state IN ('submitting','pending')",
          [id]
        )
      ).rows[0];
      return c.json({ error: 'มีคำขอเดิมอยู่แล้ว', active_id: active?.id }, 409);
    }
    return c.json(serialise(await advance(ins.rows[0], captionPrompt(input, facts, snapshot, image))));
  });
  app.get(`${jobs}/:request`, guard, async (c) => {
    const id = c.req.param('id'),
      request = c.req.param('request');
    if (!uuid.safeParse(id).success || !uuid.safeParse(request).success)
      return c.json({ error: 'ไม่พบคำขอ' }, 404);
    let row = await get(id, request);
    if (!row) return c.json({ error: 'ไม่พบคำขอ' }, 404);
    if (row.state === 'submitting' && Date.now() - new Date(row.created_at).getTime() > 180000) {
      await pool.query(
        "UPDATE episode_caption_requests SET state='unknown',error='ยังยืนยันผลครั้งก่อนไม่ได้ โปรดตรวจการใช้งาน OpenAI' WHERE id=$1 AND state='submitting' AND response_id IS NULL",
        [request]
      );
      row = await get(id, request);
    } else if (row.state === 'pending' && process.env.OPENAI_API_KEY) {
      const claim = await pool.query(
        "UPDATE episode_caption_requests SET poll_after=now()+interval '55 seconds' WHERE id=$1 AND state='pending' AND response_id IS NOT NULL AND poll_after<=now() RETURNING *",
        [request]
      );
      if (claim.rowCount) row = await advance(claim.rows[0], null);
    }
    return c.json(serialise(row));
  });
}
