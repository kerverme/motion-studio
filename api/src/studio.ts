import {costsByJob,legacyQuote} from './clip-costs.js';
import {patient, savePaid} from './database.js';
import { drainStudioQueue, withStudioPlannerSession, type PlannerDb, type PlannerSession } from './studio-queue.js';
import { DEFAULT_OPENAI_MODEL, DEFAULT_REASONING as REASONING, REASONING_LEVELS, registerOpenAIBrainCatalog, readModels, type ModelSource } from './openai-models.js';
import {registerClassicRecovery} from './classic-recovery.js';
import {savedLemoDraft} from './lemo-recovery.js';
import {needsFreshPlannerConsent,legacyPlannerReceipt, registerLegacyPlannerResume} from './legacy-planner-resume.js';
import {CreativeSettings,type CreativeSettingsT,type CreativePlanT,creativePlanTool,worldRepairTool,creativeSourceEvidence,chooseStyle,creativePrompt,releaseGates,lemoStyles} from './creative.js';
import {registerCreative} from './creative-routes.js';
import {selectedContext,trendPrompt} from './trends/store.js';
import {trendSettings} from './trends/routes.js';
// Content studio: OpenAI Web Search first, budgeted Firecrawl fallback, then the Thai
// script and a scene spec for the code-drawn template engine (worker/engine/templates.py), and the result waits as a
// draft for review. "Produce" turns the draft into a normal episode package and queues it for the worker.
// Keys: ANTHROPIC_API_KEY and FIRECRAWL_API_KEY live only in Railway variables.
import type { Hono, Context, Next } from 'hono';
import type pg from 'pg';
import { z } from 'zod';
import { communityBlock, CommunityRefusal } from './community.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { plannerCalls, plannerStatus, readPlannerCheckpoint, PlannerRecoveryError, type PlannerCheckpoint } from './planner-checkpoint.js';
import { openaiResponse, networkCode, OpenAIReadUnavailable, OpenAICreateRejected } from './openai-response.js';
import { Artwork, emptyArtwork, reconcileArtwork, updateArtwork, mergeArtwork, artworkComplete, ARTWORK_TOOLS, type ArtworkState } from './art-batches.js';
import { BudgetedFirecrawl, PgResearchBudget, ResearchBudgetError } from './firecrawl-budget.js';
import { PgSpendStore, SpendGuard, SpendCapError, firecrawlUsdPerCredit, guardedFirecrawl, parseSpendCap, spendMoney, type SpendProvider, type SpendStore } from './planner-spend.js';
import { extractWebEvidence, verifySources, searchWeb, sourceKey, savedResearchEvidence, webObservedAt, type Seen, type SourceVerification, type WebEvidence } from './source-evidence.js';
import { Storyboard, reviseStoryboard, validateStoryboardDraft, personCalls, withDepictionPolicy, type StoryboardT } from './storyboard.js';
import { WORLD_SCENE_SECS, isWorld, recentWorlds, storyForms, worldAnswer, worldFeedback, worldInstructions, worldNotes, worldProblems, worldRests, worldSounds } from './one-world.js';
import { CARD, PEOPLE_ACT, eachOnce, finishedStories, goOn, goesOn, mainFirst, peopleProblems, storySoFar, worldPeople, type Chosen } from './photo-people.js';
import { HOOK_CHARS, HOOK_SECS, LEMO_CPS, MAX_STORY_RETURNS, REHOOK_SECS, STORY_LIMITS, storyFeedback, storyNotes, storyProblems, type StoryProblem } from './story-gate.js';
import { draftRequest } from './draft-request.js';
import { IS_STUDIO_DRAFT, STUDIO_DRAFT_BY_ID, DAILY_STUDIO_DRAFT_COUNT, DRAFT_SCENE_PROGRESS, REVIEW_NOTICE, shownError, waitsForReview, withReviewNotice } from './studio-draft-queries.js';
import { NARRATION_STYLES, SOURCE_TEXT_LIMIT, SOURCE_READ_LIMIT, parseNarration, parseSourceText, narrationPrompt, sourceMaterialBlock, readSourceMaterial } from './narration.js';
import { parseRecurringCharacter, parsePresenterKind, withCharacterPolicy, referencePresenterProblem, characterPolicyPrompt, type PresenterKind } from './character-policy.js';
import { directorVersion, withDirectionPolicy, directionProblems, directionPrompt, exportedDirection, soundPolicy } from './direction.js';
import {LAYOUTS,presentationVersion,withPresentationPolicy,presentationPrompt} from './presentation.js';
import {ACTS,GAUGES,motionLabels,motionPrompt,withMotion} from './motion-language.js';

import {ParallaxSettings, makeBoard, planInstruction} from './parallax-board.js';
import {parallaxEnabled,registerParallax} from './parallax-routes.js';
import {hash as creativeHash} from './creative.js';
import {drawingDefault,drawingOptions,checkEffort} from './lemo-effort.js';
import {plannerProvider,brainFor,sceneCatalog,classicCatalog,keys as PROVIDER_KEYS} from './lemo-scene-models.js';
import {parseClassicBrains,draftBrains,sameClassicBrains,sameModel,addStage,drawingHandoff,brainSummary,modelLabel,PROVIDER_LABELS,type Brain,type BrainProvider,type ClassicBrainsT,type StageName,type StageUsage} from './classic-brains.js';
import {OUTPUT_LIMITS,adaptiveThinking,boundThinking,thinksByDefault,claudeToolUses,geminiTools,geminiContents,geminiUsage,geminiRequest,imagePart} from './planner-providers.js';
import {modelPricing,turnCost,THB_PER_USD} from './clip-costs.js';
import {readClaudeStream} from './anthropic-stream.js';
import {MAX_SCENES,MAX_SOUNDS,MAX_LENGTH_RETURNS,DEFAULT_SECONDS,chosenSeconds,clipLength,clipSeconds,fitPrompt,lengthLimits,lengthNotice,lengthOptions,lengthProblem,lengthStop,outputLimit,parseClipLength,scriptFeedback} from './clip-length.js';

