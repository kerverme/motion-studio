import { randomUUID } from 'node:crypto';
import { parse } from 'node-html-parser';
import type pg from 'pg';
import { words, type TagMeasurement } from './caption-context.js';
import { platforms, type Platform } from './caption-rules.js';

const hour = 3600000;
export const charts = {
  tiktok: {
    url: 'https://endless.app/radar/tiktok/thailand',
    name: 'Endless · TikTok Thailand',
    ttl: 72 * hour,
  },
  youtube: {
    url: 'https://shortstrends.com/youtube/shorts/thailand/',
    name: 'ShortsTrends · YouTube Thailand',
    ttl: 48 * hour,
  },
  twitter: { url: 'https://twittrend.jp/place/23424960/', name: 'Twittrend · X Thailand', ttl: 24 * hour },
} as const;
type Chart = keyof typeof charts;
const feeds = Object.keys(charts) as Chart[];
export type TagEvidence = {
  platform: Platform;
  tag: string;
  source_url: string;
  observed_at: string;
} & (
  | { signal: 'chart_rank'; rank: number }
  | { signal: 'chart_posts'; posts: number; examples?: string[] }
  | { signal: 'usage_growth'; unit: TagMeasurement['unit']; before: number; after: number; since: string }
);
const validTag = /^#[\p{L}\p{N}_][\p{L}\p{M}\p{N}_]{1,99}$/u;
const generic =
  /^#(?:fyp|foryou(page)?|reels?|viral|trending|tiktok|shorts|youtubeshorts|ไวรัล|ฟีด|ขึ้นฟีด|กระแส)$/iu;
