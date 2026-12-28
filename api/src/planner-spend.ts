// Hard USD cap for the planning of a draft (research, writing, drawing, repairs and every retry or
// rewrite). Optional for a Classic draft; the draft of a Community winner always has one. A request
// is sent only after its maximum possible cost is reserved in PostgreSQL and fits under the cap
// together with everything already spent or reserved in the draft's research lineage. Nothing here
// raises a cap.
import {Buffer} from 'node:buffer';
import {reserveRates, turnCost, THB_PER_USD} from './clip-costs.js';
import {geminiUsage} from './planner-providers.js';
import {PlannerRecoveryError} from './planner-checkpoint.js';
import type {PlannerDb} from './studio-queue.js';

export const SPEND_CAP_MAX_USD = 100;
// Same per-call rate as the cost card's "OpenAI Web Search" line.
export const WEB_SEARCH_USD = 0.01;
// Pages a web search call reads are billed as input tokens that are not in the request body.
// This allowance per allowed call is an assumption; a request billed above its reservation
// stops all further requests of the lineage (see settle).
export const SEARCH_CONTENT_TOKENS = 64_000;
// Provider-side prompt text (tool-use instructions and message framing) not in the body.
export const REQUEST_OVERHEAD_TOKENS = 4_000;
// An image whose size cannot be read from its header.
export const UNKNOWN_IMAGE_TOKENS = 50_000;
const DEFAULT_FIRECRAWL_USD_PER_CREDIT = 0.02;

export class SpendCapError extends PlannerRecoveryError {}

export const spendMoney = (usd: number) => `$${usd.toFixed(2)} (฿${Math.round(usd * THB_PER_USD).toLocaleString('th-TH')})`;

export function firecrawlUsdPerCredit(env: NodeJS.ProcessEnv = process.env) {
  const value = Number(env.FIRECRAWL_USD_PER_CREDIT ?? DEFAULT_FIRECRAWL_USD_PER_CREDIT);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_FIRECRAWL_USD_PER_CREDIT;
}

/** Owner input in USD with at most two decimals; undefined when not set. */
export function parseSpendCap(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const usd = typeof value === 'number' ? value : typeof value === 'string' && /^\d+(\.\d{1,2})?$/.test(value.trim()) ? Number(value) : NaN;
  if (!Number.isFinite(usd) || usd <= 0 || usd > SPEND_CAP_MAX_USD || Math.abs(Math.round(usd * 100) - usd * 100) > 1e-6)
    throw new Error(`เพดานค่าใช้จ่ายต้องเป็นจำนวนเงิน 0.01–${SPEND_CAP_MAX_USD} ดอลลาร์ (ทศนิยมไม่เกิน 2 ตำแหน่ง)`);
  return usd;
}

// ---- request bound

/** Width and height from a PNG, JPEG, GIF or WebP header (base64 data). */
export function imageSize(base64: string): {width: number; height: number} | null {
  let b: Buffer;
  try { b = Buffer.from(base64.slice(0, 400_000), 'base64'); } catch { return null; }
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47) return {width: b.readUInt32BE(16), height: b.readUInt32BE(20)};
  if (b.length >= 10 && b.toString('ascii', 0, 3) === 'GIF') return {width: b.readUInt16LE(6), height: b.readUInt16LE(8)};
  if (b.length >= 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const kind = b.toString('ascii', 12, 16);
    if (kind === 'VP8X') return {width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3)};
    if (kind === 'VP8L') { const v = b.readUInt32LE(21); return {width: 1 + (v & 0x3fff), height: 1 + ((v >> 14) & 0x3fff)}; }
    if (kind === 'VP8 ') return {width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff};
    return null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const marker = b[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) { i++; continue; }
      const length = b.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return {width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5)};
      i += 2 + length;
    }
  }
  return null;
}

// At least every documented per-image rule (Claude w*h/750, OpenAI 512 px tiles and 32 px
// patches with their multipliers, Gemini 768 px tiles) for the same pixels.
export function imageTokenBound(base64: string) {
  const size = imageSize(base64);
  if (!size || size.width <= 0 || size.height <= 0) return UNKNOWN_IMAGE_TOKENS;
  return 3 * Math.ceil(size.width / 32) * Math.ceil(size.height / 32) + 1_000;
}