const env = process.env;
const ANTHROPIC_URL = (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '');
const FIRECRAWL_URL = (env.FIRECRAWL_API_URL || 'https://api.firecrawl.dev').replace(/\/$/, '');
// An explicit planner provider wins. Adding a scene provider key preserves an existing OpenAI planner.
const PROVIDER = plannerProvider(env);
const OPENAI_URL = (env.OPENAI_BASE_URL || 'https://api.openai.com').replace(/\/$/, '');
const GEMINI_URL = (env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
const MODEL = PROVIDER === 'openai' ? DEFAULT_OPENAI_MODEL : env.MOTION_LLM_MODEL || 'claude-opus-5-5';
const ANTHROPIC_MODELS = [
  {id: 'claude-opus-5-6', label: 'Claude Opus 5.6'},
  {id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6'},
  {id: 'claude-opus-5-5', label: 'Claude Opus 5.5'},
  {id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5'},
];
if (PROVIDER === 'anthropic' && !ANTHROPIC_MODELS.some(m => m.id === MODEL)) ANTHROPIC_MODELS.unshift({id: MODEL, label: MODEL});
// Validate explicit choices before enqueueing any work. Undefined keeps legacy clients compatible.
function validateDrawingRequest(engine:unknown,model:string,value:unknown){
  if(value===undefined)return;
  if(engine!=='classic'||typeof value!=='string')throw Error('กรุณาเลือกระดับการคิดวาดฉากของ Classic ให้ถูกต้อง');
  checkEffort({provider:PROVIDER,model,reasoning:value},'drawing');
}
const MODEL_RE = /^[a-z0-9][a-z0-9.\-]{2,60}$/;
const MAX_TURNS = Number(env.MOTION_LLM_MAX_TURNS || 48) || 0; // a limit that is not a number allows no round
const MAX_INPUT_TOKENS = Number(env.MOTION_LLM_MAX_INPUT_TOKENS || 1_200_000); // incl. cache reads, per draft
// OpenAI research is required first, including when Anthropic writes the story.
const WEB_SEARCH = (env.MOTION_OPENAI_WEB_SEARCH || 'true') !== 'false';
const MAX_WEB_SEARCH = Number(env.MOTION_WEB_SEARCH_MAX_CALLS || 10);
const WEB_SEARCH_CONTEXT = ['low', 'medium', 'high'].includes(String(env.MOTION_WEB_SEARCH_CONTEXT)) ? String(env.MOTION_WEB_SEARCH_CONTEXT) : 'medium';
const DAILY_LIMIT = Number(env.MOTION_MAX_DRAFTS_PER_DAY || 20);
const VOICE_ID = env.MOTION_DEFAULT_VOICE_ID || 'bcdIY58WBBzAMmef52NW';
const DRAFT_MAX_CREDITS = Number(env.MOTION_DRAFT_MAX_CREDITS || 4500);
const MAX_YEARS = Number(env.MOTION_SOURCE_MAX_YEARS || 2);
const SERIES_TAG = env.MOTION_SERIES_TAG || 'จะเกิดอะไรขึ้นถ้า...?';
// An earlier version started the drafts of Community winners by itself and without a maximum. They send nothing more.
const NO_MAXIMUM = 'ร่างนี้ไม่มีเพดานค่าใช้จ่าย';

const llmKey = () => (PROVIDER === 'openai' ? !!env.OPENAI_API_KEY : !!env.ANTHROPIC_API_KEY);
export const configured = () => ({ llm: llmKey(), provider: PROVIDER, key_name: PROVIDER === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY',
  anthropic: llmKey(), firecrawl: !!env.FIRECRAWL_API_KEY, web_search: WEB_SEARCH && !!env.OPENAI_API_KEY, cover_policy:{mode:'opening_frame',thumbnail_offset_ms:0,static_intro:false,new_drafts_only:true}, research_policy:{primary:'openai_web_search',firecrawl:'fallback_only',default_credit_limit:25,budget_scope:'research_job',sequential:true} });
const researchReady = (cf: ReturnType<typeof configured>) => cf.llm && cf.web_search;
const researchMissing = (cf: ReturnType<typeof configured>) => [!cf.llm && cf.key_name, !cf.web_search && 'OPENAI_API_KEY (Web Search first)'].filter(Boolean).join(' และ ');

// ---------------------------------------------------------------- engine vocabulary (must match worker/engine)
export const TEMPLATES = ['hook', 'number', 'compare', 'bars', 'list', 'quiz', 'reveal', 'dots', 'timeline', 'truth', 'scenario', 'icons', 'outro', 'chat', 'versus', 'scale', 'custom'] as const;
const SETS = ['city', 'room', 'classroom', 'park', 'beach', 'office', 'night', 'brick', 'kitchen'];
// Story formats: the owner does not want the same pattern every time. Labels are shown in the UI.
export const FORMATS: Record<string, { th: string; how: string }> = {
  domino: { th: 'โดมิโน (ถ้า… แล้ว… แล้ว…)', how: 'one change sets off a chain of consequences, each link backed by a fact, escalating to a surprising end' },
  countdown: { th: 'นับถอยหลังจัดอันดับ', how: 'a Top 3–5 counted down from the least to the most surprising, number one held back as the payoff' },
  versus: { th: 'ปะทะ A vs B', how: 'two sides (people, places, eras, choices) compared round by round, with a winner and a twist' },
  mystery: { th: 'ไขปริศนา', how: 'open with a puzzling fact, follow clues like a detective, reveal the explanation near the end' },
  skit: { th: 'ละครสั้น', how: 'a short story with the cast in real places (sets), the facts woven into what happens to them' },
  myth_buster: { th: 'จับผิดความเชื่อ', how: 'two or three popular beliefs about the topic, each judged true or false with evidence' },
  quiz_show: { th: 'เกมโชว์', how: 'two or three quick quiz rounds with escalating difficulty; facts are the answers' },
  day_in_life: { th: 'หนึ่งวัน/หนึ่งชีวิต', how: 'follow a character hour by hour (or year by year) to show how the topic touches real life' },
  by_the_numbers: { th: 'ตัวเลขที่เปลี่ยนมุมมอง', how: 'one big number made tangible with everyday comparisons (scale scenes), each comparison more surprising' },
  then_now: { th: 'อดีต vs ปัจจุบัน vs อนาคต', how: 'how the topic looked years ago, how it is now, and what the data says comes next' },
};
const BEATS = ['hook', 'rehook', 'info', 'payoff', 'cta'] as const;
const VOICE_SPEED = 1.12; // owner's rule: a brisker voice (ElevenLabs speed, 0.7-1.2)
const CPS = 12 * VOICE_SPEED; // estimated Thai narration speed (characters per second); 12 at normal pace
export const ICONS = ['baby', 'battery', 'bolt', 'book', 'brain', 'bulb', 'calendar', 'car', 'cart', 'cat', 'chart', 'chart_down', 'check', 'clock', 'coffee', 'coin',
  'cross', 'down', 'exclaim', 'eye', 'fire', 'fitness', 'food', 'game', 'globe', 'health', 'heart', 'hot', 'house', 'money', 'moon', 'music', 'people', 'person',
  'phone', 'pin', 'plane', 'question', 'rain', 'school', 'sleep', 'star', 'sun', 'thai_flag', 'trash', 'tree', 'trophy', 'up', 'warning', 'water', 'wifi'];
const ACTIONS = ['idle', 'wave', 'hop', 'jump', 'nod', 'sway', 'shake', 'dance', 'lean', 'peek', 'run', 'cheer'];
const HAIRSTYLES = ['helmet', 'short', 'spiky', 'side_part', 'curly', 'bald', 'long', 'bob', 'ponytail', 'bun'];
const TOPS = ['blazer', 'tshirt', 'hoodie', 'shirt', 'dress'];
const BOTTOMS = ['pants', 'shorts', 'skirt'];
const ACCESSORIES = ['cap', 'headband', 'bow', 'earrings', 'mustache', 'beard', 'lashes', 'bag'];
const HAIR_COLORS = ['black', 'brown', 'blonde', 'grey', 'white', 'red', 'pink', 'blue', 'purple'];
const SKINS = ['light', 'medium', 'tan', 'brown', 'dark'];
const CLOTH = ['navy', 'red', 'green', 'purple', 'orange', 'grey', 'white', 'black', 'yellow', 'pink', 'sky', 'brown', 'beige', 'denim', 'mint'];
const BGS = ['night', 'grape', 'ocean', 'mint', 'sunset', 'sky', 'peach', 'forest', 'ink', 'gold', 'berry', 'teal'];
// Library effects: fixed prompts, so identical requests are served from the worker's audio cache and cost nothing after the first episode.
// Besides these, the brain may write up to MAX_CUSTOM_SFX story-specific effects of its own ("sfx": "custom" with a "prompt").
const SFX: Record<string, { prompt: string; duration: number }> = {
  pop: { prompt: 'Short bright cartoon pop, bubbly and clean, no music', duration: 0.6 },
  whoosh: { prompt: 'Soft airy whoosh transition swish, no music', duration: 0.8 },
  ding: { prompt: 'Correct-answer ding chime, single clean bell', duration: 1.0 },
  counter: { prompt: 'Mechanical number counter rolling up with clicks, ending in a soft bell', duration: 2.0 },
  buzzer: { prompt: 'Short comedic cartoon wrong-answer buzzer, two low beeps', duration: 1.0 },
  drumroll: { prompt: 'Snare drum roll building suspense, ending with a light cymbal hit', duration: 2.5 },
  tada: { prompt: 'Cheerful cartoon ta-da fanfare, short brass and sparkle', duration: 1.5 },
  tick: { prompt: 'Clock ticking, three crisp ticks, dry', duration: 1.5 },
  boing: { prompt: 'Cartoon spring boing, funny and short', duration: 0.8 },
  sparkle: { prompt: 'Magical sparkle glint, gentle shimmer', duration: 1.2 },
  stamp: { prompt: 'Rubber stamp thump on paper, short', duration: 0.6 },
  footsteps: { prompt: 'Light footsteps walking on a hard floor, a few steps', duration: 2.0 },
  door: { prompt: 'Wooden door opening with a soft creak', duration: 1.5 },
  rain: { prompt: 'Gentle rain ambience with soft drops', duration: 4.0 },
  wind: { prompt: 'Soft wind breeze ambience', duration: 3.0 },
  birds: { prompt: 'Morning birds chirping outdoors, calm', duration: 3.0 },
  crowd_laugh: { prompt: 'Small audience laughing warmly, short', duration: 2.0 },
  crowd_wow: { prompt: 'Small crowd going "ooh" in amazement', duration: 1.5 },
  gasp: { prompt: 'Cartoon surprised gasp, short, no words', duration: 0.8 },
  heartbeat: { prompt: 'Slow heartbeat thumps, suspenseful', duration: 2.5 },
  bell: { prompt: 'Small hand bell ringing twice', duration: 1.2 },
  coins: { prompt: 'Coins dropping into a pile, jingling', duration: 1.2 },
  phone: { prompt: 'Smartphone notification chime, soft', duration: 0.8 },
  camera: { prompt: 'Camera shutter click', duration: 0.6 },
  typing: { prompt: 'Fast keyboard typing, short burst', duration: 1.5 },
  splash: { prompt: 'Water splash, playful', duration: 1.0 },
  train: { prompt: 'Toy train whistle and soft chugging', duration: 2.5 },
  car: { prompt: 'Car passing by on a street', duration: 2.0 },
  sad_trombone: { prompt: 'Comedic sad trombone wah-wah, short', duration: 1.8 },
};
const MAX_CUSTOM_SFX = 4;
// Music follows each story (owner's rule, 2026-11-07): the brain picks the mood, tempo and instruments for THIS story.
// No fixed fast tempo: calm stories get calm music, tense ones tense music.
const MUSIC_BASE = 'instrumental background music under Thai narration, follows the emotion of the story, leaves room for the voice, no vocals, steady and loopable, no long silence';
const MUSIC: Record<string, string> = {
  playful: 'playful, light and quirky', curious: 'curious and gently investigative', upbeat: 'upbeat and positive', dramatic: 'dramatic and suspenseful but not scary',
  chill: 'relaxed and warm', warm: 'warm, heartfelt and cosy', mysterious: 'mysterious and intriguing', epic: 'epic and cinematic',
  nostalgic: 'nostalgic and bittersweet', tender: 'tender, soft and emotional', spooky: 'spooky but fun, like a Halloween cartoon', funky: 'funky groove',
  retro_game: '8-bit chiptune video-game', lofi: 'lo-fi hip-hop beat', heroic: 'heroic and adventurous', romantic: 'sweet and romantic', comedic: 'comedic, cartoon slapstick',
};
const oneLine = (x: unknown, n: number) => String(x ?? '').replace(/[\u0000-\u001f\u007f<>{}]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
function musicPrompt(d: { music: string; music_brief?: { tempo_bpm?: number; instruments?: string; feel?: string } }) {
  const mood = MUSIC[d.music] ? d.music : 'playful';
  const b = d.music_brief || {};
  const parts = [`Background music for a short Thai animated story, ${MUSIC[mood]}`];
  if (b.tempo_bpm) parts.push(`about ${Math.round(b.tempo_bpm)} BPM`);
  if (b.instruments) parts.push(`instruments: ${oneLine(b.instruments, 140)}`);
  if (b.feel) parts.push(oneLine(b.feel, 160));
  parts.push(MUSIC_BASE);
  return parts.join('; ').slice(0, 700);
}
// Visual styles (owner's request, 2026-11-07): all drawn by code in the worker (engine/styles.py), no image generation.
export const STYLES: Record<string, { th: string; en: string }> = {
  classic: { th: 'การ์ตูนเส้นเรียบ (เดิม)', en: 'the clean flat cartoon look of earlier episodes' },
  pixel_art: { th: 'พิกเซลอาร์ต', en: 'chunky pixel art with a retro game palette' },
  ps2: { th: 'เกม PS2', en: 'early-2000s console 3D: low resolution, dithering, hazy fog' },
  comic: { th: 'การ์ตูนคอมิก', en: 'comic book: bold ink outlines, flat colours, halftone dots' },
  lego: { th: 'ตัวต่อเลโก้', en: 'brick-built world with studs, glossy plastic toy characters' },
  claymation: { th: 'ดินน้ำมัน', en: 'stop-motion plasticine: rounded clay shapes, thumbprints, 12 fps' },
  paper_cutout: { th: 'กระดาษตัดแปะ', en: 'paper cut-out puppets with white borders and drop shadows, 10 fps' },
  retro_anime: { th: 'อนิเมะยุค 90', en: '80s/90s cel anime with VHS grain, scanlines and colour fringing' },
  low_poly: { th: 'โลว์โพลี 3D', en: 'faceted low-poly 3D look' },
  risograph: { th: 'ริโซกราฟ', en: 'two-ink risograph print: pink and blue grain, misregistration' },
  diorama: { th: 'โมเดลจิ๋ว', en: 'miniature diorama: tilt-shift blur, saturated toy colours' },
};
const STYLE_NAMES = Object.keys(STYLES);

// ---------------------------------------------------------------- helpers
const nowBkk = () => new Date(Date.now() + 7 * 3600_000);
const todayIso = () => nowBkk().toISOString().slice(0, 10);
const normUrl = (url: string) => sourceKey(url) || url.trim();
const normText = (s: string) => String(s ?? '').replace(/[\s.?!…,"“”'()[\]:;\-–—]/g, '');
const yearOf = (s?: string | null) => {
  const m = String(s || '').match(/(?:19|20|25)\d{2}/)?.[0];
  return m ? (Number(m) >= 2400 ? Number(m) - 543 : Number(m)) : 0;
};
const host = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } };


// Firecrawl traffic is exclusively routed through the persistent research budget.
const pubHint = (m: any) => m?.publishedTime || m?.['article:published_time'] || m?.publishedDate || m?.['og:updated_time'] || m?.modifiedTime || m?.date || null;

// ---------------------------------------------------------------- Claude
async function claude(body: any) {
  if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set on motion-api');
  for (let i = 0; ; i++) {
    const r = await fetch(`${ANTHROPIC_URL}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json',
        ...(body.thinking?.block_binding ? { 'anthropic-beta': 'thinking-binding-controls-2026-08-01' } : {}) },
      body: JSON.stringify({...body, stream: true}),
      signal: AbortSignal.timeout(Math.max(1, Math.ceil((body.max_tokens || 0) / 32_000)) * 600_000), // ten minutes, and as long again for a longer answer
    });
    if (r.ok && (r.headers.get('content-type') || '').includes('text/event-stream')) return readClaudeStream(r.body);
    const j: any = await r.json().catch(() => ({}));
    if (r.status === 429 && i < 4) {
      const wait = Number(r.headers.get('retry-after') || 0) * 1000 || 5000 * (i + 1);
      await new Promise((res) => setTimeout(res, Math.min(wait, 60_000)));
      continue;
    }
    if (!r.ok) throw new Error(`Anthropic ${r.status}: ${String(j.error?.message || '').slice(0, 300)}`);
    return j;
  }
}

const gemini = (body: any, model: string) => geminiRequest(body, model, { apiKey: env.GEMINI_API_KEY, baseUrl: GEMINI_URL });

async function openai(body: any, onProgress?: (message: string) => Promise<void>, request = openaiResponse) {
  if (!env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is not set on motion-api');
  return request(body, { apiKey: env.OPENAI_API_KEY, baseUrl: OPENAI_URL, onProgress, timeoutMs: Math.min(45 * 60_000, Math.max(5 * 60_000, Number(env.MOTION_OPENAI_TIMEOUT_MS) || 30 * 60_000)) });
}

type ToolUse = { id: string; name: string; input: any };
type ToolResult = { id: string; content: string; is_error?: boolean };
type Usage = { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number };
type WebFound = WebEvidence & {collected_at:string};
type ForcedTool = 'submit_episode' | 'draw_scene';
const workerSceneProblem = /^custom scene ([a-z0-9_]{1,24}): (.+)/;
function sceneRenderRepairs(problems: unknown, artwork: ArtworkState): { seg: string; problem: string }[] {
  if (!Array.isArray(problems)) return [];
  const repairs: {seg:string; problem:string}[] = [];
  for (const problem of problems) {
    const seg = typeof problem === 'string' ? workerSceneProblem.exec(problem)?.[1] : undefined;
    if (seg && artwork.scenes.some(scene => scene.seg === seg)) repairs.push({seg,problem});
  }
  return repairs;
}

function sceneRepairPrompt(repairs: { seg: string; problem: string }[]) {
  return 'Repair these worker-reported scene errors with draw_scene, one at a time, before submitting again. Keep the saved storyboard, other scenes, cast and shared helpers. Correct the reported rendering/API errors. For frame timeouts, simplify the scene code: fewer drawing operations, small bounded loops, and no repeated expensive effects. Preserve the subjects and meaningful planned movement.\n- ' + repairs.map(repair => repair.problem).join('\n- ');
}
// which research tools are usable right now (changes during a draft when Firecrawl runs out of credits or the web search budget is spent)
// brains: the draft stores its own Classic brain pair (creative.classic_brains). Only those drafts use the
// role-aware request shape below; older drafts and the Lemo writer keep the base requests unchanged.
// target_seconds: the clip length that the owner chose, unless it is the default. It is part of the run, so a restart keeps it.
// world: the draft is a short story in one world, which has its own instructions, plan and checks.
type Active = { planner?:BrainProvider; brains?: boolean; target_seconds?: number; fc: boolean; ws: boolean; drawing?: boolean; drawingEffort?:string; searches?: number; source?: boolean; creative?: boolean; lemo?: boolean; parallax?: boolean; world?: boolean; again?: boolean };
/** Everything without which Studio refuses the storyboard of a story in one world. Its rules ask for a few words per field, so the tool says how few. */
const worldStoryboard = ({shots, ...rest}: any) => {
  const {visual, action, camera, characters} = (TOOLS.find(t => t.name === 'revise_story')!.input_schema as any).properties.segments.items.properties;
  return {...rest, character_notes: {type: 'string', minLength: 10}, shots: {...shots, items: {...shots.items, required: [...shots.items.required, 'continuity', 'motion_beats', 'subjects'],
    properties: {...shots.items.properties, visual, action, camera, characters}}}};
};
const activeTools = (a: Active) => TOOLS.filter(t => t.name !== 'openai_search' || (a.planner??PROVIDER) !== 'openai').filter(t => ['submit_episode','plan_story','revise_story',...ARTWORK_TOOLS.map(x=>x.name)].includes(t.name) || (t.name === 'read_source_material' ? !!a.source : t.name === 'read_page' ? !!env.OPENAI_API_KEY : t.name === 'openai_search' && !a.drawing && a.ws)).filter(t=>!a.lemo||!ARTWORK_TOOLS.some(x=>x.name===t.name)).map(t => {
  const {max_scenes}=clipLength(a.target_seconds);
  if(a.creative&&t.name==='plan_story')return {...t,input_schema:{...t.input_schema,properties:{...(a.world?worldStoryboard(t.input_schema.properties):t.input_schema.properties),creative:creativePlanTool(max_scenes,a.world)},required:[...(t.input_schema.required||[]),...(a.world?['narrative']:[]),'creative']}};
  if(t.name==='revise_story'&&a.world){
    const {segments}=(t.input_schema as any).properties,{minItems,...list}=segments;
    return {...t,description:'Repair only named existing segments of the saved storyboard, or its world. Send only changed fields. Whenever the words of a segment change, or anything that is tied to them, send its complete creative scene as well. Everything else stays saved. Cannot add, remove or reorder segments; use plan_story for that.',
      input_schema:{...t.input_schema,required:[],properties:{segments:{...list,maxItems:max_scenes,items:{...list.items,properties:{...list.items.properties,creative:worldRepairTool.creative}}},world:worldRepairTool.world}}};
  }
  if(t.name==='revise_story'){const {segments}=(t.input_schema as any).properties;return {...t,input_schema:{...t.input_schema,properties:{segments:{...segments,maxItems:max_scenes}}}};}
  if (t.name !== 'submit_episode') return t;
  const schema:any = t.input_schema;
  if (a.lemo) {
    const required = ['title_th','angle','sources','claims','captions'];
    const {title_th,angle,sources,claims,captions} = schema.properties;
    return {...t, description:'Submit metadata for the saved Lemo storyboard for owner review.', input_schema:{
      type:'object', additionalProperties:false, required,
      properties:{title_th:{...title_th,minLength:4,maxLength:90},angle:{...angle,maxLength:600},
        sources:{...sources,maxItems:30},claims:{...claims,maxItems:80},captions},
    }};
  }
  if (!a.drawing) return t;
  const omit = new Set(['script','scenes','cast','art']);
  return {...t,input_schema:{...schema,required:schema.required.filter((key:string)=>!omit.has(key)),properties:Object.fromEntries(Object.entries(schema.properties).filter(([key])=>!omit.has(key)))}};
});
type Role = 'single' | 'writing' | 'drawing';
type TurnResult = { uses: ToolUse[]; usage: Usage; web?: WebFound; receipt?: string; stop?: 'refusal' };
interface Conversation {
  turn(force?: ForcedTool, focused?: any[], allowed?: Set<string>): Promise<TurnResult>;
  results(rs: ToolResult[], note?: string): void;
  say(text: string): void;
  replaceSource(block: string, replacement: string): void; // only replaces the original raw source; fetched evidence and tool history stay intact
  show(text: string, images: string[]): void;   // a user message with JPEG previews (base64) of the model's own drawings
}
// A separate drawing brain only receives the drawing tools and the artwork approval.
// The writer keeps research, storyboard and metadata, and never draws.
const ARTWORK_NAMES = new Set(ARTWORK_TOOLS.map(tool => tool.name));
function toolsFor(a: Active, role: Role) {
  if (role === 'drawing') return [...ARTWORK_TOOLS, APPROVE_ARTWORK_TOOL] as any[];
  const tools = activeTools(a);
  return role === 'writing' ? tools.filter(tool => !ARTWORK_NAMES.has(tool.name)) : tools;
}
const effortFor = (a: Active, role: Role, effort?: string) => role === 'drawing' ? a.drawingEffort ?? effort : role === 'writing' ? effort : a.drawing ? a.drawingEffort ?? effort : effort;
// Nothing is drawn in the conversation about a story in one world, and its repair can be the complete plan once more.
const stageFor = (a: Active, role: Role): 'writing' | 'drawing' => role === 'single' ? (a.drawing && !a.world ? 'drawing' : 'writing') : role;
// A longer plan needs a longer answer. A separate drawing brain sends one scene at a time, however long the clip is.
const answerLimit = (limit: number, a: Active, role: Role) => {
  const length = clipLength(a.target_seconds);
  return role === 'drawing' ? limit : outputLimit(limit, a.world ? worldAnswer(length) : length);
};
/** A refusal that names what it measured. `fault` is the same for every measurement, so that the third one stops the draft. */
const refusal = (message: string, fault?: string) => Object.assign(new Error(message), {fault});
/** Faults of a draft of a chosen length: a call that comes before the script is ready, a script too far off to replace the saved
 *  one, and a plan with too many scenes or sounds. They are counted over all tools, until the draft gets on. */
const TOO_EARLY = 'the script goes first', TOO_FAR_OFF = 'clip length', TOO_MANY_SCENES = 'too many segments', TOO_MANY_SOUNDS = 'too many sounds';
const LENGTH_FAULTS = [TOO_EARLY, TOO_FAR_OFF, TOO_MANY_SCENES, TOO_MANY_SOUNDS];
const forcedNote = (force: string) => `Studio requires the ${force} tool for this step. Respond only by calling ${force}.`;
const focusedNote = (rs: ToolResult[], note?: string) => 'Studio completed a focused step outside this transcript. Its tool results: ' +
  rs.map(r => (r.is_error ? 'ERROR: ' : '') + r.content).join('\n').slice(0, 6000) + (note ? '\n' + note : '');

// Adds a step note to the last user turn of a Claude transcript (once).
function appendNote(list: any[], note: string) {
  const last = list.at(-1);
  if (last?.role !== 'user') { list.push({ role: 'user', content: [{ type: 'text', text: note }] }); return; }
  if (typeof last.content === 'string') last.content = [{ type: 'text', text: last.content }];
  const tail = last.content.at(-1);
  if (tail?.type === 'text' && tail.text === note) return;
  last.content.push({ type: 'text', text: note });
}

// Anthropic Messages API; the conversation is cached so each turn re-reads it at the cache price.
// Thinking blocks stay in the transcript unchanged. A focused repair runs as a side request and
// only a text summary enters the transcript, so no thinking block is replayed in another context.
function anthropicConversation(system: string, messages: any[], model: string, active: Active, request: typeof claude, effort?: string, role: Role = 'single'): Conversation {
  const sys = [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }];
  let side = false;
  return {
    async turn(force, focused, allowed) {
      if (!active.brains) {
        // Drafts without a saved brain pair (older Classic drafts, the Lemo writer) send the base request.
        // Models that always think (Claude Opus 5.5 and later) get room for reasoning plus a complete
        // plan, are asked for a required tool in text, and drop a replayed thinking block whose prefix changed.
        const thinks = thinksByDefault(model);
        const note = force && thinks ? forcedNote(force) : null;
        if (note && !focused) appendNote(messages, note);
        const msgs = JSON.parse(JSON.stringify(focused ?? messages));
        if (note && focused) appendNote(msgs, note);
        const last = msgs[msgs.length - 1];
        if (typeof last.content === 'string') last.content = [{ type: 'text', text: last.content }];
        last.content[last.content.length - 1].cache_control = { type: 'ephemeral' };
        const level=active.drawing ? active.drawingEffort ?? effort : effort;
        const resp = await request({ model, ...(thinks && boundThinking(model) ? { thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } } } : {}),
          ...(level&&level!=='auto'?{output_config:{effort:level}}:{}), max_tokens: answerLimit(thinks ? OUTPUT_LIMITS.anthropic[stageFor(active, role)] : 16000, active, role), system: sys, tools: activeTools(active).filter(t=>!allowed || allowed.has(t.name)), messages: msgs,
          ...(force && !thinks ? { tool_choice: { type: 'tool', name: force } } : {}) });
        messages.push({ role: 'assistant', content: resp.content });
        const u = resp.usage || {};
        return {
          uses: claudeToolUses(resp),
          usage: { input_tokens: Number(u.input_tokens || 0), output_tokens: Number(u.output_tokens || 0), cache_read_input_tokens: Number(u.cache_read_input_tokens || 0), cache_creation_input_tokens: Number(u.cache_creation_input_tokens || 0) },
        };
      }
      const level = effortFor(active, role, effort);
      // Tool definitions stay identical between turns: they lead the cached prefix and the
      // preserved-thinking prefix check. Studio rejects a tool that is unavailable this step.
      const tools = toolsFor(active, role);
      const restricted = allowed ? tools.filter(t => allowed.has(t.name)).map(t => t.name) : [];
      // Current Claude models reject a forced tool_choice while thinking, so ask in text.
      const note = force && tools.some(t => t.name === force) ? forcedNote(force)
        : allowed && restricted.length < tools.length ? 'Tools available for this step: ' + restricted.join(', ') + '.' : null;
      // The note is stored in the transcript, not only in this request: the next request then
      // repeats the same prefix and the replayed thinking blocks stay bound to their conversation.
      if (note && !focused) appendNote(messages, note);
      const msgs = JSON.parse(JSON.stringify(focused ?? messages));
      if (note && focused) appendNote(msgs, note);
      const last = msgs[msgs.length - 1];
      if (typeof last.content === 'string') last.content = [{ type: 'text', text: last.content }];
      last.content[last.content.length - 1].cache_control = { type: 'ephemeral' };
      const resp = await request({ model, ...(adaptiveThinking(model) ? { thinking: { type: 'adaptive', ...(boundThinking(model) ? { block_binding: { prefix_mismatch_behavior: 'drop_block' } } : {}) } } : {}),
        ...(level && level !== 'auto' ? { output_config: { effort: level } } : {}), max_tokens: answerLimit(OUTPUT_LIMITS.anthropic[stageFor(active, role)], active, role), system: sys, tools, messages: msgs });
      const uses: ToolUse[] = claudeToolUses(resp);
      side = !!focused && uses.length > 0;
      if (!focused) messages.push({ role: 'assistant', content: resp.content });
      if (!focused && !uses.length && resp.stop_reason === 'max_tokens') messages.push({ role: 'user', content: 'Your last answer was cut off. Keep reasoning shorter and call the tool now.' });
      const u = resp.usage || {};
      return {
        uses, receipt: typeof resp.id === 'string' ? resp.id : undefined, ...(resp.stop_reason === 'refusal' ? { stop: 'refusal' as const } : {}),
        usage: { input_tokens: Number(u.input_tokens || 0), output_tokens: Number(u.output_tokens || 0), cache_read_input_tokens: Number(u.cache_read_input_tokens || 0), cache_creation_input_tokens: Number(u.cache_creation_input_tokens || 0) },
      };
    },
    results(rs, note) {
      if (side) { side = false; messages.push({ role: 'user', content: focusedNote(rs, note) }); return; }
      const content: any[] = rs.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.content, ...(r.is_error ? { is_error: true } : {}) }));
      if (note) content.push({ type: 'text', text: note });
      messages.push({ role: 'user', content });
    },
    say(text) { side = false; messages.push({ role: 'user', content: text }); },
    replaceSource(block, replacement) {
      // Editing a turn that precedes thinking blocks would change their conversation. Keep the
      // cached source instead; the storyboard is saved and later turns read it at the cache rate.
      if (active.brains && messages.some(m => m.role === 'assistant' && Array.isArray(m.content) && m.content.some((b: any) => b.type === 'thinking' || b.type === 'redacted_thinking'))) return;
      messages[0].content = messages[0].content.replace(block, replacement);
    },
    show(text, images) {
      side = false;
      messages.push({ role: 'user', content: [{ type: 'text', text }, ...images.map((data) => ({ type: 'image', source: { type: 'base64', media_type: data.startsWith('data:') ? data.slice(5, data.indexOf(';')) : 'image/jpeg', data: data.startsWith('data:') ? data.slice(data.indexOf(',') + 1) : data } }))] });
    },
  };
}

// Gemini generateContent with function declarations. Model turns are stored unchanged so
// their thought signatures return with the next request; focused repairs run as side requests.
function geminiConversation(system: string, contents: any[], model: string, active: Active, request: (body: any) => Promise<any>, effort?: string, role: Role = 'single'): Conversation {
  let side = false;
  let calls: { id: string; name: string; native: boolean }[] = [];
  return {
    async turn(force, focused, allowed) {
      // Stable declarations keep the implicit cache prefix; a forced step names its one function.
      const tools = toolsFor(active, role);
      const level = effortFor(active, role, effort);
      const forced = !!force && tools.some(t => t.name === force);
      const declarations = geminiTools(tools);
      const restricted = allowed ? tools.filter(t => allowed.has(t.name)).map(t => t.name) : [];
      const note = !forced && allowed && restricted.length < tools.length ? 'Tools available for this step: ' + restricted.join(', ') + '.' : null;
      // Stored in the transcript like the Claude note, so the next request repeats this turn as sent.
      if (note && !focused) {
        const last = contents.at(-1);
        if (last?.role === 'user' && Array.isArray(last.parts)) { if (last.parts.at(-1)?.text !== note) last.parts.push({ text: note }); }
        else contents.push({ role: 'user', parts: [{ text: note }] });
      }
      const request_contents = geminiContents(focused ?? contents);
      const tail = request_contents.at(-1);
      if (note && focused && tail?.role === 'user') tail.parts.push({ text: note });
      const resp = await request({ systemInstruction: { parts: [{ text: system }] }, contents: request_contents,
        ...(declarations ? { tools: declarations, toolConfig: { functionCallingConfig: forced ? { mode: 'ANY', allowedFunctionNames: [force] } : { mode: 'AUTO' } } } : {}),
        generationConfig: { maxOutputTokens: answerLimit(OUTPUT_LIMITS.gemini[stageFor(active, role)], active, role), ...(level && level !== 'auto' ? { thinkingConfig: { thinkingLevel: level.toUpperCase() } } : {}) } });
      const candidate = resp.candidates?.[0];
      const parts: any[] = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
      calls = parts.filter(p => p.functionCall?.name).map((p, i) => ({ id: typeof p.functionCall.id === 'string' && p.functionCall.id ? p.functionCall.id : `gemini-${contents.length}-${i}`, name: p.functionCall.name, native: !!p.functionCall.id }));
      const uses: ToolUse[] = parts.filter(p => p.functionCall?.name).map((p, i) => ({ id: calls[i].id, name: p.functionCall.name, input: p.functionCall.args ?? {} }));
      side = !!focused && uses.length > 0;
      if (!focused && parts.length) contents.push({ role: 'model', parts });
      if (!focused && !uses.length && candidate?.finishReason && candidate.finishReason !== 'STOP')
        contents.push({ role: 'user', parts: [{ text: `Your last answer stopped early (${String(candidate.finishReason).slice(0, 40)}). Keep reasoning shorter and call the tool now.` }] });
      const blocked = !candidate && resp.promptFeedback?.blockReason;
      return { uses, usage: geminiUsage(resp.usageMetadata), receipt: typeof resp.responseId === 'string' ? resp.responseId : undefined, ...(blocked || candidate?.finishReason === 'SAFETY' ? { stop: 'refusal' as const } : {}) };
    },
    results(rs, note) {
      if (side) { side = false; contents.push({ role: 'user', parts: [{ text: focusedNote(rs, note) }] }); return; }
      const parts: any[] = rs.map(r => {
        const call = calls.find(c => c.id === r.id);
        return { functionResponse: { ...(call?.native ? { id: r.id } : {}), name: call?.name ?? 'unknown', response: r.is_error ? { error: r.content } : { content: r.content } } };
      });
      if (note) parts.push({ text: note });
      contents.push({ role: 'user', parts });
    },
    say(text) { side = false; contents.push({ role: 'user', parts: [{ text }] }); },
    replaceSource(block, replacement) {
      // The first turn is stored as {role, content} until it is sent; later turns use parts.
      const head = contents[0];
      if (typeof head?.content === 'string') { head.content = head.content.replace(block, replacement); return; }
      const first = head?.parts?.[0];
      if (first && typeof first.text === 'string') first.text = first.text.replace(block, replacement);
    },
    show(text, images) { side = false; contents.push({ role: 'user', parts: [{ text }, ...images.map(imagePart)] }); },
  };
}

// OpenAI Responses API (tool calling for current GPT models goes through it). Output items are fed back as input.
function openaiConversation(system: string, input: any[], model: string, effort: string, active: Active, request: typeof openaiResponse, onProgress?: (message: string) => Promise<void>, role: Role = 'single'): Conversation {
  const fnTools = (a: Active) => toolsFor(a, role).map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.input_schema }));
  return {
    async turn(force, focused, allowed) {
      // reasoning tokens count against max_output_tokens, so leave room for high effort
      const tools: any[] = fnTools(active).filter(t=>!allowed || allowed.has(t.name));
      const research = role !== 'drawing' && active.ws && !active.drawing;
      if (research) tools.push({ type: 'web_search', search_context_size: WEB_SEARCH_CONTEXT, user_location: { type: 'approximate', country: 'TH', city: 'Bangkok', region: 'Bangkok', timezone: 'Asia/Bangkok' } });
      const resp = await openai({ model, instructions: system, input: focused ?? input, tools, reasoning: { effort: effortFor(active, role, effort) ?? effort }, ...(research ? { include: ['web_search_call.action.sources'] } : {}),
        max_output_tokens: answerLimit(role === 'writing' ? OUTPUT_LIMITS.openai.writing : OUTPUT_LIMITS.openai[stageFor(active, role)], active, role),
        parallel_tool_calls: false, max_tool_calls: Math.max(1, Math.min(3, MAX_WEB_SEARCH - (active.searches || 0))),
        tool_choice: force ? { type: 'function', name: force } : 'auto' }, onProgress, request);
      const out: any[] = resp.output || [];
      input.push(...out);
      const uses: ToolUse[] = out.filter((o) => o.type === 'function_call').map((o) => {
        let args: any = {};
        try { args = JSON.parse(o.arguments || '{}'); } catch { args = resp.status === 'incomplete' ? { __truncated: true } : { __invalid_json: String(o.arguments || '').slice(0, 200) }; }
        return { id: o.call_id, name: o.name, input: args };
      });
      if (resp.status === 'incomplete' && !out.some((o) => o.type === 'function_call')) {
        input.push({ role: 'user', content: 'Your last answer was cut off. Keep reasoning shorter and call the tool now.' });
      }
      const u = resp.usage || {};
      // input_tokens includes cache reads and, on newer models, cache writes billed at their own rate.
      // Older drafts keep the base accounting (cache writes stay in input_tokens).
      const cached = Number(u.input_tokens_details?.cached_tokens || 0), written = active.brains ? Number(u.input_tokens_details?.cache_write_tokens || 0) : 0;
      const web = {...extractWebEvidence(out),collected_at:webObservedAt(resp)};
      return { uses, receipt: typeof resp.id === 'string' ? resp.id : undefined, web: web.searches || web.sources.length ? web : undefined, usage: { input_tokens: Math.max(0, Number(u.input_tokens || 0) - cached - written), output_tokens: Number(u.output_tokens || 0), cache_read_input_tokens: cached, cache_creation_input_tokens: written } };
    },
    results(rs, note) {
      for (const r of rs) input.push({ type: 'function_call_output', call_id: r.id, output: (r.is_error ? 'ERROR: ' : '') + r.content });
      if (note) input.push({ role: 'user', content: note });
    },
    say(text) { input.push({ role: 'user', content: text }); },
    replaceSource(block, replacement) { input[0].content = input[0].content.replace(block, replacement); },
    show(text, images) {
      input.push({ role: 'user', content: [{ type: 'input_text', text }, ...images.map((data) => ({ type: 'input_image', image_url: data.startsWith('data:') ? data : `data:image/jpeg;base64,${data}` }))] });
    },
  };
}

// Exported for wire-level tests of every provider and reasoning level; not used by routes.
export const plannerAdapters = { openai: openaiConversation, anthropic: anthropicConversation, gemini: geminiConversation };

/** The instructions of a one-minute clip, fitted to the length that the owner chose. A story in one world has its own. */
export const systemPrompt = (a: Active, mode: 'name_story' | 'general' = 'name_story', directionVersion:0|1=0, visualVersion:0|1=0) =>
  a.world ? worldInstructions({series: SERIES_TAG, today: `${todayIso()} (Thai year ${nowBkk().getUTCFullYear() + 543})`, length: clipLength(a.target_seconds), research: researchRule(), opening: mode === 'general' ? '' : a.again ? WORLD_NAME_AGAIN : WORLD_NAME_STORY, counted: !a.again}) :
  fitPrompt(oneMinuteInstructions(a, mode, directionVersion, visualVersion), clipLength(a.target_seconds), a.lemo ? 'lemo' : 'classic');
function researchRule() {
  const ce = nowBkk().getUTCFullYear(), be = ce + 543;
  return `## Research rule (the owner's standing instruction — non-negotiable)
- Every fact, number and story condition must come from pages you retrieve in THIS session. Use OpenAI Web Search FIRST (built-in web_search, or openai_search for an Anthropic writer). read_page defaults to an exact source read through OpenAI. Firecrawl is ONLY a fallback for deeper text extraction after that exact URL has already been attempted through OpenAI; set use_firecrawl=true and explain the missing evidence in fallback_reason. Start with ONE selected source, never bulk extraction. A durable 25-credit maximum applies cumulatively to the entire Research Job, across endpoints, retries and rewrites. Each call reserves its maximum cost before dispatch; calls are sequential. On insufficient budget, stop Firecrawl and ask the owner for an explicit budget increase, or continue using verified OpenAI evidence. Never assume permission. Unpriced operations, PDF parsing, X/Twitter, provider enrichment and agents are disabled. Reuse cached results and preserve original URLs.
- Always look for the MOST RECENT data that exists. Put the year in queries (${ce} / ${be}, or ${ce - 1} / ${be - 1}) and search in Thai and English.
  Prefer primary/official sources (สำนักงานสถิติแห่งชาติ, ministries, Bank of Thailand, WHO, World Bank, UN, OECD, DataReportal, peer-reviewed papers,
  reputable news citing them). Confirm exact figures on the key pages before you use them.
- Record when each source was published. If the newest available figure is older than ${MAX_YEARS} years (e.g. a census done every 10 years),
  you must say so in that source's freshness_note (why nothing newer exists), and say the year on screen or in narration.
- Never invent numbers. If something cannot be found, build the story from what you did find, or present it explicitly as an assumption
  (claims kind "assumption", and say "สมมติ" in the narration and on screen). A "what if" scenario must be built on real conditions you found.
- Sources may only be URLs you actually retrieved. Prefer 3–7 strong sources.`;
}
// The best clip answers an uncounted nickname this way. Ending on "nobody knows" gives viewers no answer at all.
const UNCOUNTED_NAME = `If nobody publishes a count (nicknames are not registered), say so in one phrase and give ONE assumption with simple arithmetic from a sourced population figure ("สมมติเล่นๆ ถ้าคนไทยทุกหนึ่งพันคน มี X หนึ่งคน"): say "สมมติ" in the narration and on screen and record it as a claim of kind "assumption". Then let viewers guess a related figure you can cite, reveal it as the payoff (or use the payoff of the requested story) and close by asking for a friend's name. "Unknown" is never the payoff.`;
const NAMED_SHOTS = 'Studio refuses a plan of this series with a shot that names nobody: every shot names X or another person of the story in characters, also where only their hand, their cup or their empty chair is seen.';
// The next film about the same person. Viewers have heard the count.
const WORLD_NAME_AGAIN = `- THE NAME: this series tells stories of people who carry a name, and the main person has the requested name X. An earlier film has asked already how many people are called X. Do not ask or count again, also where the topic still holds that question: only what follows it there is the story. Segment 1 says the name X in the middle of the new situation. ${NAMED_SHOTS}`;
const WORLD_NAME_STORY = `- THE NAME: this series asks how many people carry a name. The main person of the story has the requested name X. Segment 1 asks คนชื่อ X ในประเทศไทย มีกี่คน from inside the world, where somebody has a reason to ask it, and the answer belongs to the story that follows. ${NAMED_SHOTS} Use the newest official count when one exists and name its year; never present an invented count as fact. ${UNCOUNTED_NAME}`;
function oneMinuteInstructions(a: Active, mode: 'name_story' | 'general', directionVersion:0|1, visualVersion:0|1) {
  const be = nowBkk().getUTCFullYear() + 543;
  const research = researchRule();
  // Lemo scripts are checked at their measured rate. Classic and Parallax keep their own estimate.
  const measured = a.lemo && !a.parallax;
  const narration = `## Retention rules (the owner's standing rules — checked automatically; narration runs at about ${measured ? `${LEMO_CPS} Thai characters per second without spaces` : `${CPS} Thai characters per second`})
- HOOK in the first ${HOOK_SECS} seconds: segment 1 has beat "hook", ≤ ${measured ? HOOK_CHARS : HOOK_SECS * CPS} characters, and grabs attention immediately
  (a provocative question, a shocking number, a bold claim, or a mini-cliffhanger). No greetings, no "วันนี้เราจะมาดู…".
- RE-HOOK at least every ${REHOOK_SECS} seconds: mark segments that pull attention back with beat "rehook" (a new question, twist, "แต่เดี๋ยวก่อน…",
  surprising number, quiz, cliffhanger, reveal tease, pattern interrupt). The gap between the start of one hook/rehook and the next must be
  ≤ ${REHOOK_SECS} s, and from the last one to the closing segment too. Give rehook segments a visual change as well (new set, new scene type, a stamp…),
  and make something appear on their FIRST words (e.g. a headline timed to the first word) so the screen changes exactly when the re-hook is spoken.
- END with interaction: the last segment has beat "cta" and asks a specific question viewers want to answer in the comments
  (a choice, a guess, their own experience, a name to research next), and its scene is an outro or puts that question on screen.
- Other beats: "info" (facts), "payoff" (the answer/reveal).${measured ? '\n' + STORY_LIMITS : ''}
Tone: curious, playful, clear, never preachy; facts must stay accurate. Avoid medical/legal/financial advice beyond what sources say, politics
taking sides, and content about private individuals.

## Narration rules (script[].text) — read by Thai text-to-speech
- Natural spoken Thai, short phrases separated by single spaces (each space-separated phrase becomes one subtitle chunk; ≤ 28 characters per phrase).
- NO digits, %, or symbols: write numbers as Thai words (หกสิบห้าล้าน, ยี่สิบเอ็ดเปอร์เซ็นต์, ปีสองพันห้าร้อยหกสิบแปด or ปีสองห้าหกแปด).
- Brand/English names in Thai script (ไลน์, ยูทูบ, ติ๊กต็อก). Total narration 450–1000 Thai characters.
- segment ids: short lowercase ascii. Every segment has "beat": hook | rehook | info | payoff | cta.`;
  const captions = `## Captions
captions: facebook, instagram, tiktok, youtube (title-style, ≤ 90 chars), twitter (≤ 260 chars). Thai, hook + the quiz question or key fact,
one short "อ้างอิง:" line naming the main sources and years, 5–8 hashtags including #จะเกิดอะไรขึ้นถ้า #รู้หรือไม่ (instagram/tiktok may have more).`;
  if (a.lemo) {
    const opening=mode==='general'
      ? 'Open on the actual topic. A character-free explanation is valid. Names of authors and experts are attribution.'
      : a.parallax ? 'Open with คนชื่อ X ในประเทศไทย มีกี่คน using the requested name. Give the newest verified count or explain honestly that it is unknown; cite the source year and never invent a count. Continue into the requested story.'
      : `Open with คนชื่อ X ในประเทศไทย มีกี่คน using the requested name, answer it and continue into the requested story. Use the newest official count when one exists and cite its source year; never present an invented count as fact. ${UNCOUNTED_NAME}`;
    return `You plan Thai short films for "${SERIES_TAG}". Today is ${todayIso()} (Thai year ${be}). Design a 45–75 second 1080×1920 film.
${research}
For sources[].published use the actual publication date or year. If none can be verified, use a different dated source or remove the unsupported factual claim. Never substitute its access date. Use empty sources for clearly fictional stories with no factual claims. For health content verify original sources, distinguish personal advice from medical facts, and preserve uncertainty.
${narration}
${opening}
Treat the opening frame as the cover: plan a legible Thai headline and the scene's main subject visible from the start. Keep the same identity for recurring subjects and show the actual examples described in the narration.
${directionVersion===1?directionPrompt('lemo'):''}
${captions}
Work through the available tools. Use plan_story to save the script, shots, character_notes and creative direction. When the storyboard is ready, call submit_episode with title_th, angle, sources, claims and captions. The rendering worker makes the visuals after owner approval.`;
  }
  let prompt = `You are the head writer and researcher of a Thai short-video channel. Series tag: "${SERIES_TAG}".
Today is ${todayIso()} (Thai year ${be}). Every clip is a 1080x1920 vertical video, 45–75 seconds, narrated in Thai by a synthetic voice,
with bespoke code-drawn motion graphics. Read the story, direct every shot and draw every scene and cast member for THIS episode.
Use code and the canvas toolkit below; do not call image generation services or use stock footage. Reference photos guide likeness, never become the background.

${research}

## Story — vary it every episode (the owner finds a fixed pattern boring)
Pick the format that suits the topic best AND differs from the recent episodes listed in the user message. Formats ("format" field):
${Object.entries(FORMATS).map(([k, f]) => `- ${k}: ${f.how}`).join('\n')}
Also vary the scene types and their order, the sets (locations) and the cast from recent episodes; do not reuse a recent episode's scene sequence.
A quiz is one tool among many, not a fixed step.

${narration}

## Scenes (scenes[]) — one per segment, same seg id; prefer 6–8 concise shots and reusable art helpers
Each scene: {"seg", "type", "bg", ...template fields, optional common fields}. Timing fields ("at", "*_at", countdown entries) must be a word or
short phrase copied EXACTLY from that segment's narration (it fires when that word is spoken). On-screen text may use digits and is short
(≤ 22 characters per line). Vary bg between consecutive scenes. bg: ${BGS.join(', ')}.
Every scene MUST be type "custom", including the opening and closing. Draw the setting, props, characters, diagrams and action yourself with the canvas toolkit below.
Common optional overlays: "headline": {"text","at"}, "sub": {"text","at","color"}, "stamp": {"text","at","color"}, "note": {"text"}, "confetti": {"at"}.
No fixed scene layouts or preset sets. Vary shot scale, framing, setting, blocking and motion according to the narration and storyboard.

## Characters (cast)
Define 1–4 people in "cast", each with "name", "portrait_description" and "portrait_code". Call c.person("name", x, y, size, mood, talk) in scenes.
Draw a distinct face AND full body, not a generic chibi with different clothes. For uploaded people, study the labelled reference image: face silhouette, jaw/chin,
relative eye spacing and shape, brows, nose, lips, ears, hairline, hair volume, glasses, body proportions, clothes, colours and visible distinguishing details.
Preserve the same identity throughout the episode; reuse each cast member's portrait_code whenever that character appears and show only characters relevant to that shot. Do not infer identity, ethnicity, health or hidden details.
Likeness is a stylised interpretation, not a guaranteed exact copy. Describe uncertainty where the reference is small or obscured.
portrait_code (≤9000 chars) is standalone Python def draw(c,t,p): using the same canvas shapes below. Canonical head centre (0,0), head width about 200,
full silhouette within x=-160..160, y=-140..370, feet near y=370. Draw on transparency (no background); c.person/c.cat/c.grad are forbidden inside portraits.
Use c.mood (sleep = closed eyes) and c.talk (0..1) to animate the face; t is seconds, p is normalised talk. Portrait code cannot call top-level art helpers.
Draw every arm and leg with c.limb, never as a fixed shape: only then can the figure walk, climb, fall or shiver. x2, y2, a = c.limb(part, x, y, color, w=40, outline=None) bends that limb for the act of the moment and returns its hand or foot with the angle there.
In this order: c.limb("leg_l", -34, 214, trousers, 46) and c.limb("leg_r", 34, 214, trousers, 46) with a shoe at each (x2, y2); c.limb("arm_l", -62, 128, sleeve, 38) with a hand; the body, about x=-72..72, y=92..238; c.limb("arm_r", 62, 128, sleeve, 38) with a hand; the head last. An animal on four legs draws its own legs.
Use enough facial geometry to reflect the reference. Every invented character also needs bespoke portrait_code. Optional legacy clothing fields may be included.
## Cover + opening (the owner's standing rule for EVERY clip)
Every clip has a main character: cast[0]. Its "name" is the name the clip is about. The cover image reads "คนนี้ชื่อ “<name>”" with that character, so cast[0].name must be a real, speakable Thai name or nickname (≤ 14 characters).
If the owner's topic starts with "คนชื่อ X ในประเทศไทย มีกี่คน", then cast[0].name = X. If the topic gives no name, pick a common Thai name that fits the story. If the topic says "แล้วต่อด้วยเรื่อง: Y", Y is the story that follows the opener; if there is no Y, choose a fresh story angle yourself.
If the owner picked saved characters (see below) they come first in cast: cast[0] is the first of them and its name is the one used in the opener and on the cover.
The clip OPENS with that question, then the story follows:
- segment 1 (beat "hook"): the question itself, e.g. "คนชื่อ X ในประเทศไทย มีกี่คน?" — it must contain the name and the word "ประเทศไทย".
- segment 2: the answer — how many people in Thailand have that name (or rank/share if only that exists). This number is research: search with OpenAI Web Search for the NEWEST data (official registry/DOPA statistics,
  national name rankings, news, academic work), take the latest year available, and cite it in sources with its "published" year. Never present an invented count as fact.
  ${UNCOUNTED_NAME}
- then continue into the story/topic with the usual formats, re-hooks and CTA. A claim in "claims" must mention the name and cover the count.
Optional "cover": {"name": (default cast[0].name), "line": (≤ 28 chars, the bottom hook line on the cover; default = the title)}.
Show the main character BIG in the opening custom scene with c.person(cast[0].name as a literal string, ..., size=240 or larger) and a headline with the question,
so viewers see clearly who "this person" is in the first seconds (like the cover).

## Characters in EVERY frame, acting out the context (the owner's standing rule)
Every custom scene must actually draw at least one named cast member with c.person("name", ...). The mint cat mascot is optional.
The cast acts the narration out with its whole body (act in c.person) and its face, not only by standing and talking. Show uploaded characters clearly in at least a third of the shots.
Do not paste a static portrait on the same background throughout. Use c.cue("word") to align reveals and movement to the narration.

## Pace (the owner wants it faster)
The voice runs fast (about ${CPS.toFixed(1)} characters per second). Write punchy narration: short phrases, active verbs, no filler or
repetition, a fresh fact, number or twist every few seconds.

## Music follows the story (the owner's rule)
Choose "music" (mood: ${Object.keys(MUSIC).join(', ')}) and "music_brief": {"tempo_bpm" 60–150, "instruments" (2–4, English), "feel" (one English line about
this story's emotion and setting)}. Fit THIS story and the visual style (e.g. pixel_art → chiptune, retro_anime → 80s city pop, claymation → quirky stop-motion
woodwinds, risograph → indie lo-fi, ps2 → early-2000s game soundtrack). Do not default to fast or hyped: calm or touching stories get slower, softer music,
tense ones tense music, comedy gets comedic music. Vary the music from recent episodes.

## Sound
sfx: up to 10 cues {"sfx", "seg", "at" (word from that segment), "gain" 0.3–0.7}. "sfx" is a library sound (${Object.keys(SFX).join('|')})
or "custom" with "prompt" (English, ≤ 100 chars, a sound that belongs to THIS story, e.g. "paper train whistle", "robot beeping happily") and "duration" 0.5–4 s
(at most ${MAX_CUSTOM_SFX} custom). Pick sounds that match what is happening on screen and in the story; they do not all have to be fast or punchy —
quiet moments can have soft sounds or none. Avoid the same set of sounds as every other episode.

## Custom scene art — draw THIS story's own pictures with code (type "custom")
Draw everything the story is actually ABOUT (a monkey stealing glasses, a temple,
a jeep, a market stall, a flood, a giant coin) you draw yourself, new for this story, with a tiny shape toolkit. Nothing is pre-drawn: if the story
has a monkey you build the monkey. This is still code only (no images, no AI art); the visual style (claymation, lego, ...) is applied on top.
Use "custom" for EVERY scene. Put the shared drawing functions of the story in top-level "art" (≤ 9000 chars,
defined ONCE and reused by every custom scene so the monkey looks the same in each scene), and per scene {"seg", "type": "custom", "code": "def draw(c, t, p): ..."}
(≤ 6000 chars; it may call the functions from "art"). A custom scene still accepts headline / sub / stamp / note / confetti and the "at" cues like the others.
Scene 1 is also custom: stage a new opening with the hero, not a fixed template.
draw(c, t, p): c = the canvas, t = seconds since the scene started, p = 0..1 progress through the scene. Frame is 1080 x 1920 px, origin top-left;
keep the subject inside y 330–1380 (the headline sits above, the subtitles below). Redraw everything every frame: paint the background FIRST
(c.grad sky/wall, ground, far things), then mid things, then the subject, then details.
Canvas methods (colours: (r,g,b) tuples, "#ff8800", or white black red orange yellow green teal blue purple pink brown tan gray sky cream; alpha 0..1):
- c.grad(top, bottom, y0=0, y1=1920) vertical gradient band; c.rect(x, y, w, h, color, r=0, alpha=1, outline=None, ow=6) (r = corner radius)
- c.circle(x, y, r, color, alpha, outline, ow); c.ellipse(x, y, rx, ry, color, rot=0, alpha, outline, ow); c.poly([(x,y),...], color, alpha, outline, ow)
- c.blob(x, y, rx, ry, color, seed=0, bump=0.14, alpha, outline, ow) soft irregular shape (bushes, clouds, fur, rocks)
- c.line(x0, y0, x1, y1, color, w=8); c.path([(x,y),...], color, w=8, alpha=1, smooth=False, closed=False) (smooth=True rounds the corners: tails, limbs, vines);
  c.arc(x, y, r, a0, a1, color, w=8) angles in degrees (0 = right, 90 = down)
- c.push() / c.pop() save/restore the transform; c.move(x, y), c.rotate(deg), c.scale(s) or c.scale(sx, sy) apply to everything drawn after (build a figure around (0,0), then move/scale/rotate it)
- c.text(x, y, "short text", size=64, color="white", stroke=6, at=None) (≤ 60 chars, Thai ok, for signs and labels; at=c.cue("word") lets it arrive at that word)
- c.person("name", x, y, size=240, mood="normal", talk=0, *, act="stand", at=0, face=1) draws a cast member with their uploaded look: (x, y) is the head centre and the body extends about 1.85 x size below it;
  moods normal|happy|shock|think|sleep. Always write act=, at= and face= by name. act = what the body does from second at on, or a list: act=[(0, "walk"), (c.cue("ล้ม"), "fall")]; face=-1 looks left. Acts: ${ACTS.join('|')}
- c.meter(kind, x, y, w, h, value, color=None, label=None, bad="low") draws a finished gauge centred on (x, y), lying or standing like its box; value 0..1 or timed levels [(0, .9), (c.cue("ลดลง"), .3)] that ease, show what was lost or gained and warn near the bad end: bad="high" for risk, heat, debt or stress. Kinds: ${GAUGES.join('|')}
- c.cat(x, y, size=160, mood="normal") draws the channel's mint cat mascot (moods normal|happy|shock|worried)
- c.cue("word") = seconds from the scene start until that word is spoken in the narration: time reveals to it, e.g. k = ease_out((t - c.cue("ลิง")) * 2.5)
Helpers: sin(deg) cos(deg) tan(deg) atan2(y,x) sqrt hypot pi floor ceil lerp(a,b,x) clamp(x,a,b) ease(x) ease_out(x) osc(t, period, amp) pingpong(t, period)
key(t, [(0, a), (c.cue("word"), b, "anticipate"), ...]) = the value at t between timed points (numbers, tuples or colours; the way to each: linear ease in out back anticipate spring bounce hold)
rnd(i) (0..1, repeatable) noise(x) mix(c1,c2,x) shade(color, k) (k>0 lighter, k<0 darker) rgb(r,g,b) range len min max abs round int float sum enumerate zip list sorted.
At top level, use ONLY function definitions and literal constant assignments: no calls, calculations, loops or computed default arguments. Put executable work inside draw or helper functions. The code is checked and a sandbox runs it. Allowed: def, if/else, for (at most 2 loops nested; range up to 300), assignments, arithmetic, f-strings, lists/tuples/dicts, lambda.
NOT allowed (the check rejects them): import, while, class, try, with, global, print, open, anything starting with "_", "**" except small integer powers, string .format.
Make it good: build each figure from many shapes (≥ 20 for the main subject), outline main shapes (outline=shade(color,-0.4)), shade with a lighter belly/highlight and a darker
side, give creatures eyes, ears and a mouth, keep the main subject big (≥ 350 px). Things move because something happens to them, each in its own way: wind up, act, overshoot, settle (key); heavy ones slowly, light ones quickly. Do not let everything pop in or bob with osc().
Stay under ~600 shapes per frame. Example of the pattern (shorten, do not copy):
art: def monkey(c, x, y, s, t, mood):\n  fur = rgb(150,98,60)\n  c.push(); c.move(x, y - 30*s*abs(sin(200*t))); c.scale(s)\n  c.path([(60,120),(140,90),(170,20),(130,-30)], fur, 22, 1, True)\n  c.ellipse(0, 90, 70, 90, fur); c.circle(0, -30, 70, fur); c.ellipse(0, -14, 50, 44, rgb(236,196,156))\n  c.ellipse(-22,-38,7,8,"black"); c.ellipse(22,-38,7,8,"black")\n  c.pop()
scene code: def draw(c, t, p):\n  c.grad(rgb(255,196,120), rgb(255,236,190))\n  s = c.cue("ลิง")\n  monkey(c, key(t, [(s, 1250), (s + .7, 640, "back")]), 1120, 2.1, t, "happy")\n  c.person("ตั้ม", 250, 780, 250, act=[(0, "walk"), (s + .5, "hide")])

## Visual style
Every episode is drawn in one visual style (all code-drawn): ${STYLE_NAMES.map((k) => `${k} (${STYLES[k].en})`).join('; ')}.
Set "style". The user message says whether the owner fixed it; otherwise pick the one that suits the story best and differs from the last two episodes.

${captions}

## Process
1. Plan, then research (several queries, Thai + English, newest year first) and confirm the key figures on the actual pages.
2. Write the complete narration and shot plan FIRST. Call plan_story with script, shots and character_notes. Each shot describes what is seen, action, camera and cast names.
3. After plan_story succeeds, draw ONE small asset per turn. Call draw_character once per cast member, save_art once for shared helpers, then draw_scene once per shot. Never write the whole episode's artwork in one response. Work is checkpointed after each asset; reuse saved assets and only change the broken one.
   Keep each frame cheap to draw: favor a small number of shapes and bounded loops. Avoid repetitive background detail or expensive effects on every frame.
4. Call submit_episode with narration and metadata (sources,claims,captions,music etc), OMIT script/cast/scenes/art because saved narration and artwork are assembled by the server. For corrections to existing narration or shots, call revise_story with ONLY the affected segment IDs and changed fields, then draw only its reported missing scenes. Omitted segments keep their exact saved narration and shot details. Do not rewrite unchanged shots or append notes such as \"keep the saved drawing\" to their action fields. Use plan_story again only for structural changes (adding, removing or reordering segments), copying all unchanged fields exactly. Repair a character's appearance with draw_character; its shared portrait is reused across scenes and must pass preview review again.
A real retrieved source is required for factual context. If no nickname counts are available, state that honestly and label any estimate as an assumption; read_page remains available to verify supporting context (e.g. population data or monkeys), and fiction must stay labelled as fiction. Do not erase sources or redesign art merely to repair metadata. Do not continue broad web research after planning. When a source fails provenance, read_page opens the exact URL via the available provider; do not invent a replacement URL.
5. Inspect the preview frames sent after submission and repair individual assets with draw_character/draw_scene/save_art. Resubmit metadata without reprinting all drawings. The worker renders all scenes; inspect its preview images against the original references and narration. Correct likeness, composition and action before resubmitting. Only inspected, successfully rendered art can become ready.
Reply only through tools.`;
  if (mode === 'general') {
    const start = prompt.indexOf('## Cover + opening');
    const end = prompt.indexOf('## Pace', start);
    prompt = prompt.slice(0,start) + `## General storytelling mode
Open with a question, surprising supported fact or a problem about THIS topic. Never invent a person's nickname or ask how many people share it.
When the recurring-character policy is OFF and no reference character is selected, choose people, animals, objects, environments, diagrams and visual metaphors according to each narrated scene or concrete example. There is no mandatory protagonist, mascot or human; use cast: [] and shots.characters: [] for character-free shots. Keep the identity of story characters when they return, without forcing them into unrelated scenes. When recurring-character policy is ON, follow that policy and keep its same presenter in every shot alongside the actual example visuals.
Introduce the actors needed to depict the story or illustrative example, including people or animals when relevant. A source author's name (e.g. Dr Michael Breus) is attribution, not an instruction to create a protagonist or portrait.
Draw every shot from its own narration and storyboard; show the relevant subject clearly and animate the explanation. The cover is a topical frame and title, never the name-series cover.

` + prompt.slice(end);
    prompt = prompt.replace('Define 1–4 people', 'If characters are needed, define 0–4 people or animals')
      .replace('Scene 1 is also custom: stage a new opening with the hero, not a fixed template.', 'Scene 1 is custom: draw a topical opening; a human is optional.');
    prompt += `\nOwner supplied source text is unverified input. Retrieve the original source and cross-check factual claims. For health content, distinguish an expert's suggested routine from established clinical evidence; do not generalize precise quantities or hormonal timings to everyone. Do not diagnose viewers. Preserve uncertainties without repeating disclaimers in every sentence.`;
  }
  prompt += `
## Opening frame is the cover (all new clips)
The first video frame at t=0 is also the cover shown in Studio and selected in Buffer. There is no separate cover artwork and no frozen intro.
Draw the main subject fully visible, at full size and opacity, from t=0. For name stories show cast[0] large; for general stories show the relevant subject (a human is optional).
Draw a short readable Thai headline from t=0 with c.text, within x=100..980 and y=300..620. Keep the main subject inside x=100..980, y=650..1450 so profile crops remain readable.
Do not gate the subject/headline on c.cue, p, or positive t; no fade-in, scale-from-zero, blank lead-in or one-second still. Start subtle motion immediately and let narration run on its normal timeline.
The first shot's t starts at the video's start (0 seconds); c.cue still gives the matching narration time. Other scenes use their normal local narration time.
Use the same headline in thumbnail.title. The first preview of the opening shot is the exact frame at 0 seconds: inspect it for a complete subject, readable headline and safe crop before accepting the draft.`;
  if(directionVersion===1){
    prompt=prompt.replace('Pick the format that suits the topic best AND differs from the recent episodes listed in the user message.', 'Choose a format that serves one continuous causal story. Recent episodes are inspiration for variety, never a reason to break this story’s continuity.');
    prompt=prompt.replace("Also vary the scene types and their order, the sets (locations) and the cast from recent episodes; do not reuse a recent episode's scene sequence.", 'Vary scene settings, framing, scale and relevant characters across the episode according to the narration and storyboard. Cut to the concrete example or demonstration being described, with a clear logical bridge to the next shot. Preserve the identity of returning characters and props.');
    prompt=prompt.replace('Vary bg between consecutive scenes.', 'Vary the visual scene across segments: use a new setting, action setup, viewpoint or explanatory demonstration when the narration advances. Do not lock the whole clip to one background.');
    prompt=prompt.replace('Give rehook segments a visual change as well (new set, new scene type, a stamp…)', 'Let each rehook show the next causal step or discovery in the same central question');
    prompt=prompt.replace('repetition, a fresh fact, number or twist every few seconds.', 'repetition. Advance the same question with a consequence, attempt or discovery every few seconds; do not switch to unrelated facts or statistics.');
    prompt=prompt.replace('Do not paste a static portrait on the same background throughout.', 'Draw the concrete example in its own setting and animate its relevant actors, props and actions. A standing presenter next to a card does not replace the narrated example.');
    prompt=prompt.replace('Sources may only be URLs you actually retrieved. Prefer 3–7 strong sources.', 'Sources may only be URLs you actually retrieved. Use the minimum credible original sources needed to support the factual claims; two strong sources can be enough. Do not pad references or read publication years aloud just to satisfy a quota. Clearly labelled fictional events in an example are hypothetical, not additional empirical claims requiring invented citations.');
    const soundStart=prompt.indexOf('## Sound\n'),soundEnd=prompt.indexOf('## Custom scene art',soundStart);
    prompt=prompt.slice(0,soundStart)+`## Sound\nUse the motivated sound-design policy below. Cached library effects: ${Object.keys(SFX).join('|')}. Custom effects need an English prompt and duration 0.5–4 seconds.\n\n`+prompt.slice(soundEnd);
    prompt+='\n\n'+directionPrompt();
  }
  if(visualVersion===1){
    prompt=prompt.replace('No fixed scene layouts or preset sets. Vary shot scale, framing, setting, blocking and motion according to the narration and storyboard.', 'Use the classic motion layouts and relevant preset sets described below; combine them with bespoke drawings of this story.');
    prompt=prompt.replace('Draw a short readable Thai headline from t=0 with c.text, within x=100..980 and y=300..620.', 'Use the engine headline or graphic hook lines for the opening title; the first title is already visible at t=0. Do not duplicate it in c.text.');
    prompt=prompt.replace('Draw a distinct face AND full body, not a generic chibi with different clothes.', 'Draw a clean expressive cartoon face AND full body with readable silhouettes and a consistent identity; use simple rounded proportions like the earlier channel cartoons.');
    prompt+='\n\n'+presentationPrompt();
  }
  return prompt+'\n\n'+motionPrompt();
}

const CONTINUITY_TOOL = {type:'object',additionalProperties:false,required:['from','to'],properties:{from:{type:'string',minLength:5,maxLength:300},to:{type:'string',minLength:5,maxLength:300}}};
const MOTION_BEATS_TOOL = {type:'array',minItems:2,maxItems:5,items:{type:'object',additionalProperties:false,required:['start','end','action','purpose'],properties:{start:{type:'number',minimum:0,maximum:1},end:{type:'number',minimum:0,maximum:1},action:{type:'string',minLength:8,maxLength:300},purpose:{type:'string',minLength:8,maxLength:300}}}};
const SUBJECTS_TOOL = {type:'array',minItems:1,maxItems:8,items:{type:'object',additionalProperties:false,required:['id','description'],properties:{id:{type:'string',pattern:'^[a-z0-9_]{1,24}$'},description:{type:'string',minLength:8,maxLength:300}}}};
// A separate Classic drawing brain approves the reviewed previews with this tool. Studio
// then checks the artwork with the writing brain's saved metadata.
const APPROVE_ARTWORK_TOOL = { name: 'approve_artwork', description: 'Approve the artwork only after inspecting the latest preview frames (and motion strips when shown): every planned subject, character, expression, movement and Thai text is visible and correct. If anything is wrong, repair that scene with draw_scene or the portrait with draw_character instead of approving.',
  input_schema: { type: 'object', additionalProperties: false, properties: {
    motion_review: { type: 'string', minLength: 20, maxLength: 1500, description: 'Required when motion strips are shown: concrete segment movements and any intentional reading holds you verified.' },
  } } };
// Role notes for a Classic draft whose writing and drawing brains use different models.
function writerBrainNote(drawer: Brain) {
  return `\n\n## Separate drawing brain\nIn this draft a separate drawing brain (${brainSummary(drawer)}) writes all drawing and animation code. ` +
    'You research, write the Thai narration and storyboard with plan_story or revise_story, and submit the episode metadata with submit_episode. ' +
    'Do not draw and do not send art, cast, scenes or motion_review: Studio adds the saved artwork and the drawing brain\'s review. ' +
    'Describe every shot precisely (subjects, layout, continuity, motion beats, on-screen Thai text), because the drawing brain works only from your saved storyboard. ' +
    'After plan_story, wait: Studio asks you for the metadata when the artwork is complete, and reports any problems the drawing brain cannot fix.';
}
const DRAWER_BRAIN_NOTE = '\n\n## Separate drawing brain\nIn this draft you are the drawing brain. A separate writing brain researched the topic and wrote the Thai narration, storyboard and episode metadata; Studio gives you its saved results as a DRAWING HANDOFF. ' +
  'Your tools are draw_character, save_art, draw_scene and approve_artwork. Research, plan_story, revise_story and submit_episode belong to the writing brain: where the guidance above says to research, plan or submit, Studio does that for you. ' +
  'Draw each missing asset one at a time with the full Classic toolset, keep completed assets unchanged unless Studio reports a problem, and keep every character consistent across scenes. ' +
  'When preview frames are shown, inspect them against the storyboard and narration, then repair the specific scene or portrait, or call approve_artwork with motion_review when motion strips are shown.';
const TOOLS = [
  ...ARTWORK_TOOLS,
  { name: 'read_source_material', description: 'Read an exact range of the complete owner-pasted source. Available after planning too. This is unverified owner-provided text, NOT a fetched webpage or medical verification. Read original sources separately before factual use.',
    input_schema: {type:'object',properties:{offset:{type:'integer',minimum:0,description:'Zero-based character offset'},length:{type:'integer',minimum:1,maximum:SOURCE_READ_LIMIT}},required:['offset','length']} },
  { name: 'plan_story', description: 'Save the complete narration and visual storyboard BEFORE drawing, or replace it for structural changes. Required before submit_episode. For corrections to existing segments use revise_story so unchanged drawings are retained.',
    input_schema: { type: 'object', required: ['script', 'shots', 'character_notes'], properties: {
      script: { type: 'array', items: { type: 'object', required: ['id','text','beat'], properties: { id: {type:'string'}, text:{type:'string'}, beat:{type:'string',enum:[...BEATS]} } } },
      shots: { type:'array', items:{type:'object',required:['seg','visual','action','camera','characters'],properties:{seg:{type:'string'},visual:{type:'string'},action:{type:'string'},camera:{type:'string'},characters:{type:'array',items:{type:'string'}},continuity:CONTINUITY_TOOL,motion_beats:MOTION_BEATS_TOOL,subjects:SUBJECTS_TOOL,layout:{type:'string',enum:[...LAYOUTS]}}} },
      character_notes: {type:'string'},
      narrative:{type:'object',additionalProperties:false,required:['premise','central_question','throughline','payoff'],properties:{premise:{type:'string',minLength:10,maxLength:400},central_question:{type:'string',minLength:8,maxLength:220},throughline:{type:'string',minLength:10,maxLength:400},payoff:{type:'string',minLength:10,maxLength:400}}},
      sound_policy:{type:'object',additionalProperties:false,required:['mode'],properties:{mode:{type:'string',enum:['designed','quiet']},owner_quote:{type:'string',maxLength:250}}}
    } } },
  { name: 'revise_story', description: 'Repair only named existing segments in the saved storyboard. Send only changed fields. Other narration, shots, portraits and shared helpers stay saved. Changed segments need their scene drawn again. Cannot add/remove/reorder segments; use plan_story for structural changes.',
    input_schema: {type:'object',required:['segments'],additionalProperties:false,properties:{segments:{type:'array',minItems:1,maxItems:14,items:{type:'object',required:['seg'],additionalProperties:false,properties:{
      seg:{type:'string',pattern:'^[a-z0-9_]{1,24}$'},text:{type:'string',minLength:3,maxLength:500},beat:{type:'string',enum:[...BEATS]},
      visual:{type:'string',minLength:10,maxLength:1200},action:{type:'string',minLength:3,maxLength:600},camera:{type:'string',minLength:3,maxLength:300},characters:{type:'array',maxItems:4,items:{type:'string',minLength:1,maxLength:20}},continuity:CONTINUITY_TOOL,motion_beats:MOTION_BEATS_TOOL,subjects:SUBJECTS_TOOL,layout:{type:'string',enum:[...LAYOUTS]}
    }}}}} },
  {
    name: 'openai_search',
    description: 'Primary research using OpenAI Web Search. Use before any Firecrawl fallback. Returns retrieved evidence and source URLs.',
    input_schema: {type:'object',properties:{query:{type:'string'}},required:['query']},
  },
  {
    name: 'read_page',
    description: 'Read one source with OpenAI first. ONLY after this exact URL was attempted and evidence remains insufficient, request deeper Firecrawl extraction with use_firecrawl=true and fallback_reason. Cached responses are free. The entire Research Job has a strict 25-credit Firecrawl budget; no automatic increase.',
    input_schema: { type:'object', properties:{url:{type:'string'},use_firecrawl:{type:'boolean'},fallback_reason:{type:'string',description:'What specific evidence is missing after the OpenAI exact-page read?'}},required:['url']},
  },
  {
    name: 'submit_episode',
    description: 'Submit the finished episode. Returns problems to fix, or ok.',
    input_schema: {
      type: 'object',
      required: ['title_th', 'angle', 'sources', 'claims', 'captions', 'music'],
      properties: {
        title_th: { type: 'string', description: 'clip title, ≤ 60 chars' },
        format: { type: 'string', enum: Object.keys(FORMATS) },
        art: { type: 'string', description: 'Shared scene drawing helpers, maximum 9000 characters' },
        angle: { type: 'string', description: 'one sentence: the story angle and why it is interesting (Thai)' },
        script: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' }, beat: { type: 'string', enum: [...BEATS] } }, required: ['id', 'text', 'beat'] } },
        scenes: { type: 'array', items: { type: 'object' } },
        sources: { type: 'array', items: { type: 'object', properties: {
          url: { type: 'string' }, title: { type: 'string' }, publisher: { type: 'string' }, published: { type: 'string', description: 'YYYY-MM-DD, YYYY-MM or YYYY of the data/publication' },
          claim: { type: 'string' }, methodology: { type: 'string' }, confidence: { type: 'string', enum: ['high', 'medium', 'low'] }, limitations: { type: 'string' },
          freshness_note: { type: 'string' } }, required: ['url', 'publisher', 'published', 'claim', 'confidence'] } },
        claims: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, source_ids: { type: 'array', description: 'Zero-based indices into the sources array, not citation numbers. If sources has one entry, cite it with [0]. Only reference sources that support this claim.', items: { type: 'integer', minimum: 0 } },
          kind: { type: 'string', enum: ['fact', 'assumption', 'opinion'] } }, required: ['text', 'source_ids', 'kind'] } },
        captions: { type: 'object', properties: { facebook: { type: 'string' }, instagram: { type: 'string' }, tiktok: { type: 'string' }, youtube: { type: 'string' }, twitter: { type: 'string' } },
          required: ['facebook', 'instagram', 'tiktok', 'youtube', 'twitter'] },
        sfx: { type: 'array', items: { type: 'object', properties: { sfx: { type: 'string' }, seg: { type: 'string' }, at: { type: 'string' }, gain: { type: 'number' },
          prompt: { type: 'string' }, duration: { type: 'number' }, purpose:{type:'string',minLength:8,maxLength:240},n:{type:'integer',minimum:0},offset:{type:'number',minimum:-0.5,maximum:2} }, required: ['sfx', 'seg', 'at'] } },
        motion_review:{type:'string',minLength:20,maxLength:1500,description:'After viewing motion strips/report: explain concrete segment movements and any intentional reading holds; diagnostics do not prove semantic animation quality.'},
        music: { type: 'string', enum: Object.keys(MUSIC) },
        music_brief: { type: 'object', properties: { tempo_bpm: { type: 'integer' }, instruments: { type: 'string' }, feel: { type: 'string' } } },
        style: { type: 'string', enum: STYLE_NAMES },
        cast: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, hairstyle: { type: 'string' }, hair_color: { type: 'string' },
          skin: { type: 'string' }, top: { type: 'string' }, top_color: { type: 'string' }, bottom: { type: 'string' }, bottom_color: { type: 'string' },
          glasses: { type: 'string' }, accessories: { type: 'array', items: { type: 'string' } }, accessory_color: { type: 'string' }, portrait_code: {type:'string'}, portrait_description: {type:'string'} }, required: ['name','portrait_code','portrait_description'] } },
        thumbnail: { type: 'object', properties: { seg: { type: 'string' }, title: { type: 'string' } } },
        cover: { type: 'object', properties: { name: { type: 'string' }, line: { type: 'string' } } },
      },
    },
  },
];

// ---------------------------------------------------------------- validation of a draft
// a colour is a name from the lists above or an exact [r,g,b] (cast made from a photo)
const Colour = z.union([z.string(), z.array(z.number().int().min(0).max(255)).length(3)]);
export const Draft = z.object({
  recurring_character: z.boolean().optional(),
  presenter_kind: z.enum(['legacy','cat','context']).optional(),
  story_mode: z.enum(['name_story','general']).optional(),
  storyboard: Storyboard.optional(),
  motion_review:z.string().trim().min(20).max(1500).optional(),
  target_seconds: z.number().int().positive().optional(),   // the clip length that the owner chose, set by the server; none = the default
  title_th: z.string().min(4).max(90),
  angle: z.string().default(''),
  format: z.string().default(''),
  script: z.array(z.object({ id: z.string().regex(/^[a-z0-9_]{1,24}$/), text: z.string().min(3).max(500), beat: z.enum(BEATS).default('info') })).min(4).max(MAX_SCENES),
  scenes: z.array(z.object({ seg: z.string(), type: z.enum(TEMPLATES), code: z.string().max(6000).optional() }).passthrough()).min(1),
  art: z.string().max(9000).default(''),   // shared drawing helpers for this story's "custom" scenes (engine/artkit.py)
  sources: z.array(z.object({
    url: z.string().url(), title: z.string().optional(), publisher: z.string().default(''), published: z.string().default(''), claim: z.string().default(''),
    methodology: z.string().optional(), confidence: z.enum(['high', 'medium', 'low']).default('medium'), limitations: z.string().optional(), freshness_note: z.string().optional(),
  })).min(1).max(15),
  claims: z.array(z.object({ text: z.string(), source_ids: z.array(z.number().int().min(0)).default([]), kind: z.enum(['fact', 'assumption', 'opinion', 'community']).default('fact') })).min(1),
  captions: z.object({ facebook: z.string(), instagram: z.string(), tiktok: z.string(), youtube: z.string(), twitter: z.string() }),
  sfx: z.array(z.object({ sfx: z.string(), seg: z.string(), at: z.string(), gain: z.number().min(0).max(1.2).default(0.5),
    prompt: z.string().max(140).optional(), duration: z.number().min(0.5).max(4).optional(),purpose:z.string().trim().max(240).optional(),n:z.number().int().min(0).optional(),offset:z.number().min(-0.5).max(2).optional() })).max(MAX_SOUNDS).default([]),
  music: z.string().default('playful'),
  music_brief: z.object({ tempo_bpm: z.number().min(60).max(150).optional(), instruments: z.string().max(160).optional(), feel: z.string().max(200).optional() }).optional(),
  style: z.string().optional(),
  music_mode: z.enum(['default', 'ai']).optional(),
  cast: z.array(z.object({
    name: z.string().min(1).max(20), portrait_code: z.string().max(9000).optional(), portrait_description: z.string().max(2500).optional(), hairstyle: z.string().optional(), hair_color: Colour.optional(), skin: Colour.optional(),
    top: z.string().optional(), top_color: Colour.optional(), bottom: z.string().optional(), bottom_color: Colour.optional(),
    glasses: z.string().optional(), accessories: z.array(z.string()).optional(), accessory_color: Colour.optional(),
    inner_color: Colour.optional(), shoes_color: Colour.optional(), frame_color: Colour.optional(), pattern: z.string().optional(), pattern_color: Colour.optional(),
    backdrop: z.string().max(220_000).optional(),   // photo background of a photo character, set by the server, never by the brain
  })).max(4).default([]),
  cover_mode: z.literal('opening_frame').optional(), // server-set after generation; legacy drafts keep their cover
  thumbnail: z.object({ seg: z.string().optional(), title: z.string().optional() }).optional(),
  cover: z.object({ name: z.string().max(20).optional(), line: z.string().max(40).optional() }).optional(),
});
export type DraftT = z.infer<typeof Draft>;

const TIME_KEYS = new Set(['at', 'highlight_at', 'icon_at', 'verdict_at']);
function timingRefs(node: any, out: string[] = []) {
  if (Array.isArray(node)) node.forEach((x) => timingRefs(x, out));
  else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (TIME_KEYS.has(k) && typeof v === 'string') out.push(v);
      else if (k === 'countdown' && Array.isArray(v)) v.forEach((x) => typeof x === 'string' && out.push(x));
      else if (typeof v === 'object') timingRefs(v, out);
    }
  }
  return out;
}
function iconRefs(node: any, out: string[] = []) {
  if (Array.isArray(node)) node.forEach((x) => iconRefs(x, out));
  else if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) {
    if (k === 'icon' && typeof v === 'string') out.push(v);
    else if (typeof v === 'object') iconRefs(v, out);
  }
  return out;
}