function usable(tag: string) {
  return validTag.test(tag) && !generic.test(tag) && !/^#\p{Script=Thai}{1,2}$/u.test(tag);
}
function fresh(iso: string, now: number, ttl: number) {
  const age = now - Date.parse(iso);
  return age >= 0 && age <= ttl;
}
export function currentTag(e: TagEvidence, now = Date.now()) {
  return fresh(
    e.observed_at,
    now,
    e.signal !== 'chart_rank' ? 48 * hour : charts[e.platform as Chart]?.ttl || 0
  );
}
// Use the date printed by the tracker. An HTTP fetch time is not a date of observation.
export function parseChart(platform: Chart, html: string, now = Date.now()) {
  const dom = parse(html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ''), { lowerCaseTagName: true });
  const source = charts[platform],
    entries: TagEvidence[] = [];
  let rowsSeen = 0;
  let observed = dom.querySelector('time[datetime]')?.getAttribute('datetime') || '';
  if (platform === 'twitter') {
    const card = dom.querySelector('[id="1hour"]');
    const clock = card?.querySelector('.card-header')?.text.match(/(\d{1,2})月(\d{1,2})日\s*(\d{1,2})時/);
    if (!clock) throw Error('ไม่พบเวลาของอันดับ X');
    const jstYear = new Date(now + 9 * hour).getUTCFullYear();
    let at = Date.UTC(jstYear, +clock[1] - 1, +clock[2], +clock[3] - 9);
    if (at > now) at = Date.UTC(jstYear - 1, +clock[1] - 1, +clock[2], +clock[3] - 9);
    observed = new Date(at).toISOString();
    for (const row of card!.querySelectorAll('p.trend')) {
      rowsSeen++;
      const link = row.querySelector('a'),
        tag = link?.text.trim().normalize('NFC') || '';
      const rank = Number(row.querySelector('span')?.text.match(/^(\d+)\.$/)?.[1]);
      if (!usable(tag) || !Number.isSafeInteger(rank) || rank < 1) continue;
      try {
        const u = new URL(link!.getAttribute('href')!);
        if (
          !['https://twitter.com', 'https://x.com'].includes(u.origin) ||
          u.pathname !== '/search' ||
          u.searchParams.get('q')?.normalize('NFC') !== tag
        )
          continue;
      } catch {
        continue;
      }
      entries.push({
        platform,
        tag,
        source_url: source.url + '#1hour',
        observed_at: observed,
        signal: 'chart_rank',
        rank,
      });
    }
  } else if (platform === 'tiktok') {
    const section = dom.querySelector('section[aria-labelledby="tiktok-hashtags-heading"]');
    if (
      !section?.querySelector('h2')?.text.includes('Trending hashtags this week') ||
      !section.querySelector('p')?.text.includes('Thailand')
    )
      throw Error('รูปแบบอันดับ TikTok เปลี่ยน');
    for (const row of section.querySelectorAll('li[id^="hashtag-"]')) {
      rowsSeen++;
      const rank = Number(row.id.match(/^hashtag-(\d+)$/)?.[1]);
      const link = row.querySelector('a[href^="https://www.tiktok.com/tag/"]'),
        tag = link?.text.trim().normalize('NFC') || '';
      if (!usable(tag) || !Number.isSafeInteger(rank) || rank < 1) continue;
      try {
        if (
          '#' +
            decodeURIComponent(new URL(link!.getAttribute('href')!).pathname.slice(5)).normalize('NFC') !==
          tag
        )
          continue;
      } catch {
        continue;
      }
      entries.push({
        platform,
        tag,
        source_url: source.url + '#' + row.id,
        observed_at: observed,
        signal: 'chart_rank',
        rank,
      });
    }
    // The same tracker publishes the actual video captions from its daily Thai chart.
    const daily = dom.querySelector('section[aria-labelledby="tiktok-videos-heading"]');
    if (
      daily?.querySelector('h2')?.text.includes('Most viewed in the last 24 hours') &&
      daily.querySelector('p')?.text.includes('Thailand')
    ) {
      const uses = new Map<string, { tag: string; creators: Map<string, string> }>();
      for (const row of daily.querySelectorAll('li[id^="video-"]')) {
        const link = row.querySelector('a[href^="https://www.tiktok.com/@"]'),
          url = link?.getAttribute('href') || '';
        const owner = /^https:\/\/www\.tiktok\.com\/@([\w.-]+)\/video\/\d+\/?$/.exec(url)?.[1];
        if (!owner || !link) continue;
        for (const tag of link.text.normalize('NFC').match(/#[\p{L}\p{M}\p{N}_]+/gu) || []) {
          if (!usable(tag)) continue;
          const key = tag.toLowerCase();
          if (!uses.has(key)) uses.set(key, { tag, creators: new Map() });
          uses.get(key)!.creators.set(owner.toLowerCase(), url);
        }
      }
      for (const { tag, creators } of uses.values()) {
        if (creators.size >= 2)
          entries.push({
            platform,
            tag,
            observed_at: observed,
            source_url: source.url + '#tiktok-videos-heading',
            signal: 'chart_posts',
            posts: creators.size,
            examples: [...creators.values()].slice(0, 3),
          });
      }
    }
  } else {
    const section = dom.querySelectorAll('h2').find((h) => h.text.trim() === 'Popular Hashtags')?.parentNode;
    if (
      !section ||
      !dom.querySelector('h1')?.text.includes('Thailand') ||
      !dom.querySelector('.win-pill')?.text.includes('24 hours')
    )
      throw Error('รูปแบบรายการ Shorts เปลี่ยน');
    for (const row of section.querySelectorAll('ul.tag-cloud li')) {
      rowsSeen++;
      const tag =
          row.childNodes
            .find((n) => n.nodeType === 3)
            ?.text.trim()
            .normalize('NFC') || '',
        posts = Number(row.querySelector('span')?.text);
      if (usable(tag) && Number.isSafeInteger(posts) && posts >= 2)
        entries.push({
          platform,
          tag,
          source_url: source.url,
          observed_at: observed,
          signal: 'chart_posts',
          posts,
        });
    }
  }
  if (!fresh(observed, now, source.ttl)) throw Error('เวลาอ้างอิงของรายการไม่อยู่ในช่วงล่าสุด');
  if (!rowsSeen) throw Error('ยังยืนยันรายการแฮชแท็กจากต้นทางไม่ได้');
  return { entries, observed };
}
async function chartHtml(url: string) {
  const r = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(6500),
    headers: { accept: 'text/html' },
  });
  if (!r.ok || !r.body) throw Error('อ่านรายการไม่ได้ (HTTP ' + r.status + ')');
  const reader = r.body.getReader(),
    parts: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 2400000) {
      await reader.cancel();
      throw Error('ต้นทางส่งรายการใหญ่เกินกำหนด');
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString('utf8');
}
async function updateChart(db: pg.Pool, p: Chart) {
  const lease = randomUUID();
  const claim = await db.query(
    "INSERT INTO caption_hashtag_charts AS c(platform,attempted_at,lease,next_check_at) VALUES($1,now(),$2,now()+interval '30 seconds') ON CONFLICT(platform) DO UPDATE SET lease=EXCLUDED.lease,attempted_at=now(),next_check_at=EXCLUDED.next_check_at WHERE c.next_check_at<=now() RETURNING lease",
    [p, lease]
  );
  if (!claim.rowCount) return;
  try {
    const { entries, observed } = parseChart(p, await chartHtml(charts[p].url));
    await db.query(
      "UPDATE caption_hashtag_charts SET entries=$3::jsonb,observed_at=$4,next_check_at=now()+interval '1 hour',problem=NULL WHERE platform=$1 AND lease=$2",
      [p, lease, JSON.stringify(entries), observed]
    );
  } catch (e) {
    await db.query(
      "UPDATE caption_hashtag_charts SET next_check_at=now()+interval '15 minutes',problem=$3 WHERE platform=$1 AND lease=$2",
      [p, lease, e instanceof Error ? e.message.slice(0, 140) : 'อ่านรายการไม่ได้']
    );
  }
}
const updates = new WeakMap<pg.Pool, Promise<void>>();
async function updateCharts(db: pg.Pool) {
  let work = updates.get(db);
  if (!work) {
    work = Promise.all(feeds.map((p) => updateChart(db, p)))
      .then(() => undefined)
      .finally(() => updates.delete(db));
    updates.set(db, work);
  }
  await work;
}
export function usageGrowth(measures: TagMeasurement[], now = Date.now()) {
  const groups = new Map<string, TagMeasurement[]>();
  for (const m of measures) {
    if (
      !usable(m.tag) ||
      !Number.isSafeInteger(m.count) ||
      m.count < 0 ||
      !fresh(m.observed_at, now, 9 * 24 * hour)
    )
      continue;
    const key = [m.platform, m.tag.toLowerCase(), m.unit].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(m);
  }
  const evidence: TagEvidence[] = [];
  for (const group of groups.values()) {
    group.sort((a, b) => Date.parse(b.observed_at) - Date.parse(a.observed_at));
    const end = group[0];
    if (!fresh(end.observed_at, now, 48 * hour)) continue;
    const earlier = group.find((m) => {
      const hours = (Date.parse(end.observed_at) - Date.parse(m.observed_at)) / hour;
      return hours >= 6 && hours <= 168;
    });
    if (!earlier) continue;
    const days = (Date.parse(end.observed_at) - Date.parse(earlier.observed_at)) / (24 * hour);
    if (end.count - earlier.count < Math.max(20, earlier.count * 0.1 * days)) continue;
    evidence.push({
      platform: end.platform,
      tag: end.tag,
      source_url: end.url,
      observed_at: end.observed_at,
      signal: 'usage_growth',
      unit: end.unit,
      before: earlier.count,
      after: end.count,
      since: earlier.observed_at,
    });
  }
  return evidence;
}
// Aliases only match a verified tag to clip facts. They never supply new tags.
const aliases = [
  ['dog', 'dogs', 'doggy', 'doggies', 'สุนัข', 'หมา', 'น้องหมา'],
  ['cat', 'cats', 'แมว', 'น้องแมว'],
  ['dance', 'dances', 'dancing', 'เต้น', 'เต้นรำ'],
  ['games', 'gaming', 'game', 'เกม', 'เกมส์'],
  ['comedy', 'ตลก'],
  ['cooking', 'ทำอาหาร'],
  ['roblox', 'โรบล็อกซ์', 'โรบล็อก', 'โรบลอกซ์'],
];
const roots = new Map(aliases.flatMap((g) => g.map((x) => [x, g[0]] as const)));
const clean = (s: string) => s.normalize('NFKC').toLowerCase();
function topicWords(s: string) {
  return words(
    s
      .replaceAll('น้องหมา', 'หมา')
      .replaceAll('น้องแมว', 'แมว')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replaceAll('_', ' ')
  ).map((w) => roots.get(w) || w);
}
export function relevantTags(
  entries: TagEvidence[],
  facts: {
    title?: string;
    topic?: string;
    narration?: string;
    subtitles?: string;
    imported_caption?: string;
    confirmed_product?: { name?: string };
  },
  now = Date.now()
) {
  const corpus = [
    facts.title,
    facts.topic,
    facts.confirmed_product?.name,
    facts.narration?.slice(0, 3000),
    facts.subtitles?.slice(0, 1200),
    facts.imported_caption?.slice(0, 500),
  ]
    .filter((s): s is string => typeof s === 'string')
    .join(' ')
    .replace(/https?:\/\/\S+|[#＃@][\p{L}\p{M}\p{N}_]+/gu, ' ');
  const tokens = new Set(topicWords(corpus));
  // Keep word boundaries for plain single words (e.g. "art" must not match "party").
  const result = Object.fromEntries(platforms.map((p) => [p, []])) as unknown as Record<
    Platform,
    TagEvidence[]
  >;
  for (const e of entries) {
    const tag = e.tag.slice(1),
      parts = topicWords(tag);
    if (!currentTag(e, now) || !usable(e.tag) || !parts.length || !parts.every((w) => tokens.has(w)))
      continue;
    const dest = result[e.platform];
    if (dest.length < 12 && !dest.some((t) => clean(t.tag) === clean(e.tag))) dest.push(e);
  }
  return result;
}
export async function hashtagsForClip(
  db: pg.Pool,
  facts: Parameters<typeof relevantTags>[1],
  measures: TagMeasurement[]
) {
  await updateCharts(db);
  const rows = (
    await db.query(
      'SELECT platform,observed_at,entries,problem FROM caption_hashtag_charts ORDER BY platform'
    )
  ).rows;
  const entries: TagEvidence[] = rows.flatMap((row) => row.entries);
  return {
    hashtags: relevantTags([...entries, ...usageGrowth(measures)], facts),
    hashtag_sources: Object.fromEntries(
      rows.map((r) => [
        r.platform,
        {
          name: charts[r.platform as Chart].name,
          url: charts[r.platform as Chart].url,
          observed_at: r.observed_at,
          problem: r.problem,
        },
      ])
    ),
  };
}
