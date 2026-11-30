import type pg from 'pg';
import { createHash } from 'node:crypto';
import { BudgetedFirecrawl, PgResearchBudget, priceRequest } from './firecrawl-budget.js';
import { platforms, usesCaptionLanguage, type CaptionLanguage, type Platform } from './caption-rules.js';

const segmenter = new Intl.Segmenter('th', { granularity: 'word' });
const stop = new Set(
  'คน คลิป ตอน ของ ว่า ที่ กับ ใน เป็น มี ให้ ใคร ทำไม แล้ว และ กัน อยาก เรื่อง นี้ ดู ได้ มา จะ อะไร การ ไหม'.split(
    ' '
  )
);
export function words(value: string) {
  return [
    ...new Set(
      [...segmenter.segment(value.normalize('NFKC').toLowerCase())]
        .filter((t) => t.isWordLike && t.segment.length > 1 && !stop.has(t.segment))
        .map((t) => t.segment)
    ),
  ];
}
function matches(keys: string[], text: string) {
  const other = new Set(words(text));
  return keys.filter((k) => other.has(k)).length;
}
export function contextKey(topic: string) {
  return createHash('sha256')
    .update(words(topic).sort().join('|') || topic.trim())
    .digest('hex');
}

type Example = {
  platform: Platform;
  url: string;
  checked_at: string;
  scope: 'post' | 'hashtag';
  technique: string;
  metrics: Record<string, number>;
};
function socialUrl(input: string) {
  let u: URL;
  try {
    u = new URL(input);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase().replace(/^(www\.|m\.)/, '');
  const routes: [string, Platform, RegExp, RegExp?][] = [
    ['instagram.com', 'instagram', /^\/(?:reel|p)\/[\w-]+\/?$/, /^\/(?:explore\/tags|popular)\/[^/]+\/?$/],
    ['tiktok.com', 'tiktok', /^\/@[^/]+\/video\/\d+\/?$/, /^\/tag\/[^/]+\/?$/],
    ['facebook.com', 'facebook', /^\/(?:reel\/\d+|[^/]+\/posts\/[\w-]+)\/?$/, /^\/hashtag\/[^/]+\/?$/],
    ['youtube.com', 'youtube', /^\/shorts\/[\w-]+\/?$/, /^\/hashtag\/[^/]+\/?$/],
    ['x.com', 'twitter', /^\/\w+\/status\/\d+\/?$/, /^\/hashtag\/[^/]+\/?$/],
  ];
  const route = routes.find(
    ([h, , post, tag]) => h === host && (post.test(u.pathname) || tag?.test(u.pathname))
  );
  return route
    ? {
        platform: route[1],
        url: u.origin + u.pathname,
        scope: route[2].test(u.pathname) ? ('post' as const) : ('hashtag' as const),
      }
    : null;
}
export type TagMeasurement = {
  platform: Platform;
  tag: string;
  url: string;
  observed_at: string;
  unit: 'posts' | 'videos' | 'reels';
  count: number;
};
function pageTag(link: NonNullable<ReturnType<typeof socialUrl>>) {
  if (link.scope !== 'hashtag') return null;
  try {
    const tag = decodeURIComponent(new URL(link.url).pathname.split('/').filter(Boolean).pop()!);
    return /^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_]{0,99}$/u.test(tag) ? '#' + tag.normalize('NFC') : null;
  } catch {
    return null;
  }
}
function tagMeasurement(
  link: NonNullable<ReturnType<typeof socialUrl>>,
  data: any,
  at: string
): TagMeasurement | null {
  const tag = pageTag(link);
  if (!tag) return null;
  // Only the tag page's own summary or an immediately adjacent heading/count pair.
  // A number printed on one of the posts below the tag header measures a different thing.
  const lines = String(data.markdown || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 8);
  const summaries = [data.metadata?.ogDescription, data.metadata?.description].filter(
    (entry): entry is string => typeof entry === 'string'
  );
  const lower = tag.toLowerCase();
  for (let i = 0; i < lines.length; i++) {
    if (
      lines[i]
        .replace(/^#{1,6}\s+/, '')
        .normalize('NFC')
        .toLowerCase() === lower &&
      lines[i + 1]
    )
      summaries.push(tag + ' ' + lines[i + 1]);
  }
  // Accept only a metric immediately adjacent to this exact tag in the page header.
  const number = String.raw`([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)\s*(posts?|videos?|reels?|โพสต์|วิดีโอ|คลิป)`;
  const gap = String.raw`[\s·|:–—-]{1,12}`;
  const patterns = [
    new RegExp('^' + tag + gap + number + String.raw`(?=$|[\s.,·|])`, 'iu'),
    new RegExp('^' + number + gap + tag + String.raw`(?![\p{L}\p{M}\p{N}_])`, 'iu'),
  ];
  const counts = new Map<string, { count: number; unit: TagMeasurement['unit'] }>();
  for (const line of summaries) {
    for (const pattern of patterns) {
      const m = pattern.exec(line.normalize('NFC').trim());
      if (!m) continue;
      const unit = /^(?:post|โพสต์)/iu.test(m[2]) ? 'posts' : /^reel/iu.test(m[2]) ? 'reels' : 'videos';
      const count = Number(m[1].replaceAll(',', ''));
      if (Number.isSafeInteger(count)) counts.set(unit + ':' + count, { unit, count });
    }
  }
  if (counts.size !== 1) return null;
  return { platform: link.platform, tag, url: link.url, observed_at: at, ...[...counts.values()][0] };
}
export const exampleScopes = (topic: string) => {
  const base = contextKey(topic);
  return [base, ...platforms.map((p) => base + ':' + p)];
};
function example(raw: any, checked: string, keys: string[]): Example | null {
  const link = socialUrl(String(raw.url || '')),
    content = String(raw.content || raw.description || '').trim(),
    title = String(raw.title || '');
  if (!link || !/[ก-๙]/u.test(content) || !matches(keys, title + ' ' + content)) return null;
  if (
    !/^(th|thailand|ประเทศไทย)$/i.test(raw.country || raw.region || '') &&
    !/(ประเทศไทย|คนไทย|ในไทย|กรุงเทพ|เชียงใหม่|ของไทย|เมืองไทย)/u.test(title + ' ' + content)
  )
    return null;
  let technique = '';
  if (/[?？]|ไหม|ทำไม|หรือเปล่า/u.test(content)) technique = 'เปิดด้วยคำถามที่คนดูตอบจากประสบการณ์ตัวเองได้';
  else if (/ลอง|ขั้นตอน|วิธี/u.test(content)) technique = 'เปิดด้วยสิ่งที่ลองทำ แล้วค่อยบอกวิธี';
  else if (/แต่|แทนที่จะ/u.test(content)) technique = 'วางสองเหตุการณ์ให้เห็นความต่าง';
  else if (content.length >= 12) technique = 'เริ่มจากรายละเอียดเดียวแล้วเล่าให้จบสั้น ๆ';
  if (!technique) return null;
  const metrics: Record<string, number> = {};
  for (const k of ['views', 'likes', 'comments', 'posts']) {
    if (typeof raw[k] === 'number' && Number.isFinite(raw[k]) && raw[k] >= 0) metrics[k] = raw[k];
  }
  // Unambiguous displayed counts only. Do not reinterpret "1.2M" or a search ranking as a post measurement.
  for (const [key, re] of [
    ['views', /(?:^|\s)(\d{1,3}(?:,\d{3})+|\d+)\s*(?:ครั้งที่ดู|วิว|views)(?=\s|$|[.!|])/giu],
    ['posts', /(?:^|\s)(\d{1,3}(?:,\d{3})+|\d+)\s*(?:posts|โพสต์)(?=\s|$|[.!|])/giu],
  ] as const) {
    const values = new Set([...content.matchAll(re)].map((n) => Number(n[1].replaceAll(',', ''))));
    if (values.size === 1 && metrics[key] == null && (key !== 'posts' || link.scope === 'hashtag'))
      metrics[key] = [...values][0];
  }
  return { ...link, checked_at: checked, technique, metrics };
}
async function previousSearch(db: pg.Pool, key: string) {
  return (
    await db.query(
      "SELECT * FROM caption_example_searches WHERE topic_key=$1 AND state='done' ORDER BY checked_at DESC LIMIT 1",
      [key]
    )
  ).rows[0];
}
const maxPages = 3;
export const trendCredits =
  priceRequest('/v2/search', { query: 'ตัวอย่าง' }).maximum +
  maxPages * priceRequest('/v2/scrape', { url: 'https://www.instagram.com/' }).maximum;
export async function captionExamples(db: pg.Pool, topic: string) {
  const keys = words(topic),
    scopes = exampleScopes(topic);
  const [history, recent, observations] = await Promise.all([
    db.query(
      "SELECT topic_key,checked_at,examples,tag_measurements FROM caption_example_searches WHERE topic_key=ANY($1::text[]) AND state='done' AND checked_at>now()-interval '30 days' ORDER BY checked_at DESC LIMIT 180",
      [scopes]
    ),
    db.query(
      'SELECT id,state,problem,checked_at,started_at FROM caption_example_searches WHERE topic_key=ANY($1::text[]) ORDER BY started_at DESC LIMIT 1',
      [scopes]
    ),
    db.query(
      "SELECT evidence,observed_at FROM trend_post_observations WHERE observed_at>now()-interval '14 days' ORDER BY observed_at DESC LIMIT 200"
    ),
  ]);
  const examples: Example[] = [];
  const includedScopes = new Set<string>();
  for (const row of history.rows) {
    if (includedScopes.has(row.topic_key)) continue;
    includedScopes.add(row.topic_key);
    examples.push(...(row.examples || []));
  }
  for (const row of observations.rows) {
    const e = example(row.evidence, new Date(row.observed_at).toISOString(), keys);
    if (e) examples.push(e);
  }
  const newest = new Map<string, Example>();
  for (const e of examples.sort((a, b) => Date.parse(b.checked_at) - Date.parse(a.checked_at))) {
    if (!newest.has(e.url) && Date.now() - Date.parse(e.checked_at) < 30 * 86400000) newest.set(e.url, e);
  }
  return {
    checked_at: history.rows[0]?.checked_at ?? null,
    latest: recent.rows[0] || null,
    examples: [...newest.values()].slice(0, 15),
    measurements: history.rows.flatMap((row) => row.tag_measurements || []) as TagMeasurement[],
  };
}
export async function refreshExamples(
  db: pg.Pool,
  topic: string,
  id: string,
  credits: number,
  channel?: Platform
) {
  if (credits !== trendCredits) throw Error('ต้องอนุมัติงบค้นหาสูงสุด ' + trendCredits + ' เครดิต');
  const topicKey = contextKey(topic) + (channel ? ':' + channel : '');
  const same = (await db.query('SELECT * FROM caption_example_searches WHERE id=$1', [id])).rows[0];
  if (same) {
    if (same.topic_key !== topicKey) throw Error('รหัสคำขอถูกใช้กับหัวข้ออื่นแล้ว');
    return same;
  }
  const cached = await previousSearch(db, topicKey);
  if (cached && Date.now() - new Date(cached.checked_at).getTime() < 86400000)
    return { ...cached, cached: true };
  if (!process.env.FIRECRAWL_API_KEY) throw Error('ยังไม่ได้เชื่อม Firecrawl สร้างแคปชันจากข้อมูลคลิปได้');
  await db.query(
    "UPDATE caption_example_searches SET state='failed',problem='ยังยืนยันผลคำขอเดิมไม่ได้' WHERE topic_key=$1 AND state='running' AND started_at<now()-interval '10 minutes'",
    [topicKey]
  );
  const inserted = await db.query(
    "INSERT INTO caption_example_searches(id,topic_key,state) VALUES($1,$2,'running') ON CONFLICT DO NOTHING RETURNING id",
    [id, topicKey]
  );
  if (!inserted.rowCount)
    return (
      (
        await db.query(
          "SELECT * FROM caption_example_searches WHERE topic_key=$1 AND (id=$2 OR state='running') ORDER BY started_at DESC LIMIT 1",
          [topicKey, id]
        )
      ).rows[0] || (await previousSearch(db, topicKey))
    );
  try {
    const client = new BudgetedFirecrawl(new PgResearchBudget(db, trendCredits), {
      apiKey: process.env.FIRECRAWL_API_KEY,
      baseUrl: (process.env.FIRECRAWL_API_URL || 'https://api.firecrawl.dev').replace(/\/$/, ''),
    });
    const sites = {
      instagram: '(site:instagram.com/explore/tags OR site:instagram.com/popular)',
      facebook: 'site:facebook.com/hashtag',
      tiktok: 'site:tiktok.com/tag',
      twitter: 'site:x.com',
      youtube: 'site:youtube.com/hashtag',
    };
    const query =
      topic.slice(0, 100) +
      (channel
        ? ' hashtag ' + sites[channel]
        : ' ประเทศไทย แคปชัน (site:tiktok.com OR site:instagram.com OR site:facebook.com OR site:x.com OR site:youtube.com/shorts)');
    const result = await client.request(
      id,
      '/v2/search',
      { query, recent: true },
      { mode: 'caption_examples' }
    );
    const checked = new Date(result.collected_at).toISOString(),
      keys = words(topic);
    const items: Example[] = [],
      measurements: TagMeasurement[] = [],
      visited = new Set<string>();
    let failed = 0;
    for (const hit of result.payload?.data?.web || []) {
      const link = socialUrl(String(hit.url || ''));
      if (
        !link ||
        (channel && link.platform !== channel) ||
        visited.has(link.url) ||
        !matches(keys, String(hit.title || '') + ' ' + String(hit.description || ''))
      )
        continue;
      if (visited.size >= maxPages) break;
      visited.add(link.url);
      try {
        let source: any,
          observed = checked;
        if (link.platform === 'twitter') {
          if (link.scope !== 'post') continue;
          const reply = await fetch(
            'https://publish.twitter.com/oembed?omit_script=true&url=' + encodeURIComponent(link.url),
            { redirect: 'error', signal: AbortSignal.timeout(7000) }
          );
          if (!reply.ok) throw Error();
          const embed = await reply.json();
          if (typeof embed.html !== 'string' || !embed.html.includes('/status/' + link.url.split('/').pop()))
            throw Error();
          source = { url: link.url, content: embed.html.replace(/<[^>]+>/g, ' ') };
          observed = new Date().toISOString();
        } else {
          const read = await client.request(
            id,
            '/v2/scrape',
            { url: link.url },
            { mode: 'caption_examples' }
          );
          const data = read.payload?.data,
            u = socialUrl(String(data?.metadata?.sourceURL || data?.metadata?.url || ''));
          if (
            !u ||
            u.platform !== link.platform ||
            (u.url.replace(/\/$/, '') !== link.url.replace(/\/$/, '') &&
              !(pageTag(link) && pageTag(u)?.toLowerCase() === pageTag(link)!.toLowerCase()))
          )
            throw Error();
          const measurement = tagMeasurement(u, data, new Date(read.collected_at).toISOString());
          if (measurement) measurements.push(measurement);
          source = {
            url: link.url,
            content: String(data.markdown).slice(0, 5000),
            title: data.metadata?.title || '',
            country: data.metadata?.country || '',
          };
          observed = new Date(read.collected_at).toISOString();
        }
        const found = example(source, observed, keys);
        if (found) items.push(found);
      } catch {
        failed++;
      }
    }
    if (failed && failed === visited.size)
      throw Error('อ่านโพสต์ต้นทางไม่สำเร็จ เก็บผลที่ตรวจได้ครั้งก่อนไว้');
    await db.query(
      "UPDATE caption_example_searches SET state='done',checked_at=$2,examples=$3,tag_measurements=$4 WHERE id=$1",
      [id, checked, JSON.stringify(items), JSON.stringify(measurements)]
    );
  } catch (e) {
    await db.query("UPDATE caption_example_searches SET state='failed',problem=$2 WHERE id=$1", [
      id,
      e instanceof Error ? e.message.slice(0, 240) : 'ค้นตัวอย่างไม่สำเร็จ',
    ]);
  }
  return (await db.query('SELECT * FROM caption_example_searches WHERE id=$1', [id])).rows[0];
}

export async function channelLearning(
  db: pg.Pool,
  episode: string,
  topic: string,
  audience = 'regular',
  language: CaptionLanguage = 'th'
) {
  const keys = words(topic);
  const approved = (
    await db.query(`SELECT * FROM (
    SELECT a.episode_id,a.platform,a.caption,a.audience,e.topic,a.saved_at AS at FROM caption_approvals a JOIN episodes e ON e.id=a.episode_id WHERE a.approved
    UNION ALL SELECT l.episode_id,l.service,l.caption,NULL,e.topic,COALESCE(l.sent_at,l.created_at) FROM publish_log l JOIN episodes e ON e.id=l.episode_id
      WHERE l.status='sent' AND l.post_status='sent' AND (l.mode<>'external' OR lower(COALESCE(l.channel_name,'')) LIKE '%neewhatif%')) q WHERE trim(caption)<>'' ORDER BY at DESC NULLS LAST LIMIT 300`)
  ).rows;
  const usable = approved.filter(
    (a) =>
      a.episode_id !== episode &&
      platforms.includes(a.platform) &&
      usesCaptionLanguage(a.caption, language) &&
      !/^\s*(?:รู้(?:หรือไม่|ไหม|มั้ย)|เคยสงสัย|สงสัย(?:ไหม|มั้ย)|did you know\b|(?:have you )?ever wonder)/iu.test(
        a.caption
      )
  );
  const samples = Object.fromEntries(
    platforms.map((p) => {
      const score = (a: any) =>
        (a.platform === p ? 100 : 0) +
        (a.audience === audience ? 10 : 0) +
        Math.min(8, matches(keys, a.topic));
      const choices = [...usable].sort((a, b) => score(b) - score(a));
      const seen = new Set<string>();
      return [
        p,
        choices
          .filter((a) => !seen.has(a.caption) && !!seen.add(a.caption))
          .slice(0, 3)
          .map((a) => ({ text: a.caption.slice(0, 500), audience: a.audience, platform: a.platform })),
      ];
    })
  );
  const rows = (
    await db.query(`SELECT l.episode_id,l.service AS platform,e.topic,l.sent_at,s.metrics,COALESCE(s.metrics_updated_at,s.captured_at) AS observed
    FROM metric_snapshots s JOIN publish_log l ON l.id=s.publish_log_id JOIN episodes e ON e.id=l.episode_id
    WHERE l.post_status='sent' AND l.sent_at IS NOT NULL AND s.captured_at>now()-interval '90 days' ORDER BY s.captured_at DESC LIMIT 500`)
  ).rows;
  const comparable = rows
    .map((r) => ({ ...r, age: (+new Date(r.observed) - +new Date(r.sent_at)) / 3600000 }))
    .filter((r) => r.age >= 0 && matches(keys, r.topic) > 0);
  const experiments: Partial<Record<Platform, unknown>> = {};
  for (const p of platforms) {
    const group = comparable.filter((r) => r.platform === p);
    for (const a of group) {
      const b = group.find(
        (b) =>
          b.episode_id !== a.episode_id &&
          matches(words(a.topic), b.topic) > 0 &&
          Math.abs(a.age - b.age) <= Math.max(2, Math.min(12, a.age * 0.15)) &&
          Object.keys(a.metrics).some(
            (k) =>
              ['reach', 'impressions', 'shares', 'saves', 'views', 'searchViews'].includes(k) &&
              Number.isFinite(a.metrics[k]) &&
              Number.isFinite(b.metrics[k])
          )
      );
      if (!b) continue;
      const metric = ['shares', 'saves', 'reach', 'impressions', 'searchViews', 'views'].find(
        (k) => Number.isFinite(a.metrics[k]) && Number.isFinite(b.metrics[k])
      )!;
      experiments[p] = {
        metric,
        posts: [a, b].map((x) => ({
          topic: x.topic,
          age_hours: Math.round(x.age),
          value: x.metrics[metric],
        })),
        suggestion: 'รอบหน้าลองเปลี่ยนเฉพาะประโยคเปิด แล้วเทียบอีกครั้งเมื่อโพสต์มีอายุใกล้กัน',
      };
      break;
    }
  }
  return { samples, experiments };
}