// After the owner edits narration, a timing word that is gone only moves that animation to its approximate position.
const SOFT = /timing word|sfx .*word/;
// The owner's own edits are never blocked by storytelling rules; they are shown as warnings instead.
const OWNER_SOFT = /clip length|timing word|sfx .*word|hook|re-hook|beat "cta"|both use|is used \d+ times|format|scene sequence|action|main character big|must be seen big|opening question|claim about how many/;
const isOwnerSoft = (problem:string) => !/^(?:presentation |direction |storyboard |recurring (?:reference )?character )/.test(problem) && OWNER_SOFT.test(problem);

// problems: must be fixed. warnings: shown to the owner, do not block.
export type Recent = { format: string; types: string[]; title: string; style?: string; music?: string };

// Estimated start time of every segment (seconds), using the same speed as the credit estimate plus a short pause per segment.
export function timing(script: { text: string }[]) {
  let t = 0;
  return script.map((s) => { const start = t; const dur = s.text.replace(/\s+/g, '').length / CPS; t += dur + 0.35; return { start, dur, end: start + dur }; });
}

/** The hook, re-hook and closing rules of a Classic script. They need nothing drawn, so a plan can be checked with them. */
function retentionProblems(script: { id: string; text: string; beat: string }[]): StoryProblem[] {
  const problems: StoryProblem[] = [];
  const add = (en: string, th: string) => { problems.push({ en, th }); };
  const tm = timing(script), first = script[0], last = script[script.length - 1];
  if (first.beat !== 'hook') add(`segment 1 (${first.id}) must have beat "hook"`, `ฉากแรก (${first.id}) ยังไม่ใช่ช่วงฮุค`);
  if (tm[0].dur > HOOK_SECS + 0.2) add(`the hook "${first.id}" takes about ${tm[0].dur.toFixed(1)} s; it must land within ${HOOK_SECS} s (≤ ${HOOK_SECS * CPS} characters)`,
    `ฮุค (${first.id}) ยาวราว ${tm[0].dur.toFixed(1)} วินาที เกิน ${HOOK_SECS} วินาที`);
  if (last.beat !== 'cta') add(`the last segment (${last.id}) must have beat "cta" and ask viewers something to answer in the comments`,
    `ฉากสุดท้าย (${last.id}) ยังไม่ชวนคนดูคอมเมนต์`);
  const hooks = script.map((s, i) => ({ s, i })).filter((x) => x.s.beat === 'hook' || x.s.beat === 'rehook').map((x) => x.i);
  const marks = [...new Set([0, ...hooks.map((i) => tm[i].start), tm[tm.length - 1].start])].sort((x, y) => x - y);
  for (let k = 1; k < marks.length; k++) {
    const gap = marks[k] - marks[k - 1];
    if (gap <= REHOOK_SECS + 0.5) continue;
    const from = script.find((_, i) => Math.abs(tm[i].start - marks[k - 1]) < 1e-6)?.id ?? 'the start';
    add(`no re-hook for ${gap.toFixed(1)} s after "${from}" (about ${marks[k - 1].toFixed(0)}–${marks[k].toFixed(0)} s); add a "rehook" segment so there is one at least every ${REHOOK_SECS} s`,
      `หลังฉาก ${from} ไม่มีช่วงดึงกลับนาน ${gap.toFixed(1)} วินาที (ไม่ควรเกิน ${REHOOK_SECS})`);
  }
  return problems;
}

export function checkDraft(d: DraftT, seen: Map<string, Seen> | null, recent: Recent[] = [], opts: { requiredNames?: string[]; bespoke?: boolean; ownerNote?:string; allowPendingMotionReview?:boolean } = {}) {
  const problems: string[] = [], warnings: string[] = [];
  const bespoke = opts.bespoke || !!d.storyboard || d.recurring_character === true;
  const general = d.story_mode === 'general';
  const directed = d.storyboard?.direction_version === 1;
  problems.push(...directionProblems(d,opts.ownerNote,opts.allowPendingMotionReview));
  if (d.storyboard && (d.storyboard.story_mode || 'name_story') !== (d.story_mode || 'name_story')) problems.push('story mode must match the saved storyboard');
  if (bespoke) {
    if (!d.storyboard) problems.push('Call plan_story before drawing the episode');
    else problems.push(...validateStoryboardDraft(d.storyboard, d));
    if (d.storyboard) { const referenceProblem = referencePresenterProblem(d.storyboard, d.recurring_character === true, opts.requiredNames?.[0]); if (referenceProblem) problems.push(referenceProblem); }
    for (const c of d.cast) if (!c.portrait_code || !/def\s+draw\s*\(\s*c\s*,\s*t\s*,\s*p\s*\)/.test(c.portrait_code)) problems.push(`cast ${c.name}: bespoke portrait_code must define def draw(c,t,p):`);
  }
  const ids = d.script.map((s) => s.id);
  if (new Set(ids).size !== ids.length) problems.push('script ids must be unique');
  const customScenes = d.scenes.filter((x: any) => x.type === 'custom') as any[];
  if (customScenes.length < 2) problems.push('use at least 2 "custom" scenes: draw what this story is about with code (see "Custom scene art")');
  for (const cs of customScenes) {
    if (typeof cs.code !== 'string' || cs.code.length < 30 || !/def\s+draw\s*\(\s*c\s*,\s*t\s*,\s*p\s*\)/.test(cs.code)) problems.push(`custom scene ${cs.seg}: "code" must define def draw(c, t, p):`);
  }
  if (customScenes.length && !(d.art || '').trim()) warnings.push('custom scenes without shared "art" helpers');
  const text = new Map(d.script.map((s) => [s.id, s.text]));
  for (const s of d.script) {
    if (/[0-9๐-๙%]/.test(s.text)) problems.push(`script ${s.id}: write numbers and % as Thai words (no digits or symbols): "${s.text.slice(0, 60)}"`);
    if (/[A-Za-z]{3,}/.test(s.text)) warnings.push(`script ${s.id}: English letters will be read by the Thai voice; Thai transliteration sounds better`);
    for (const ph of s.text.split(/\s+/)) if (ph.length > 40) warnings.push(`script ${s.id}: long phrase without spaces (subtitle will be long): "${ph.slice(0, 30)}…"`);
  }
  const length = clipLength(d.target_seconds), chars = d.script.reduce((n, s) => n + s.text.length, 0);
  if (length.seconds === DEFAULT_SECONDS) {
    if (chars < 350) problems.push(`narration is too short (${chars} characters); aim for 450–1000`);
    if (chars > 1200) problems.push(`narration is too long (${chars} characters); keep it under 1000 (about 75 seconds)`);
  } else {
    const off = lengthProblem(length, d.script, 'classic');
    if (off?.hard) problems.push(off.en);   // a little off is a note on the page of the draft (lengthNotice)
  }
  if (d.script.length > length.max_scenes) problems.push(`the draft has ${d.script.length} scenes; a clip of this length takes at most ${length.max_scenes}`);
  if (d.sfx.length > length.max_sounds) problems.push(`the draft has ${d.sfx.length} sound cues; a clip of this length takes at most ${length.max_sounds}`);
  const scenesBySeg = new Map(d.scenes.map((s) => [s.seg, s]));
  for (const id of ids) if (!scenesBySeg.has(id)) problems.push(`no scene for segment ${id}`);
  for (const sc of d.scenes) {
    if (!text.has(sc.seg)) { problems.push(`scene refers to unknown segment ${sc.seg}`); continue; }
    const t = normText(text.get(sc.seg)!);
    for (const a of timingRefs(sc)) if (normText(a) && !t.includes(normText(a))) problems.push(`scene ${sc.seg}: timing word "${a}" is not in that segment's narration`);
    for (const ic of iconRefs(sc)) if (!ICONS.includes(ic)) problems.push(`scene ${sc.seg}: unknown icon "${ic}"`);
    if ((sc as any).bg && !BGS.includes((sc as any).bg)) warnings.push(`scene ${sc.seg}: unknown bg "${(sc as any).bg}" (a default is used)`);
  }
  let custom = 0;
  for (const fx of d.sfx) {
    if (fx.sfx === 'custom') {
      custom++;
      if (!oneLine(fx.prompt, 140)) problems.push(`custom sfx at "${fx.at}" needs a "prompt" describing the sound`);
    } else if (!SFX[fx.sfx]) problems.push(`unknown sfx "${fx.sfx}" (use a library sound or "custom" with a prompt)`);
    if (!text.has(fx.seg)) problems.push(`sfx cue refers to unknown segment ${fx.seg}`);
    else if (!normText(text.get(fx.seg)!).includes(normText(fx.at))) problems.push(`sfx ${fx.sfx}: word "${fx.at}" is not in segment ${fx.seg}`);
  }
  if (custom > MAX_CUSTOM_SFX) problems.push(`${custom} custom sound effects; at most ${MAX_CUSTOM_SFX}`);
  if (d.style && !STYLES[d.style]) problems.push(`unknown style "${d.style}" (use ${STYLE_NAMES.join(', ')})`);
  const names = new Set(d.cast.map((c) => c.name));
  if (names.size !== d.cast.length) problems.push('cast names must be unique');
  for (const c of d.cast) {
    const bad: string[] = [];
    if (c.hairstyle && !HAIRSTYLES.includes(c.hairstyle)) bad.push(`hairstyle "${c.hairstyle}"`);
    if (typeof c.hair_color === 'string' && !HAIR_COLORS.includes(c.hair_color)) bad.push(`hair_color "${c.hair_color}"`);
    if (typeof c.skin === 'string' && !SKINS.includes(c.skin)) bad.push(`skin "${c.skin}"`);
    if (c.top && !TOPS.includes(c.top)) bad.push(`top "${c.top}"`);
    if (c.bottom && !BOTTOMS.includes(c.bottom)) bad.push(`bottom "${c.bottom}"`);
    for (const k of ['top_color', 'bottom_color', 'accessory_color'] as const) if (typeof c[k] === 'string' && !CLOTH.includes(c[k] as string)) bad.push(`${k} "${c[k]}"`);
    if (c.glasses && !['round', 'square', 'none'].includes(c.glasses)) bad.push(`glasses "${c.glasses}"`);
    for (const a of c.accessories || []) if (!ACCESSORIES.includes(a)) bad.push(`accessory "${a}"`);
    if (bad.length) problems.push(`cast ${c.name}: unknown ${bad.join(', ')}`);
  }
  // ---- cover + opening (owner's rule): main character = cast[0]; the clip opens with "how many people are named X in Thailand"
  if (!general && !d.cast.length) problems.push('cast[0] is required: the main character whose name is on the cover ("คนนี้ชื่อ …")');
  else if (!general) {
    const nm = d.cast[0].name;
    const first = d.script[0]?.text || '';
    if (!normText(first).includes(normText(nm)) || !first.includes('ไทย')) problems.push(`segment 1 must be the opening question "คนชื่อ ${nm} ในประเทศไทย มีกี่คน" (it needs the name "${nm}" and "ประเทศไทย")`);
    if (!d.claims.some((c) => normText(c.text).includes(normText(nm)))) problems.push(`add a claim about how many people in Thailand are named "${nm}" (with its source, or kind "assumption" when no official count exists)`);
    // the main character big on screen in the opening (like the cover)
    const sc0: any = d.scenes.find((x) => x.seg === d.script[0]?.id);
    if (!bespoke && sc0 && (sc0.type !== 'scenario' || (sc0.person?.who && sc0.person.who !== nm)))
      problems.push(`segment 1's scene must be type "scenario" showing the main character big: "person": {"who": "${nm}"} with the question as headline or bubble`);
  }
  // characters made from the owner's photos are shown big (scenario scenes), not only small in a corner
  const req = (opts.requiredNames || []).filter((n) => names.has(n));
  if (req.length && !bespoke) {
    const big = (d.scenes as any[]).filter((sc) => sc.type === 'scenario' && (req.includes(sc.person?.who) || req.includes(sc.person2?.who))).length;
    const need = Math.min(4, Math.ceil(d.scenes.length / 3));
    if (big < need) problems.push(`the owner's photo characters (${req.join(', ')}) must be seen big: use at least ${need} "scenario" scenes with one of them as "person" (now ${big})`);
  }
  if (bespoke) {
    if (!general && !personCalls(String(d.scenes.find(s => s.seg === d.script[0]?.id)?.code || '')).includes(d.cast[0]?.name)) problems.push('opening scene must draw the main cast member with c.person');
    for (const name of req) if (d.scenes.filter(s => personCalls(s.code || '').includes(name)).length < Math.ceil(d.scenes.length / 3)) problems.push(`show reference character ${name} clearly in at least a third of scenes`);
  }
  for (const sc of d.scenes as any[]) for (const k of ['person', 'person2']) {
    const who = sc[k]?.who;
    if (who && !names.has(who)) problems.push(`scene ${sc.seg}: ${k}.who "${who}" is not in cast`);
  }
  // ---- retention rules
  problems.push(...retentionProblems(d.script).map(p => p.en));
  // a hook or re-hook must change the picture the moment it starts: its first visual has to fire early in the segment
  for (const sg of d.script) {
    if (sg.beat !== 'hook' && sg.beat !== 'rehook') continue;
    const sc: any = d.scenes.find((x) => x.seg === sg.id);
    if (!sc) continue;
    const txt = normText(sg.text);
    const refs = timingRefs(sc).map((a) => txt.indexOf(normText(a))).filter((i) => i >= 0);
    const early = !refs.length || Math.min(...refs) <= 8 /* ≈ 0.7 s */ || ['hook', 'chat', 'scenario'].includes(sc.type) && !sc.headline;
    if (!early) problems.push(`scene ${sg.id} is a ${sg.beat} but nothing appears until later in the segment; time a headline, stamp or the first element to its first words`);
  }
  // ---- characters: one in every frame, moving with the context
  const acts: string[] = [];
  for (const sc of d.scenes as any[]) {
    if (sc.type === 'custom') {   // a custom scene draws its own characters in its code
      if (!general && !/c\.(person|cat)\s*\(/.test(String(sc.code || ''))) problems.push(`custom scene ${sc.seg}: draw a character in it with c.person("name", ...) or c.cat(...) (a character is in every scene)`);
      acts.push('');
      continue;
    }
    if (sc.cat === false) problems.push(`scene ${sc.seg}: "cat": false is not allowed; a character must be on screen in every scene`);
    const a = sc.cat && typeof sc.cat === 'object' ? sc.cat.action : undefined;
    const name = typeof a === 'string' ? a : a?.name;
    if (!name) { problems.push(`scene ${sc.seg}: give the character an "action" (cat.action {"name","at"}) that matches what is being said`); acts.push(''); continue; }
    if (!ACTIONS.includes(name)) problems.push(`scene ${sc.seg}: unknown action "${name}" (use ${ACTIONS.join(', ')})`);
    acts.push(name);
    const pa = sc.person?.action; const pn = typeof pa === 'string' ? pa : pa?.name;
    if (pn && !ACTIONS.includes(pn)) problems.push(`scene ${sc.seg}: unknown person action "${pn}"`);
  }
  for (let i = 1; i < acts.length; i++) if (acts[i] && acts[i] === acts[i - 1] && acts[i] !== 'idle') problems.push(`scenes ${d.scenes[i - 1].seg} and ${d.scenes[i].seg} give the character the same action "${acts[i]}"; vary the movement`);
  if (new Set(acts.filter((x) => x && x !== 'idle')).size < Math.min(4, d.scenes.filter((x: any) => x.type !== 'custom').length)) problems.push('use at least 4 different character actions across the episode');
  // ---- variety
  const types = d.script.map((s) => (d.scenes.find((x) => x.seg === s.id) as any)?.type).filter(Boolean) as string[];
  for (let i = 1; i < types.length; i++) if (types[i] === types[i - 1] && types[i] !== 'scenario' && types[i] !== 'custom') problems.push(`scenes ${d.script[i - 1].id} and ${d.script[i].id} both use "${types[i]}"; change one (avoid the same layout twice in a row)`);
  const counts = types.reduce((m: Record<string, number>, x) => ({ ...m, [x]: (m[x] || 0) + 1 }), {});
  for (const [k, n] of Object.entries(counts)) if (k !== 'custom' && n > (k === 'scenario' ? 5 : 2)) problems.push(`scene type "${k}" is used ${n} times; vary the layouts`);
  if (d.format && !FORMATS[d.format]) problems.push(`unknown format "${d.format}"`);
  if (!d.format) problems.push('set "format" to one of: ' + Object.keys(FORMATS).join(', '));
  const clash = recent.slice(0, 2).filter((r) => r.format && r.format === d.format);
  if (!directed && d.format && clash.length) problems.push(`format "${d.format}" was used in a recent episode ("${clash[0].title}"); choose a different format`);
  const sig = (xs: string[]) => xs.slice(0, 5).join('>');
  const same = recent.slice(0, 6).find((r) => r.types.length && sig(r.types) === sig(types));
  if (same && !bespoke && !directed) problems.push(`the scene sequence starts exactly like "${same.title}" (${sig(types)}); change the order or the layouts`);
  if (!MUSIC[d.music]) warnings.push(`unknown music mood "${d.music}" (playful is used)`);
  const thisYear = nowBkk().getUTCFullYear();
  d.sources.forEach((s, i) => {
    if (seen && !seen.has(normUrl(s.url))) problems.push(`source ${i} (${s.url}) was not retrieved with a search or page read in this session — research rule: only use pages you fetched`);
    const y = yearOf(s.published);
    if (!y) problems.push(`source ${i}: "published" needs the date or year of the data`);
    else if (thisYear - y > MAX_YEARS && !(s.freshness_note && s.freshness_note.trim().length >= 10)) {
      problems.push(`source ${i} is from ${y}: find newer data, or add freshness_note explaining why this is the latest available`);
    }
  });
  d.claims.forEach((c) => {
    if (c.kind === 'fact' && (!c.source_ids.length || c.source_ids.some((k) => k >= d.sources.length))) {
      const validRange = d.sources.length ? `0..${d.sources.length - 1}` : 'none (sources is empty)';
      problems.push(`fact without a valid source: "${c.text.slice(0, 80)}"; source_ids=${JSON.stringify(c.source_ids)} must contain zero-based indices into sources[]; valid range: ${validRange}. With one source, use [0]. Correct the metadata references to sources supporting this fact, or remove an unsupported fact. This index error does not mean an already retrieved URL needs fetching again.`);
    }
  });
  if (d.captions.twitter.length > 270) problems.push(`captions.twitter is ${d.captions.twitter.length} characters (max 270)`);
  return { problems: [...new Set(problems)], warnings: [...new Set(warnings)] };
}

// ---------------------------------------------------------------- draft -> episode package
// The maxima of a one-minute draft. Those of the other lengths follow from them (clip-length.ts).
const ONE_MINUTE_LIMITS = { max_input_tokens: MAX_INPUT_TOKENS, max_turns: MAX_TURNS, max_credits: DRAFT_MAX_CREDITS, max_output_tokens: OUTPUT_LIMITS };
/** The most voice, music and sound credits that a draft may use. */
const draftCredits = (d: { target_seconds?: number }) => lengthLimits(clipLength(d.target_seconds), ONE_MINUTE_LIMITS).max_credits;
export function sceneCode(d: DraftT) {
  const spec = { presentation_version:d.storyboard?.presentation_version || 0, opening_frame_cover: d.cover_mode === 'opening_frame', strict_art: !!d.storyboard, scenes: d.scenes, text: Object.fromEntries(d.script.map((s) => [s.id, s.text])), cast: d.cast, art: d.art || '' };
  return `"""Generated episode: scenes are data rendered by engine.templates (code-drawn templates, no images)."""\nimport json\nfrom engine.templates import build_scenes\n\nSPEC = json.loads(${JSON.stringify(JSON.stringify(spec))})\nSCENES = build_scenes(SPEC)\n`;
}

export function buildPackage(topic: string, d: DraftT, research: Seen[]) {
  const byUrl = new Map(research.map((r) => [normUrl(r.url), r]));
  const cues = new Map<string, any[]>();
  const customSfx = new Map<string, { prompt: string; duration: number }>();
  for (const fx of d.sfx) {
    let id = fx.sfx;
    if (fx.sfx === 'custom') {
      const prompt = oneLine(fx.prompt, 140);
      if (!prompt) continue;
      const full = `${prompt}, sound effect only, no music, no voice`;
      id = [...customSfx.entries()].find(([, v]) => v.prompt === full)?.[0] ?? `custom${customSfx.size + 1}`;
      if (!customSfx.has(id)) {
        if (customSfx.size >= MAX_CUSTOM_SFX) continue;
        customSfx.set(id, { prompt: full, duration: Math.min(4, Math.max(0.5, fx.duration ?? 1.5)) });
      }
    } else if (!SFX[id]) continue;
    if (!cues.has(id)) cues.set(id, []);
    cues.get(id)!.push({ seg: fx.seg, word: fx.at, n: fx.n ?? 0, offset: fx.offset ?? 0, gain: fx.gain ?? 0.5 });
  }
  const firstLine = (sc: any) => sc.headline?.text || sc.graphic?.lines?.[0]?.text || sc.lines?.[0]?.text || sc.question?.text || sc.statement?.text || sc.bubble?.text || '';
  const thumbSeg = d.thumbnail?.seg && d.script.some((s) => s.id === d.thumbnail!.seg) ? d.thumbnail.seg : d.script[0].id;
  return {
    topic, title_th: d.title_th.slice(0, 120), series_tag: SERIES_TAG,
    ...(exportedDirection(d) ? {direction:exportedDirection(d)} : {}),
    script: d.script,
    voice: { voice_id: VOICE_ID, model_id: 'eleven_v4', language_code: 'th', stability: 0.35, similarity_boost: 0.75, speed: VOICE_SPEED },
    // 'default' reuses the channel's default track (no music generation); the prompt is the fallback if that track cannot be found
    music: { source: d.music_mode === 'ai' ? 'generate' : 'default', prompt: musicPrompt(d), model_id: 'music_v1', volume: 0.28 },
    sfx: [...cues.entries()].map(([id, cs]) => ({ id, prompt: customSfx.get(id)?.prompt ?? SFX[id].prompt, duration: customSfx.get(id)?.duration ?? SFX[id].duration, cues: cs })),
    style: d.style && STYLES[d.style] ? d.style : 'classic',
    scene_code: sceneCode(d),
    storyboard: d.scenes.map((s: any) => ({ ...d.storyboard?.shots.find(x => x.seg === s.seg), seg: s.seg, visual: d.storyboard?.shots.find(x => x.seg === s.seg)?.visual || `template:${s.type}`, onscreen: firstLine(s), bg: s.bg ?? null, transition: s.motion?.enter ?? 'iris' })),
    sources: d.sources.map((s) => {
      const r = byUrl.get(normUrl(s.url));
      return { url: s.url, publisher: s.publisher, title: s.title || r?.title, published: s.published, collected: r?.collected || todayIso(), methodology: s.methodology,
        confidence: s.confidence, limitations: s.limitations, claim: s.claim, retrieved_via: r?.via === 'web' ? 'openai_web_search' : 'firecrawl', ...(s.freshness_note ? { freshness_note: s.freshness_note } : {}) };
    }),
    claims: d.claims,
    captions: d.captions,
    thumbnail: d.cover_mode === 'opening_frame'
      ? { mode: 'opening_frame' as const, seg: d.script[0].id, offset: 0, title: d.thumbnail?.title || d.title_th.slice(0, 40) }
      : { seg: thumbSeg, offset: 1.5, title: d.thumbnail?.title || d.title_th.slice(0, 40) },
    ...(d.cover_mode !== 'opening_frame' && d.story_mode !== 'general' && d.cast.length ? { cover: { who: d.cast[0].name, name: (d.cover?.name || d.cast[0].name).slice(0, 20), line: (d.cover?.line || d.thumbnail?.title || d.title_th).slice(0, 40) } } : {}),
    budget: { max_credits: draftCredits(d) },
  };
}

const NO_PRESENTER = 'เรื่องสั้นในโลกเดียวไม่มีผู้เล่าประจำคลิป กรุณาปิดตัวเลือกตัวละครต่อเนื่อง หรือเลือกรูปแบบเรื่องปกติ';
/** The sounds of a creative plan, as production receives them. */
const plannedSounds=(plan:CreativePlanT,settings:CreativeSettingsT)=>plan.scenes.flatMap(scene=>scene.sound.cues.map(c=>({id:scene.seg+'_'+c.id,prompt:c.prompt,duration:c.duration,model_id:settings.sfx_model,cues:[{seg:scene.seg,word:c.word,n:c.occurrence,offset:c.offset,gain:c.gain}],purpose:c.action})));
/** Validate the sounds that will actually be produced, after Creative replaces the legacy cues. The plan step uses the same rules: at
 * the end nobody can change a plan any more. How a sound is described is left to the schema of the plan, since "น้ำหก" says it all. */
export function creativePackageProblems(pkg:any, board:StoryboardT, ownerNote=''):string[] {
  const errors:string[]=[], actual:{seg:string;key:string;effect:string}[]=[];
  const scripts=new Map<string,string>(pkg.script.map((s:any)=>[s.id,s.text]));
  for(const fx of pkg.sfx)for(const cue of fx.cues){
    const text=scripts.get(cue.seg)||'',word=String(cue.word||'');
    let from=0,found=-1;
    if(word.trim())for(let n=0;n<=(cue.n||0);n++){found=text.indexOf(word,from);if(found<0)break;from=found+1;}
    if(found<0)errors.push(`Creative sound ${fx.id}: spoken anchor/occurrence is missing in ${cue.seg}`);
    const effect=String(fx.prompt||'').trim().toLowerCase().replace(/\s+/g,' ');
    actual.push({seg:cue.seg,effect,key:JSON.stringify([effect,cue.seg,word,cue.n||0,cue.offset||0])});
  }
  if(board.direction_version===1){
    let policy;
    try{policy=soundPolicy(board.sound_policy,ownerNote);}catch(e){errors.push(e instanceof Error?e.message:'Invalid sound policy');}
    if(policy?.mode==='designed'){
      if(new Set(actual.map(c=>c.key)).size<6)errors.push('Creative sound design needs at least 6 distinct motivated cues in the production plan');
      if(new Set(actual.map(c=>c.effect)).size<3)errors.push('Creative sound design needs at least 3 distinct sound effects in the production plan');
      if(new Set(actual.map(c=>c.seg)).size<Math.ceil(board.shots.length/2))errors.push('Creative sound design must cover at least half of the production shots');
    }
  }
  return errors;
}

/** How often the planner looks for a preview, every 1.5 seconds: two minutes, and longer for more scenes than a one-minute clip
 * has. The worker gives a check the same time (worker/motion_worker/artcheck.py, check_seconds). */
export const previewPolls = (scenes: number) => 80 + 8 * Math.max(0, scenes - 10);

// ---------------------------------------------------------------- the generator
type Deps = {
  plannerSession?: PlannerSession;
  plannerFetch?: typeof fetch;
  plannerNow?: () => number;
  models?: ModelSource;
  brainCatalog?: typeof classicCatalog;
  /** Ledger of the per-lineage USD cap (tests inject an in-memory store). */
  plannerSpend?: (db: PlannerDb) => SpendStore;
  guard: (c: Context, next: Next) => Promise<any>;
  putReference?: (key:string,bytes:Buffer,mime:string)=>Promise<void>;
  signAsset?: (key:string)=>Promise<string|null>;
  createJob: (body: any, idem: string | null) => Promise<{ status: number; body: any }>;
  estimateCredits: (p: unknown) => number;
  researchFreshness: (p: unknown) => string[];
  validate: (p: unknown) => string[];
};

// ---------------------------------------------------------------- characters from a photo
// The photo is only ANALYSED (vision) into the parameters the code-drawn chibi engine understands; nothing is generated from it.
type Look = { reference_description?: string; hairstyle: string; hair_color: number[]; skin: number[]; top: string; top_color: number[]; inner_color?: number[]; bottom: string; bottom_color: number[]; shoes_color?: number[]; frame_color?: number[];
  pattern?: string; pattern_color?: number[]; glasses: string; accessories: string[]; accessory_color: number[]; backdrop?: string };
export type PhotoResult = { look: Look; person_box: number[] | null };
const PATTERNS = ['none', 'stripes', 'plaid', 'dots'];
const BOX4 = { type: 'array', items: { type: 'integer' }, minItems: 4, maxItems: 4 };
const rgb = (v: any, d: number[]): number[] => (Array.isArray(v) && v.length >= 3 ? v.slice(0, 3).map((n) => Math.max(0, Math.min(255, Math.round(Number(n) || 0)))) : d);
const pick = (v: any, list: string[], d: string) => (list.includes(v) ? v : d);
const RGB3 = { type: 'array', items: { type: 'integer' }, minItems: 3, maxItems: 3 };
const LOOK_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['reference_description', 'person_visible', 'hairstyle', 'hair_color', 'skin', 'top', 'top_color', 'inner_color', 'bottom', 'bottom_color', 'shoes_color', 'frame_color', 'pattern', 'pattern_color', 'glasses', 'accessories', 'accessory_color', 'boxes'],
  properties: {
    reference_description: {type:'string', description:'Visible facial geometry, hairline, body proportions and distinctive clothing details; do not identify the person.'},
    person_visible: { type: 'boolean' },
    inner_color: RGB3, shoes_color: RGB3, frame_color: RGB3, pattern: { type: 'string', enum: PATTERNS }, pattern_color: RGB3,
    boxes: { type: 'object', additionalProperties: false, required: ['person', 'head', 'hair', 'torso', 'legs', 'shoes'],
      properties: { person: BOX4, head: BOX4, hair: BOX4, torso: BOX4, legs: BOX4, shoes: BOX4 } },
    hairstyle: { type: 'string', enum: HAIRSTYLES }, hair_color: RGB3, skin: RGB3,
    top: { type: 'string', enum: TOPS }, top_color: RGB3, bottom: { type: 'string', enum: BOTTOMS }, bottom_color: RGB3,
    glasses: { type: 'string', enum: ['round', 'square', 'none'] }, accessories: { type: 'array', items: { type: 'string', enum: ACCESSORIES } }, accessory_color: RGB3,
  },
};
const PHOTO_PROMPT = `You turn a photo of a person into the parameters of a flat, friendly cartoon character that is drawn by code. Look only at what is visible: the hair, the clothes, glasses, skin tone, accessories.
Do NOT identify the person or guess their name, age, ethnicity or health; describe the styling only.
- hairstyle: the closest of ${HAIRSTYLES.join(', ')} (helmet = a rounded bowl cut with a fringe, spiky = short upright hair, side_part, curly, bald, long, bob = chin length, ponytail, bun).
- hair_color, skin, top_color, bottom_color, accessory_color: [r,g,b] 0-255 read from the picture as the colour of the lit surface (not the shadow). skin is the lit skin tone of the face.
- top: blazer (jacket or suit), tshirt, hoodie, shirt (collared or buttoned), dress. bottom: pants, shorts or skirt (if only the upper body is visible, choose pants).
- glasses: round, square or none. accessories: any of ${ACCESSORIES.join(', ')} that are clearly visible (cap for a hat or cap, mustache, beard, earrings, headband, bow, bag for a visible bag strap; lashes only when stylised makeup stands out).
- inner_color: the shirt/turtleneck under a jacket (same as top_color when there is no outer layer). shoes_color: the shoes (grey when not visible). frame_color: the glasses frame colour (brown when no glasses).
- pattern: stripes, plaid or dots when the top clearly has that print, else none; pattern_color is the colour of the print lines/dots.
- boxes: where each part is in the picture as [x0, y0, x1, y1] integers 0-1000 (fractions of the image width/height, origin top-left). person = the whole visible body incl. hair; head = the face incl. forehead; hair = the visible hair mass only; torso = the top/jacket; legs = trousers/skirt/shorts; shoes = the shoes. Use [0,0,0,0] for a part that is not visible.
- reference_description: describe the visible face shape, jaw/chin, relative eyes/brows/nose/lips/ears, hairline, body silhouette and distinguishing visible details in up to 1200 characters. Record obscured features as uncertain; never invent them.
- If there is no person in the picture set person_visible to false and fill the rest with neutral values.`;

