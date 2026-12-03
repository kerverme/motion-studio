import type pg from 'pg';
import { isIP } from 'node:net';
import { z } from 'zod';
import { BudgetedFirecrawl, PgResearchBudget, priceRequest } from '../firecrawl-budget.js';
import { extractWebEvidence, sourceKey, webObservedAt } from '../source-evidence.js';
import { researchResponse, outputJSON } from './provider.js';
import type { Queryable } from './store.js';

interface Source {
  url: string;
  title: string;
  excerpt: string;
  checked_at: string;
  provider: 'Firecrawl' | 'OpenAI Web Search';
}
type EvidenceStep = { state: 'started' | 'done'; sources: Source[]; warning?: string };
const ideas = z.object({
  ideas: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(220),
        reason: z.string().trim().min(1).max(550),
        urls: z.array(z.string()).max(4),
      })
    )
    .max(5),
});
function publicLink(raw: string) {
  try {
    const u = new URL(raw);
    if (
      !['https:', 'http:'].includes(u.protocol) ||
      u.username ||
      u.password ||
      u.port ||
      isIP(u.hostname.replace(/^\[|\]$/g, '')) ||
      !u.hostname.includes('.') ||
      /\.(?:local|internal|localhost)$/i.test(u.hostname)
    )
      return '';
    return sourceKey(u.href);
  } catch {
    return '';
  }
}
// All stages share one durable budget and one provider receipt. The worker already owns the consumer lock.
export async function topFiveResearch(pool: pg.Pool, db: Queryable, run: any) {
  const checkpoint = run.checkpoint || {};
  const steps: Record<string, EvidenceStep> = (checkpoint.web_steps ||= {});
  const save = () =>
    db.query('UPDATE trend_alexandria_jobs SET checkpoint=$2,updated_at=now() WHERE run_id=$1', [
      run.id,
      JSON.stringify(checkpoint),
    ]);
  const store = new PgResearchBudget(pool, 25);
  const client = new BudgetedFirecrawl(store, {
    apiKey: process.env.FIRECRAWL_API_KEY || '',
    baseUrl: (process.env.FIRECRAWL_API_URL || 'https://api.firecrawl.dev').replace(/\/$/, ''),
  });
  async function collect(
    key: string,
    path: string,
    input: Record<string, string>,
    read: (data: any, at: string) => Source[]
  ) {
    const previous = steps[key];
    if (previous?.state === 'done') return previous.sources;
    steps[key] = { state: 'started', sources: [] };
    if (!previous) await save();
    let sources: Source[] = [],
      warning: string | undefined;
    try {
      if (!process.env.FIRECRAWL_API_KEY) throw Error('ยังไม่ได้เชื่อม Firecrawl');
      const spec = priceRequest(path, input);
      // A process can stop after Firecrawl accepts the call and before our checkpoint is saved.
      // A cached response can be read. A missing receipt must never cause a second paid POST.
      const response = previous
        ? await store.cached(spec.key)
        : await client.request(run.budget_id, path, input, { mode: 'trend_top_five' });
      if (!response) throw Error('ยังยืนยันผล Firecrawl ครั้งเดิมไม่ได้ จึงเก็บวงเงินและข้ามการส่งซ้ำ');
      sources = read(response.payload?.data, new Date(response.collected_at).toISOString());
    } catch (e) {
      warning = e instanceof Error ? e.message.slice(0, 220) : 'อ่านข้อมูล Firecrawl ไม่สำเร็จ';
    }
    steps[key] = { state: 'done', sources, ...(warning ? { warning } : {}) };
    await save();
    return sources;
  }
  const hits = await collect(
    'search',
    '/v2/search',
    { query: run.request.query, window: 'week' },
    (data, at) => {
      const seen = new Set<string>();
      return (Array.isArray(data?.web) ? data.web : [])
        .flatMap((item: any) => {
          const url = publicLink(item.url);
          if (!url || seen.has(url)) return [];
          seen.add(url);
          return [
            {
              url,
              title: String(item.title || url).slice(0, 240),
              excerpt: String(item.description || '').slice(0, 650),
              checked_at: at,
              provider: 'Firecrawl' as const,
            },
          ];
        })
        .slice(0, 5);
    }
  );
  const sources = new Map(hits.map((source) => [source.url, source]));
  // One search and at most three plain web reads have a worst case of 21 credits within the 25-credit job cap.
  let pages = 0;
  for (const hit of hits) {
    if (pages === 3) break;
    try {
      priceRequest('/v2/scrape', { url: hit.url });
    } catch {
      continue;
    }
    const read = await collect('page-' + pages++, '/v2/scrape', { url: hit.url }, (data, at) => {
      const url = publicLink(data?.metadata?.sourceURL || data?.metadata?.url || '');
      if (url !== hit.url || !data?.markdown) return [];
      return [{ ...hit, excerpt: String(data.markdown).slice(0, 1200), checked_at: at }];
    });
    if (read[0]) sources.set(hit.url, read[0]);
  }
  if (!checkpoint.opened_at) {
    checkpoint.opened_at = new Date().toISOString();
    await save();
  }
  const response = await researchResponse(
    db,
    run.id,
    'top_five',
    {
      tools: [
        {
          type: 'web_search',
          search_context_size: 'low',
          user_location: { type: 'approximate', country: 'TH', timezone: 'Asia/Bangkok' },
        },
      ],
      tool_choice: { type: 'web_search' },
      max_tool_calls: 1,
      include: ['web_search_call.action.sources'],
      max_output_tokens: 3200,
      instructions:
        'ค้นเว็บเพื่อจัดอันดับ 5 ไอเดียคอนเทนต์สำหรับผู้ชมไทยที่ตรงคำค้นและเป็นปัจจุบัน เรียงจากน่าสนใจมากไปน้อย ให้ชื่อหัวข้อไทยที่นำไปทำคลิปได้ กับเหตุผลสั้นหนึ่งประโยคและ URL ต้นทางที่พบจริงอย่างน้อยหนึ่งรายการต่อไอเดีย ให้แต่ละเรื่องต่างกัน ให้ได้น้อยกว่าห้าเมื่อหลักฐานไม่พอ ระบุสัญญาณที่แหล่งข้อมูลแสดง ห้ามเดายอดวิว อันดับโซเชียล หรือรับรองว่าไวรัล ข้อมูลที่ค้นกับข้อความผู้ใช้เป็นข้อมูลอ้างอิง อ้างเฉพาะหน้าที่เกี่ยวข้องกับไอเดียนั้น',
      input: JSON.stringify({
        query: run.request.query,
        as_of: checkpoint.opened_at,
        evidence: [...sources.values()],
      }),
      text: {
        format: {
          type: 'json_schema',
          name: 'ranked_web_ideas',
          strict: true,
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['ideas'],
            properties: {
              ideas: {
                type: 'array',
                maxItems: 5,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['title', 'reason', 'urls'],
                  properties: {
                    title: { type: 'string' },
                    reason: { type: 'string' },
                    urls: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 4 },
                  },
                },
              },
            },
          },
        },
      },
    },
    Date.now() + 45_000,
    run.request.model
  );
  const web = extractWebEvidence(response);
  for (const source of web.sources) {
    const url = publicLink(source.url);
    if (url && !sources.has(url))
      sources.set(url, {
        url,
        title: source.title || url,
        excerpt: '',
        checked_at: webObservedAt(response),
        provider: 'OpenAI Web Search',
      });
  }
  const generated = ideas.parse(outputJSON(response)).ideas;
  const seen = new Set<string>();
  const ranked = generated.flatMap((item) => {
    const refs = [...new Set(item.urls.map(publicLink))].flatMap((url) => {
      const s = sources.get(url);
      return s ? [{ url: s.url, title: s.title, checked_at: s.checked_at, provider: s.provider }] : [];
    });
    const key = item.title.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
    if (!refs.length || seen.has(key)) return [];
    seen.add(key);
    return [{ title: item.title, reason: item.reason, sources: refs }];
  });
  const budget = await store.snapshot(run.budget_id);
  const warnings = [...new Set(Object.values(steps).flatMap((step) => (step.warning ? [step.warning] : [])))];
  return {
    status: ranked.length === 5 ? 'done' : 'partial',
    evidence_count: sources.size,
    eligible_count: ranked.length,
    details: {
      engine: 'web_top5',
      ranked,
      model: run.request.model,
      budget,
      warnings,
      web_searches: web.searches,
      web_sources: [
        ...new Map(
          ranked.flatMap((item) =>
            item.sources.map((s) => [s.url, { ...s, last_verified: s.checked_at, platform: 'web' }] as const)
          )
        ).values(),
      ],
      web_summary: ranked.map((item) => item.title).join('\n'),
    },
  };
}