/** UTF-8 bytes of the request without image data (each token covers at least one byte), and image tokens. */
export function measureRequest(body: unknown) {
  let imageTokens = 0, images = 0;
  const image = (data: string) => { images++; imageTokens += imageTokenBound(data); return ''; };
  const strip = (value: any): any => {
    if (typeof value === 'string') return /^data:image\/[a-z0-9.+-]+;base64,/i.test(value) ? image(value.slice(value.indexOf(',') + 1)) : value;
    if (Array.isArray(value)) return value.map(strip);
    if (!value || typeof value !== 'object') return value;
    const media = String(value.media_type ?? value.mimeType ?? value.mime_type ?? '');
    return Object.fromEntries(Object.entries(value).map(([k, v]) =>
      [k, k === 'data' && typeof v === 'string' && media.startsWith('image/') ? image(v) : strip(v)]));
  };
  const text = JSON.stringify(strip(body)) ?? '';
  return {textBytes: Buffer.byteLength(text, 'utf8'), images, imageTokens};
}

export type SpendProvider = 'openai' | 'anthropic' | 'gemini';
export type Prior = {prompt_tokens: number; output_tokens: number};

const positive = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;

/**
 * The most a request can be billed. Input: request bytes, image allowance, provider overhead,
 * and for a continuing conversation the largest earlier request of it (prompt plus output),
 * which covers content the provider keeps or restores itself (reasoning items, thinking).
 * Output: the request's own output limit, which includes reasoning tokens.
 */
export function requestBound(provider: SpendProvider, model: string, body: any, prior?: Prior | null) {
  const rates = reserveRates(model);
  if (!rates) throw new SpendCapError(`ยังไม่มีราคาอ้างอิงของ ${model} จึงคุมเพดานค่าใช้จ่ายไม่ได้ และไม่ได้ส่งคำขอนี้`);
  const output = positive(provider === 'openai' ? body?.max_output_tokens : provider === 'anthropic' ? body?.max_tokens : body?.generationConfig?.maxOutputTokens);
  if (!output) throw new SpendCapError('คำขอนี้ไม่มีเพดานโทเค็นขาออก จึงคุมเพดานค่าใช้จ่ายไม่ได้ และไม่ได้ส่งคำขอนี้');
  const tools: any[] = Array.isArray(body?.tools) ? body.tools : [];
  let webCalls = 0;
  if (provider === 'openai' && tools.some(t => String(t?.type).startsWith('web_search'))) {
    webCalls = positive(body?.max_tool_calls) ?? 0;
    if (!webCalls) throw new SpendCapError('คำขอค้นเว็บไม่มีจำนวนครั้งสูงสุด จึงคุมเพดานค่าใช้จ่ายไม่ได้ และไม่ได้ส่งคำขอนี้');
  }
  if (provider === 'openai' && tools.some(t => t?.type && t.type !== 'function' && !String(t.type).startsWith('web_search')) ||
      provider === 'anthropic' && tools.some(t => t?.type && t.type !== 'custom'))
    throw new SpendCapError('คำขอนี้ใช้เครื่องมือของผู้ให้บริการที่ไม่มีราคาสูงสุด จึงไม่ได้ส่งคำขอนี้');
  const {textBytes, imageTokens} = measureRequest(body);
  const carried = prior ? prior.prompt_tokens + prior.output_tokens : 0;
  const input = textBytes + imageTokens + REQUEST_OVERHEAD_TOKENS + carried + webCalls * SEARCH_CONTENT_TOKENS;
  const usd = (input * rates.input + output * rates.output) / 1e6 + webCalls * WEB_SEARCH_USD;
  return {usd: Math.ceil(usd * 1e8) / 1e8, input_tokens: input, output_tokens: output, web_calls: webCalls};
}

