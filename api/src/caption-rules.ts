import type pg from 'pg';
import { readFileSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';

export const platforms = ['instagram', 'facebook', 'tiktok', 'twitter', 'youtube'] as const;
export type Platform = (typeof platforms)[number];
export const captionLanguages = ['th', 'en'] as const;
export type CaptionLanguage = (typeof captionLanguages)[number];
export type Rules = {
  studio: { limit: number; minTags: number; maxTags: number; style: string };
  official: {
    length: number | null;
    tagCap: number | null;
    unit: 'codepoints' | 'weighted' | 'utf16';
    advice: string[];
  };
  reviewed_guidance?: string;
};
type Review = { signature: string; rules: Rules; excerpts: string[]; effective: string | null };
export type Version = {
  platform: Platform;
  version: number;
  rules: Rules;
  sources: string[];
  effective_at: string | null;
  change_note: string;
  checked_at: string | null;
  attempted_at: string | null;
  problem: string | null;
  source_signature: string | null;
  review: Review | null;
};
type Profile = Rules & {
  sources: string[];
  effective: string | null;
  verified_at: string;
  signature: string;
};
const file = (name: string) => readFileSync(new URL('../config/captions/' + name, import.meta.url), 'utf8');
export const voiceGuide = file('SKILL.md');
const profiles = Object.fromEntries(platforms.map((p) => [p, JSON.parse(file(p + '.json'))])) as Record<
  Platform,
  Profile
>;
const twitterText = createRequire(import.meta.url)('twitter-text') as {
  parseTweet(text: string): { weightedLength: number };
};
export function lengthOf(text: string, r: Rules) {
  switch (r.official.unit) {
    case 'weighted':
      return twitterText.parseTweet(text).weightedLength;
    case 'utf16':
      return text.length;
    default:
      return Array.from(text).length;
  }
}
export const limitOf = (r: Rules) => Math.min(r.studio.limit, r.official.length ?? Infinity);
const token = /^#[\p{L}\p{N}_][\p{L}\p{M}\p{N}_]*$/u;
export function tagsIn(text: string) {
  return [...text.matchAll(/(?:^|[^\p{L}\p{M}\p{N}_/#])#([\p{L}\p{N}_][\p{L}\p{M}\p{N}_]*)/gu)].map(
    (m) => '#' + m[1]
  );
}
function distinct(tags: string[]) {
  return new Set(tags.map((t) => t.normalize('NFC').toLowerCase())).size === tags.length;
}
export function checkCaption(text: string, r: Rules) {
  const tags = tagsIn(text),
    length = lengthOf(text, r),
    limit = limitOf(r);
  const error = !text.trim()
    ? 'กรอกแคปชันก่อนบันทึก'
    : /(?:^|\s)#(?:\s|$|#)/u.test(text)
      ? 'พบแฮชแท็กว่าง'
      : /#[\p{L}\p{M}\p{N}_]+#/u.test(text)
        ? 'เว้นวรรคระหว่างแท็ก'
        : !distinct(tags)
          ? 'พบแฮชแท็กซ้ำ'
          : r.official.tagCap != null && tags.length > r.official.tagCap
            ? `จำนวนแท็กเกินข้อกำหนดของช่อง (มี ${tags.length} แท็ก ช่องนี้ใช้ได้ไม่เกิน ${r.official.tagCap})`
            : length > limit
              ? 'ข้อความรวมแท็กยาวเกิน ' + limit + ' หน่วย'
              : null;
  return { length, limit, tags, error };
}
// Inspect the prose independently of links, account names and hashtags, which may use either script.
export function usesCaptionLanguage(text: string, language: CaptionLanguage): boolean {
  const prose = text.replace(/https?:\/\/\S+|[#@][\p{L}\p{M}\p{N}_]+/gu, '');
  const thaiLetters = prose.match(/[ก-ฮ]/gu)?.length ?? 0;
  if (language === 'th') return thaiLetters > 0;
  const latinWords = prose.match(/\p{Script=Latin}+/gu) ?? [];
  if (!thaiLetters) return latinWords.length > 0;
  // A proper name can stay in its original script inside an otherwise conversational sentence.
  return latinWords.length >= 2 && latinWords.join('').length > thaiLetters;
}
export class CaptionLanguageError extends Error {}
export function filterGeneratedTags(text: string, allowed: readonly string[]) {
  const allowedTags = new Set(allowed);
  return text
    .replace(/https?:\/\/\S+|[#＃][\p{L}\p{M}\p{N}_]+/gu, (t) =>
      /^https?:/.test(t) || allowedTags.has(t) ? t : ''
    )
    .replace(/[ \t]+$/gm, '')
    .trim();
}

export function assemble(
  value: unknown,
  rule: Rules,
  p: Platform,
  language: CaptionLanguage = 'th',
  allowed?: readonly string[]
) {
  const v = value as { text?: unknown; hashtags?: unknown };
  if (
    !v ||
    typeof v.text !== 'string' ||
    (allowed === undefined && /(?:^|\s)#/u.test(v.text)) ||
    !Array.isArray(v.hashtags) ||
    !v.hashtags.every((t) => typeof t === 'string' && (allowed !== undefined || token.test(t))) ||
    (allowed === undefined &&
      (!distinct(v.hashtags) || (p === 'tiktok' && v.hashtags.some((t) => /^#(?:fyp|ไวรัล)$/iu.test(t)))))
  )
    throw Error('รูปแบบข้อความหรือแฮชแท็กไม่ถูกต้อง');
  const prose = allowed === undefined ? v.text.trim() : filterGeneratedTags(v.text, []);
  if (!usesCaptionLanguage(prose, language)) {
    const label = language === 'en' ? 'ภาษาอังกฤษ' : 'ภาษาไทย';
    throw new CaptionLanguageError('คำตอบจาก OpenAI ไม่ตรงกับภาษาที่เลือก (' + label + ') ร่างเดิมยังอยู่');
  }
  const max = Math.min(rule.studio.maxTags, rule.official.tagCap ?? Infinity);
  const tags =
    allowed === undefined
      ? v.hashtags
      : [
          ...new Set(
            v.hashtags
              .map((t) =>
                allowed.find((a) => a.normalize('NFC').toLowerCase() === t.normalize('NFC').toLowerCase())
              )
              .filter((a): a is string => !!a)
          ),
        ].slice(0, max);
  if (allowed === undefined && (tags.length < Math.min(rule.studio.minTags, max) || tags.length > max))
    throw Error('จำนวนแฮชแท็กไม่ตรงกฎของช่อง');
  const result =
    prose + (tags.length ? (p === 'youtube' || p === 'twitter' ? ' ' : '\n\n') + tags.join(' ') : '');
  const checked = checkCaption(result, rule);
  if (checked.error || checked.tags.length !== tags.length) throw Error(checked.error || 'ตรวจแฮชแท็กไม่ได้');
  return result;
}

const seeds = platforms.map((p) => {
  const { sources, effective, verified_at, signature, ...rules } = profiles[p];
  return { platform: p, rules, sources, effective, verified_at, signature };
});
export async function readRules(db: pg.Pool): Promise<Record<Platform, Version>> {
  const select = `SELECT v.*,h.checked_at,h.attempted_at,h.problem,h.source_signature,h.review FROM caption_rule_heads h
    JOIN caption_rule_versions v USING(platform,version) ORDER BY platform`;
  let rows = (await db.query(select)).rows;
  if (rows.length !== platforms.length) {
    await db.query(
      `INSERT INTO caption_rule_versions(platform,version,rules,sources,effective_at,change_note)
      SELECT platform,1,rules,sources,effective,'คู่มือเริ่มต้นของ Studio ตรวจแหล่งทางการ 30 พ.ย. 2569'
      FROM jsonb_to_recordset($1) AS t(platform text,rules jsonb,sources jsonb,effective date) ON CONFLICT DO NOTHING`,
      [JSON.stringify(seeds)]
    );
    await db.query(
      `INSERT INTO caption_rule_heads(platform,version,checked_at,source_signature) SELECT platform,1,verified_at,signature FROM jsonb_to_recordset($1) AS t(platform text,verified_at timestamptz,signature text) ON CONFLICT DO NOTHING`,
      [JSON.stringify(seeds)]
    );
    rows = (await db.query(select)).rows;
  }
  return Object.fromEntries(rows.map((row) => [row.platform, row])) as Record<Platform, Version>;
}

// Fixed official URLs only. Never execute, forward to an LLM, or store an entire web page as a rule.
function officialText(raw: string) {
  const descriptions = [
    ...raw.matchAll(
      /<meta\b[^>]*?(?:name|property)=["'](?:description|og:description)["'][^>]*?content=["']([^"']{1,1000})["']/gi
    ),
  ].map((m) => m[1]);
  return (
    raw.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ') +
    ' ' +
    descriptions.join(' ')
  )
    .replace(/&(?:nbsp|amp|quot|#39);/g, ' ')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ');
}
async function publicText(url: string, request: typeof fetch) {
  const origin = new URL(url).origin,
    signal = AbortSignal.timeout(12000);
  const options = { headers: { 'accept-language': 'en-US,en;q=0.8' }, redirect: 'manual' as const, signal };
  let r = await request(url, options);
  for (let i = 0; i < 3 && [301, 302, 303, 307, 308].includes(r.status); i++) {
    const location = r.headers.get('location');
    if (!location) break;
    const target = new URL(location, url);
    if (target.origin !== origin || target.username || target.password)
      throw Error('แหล่งทางการเปลี่ยนไปคนละเว็บไซต์');
    await r.body?.cancel();
    url = target.href;
    r = await request(url, options);
  }
  if (!r.ok || !r.body) throw Error('แหล่งทางการตอบ HTTP ' + r.status);
  const reader = r.body.getReader(),
    parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > 3_000_000) throw Error('เอกสารใหญ่เกินขอบเขตตรวจ');
      parts.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return officialText(Buffer.concat(parts).toString('utf8'));
}
function numberFrom(text: string, re: RegExp) {
  const found = new Set([...text.matchAll(re)].map((m) => Number(m[1])));
  if (found.size !== 1)
    throw Error(found.size ? 'ข้อมูลตัวเลขในแหล่งทางการขัดกัน' : 'ไม่พบข้อกำหนดที่ยืนยันได้ในแหล่งทางการ');
  const n = [...found][0];
  if (!Number.isInteger(n) || n < 1 || n > 10000) throw Error('ค่าที่พบอยู่นอกขอบเขตตรวจ');
  return n;
}
function requireEvidence(ok: boolean) {
  if (!ok) throw Error('เข้าถึงเอกสารส่วนที่ยืนยันกฎไม่ได้');
}
// Detect substantive wording outside the numeric adapters. Web excerpts stay in the owner's review screen.
function policySections(pages: string[]) {
  const excerpts = [
    ...new Set(
      pages.flatMap((page) =>
        [
          ...page.matchAll(
            /[^.!?]{0,90}(?:must not|must |should |recommend |do not |up to \d+|more than \d+|maximum length|no spaces|not allowed)[^.!?]{0,100}/gi
          ),
        ]
          .map((m) => m[0].trim())
          .filter((t) => /hashtags?|caption|characters|title|UTF-16/i.test(t))
      )
    ),
  ].sort();
  const signature = createHash('sha256')
    .update(
      excerpts
        .map((t) => t.toLowerCase().replace(/\d+/g, 'N'))
        .sort()
        .join('\n')
    )
    .digest('hex');
  const dates = [
    ...new Set(
      excerpts.flatMap((t) =>
        [...t.matchAll(/effective(?: from| on)? (\d{4}-\d{2}-\d{2})/gi)].map((m) => m[1])
      )
    ),
  ];
  if (dates.length > 1) throw Error('ข้อมูลวันที่มีผลขัดกัน');
  return { signature, excerpts: excerpts.slice(0, 8), effective: dates[0] || null };
}
function derive(p: Platform, old: Rules, pages: string[]): Rules {
  const next = structuredClone(old),
    f = next.official,
    [a, b] = pages;
  if (p === 'instagram') {
    f.tagCap = numberFrom(a, /up to (\d+) hashtags in a reel or post/gi);
    // The help page may serve a login shell. It cannot contradict the creator announcement silently.
    if (/(?:more than|up to|maximum of) \d+ (?:hash)?tags/i.test(b)) {
      const help = numberFrom(b, /(?:more than|up to|maximum of) (\d+) (?:hash)?tags/gi);
      if (help !== f.tagCap) throw Error('ข้อมูลเพดานแท็กจากแหล่งทางการสองแห่งขัดกัน');
    } else requireEvidence(/add hashtags to your photos and videos on Instagram/i.test(b));
    f.advice = /fewer.{0,35}(targeted|relevant) hashtags/i.test(a) ? ['เลือกแท็กเฉพาะที่เกี่ยวกับตอน'] : [];
  } else if (p === 'facebook') {
    requireEvidence(
      /(?:make hashtags in Facebook posts and find posts by topic|hashtags turn topics and phrases into clickable links)/i.test(
        a
      )
    );
    f.advice = ['ใช้แท็กบอกหัวข้อของโพสต์'];
  } else if (p === 'tiktok') {
    f.length = numberFrom(a, /maximum length is (\d+) in UTF-16 runes/gi);
    requireEvidence(/(?:deliminated|delimited|separated) by spaces or new lines/i.test(a));
  } else if (p === 'twitter') {
    f.length = numberFrom(a, /posts on X can contain up to (\d+) characters/gi);
    requireEvidence(/count as 23 characters/i.test(a) && /emoji/i.test(a) && /weight/i.test(a));
  } else {
    f.length = numberFrom(a, /title\s*\(max (\d+) characters/gi);
    f.tagCap = numberFrom(b, /more than (\d+) hashtags.{0,55}ignore/gi);
    requireEvidence(/no spaces/i.test(b));
  }
  const n = Math.min(next.studio.minTags, f.tagCap ?? Infinity);
  assemble({ text: 'แมว', hashtags: ['#แมว', '#ไทย', '#บ้าน', '#สัตว์'].slice(0, n) }, next, p);
  return next;
}
export function monthlySlot(now = new Date()) {
  const local = new Date(+now + 7 * 3600_000);
  if (local.getUTCDate() === 1 && local.getUTCHours() < 9) local.setUTCDate(0);
  return 'month:' + local.toISOString().slice(0, 7);
}
export async function reviewRules(db: pg.Pool, runKey: string, request: typeof fetch = fetch) {
  const initial = await readRules(db);
  await Promise.all(
    platforms.map(async (p) => {
      const lease = randomUUID();
      const claim = await db.query(
        `INSERT INTO caption_rule_checks(run_key,platform,lease) VALUES($1,$2,$3)
      ON CONFLICT(run_key,platform) DO UPDATE SET lease=EXCLUDED.lease,started_at=now()
      WHERE caption_rule_checks.finished_at IS NULL AND caption_rule_checks.started_at<now()-interval '2 minutes' RETURNING lease`,
        [runKey, p, lease]
      );
      if (!claim.rowCount) return;
      const before = initial[p];
      let candidate: Rules | undefined,
        problem: string | null = null,
        sections: ReturnType<typeof policySections> | undefined,
        review: Review | null = null;
      try {
        const urls = profiles[p].sources;
        const pages = await Promise.all(urls.map((u) => publicText(u, request)));
        candidate = derive(p, before.rules, pages);
        sections = policySections(pages);
        if (before.source_signature && before.source_signature !== sections.signature) {
          review = { ...sections, rules: candidate };
          problem = 'ถ้อยคำในข้อกำหนดเปลี่ยน กรุณาตรวจเอกสารและยืนยันแนวทาง';
        }
        if (sections.effective && sections.effective > new Date().toISOString().slice(0, 10)) {
          review = { ...sections, rules: candidate };
          problem = 'ประกาศนี้ยังไม่ถึงวันที่มีผล';
        }
      } catch (e) {
        problem =
          e instanceof Error &&
          /^(แหล่ง|เอกสาร|ข้อมูล|ไม่พบ|ค่า|เข้าถึง|จำนวน|รูปแบบ|ข้อความ)/.test(e.message)
            ? e.message
            : 'ติดต่อแหล่งทางการไม่สำเร็จ';
      }
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const own = await client.query(
          'SELECT lease FROM caption_rule_checks WHERE run_key=$1 AND platform=$2 AND lease=$3 FOR UPDATE',
          [runKey, p, lease]
        );
        if (!own.rowCount) {
          await client.query('ROLLBACK');
          return;
        }
        const head = (
          await client.query(
            'SELECT version,attempted_at FROM caption_rule_heads WHERE platform=$1 FOR UPDATE',
            [p]
          )
        ).rows[0];
        let outcome = 'unchanged',
          version = head.version;
        if (version !== before.version || String(head.attempted_at) !== String(before.attempted_at)) {
          outcome = 'superseded';
        } else {
          if (problem) outcome = 'unverified';
          else if (JSON.stringify(candidate) !== JSON.stringify(before.rules)) {
            outcome = 'changed';
            version++;
            const from = before.rules.official,
              to = candidate!.official;
            const changes = [
              from.length !== to.length ? 'ความยาว ' + from.length + ' → ' + to.length : '',
              from.tagCap !== to.tagCap ? 'เพดานแท็ก ' + from.tagCap + ' → ' + to.tagCap : '',
              JSON.stringify(from.advice) !== JSON.stringify(to.advice)
                ? 'คำแนะนำ ' + (to.advice.join(' · ') || 'ยกเลิกคำแนะนำเดิม')
                : '',
            ].filter(Boolean);
            await client.query(
              'INSERT INTO caption_rule_versions(platform,version,rules,sources,change_note,effective_at) VALUES($1,$2,$3,$4,$5,$6)',
              [
                p,
                version,
                JSON.stringify(candidate),
                JSON.stringify(profiles[p].sources),
                changes.join(' · '),
                sections?.effective,
              ]
            );
          }
          await client.query(
            `UPDATE caption_rule_heads SET version=$2,attempted_at=now(),checked_at=CASE WHEN $3::text IS NULL THEN now() ELSE checked_at END,
          source_signature=CASE WHEN $3::text IS NULL THEN $4 ELSE source_signature END,problem=$3,review=$5 WHERE platform=$1`,
            [p, version, problem, sections?.signature, review ? JSON.stringify(review) : null]
          );
        }
        await client.query(
          'UPDATE caption_rule_checks SET finished_at=now(),outcome=$3 WHERE run_key=$1 AND platform=$2',
          [runKey, p, outcome]
        );
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    })
  );
  return readRules(db);
}

export async function confirmRuleReview(db: pg.Pool, p: Platform, signature: string, guidance: string) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const head = (await client.query('SELECT * FROM caption_rule_heads WHERE platform=$1 FOR UPDATE', [p]))
      .rows[0];
    const review: Review | null = head?.review;
    if (!review || signature !== review.signature) throw Error('ผลตรวจเปลี่ยนแล้ว กรุณาเปิดรายละเอียดล่าสุด');
    if (review.effective && review.effective > new Date().toISOString().slice(0, 10))
      throw Error('ยังไม่ถึงวันที่ประกาศมีผล');
    const prior = (
      await client.query('SELECT * FROM caption_rule_versions WHERE platform=$1 AND version=$2', [
        p,
        head.version,
      ])
    ).rows[0];
    const rules = review.rules;
    if (guidance.trim()) rules.reviewed_guidance = guidance.trim();
    const n = Math.min(rules.studio.minTags, rules.official.tagCap ?? Infinity);
    assemble({ text: 'ชวนหมาเต้น', hashtags: ['#เต้น', '#หมา', '#ไทย', '#สนุก'].slice(0, n) }, rules, p);
    const changed = JSON.stringify(prior.rules) !== JSON.stringify(rules);
    const v = head.version + (changed ? 1 : 0);
    if (changed)
      await client.query(
        `INSERT INTO caption_rule_versions(platform,version,rules,sources,effective_at,change_note) VALUES($1,$2,$3,$4,$5,$6)`,
        [
          p,
          v,
          JSON.stringify(rules),
          JSON.stringify(profiles[p].sources),
          review.effective,
          guidance.trim() || 'ยืนยันข้อกำหนดที่เปลี่ยนจากแหล่งทางการ',
        ]
      );
    await client.query(
      'UPDATE caption_rule_heads SET version=$2,checked_at=now(),problem=NULL,review=NULL,source_signature=$3 WHERE platform=$1',
      [p, v, signature]
    );
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  return readRules(db);
}

export async function manualRuleRun(db: pg.Pool, id: string, start: boolean) {
  let row = (await db.query('SELECT id,finished_at FROM caption_rule_manual_runs WHERE id=$1', [id])).rows[0];
  if (!row && start) {
    const inserted = await db.query(
      'INSERT INTO caption_rule_manual_runs(id) VALUES($1) ON CONFLICT DO NOTHING RETURNING id,finished_at',
      [id]
    );
    row =
      inserted.rows[0] ||
      (
        await db.query(
          'SELECT id,finished_at FROM caption_rule_manual_runs WHERE id=$1 OR finished_at IS NULL ORDER BY started_at DESC LIMIT 1',
          [id]
        )
      ).rows[0];
  }
  if (!row) return null;
  if (row.finished_at) return { id: row.id, state: 'done', rules: await readRules(db) };
  const key = 'owner:' + row.id,
    rules = await reviewRules(db, key);
  const complete = await db.query(
    `UPDATE caption_rule_manual_runs SET finished_at=COALESCE(finished_at,now()) WHERE id=$1
    AND (SELECT count(*) FROM caption_rule_checks WHERE run_key=$2 AND finished_at IS NOT NULL)=$3 RETURNING id`,
    [row.id, key, platforms.length]
  );
  return { id: row.id, state: complete.rowCount ? 'done' : 'running', rules };
}