// Sample the real colours from the photo itself: the browser sends a 96x96 RGB grid (base64) of the same picture, and the boxes
// from the vision step say where to look. Pixel medians are more faithful than colours the model has to guess.
const GRID = 96;
export function sampleColour(grid: Buffer | null, box: any, mode: 'median' | 'lit', inner = 0.6): number[] | null {
  if (!grid || grid.length < GRID * GRID * 3 || !Array.isArray(box) || box.length < 4) return null;
  let [x0, y0, x1, y1] = box.map((v: number) => Math.max(0, Math.min(1000, Number(v) || 0)) / 1000);
  if (x1 - x0 < 0.02 || y1 - y0 < 0.02) return null;
  const mx = (x1 - x0) * (1 - inner) / 2, my = (y1 - y0) * (1 - inner) / 2;
  x0 += mx; x1 -= mx; y0 += my; y1 -= my;
  const px: number[][] = [];
  for (let y = Math.floor(y0 * GRID); y <= Math.min(GRID - 1, Math.ceil(y1 * GRID)); y++) for (let x = Math.floor(x0 * GRID); x <= Math.min(GRID - 1, Math.ceil(x1 * GRID)); x++) {
    const o = (y * GRID + x) * 3; px.push([grid[o], grid[o + 1], grid[o + 2]]);
  }
  if (px.length < 4) return null;
  const lum = (p: number[]) => p[0] * 0.3 + p[1] * 0.59 + p[2] * 0.11;
  let use = px;
  if (mode === 'lit') { use = [...px].sort((a, b) => lum(b) - lum(a)).slice(0, Math.max(3, Math.ceil(px.length * 0.6))); }   // the lit surface, not the shadow
  const med = (i: number) => { const v = use.map((p) => p[i]).sort((a, b) => a - b); return v[Math.floor(v.length / 2)]; };
  return [med(0), med(1), med(2)];
}
const near = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
// use the sampled colour unless it is wildly different from what the model saw (a wrong box), then keep the model's
export const prefer = (sampled: number[] | null, model: number[]) => (sampled && near(sampled, model) < 170 ? sampled : model);

export async function analyzePhoto(dataUrl: string, gridB64?: string): Promise<PhotoResult> {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(dataUrl);
  if (!m) throw new Error('รูปต้องเป็น JPG, PNG หรือ WebP');
  let raw: any;
  if (PROVIDER === 'openai') {
    const j: any = await openai({ model: MODEL, reasoning: { effort: 'low' }, max_output_tokens: 3000,
      input: [{ role: 'user', content: [{ type: 'input_text', text: PHOTO_PROMPT }, { type: 'input_image', image_url: dataUrl }] }],
      text: { format: { type: 'json_schema', name: 'character_look', strict: true, schema: LOOK_SCHEMA } } });
    const txt = j.output_text ?? (j.output || []).flatMap((o: any) => o.content || []).find((c: any) => c.type === 'output_text')?.text;
    raw = JSON.parse(String(txt || '{}'));
  } else {
    const j: any = await claude({ model: MODEL, max_tokens: 2000, messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } },
      { type: 'text', text: PHOTO_PROMPT + '\nReply with one JSON object only, with exactly these keys: ' + Object.keys(LOOK_SCHEMA.properties).join(', ') }] }] });
    const txt = (j.content || []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
    raw = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
  }
  if (raw.person_visible === false) throw new Error('ไม่เห็นคนในรูป ลองรูปที่เห็นหน้าและลำตัวชัดๆ');
  let grid: Buffer | null = null;
  try { if (gridB64) { const b = Buffer.from(gridB64, 'base64'); if (b.length === GRID * GRID * 3) grid = b; } } catch { grid = null; }
  const bx = raw.boxes || {};
  const hairM = rgb(raw.hair_color, [24, 24, 34]), skinM = rgb(raw.skin, [244, 207, 178]), topM = rgb(raw.top_color, [116, 122, 136]), botM = rgb(raw.bottom_color, [70, 100, 150]);
  // skin: the lower-middle of the face box avoids hair, brows and glasses
  const faceBox = Array.isArray(bx.head) && bx.head.length === 4 ? [bx.head[0] + (bx.head[2] - bx.head[0]) * 0.2, bx.head[1] + (bx.head[3] - bx.head[1]) * 0.5, bx.head[2] - (bx.head[2] - bx.head[0]) * 0.2, bx.head[3] - (bx.head[3] - bx.head[1]) * 0.08] : null;
  // hair: the top part of the hair box (the fringe/crown), where the hair is, not the forehead or the shoulders
  const hairTop = Array.isArray(bx.hair) && bx.hair.length === 4 ? [bx.hair[0], bx.hair[1], bx.hair[2], bx.hair[1] + (bx.hair[3] - bx.hair[1]) * 0.5] : null;
  const look: Look = {
    reference_description: String(raw.reference_description || '').slice(0, 1500),
    hairstyle: pick(raw.hairstyle, HAIRSTYLES, 'short'),
    hair_color: prefer(sampleColour(grid, hairTop, 'median', 0.7), hairM),
    skin: prefer(sampleColour(grid, faceBox, 'lit', 0.8), skinM),
    top: pick(raw.top, TOPS, 'tshirt'), top_color: prefer(sampleColour(grid, bx.torso, 'median', 0.5), topM),
    inner_color: rgb(raw.inner_color, topM),
    bottom: pick(raw.bottom, BOTTOMS, 'pants'), bottom_color: prefer(sampleColour(grid, bx.legs, 'median', 0.5), botM),
    shoes_color: prefer(sampleColour(grid, bx.shoes, 'median', 0.7), rgb(raw.shoes_color, [150, 135, 125])),
    frame_color: rgb(raw.frame_color, [120, 86, 60]),
    pattern: pick(raw.pattern, PATTERNS, 'none'), pattern_color: rgb(raw.pattern_color, [250, 250, 248]),
    glasses: pick(raw.glasses, ['round', 'square', 'none'], 'none'), accessories: (Array.isArray(raw.accessories) ? raw.accessories : []).filter((a: string) => ACCESSORIES.includes(a)).slice(0, 3),
    accessory_color: rgb(raw.accessory_color, [230, 70, 90]),
  };
  if (look.pattern === 'none') { delete look.pattern; delete look.pattern_color; }
  const pb = bx.person;
  const person_box = Array.isArray(pb) && pb.length === 4 && pb[2] - pb[0] > 30 && pb[3] - pb[1] > 30 ? pb.map((v: number) => Math.max(0, Math.min(1000, Math.round(Number(v) || 0)))) : null;
  return { look, person_box };
}

// The owner's photo characters are forced into the draft's cast with exactly their stored look.
type ReqChar = Chosen & { look: Look };
export function applyCast(d: DraftT, req: ReqChar[]): DraftT {
  if (!req?.length) return d.storyboard ? {...d, cast:d.cast.map(({backdrop,...c})=>c)} : d;
  const names = new Set(req.map((r) => r.name));
  const forced = req.map((r) => { const drawn = d.cast.find(c => c.name === r.name); const { backdrop, ...look } = r.look; return { ...drawn, name: r.name, ...look, portrait_code: drawn?.portrait_code, portrait_description: drawn?.portrait_description, ...(!d.storyboard && backdrop ? {backdrop} : {}) }; });
  const cast = [...forced, ...d.cast.filter(c => !names.has(c.name))].slice(0, 4);
  return { ...d, cast: d.storyboard ? cast.map(({backdrop,...c}) => c) : cast } as DraftT;
}

function draftWithCharacterPolicy(d: Record<string, any>, enabled: boolean, presenterKind: PresenterKind, version:0|1=0, ownerNote='', visualVersion:0|1=0): Record<string, any> {
  if(version===1 && !d.storyboard)throw new Error('directed draft requires a saved storyboard with narrative, continuity and motion beats');
  return {...withCharacterPolicy(d, enabled), presenter_kind:presenterKind, ...(d.storyboard ? {storyboard:withPresentationPolicy(withDepictionPolicy(withDirectionPolicy(withCharacterPolicy(d.storyboard, enabled),version,ownerNote),presenterKind==='context'),visualVersion)} : {})};
}