/** Billed cost of a completed provider response, priced like the cost card. */
export function responseCost(provider: SpendProvider, model: string, response: any) {
  let usage = {input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0}, webCalls = 0;
  const n = (v: unknown) => Math.max(0, Number(v) || 0);
  if (provider === 'openai') {
    const u = response?.usage ?? {};
    const cached = n(u.input_tokens_details?.cached_tokens), written = n(u.input_tokens_details?.cache_write_tokens);
    usage = {input_tokens: Math.max(0, n(u.input_tokens) - cached - written), output_tokens: n(u.output_tokens), cache_read_input_tokens: cached, cache_creation_input_tokens: written};
    webCalls = (Array.isArray(response?.output) ? response.output : []).filter((o: any) => o?.type === 'web_search_call').length;
  } else if (provider === 'anthropic') {
    const u = response?.usage ?? {};
    usage = {input_tokens: n(u.input_tokens), output_tokens: n(u.output_tokens), cache_read_input_tokens: n(u.cache_read_input_tokens), cache_creation_input_tokens: n(u.cache_creation_input_tokens)};
  } else usage = geminiUsage(response?.usageMetadata);
  const tokens = turnCost(model, usage);
  const prompt = usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens;
  return {usd: tokens == null ? null : tokens + webCalls * WEB_SEARCH_USD, prompt_tokens: prompt, output_tokens: usage.output_tokens, web_calls: webCalls};
}

// ---- ledger

export type SpendStatus = {lineage_id: string; cap_usd: number; committed_usd: number; settled_usd: number; reserved_usd: number; blocked_reason: string | null; requests: number};
export type Reservation = {lineage: string; draft: string; turn: number; key: string; stage: string; provider: string; model: string; usd: number};
export type Settlement = {actual_usd: number; prompt_tokens: number; output_tokens: number};
export type PendingRow = {provider: string; model: string; reserved_usd: number};

export interface SpendStore {
  /** Creates the lineage's cap if it has none. An existing cap is never changed. */
  ensure(lineage: string, capUsd: number): Promise<void>;
  status(lineage: string): Promise<SpendStatus | null>;
  /** Largest earlier settled request (prompt plus output) of one conversation of a draft. */
  prior(draft: string, key: string, turn: number): Promise<Prior | null>;
  /** The least and the most that one request of each model reserved in this lineage. */
  perRequest(lineage: string): Promise<Record<string, {least: number; most: number} | undefined>>;
  /** Throws SpendCapError when blocked or when the request does not fit. An existing reservation for the same call is kept. */
  reserve(r: Reservation): Promise<void>;
  pending(draft: string, turn: number, key: string): Promise<PendingRow | null>;
  /** Replaces a reservation with the billed amount, once. */
  settle(draft: string, turn: number, key: string, s: Settlement): Promise<boolean>;
  block(lineage: string, reason: string): Promise<void>;
}

const overCap = (status: SpendStatus, usd: number, stage: string) => new SpendCapError(
  `ถึงเพดานค่าใช้จ่ายของงานนี้แล้ว: ใช้และจองไว้ ${spendMoney(status.committed_usd)} จากเพดาน ${spendMoney(status.cap_usd)} ` +
  `คำขอถัดไป (${stageName(stage)}) อาจใช้ได้ถึง ${spendMoney(usd)} จึงไม่ได้ส่งคำขอนี้ · เก็บบทและภาพที่ทำเสร็จไว้แล้ว`);
const blocked = (status: SpendStatus) => new SpendCapError(`หยุดส่งคำขอของงานนี้ไว้แล้ว: ${status.blocked_reason} · ไม่ส่งคำขอเพิ่มจนกว่าเจ้าของจะตรวจ`);
// A settled model request is never sent again under the same ledger key: that request would have no reservation.
const reused = () => new SpendCapError('คำขอนี้ถูกบันทึกค่าใช้จ่ายไว้แล้ว จึงไม่ส่งซ้ำ · ให้เจ้าของตรวจก่อน');
const stageName = (stage: string) => ({research: 'ค้นข้อมูล', writing: 'เขียนบท', drawing: 'วาดฉาก', repair: 'ซ่อมฉาก'} as Record<string, string>)[stage] ?? stage;