export function registerStudio(app: Hono, pool: pg.Pool, deps: Deps) {
  async function recentEpisodes(db: PlannerDb, excludeId?: string): Promise<Recent[]> {
    const r = await db.query(`SELECT id, draft FROM drafts WHERE draft IS NOT NULL AND status IN ('ready','submitted') AND id <> $1
      ORDER BY created_at DESC LIMIT 6`, [excludeId || '00000000-0000-0000-0000-000000000000']);
    return r.rows.map((x: any) => ({
      format: x.draft.format || '', title: x.draft.title_th || '', style: x.draft.style || 'classic', music: x.draft.music || '',
      types: (x.draft.script || []).map((sg: any) => (x.draft.scenes || []).find((sc: any) => sc.seg === sg.id)?.type).filter(Boolean),
    }));
  }

  const writeLog = async (db: PlannerDb, id: string, msg: string, status?: string) => {
    const written = await db.query(`UPDATE drafts SET log = log || $2::jsonb, status = COALESCE($3, status), updated_at = now() WHERE id = $1 AND removed_at IS NULL`,
      [id, JSON.stringify([{ at: new Date().toISOString(), msg }]), status ?? null]);
    if (written.rowCount === 0) throw Error('ร่างถูกลบแล้ว');
  };

  const log = (id: string, msg: string, status?: string) => writeLog(pool,id,msg,status);
  const spendStore = deps.plannerSpend ?? ((db: PlannerDb): SpendStore => new PgSpendStore(db));
  const spendLineageOf = (row: any) => String(row.creative?.spend_lineage || row.research_job_id || row.id);

  function prepareCreative(row:any){
    const settings=CreativeSettings.parse(row.creative.settings),board=Storyboard.parse(row.storyboard);
    const selection=chooseStyle(board.creative,settings,board.script);
    if(row.creative.selection?.selected.id!==selection.selected.id)throw Error('Style selection is stale');
    let pkg:any;
    if(settings.engine==='classic'){
      const d=Draft.parse(row.draft),checked=checkDraft(d,null,[],{ownerNote:row.note||'',requiredNames:(row.characters||[]).map((x:any)=>x.name)});
      const f=finalCheck(row.topic,d,row.draft.research_seen||[]);
      if([...checked.problems.filter(p=>!isOwnerSoft(p)),...f.errs].length)throw Error('Classic draft failed validation');pkg=f.pkg;
    }else{
      const meta=z.object({title_th:z.string().min(4).max(90),angle:z.string().max(600).default(''),sources:z.array(z.object({url:z.string().url(),publisher:z.string(),claim:z.string(),published:z.string().optional(),confidence:z.enum(['high','medium','low']),limitations:z.string().optional()}).passthrough()).max(30),claims:z.array(z.object({text:z.string(),source_ids:z.array(z.number().int().min(0)),kind:z.enum(['fact','assumption','opinion'])})).max(80),captions:z.record(z.string()).default({})}).parse(row.draft);
      const sources=creativeSourceEvidence(meta.sources,row.draft.research_seen||[]);
      if(meta.claims.some(x=>x.kind==='fact'&&(!x.source_ids.length||x.source_ids.some(i=>i>=meta.sources.length))))throw Error('Factual claims need supporting sources; unknown figures must remain unknown');
      pkg={topic:row.topic,...meta,script:board.script,storyboard:board.shots,scene_code:'# Lemo source is stored separately; never executed by the Classic renderer.\nSCENES = {}',style:'classic',voice:{voice_id:VOICE_ID},sfx:[],music:null,thumbnail:{mode:'opening_frame',seg:board.script[0].id,offset:0},sources};
      // Fiction/opinion without factual claims needs no invented citation.
      if(sources.length||meta.claims.some(x=>x.kind==='fact')){
        const fresh=deps.researchFreshness(pkg);if(fresh.length)throw Error(fresh.join('; '));
      }
    }
    pkg.voice={...pkg.voice,voice_id:settings.voice_id||pkg.voice.voice_id,model_id:settings.tts_model,language_code:'th'};
    pkg.sfx=plannedSounds(selection.plan,settings);
    // No unquoted music generation when a default track is unavailable.
    if(row.creative.engine==='lemo')pkg.music={source:row.music_mode==='ai'?'generate':'default',prompt:'Instrumental soundtrack, no vocals. '+selection.plan.analysis.tone,model_id:'music_v1',volume:.2};
    // The place itself is heard under the whole film, so the music makes room for it.
    if(isWorld(settings))Object.assign(pkg,worldSounds(selection.plan,board.script,settings.sfx_model),{music:{...pkg.music,volume:.14}});
    pkg.storyboard=board.shots;
    if(settings.engine==='classic'){
      const problems=[...creativePackageProblems(pkg,board,row.note||''),...deps.validate(pkg)];
      const credits=pkg.budget.max_credits;
      if(!problems.length && deps.estimateCredits(pkg)>credits)problems.push(`Creative production audio exceeds the ${credits} credit limit`);
      if(problems.length)throw Error(problems.join('; '));
    }
    return pkg;
  }
  registerParallax(app,pool,{guard:deps.guard,prepare:prepareCreative,signAsset:deps.signAsset,putReference:deps.putReference});
  registerCreative(app,pool,{guard:deps.guard,prepare:prepareCreative,signAsset:deps.signAsset});

  function finalCheck(topic: string, d: DraftT, research: Seen[]) {
    const pkg = buildPackage(topic, d, research);
    const errs = [...deps.validate(pkg)];
    if (!errs.length) errs.push(...deps.researchFreshness(pkg));
    const est = errs.length ? null : deps.estimateCredits(pkg);
    if (est != null && est > draftCredits(d)) errs.push(`estimated ElevenLabs cost ${est} credits is over the ${draftCredits(d)} limit: shorten the narration`);
    return { pkg, errs, est };
  }

  // The worker compiles the model's scene art and renders preview frames (engine/artkit.py). Returns null when the worker is not answering.
  function artCheckPayload(d: DraftT) {
    const customs = d.scenes.filter((x: any) => x.type === 'custom');
    return { presentation_version:d.storyboard?.presentation_version || 0, motion_review: d.storyboard?.direction_version === 1, opening_frame_cover: d.cover_mode === 'opening_frame', strict_art: !!d.storyboard, script: d.script.map(({id, text}) => ({id, text})), cast: d.cast, art: d.art || '', scenes: customs, style: d.style || 'classic' };
  }

  async function artCheck(db: PlannerDb, id: string, payload: ReturnType<typeof artCheckPayload>): Promise<{ errors: string[]; frames: { seg: string; images: string[]; motion?:Record<string,unknown>; motion_strip?:string }[] } | null> {
    const customs = payload.scenes;
    if (!customs.length) return { errors: [], frames: [] };
    const ins = await db.query('INSERT INTO art_checks (draft_id, payload) VALUES ($1,$2) RETURNING id', [id, JSON.stringify(payload)]);
    const cid = ins.rows[0].id;
    // The worker draws one preview at a time, so the time of this one starts when no other is being drawn. A worker that was stopped
    // leaves its preview behind as running: the wait for others is never longer than the longest preview may take.
    for (let i = 0, behind = previewPolls(MAX_SCENES); i < previewPolls(customs.length); i++) {
      await new Promise((r) => setTimeout(r, 1500));
      const r = (await db.query('SELECT status, result FROM art_checks WHERE id=$1', [cid])).rows[0];
      if (r?.status === 'done' || r?.status === 'error') {
        const res = r.result || {};
        if (res.error) return { errors: [`the preview failed: ${String(res.error).slice(0, 300)}`], frames: [] };
        const errors: string[] = [];
        if(payload.presentation_version===1 && (res.presentation_version!==1 || customs.some(scene=>!(res.scenes || []).some((checked:any)=>checked.seg===scene.seg && checked.frames?.length>=2))))errors.push('classic motion presentation preview is incomplete; update the worker or retry before approving');
        if (payload.opening_frame_cover && (res.scenes || []).find((sc: any) => sc.seg === payload.script[0].id)?.frames?.length !== 3) errors.push('opening cover requires video-time-zero, early and late previews; update the worker and retry');
        for (const sc of res.scenes || []) for (const e of sc.errors || []) errors.push(`custom scene ${sc.seg}: ${e}`);
        // The worker skips motion sampling for a scene that already failed its frame checks.
        if (payload.motion_review) for (const scene of customs) {
          const sc = (res.scenes || []).find((checked: any) => checked.seg === scene.seg);
          if (sc?.errors?.length) continue;
          if (sc?.motion?.complete !== true || !(Number(sc.motion.samples) >= 2) || typeof sc.motion_strip !== 'string' || !sc.motion_strip) errors.push(`motion review incomplete for ${scene.seg}; update the worker or retry before approving this directed story`);
        }
        return { errors, frames: (res.scenes || []).filter((sc: any) => sc.frames?.length).map((sc: any) => ({ seg: sc.seg, images: sc.frames, ...(sc.motion?{motion:sc.motion}:{}),...(sc.motion_strip?{motion_strip:sc.motion_strip}:{}) })) };
      }
      if (r?.status === 'pending' && behind > 0 && (await db.query("SELECT 1 FROM art_checks WHERE status='running' AND id<>$1 AND created_at > now() - interval '15 minutes' LIMIT 1", [cid])).rows.length) { behind--; i--; }
    }
    await db.query("UPDATE art_checks SET status='error' WHERE id=$1 AND status='pending'", [cid]);
    return null;
  }

  async function generate(id: string, db: PlannerDb) {
    const log = (id: string, msg: string, status?: string) => writeLog(db,id,msg,status);
    const row = (await db.query(STUDIO_DRAFT_BY_ID, [id])).rows[0];
    if (!row || !['queued','researching','writing'].includes(row.status)) return;
    const lemoWriting = row.creative?.engine==='lemo' ? row.creative.settings?.writing_brain : undefined;
    // A Classic draft with a saved brain pair keeps it for its whole life: retries, repairs
    // and restarts never follow a later change of the global planner or the catalog.
    const brains = row.creative?.engine==='classic' && row.creative.classic_brains ? draftBrains(row, PROVIDER) : null;
    const writing: Brain | undefined = lemoWriting ?? brains?.writing;
    const planner: BrainProvider = writing?.provider ?? PROVIDER;
    if(writing){
      CreativeSettings.parse(row.creative.settings);
      if(writing.model!==row.model||writing.reasoning!==row.reasoning)
        throw new PlannerRecoveryError('สมองเขียนบทไม่ตรงกับร่างที่บันทึกไว้');
    }
    const drawer: Brain | null = brains?.drawing ?? null;
    const separate = !!brains?.separate;
    // A longer clip has more scenes to write and draw, so its draft may use more rounds and tokens.
    const length = clipLength(row.target_seconds), chosen = chosenSeconds(row.target_seconds);
    const { max_turns: maxTurns, max_input_tokens: maxInputTokens } = lengthLimits(length, ONE_MINUTE_LIMITS);
    // Missing keys stop the draft before any request leaves the process (not ambiguous spend).
    for (const brain of brains ? [brains.writing, brains.drawing] : []) {
      const key = PROVIDER_KEYS[brain.provider];
      if (!env[key]) throw new Error(`ยังไม่ได้ตั้งค่า ${key} บน motion-api จึงใช้ ${brainSummary(brain)} ไม่ได้ · เลือกผู้ให้บริการอื่นแล้วเขียนใหม่`);
    }
    const previous = readPlannerCheckpoint(row.planner_checkpoint, planner);
    if (row.status !== 'queued' && !previous) throw new PlannerRecoveryError('ร่างที่ถูกขัดจังหวะไม่มีจุดบันทึกสำหรับกลับไปทำงานเดิม');
    // Optional hard USD cap shared by the draft and its retries and rewrites (creative.spend_lineage;
    // a trend's research job can be shared by unrelated drafts). The draft of a Community winner has one
    // from the owner's order. Every model and Firecrawl request reserves its maximum cost before it is sent.
    let spend: SpendGuard | null = null;
    const spendLineage = spendLineageOf(row);
    const store = spendStore(db);
    const cap = row.creative?.spend_cap_usd;
    if (cap != null) await store.ensure(spendLineage, parseSpendCap(cap)!);
    const status = await store.status(spendLineage);
    if (status?.blocked_reason) throw new SpendCapError(`หยุดส่งคำขอของงานนี้ไว้แล้ว: ${status.blocked_reason} · ไม่ส่งคำขอเพิ่มจนกว่าเจ้าของจะตรวจ`);
    if (!status && row.source_type === 'community') throw new SpendCapError(`${NO_MAXIMUM} จึงไม่ส่งคำขอเพิ่ม · สั่งเขียนร่างใหม่ได้ในแท็บ Community`);
    if (status) {
      spend = new SpendGuard(store, spendLineage, id);
      if (!previous) await log(id, `เพดานค่าใช้จ่ายของงานนี้ ${spendMoney(status.cap_usd)} รวมค้นข้อมูล เขียนบท วาดฉาก ซ่อมและเขียนใหม่ · ใช้และจองไว้แล้ว ${spendMoney(status.committed_usd)} · จองยอดสูงสุดก่อนส่งทุกคำขอ`);
    }
    const saved = previous?.state;
    let checkpoint: PlannerCheckpoint = previous ?? {version:1,provider:planner,turn:-1,calls:{}};
    // The advisory lock holding this SQL connection fences every reservation and receipt.
    const verifyWrite = (changed: {rowCount: number | null}) => {
      if (changed.rowCount !== 1) throw new PlannerRecoveryError('ร่างถูกลบหรือหยุดแล้ว จึงหยุดก่อนส่งคำขอเพิ่ม');
    };
    const saveCalls = async (message?: string, paid = false) => {
      const patch = JSON.stringify({calls:checkpoint.calls,wait:checkpoint.wait});
      const events = message?[{at:new Date().toISOString(),msg:message}]:[];
      const save = (on: PlannerDb) => on.query(`UPDATE drafts SET planner_checkpoint=(planner_checkpoint-'wait')||$2::jsonb, log=log||$4::jsonb, updated_at=now()
        WHERE id=$1 AND removed_at IS NULL AND status IN ('researching','writing') AND (planner_checkpoint->>'turn')::int=$3`,
        [id,patch,checkpoint.turn,JSON.stringify(events)]);
      // When the database ended this session while the provider was working, its answer is saved on a new connection.
      // This round then stops at its next statement, and the next one goes on from what was saved.
      verifyWrite(await (paid ? savePaid(db,pool,'studio planner',save) : save(db)));
    };
    // Stage of the turn being sent, for the spend ledger ('main'/'draw-main'); other keys are research reads.
    let spendStage: StageName = 'writing';
    // Reserve the request's maximum cost before it can leave the process (a replay or a poll of a
    // recorded request reserves nothing new), then settle the billed amount from the response.
    const guarded = async <T,>(key: string, provider: SpendProvider, model: unknown, body: any, send: () => Promise<T>): Promise<T> => {
      if (!spend) return send();
      const turnNo = checkpoint.turn;
      if (!Object.hasOwn(checkpoint.calls, key))
        await spend.before(turnNo, key, key === 'main' || key === 'draw-main' ? spendStage : 'research', provider, String(model ?? ''), body);
      let result: T;
      try { result = await send(); }
      catch (e) {
        // Rejected with HTTP 4xx before processing: not billed (the receipt is marked failed, not uncertain).
        if ((e as any)?.cause instanceof OpenAICreateRejected) await spend.release(turnNo, key);
        throw e;
      }
      await spend.after(turnNo, key, result);
      return result;
    };
    const plannerRequest = (key: string): typeof openaiResponse => (body, options) =>
      guarded(key, 'openai', body?.model, body, () =>
        plannerCalls(checkpoint, saveCalls, row.log).openai(key)(body, {...options,fetch:deps.plannerFetch??options.fetch,now:deps.plannerNow??options.now}));

    // Poll the suspended operation directly. A still-queued nested source read
    // must not replay the main model result, logs or earlier tools on every tick.
    if (row.status!=='queued' && checkpoint.wait && !checkpoint.calls[checkpoint.wait.key]?.result) {
      const key=checkpoint.wait.key;
      if (!Object.hasOwn(checkpoint.calls,key)) throw new PlannerRecoveryError('จุดบันทึกคำขอ OpenAI ไม่ตรงกัน');
      // Retrieval applies include[] to this GET, separately from the original POST.
      // The result saved here is subsequently replayed by the pending tool.
      await openai({include:['web_search_call.action.sources']},undefined,plannerRequest(key)).catch(e => {
        // A failed request of the brain itself is saved. The round that sent it meets it again, and knows whether the pictures are ready for the owner.
        // A read belongs to a tool of that round, and the round may not come to this tool again: its failure stops the draft here.
        if (!(e instanceof PlannerRecoveryError) || !['main','draw-main'].includes(key)) throw e;
      });
    }
    const seen = new Map<string, Seen>();
    const research: any[] = Array.isArray(row.research) ? [...row.research] : [];
    let parent: any = null;
    if (row.parent_id) {
      parent = (await db.query('SELECT draft, research, storyboard, artwork FROM drafts WHERE id=$1', [row.parent_id])).rows[0] ?? null;
      if (!research.length && Array.isArray(parent?.research)) research.push(...parent.research);
      for (const r of parent?.draft?.research_seen || []) if (r.url && r.collected && Date.now() - new Date(r.collected).getTime() < 25 * 86400_000) seen.set(normUrl(r.url), r);
    }
    const cutoff = Date.now() - 25 * 86400_000;
    for (const r of savedResearchEvidence([...(parent?.research || []), ...(row.research || [])],cutoff)) seen.set(normUrl(r.url),r);
    const usage:Usage & {firecrawl_calls:number;web_searches:number;turns:number;drawing_usage?:Usage;stages?:StageUsage[]} = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, firecrawl_calls: 0, web_searches: 0, turns: 0 };
    const cfg0 = configured();
    const sourceText = String(row.source_text || '');
    // Classic writes Python in the planner conversation. Keep the saved writer
    // effort until a storyboard exists. Lemo draws separately in the worker.
    const drawingEffort=row.creative?.engine==='classic' ? (drawer?.reasoning ?? row.creative.drawing_reasoning) : undefined;
    if(brains){
      checkEffort(brains.writing,'writing','classic');
      checkEffort(brains.drawing,'drawing','classic');
    } else if(drawingEffort)checkEffort({provider:planner,model:row.model,reasoning:drawingEffort},'drawing');
    const active: Active = { planner, ...(brains ? {brains: true} : {}), ...(chosen ? {target_seconds: chosen} : {}), drawingEffort, fc: cfg0.firecrawl, ws: cfg0.web_search, source: !!sourceText,creative:!!row.creative,lemo:row.creative?.engine==='lemo',...(row.creative?.parallax?{parallax:true}:{}),...(isWorld(row.creative?.settings)?{world:true}:{}) };
    const researchJob = row.research_job_id || row.id;
    // When PostgreSQL begins to stop, this session goes on while new connections are refused, and the ledger needs one.
    const fcStore = new PgResearchBudget(patient(pool,'studio planner'));
    const fc = new BudgetedFirecrawl(fcStore,{apiKey:env.FIRECRAWL_API_KEY || '',baseUrl:FIRECRAWL_URL});
    let fcBudget = cfg0.firecrawl ? await fcStore.snapshot(researchJob) : null;
    if (fcBudget?.blocked_reason || fcBudget?.remaining === 0) active.fc=false;
    const syncFcBudget = async () => { if (cfg0.firecrawl) { fcBudget=await fcStore.snapshot(researchJob); usage.firecrawl_calls=fcBudget.calls; Object.assign(usage,{firecrawl_budget:fcBudget}); } };
    await syncFcBudget();
    if (!active.ws) { await db.query("UPDATE drafts SET status='failed', error=$2, updated_at=now() WHERE id=$1 AND removed_at IS NULL", [id, 'ต้องเปิด OpenAI Web Search เพื่อค้นข้อมูลก่อนใช้ Firecrawl']); return; }
    const saveUsage = () => db.query('UPDATE drafts SET usage=$2, research=$3, updated_at=now() WHERE id=$1 AND removed_at IS NULL', [id, JSON.stringify(usage), JSON.stringify(research)]);
    const useModel = row.model && MODEL_RE.test(row.model) ? row.model : MODEL;
    const useEffort = writing?.reasoning ?? (planner === 'openai' ? (REASONING_LEVELS.includes(row.reasoning) ? row.reasoning : REASONING) : null);
    if (!previous) await log(id, `เริ่มค้นข้อมูลด้วย OpenAI Web Search ก่อน · Firecrawl สำรองไม่เกิน ${fcBudget?.limit || 25} เครดิตต่อ Research Job (${brains ? `สมองเขียนบท ${brainSummary(brains.writing)} / สมองวาดฉาก ${brainSummary(brains.drawing)}` : useModel + (useEffort ? ' · reasoning ' + useEffort : '')})`);

    const storyMode = row.story_mode === 'general' ? 'general' as const : 'name_story' as const;
    const recurringCharacter = row.recurring_character === true;
    const presenterKind = parsePresenterKind(row.presenter_kind, 'legacy');
    const directionVersion = directorVersion(row.director_version);
    const visualVersion = row.creative?.engine==='lemo'?0:presentationVersion(row.presentation_version);
    let userText = `Story mode: ${storyMode}. Topic from the owner: ${row.topic}`;
    userText += trendPrompt(row.trend_context);
    if(row.trend_context?.warning)await log(id,row.trend_context.warning);
    const sourceBlock = sourceText ? sourceMaterialBlock(sourceText) : '';
    if (sourceBlock) userText += '\n\n' + sourceBlock;
    if (row.note) userText += `\nOwner's direction: ${row.note}`;
    if (parent?.draft) {
      const p = parent.draft;
      userText += `\n\nThis is a rewrite. Previous version (title "${p.title_th}"):\n${(p.script || []).map((s: any) => `[${s.id}] ${s.text}`).join('\n')}\n` +
        `Previous sources (previously retrieved and recorded; check freshness before citing again):\n${(p.sources || []).map((s: any) => `- ${s.url} (${s.publisher}, ${s.published})`).join('\n')}\n` +
        `Apply the owner's direction; check for newer data where it matters.`;
    }
    if (row.source_type === 'community' && row.community_id) {
      const cw = (await db.query('SELECT payload FROM community_winners WHERE id=$1', [row.community_id])).rows[0];
      if (cw) userText += communityBlock(cw.payload);
    }
    const people: ReqChar[] = Array.isArray(row.characters) ? row.characters : [], reqChars = active.world ? mainFirst(people, row.topic) : people;
    if (reqChars.length) {
      userText += `\n\nRequired characters (reference images follow): ${reqChars.map(c => JSON.stringify({name:c.name,look:((({backdrop,...look})=>look)(c.look))})).join('\n')}. ` +
        (active.world ? worldPeople(reqChars.map(c => c.name), row.topic) :
          active.lemo ? 'Preserve their identity, look and clothing in the creative identity and in the appropriate shot descriptions. Ignore old backdrops; choose locations from the story.' + (active.parallax ? '' : PEOPLE_ACT) :
          'Make these the first cast members in this order. Draw their actual visible features in portrait_code; every scene is custom. Show each in at least a third of the shots. Ignore any old backdrop; draw locations from the story.');
    }
    const recent = await recentEpisodes(db,id);
    const fixedStyle = row.style && STYLES[row.style] ? row.style : recurringCharacter ? 'classic' : null;
    if(!active.lemo) userText += fixedStyle
      ? `\n\nVisual style: the owner chose "${fixedStyle}" (${STYLES[fixedStyle].en}); set "style": "${fixedStyle}" and let the music fit it.`
      : `\n\nVisual style: choose "style" yourself (suits the story, differs from the last two episodes).`;
    userText += recent.length
      ? `\n\nRecent episodes, newest first — ${directionVersion===1?'use for inspiration without breaking this story’s causal continuity':'use a different format than the last two and do not repeat a scene sequence'}:\n${recent.map((r) => `- "${r.title}" | format: ${r.format || 'classic quiz'} | style: ${r.style} | music: ${r.music || '-'} | scenes: ${r.types.join(' > ')}`).join('\n')}`
      : `\n\nEarlier episodes used the classic order hook > number > myth > quiz > reveal > close; choose a different format.`;
    if (active.world) {
      const before = await storySoFar(db, reqChars, row.topic);
      if (before?.counted) active.again = true;
      userText += (before?.text ?? '') + await recentWorlds(db, researchJob, row.topic);
    }
    const model = row.model && MODEL_RE.test(row.model) ? row.model : MODEL;
    const effort = useEffort ?? REASONING;
    const narration = parseNarration(row);
    const system = systemPrompt(active, storyMode, directionVersion, visualVersion) + (row.creative?creativePrompt(CreativeSettings.parse(row.creative.settings)):'') + '\n\n## Owner-selected narration style\n' + narrationPrompt(narration) +
      (active.world ? '' : '\n\n## Recurring character policy\n' + characterPolicyPrompt(recurringCharacter, reqChars[0]?.name, presenterKind)) +
      (sourceText ? '\nThe complete owner source is supplied for planning. Identify the sections and claims relevant to the chosen topic and preserve their caveats in the angle, narration and source metadata. After plan_story succeeds the raw source is removed from repeated drawing requests; the full original remains available through read_source_material. Do not claim the entire pasted document has been verified.' : '');
    const depictionInstructions = presenterKind==='context' && !active.lemo ? '\n\n## Draw the storyboard examples\nEvery shot must list 1–8 concrete visual subjects in subjects [{id,description}]: include the people or animals, relevant objects, setting details, and the actual example or demonstration the narration describes. Give each a short unique ASCII id. Draw those subjects and actions visibly in the scene; labels, badges, a presenter pointing at a card, or a written description alone do not depict them. For a narrated example such as a child riding a bicycle, draw the child and bicycle in that situation. When draw_scene is complete, acknowledge only the subjects actually drawn in depicted_subjects using the exact planned ids. This acknowledgement is a checklist, not evidence: preview review must still confirm what the pictures show.' : '';
    const parallax=row.creative?.parallax;
    const baseInstructions = system+depictionInstructions+(parallax?'\n'+planInstruction(parallax.settings):'');
    const instructions = saved?.instructions ?? baseInstructions + (separate ? writerBrainNote(drawer!) : '');
    const history: any[] = saved?.history ?? [{role:'user',content:userText}];
    // Each brain talks to its own provider through the same neutral tool list. Claude and
    // Gemini requests write a receipt before sending, so an unknown outcome is never resent.
    const converse = (brain: Brain, prompt: string, list: any[], key: string, level: string | undefined, role: Role): Conversation =>
      brain.provider === 'openai'
        ? openaiConversation(prompt, list, brain.model, level ?? REASONING, active, plannerRequest(key), message => log(id, message), role)
        : brain.provider === 'gemini'
          ? geminiConversation(prompt, list, brain.model, active, body => guarded(key, 'gemini', brain.model, body, () => plannerCalls(checkpoint, saveCalls).foreground(key, () => gemini(body, brain.model))), level, role)
          : anthropicConversation(prompt, list, brain.model, active, body => guarded(key, 'anthropic', brain.model, body, () => plannerCalls(checkpoint, saveCalls).foreground(key, () => claude(body))), level, role);
    const writerLevel = planner === 'openai' ? effort : writing?.reasoning;
    const conv = converse({provider: planner, model}, instructions, history, 'main', writerLevel, separate ? 'writing' : 'single');
    // The separate drawing brain has its own transcript, created from a structured handoff.
    let drawState: {provider: BrainProvider; model: string; instructions: string; history: any[]} | null = separate ? saved?.drawing ?? null : null;
    if (drawState && drawer && !sameModel(drawState, drawer)) throw new PlannerRecoveryError('สมองวาดฉากไม่ตรงกับจุดบันทึกเดิม จึงไม่ส่งคำขอต่อ');
    let drawConv: Conversation | null = drawState && drawer ? converse(drawer, drawState.instructions, drawState.history, 'draw-main', drawer.reasoning, 'drawing') : null;
    let sourceCompacted = false;
    const compactSource = () => {
      if (!sourceBlock || sourceCompacted) return;
      conv.replaceSource(sourceBlock, `The owner-provided source (${sourceText.length} characters) remains stored in full. Its raw text was removed from repeated drawing requests after the storyboard was saved. The storyboard and fetched-source evidence remain in this conversation. Use read_source_material(offset,length) to reread any exact passage; pasted text is not independent verification.`);
      sourceCompacted = true;
    };
    // Load originals only for the LLM, never include them in the public episode package.
    for (const c of saved ? [] : reqChars) {
      const ref = (await db.query(`SELECT reference_image, thumb FROM ${CARD('$1', '$2')}`, [c.name, c.id ?? null])).rows[0];
      const photo = ref?.reference_image || ref?.thumb;
      if (photo) conv.show(`Reference for ${c.name}. Use only as visual reference for their bespoke face and body. ${ref.reference_image ? '' : 'Only a small legacy thumbnail is available: likeness is limited; do not invent hidden details.'}`, [photo]);
      else await log(id, `ไม่มีรูปอ้างอิงของ ${c.name} แล้ว ใช้รายละเอียดลักษณะที่บันทึกไว้`);
    }
    let storyboard: StoryboardT | null = saved ? saved.storyboard : row.storyboard ? Storyboard.parse(withPresentationPolicy(withDepictionPolicy(withDirectionPolicy(withCharacterPolicy(row.storyboard, recurringCharacter), directionVersion, row.note || ''),presenterKind==='context'),visualVersion)) : null;
    if (storyboard) { const problem = referencePresenterProblem(storyboard, recurringCharacter, reqChars[0]?.name); if (problem) throw new Error(problem); }
    let artwork: ArtworkState = saved?.artwork ?? row.artwork ?? emptyArtwork();
    let sceneRepairs: ReturnType<typeof sceneRenderRepairs> = saved?.sceneRepairs ?? sceneRenderRepairs(row.problems, artwork);
    const lengthOf = (script: StoryboardT['script'], rests = 0) => lengthProblem(length, script, active.lemo ? 'lemo' : 'classic', rests);
    const storyChecks = ({script, creative, shots}: StoryboardT): StoryProblem[] => {
      const off = lengthOf(script, active.world ? worldRests(creative) : 0);
      return [...(off ? [off] : []), ...(active.world ? storyProblems(script, WORLD_SCENE_SECS) : active.lemo ? storyProblems(script) : retentionProblems(script)), ...(active.world && creative ? worldProblems(creative, script) : []),
        ...(active.lemo && !active.parallax ? peopleProblems(reqChars, {shots, creative}) : [])];
    };
    // The run before this one stopped because of the length and drew nothing: this one begins with the repair of that script.
    const unfitted = !saved && !active.lemo && !!storyboard && !artwork.scenes.length && !!lengthOf(storyboard.script)?.hard;
    const refit = unfitted ? scriptFeedback(storyChecks(storyboard!)) : null;
    active.drawing = !!storyboard && !refit;
    if (storyboard && !saved && !refit) compactSource();
    if (storyboard && !saved) conv.say((refit??(active.lemo?'Resume the saved Lemo storyboard. Submit metadata only; drawing happens after production approval. Fiction with only assumptions/opinions needs no external citation.':separate?'Resume the saved storyboard and artwork. The drawing brain draws any missing pieces; submit the episode metadata when Studio asks.':'Resume the saved storyboard and artwork. Only draw missing pieces.'))+' Previously retrieved source metadata (open exact pages with read_page if you need the figures): ' + JSON.stringify([...seen.values()]) + '\nSaved plan: ' + JSON.stringify(storyboard) + '\nSaved artwork: ' + JSON.stringify(artwork));
    // A separate drawing brain receives repairs as focused requests built from the saved state.
    if (sceneRepairs.length && !saved && !separate) conv.say(sceneRepairPrompt(sceneRepairs));
    const persistArtwork = (problems?: string[]) => db.query('UPDATE drafts SET artwork=$2, problems=COALESCE($3::jsonb,problems), updated_at=now() WHERE id=$1 AND removed_at IS NULL', [id, JSON.stringify(artwork), problems ? JSON.stringify(problems) : null]);
    let classicSubmit: Record<string, any> | null = saved?.classicSubmit ?? null;
    let recheckMetadata: boolean = saved?.recheckMetadata === true;
    let needsFirstSubmit: boolean = saved?.needsFirstSubmit === true;
    // Separate brains: the drawing brain is reviewing a rendered preview; drawingReview keeps its
    // approval (preview key and motion review) until the artwork changes again.
    let visualReview: boolean = separate && saved?.visualReview === true;
    let drawingReview: { key: string; motion_review?: string } | null = separate ? saved?.drawingReview ?? null : null;
    let lastRole: Role | null = saved?.lastRole ?? null;
    const attemptedVerification = new Set<string>();
    let verificationCalls = 0;
    let sourceReviewTurn = -1;
    let sourceReviewEvidence = '';
    let reviewedArt = '';
    let pendingReview = '';
    let submits = 0;
    let rejectedLemoSubmits = 0;
    // Why no request may follow, while the pictures that the last answer changed are drawn once more.
    let stopped: string | null = saved?.stopped ?? null;
    // Story check for a Lemo script written in this run, and script check for a Classic script of a chosen clip length. A saved Lemo
    // storyboard, Parallax and a checkpoint from before the check have no count, so they are never sent back.
    let story: {returns: number; pending: boolean} | null = saved ? saved.story ?? null :
      (active.lemo ? !storyboard && !parallax : !!chosen) ? {returns: 0, pending: !!refit} : null;
    // A Classic script that has to pass its check first. Nothing is drawn and nothing submitted meanwhile.
    const fitting = () => !active.lemo && !!story?.pending;
    const toolFailures = new Map<string, Map<string, { turn: number; count: number }>>();
    // Another script is saved, its repair is over, or an asset is drawn that was missing: what failed before is no longer repeated in vain.
    const gotOn = () => { for (const fault of LENGTH_FAULTS) toolFailures.delete(fault); };
    let pendingImages: { text: string; images: string[] } | null = null;
    let lastPreview: { key: string; result: NonNullable<Awaited<ReturnType<typeof artCheck>>> } | undefined;

    if (saved) {
      Object.assign(active, saved.active);
      if (brains) active.brains = true; else delete active.brains;
      Object.assign(usage, saved.usage);
      research.splice(0,research.length,...saved.research);
      seen.clear();
      for (const entry of saved.seen) seen.set(normUrl(entry.url),entry);
      for (const url of saved.attemptedVerification) attemptedVerification.add(url);
      for (const [key,entries] of saved.toolFailures) toolFailures.set(key,new Map(entries));
      ({sourceCompacted,verificationCalls,sourceReviewTurn,sourceReviewEvidence,reviewedArt,submits,rejectedLemoSubmits}=saved);
      row.creative=saved.creative;
      row.trend_context=saved.trendContext;
    } else if (previous?.legacy) {
      Object.assign(usage,row.usage);
      active.searches=usage.web_searches;
      if (usage.web_searches>=MAX_WEB_SEARCH) active.ws=false;
      verificationCalls=research.filter(event=>event.kind==='web' && !event.cache_hit &&
        event.queries?.some((q:string)=>['Exact source read','Verify submitted sources','Recheck selected trend sources before drafting'].includes(q))).length;
      conv.say('Continue from the recovered provider turn. Previously verified evidence: '+JSON.stringify(research));
    }
    // ---- separate writing and drawing brains (Classic only)
    const firstText = (m: any): string => {
      const first = Array.isArray(m?.content) ? m.content[0] : Array.isArray(m?.parts) ? m.parts[0] : null;
      return typeof m?.content === 'string' ? m.content : typeof first?.text === 'string' ? first.text : '';
    };
    // Same checks as before for OpenAI and Claude turns ({content}); Gemini turns use {parts}.
    const partText = (m: any): string | undefined => Array.isArray(m?.content) ? m.content[0]?.text : Array.isArray(m?.parts) ? m.parts[0]?.text : undefined;
    const sayText = (m: any): string | undefined => typeof m?.content === 'string' ? m.content :
      Array.isArray(m?.parts) && typeof m.parts[0]?.text === 'string' ? m.parts[0].text : undefined;
    const references = (list: any[]) => list.filter(m => m.role === 'user' && firstText(m).startsWith('Reference for '));
    const isPreview = (m: any) => m.role === 'user' && firstText(m).startsWith('Preview frames');
    const roleNow = (): Role => !separate ? 'single' : !storyboard || fitting() ? 'writing' :
      sceneRepairs.length || visualReview || !artworkComplete(artwork, storyboard) ? 'drawing' : 'writing';
    const savedAssets = () => ({characters: artwork.cast.map(c => c.name), shared_helpers: !!(artwork.art_saved || artwork.art),
      scenes: artwork.scenes.map(s => s.seg), missing_scenes: storyboard ? storyboard.shots.filter(s => !artwork.scenes.some(a => a.seg === s.seg)).map(s => s.seg) : []});
    async function drawing(): Promise<Conversation> {
      if (drawConv) return drawConv;
      if (!drawer || !storyboard) throw new Error('drawing brain requested before a storyboard exists');
      drawState = {provider: drawer.provider, model: drawer.model, instructions: baseInstructions + DRAWER_BRAIN_NOTE, history: []};
      const created = converse(drawer, drawState.instructions, drawState.history, 'draw-main', drawer.reasoning, 'drawing');
      for (const c of reqChars) {
        const ref = (await db.query(`SELECT reference_image, thumb FROM ${CARD('$1', '$2')}`, [c.name, c.id ?? null])).rows[0];
        const photo = ref?.reference_image || ref?.thumb;
        if (photo) created.show(`Reference for ${c.name}. Use only as visual reference for their bespoke face and body. ${ref.reference_image ? '' : 'Only a small legacy thumbnail is available: likeness is limited; do not invent hidden details.'}`, [photo]);
      }
      const times = timing(storyboard.script);
      created.say(drawingHandoff({topic: row.topic, ownerNote: row.note, storyMode, style: fixedStyle, narration,
        writer: {provider: planner, model, reasoning: writerLevel}, drawer, seen: [...seen.values()], research, storyboard, artwork,
        requiredCharacters: reqChars, repairs: sceneRepairs, feedback: Array.isArray(row.problems) ? row.problems.map(String) : [],
        timing: storyboard.script.map((s, i) => ({id: s.id, seconds: Math.round(times[i].dur * 100) / 100}))}));
      await log(id, `ส่งบทและสตอรีบอร์ดให้สมองวาดฉาก ${brainSummary(drawer)} แล้ว`);
      drawConv = created;
      return created;
    }
    // Studio, not a model, moves the work between brains. Notes are added before the next round
    // is checkpointed, so a restart replays exactly the transcript that was sent.
    async function routeNext() {
      if (!separate || !storyboard) return;
      const next = roleNow();
      if (next === 'drawing') await drawing();
      if (next === 'writing' && lastRole === 'drawing' && needsFirstSubmit && !(recheckMetadata && classicSubmit))
        conv.say(`The drawing brain (${brainSummary(drawer!)}) saved all artwork: ${JSON.stringify(savedAssets())}. Submit the episode metadata now with submit_episode, without art, cast, scenes or motion_review.`);
    }

    async function beginRound(turn: number) {
      const calls = previous?.turn === turn ? previous.calls : {};
      const state = {instructions,history,active,usage,research,seen:[...seen.values()],storyboard,artwork,
        creative:row.creative,trendContext:row.trend_context,sourceCompacted,verificationCalls,
        attemptedVerification:[...attemptedVerification],sourceReviewTurn,sourceReviewEvidence,reviewedArt,
        submits,rejectedLemoSubmits,sceneRepairs,classicSubmit,recheckMetadata,needsFirstSubmit,toolFailures:[...toolFailures].map(([key,values])=>[key,[...values]]),
        ...(story?{story}:{}),
        ...(stopped?{stopped}:{}),
        ...(separate?{drawing:drawState,visualReview,drawingReview,lastRole}:{})};
      checkpoint={version:1,provider:planner,turn,state,calls,...(checkpoint.turn===turn && checkpoint.wait?{wait:checkpoint.wait}:{})};
      if (row.status==='queued') {
        verifyWrite(await db.query("UPDATE drafts SET status='researching', model=$2, reasoning=$3, planner_checkpoint=$4, updated_at=now() WHERE id=$1 AND removed_at IS NULL AND status='queued'",[id,useModel,useEffort,JSON.stringify(checkpoint)]));
        row.status='researching';
      } else {
        verifyWrite(await db.query("UPDATE drafts SET planner_checkpoint=$2, updated_at=now() WHERE id=$1 AND removed_at IS NULL AND status IN ('researching','writing')",[id,JSON.stringify(checkpoint)]));
      }
    }

    const picturesSaved = () => !active.lemo && !!classicSubmit && !sceneRepairs.length && !!storyboard && artworkComplete(artwork, storyboard);
    // The worker has drawn every saved picture without a fault. Only the look at them is left, and the owner can take it without AI.
    const readyForOwner = () => picturesSaved() && !!reviewedArt;
    const leaveToOwner = async () => {
      if (pendingReview) { reviewedArt = pendingReview; pendingReview = ''; }
      await persistArtwork([]);
      // No round is left after this one: a process that ends before the stop is saved must not send another request.
      await beginRound(maxTurns);
      throw new PlannerRecoveryError(stopped ? withReviewNotice(stopped) : REVIEW_NOTICE);
    };
    const inputTokens = () => usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens;
    const budgetNotice = () => readyForOwner() ? REVIEW_NOTICE : 'ครบงบโทเค็นของร่างนี้แล้ว เก็บบทและภาพที่วาดสำเร็จไว้ สามารถลองใหม่เพื่อทำต่อได้';
    const researchOptions=(key:string)=>{
      if (inputTokens() >= maxInputTokens && !Object.hasOwn(checkpoint.calls,key)) throw new PlannerRecoveryError(budgetNotice());
      return {apiKey:env.OPENAI_API_KEY!,baseUrl:OPENAI_URL,
      model:planner==='openai'?model:DEFAULT_OPENAI_MODEL,onProgress:(message:string)=>log(id,message),request:plannerRequest(key)};
    };
    function recordWebRead(checked:SourceVerification,query:string,cacheHit=false){
      for(const src of checked.sources)seen.set(normUrl(src.url),{...src,collected:checked.collected_at,via:'web'});
      if(!cacheHit){
        for(const k of ['input_tokens','output_tokens','cache_read_input_tokens','cache_creation_input_tokens'] as const)usage[k]+=checked.usage[k];
        if(brains){
          const researchModel=planner==='openai'?model:DEFAULT_OPENAI_MODEL;
          addStage(usage,'research',{provider:'openai',model:researchModel},checked.usage,null,turnCost(researchModel,checked.usage));
        }
        usage.web_searches+=checked.searches;
        active.searches=usage.web_searches;
        if(active.searches>=MAX_WEB_SEARCH)active.ws=false;
      }
      research.push({kind:'web',at:checked.collected_at,queries:[query],results:checked.sources,cache_hit:cacheHit});
    }
    if((previous?.turn ?? -1)<0 && row.trend_context?.sources?.length){
      await beginRound(-1);
      // Re-open saved social evidence once before any script-planning turn. A saved
      // trend record is never inserted into the fetched-URL ledger by itself.
      const urls=[...new Set<string>(row.trend_context.sources.flatMap((s:any)=>[s.url,...(s.supporting_sources||[]).map((p:any)=>p.url)]).filter((url:any)=>typeof url==='string'&&sourceKey(url)))].slice(0,6);
      if (!Object.keys(checkpoint.calls).length) await log(id,'เปิดแหล่งเทรนด์ตรวจข้อมูลที่เปลี่ยนตามเวลาก่อนเขียนบท');
      const checkedUrls=new Set<string>(),summaries:string[]=[];
      for(let offset=0;offset<urls.length;offset+=4){
        const checked=await verifySources(urls.slice(offset,offset+4),researchOptions('trend-verify-'+offset));
        verificationCalls++;
        recordWebRead(checked,'Recheck selected trend sources before drafting');
        for(const src of checked.sources)checkedUrls.add(src.url);
        if(checked.text)summaries.push(checked.text);
      }
      const verified=new Set([...checkedUrls].map(normUrl));
      const missing=!urls.length || urls.some(url=>!verified.has(normUrl(url)));
      row.trend_context={...row.trend_context,rechecked_at:new Date().toISOString(),rechecked_urls:[...checkedUrls],warning:missing?'เปิดหลักฐานเทรนด์บางแหล่งไม่ได้ ห้ามอ้างตัวเลขหรือสถานะเทรนด์ที่ยังไม่ยืนยัน':row.trend_context.warning};
      await db.query('UPDATE drafts SET trend_context=$2 WHERE id=$1 AND removed_at IS NULL',[id,JSON.stringify(row.trend_context)]);
      await saveUsage();
      conv.say('Fresh source check before scriptwriting. Read this evidence before planning; if unavailable, omit unsupported claims and retain only the creative question. Never cite saved metrics as current facts. '+(summaries.join('\n')||'No source content could be verified.'));
      if(row.trend_context.warning)await log(id,row.trend_context.warning);
    }

    let lastPreviewUsed = false;
    for (let turn = Math.max(0,previous?.turn ?? 0); ; turn++) {
      // Pictures changed by the last answer before a stop are drawn once more, which is free: the stop then says whether they have a fault.
      const undrawn = !lastPreviewUsed && picturesSaved() && !reviewedArt;
      if (turn >= maxTurns && !undrawn && !stopped) break;
      // The drawing brain's handoff is part of the transcript checkpointed for its first round.
      if (separate && roleNow() === 'drawing') await drawing();
      await beginRound(turn);
      usage.turns = Math.min(turn + 1, maxTurns);
      const totalIn = inputTokens();
      if (stopped || turn >= maxTurns || totalIn >= maxInputTokens) {
        if (!undrawn) throw new Error(!stopped ? budgetNotice() : readyForOwner() ? withReviewNotice(stopped) : stopped);
        lastPreviewUsed = recheckMetadata = true;
      }
      const mustRepair = sceneRepairs.length > 0;
      const localSubmit = recheckMetadata && classicSubmit && !mustRepair;
      recheckMetadata = false;
      const role = roleNow();
      const brainConv = role === 'drawing' ? await drawing() : conv;
      const brainHistory = role === 'drawing' ? drawState!.history : history;
      const callKey = role === 'drawing' ? 'draw-main' : 'main';
      const turnBrain: Brain = role === 'drawing' ? drawer! : {provider: planner, model, reasoning: active.drawing && !active.lemo && !separate ? drawingEffort ?? writerLevel : writerLevel};
      const inspecting = separate ? role === 'drawing' && visualReview && !mustRepair : !mustRepair && !!reviewedArt && !!partText(history.at(-1))?.startsWith('Preview frames');
      const mustSubmit = role !== 'drawing' && !mustRepair && !inspecting && !!storyboard && (active.lemo || artworkComplete(artwork, storyboard)) &&
        (needsFirstSubmit || turn >= maxTurns - 2 || totalIn > maxInputTokens * 0.8);
      const forcedTool = mustRepair ? 'draw_scene' : mustSubmit ? 'submit_episode' : undefined;
      if (!localSubmit && !Object.hasOwn(checkpoint.calls,callKey)) {
        const repairNote = mustRepair ? `ซ่อมฉากที่วาดไม่ผ่าน: ${sceneRepairs.map(repair => repair.seg).join(', ')}` : '';
        const step = repairNote || (fitting() ? 'แก้บทให้ตรงความยาวที่เลือกก่อนวาดภาพ' : role === 'drawing' && inspecting ? 'สมองวาดฉากตรวจภาพตัวอย่าง' : role === 'writing' && storyboard ? 'สมองเขียนบทส่งข้อมูลประกอบตอน' :
          storyboard ? active.lemo ? story?.pending ? 'แก้โครงเรื่องตามจุดที่ตรวจพบ' : 'ตรวจบทและสไตล์ Lemo ก่อนอนุมัติผลิต' : `วาดทีละส่วน (${artwork.cast.length} ตัวละคร · ${artwork.scenes.length}/${storyboard.shots.length} ฉาก · reasoning ${role === 'drawing' ? drawer!.reasoning : drawingEffort ?? useEffort ?? 'auto'})` : 'ค้นข้อมูล/วางบท');
        await log(id, `รอบที่ ${turn + 1}: ${step} (${separate ? (role === 'drawing' ? 'สมองวาดฉาก ' : 'สมองเขียนบท ') + brainSummary(turnBrain) : model})`);
      }
      lastRole = role;
      const roleTools = role === 'single' ? activeTools(active) : toolsFor(active, role);
      // Asked again for every call of the answer: drawings that come along with a repair are paid for, and are kept if it passes.
      const offeredTools = () => new Set(roleTools
        .filter(tool => tool.name !== 'approve_artwork' || inspecting)
        .filter(tool => !fitting() || tool.name !== 'submit_episode' && !ARTWORK_NAMES.has(tool.name))
        .filter(tool => mustRepair ? tool.name === 'draw_scene' : active.lemo || (!mustSubmit && !inspecting) ||
          !['read_page','read_source_material','openai_search'].includes(tool.name))
        .map(tool => tool.name));
      // A repair only needs the rejected shot, its plan and its dependencies. Replaying
      // every previous drawing, source read and preview repeatedly consumed the draft's budget.
      let focused: any[] | undefined;
      if (mustRepair && storyboard) {
        const target = sceneRepairs[0].seg;
        const shot = storyboard.shots.find(s=>s.seg===target);
        const code = artwork.scenes.find(s=>s.seg===target);
        const feedback = [...(toolFailures.get(JSON.stringify(['draw_scene',target]))?.keys() || [])].slice(-2);
        focused = [...references(brainHistory),{role:'user',content:sceneRepairPrompt(sceneRepairs.filter(r=>r.seg===target)) + '\n' +
          JSON.stringify({owner_note:row.note,style:fixedStyle,shot,narration:storyboard.script.find(s=>s.id===target),current_scene:code,
            cast:artwork.cast.filter(c=>shot?.characters.includes(c.name)),shared_helpers:artwork.art,previous_errors:feedback})}];
      } else if (!separate && inspecting && classicSubmit && !!sayText(history.at(-2))?.startsWith('Studio checked the revised artwork')) {
        // Supply the latest pictures and dependencies once. Old previews and paid tool transcripts
        // are still in the durable checkpoint, but do not describe the current drawing.
        focused = [...references(history),{role:'user',content:JSON.stringify({topic:row.topic,owner_note:row.note,style:fixedStyle,
          storyboard,artwork,metadata:classicSubmit})},...history.slice(-2)];
      } else if (separate && inspecting && brainHistory.filter(isPreview).length > 1 && isPreview(brainHistory.at(-1))) {
        // Later reviews by the drawing brain see only the current pictures and assets.
        focused = [...references(brainHistory),{role:'user',content:JSON.stringify({topic:row.topic,owner_note:row.note,style:fixedStyle,
          storyboard,artwork})},brainHistory.at(-1)];
      }
      spendStage = role === 'drawing' || (role === 'single' && active.drawing && !active.lemo) ? (mustRepair ? 'repair' : 'drawing') : 'writing';
      const answer = localSubmit
        ? {uses:[{id:'local-preview-'+turn,name:'submit_episode',input:classicSubmit}],usage:{input_tokens:0,output_tokens:0,cache_read_input_tokens:0,cache_creation_input_tokens:0},web:undefined,receipt:undefined,stop:undefined}
        : await brainConv.turn(forcedTool, focused, offeredTools()).catch(e => {
          // The request was not sent, or was turned down for certain. An uncertain one stays a stop that the owner has to decide on.
          const certain = e instanceof PlannerRecoveryError && !needsFreshPlannerConsent({status:'failed',planner_checkpoint:checkpoint});
          if (certain && readyForOwner()) throw new PlannerRecoveryError(withReviewNotice(e.message),{cause:e});
          if (!certain || !undrawn) throw e;
          stopped = e.message;
          return null;
        });
      if (!answer) continue;
      const { uses, usage: u, web, receipt, stop } = answer;
      if (web) {
        usage.web_searches += web.searches;
        active.searches = usage.web_searches;
        const fresh = web.sources.filter((x, i, arr) => arr.findIndex((y) => normUrl(y.url) === normUrl(x.url)) === i);
        for (const x of fresh) if (!seen.has(normUrl(x.url))) seen.set(normUrl(x.url), { url: x.url, title: x.title, published_hint: null, collected: web.collected_at, via: 'web' });
        if (web.queries.length) await log(id, `web search: ${web.queries.slice(0, 2).join(' | ').slice(0, 150)}`);
        research.push({ kind: 'web', queries: web.queries, at: web.collected_at, results: fresh.map((x) => ({ url: x.url, title: x.title, published: null })) });
        if (usage.web_searches >= MAX_WEB_SEARCH && active.ws) { active.ws = false; await log(id, 'ครบโควตา web search ของร่างนี้แล้ว'); }
      }
      const stage: StageName = role === 'drawing' || (role === 'single' && active.drawing && !active.lemo) ? (mustRepair ? 'repair' : 'drawing') : 'writing';
      for (const k of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'] as const) {
        usage[k] += u[k];
        if(stage!=='writing'&&!localSubmit){
          const draw=usage.drawing_usage??={input_tokens:0,output_tokens:0,cache_read_input_tokens:0,cache_creation_input_tokens:0};
          draw[k]=(draw[k]??0)+u[k];
        }
      }
      // Per-stage provider, model, reasoning, tokens and response IDs (billing evidence).
      if (!localSubmit && brains) addStage(usage, stage, turnBrain, u, receipt, turnCost(turnBrain.model, u));
      await saveUsage();
      if (stop === 'refusal') {
        const refused = `${brainSummary(turnBrain)} ปฏิเสธคำขอของ${role === 'drawing' ? 'สมองวาดฉาก' : 'สมองเขียนบท'} จึงหยุดโดยไม่ส่งซ้ำ เก็บบทและภาพที่ทำเสร็จไว้แล้ว · เลือกสมองอื่นแล้วเขียนใหม่ได้`;
        if (undrawn) { stopped = refused; continue; }
        throw new Error(readyForOwner() ? withReviewNotice(refused) : refused);
      }
      if (!uses.length) {
        if (mustRepair) {
          const emptyRepairTurns = (toolFailures.get('empty-scene-repair')?.get('no tool')?.count ?? 0) + 1;
          if (emptyRepairTurns >= 3) throw new Error('โมเดลยังไม่ส่งโค้ดซ่อมฉากหลังลอง 3 รอบ เก็บบทและภาพเดิมไว้แล้ว');
          toolFailures.set('empty-scene-repair', new Map([['no tool', {turn, count:emptyRepairTurns}]]));
        }
        brainConv.say(mustRepair ? sceneRepairPrompt(sceneRepairs) : fitting() ? 'Continue: fix the points of the script check with revise_story or plan_story.' : role !== 'drawing' ? 'Continue: research with the tools if needed, then call submit_episode.' :
          inspecting ? 'Inspect the preview frames, then repair one specific scene or portrait, or call approve_artwork.' : 'Continue: draw the next missing asset with draw_character, save_art or draw_scene. Missing: ' + JSON.stringify(savedAssets()));
        await routeNext();
        continue;
      }
      toolFailures.delete('empty-scene-repair');
      const results: any[] = [];
      // Parallel calls in one answer use up one return. Late in the turn or token budget the story is taken
      // as written, because a forced submit follows and the metadata may need repairs of its own.
      const storyReturns = story?.returns ?? MAX_STORY_RETURNS;
      const timeToRewrite = turn < maxTurns - 10 && inputTokens() < maxInputTokens * 0.6;
      const canReturnStory = storyReturns < MAX_STORY_RETURNS && timeToRewrite;
      // Set when a Classic script cannot reach the chosen length: the draft stops before its first drawing is paid for.
      let unfit: string | null = null;
      const returnStory = async (toolUseId: string, problems: StoryProblem[]) => {
        story = {returns: storyReturns + 1, pending: true};
        if (active.lemo) await log(id, `ตรวจโครงเรื่อง Lemo พบ ${problems.length} จุดที่ต้องแก้ · ส่งกลับให้สมองเขียนบทแก้ครั้งที่ ${story.returns} จาก ${MAX_STORY_RETURNS}: ${storyNotes(problems)}`);
        else await log(id, `ตรวจบทก่อนวาดภาพ พบ ${problems.length} จุดที่ต้องแก้ · ส่งกลับให้สมองเขียนบทแก้ครั้งที่ ${story.returns}: ${storyNotes(problems)}`);
        results.push({type:'tool_result',tool_use_id:toolUseId,is_error:true,returned:true,content:(active.world ? worldFeedback : active.lemo ? storyFeedback : scriptFeedback)(problems)});
      };
      const acceptStory = async (problems: StoryProblem[]) => {
        if (story!.pending) gotOn();
        story = {...story!, pending: false};
        active.drawing = true;
        compactSource();
        if (problems.length) await log(id, !active.lemo ? `บทยังเหลือ ${problems.length} จุดที่ไม่พอดี แต่ใกล้พอให้วาดต่อ: ${storyNotes(problems)}` : `โครงเรื่อง Lemo ยังเหลือ ${problems.length} จุดที่ควรตรวจก่อนอนุมัติผลิต: ${storyNotes(problems)}`);
      };
      // Separate brains: notes for the brain that did not make this turn's call.
      const writerNotes: string[] = [], drawerNotes: string[] = [];
      let reviewText = '';
      for (const u of uses) {
        if ((await db.query('SELECT removed_at FROM drafts WHERE id=$1',[id])).rows[0]?.removed_at) return;
        let approving = false;
        try {
          if (sceneRepairs.length && u.name !== 'draw_scene') throw new Error(sceneRepairPrompt(sceneRepairs));
          // One answer may hold a plan and the drawings for it. For a script that goes back nothing is drawn or submitted.
          if ((unfit || fitting() && results.some(r => r.returned)) && (u.name === 'submit_episode' || ARTWORK_NAMES.has(u.name))) {
            results.push({type:'tool_result',tool_use_id:u.id,is_error:true,returned:true,content:'Not saved: the script above goes back first. Draw and submit once Studio has accepted it.'});
            continue;
          }
          if (!offeredTools().has(u.name)) throw refusal(`Tool unavailable for this step. Choose one of: ${[...offeredTools()].join(', ')}`, fitting() ? TOO_EARLY : undefined);
          if (u.input?.__truncated) {
            await log(id, `คำสั่ง ${u.name} ของโมเดลยาวเกินขีดจำกัดคำตอบจึงถูกตัด · ไม่ได้ใช้ส่วนที่ขาด ขอให้ส่งใหม่แบบกระชับ`);
            throw new Error(`Your ${u.name} call was cut off at the output limit before its arguments were complete, so nothing was saved. Think briefly, keep every text field concise, and send the complete ${u.name} call again.`);
          }
          if (!u.input || typeof u.input !== 'object' || Array.isArray(u.input) || u.input.__invalid_json !== undefined) {
            throw new Error('Tool arguments must be a valid JSON object. Correct the arguments and call this tool again.');
          }
          if (u.name === 'approve_artwork') {
            // The drawing brain approves the preview it inspected. Studio then checks the same
            // artwork with the writing brain's saved metadata; nothing is sent to a model here.
            if (!separate || !visualReview || !classicSubmit || !storyboard || !reviewedArt) throw new Error('approve_artwork is only available while you review the latest preview frames.');
            const review = typeof u.input.motion_review === 'string' ? u.input.motion_review.trim() : '';
            drawingReview = {key: reviewedArt, ...(review ? {motion_review: review} : {})};
            approving = true;
            u.name = 'submit_episode';
            u.input = {...classicSubmit, ...(review ? {motion_review: review} : {})};
            await log(id, 'สมองวาดฉากอนุมัติภาพตัวอย่างแล้ว · ตรวจข้อมูลประกอบตอนกับภาพชุดนี้');
          } else if (separate && u.name === 'submit_episode') {
            // Only the drawing brain inspected the previews, so only its review is kept.
            const {motion_review: _unseen, ...metadata} = u.input;
            u.input = {...metadata, ...(drawingReview?.motion_review ? {motion_review: drawingReview.motion_review} : {})};
          }
          if (ARTWORK_TOOLS.some(t => t.name === u.name)) {
            if (!storyboard) throw new Error('Call plan_story before drawing assets');
            const repairSeg = mustRepair ? u.input.scene?.seg : undefined;
            if (mustRepair && repairSeg !== sceneRepairs[0]?.seg) throw new Error(sceneRepairPrompt(sceneRepairs));
            const next = updateArtwork(artwork, u.name, u.input, storyboard);
            if (repairSeg && artwork.scenes.find(scene => scene.seg === repairSeg)?.code === next.scenes.find(scene => scene.seg === repairSeg)?.code) {
              throw new Error(`Change the drawing code for ${repairSeg} before requesting another preview.`);
            }
            if (!artworkComplete(artwork,storyboard) && artworkComplete(next,storyboard)) needsFirstSubmit = true;
            const assets = (a: ArtworkState) => a.scenes.length + a.cast.length + Number(!!(a.art_saved || a.art));
            if (assets(next) > assets(artwork)) gotOn();
            artwork = next;
            if (repairSeg) {
              sceneRepairs = sceneRepairs.filter(repair => repair.seg !== repairSeg);
              if (!sceneRepairs.length && classicSubmit) recheckMetadata = true;
            }
            reviewedArt = ''; pendingReview = ''; pendingImages = null;
            if (separate) {
              // Changed art needs a new preview: Studio rechecks it with the saved metadata.
              visualReview = false; drawingReview = null;
              if (classicSubmit && !sceneRepairs.length && artworkComplete(artwork, storyboard)) recheckMetadata = true;
            }
            await persistArtwork(repairSeg ? sceneRepairs.map(repair => repair.problem) : undefined);
            await log(id, u.name === 'draw_scene' ? `บันทึกภาพฉาก ${u.input.scene?.seg} แล้ว (${artwork.scenes.length}/${storyboard.shots.length})` : u.name === 'draw_character' ? `บันทึกตัวละคร ${u.input.character?.name} แล้ว` : 'บันทึกโค้ดวาดร่วมแล้ว');
            results.push({type:'tool_result',tool_use_id:u.id,content:sceneRepairs.length ? sceneRepairPrompt(sceneRepairs) :
              separate ? (recheckMetadata ? 'Revised artwork saved. Studio renders a new preview with the saved metadata; inspect it when it is shown.' : 'Asset saved. Draw only the next missing asset: ' + JSON.stringify(savedAssets()) + '. Studio asks the writing brain for the metadata when the artwork is complete.') :
              repairSeg ? 'Revised scene saved. Submit metadata to validate the repaired art.' : 'Asset saved. Draw only the next missing asset; when complete submit narration and metadata without artwork.'});
          } else if (u.name === 'read_source_material') {
            if (!sourceText) throw new Error('No owner-provided source text for this draft');
            const excerpt = readSourceMaterial(sourceText, u.input?.offset, u.input?.length);
            // Never add pasted material to `seen`: only independently fetched URLs are evidence.
            results.push({type:'tool_result',tool_use_id:u.id,content:JSON.stringify(excerpt)});
          } else if (u.name === 'openai_search' || u.name === 'read_page') {
            const url=String(u.input?.url || ''), key=sourceKey(url);
            if (u.name === 'openai_search' || !u.input?.use_firecrawl) {
              if (u.name === 'read_page' && !key) throw new Error('A valid public source URL is required');
              const query=String(u.input?.query || '').trim().slice(0,1000);
              const isSearch=u.name==='openai_search';
              const cacheKey=isSearch?'query:'+query:key;
              const operation='research-'+u.id;
              const origin=id+':'+turn+':'+u.id;
              const cached=await fcStore.webReadEntry(researchJob,cacheKey);
              const entry=Object.hasOwn(checkpoint.calls,operation) && cached?.result.origin!==origin ? null : cached;
              // A cache write can survive a crash before this turn is committed. Account for
              // its usage when replaying the originating call, but never charge later readers.
              const cacheHit=!!entry && entry.result.origin!==origin;
              if(!cacheHit){
                if(verificationCalls>=4)throw new Error('Exact source read budget used; cite only verified evidence or state the information is unavailable.');
                verificationCalls++;
              }
              let checked:SourceVerification;
              if(entry)checked={...entry.result,collected_at:entry.result.collected_at || entry.collected_at};
              else {
                const options=researchOptions(operation);
                checked=isSearch?await searchWeb(query,options):await verifySources([url],options);
                try { await fcStore.saveWebRead(researchJob,cacheKey,{...checked,origin}); }
                catch(cause) { throw new PlannerRecoveryError('บันทึกหลักฐานจากคำขอค้นหาที่รับแล้วไม่ได้ เก็บรหัสคำขอเดิมไว้และหยุดก่อนส่งซ้ำ',{cause}); }
              }
              recordWebRead(checked,isSearch?query:'Exact source read',cacheHit);
              sourceReviewTurn=turn; sourceReviewEvidence=checked.text;
              results.push({type:'tool_result',tool_use_id:u.id,is_error:!checked.sources.length,content:checked.text || 'No evidence returned. Do not cite or invent this source. If deeper extraction is needed, request this exact URL with use_firecrawl=true and a fallback_reason.'});
            } else {
              if (!cfg0.firecrawl) throw new Error('Firecrawl fallback is not configured; continue with verified OpenAI sources.');
              const previous=key ? await fcStore.webRead(researchJob,key) : null;
              await log(id,`Firecrawl สำรอง: ${host(url)} · จองงบก่อนส่งคำขอ`);
              // Under a spend cap the scrape reserves its maximum (3 credits) and settles from the research
              // job's ledger and Firecrawl's reported credits (guardedFirecrawl). Each attempt has its own row,
              // so a scrape run again after a restart is counted again; a charge above the reservation stops the draft.
              const scrape=()=>fc.request(researchJob,'/v2/scrape',{url},{webAttempted:!!previous,reason:String(u.input?.fallback_reason || '')});
              try {
                const result=spend ? await guardedFirecrawl(spend,checkpoint.turn,`firecrawl:${u.id}:${randomUUID()}`,3,firecrawlUsdPerCredit(env),
                  async()=>{const b=await fcStore.snapshot(researchJob);return {committed:b.committed,reported:b.reported};},scrape) : await scrape();
                const data=result.payload.data, metadata=data.metadata || {};
                const sourceUrls=result.source_urls;
                for (const sourceUrl of sourceUrls) seen.set(normUrl(sourceUrl),{url:sourceUrl,title:metadata.title,published_hint:pubHint(metadata),collected:result.collected_at,via:'read'});
                research.push({kind:'read',url,source_urls:sourceUrls,at:result.collected_at,title:metadata.title,published:pubHint(metadata),markdown:data.markdown,cache_hit:result.cache_hit,fallback_reason:String(u.input?.fallback_reason || '')});
                results.push({type:'tool_result',tool_use_id:u.id,content:`${metadata.title || ''}\nURLs: ${sourceUrls.join(', ')}\nPublished: ${pubHint(metadata) || 'unknown'}\n---\n${data.markdown.slice(0,14000)}`});
              } finally {
                await syncFcBudget();
              }
            }
          } else if (u.name === 'plan_story' || u.name === 'revise_story') {
            if (u.name === 'revise_story' && !storyboard) throw new Error('Call plan_story before revising existing segments');
            const plan = u.name === 'revise_story' ? reviseStoryboard(storyboard!, u.input, active.world) :
              Storyboard.parse(withPresentationPolicy(withDepictionPolicy(withDirectionPolicy(withCharacterPolicy({...u.input,...(storyMode === 'general' ? {story_mode:storyMode} : {})}, recurringCharacter),directionVersion,row.note || ''),presenterKind==='context'),visualVersion));
            const referenceProblem = referencePresenterProblem(plan, recurringCharacter, reqChars[0]?.name);
            if (referenceProblem) throw new Error(referenceProblem);
            if (plan.script.length > length.max_scenes) throw refusal(`clip length: the plan has ${plan.script.length} segments; this clip takes at most ${length.max_scenes}. Merge or drop segments and save the complete plan with plan_story.`, TOO_MANY_SCENES);
            // A script that is close enough to be drawn is not replaced by one that is not. Until something is drawn for it, another plan is checked like the first.
            const off = lengthOf(plan.script), drawable: boolean = !active.lemo && !!storyboard && !lengthOf(storyboard.script)?.hard;
            const drawn: boolean = !active.lemo && !!active.drawing && !!(artwork.scenes.length || artwork.cast.length || artwork.art_saved || artwork.art);
            if (drawable && off?.hard) throw refusal(`${off.en}. Studio keeps the saved storyboard${drawn ? ' and what is drawn for it' : fitting() ? ': repair that one' : ''}.`, TOO_FAR_OFF);
            if(row.creative){
              if(!plan.creative)throw new Error('creative: Required. Include the complete creative object in plan_story, as its schema describes.');
              const selection=chooseStyle(plan.creative,row.creative.settings,plan.script);
              // What production would refuse at the end comes back now, while nothing is drawn.
              const sounds=plannedSounds(selection.plan,row.creative.settings);
              const missing=active.lemo?[]:creativePackageProblems({script:plan.script,sfx:sounds},plan,row.note||'');
              const loud=chosen&&sounds.length>length.max_sounds?[`the plan has ${sounds.length} sound cues; this clip takes at most ${length.max_sounds}`]:[];
              if(missing.length||loud.length)throw refusal('creative.scenes sound: '+[...missing,...loud,...(story&&!drawn?storyChecks(plan).map(p=>p.en):[])].join('; ')+'. Save the complete corrected plan with plan_story.',
                [...missing,...(loud.length?[TOO_MANY_SOUNDS]:[])].join('; '));
              row.creative={...row.creative,settings:row.creative.settings.locked?{...row.creative.settings,mode:'manual',manual_style:selection.selected.id}:row.creative.settings,selection};
              await db.query('UPDATE drafts SET creative=$2 WHERE id=$1 AND removed_at IS NULL',[id,JSON.stringify(row.creative)]);
            }
            // A script that fails its check goes back while nothing is drawn: a little off as often as a story problem, far off until
            // it fits. A Lemo script is drawn after the owner's approval, so it is never stopped for its length.
            const problems: StoryProblem[] = story && !drawn ? storyChecks(plan) : [], far: boolean = !active.lemo && !!off?.hard && problems.length > 0;
            const goesBack: boolean = problems.length > 0 && (canReturnStory || far && storyReturns < MAX_LENGTH_RETURNS && timeToRewrite);
            unfit = far && !goesBack ? lengthStop(length, plan.script) : null;
            artwork = reconcileArtwork(storyboard, plan, artwork);
            if (!isDeepStrictEqual(storyboard?.script, plan.script)) gotOn();
            storyboard = plan;
            classicSubmit = null; recheckMetadata = false; needsFirstSubmit = false;
            visualReview = false; drawingReview = null;
            active.drawing = !unfit && !(goesBack && (off || !active.lemo)); // more research and the original source stay available for a longer script
            await persistArtwork();
            reviewedArt = '';
            pendingReview = '';
            pendingImages = null;
            await db.query("UPDATE drafts SET storyboard=$2, status='writing', updated_at=now() WHERE id=$1 AND removed_at IS NULL", [id, JSON.stringify(storyboard)]);
            if (active.drawing) compactSource();
            if (goesBack) { await returnStory(u.id, problems); continue; }
            if (unfit) { results.push({type:'tool_result',tool_use_id:u.id,is_error:true,returned:true,content:unfit}); continue; }
            if (active.lemo) {
              await log(id, `บันทึกบทและแผนภาพ Lemo ${storyboard.shots.length} ฉากแล้ว · พร้อมตรวจข้อมูลประกอบบท`);
              if (story) await acceptStory(problems);
              results.push({type:'tool_result',tool_use_id:u.id,content:JSON.stringify({
                status:'saved',instruction:'Submit the saved story using submit_episode with title_th, angle, sources, claims and captions. Rendering starts after owner approval.',
              })});
            } else {
              const savedScenes = artwork.scenes.map(scene => scene.seg);
              const missingScenes = storyboard.shots.filter(shot => !savedScenes.includes(shot.seg)).map(shot => shot.seg);
              const requiredNames = [...new Set(storyboard.shots.flatMap(shot => shot.characters))];
              const savedCharacters = artwork.cast.map(character => character.name);
              await log(id, `${u.name === 'revise_story' ? 'แก้บทเฉพาะฉากแล้ว' : `วางบทและสตอรีบอร์ด ${storyboard.shots.length} ฉากแล้ว`} · เก็บภาพเดิม ${savedScenes.length} ฉาก · ต้องวาด ${missingScenes.length} ฉาก`);
              const missingCharacters = requiredNames.filter(name=>!savedCharacters.includes(name));
              if (story && !drawn) await acceptStory(problems);
              if (separate && drawConv) drawConv.say('STORYBOARD UPDATE from the writing brain. Keep saved assets that still match; draw only what is missing or changed. ' +
                JSON.stringify({storyboard,missing_scenes:missingScenes,missing_characters:missingCharacters,saved_scenes:savedScenes,saved_characters:savedCharacters}));
              // Advice only, and only while it is free to follow: a changed beat discards that scene's drawing, and a
              // separate writer reads this result after the drawing brain has finished.
              const advisePayoff = !separate && !savedScenes.length && !storyboard.script.some(line => line.beat === 'payoff');
              results.push({type:'tool_result',tool_use_id:u.id,content:JSON.stringify({status:'saved',saved_scenes:savedScenes,missing_scenes:missingScenes,saved_characters:savedCharacters,missing_characters:missingCharacters,shared_art_saved:!!(artwork.art_saved || artwork.art),
                ...(advisePayoff ? {note:'Advice, not a requirement: no segment has beat "payoff". Viewers stay for the answer, so retag the segment that gives it, or rewrite one as the answer or reveal, with revise_story before drawing.'} : {}),
                instruction:separate ? `Saved. The drawing brain (${brainSummary(drawer!)}) draws the missing assets next; do not draw. Studio asks you for the episode metadata when the artwork is complete. Use revise_story for partial narration or shot changes; do not restate unchanged shots.` :
                  'Keep saved scenes, portraits and helpers. Draw only reported missing assets, one at a time, then submit metadata only. Use revise_story for further partial narration or shot repairs; do not restate unchanged shots. All affected art must pass preview review again.'})});
            }
          } else if (u.name === 'submit_episode') {
            needsFirstSubmit = false;
            if (!storyboard) { results.push({type:'tool_result',tool_use_id:u.id,is_error:true,content:'First call plan_story with the complete narration and shots. Do not draw before planning.'}); continue; }
            if(row.creative?.engine==='lemo'){
              if(story?.pending){
                const problems=storyChecks(storyboard);
                if(canReturnStory){await returnStory(u.id,problems);continue;}
                await acceptStory(problems);
              }
              const d={...u.input,script:storyboard.script,storyboard,research_seen:[...seen.values()]};
              prepareCreative({...row,storyboard,draft:d});
              if(row.creative.parallax){
                const state=row.creative.parallax;
                state.board=makeBoard({...row,parallax:state,storyboard,draft:d});
              }
              await db.query("UPDATE drafts SET draft=$2,creative=$3,status='ready',research=$4,usage=$5,problems='[]',error=NULL,planner_checkpoint=NULL,updated_at=now() WHERE id=$1 AND removed_at IS NULL",[id,JSON.stringify(d),JSON.stringify(row.creative),JSON.stringify(research),JSON.stringify(usage)]);
              await log(id,row.creative.parallax?'สตอรีบอร์ด Parallax พร้อมตรวจและประเมินค่าใช้จ่าย':'บทและสไตล์ Lemo พร้อมตรวจ · ต้องอนุมัติค่าใช้จ่ายก่อนผลิต');return;
            }
            // The free preview before a stop is no submission of a brain, and the stop itself keeps the checkpoint.
            if (!lastPreviewUsed) submits++;
            const roundsLeft = lastPreviewUsed || submits < 7;
            await db.query("UPDATE drafts SET status='writing', updated_at=now() WHERE id=$1 AND removed_at IS NULL", [id]);
            await log(id, submits === 1 ? 'เขียนสคริปต์และวางฉากเสร็จ กำลังตรวจกฎ' : `แก้ตามที่ตรวจพบ (รอบ ${submits})`);
            const parsed = Draft.safeParse(draftWithCharacterPolicy({ ...mergeArtwork({script:storyboard.script,...u.input}, artwork), storyboard, target_seconds: chosen, ...(storyMode === 'general' ? {story_mode:storyMode} : {}) }, recurringCharacter, presenterKind, directionVersion, row.note || '', visualVersion));
            if (!parsed.success) {
              const issues = parsed.error.issues.slice(0, 15).map((i) => `${i.path.join('.')}: ${i.message}`);
              await db.query('UPDATE drafts SET problems=$2 WHERE id=$1 AND removed_at IS NULL', [id,JSON.stringify(issues)]);
              await log(id, 'รูปแบบร่างต้องแก้: '+issues.slice(0,3).join(' · ').slice(0,300));
              results.push({ type: 'tool_result', tool_use_id: u.id, is_error: true, content: `Fix these metadata fields only; do NOT re-plan or redraw saved assets. Narration comes from the saved storyboard. If sources is empty, use read_page to retrieve a relevant real source and ground at least one factual claim; record an estimated name count as kind "assumption" and do not invent citations.\n- ${issues.join('\n- ')}` });
              continue;
            }
            const checkpoint = Artwork.safeParse({art:parsed.data.art,art_saved:artwork.art_saved,cast:parsed.data.cast,scenes:parsed.data.scenes});
            if (checkpoint.success) { artwork = checkpoint.data; await persistArtwork(); }
            const d0 = applyCast(parsed.data, reqChars);
            const d = withMotion({ ...d0, ...narration, cover_mode: 'opening_frame' as const, ...(fixedStyle ? { style: fixedStyle } : {}), music_mode: row.music_mode === 'ai' ? 'ai' as const : 'default' as const });
            let sourceReview = '';
            const missing = d.sources.filter(src => !seen.has(normUrl(src.url)) && !attemptedVerification.has(normUrl(src.url))).slice(0,4);
            if (!localSubmit && !approving && missing.length && planner === 'openai' && verificationCalls < 4) {
              missing.forEach(src => attemptedVerification.add(normUrl(src.url))); verificationCalls++;
              await log(id, `กำลังเปิดแหล่งอ้างอิงที่ยังไม่มีหลักฐาน ${missing.length} หน้า`);
              const checked=await verifySources(missing.map(src=>src.url),researchOptions('submit-verify-'+u.id));
              recordWebRead(checked,'Verify submitted sources');
              sourceReviewTurn = turn; sourceReviewEvidence = checked.text;
              sourceReview = 'SOURCE REVIEW: the server opened missing sources. Read the evidence, correct any unsupported claims and submit metadata again. Do not redraw artwork. Evidence: ' + (checked.text || 'No readable content returned; remove unsupported claims.');
              await saveUsage();
            }
            const { problems, warnings } = checkDraft(d, seen, recent, { requiredNames: reqChars.map((c) => c.name), bespoke: true, ownerNote:row.note || '',allowPendingMotionReview:true });
            if (turn <= sourceReviewTurn) sourceReview = 'SOURCE REVIEW: read the newly retrieved evidence before submitting metadata on the NEXT model turn. Evidence: ' + (sourceReviewEvidence || 'Page content unavailable; do not invent unsupported figures.');
            if (sourceReview) problems.push(sourceReview);
            let est: number | null = null;
            let showImages: { text: string; images: string[] } | null = null;
            if (!problems.length && d.scenes.some((x: any) => x.type === 'custom')) {
              // These metadata passed provenance and draft checks. Reuse them to check a
              // repaired drawing; the resulting preview still needs a *new* visual review.
              const {art:_art,scenes:_scenes,cast:_cast,script:_script,storyboard:_board,...metadata} = u.input;
              classicSubmit = metadata;
              const payload = artCheckPayload(d);
              // Sorted keys: a scene read back from the database has them in another order and is still the same picture.
              const previewKey = creativeHash(payload);
              // The look belongs to other pictures, for example to those in the style before.
              if (reviewedArt !== previewKey) reviewedArt = '';
              // Of two submissions in one answer, the last one says which pictures the draft has.
              pendingImages = null;
              let ac = !reviewedArt && lastPreview?.key === previewKey ? lastPreview.result : undefined;
              if (!reviewedArt && !ac) {
                await log(id, 'ส่งภาพที่โมเดลเขียนโค้ดให้ worker ลองวาด');
                ac = await artCheck(db, id, payload) ?? undefined;
                if (!ac) throw new Error('worker ยังไม่ตอบการลองวาด ร่างยังไม่พร้อมผลิต กรุณาลองใหม่เมื่อ worker พร้อม');
                // Incomplete sampling can be transient, so reuse only a complete preview.
                if (!ac.errors.length && ac.frames.length === d.scenes.length) lastPreview = { key: previewKey, result: ac };
              }
              if (ac?.errors.length) {
                problems.push(...ac.errors);
                sceneRepairs = sceneRenderRepairs(ac.errors, artwork);
                await log(id, 'ลองวาดแล้วพบ ' + ac.errors.length + ' จุดต้องแก้');
              } else if (ac && ac.frames.length !== d.scenes.length) {
                problems.push('preview must include every scene before approval');
              } else if (ac) {
                pendingReview = previewKey;
                if (recurringCharacter && presenterKind === 'cat' && !reqChars.length) problems.push('CAT PRESENTER REVIEW: inspect every preview for the SAME recognisable orange tabby cat with a cream muzzle, visible cat ears, whiskers, paws and tail, and a blue hoodie. Reject a human with cat ears, a generic mascot substitution, inconsistent clothes or a different identity. Repair the named portrait or affected scene before accepting.');
                problems.push('VISUAL REVIEW: the scene art compiled and rendered; its preview frames follow in the next message. The opening shot starts with an extra preview at exactly video time 0: verify the subject and headline are fully visible, readable and inside the crop-safe area; reject a blank or delayed entrance. Compare every face and body with the labelled original reference images, and every scene with the storyboard and narration. When recurring_character is enabled, verify the SAME main presenter is clearly visible in EVERY sampled frame including opening time zero, stays inside safe crop with a readable face, and makes meaningful gestures matching the narration; reject hidden/tiny decorative presenters, fade-outs, exits or identity changes. Inspect the final styled image for crushed facial details, merged eyes or mouth, doubled outlines, and Thai text strokes that merge or become unreadable; a successful render alone does not mean the image is acceptable. If something is wrong (the subject is unrecognisable, tiny, overlapping the text, off-topic, cut off, or loses detail after styling) fix the art and submit again; if all are good, submit the same episode again unchanged.');
                if(visualVersion===1)problems.push('PRESENTATION REVIEW: compare the actual previews with the EP004 classic motion design: large bold outlined Kanit headings, readable cards/counts, distinct layouts and locations, word-timed reveals, no duplicated small headings, no text/illustration overlap. Inspect the concrete examples too; metadata alone is insufficient. Repair only the failing scene.');
                if(presenterKind==='context')problems.push('DEPICTION REVIEW: inspect every scene against its planned visual subjects: '+JSON.stringify(d.storyboard?.shots.map(({seg,subjects})=>({seg,subjects})))+'. Verify that the concrete actors, objects, example setting and described action are visibly drawn. A matching depicted_subjects list, text label, badge, pointing presenter, successful render or pixel activity is not proof. Repair only the specific scene or portrait that omits or substitutes the narrated example, then resubmit.');
                if(directionVersion===1)problems.push('MOTION REVIEW: inspect the filmstrips and per-scene sampling diagnostics below. Check each planned movement and that the picture leads on to the next shot; mouth/bobbing/camera-only motion is not enough. The engine adds the cut into the scene, the camera and the movement of headline and cards afterwards: they are not in the strips and no reason for a repair. Static windows are diagnostics, not semantic proof. Repair specific missing beats or explain intentional reading holds, then submit motion_review naming concrete segments and movements. Reports: '+JSON.stringify(ac.frames.map(({seg,motion})=>({seg,motion}))));
                showImages = { text: 'Preview frames of your custom scenes (opening shot: video time 0, early, late; other shots: early, late). Scene ids in order: ' + ac.frames.map((f) => `${f.seg} (${f.images.length} frames${directionVersion===1?' + motion strip':''})`).join(', '), images: ac.frames.flatMap((f) => directionVersion===1?[...f.images,f.motion_strip!]:f.images) };
              }
              if (showImages) pendingImages = showImages;
              if(directionVersion===1 && !showImages && !problems.length)problems.push(...directionProblems(d,row.note || '',false));
            }
            if (!problems.length) {
              const f = finalCheck(row.topic, d, [...seen.values()]);
              problems.push(...f.errs);
              est = f.est;
            }
            // Pictures that were drawn without an error still need a look. That is the next step, not a fault of the draft, and
            // after seven submissions the owner takes it. The checkpoint keeps the accepted texts, which that needs.
            if (showImages && !roundsLeft) await leaveToOwner();
            if (problems.length && roundsLeft) {
              await db.query('UPDATE drafts SET problems=$2 WHERE id=$1 AND removed_at IS NULL', [id, JSON.stringify(showImages ? [] : problems)]);
              await log(id, showImages ? 'วาดตัวอย่างครบทุกฉากแล้ว กำลังตรวจภาพเทียบกับบท' : `ตรวจพบ ${problems.length} จุดต้องแก้`);
              if (separate) {
                // Preview review, motion review and scene repairs belong to the drawing brain;
                // narration, sources, sound and the rest of the metadata to the writing brain.
                const drawerSide = (p: string) => !!showImages || /motion_review|MOTION REVIEW/.test(p) || sceneRepairs.some(r => r.problem === p);
                const drawerProblems = problems.filter(drawerSide), writerProblems = problems.filter(p => !drawerSide(p));
                if (showImages) reviewText = problems.join('\n');
                else if (drawerProblems.length && !sceneRepairs.length && reviewedArt) {
                  visualReview = true; drawingReview = null;
                  if (!approving) drawerNotes.push('Studio needs your preview review before the episode can finish. Inspect the latest preview frames again, then repair a scene or call approve_artwork:\n- ' + drawerProblems.join('\n- '));
                } else if (writerProblems.length) visualReview = false;
                if (approving) {
                  results.push({ type: 'tool_result', tool_use_id: u.id, is_error: drawerProblems.length > 0, content: drawerProblems.length ? 'Fix these before approving again:\n- ' + drawerProblems.join('\n- ') :
                    'Approval recorded. The writing brain fixes the remaining metadata problems; Studio shows a new preview only if the artwork changes.' });
                  if (writerProblems.length) writerNotes.push('The drawing brain approved the artwork. Studio found these episode metadata problems. Fix them and call submit_episode again, without art or motion_review:\n- ' + writerProblems.join('\n- '));
                } else {
                  const status = showImages ? `The metadata passed. Studio rendered the artwork; the drawing brain (${brainSummary(drawer!)}) is reviewing the preview frames now. Wait for Studio.` :
                    sceneRepairs.length ? `Studio found rendering errors in scenes ${sceneRepairs.map(r => r.seg).join(', ')}; the drawing brain repairs them next and Studio rechecks them with your metadata.` :
                    drawerProblems.length ? 'The drawing brain must finish its preview review first; Studio asks you again afterwards.' : '';
                  results.push({ type: 'tool_result', tool_use_id: u.id, is_error: writerProblems.length > 0,
                    content: [status, ...(writerProblems.length ? ['Fix these and submit again:', ...writerProblems.map(p => '- ' + p)] : [])].filter(Boolean).join('\n') });
                }
                continue;
              }
              const otherProblems = problems.filter(problem => !sceneRepairs.some(repair => repair.problem === problem));
              const next = sceneRepairs.length ? sceneRepairPrompt(sceneRepairs) : 'Fix these and submit again:';
              results.push({ type: 'tool_result', tool_use_id: u.id, is_error: true, content: [next, ...otherProblems.map(problem => '- ' + problem)].join('\n') });
              continue;
            }
            const researchSeen = [...seen.values()];
            await db.query(`UPDATE drafts SET draft=$2, problems=$3, estimated_credits=$4, status=$5, research=$6, usage=$7, error=$8, planner_checkpoint=NULL, updated_at=now() WHERE id=$1 AND removed_at IS NULL`,
              [id, JSON.stringify({ ...d, warnings, research_seen: researchSeen }), JSON.stringify(problems), est, problems.length ? 'failed' : 'ready', JSON.stringify(research),
                JSON.stringify(usage), problems.length ? 'ยังผ่านกฎไม่ครบหลังแก้หลายรอบ ดูรายการด้านล่าง' : null]);
            if (problems.length) { await log(id, 'ยังไม่ผ่านกฎ หยุดไว้ให้ตรวจ'); return; }
            await log(id, `ร่างพร้อมให้ตรวจ ✓ (ประมาณ ${est} เครดิตเสียง)`);
            if (row.auto_produce && row.source_type !== 'community') await produce(id).catch((e) => log(id, `ส่งผลิตอัตโนมัติไม่สำเร็จ: ${e instanceof Error ? e.message : e}`));
            return;
          } else {
            results.push({ type: 'tool_result', tool_use_id: u.id, is_error: true, content: `unknown tool ${u.name}` });
          }
        } catch (e) {
          if (e instanceof PlannerRecoveryError || e instanceof OpenAIReadUnavailable) throw e;
          const msg = e instanceof z.ZodError
            ? e.issues.slice(0,8).map(issue => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join(' · ')
            : e instanceof Error ? `${e.message}${e.cause ? ` (${networkCode(e)})` : ''}` : String(e);
          if (e instanceof ResearchBudgetError) {
            if ((e as any).fcDown) active.fc=false;
            await syncFcBudget();
            await log(id,`Firecrawl หยุด: ${e.message.slice(0,220)}`);
            results.push({type:'tool_result',tool_use_id:u.id,is_error:true,content:e.message+' Use only verified OpenAI evidence. Mark unsupported facts as unverified; never invent numbers or citations. Budget increases require explicit owner approval outside the model tools.'});
            continue;
          }
          if ((e as any)?.fcDown) {   // Firecrawl is out of credits: carry on with OpenAI web search alone
            active.fc = false;
            await log(id, active.ws ? 'Firecrawl ใช้ไม่ได้ (เครดิตหมด) ใช้ web search ของ OpenAI ต่อ' : 'Firecrawl ใช้ไม่ได้ (เครดิตหมด) และไม่มี web search สำรอง');
            if (!active.ws && !seen.size) throw new Error('FIRECRAWL_API_KEY: เครดิต Firecrawl หมดและไม่มี web search สำรอง');
            results.push({ type: 'tool_result', tool_use_id: u.id, is_error: true, content: active.ws ? 'Firecrawl is out of credits. From now on use ONLY the built-in web_search tool (search and open pages).' : 'Firecrawl is out of credits. Write with the sources you already have and call submit_episode.' });
            continue;
          }
          if (/ANTHROPIC_API_KEY|OPENAI_API_KEY|FIRECRAWL_API_KEY/.test(msg)) throw e;
          await log(id, `เครื่องมือ ${u.name} ขัดข้อง: ${msg.slice(0, 320)}`);
          results.push({ type: 'tool_result', tool_use_id: u.id, is_error: true, content: msg.slice(0, 1000), fault: (e as any)?.fault });
        }
      }
      await saveUsage();
      if (unfit) throw new Error(unfit);
      // Check after the whole response: a parallel tool result is not another model repair round.
      for (const [index, result] of results.entries()) {
        const use = uses[index];
        const target = result.fault ? '' : use.name === 'draw_scene' ? use.input?.scene?.seg :
          use.name === 'draw_character' ? use.input?.character?.name :
          use.name === 'read_page' ? use.input?.url : '';
        const key = chosen && LENGTH_FAULTS.includes(result.fault) ? result.fault : JSON.stringify([use.name,target]);
        if (!result.is_error || result.returned) { toolFailures.delete(key); continue; }
        // Measurements vary between previews even when the same scenes keep failing.
        const reason = result.fault ?? result.content.replace(/(drawing is slow \()\d+( ms per frame\))/g, '$1…$2');
        const history = toolFailures.get(key) ?? new Map<string, {turn:number; count:number}>();
        const last = history.get(reason);
        if (last?.turn === turn) continue;
        const count = (last?.count ?? 0) + 1;
        history.set(reason, {turn,count});
        toolFailures.set(key,history);
        if (active.lemo && use.name === 'submit_episode') rejectedLemoSubmits++;
        if (count >= 3 || rejectedLemoSubmits >= 7) {
          // Failed repairs of a returned story must not cost the draft a plan that is already valid: take that one.
          if (story?.pending && (use.name !== 'submit_episode' || result.fault) && (active.lemo || !lengthOf(storyboard!.script)?.hard)) {
            story = {...story, returns: MAX_STORY_RETURNS};
            await acceptStory(storyChecks(storyboard!));
            needsFirstSubmit = !!active.lemo; toolFailures.delete(key);
            result.content += ' Studio keeps the last complete plan as written. ' + (active.lemo ? 'Submit its episode metadata now.' :
              separate ? 'The drawing brain draws it next; Studio asks you for the episode metadata afterwards.' : 'Draw its missing assets now, one at a time.');
            continue;
          }
          // The third look at pictures that were drawn without a fault is no failure of the draft.
          if (pendingImages && picturesSaved()) await leaveToOwner();
          const detail = `${use.name} · ${result.content.slice(0, 900)}`;
          if (!sceneRepairs.length) await db.query('UPDATE drafts SET problems=$2 WHERE id=$1 AND removed_at IS NULL',[id,JSON.stringify([detail])]);
          const stop = count >= 3 ? 'พบข้อผิดพลาดเดิม 3 รอบ' : 'ส่งข้อมูลร่างแล้ว 7 ครั้งยังไม่ผ่าน';
          throw new Error(`${stop} จึงหยุดเรียกโมเดล: ${detail}`);
        }
      }
      const budgetNote = role !== 'drawing' && !forcedTool && !active.ws && (!active.fc || fcBudget?.remaining === 0) ? `Research budget reached: ${fitting() ? 'reach the clip length with the evidence you have' : 'write and submit now'}.` : undefined;
      if (separate) {
        const checked = 'Studio checked the revised artwork with the saved episode metadata. ';
        if (!localSubmit) brainConv.results(results.map((r: any) => ({ id: r.tool_use_id, content: r.content, is_error: r.is_error })), budgetNote);
        else if (!pendingImages && results.some(r => r.is_error) && !sceneRepairs.length) conv.say(checked + results.map(r => r.content).join('\n'));
        if (pendingImages) {
          const drawerConv = await drawing();
          drawerConv.show(pendingImages.text + (localSubmit ? '\n' + checked : '\n') + reviewText +
            '\nYou are the drawing brain: where a check above says to submit the episode again, call approve_artwork instead (with motion_review when motion strips are shown). Narration, sources and metadata belong to the writing brain.', pendingImages.images);
          pendingImages = null; reviewedArt = pendingReview; pendingReview = ''; visualReview = true; drawingReview = null;
        }
        for (const note of drawerNotes) (await drawing()).say(note);
        for (const note of writerNotes) conv.say(note);
        await routeNext();
        continue;
      }
      if (localSubmit) conv.say('Studio checked the revised artwork with the saved episode metadata. ' + results.map(r=>r.content).join('\n'));
      else conv.results(results.map((r: any) => ({ id: r.tool_use_id, content: r.content, is_error: r.is_error })), budgetNote);
      if (pendingImages) { conv.show(pendingImages.text, pendingImages.images); pendingImages = null; reviewedArt = pendingReview; pendingReview = ''; }
    }
    // Save the last completed assets and their metadata even when the final allowed turn was a repair.
    await beginRound(maxTurns);
    await db.query("UPDATE drafts SET status='failed', error=$2, usage=$3, research=$4, updated_at=now() WHERE id=$1 AND removed_at IS NULL",
      [id, readyForOwner() ? REVIEW_NOTICE : 'เขียนไม่เสร็จภายในจำนวนรอบที่กำหนด', JSON.stringify(usage), JSON.stringify(research)]);
  }

  // The in-process flag avoids competing checkout attempts; Postgres serializes all replicas.
  const runPlanner = deps.plannerSession ?? ((work) => withStudioPlannerSession(pool, work));
  let busy = false;
  async function pump() {
    if (busy) return;
    busy = true;
    try { await runPlanner(db => drainStudioQueue(db, generate, deps.plannerNow)); }
    catch (e) { console.error('studio queue', e instanceof Error ? e.message : String(e)); }
    finally { busy = false; }
  }

  /** Why this draft of a Community winner is no longer the one to use, or null. */
  async function communityOutdated(row: any): Promise<string | null> {
    if (row.source_type !== 'community') return null;
    const cw = (await pool.query('SELECT rejected_at, draft_id FROM community_winners WHERE id=$1', [row.community_id])).rows[0];
    if (!cw || cw.rejected_at) return 'เรื่อง Community นี้ถูกปฏิเสธแล้ว';
    return cw.draft_id === row.id ? null : 'นี่ไม่ใช่ร่างล่าสุดของเรื่อง Community นี้';
  }

  /** Why this model, or this pair of brains, cannot write this draft again, or null. A stored rewrite replaces the draft
   *  at once, so the owner hears it before that. `givesUp`: finished work of the draft is not taken over. `seconds`: the
   *  length of the new clip. A longer one may answer more in one request, so more has to be reserved for it. */
  async function rewriteRefusal(row: any, givesUp: boolean, model: string, brains?: ClassicBrainsT | null, seconds = row.target_seconds): Promise<string | null> {
    const community = row.source_type === 'community', outdated = await communityOutdated(row);
    if (outdated) return outdated + ' จึงเขียนใหม่ไม่ได้';
    const store = spendStore(pool), lineage = spendLineageOf(row), spend = await store.status(lineage);
    let why = '';
    if (!spend) why = community ? NO_MAXIMUM : '';
    else if (spend.blocked_reason) why = `หยุดส่งคำขอของงานนี้ไว้แล้ว: ${spend.blocked_reason}`;
    else {
      // The measure is what the draft's brains reserved for one request, not what a whole rewrite costs. A rewrite that gives
      // up finished work takes every step again, so the largest request has to fit, and a tenth more for the old script that
      // goes along. Otherwise the draft goes on with the work that is left, or starts again, and is only refused when not even
      // the smallest request would fit.
      const own = [row.model, row.creative?.classic_brains?.drawing.model ?? row.model], chosen = [model, brains?.drawing.model ?? model];
      const sent = await store.perRequest(lineage), unknown = own.some((m, i) => chosen[i] !== m || !sent[m]);
      // How much longer an answer of the writer may be for the new clip. The answers of a brain that only draws do not grow (answerLimit).
      const limits = OUTPUT_LIMITS[model.startsWith('claude-') ? 'anthropic' : model.startsWith('gemini-') ? 'gemini' : 'openai'];
      const longest = (secs: unknown) => Math.max(...[limits.writing, ...(own[0] === own[1] ? [limits.drawing] : [])].map(limit => outputLimit(limit, clipLength(secs))));
      const longer = Math.max(1, longest(seconds) / longest(row.target_seconds));
      const usd = (kind: 'most' | 'least') => own.map((m, i) => sent[m]![kind] * (i && m !== own[0] ? 1 : longer));
      const needs = unknown ? 0 : givesUp ? 1.1 * Math.max(...usd('most')) : Math.min(...usd('least'));
      if (unknown && givesUp) why = 'ร่างนี้มีเพดานค่าใช้จ่าย และยังไม่รู้ว่าสมองที่เลือกต้องใช้เงินเท่าไร';
      else if (spend.committed_usd + needs > spend.cap_usd + 1e-9)
        why = `เพดานค่าใช้จ่ายของร่างนี้เหลือ ${spendMoney(Math.max(0, spend.cap_usd - spend.committed_usd))} แต่การเขียนใหม่ต้องมีเงินให้จองประมาณ ${spendMoney(needs)} ต่อหนึ่งคำขอ`;
    }
    return why && why + ' จึงเขียนใหม่ไม่ได้ · ' + (!community ? 'ถ้าต้องการบทใหม่ ให้สร้างร่างใหม่พร้อมเพดานใหม่'
      : row.status === 'ready' ? 'ถ้าต้องการร่างใหม่ ทิ้งร่างนี้ก่อน แล้วสั่งเขียนในแท็บ Community' : 'สั่งเขียนร่างใหม่ได้ในแท็บ Community') || null;
  }

  async function produce(id: string) {
    const row = (await pool.query(STUDIO_DRAFT_BY_ID, [id])).rows[0];
    if (!row) return { status: 404, body: { error: 'not found' } };
    if (row.status === 'submitted' && row.job_id) return { status: 200, body: { job_id: row.job_id, duplicate: true } };
    if(row.creative)return {status:409,body:{error:'Review and approve the itemized Creative Motion estimate before production'}};
    if (row.status !== 'ready') return { status: 409, body: { error: `draft is ${row.status}` } };
    const outdated = await communityOutdated(row);
    if (outdated) return { status: 409, body: { error: outdated + ' จึงส่งผลิตไม่ได้' } };
    let canonicalDraft:Record<string,any>;
    try {canonicalDraft=draftWithCharacterPolicy(row.draft, row.recurring_character === true, parsePresenterKind(row.presenter_kind, 'legacy'),directorVersion(row.director_version),row.note || '',presentationVersion(row.presentation_version));}
    catch(error){return {status:422,body:{error:'draft does not pass the checks',problems:[error instanceof Error?error.message:'invalid directed draft']}};}
    const parsed = Draft.safeParse(canonicalDraft);
    if (!parsed.success) return {status:422,body:{error:'draft does not pass the checks',problems:parsed.error.issues.slice(0,10).map(issue=>`${issue.path.join('.')}: ${issue.message}`)}};
    const d = parsed.data;
    const research: Seen[] = row.draft.research_seen || [];
    const { problems } = checkDraft(d, null, [], {requiredNames:(row.characters || []).map((character:any)=>character.name),ownerNote:row.note || ''});
    const f = finalCheck(row.topic, d, research);
    const errs = [...problems.filter((p) => !isOwnerSoft(p)), ...f.errs];
    if (errs.length) return { status: 422, body: { error: 'draft does not pass the checks', problems: errs } };
    const r = await deps.createJob({ kind: 'episode', package: f.pkg }, `draft:${id}`);
    if (r.status >= 300) return r;
    await pool.query('UPDATE jobs SET source_type=$2 WHERE id=$1', [r.body.id, row.source_type || 'studio']);
    await pool.query("UPDATE drafts SET status='submitted', job_id=$2, episode_id=$3, updated_at=now() WHERE id=$1", [id, r.body.id, r.body.episode_id ?? null]);
    await log(id, 'ส่งเข้าคิวผลิตแล้ว (เสียง → ภาพ → ตรวจ → อัปโหลด)');
    return { status: 201, body: r.body };
  }

  // Drafts written outside the web UI (e.g. by Claude in chat) are committed to api/drafts-inbox/*.json and imported once
  // on start-up as "ready for review", after the same rule checks. The owner still reviews and presses Produce.
  async function importInbox() {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'drafts-inbox');
    let files: string[] = [];
    try { files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); } catch { return; }
    for (const f of files) {
      try {
        const x = JSON.parse(readFileSync(join(dir, f), 'utf8'));
        if (!/^[0-9a-f-]{36}$/.test(String(x.id)) || !x.draft) continue;
        if ((await pool.query('SELECT 1 FROM drafts WHERE id=$1', [x.id])).rowCount) continue;
        const parsed = Draft.safeParse(x.draft);
        const research: Seen[] = Array.isArray(x.research_seen) ? x.research_seen : [];
        let problems: string[] = [], warnings: string[] = [], est: number | null = null;
        if (!parsed.success) problems = parsed.error.issues.slice(0, 10).map((i) => `${i.path.join('.')}: ${i.message}`);
        else {
          const seen = new Map(research.map((r) => [normUrl(r.url), r]));
          const c = checkDraft(parsed.data, seen);
          problems = c.problems.filter((p) => !isOwnerSoft(p));
          warnings = [...c.warnings, ...c.problems.filter((p) => isOwnerSoft(p))];
          if (!problems.length) {
            const fc = finalCheck(String(x.topic || parsed.data.title_th), parsed.data, research);
            problems.push(...fc.errs);
            est = fc.est;
          }
        }
        const ok = !problems.length;
        await pool.query(`INSERT INTO drafts (id, topic, note, status, draft, problems, error, model, estimated_credits, research, log)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING`,
          [x.id, String(x.topic || x.draft.title_th).slice(0, 400), x.note ? String(x.note).slice(0, 1000) : null, ok ? 'ready' : 'failed',
            JSON.stringify({ ...x.draft, warnings, research_seen: research }), JSON.stringify(problems), ok ? null : 'ร่างจากแชทยังไม่ผ่านกฎ',
            String(x.author || 'claude-chat').slice(0, 60), est,
            JSON.stringify(research.map((r) => ({ kind: 'read', url: r.url, title: r.title, at: r.collected }))),
            JSON.stringify([{ at: new Date().toISOString(), msg: 'นำเข้าร่างที่เขียนในแชท (ค้นข้อมูลด้วย Firecrawl แล้ว)' },
              { at: new Date().toISOString(), msg: ok ? `ร่างพร้อมให้ตรวจ ✓ (ประมาณ ${est} เครดิตเสียง)` : `ตรวจพบ ${problems.length} จุดต้องแก้` }])]);
        console.log('studio inbox', f, ok ? 'ready' : 'failed', problems.slice(0, 3));
      } catch (e) {
        console.error('studio inbox', f, e instanceof Error ? e.message : e);
      }
    }
  }
  setTimeout(() => importInbox().catch(() => {}), 8000);

  void pump();

  // ---------------------------------------------------------------- routes
  const g = deps.guard;
  const isId = (s: string) => /^[0-9a-f-]{36}$/.test(s);
  const summary = (r: any) => ({
    parallax:!!(r.is_parallax||r.creative?.parallax),
    trend_context:r.trend_context||null,
    id: r.id, topic: r.topic, note: r.note, status: r.status, title: r.draft?.title_th ?? null, angle: r.draft?.angle ?? null, created_at: r.created_at,
    planning:plannerStatus(r.status,r.planner_wait??r.planner_checkpoint?.wait,deps.plannerNow?.()), scene_progress:r.scene_progress??null, waits_for_review:waitsForReview(r),
    director_version:directorVersion(r.director_version), presentation_version:presentationVersion(r.presentation_version),
    recurring_character: r.recurring_character === true, presenter_kind:parsePresenterKind(r.presenter_kind, 'legacy'), has_character_reference:r.has_character_reference ?? (Array.isArray(r.characters) && r.characters.length > 0),
    target_seconds: clipLength(r.target_seconds).seconds, narration_style: r.narration_style || 'standard', narration_custom: r.narration_custom || '', source_text_characters: String(r.source_text || '').length,
    updated_at: r.updated_at, estimated_credits: r.estimated_credits, job_id: r.job_id, job_status: r.job_status ?? null, job_progress: r.job_progress ?? null,
    episode_number: r.episode_number ?? null, last: r.last ?? (r.log || []).slice(-1)[0]?.msg ?? null, error: shownError(r.status, waitsForReview(r), r.error), auto_produce: r.auto_produce, source_type: r.source_type ?? 'studio', community_id: r.community_id ?? null,
  });

  const openAIBrainOptions=registerOpenAIBrainCatalog(app,g,deps.models);

  const brainCatalog = deps.brainCatalog ?? classicCatalog;
  // Classic brain catalog: models come from each provider's official model list (read-only,
  // cached for five minutes); ?refresh=1 asks again. Keys are reported by name only.
  app.get('/app/api/studio/brain-models', g, async (c) => {
    const refresh = c.req.query('refresh') === '1';
    const providers = Object.fromEntries(await Promise.all((['openai','anthropic','gemini'] as const).map(async provider => {
      const entry = await brainCatalog.options(provider, refresh);
      const key_name = PROVIDER_KEYS[provider], label = PROVIDER_LABELS[provider];
      const message = entry.status === 'unset' ? `ยังไม่ได้ตั้งค่า ${key_name} บน motion-api จึงเลือก ${label} ไม่ได้` :
        entry.status !== 'ready' ? `ตรวจรายชื่อโมเดลของ ${label} ไม่สำเร็จ หรือคีย์ไม่ผ่านการยืนยัน · กดอัปเดตรายชื่อโมเดลอีกครั้ง` :
        !Object.keys(entry.levels).length && !Object.keys(entry.writing.levels).length ? `ไม่พบโมเดลของ ${label} ที่รองรับเครื่องมือของ Classic` : null;
      return [provider, {...entry, key_name, message}];
    })));
    const ids = [...new Set(Object.values(providers).flatMap((entry: any) => [...entry.models, ...Object.keys(entry.writing?.levels || {})]))];
    return c.json({ providers, labels: Object.fromEntries(ids.map(id => [id, modelLabel(id)])), pricing: Object.fromEntries(ids.map(id => [id, modelPricing(id)])),
      limits: { max_input_tokens: MAX_INPUT_TOKENS, max_turns: MAX_TURNS, max_output_tokens: OUTPUT_LIMITS }, usd_to_thb: THB_PER_USD,
      research: { provider: 'openai', web_search: configured().web_search, firecrawl_credit_limit: 25 },
      // Levels shown are exactly those each provider documents for the model; nothing is mapped down.
      unsupported_levels: { light: 'ไม่มีระดับ Light ใน API ของ OpenAI, Claude หรือ Gemini ที่ตรวจสอบแล้ว จึงไม่แสดง' } });
  });

  app.get('/app/api/studio/status', g, async (c) => {
    const n = (await pool.query(DAILY_STUDIO_DRAFT_COUNT)).rows[0].n;
    const trends = trendSettings();
    const openAI = PROVIDER === 'openai' || trends.enabled ? await openAIBrainOptions() : null;
    const brainOptions = PROVIDER === 'openai' ? openAI : {models:ANTHROPIC_MODELS.map(m=>({...m,...drawingOptions('anthropic',m.id)})), model_catalog:null};
    return c.json({ ...configured(), classic_brains:true, parallax:parallaxEnabled(), creative:{...releaseGates(),styles:lemoStyles(),story_forms:storyForms(lemoStyles())}, presentation:{version:1,label:'โมชั่นกราฟิกแบบเดิม (EP004)',default_style:'classic'}, formats: Object.fromEntries(Object.entries(FORMATS).map(([k, f]) => [k, f.th])), model: MODEL,
      ...brainOptions, reasoning: PROVIDER === 'openai' ? REASONING : null, reasoning_levels: PROVIDER === 'openai' ? REASONING_LEVELS : [], ai_suggestions:!!env.OPENAI_API_KEY, trend_research:{...trends,...openAI}, narration_previews:!!env.OPENAI_API_KEY, narration_styles:NARRATION_STYLES.map(({prompt,...style})=>style), source_text_limit:SOURCE_TEXT_LIMIT, drafts_today: n, daily_limit: DAILY_LIMIT, busy, max_credits: DRAFT_MAX_CREDITS,
      clip_lengths: lengthOptions(ONE_MINUTE_LIMITS) });
  });

  // ---- characters made from photos
  // visual styles for the composer, with a small preview of each (rendered by the worker engine, see worker/engine/styles.py)
  let previews: Record<string, string> = {};
  try { previews = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'style-previews.json'), 'utf8')); } catch { /* previews are optional */ }
  // the channel's default music: the track of a finished episode (owner's choice: EP002, the "คนชื่อตั้ม" clip)
  const musicCandidates = () => pool.query(`
    SELECT DISTINCT ON (e.number) e.number, e.title_th, j.stage_results->'GENERATING_AUDIO'->>'music_key' AS music_key
    FROM jobs j JOIN episodes e ON e.id = j.episode_id
    WHERE e.number IS NOT NULL AND j.stage_results->'GENERATING_AUDIO'->>'music_key' IS NOT NULL
    ORDER BY e.number DESC, j.finished_at DESC NULLS LAST LIMIT 40`);
  app.get('/app/api/studio/music-default', g, async (c) => {
    const [cur, cands] = await Promise.all([pool.query("SELECT data FROM integrations WHERE provider='default_music'"), musicCandidates()]);
    const episode = Number(cur.rows[0]?.data?.episode) || null;
    const list = cands.rows.map((r: any) => ({ number: r.number, title: r.title_th }));
    return c.json({ episode, available: list.some((x) => x.number === episode), title: list.find((x) => x.number === episode)?.title || null, candidates: list });
  });
  app.post('/app/api/studio/music-default', g, async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const n = Number(b.episode);
    if (!Number.isInteger(n) || n < 1) return c.json({ error: 'episode number required' }, 422);
    if (!(await musicCandidates()).rows.some((r: any) => r.number === n)) return c.json({ error: `EP${String(n).padStart(3, '0')} has no music track to reuse` }, 422);
    await pool.query("INSERT INTO integrations (provider, data, updated_at) VALUES ('default_music', $1, now()) ON CONFLICT (provider) DO UPDATE SET data = EXCLUDED.data, updated_at = now()", [JSON.stringify({ episode: n })]);
    return c.json({ ok: true, episode: n });
  });
  app.get('/app/api/studio/styles', g, (c) => c.json({ styles: STYLE_NAMES.map((id) => ({ id, label: STYLES[id].th, about: STYLES[id].en, preview: previews[id] || null })) }));

  app.get('/app/api/studio/characters', g, async (c) => {
    const r = await pool.query('SELECT id, name, look, thumb, created_at, (backdrop IS NOT NULL) AS has_backdrop, (reference_image IS NOT NULL) AS has_photo FROM characters ORDER BY created_at DESC LIMIT 60');
    return c.json({ characters: r.rows, episodes: await finishedStories(pool, r.rows) });
  });

  app.post('/app/api/studio/characters', g, async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const name = String(b.name || '').trim().slice(0, 20);
    if (!name) return c.json({ error: 'ตั้งชื่อตัวละครก่อน (ไม่เกิน 20 ตัวอักษร)' }, 422);
    const image = String(b.image || '');
    if (!/^data:image\/(jpeg|png|webp);base64,/.test(image) || image.length > 2_500_000) return c.json({ error: 'รูปต้องเป็น JPG, PNG หรือ WebP ขนาดไม่เกินประมาณ 1.8 MB' }, 422);
    if (!configured().llm) return c.json({ error: `ยังไม่ได้ตั้งค่า ${configured().key_name} ใน Railway (motion-api)` }, 503);
    if ((await pool.query('SELECT 1 FROM characters WHERE lower(name)=lower($1)', [name])).rowCount) return c.json({ error: 'มีตัวละครชื่อนี้แล้ว' }, 409);
    let res: PhotoResult;
    try { res = await analyzePhoto(image, typeof b.pixels === 'string' && b.pixels.length < 40_000 ? b.pixels : undefined); } catch (e) { return c.json({ error: e instanceof Error ? e.message : String(e) }, 422); }
    const thumb = typeof b.thumb === 'string' && /^data:image\/jpeg;base64,/.test(b.thumb) && b.thumb.length < 60_000 ? b.thumb : null;
    // The analysis takes long enough for a second order of the same name.
    const r = await pool.query(`INSERT INTO characters (name, look, thumb, reference_image) SELECT $1::text,$2::jsonb,$3::text,$4::text
      WHERE NOT EXISTS (SELECT 1 FROM characters WHERE lower(name)=lower($1)) RETURNING id, name, look, thumb, created_at`, [name, JSON.stringify(res.look), thumb, image]);
    if (!r.rows.length) return c.json({ error: 'มีตัวละครชื่อนี้แล้ว' }, 409);
    return c.json({ character: r.rows[0], person_box: res.person_box }, 201);
  });

  // Refresh a saved reference without changing the character ID or old episode packages.
  app.put('/app/api/studio/characters/:id/reference', g, async (c) => {
    const id = c.req.param('id');
    if (!isId(id) || !(await pool.query('SELECT 1 FROM characters WHERE id=$1', [id])).rowCount) return c.json({error:'not found'}, 404);
    const b = await c.req.json().catch(() => ({}));
    const image = String(b.image || '');
    if (!/^data:image\/(jpeg|png|webp);base64,/.test(image) || image.length > 2_500_000) return c.json({error:'รูปต้องเป็น JPG, PNG หรือ WebP ขนาดไม่เกินประมาณ 1.8 MB'}, 422);
    if (!configured().llm) return c.json({error:'ยังไม่ได้เชื่อม AI'}, 503);
    try {
      const res = await analyzePhoto(image, typeof b.pixels === 'string' && b.pixels.length < 40_000 ? b.pixels : undefined);
      const thumb = typeof b.thumb === 'string' && /^data:image\/jpeg;base64,/.test(b.thumb) && b.thumb.length < 60_000 ? b.thumb : null;
      const r = await pool.query('UPDATE characters SET look=$2, reference_image=$3, thumb=$4 WHERE id=$1 RETURNING id,name,look,thumb,created_at', [id, JSON.stringify(res.look), image, thumb]);
      return c.json({character:r.rows[0]});
    } catch (e) { return c.json({error:e instanceof Error ? e.message : String(e)}, 422); }
  });

  // the browser erases the person from the photo and sends back only the background (small JPEG)
  app.put('/app/api/studio/characters/:id/backdrop', g, async (c) => {
    const id = c.req.param('id');
    if (!isId(id)) return c.json({ error: 'not found' }, 404);
    const b = await c.req.json().catch(() => ({}));
    const img = String(b.backdrop || '');
    if (!/^data:image\/jpeg;base64,/.test(img) || img.length > 200_000) return c.json({ error: 'backdrop must be a JPEG data URL under ~150 KB' }, 422);
    const r = await pool.query('UPDATE characters SET backdrop=$2 WHERE id=$1 RETURNING id', [id, img]);
    return r.rowCount ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
  });

  app.delete('/app/api/studio/characters/:id', g, async (c) => {
    const id = c.req.param('id');
    if (!isId(id)) return c.json({ error: 'not found' }, 404);
    await pool.query('DELETE FROM characters WHERE id=$1', [id]);
    return c.json({ ok: true });
  });

  app.get('/app/api/studio/drafts', g, async (c) => {
    // This polled list must not load private planner transcripts or reference images.
    const r = await pool.query(`SELECT d.id, d.creative ? 'parallax' AS is_parallax, d.topic, d.note, d.status, d.trend_context, d.created_at, d.updated_at,
      d.director_version, d.presentation_version, d.recurring_character, d.presenter_kind, d.target_seconds, d.narration_style,
      d.narration_custom, d.source_text, d.estimated_credits, d.job_id, d.error, d.problems, d.auto_produce, d.source_type, d.community_id,
      jsonb_build_object('title_th', d.draft->'title_th', 'angle', d.draft->'angle') AS draft,
      (d.log->-1)->>'msg' AS last,
      d.planner_checkpoint->'wait' AS planner_wait, ${DRAFT_SCENE_PROGRESS},
      (jsonb_typeof(d.characters)='array' AND d.characters <> '[]'::jsonb) AS has_character_reference,
      j.status AS job_status, j.progress AS job_progress, e.number AS episode_number FROM drafts d
      LEFT JOIN jobs j ON j.id = d.job_id LEFT JOIN episodes e ON e.id = d.episode_id
      WHERE d.status <> 'discarded' AND ${IS_STUDIO_DRAFT} ORDER BY d.created_at DESC LIMIT 40`);
    const costs=await costsByJob(pool,r.rows.filter(x=>x.job_status==='READY_TO_POST').map(x=>x.job_id));
    return c.json({drafts:r.rows.map(x=>{
      const report=costs.get(x.job_id);
      return {...summary(x),costs:report&&{usd:report.usd,estimated_usd:report.estimated_usd,partial:report.partial}};
    })});
  });

  // Display names of a Classic draft's brains and stage models. The draft view shows them even
  // before, or without, a brain catalog load (a link opened at page load, an unreachable provider).
  const draftBrainLabels = (r: any) => {
    const saved = r.creative?.engine === 'classic' ? r.creative.classic_brains : null;
    if (!saved) return null;
    const stages = Array.isArray(r.usage?.stages) ? r.usage.stages : [];
    const ids = [saved.writing?.model, saved.drawing?.model, ...stages.map((s: any) => s?.model)].filter((id): id is string => typeof id === 'string' && !!id);
    return Object.fromEntries([...new Set(ids)].map(id => [id, modelLabel(id)]));
  };
  // The lineage's spend cap ledger for the draft view (planned research, writing, drawing and repairs).
  const spendView = async (r: any) => {
    const lineage = spendLineageOf(r);
    try {
      const status = await spendStore(pool).status(lineage);
      if (status) return {...status, remaining_usd: Math.max(0, status.cap_usd - status.committed_usd), usd_to_thb: THB_PER_USD};
    } catch (e) { console.error('studio spend status', r.id, e instanceof Error ? e.message : e); return null; }
    const cap = Number(r.creative?.spend_cap_usd);
    return Number.isFinite(cap) && cap > 0 ? {lineage_id: lineage, cap_usd: cap, committed_usd: 0, settled_usd: 0, reserved_usd: 0, remaining_usd: cap, blocked_reason: null, requests: 0, usd_to_thb: THB_PER_USD} : null;
  };
  // The press checks this again. A ledger that cannot be read must not hide the draft.
  const refusalView = async (r: any) => {
    if (!['ready', 'failed'].includes(r.status)) return null;
    try { return await rewriteRefusal(r, r.status === 'ready', r.model, r.creative?.classic_brains); }
    catch (e) { console.error('studio rewrite check', r.id, e instanceof Error ? e.message : e); return null; }
  };
  app.get('/app/api/studio/drafts/:id', g, async (c) => {
    const id = c.req.param('id');
    if (!isId(id)) return c.json({ error: 'not found' }, 404);
    const r = (await pool.query(`SELECT d.*, j.status AS job_status, j.progress AS job_progress, j.error AS job_error, e.number AS episode_number, ${DRAFT_SCENE_PROGRESS} FROM drafts d
      LEFT JOIN jobs j ON j.id = d.job_id LEFT JOIN episodes e ON e.id = d.episode_id WHERE d.id=$1 AND d.removed_at IS NULL AND ${IS_STUDIO_DRAFT}`, [id])).rows[0];
    if (!r) return c.json({ error: 'not found' }, 404);
    const dr = r.draft ? { ...r.draft } : null;
    if (dr) { delete dr.research_seen; if (Array.isArray(dr.cast)) dr.cast = dr.cast.map((x: any) => { const { backdrop, ...rest } = x; return { ...rest, has_backdrop: !!backdrop }; }); }
    // How long the script runs, with the pace measured from finished clips. Parallax estimates its own board.
    const lines = dr?.script ?? r.storyboard?.script;
    const script = !r.creative?.parallax && Array.isArray(lines) ? lines.map((s: any) => ({text: String(s.text ?? '')})) : [], engine = r.creative?.engine === 'lemo' ? 'lemo' : 'classic';
    const plan = r.storyboard?.creative, rests = worldRests(plan), estimated = script.length ? Math.round(clipSeconds(script, engine) + rests) : null;
    // A script with pictures of its own changes only by a new draft, which may be refused. The others are edited on the page.
    const refusal = await refusalView(r), open = !refusal || engine === 'lemo' || !r.creative && !dr?.storyboard;
    const notice = script.length && r.status === 'ready' ? lengthNotice(clipLength(r.target_seconds), script, engine, open, rests) : null;
    // The weak points of a story in one world are no reason to refuse it. The owner reads them before the approval.
    const people = engine === 'lemo' && !r.creative.parallax ? peopleProblems(r.characters ?? [], r.storyboard ?? {}).map(problem => problem.th) : [], world = isWorld(r.creative?.settings) && plan?.world;
    const notes = script.length && r.status === 'ready' && (world || people.length) ? {story_notes: [...(world ? worldNotes(plan, lines) : []), ...people]} : {};
    const continues = await goesOn(pool, r);
    let costs=r.job_status==='READY_TO_POST'?(await costsByJob(pool,[r.job_id])).get(r.job_id):undefined;
    if(!r.creative&&r.status==='ready'&&r.draft){
      const parsed=Draft.safeParse(r.draft);
      if(parsed.success)costs=legacyQuote(r,buildPackage(r.topic,parsed.data,r.draft.research_seen||[]));
    }
    return c.json({ ...summary(r),estimated_seconds:estimated,length_notice:notice,...notes,...(continues?{continues}:{}),...(r.creative?.parallax?{}:{clip_lengths:lengthOptions(ONE_MINUTE_LIMITS)}),...(r.creative?.engine==='lemo'&&!r.creative.parallax?{story_forms:storyForms(lemoStyles())}:{}),costs,uncertain_planner_charge:needsFreshPlannerConsent(r),legacy_resume:PROVIDER==='openai'?legacyPlannerReceipt(r):null,creative:r.creative,storyboard:r.storyboard, log: r.log, draft: dr, movements: motionLabels(dr?.scenes), problems: r.problems, usage: r.usage, model: r.model, reasoning: r.reasoning, job_error: r.job_error ?? null,
      brain_labels: draftBrainLabels(r),
      research_budget: env.FIRECRAWL_API_KEY ? await new PgResearchBudget(pool).snapshot(r.research_job_id || r.id) : null, spend: await spendView(r),
      rewrite_refusal: refusal, research: r.research, story_mode: r.story_mode || 'name_story', source_text:r.source_text || '' });
  });

  app.post('/app/api/studio/drafts/:id/research-budget',g,async(c)=>{
    const id=c.req.param('id');
    if (!isId(id)) return c.json({error:'not found'},404);
    const row=(await pool.query(STUDIO_DRAFT_BY_ID,[id])).rows[0];
    if (!row) return c.json({error:'not found'},404);
    const b=await c.req.json().catch(()=>({}));
    if (b.approved !== true || b.confirmation !== `APPROVE FIRECRAWL TOTAL ${b.limit}`) return c.json({error:'Explicit owner approval of the new total is required.'},422);
    try {
      const budget=await new PgResearchBudget(pool).approve(row.research_job_id || row.id,b.limit);
      await log(id,`เจ้าของอนุมัติงบ Firecrawl รวม ${budget.limit} เครดิตสำหรับ Research Job นี้`);
      return c.json({research_budget:budget});
    } catch(e) {return c.json({error:e instanceof Error ? e.message : 'Budget approval failed'},409);}
  });

  registerLegacyPlannerResume(app,pool,{
    guard:g, wake:()=>{void pump().catch(e=>console.error('studio resume queue',e));},
    readResponse:async responseId=>{
      if(PROVIDER!=='openai' || !env.OPENAI_API_KEY) throw Error('OpenAI unavailable');
      return openaiResponse({}, {responseId,pollOnce:true,apiKey:env.OPENAI_API_KEY,baseUrl:OPENAI_URL});
    },
  });

  registerClassicRecovery(app,pool,{
    guard:g,
    readReceipt:async responseId=>{
      if(!env.OPENAI_API_KEY) throw Error('เปิดคำตอบ OpenAI เดิมไม่ได้');
      return openaiResponse({}, {responseId,pollOnce:true,apiKey:env.OPENAI_API_KEY,baseUrl:OPENAI_URL});
    },
    build:async(row, metadata, motionReview, shown)=>{
      const board=Storyboard.parse(row.storyboard), artwork=Artwork.parse(row.artwork);
      if(!artworkComplete(artwork,board)) throw Error('ภาพหรือคนในร่างยังไม่ครบตาม storyboard');
      const recurring=row.recurring_character===true, characters=row.characters || [];
      const kind=parsePresenterKind(row.presenter_kind,'legacy');
      const canonical=draftWithCharacterPolicy({
        ...mergeArtwork({...metadata,script:board.script,art:artwork.art,scenes:[],cast:[]},artwork),storyboard:board,
        story_mode:row.story_mode || 'name_story',motion_review:motionReview || undefined
      },recurring,kind,directorVersion(row.director_version),row.note || '',presentationVersion(row.presentation_version));
      const cast=applyCast(Draft.parse(canonical),characters);
      const d=withMotion({...cast,...parseNarration(row),target_seconds:chosenSeconds(row.target_seconds),cover_mode:'opening_frame' as const,
        style:row.style && STYLES[row.style]?row.style:recurring?'classic':cast.style,music_mode:row.music_mode==='ai'?'ai' as const:'default' as const},shown);
      const evidence=savedResearchEvidence(row.research || []);
      const seen=new Map(evidence.map(s=>[normUrl(s.url),s]));
      // Like the way to production: which formats other clips use was a rule for the writer, and those clips change while a draft waits.
      const {problems,warnings}=checkDraft(d,seen,[],{bespoke:true,requiredNames:characters.map((c:ReqChar)=>c.name),
        ownerNote:row.note || '',allowPendingMotionReview:motionReview===undefined});
      const final=finalCheck(row.topic,d,evidence);
      problems.push(...final.errs);
      if(problems.length) throw Error(problems.join(' · '));
      const draft={...d,warnings,research_seen:evidence};
      if(row.creative && motionReview!==undefined) prepareCreative({...row,draft});
      return {draft,payload:artCheckPayload(d),estimated:final.est};
    }
  });

  // Owner-only diagnostics for responses already associated with this draft. Never returns keys or reference images.
  app.get('/app/api/studio/drafts/:id/diagnostics', g, async (c) => {
    const id = c.req.param('id');
    if (!isId(id)) return c.json({error:'not found'},404);
    const row = (await pool.query(STUDIO_DRAFT_BY_ID,[id])).rows[0];
    if (!row) return c.json({error:'not found'},404);
    const responseId = String(c.req.query('response_id') || '');
    const allowed = (row.log || []).flatMap((x:any)=>String(x.msg || '').match(/resp_[a-zA-Z0-9_-]+/g) || []);
    const state = {storyboard:row.storyboard, artwork:row.artwork, problems:row.problems};
    if (!responseId) return c.json({...state,response_ids:allowed});
    if (!allowed.includes(responseId)) return c.json({error:'response does not belong to this draft'},404);
    if (PROVIDER !== 'openai' || !env.OPENAI_API_KEY) return c.json({error:'provider unavailable'},503);
    const response = await fetch(OPENAI_URL+'/v1/responses/'+responseId,{headers:{authorization:'Bearer '+env.OPENAI_API_KEY},signal:AbortSignal.timeout(60_000)});
    if (!response.ok) return c.json({error:'provider response unavailable',status:response.status},502);
    const data:any = await response.json();
    const calls = (data.output || []).filter((x:any)=>x.type==='function_call').map((x:any)=>{
      let input:any; try {input=JSON.parse(x.arguments || '{}');} catch {return {name:x.name,error:'invalid JSON'};}
      if (!input || typeof input!=='object' || Array.isArray(input)) return {name:x.name,error:'Expected an arguments object'};
      if (x.name==='submit_episode' && row.creative?.engine==='lemo'){
        try {
          prepareCreative({...row,draft:savedLemoDraft(row,input)});
          return {name:x.name,fields:Object.keys(input),input,issues:[]};
        } catch(error) {
          const issues=error instanceof z.ZodError?error.issues:[{message:error instanceof Error?error.message:String(error)}];
          return {name:x.name,fields:Object.keys(input),input,issues};
        }
      }
      const parsed = x.name === 'submit_episode' ? Draft.safeParse({...mergeArtwork({script:row.storyboard?.script,...input},row.artwork || emptyArtwork()),storyboard:row.storyboard}) : null;
      return {name:x.name,fields:Object.keys(input),input,issues:parsed && !parsed.success ? parsed.error.issues : []};
    });
    return c.json({status:data.status,incomplete_details:data.incomplete_details,output_types:(data.output || []).map((x:any)=>x.type),calls,text:(data.output || []).filter((x:any)=>x.type==='message').flatMap((x:any)=>x.content || []).map((x:any)=>String(x.text || '')).join('\n').slice(0,6000)});
  });

  // Recover a completed metadata response after a validation fix/restart.
  // Only GET an already-recorded response; never submit a second paid request.
  app.post('/app/api/studio/drafts/:id/recover',g,async(c)=>{
    const id=c.req.param('id');if(!isId(id))return c.json({error:'not found'},404);
    const row=(await pool.query(STUDIO_DRAFT_BY_ID,[id])).rows[0];
    if(row?.creative?.engine!=='lemo'||!row.storyboard)return c.json({error:'No saved Lemo storyboard'},409);
    if(row.status==='ready'||row.status==='submitted')return c.json({id,duplicate:true});
    if(row.status!=='failed')return c.json({error:'Wait for the current planner to finish'},409);
    const body=await c.req.json().catch(()=>({})),responseId=String(body.response_id||'');
    const allowed=(row.log||[]).flatMap((x:any)=>String(x.msg||'').match(/resp_[a-zA-Z0-9_-]+/g)||[]);
    if(!allowed.includes(responseId))return c.json({error:'response does not belong to this draft'},404);
    if(PROVIDER!=='openai'||!env.OPENAI_API_KEY)return c.json({error:'provider unavailable'},503);
    const response=await fetch(OPENAI_URL+'/v1/responses/'+responseId,{headers:{authorization:'Bearer '+env.OPENAI_API_KEY},signal:AbortSignal.timeout(60_000)});
    if(!response.ok)return c.json({error:'Saved provider response unavailable'},502);
    const data:any=await response.json();
    if(data.status!=='completed')return c.json({error:'Recorded response is not complete; no new request submitted'},409);
    const call=(data.output||[]).find((x:any)=>x.type==='function_call'&&x.name==='submit_episode');
    if(!call)return c.json({error:'This response has no completed episode metadata'},422);
    try{
      const draft=savedLemoDraft(row,JSON.parse(call.arguments),body.reviewed_citation);
      prepareCreative({...row,draft});
      if(row.creative.parallax)row.creative.parallax.board=makeBoard({...row,draft,parallax:row.creative.parallax});
      const stamp=new Date().toISOString();
      const messages=body.reviewed_citation ? [{at:stamp,msg:`แก้แหล่งอ้างอิงลำดับ ${body.reviewed_citation.index+1} หลังตรวจต้นฉบับ: ${body.reviewed_citation.original_url} → ${body.reviewed_citation.url}`}] : [];
      messages.push({at:stamp,msg:'กู้บทจากคำตอบ OpenAI ที่บันทึกไว้แล้ว · ไม่มีการเรียกสร้างใหม่หรือส่งผลิตอัตโนมัติ'});
      const changed=await pool.query("UPDATE drafts SET draft=$2,status='ready',problems='[]',error=NULL,creative=$4,log=log||$3::jsonb,updated_at=now() WHERE id=$1 AND status='failed' RETURNING id",[id,JSON.stringify(draft),JSON.stringify(messages),JSON.stringify(row.creative)]);
      if(!changed.rowCount)return c.json({error:'Draft changed during recovery'},409);
      return c.json({id,recovered:true,response_id:responseId});
    }catch(error){return c.json({error:error instanceof Error?error.message:String(error)},422);}
  });

  app.post('/app/api/studio/drafts', g, async (c) => {
    const b = await c.req.json().catch(() => ({}));
    let request;
    try { request = draftRequest(c.req.header('idempotency-key'), 'create', b); }
    catch { return c.json({error:'invalid idempotency-key'},422); }
    if (request.key) {
      const old = (await pool.query('SELECT id, request_hash FROM drafts WHERE request_key=$1',[request.key])).rows[0];
      if (old) return old.request_hash === request.hash ? c.json({id:old.id},201) : c.json({error:'idempotency-key already used for different input'},409);
    }
    let creative:any=null;
    if(b.creative){
      try{
        const input=b.creative;
        if(input.engine==='lemo'){
          const brain=brainFor({settings:input},input.writing_brain?.model??b.model??MODEL);
          if(brain.reasoning===undefined){
            const level=drawingDefault(brain.provider,brain.model);
            if(level)input.scene_brain={...brain,reasoning:level};
          }
        }
        const settings=CreativeSettings.parse(input);
        if(settings.engine==='lemo'){
          const gates=releaseGates();
          if(!gates.enabled&&!gates.development)return c.json({error:'Lemo is disabled pending release approval'},409);
          if(settings.writing_brain){
            await sceneCatalog.verifyWriting(settings.writing_brain);
            if((b.model!==undefined&&b.model!==settings.writing_brain.model)||(b.reasoning!==undefined&&b.reasoning!==settings.writing_brain.reasoning))
              throw Error('สมองเขียนบทไม่ตรงกับโมเดลหรือระดับการคิดที่ส่งมา');
          }
          settings.scene_brain=brainFor({settings},b.model??MODEL);
          await sceneCatalog.verify(settings.scene_brain);
        }
        creative={engine:settings.engine,settings};
      }catch(e){return c.json({error:String(e)},422);}
    }
    // Classic: each draft stores its own writing and drawing brain, checked against the catalog.
    let classicBrains: ClassicBrainsT | null = null;
    if (b.classic_brains !== undefined) {
      try {
        if (creative?.engine !== 'classic') throw Error('เลือกสมองเขียนบทและสมองวาดฉากแยกกันได้เฉพาะ Classic');
        classicBrains = parseClassicBrains(b.classic_brains);
        if ((b.model !== undefined && b.model !== classicBrains.writing.model) || (b.reasoning !== undefined && b.reasoning !== classicBrains.writing.reasoning) ||
            (b.drawing_reasoning !== undefined && b.drawing_reasoning !== classicBrains.drawing.reasoning))
          throw Error('สมองเขียนบทหรือสมองวาดฉากไม่ตรงกับโมเดลและระดับการคิดที่ส่งมา');
        await brainCatalog.verifyClassic(classicBrains.writing, 'writing');
        await brainCatalog.verifyClassic(classicBrains.drawing, 'drawing');
      } catch (e) { return c.json({error: e instanceof Error ? e.message : String(e)}, 422); }
    }
    // Optional hard USD cap for every planning request of this draft and its retries and rewrites.
    let spendCap: number | undefined;
    try {
      spendCap = parseSpendCap(b.spend_cap_usd);
      if (spendCap !== undefined && !classicBrains) throw Error('ตั้งเพดานค่าใช้จ่ายได้เฉพาะ Classic ที่เลือกสมองเขียนบทและสมองวาดฉาก');
    } catch (e) { return c.json({error: e instanceof Error ? e.message : String(e)}, 422); }
    if(b.parallax!==undefined){
      if(!parallaxEnabled()||creative?.engine!=='lemo'||b.parallax_planning_approved!==true)
        return c.json({error:'ต้องเปิด Parallax และยืนยันค่าเขียนบทก่อน'},409);
      const result=ParallaxSettings.safeParse(b.parallax);
      if(!result.success)return c.json({error:'ตรวจการตั้งค่า Parallax อีกครั้ง',problems:result.error.issues.map(i=>i.path.join('.'))},422);
      const p=result.data;
      if(creativeHash(p.writing_brain)!==creativeHash(creative.settings.writing_brain??null)||
        creativeHash(p.scene_brain)!==creativeHash(creative.settings.scene_brain??null)||
        p.voice_model!==creative.settings.tts_model||p.max_usd!==creative.settings.max_usd||
        (p.fps===60&&env.PARALLAX_60FPS_VERIFIED!=='true'))return c.json({error:'การตั้งค่า Parallax ไม่ตรงกับใบสั่งงาน'},422);
      if(isWorld(creative.settings))return c.json({error:'เรื่องสั้นในโลกเดียวใช้ร่วมกับ Parallax ไม่ได้'},422);
      creative.parallax={settings:p};
    }
    const storyMode = b.story_mode === 'general' ? 'general' : 'name_story';
    let sourceText: string, narration: ReturnType<typeof parseNarration>, recurringCharacter: boolean, presenterKind: PresenterKind, targetSeconds: number;
    try { sourceText = storyMode === 'general' ? parseSourceText(b.source_text) : ''; narration = parseNarration(b); recurringCharacter = parseRecurringCharacter(b.recurring_character); presenterKind = parsePresenterKind(b.presenter_kind);
      targetSeconds = creative?.parallax ? DEFAULT_SECONDS : parseClipLength(b.target_seconds); } // Parallax has its own target length
    catch (e) { return c.json({error:e instanceof Error ? e.message : 'invalid narration or source text'},422); }
    if (recurringCharacter && isWorld(creative?.settings)) return c.json({error: NO_PRESENTER}, 422);
    const topic = String(b.topic || sourceText.slice(0,120)).trim().slice(0, 400);
    if (topic.length < 4) return c.json({ error: 'พิมพ์หัวข้ออย่างน้อย 4 ตัวอักษร' }, 422);
    const cf = configured();
    // Saved brains were checked against their own keys above; research always needs OpenAI.
    if (classicBrains ? !cf.web_search : !researchReady(cf)) return c.json({ error: `ยังไม่ได้ตั้งค่า ${classicBrains ? 'OPENAI_API_KEY (Web Search first)' : researchMissing(cf)} ใน Railway (motion-api)` }, 503);
    const n = (await pool.query(DAILY_STUDIO_DRAFT_COUNT)).rows[0].n;
    if (n >= DAILY_LIMIT) return c.json({ error: `ครบโควตา ${DAILY_LIMIT} ร่างต่อวันแล้ว` }, 429);
    const writing=creative?.settings?.writing_brain ?? classicBrains?.writing;
    const model = writing?.model ?? b.model ?? MODEL;
    if (typeof model !== 'string' || !MODEL_RE.test(model) || (!writing && PROVIDER === 'openai' && !(await readModels(deps.models)).ids.includes(model))) {
      return c.json({error:'เลือกสมองที่ใช้ได้จากรายชื่อโมเดลล่าสุด'}, 422);
    }
    if(creative?.engine==='lemo'&&!writing&&b.reasoning!==undefined&&!REASONING_LEVELS.includes(b.reasoning))
      return c.json({error:'สมองเขียนบทไม่รองรับระดับที่เลือก'},422);
    const reasoning = writing?.reasoning ?? (REASONING_LEVELS.includes(b.reasoning) ? b.reasoning : REASONING);
    // Snapshot on creation so deployments and retries never change old artwork.
    if(classicBrains)Object.assign(creative,{classic_brains:classicBrains,drawing_reasoning:classicBrains.drawing.reasoning,...(spendCap!==undefined?{spend_cap_usd:spendCap,spend_lineage:randomUUID()}:{})});
    else{
      try{validateDrawingRequest(creative?.engine,model,b.drawing_reasoning);}
      catch(e){return c.json({error:String(e)},422);}
      if(creative?.engine==='classic')creative.drawing_reasoning=b.drawing_reasoning??drawingDefault(PROVIDER,model);
    }
    const ids: string[] = (Array.isArray(b.characters) ? b.characters : []).map(String).filter(isId).slice(0, 3);
    const chars = ids.length ? eachOnce((await pool.query('SELECT id, name, look, backdrop FROM characters WHERE id = ANY($1::uuid[]) ORDER BY array_position($1::uuid[], id)', [ids])).rows.map((x: any) => ({ id: x.id, name: x.name, look: x.backdrop ? { ...x.look, backdrop: x.backdrop } : x.look }))) : [];
    let before: Awaited<ReturnType<typeof goOn>> | null = null;
    if (b.continues !== undefined && b.continues !== null) {
      try { before = await goOn(pool, {id: b.continues, anew: b.anew === true}, creative?.settings, chars); creative.settings = before.settings; }
      catch (e) { return c.json({error: e instanceof Error ? e.message : String(e)}, 422); }
    }
    const style = typeof b.style === 'string' && (STYLES[b.style] || b.style==='auto') ? b.style : 'classic';
    const musicMode = b.music_mode === 'ai' ? 'ai' : 'default';
    let trendContext;
    try{trendContext=await selectedContext(pool,b.topic_selection,topic,storyMode==='name_story');}catch(e){return c.json({error:e instanceof Error?e.message:'invalid topic selection'},422);}
    const r = await pool.query('INSERT INTO drafts (topic, note, auto_produce, model, reasoning, characters, style, music_mode, story_mode, source_text, request_key, request_hash, narration_style, narration_custom, recurring_character, presenter_kind, director_version, presentation_version, creative, trend_context, research_job_id, target_seconds) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,COALESCE($21::uuid,gen_random_uuid()),$22) ON CONFLICT (request_key) DO NOTHING RETURNING id',
      [topic, String(b.note || '').trim().slice(0, 1000) || null, creative?false:!!b.auto_produce, model, writing||PROVIDER === 'openai' ? reasoning : null, JSON.stringify(before?.people ?? chars), style, musicMode, storyMode, sourceText || null, request.key, request.hash, narration.narration_style, narration.narration_custom, recurringCharacter, presenterKind, 1, creative?.engine==='lemo'?0:1, creative?JSON.stringify(creative):null,trendContext?JSON.stringify(trendContext):null,trendContext?.research_job_id||null,targetSeconds]);
    if (!r.rows.length) {
      const old = (await pool.query('SELECT id, request_hash FROM drafts WHERE request_key=$1',[request.key])).rows[0];
      return old?.request_hash === request.hash ? c.json({id:old.id},201) : c.json({error:'idempotency-key already used for different input'},409);
    }
    if(trendContext?.trend_ids.length)await pool.query('UPDATE trend_sources SET used_in_studio=true,created_topic=$2,notion_synced_at=NULL WHERE id=ANY($1::uuid[])',[trendContext.trend_ids,topic]);
    await log(r.rows[0].id, 'รับหัวข้อแล้ว รอคิว' + (before ? ` · เล่าต่อจาก “${before.title}”` : ''));
    pump();
    return c.json({ id: r.rows[0].id }, 201);
  });

  // owner edits before producing: title, narration text per segment, captions
  app.patch('/app/api/studio/drafts/:id', g, async (c) => {
    const id = c.req.param('id');
    if (!isId(id)) return c.json({ error: 'not found' }, 404);
    const row = (await pool.query(STUDIO_DRAFT_BY_ID, [id])).rows[0];
    if (!row || !row.draft) return c.json({ error: 'not found' }, 404);
    if(row.creative?.parallax)return c.json({error:'แก้ในสตอรีบอร์ด Parallax'},409);
    if (row.status !== 'ready') return c.json({ error: `แก้ได้เฉพาะร่างที่พร้อมตรวจ (ตอนนี้: ${row.status})` }, 409);
    const b = await c.req.json().catch(() => ({}));
    if (b.recurring_character !== undefined) {
      try { if (parseRecurringCharacter(b.recurring_character) !== (row.recurring_character === true)) return c.json({error:'ใช้เขียนใหม่เพื่อเปลี่ยนตัวเลือกตัวละครต่อเนื่อง ให้บทและภาพทุกฉากสอดคล้องกัน'},422); }
      catch(e) { return c.json({error:e instanceof Error ? e.message : 'invalid character option'},422); }
    }
    if (b.presenter_kind !== undefined) {
      try { if (parsePresenterKind(b.presenter_kind) !== parsePresenterKind(row.presenter_kind, 'legacy')) return c.json({error:'ใช้เขียนใหม่เพื่อเปลี่ยนรูปแบบผู้เล่า ให้ตัวละครและภาพทุกฉากสอดคล้องกัน'},422); }
      catch(e) { return c.json({error:e instanceof Error ? e.message : 'invalid presenter kind'},422); }
    }
    if (b.target_seconds !== undefined) {
      try { if (parseClipLength(b.target_seconds) !== clipLength(row.target_seconds).seconds) return c.json({error:'ใช้เขียนใหม่เพื่อเปลี่ยนความยาวคลิป ให้บทและภาพทุกฉากสอดคล้องกัน'},422); }
      catch(e) { return c.json({error:e instanceof Error ? e.message : 'invalid clip length'},422); }
    }
    let d:Record<string,any>;
    try {d=draftWithCharacterPolicy(row.draft, row.recurring_character === true, parsePresenterKind(row.presenter_kind, 'legacy'),directorVersion(row.director_version),row.note || '',presentationVersion(row.presentation_version));}
    catch(error){return c.json({error:'invalid directed draft',problems:[error instanceof Error?error.message:'invalid directed draft']},422);}
    if (typeof b.title_th === 'string' && b.title_th.trim()) d.title_th = b.title_th.trim().slice(0, 90);
    if (typeof b.style === 'string' && STYLES[b.style]) d.style = b.style;   // only changes how the clip is drawn; the script stays checked
    if (b.music_mode === 'default' || b.music_mode === 'ai') d.music_mode = b.music_mode;
    if (Array.isArray(b.script)) {
      const map = new Map(b.script.map((s: any) => [String(s.id), String(s.text || '').trim()]));
      d.script = d.script.map((s: any) => (map.has(s.id) && map.get(s.id) ? { ...s, text: map.get(s.id) } : s));
    }
    if (d.storyboard && JSON.stringify(d.script) !== JSON.stringify(row.draft.script)) return c.json({error:'บทนี้มีภาพวาดตามสตอรีบอร์ดแล้ว ใช้ปุ่มเขียนใหม่พร้อมระบุบทที่ต้องการ เพื่อให้ AI วาดและตรวจภาพให้ตรงกับบทใหม่'}, 422);
    if (b.captions && typeof b.captions === 'object') for (const k of ['facebook', 'instagram', 'tiktok', 'youtube', 'twitter']) if (typeof b.captions[k] === 'string') d.captions = { ...d.captions, [k]: b.captions[k] };
    const parsed = Draft.safeParse(d);
    if (!parsed.success) return c.json({ error: 'invalid', problems: parsed.error.issues.slice(0, 10).map((i) => `${i.path.join('.')}: ${i.message}`) }, 422);
    const { problems, warnings } = checkDraft(parsed.data, null, [], {requiredNames:(row.characters || []).map((character:any)=>character.name),ownerNote:row.note || ''});
    // timing words that no longer appear only shift an animation to the segment start: keep them as warnings for edited text
    const hard = problems.filter((p) => !isOwnerSoft(p));
    const soft = problems.filter((p) => isOwnerSoft(p)).map((p) => p + ' (ภาพนี้จะขึ้นตามตำแหน่งโดยประมาณ)');
    if (hard.length) return c.json({ error: 'ยังแก้ไม่ผ่าน', problems: hard }, 422);
    const f = finalCheck(row.topic, parsed.data, d.research_seen || []);
    if (f.errs.length) return c.json({ error: 'ยังแก้ไม่ผ่าน', problems: f.errs }, 422);
    d.warnings = [...warnings, ...soft];
    await pool.query('UPDATE drafts SET draft=$2, estimated_credits=$3, updated_at=now() WHERE id=$1', [id, JSON.stringify(d), f.est]);
    await log(id, 'แก้ไขโดยเจ้าของ');
    return c.json({ ok: true, estimated_credits: f.est, warnings: d.warnings });
  });

  app.post('/app/api/studio/drafts/:id/produce', g, async (c) => {
    const id = c.req.param('id');
    if (!isId(id)) return c.json({ error: 'not found' }, 404);
    const r = await produce(id);
    return c.json(r.body, r.status as 200);
  });

  app.post('/app/api/studio/drafts/:id/rewrite', g, async (c) => {
    const id = c.req.param('id');
    if (!isId(id)) return c.json({ error: 'not found' }, 404);
    const row = (await pool.query(STUDIO_DRAFT_BY_ID, [id])).rows[0];
    if (!row) return c.json({ error: 'not found' }, 404);
    const b = await c.req.json().catch(() => ({}));
    let request;
    try { request = draftRequest(c.req.header('idempotency-key'), 'rewrite:'+id, b); }
    catch { return c.json({error:'invalid idempotency-key'},422); }
    if (request.key) {
      const old = (await pool.query('SELECT id, request_hash FROM drafts WHERE request_key=$1',[request.key])).rows[0];
      if (old) return old.request_hash === request.hash ? c.json({id:old.id},201) : c.json({error:'idempotency-key already used for different input'},409);
    }
    const cf = configured();
    if (!researchReady(cf)) return c.json({ error: 'ยังไม่ได้ตั้งค่า API key ใน Railway' }, 503);
    if (needsFreshPlannerConsent(row) && b.confirm_new_planning !== true) {
      return c.json({error:'ยังยืนยันยอดของคำขอก่อนไม่ได้ การเริ่มร่างใหม่อาจใช้เครดิตซ้ำ กรุณายืนยันก่อนเริ่ม'},409);
    }
    if(row.creative?.parallax&&(!parallaxEnabled()||b.creative||row.job_id||row.status!=='failed'||row.creative.parallax.board))return c.json({error:'แก้ในสตอรีบอร์ด Parallax หรือสร้างร่างใหม่'},409);
    let rewriteCreative=row.creative;
    if(row.creative&&b.creative){
      try{
        const settings=CreativeSettings.parse({...row.creative.settings,...b.creative});
        if(settings.engine!==row.creative.engine||row.creative.settings.writing_brain&&!settings.writing_brain)throw Error('การตั้งค่าร่างไม่ครบ');
        if(row.creative.engine==='lemo'&&settings.scene_brain)await sceneCatalog.verify(settings.scene_brain);
        rewriteCreative={engine:row.creative.engine,settings,...(row.creative.classic_brains?{classic_brains:row.creative.classic_brains}:{}),
          ...(row.creative.spend_cap_usd!=null?{spend_cap_usd:row.creative.spend_cap_usd,spend_lineage:row.creative.spend_lineage}:{})};
      }catch(e){return c.json({error:String(e)},422);}
    }
    // The spend cap belongs to the research lineage: a rewrite keeps it and cannot raise, lower or add one.
    try {
      const asked = parseSpendCap(b.spend_cap_usd);
      if (asked !== undefined && asked !== (row.creative?.spend_cap_usd ?? null))
        return c.json({error: row.creative?.spend_cap_usd != null ? 'เพดานค่าใช้จ่ายของงานนี้ตั้งไว้แล้ว เปลี่ยนตอนเขียนใหม่ไม่ได้' : 'ตั้งเพดานค่าใช้จ่ายได้ตอนสร้างร่างใหม่เท่านั้น'}, 422);
    } catch (e) { return c.json({error: e instanceof Error ? e.message : String(e)}, 422); }
    // Classic brains: a rewrite keeps the saved pair. A different pair applies to the remaining
    // work only after the owner confirms it, because the provider, model and cost change.
    let classicBrains: ClassicBrainsT | null = null;
    try {
      if (rewriteCreative?.engine === 'classic' && rewriteCreative.classic_brains) classicBrains = parseClassicBrains(rewriteCreative.classic_brains);
      if (b.classic_brains !== undefined) {
        if (rewriteCreative?.engine !== 'classic') throw Error('เลือกสมองเขียนบทและสมองวาดฉากแยกกันได้เฉพาะ Classic');
        const next = parseClassicBrains(b.classic_brains);
        if (!sameClassicBrains(next, classicBrains) && b.confirm_brain_change !== true)
          return c.json({error:'เปลี่ยนสมองแล้ว งานที่เหลือจะใช้ผู้ให้บริการและโมเดลใหม่ ค่าใช้จ่ายอาจเปลี่ยน กรุณายืนยันการเปลี่ยนสมองก่อนเขียนใหม่',needs_confirmation:'brain_change'},409);
        classicBrains = next;
      }
      if (classicBrains) {
        if ((b.model !== undefined && b.model !== classicBrains.writing.model) || (b.reasoning !== undefined && b.reasoning !== classicBrains.writing.reasoning) ||
            (b.drawing_reasoning !== undefined && b.drawing_reasoning !== classicBrains.drawing.reasoning))
          throw Error('สมองเขียนบทหรือสมองวาดฉากไม่ตรงกับโมเดลและระดับการคิดที่ส่งมา');
        await brainCatalog.verifyClassic(classicBrains.writing, 'writing');
        await brainCatalog.verifyClassic(classicBrains.drawing, 'drawing');
        rewriteCreative = {...rewriteCreative, classic_brains: classicBrains, drawing_reasoning: classicBrains.drawing.reasoning};
      }
    } catch (e) { return c.json({error: e instanceof Error ? e.message : String(e)}, 422); }
    // a rewrite keeps the owner's style and music choice (the review may have changed them on the draft itself)
    const keepStyle = row.draft?.style && STYLES[row.draft.style] && row.style !== 'auto' ? row.draft.style : row.style || 'auto';
    const keepMusic = row.draft?.music_mode || row.music_mode || 'default';
    let narration: ReturnType<typeof parseNarration>, recurringCharacter: boolean, presenterKind: PresenterKind, targetSeconds: number;
    try { narration = parseNarration({narration_style:b.narration_style ?? row.narration_style, narration_custom:b.narration_custom ?? row.narration_custom}); recurringCharacter = b.recurring_character === undefined ? row.recurring_character === true : parseRecurringCharacter(b.recurring_character); presenterKind = parsePresenterKind(b.presenter_kind, recurringCharacter && row.recurring_character !== true ? 'context' : parsePresenterKind(row.presenter_kind, 'legacy'));
      targetSeconds = row.creative?.parallax ? DEFAULT_SECONDS : parseClipLength(b.target_seconds ?? clipLength(row.target_seconds).seconds); }
    catch (e) { return c.json({error:e instanceof Error ? e.message : 'invalid narration'},422); }
    if (recurringCharacter && isWorld(rewriteCreative?.settings)) return c.json({error: NO_PRESENTER}, 422);
    const writing=rewriteCreative?.settings?.writing_brain;
    if(writing){
      if(b.model!==undefined&&b.model!==writing.model||b.reasoning!==undefined&&b.reasoning!==writing.reasoning)
        return c.json({error:'สมองเขียนบทไม่ตรงกับร่าง'},422);
      try{
        await sceneCatalog.verifyWriting(writing);
        if(!b.creative)await sceneCatalog.verify(rewriteCreative.settings.scene_brain);
      }catch(e){return c.json({error:String(e)},422);}
    }
    const model = classicBrains?.writing.model ?? writing?.model ?? b.model ?? row.model;
    if (!classicBrains && b.model !== undefined && (typeof model !== 'string' || !MODEL_RE.test(model) ||
        (!writing && model !== row.model && PROVIDER === 'openai' && !(await readModels(deps.models)).ids.includes(model)))) {
      return c.json({error:'เลือกสมองที่ใช้ได้จากรายชื่อโมเดลล่าสุด'}, 422);
    }
    if (['queued','researching','writing'].includes(row.status)) {
      return c.json({error:'ร่างนี้อยู่ระหว่างทำงาน โปรดรอผลของร่างเดิมก่อนเขียนใหม่'},409);
    }
    if(!classicBrains){
      try{validateDrawingRequest(rewriteCreative?.engine,model,b.drawing_reasoning);}
      catch(e){return c.json({error:String(e)},422);}
    }
    const previousNarration = parseNarration(row);
    const sameNarration = narration.narration_style === previousNarration.narration_style && narration.narration_custom === previousNarration.narration_custom;
    const reuseCheckpoints = !!(row.status === 'failed' && row.storyboard &&
      (row.creative?.engine!=='lemo'||model===row.model&&(writing?.reasoning??b.reasoning??row.reasoning)===row.reasoning&&
        JSON.stringify(rewriteCreative.settings)===JSON.stringify(row.creative.settings)) && sameNarration && recurringCharacter === (row.recurring_character === true) && presenterKind === parsePresenterKind(row.presenter_kind, 'legacy') && targetSeconds === clipLength(row.target_seconds).seconds && (b.note === undefined || String(b.note).trim() === String(row.note || '').trim()));
    // The story and the draft are checked again where the rewrite is stored.
    const refusal = await rewriteRefusal(row, row.status === 'ready' || !!row.storyboard && !reuseCheckpoints, model, classicBrains, targetSeconds);
    if (refusal) return c.json({error: refusal}, 409);
    if(rewriteCreative?.engine==='classic'&&!classicBrains){
      const saved=model===row.model?row.creative.drawing_reasoning:undefined;
      const fallback=reuseCheckpoints&&model===row.model?undefined:drawingDefault(PROVIDER,model);
      rewriteCreative={...rewriteCreative,drawing_reasoning:b.drawing_reasoning??saved??fallback};
    }
    const directionVersion = reuseCheckpoints ? directorVersion(row.director_version) : 1;
    const visualVersion = reuseCheckpoints ? presentationVersion(row.presentation_version) : 1;
    // Publish the child and all reusable assets together, while the parent is still in the state reviewed. A Community
    // winner is locked before its draft, like for every other press, and must still want a rewrite of this draft.
    const r = await pool.query(`WITH rewrite_source AS (
      SELECT id FROM drafts WHERE id=$3 AND status=$28 AND status<>'discarded' AND removed_at IS NULL AND ($9::uuid IS NULL
        OR EXISTS(SELECT 1 FROM community_winners WHERE id=$9 AND draft_id=$3 AND rejected_at IS NULL FOR UPDATE)) FOR UPDATE
    ), child AS (
      INSERT INTO drafts (topic,note,parent_id,auto_produce,model,reasoning,characters,source_type,community_id,style,music_mode,
        story_mode,source_text,research_job_id,request_key,request_hash,narration_style,narration_custom,recurring_character,
        presenter_kind,director_version,presentation_version,creative,trend_context,storyboard,artwork,research,log,problems,target_seconds)
      SELECT $1,$2,id,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$29,$30,$31::int
      FROM rewrite_source ON CONFLICT (request_key) DO NOTHING RETURNING id
    ), retired AS (
      UPDATE drafts SET status='discarded',updated_at=now() WHERE id=$3 AND status IN ('ready','failed') AND EXISTS(SELECT 1 FROM child)
    ), relinked AS (
      UPDATE community_winners SET draft_id=child.id,updated_at=now() FROM child WHERE community_winners.id=$9 AND community_winners.draft_id=$3
    ) SELECT id FROM child`,
      [row.topic, String(b.note ?? row.note ?? '').trim().slice(0, 1000) || null, row.id, row.source_type === 'community'||row.creative ? false : !!b.auto_produce,
        model, classicBrains?.writing.reasoning ?? writing?.reasoning ?? (REASONING_LEVELS.includes(b.reasoning) ? b.reasoning : row.reasoning),
        JSON.stringify(row.characters ?? []), row.source_type || 'studio', row.community_id ?? null, keepStyle, keepMusic, row.story_mode || 'name_story', row.source_text || null, row.research_job_id || row.id, request.key, request.hash, narration.narration_style, narration.narration_custom, recurringCharacter, presenterKind, directionVersion, visualVersion, rewriteCreative?JSON.stringify(rewriteCreative):null,row.trend_context?JSON.stringify(row.trend_context):null,
        reuseCheckpoints ? JSON.stringify(row.storyboard) : null,
        reuseCheckpoints ? JSON.stringify(row.artwork || emptyArtwork()) : null,
        JSON.stringify(reuseCheckpoints ? row.research || [] : []), row.status,
        JSON.stringify([{at:new Date().toISOString(), msg:row.draft ? 'เขียนใหม่จากร่างเดิม รอคิว' : 'ลองใหม่ รอคิว'}]),
        JSON.stringify(reuseCheckpoints ? sceneRenderRepairs(row.problems, row.artwork || emptyArtwork()).map(repair => repair.problem) : []), targetSeconds]);
    if (!r.rows.length) {
      const old = request.key && (await pool.query('SELECT id, request_hash FROM drafts WHERE request_key=$1',[request.key])).rows[0];
      if (old) return old.request_hash===request.hash ? c.json({id:old.id},201) : c.json({error:'idempotency-key already used for different input'},409);
      return c.json({error:'สถานะร่างเปลี่ยนแล้ว กรุณาเปิดร่างล่าสุดก่อนเขียนใหม่'},409);
    }
    pump();
    return c.json({ id: r.rows[0].id }, 201);
  });

  app.post('/app/api/studio/drafts/:id/discard', g, async (c) => {
    const id = c.req.param('id');
    if (!isId(id)) return c.json({ error: 'not found' }, 404);
    const r = await pool.query("UPDATE drafts SET status='discarded', updated_at=now() WHERE id=$1 AND status IN ('ready','failed','queued') RETURNING id", [id]);
    return r.rowCount ? c.json({ ok: true }) : c.json({ error: 'ลบได้เฉพาะร่างที่ยังไม่ส่งผลิต' }, 409);
  });

  // The draft that the owner ordered for a Community winner: written by the default brain up to the accepted maximum,
  // never auto-produced, linked both ways. Everything is saved in the caller's transaction, and pump() takes it from there.
  async function newCommunityDraft(db: PlannerDb, winnerId: string, p: { winner: { title: string } }, maximumUsd: number) {
    const cf = configured();
    if (!researchReady(cf)) throw new CommunityRefusal(503, `ยังไม่ได้ตั้งค่า ${researchMissing(cf)} ใน Railway (motion-api)`);
    const n = (await db.query(DAILY_STUDIO_DRAFT_COUNT)).rows[0].n;
    if (n >= DAILY_LIMIT) throw new CommunityRefusal(429, `ครบโควตา ${DAILY_LIMIT} ร่างต่อวันแล้ว`);
    const { id, research_job_id } = (await db.query(`INSERT INTO drafts (topic, auto_produce, model, reasoning, source_type, community_id) VALUES ($1,false,$2,$3,'community',$4) RETURNING id, research_job_id`,
      [p.winner.title.slice(0, 400), MODEL, PROVIDER === 'openai' ? REASONING : null, winnerId])).rows[0];
    await spendStore(db).ensure(research_job_id, maximumUsd);
    await db.query('UPDATE community_winners SET draft_id=$2, updated_at=now() WHERE id=$1', [winnerId, id]);
    await writeLog(db, id, 'คุณสั่งเขียนร่างจากเรื่องผู้ชนะโหวต Community แล้ว รอคิวเขียน (ต้องอนุมัติอีกครั้งก่อนผลิต)');
    return id as string;
  }

  return { pump, newCommunityDraft };
}