/** In-memory ledger with the same rules as PgSpendStore (tests and local fixtures). */
export class MemorySpendStore implements SpendStore {
  caps = new Map<string, {cap_usd: number; blocked_reason: string | null}>();
  rows: (Reservation & {state: 'reserved' | 'settled'; actual_usd?: number; prompt_tokens?: number; output_tokens?: number})[] = [];
  async ensure(lineage: string, capUsd: number) { if (!this.caps.has(lineage)) this.caps.set(lineage, {cap_usd: capUsd, blocked_reason: null}); }
  async status(lineage: string): Promise<SpendStatus | null> {
    const cap = this.caps.get(lineage);
    if (!cap) return null;
    const rows = this.rows.filter(r => r.lineage === lineage);
    const settled = rows.filter(r => r.state === 'settled').reduce((s, r) => s + (r.actual_usd ?? 0), 0);
    const reserved = rows.filter(r => r.state === 'reserved').reduce((s, r) => s + r.usd, 0);
    return {lineage_id: lineage, cap_usd: cap.cap_usd, committed_usd: settled + reserved, settled_usd: settled, reserved_usd: reserved, blocked_reason: cap.blocked_reason, requests: rows.length};
  }
  async prior(draft: string, key: string, turn: number) {
    const rows = this.rows.filter(r => r.draft === draft && r.key === key && r.turn < turn && r.state === 'settled');
    if (!rows.length) return null;
    const best = rows.reduce((a, b) => (b.prompt_tokens! + b.output_tokens!) > (a.prompt_tokens! + a.output_tokens!) ? b : a);
    return {prompt_tokens: best.prompt_tokens!, output_tokens: best.output_tokens!};
  }
  async perRequest(lineage: string) {
    const usd: Record<string, number[]> = {};
    for (const r of this.rows) if (r.lineage === lineage) (usd[r.model] ??= []).push(r.usd);
    return Object.fromEntries(Object.entries(usd).map(([model, all]) => [model, {least: Math.min(...all), most: Math.max(...all)}]));
  }
  async reserve(r: Reservation) {
    const status = await this.status(r.lineage);
    if (!status) throw new SpendCapError('ไม่พบเพดานค่าใช้จ่ายของงานนี้ จึงไม่ได้ส่งคำขอ');
    if (status.blocked_reason) throw blocked(status);
    const existing = this.rows.find(x => x.draft === r.draft && x.turn === r.turn && x.key === r.key);
    if (existing) { if (existing.state === 'settled') throw reused(); return; }
    if (status.committed_usd + r.usd > status.cap_usd + 1e-9) throw overCap(status, r.usd, r.stage);
    this.rows.push({...r, state: 'reserved'});
  }
  async pending(draft: string, turn: number, key: string) {
    const row = this.rows.find(x => x.draft === draft && x.turn === turn && x.key === key && x.state === 'reserved');
    return row ? {provider: row.provider, model: row.model, reserved_usd: row.usd} : null;
  }
  async settle(draft: string, turn: number, key: string, s: Settlement) {
    const row = this.rows.find(x => x.draft === draft && x.turn === turn && x.key === key && x.state === 'reserved');
    if (!row) return false;
    Object.assign(row, {state: 'settled', actual_usd: s.actual_usd, prompt_tokens: s.prompt_tokens, output_tokens: s.output_tokens});
    return true;
  }
  async block(lineage: string, reason: string) { const cap = this.caps.get(lineage); if (cap && !cap.blocked_reason) cap.blocked_reason = reason; }
}

const STATUS_SQL = `SELECT c.lineage_id::text, c.cap_usd::float8 AS cap_usd, c.blocked_reason,
  COALESCE(sum(r.actual_usd) FILTER (WHERE r.state='settled'),0)::float8 AS settled_usd,
  COALESCE(sum(r.reserved_usd) FILTER (WHERE r.state='reserved'),0)::float8 AS reserved_usd,
  count(r.call_key)::int AS requests
  FROM planner_spend_caps c LEFT JOIN planner_spend_requests r ON r.lineage_id=c.lineage_id
  WHERE c.lineage_id=$1 GROUP BY c.lineage_id`;

/** Ledger in PostgreSQL (migration 053). The cap row is locked for every reservation. */
export class PgSpendStore implements SpendStore {
  constructor(private db: PlannerDb) {}
  async ensure(lineage: string, capUsd: number) {
    await this.db.query('INSERT INTO planner_spend_caps (lineage_id, cap_usd) VALUES ($1,$2) ON CONFLICT (lineage_id) DO NOTHING', [lineage, capUsd]);
  }
  async status(lineage: string): Promise<SpendStatus | null> {
    const row = (await this.db.query(STATUS_SQL, [lineage])).rows[0];
    return row ? {...row, committed_usd: row.settled_usd + row.reserved_usd} : null;
  }
  async prior(draft: string, key: string, turn: number) {
    const row = (await this.db.query(`SELECT prompt_tokens::float8 AS prompt_tokens, output_tokens::float8 AS output_tokens FROM planner_spend_requests
      WHERE draft_id=$1 AND call_key=$2 AND turn<$3 AND state='settled' ORDER BY prompt_tokens+output_tokens DESC LIMIT 1`, [draft, key, turn])).rows[0];
    return row ?? null;
  }
  async perRequest(lineage: string) {
    const {rows} = await this.db.query(`SELECT model, min(reserved_usd)::float8 AS least, max(reserved_usd)::float8 AS most
      FROM planner_spend_requests WHERE lineage_id=$1 GROUP BY model`, [lineage]);
    return Object.fromEntries(rows.map(({model, least, most}) => [model, {least, most}]));
  }
  async reserve(r: Reservation) {
    await this.db.query('BEGIN');
    try {
      const cap = (await this.db.query('SELECT lineage_id FROM planner_spend_caps WHERE lineage_id=$1 FOR UPDATE', [r.lineage])).rows[0];
      if (!cap) throw new SpendCapError('ไม่พบเพดานค่าใช้จ่ายของงานนี้ จึงไม่ได้ส่งคำขอ');
      const status = (await this.status(r.lineage))!;
      if (status.blocked_reason) throw blocked(status);
      const existing = (await this.db.query('SELECT state FROM planner_spend_requests WHERE draft_id=$1 AND turn=$2 AND call_key=$3', [r.draft, r.turn, r.key])).rows[0];
      if (existing?.state === 'settled') throw reused();
      if (!existing) {
        if (status.committed_usd + r.usd > status.cap_usd + 1e-9) throw overCap(status, r.usd, r.stage);
        await this.db.query(`INSERT INTO planner_spend_requests (lineage_id,draft_id,turn,call_key,stage,provider,model,reserved_usd)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [r.lineage, r.draft, r.turn, r.key, r.stage, r.provider, r.model, r.usd]);
      }
      await this.db.query('COMMIT');
    } catch (e) {
      await this.db.query('ROLLBACK').catch(() => {});
      throw e;
    }
  }
  async pending(draft: string, turn: number, key: string) {
    return (await this.db.query(`SELECT provider, model, reserved_usd::float8 AS reserved_usd FROM planner_spend_requests
      WHERE draft_id=$1 AND turn=$2 AND call_key=$3 AND state='reserved'`, [draft, turn, key])).rows[0] ?? null;
  }
  async settle(draft: string, turn: number, key: string, s: Settlement) {
    const r = await this.db.query(`UPDATE planner_spend_requests SET state='settled', actual_usd=$4, prompt_tokens=$5, output_tokens=$6, settled_at=now()
      WHERE draft_id=$1 AND turn=$2 AND call_key=$3 AND state='reserved'`, [draft, turn, key, s.actual_usd, s.prompt_tokens, s.output_tokens]);
    return r.rowCount === 1;
  }
  async block(lineage: string, reason: string) {
    await this.db.query('UPDATE planner_spend_caps SET blocked_reason=$2 WHERE lineage_id=$1 AND blocked_reason IS NULL', [lineage, reason.slice(0, 500)]);
  }
}

// ---- guard used by the planner

const CONVERSATIONS = new Set(['main', 'draw-main']);

export class SpendGuard {
  constructor(private store: SpendStore, readonly lineage: string, private draft: string) {}
  /** Reserves the maximum cost of a model request that is about to be sent. */
  async before(turn: number, key: string, stage: string, provider: SpendProvider, model: string, body: any) {
    const prior = CONVERSATIONS.has(key) ? await this.store.prior(this.draft, key, turn) : null;
    const bound = requestBound(provider, model, body, prior);
    await this.store.reserve({lineage: this.lineage, draft: this.draft, turn, key, stage, provider, model, usd: bound.usd});
  }
  /** Settles a reservation from a completed response. Stops the lineage if it was billed above its reservation. */
  async after(turn: number, key: string, response: any) {
    const row = await this.store.pending(this.draft, turn, key);
    if (!row) return;
    const cost = responseCost(row.provider as SpendProvider, row.model, response);
    const actual = cost.usd ?? row.reserved_usd;
    if (!await this.store.settle(this.draft, turn, key, {actual_usd: actual, prompt_tokens: cost.prompt_tokens, output_tokens: cost.output_tokens})) return;
    if (cost.usd == null) {
      await this.store.block(this.lineage, `ราคาของคำขอ ${row.model} คำนวณไม่ครบ`);
      throw new SpendCapError(`คำนวณราคาของคำขอ ${row.model} ไม่ครบ จึงนับยอดที่จองไว้ทั้งหมดและหยุดส่งคำขอเพิ่ม`);
    }
    if (actual > row.reserved_usd + 1e-9) {
      const reason = `คำขอ ${row.model} ถูกคิด ${spendMoney(actual)} เกินยอดที่จองไว้ ${spendMoney(row.reserved_usd)}`;
      await this.store.block(this.lineage, reason);
      throw new SpendCapError(`${reason} จึงหยุดส่งคำขอเพิ่มของงานนี้ · ให้เจ้าของตรวจก่อน`);
    }
  }
  /** Firecrawl: a fixed maximum per request, in USD. */
  async beforeFixed(turn: number, key: string, model: string, usd: number) {
    await this.store.reserve({lineage: this.lineage, draft: this.draft, turn, key, stage: 'research', provider: 'firecrawl', model, usd});
  }
  async afterFixed(turn: number, key: string, usd: number) {
    const row = await this.store.pending(this.draft, turn, key);
    if (!row || !await this.store.settle(this.draft, turn, key, {actual_usd: usd, prompt_tokens: 0, output_tokens: 0})) return;
    if (usd > row.reserved_usd + 1e-9) {
      const reason = `คำขอ ${row.model} ถูกคิด ${spendMoney(usd)} เกินยอดที่จองไว้ ${spendMoney(row.reserved_usd)}`;
      await this.store.block(this.lineage, reason);
      throw new SpendCapError(`${reason} จึงหยุดส่งคำขอเพิ่มของงานนี้ · ให้เจ้าของตรวจก่อน`);
    }
  }
  /** The provider refused the request before processing it (HTTP 4xx), so nothing was billed. */
  async release(turn: number, key: string) {
    await this.store.settle(this.draft, turn, key, {actual_usd: 0, prompt_tokens: 0, output_tokens: 0});
  }
}

/** Credits Firecrawl's research-job ledger shows. */
export type FirecrawlLedger = {committed: number; reported: number};

/**
 * Firecrawl through the cap: reserves the request maximum, runs it, then settles what this request
 * added to the research job's ledger. The ledger commits the maximum when it sends and never lowers
 * it, and records what Firecrawl reports (`creditsUsed`) separately, so the larger of the two is the
 * charge: 0 for a cache hit or a request not sent, the maximum when nothing was reported, and the
 * reported credits when they are higher. A charge above the reservation blocks the lineage.
 */
export async function guardedFirecrawl<T>(guard: SpendGuard, turn: number, key: string, maxCredits: number, usdPerCredit: number,
  ledger: () => Promise<FirecrawlLedger>, run: () => Promise<T>): Promise<T> {
  const before = await ledger();
  await guard.beforeFixed(turn, key, 'firecrawl/v2/scrape', maxCredits * usdPerCredit);
  try {
    return await run();
  } finally {
    const after = await ledger();
    const credits = Math.max(0, after.committed - before.committed, after.reported - before.reported);
    await guard.afterFixed(turn, key, credits * usdPerCredit);
  }
}
