import {LEMO_CPS, type StoryProblem} from './story-gate.js';

/** The clip length that the owner chooses for a Classic or Lemo draft. Parallax has its own target length.
 *
 * One minute is what every draft was before there was a choice: its instructions, tools, limits and checks stay exactly as
 * they were. A script written for another length is measured as soon as its storyboard is saved, before a drawing is paid for.
 */
export const DEFAULT_SECONDS = 60;
// What stored data may hold, so that a draft of any length can be read. Each length has its own, lower maximum for a new plan.
export const MAX_SCENES = 24;
export const MAX_SOUNDS = 40; // the most that a production package may carry
// How often a Classic script far from the chosen length goes back in one run. A little off counts as a story problem (MAX_STORY_RETURNS).
export const MAX_LENGTH_RETURNS = 4;

type Range = readonly [number, number];
export type Engine = 'classic' | 'lemo';
export type ClipLength = {
  seconds: number;
  th: string;
  aim: Range;          // seconds the finished clip should run
  hard: Range;         // Classic draws nothing for a script outside of it
  scenes: Range; max_scenes: number;
  sounds: Range; max_sounds: number;
  // How many times the maxima of a one-minute draft. A longer clip has more scenes to write, draw and voice.
  rounds: number; tokens: number; output: number; credits: number;
  cost?: string;       // for the owner: an estimate from the rounds of finished drafts, not a measurement of long clips
  note?: string;       // for the owner, beside the choice
};
export const LENGTHS: readonly ClipLength[] = [
  {seconds: 30, th: '30 วินาที', aim: [24, 36], hard: [18, 45], scenes: [4, 5], max_scenes: 14, sounds: [6, 8], max_sounds: 14,
    rounds: 1, tokens: 1, output: 1, credits: 1},
  {seconds: 60, th: '1 นาที', aim: [45, 75], hard: [0, Infinity], scenes: [6, 8], max_scenes: 14, sounds: [8, 12], max_sounds: 14,
    rounds: 1, tokens: 1, output: 1, credits: 1},
  {seconds: 90, th: '1 นาทีครึ่ง', aim: [78, 100], hard: [65, 115], scenes: [9, 11], max_scenes: 14, sounds: [12, 16], max_sounds: 20,
    rounds: 1.25, tokens: 1.5, output: 1.5, credits: 1, cost: 'ราว 1.5 เท่า'},
  {seconds: 120, th: '2 นาที', aim: [105, 128], hard: [88, 145], scenes: [12, 15], max_scenes: 16, sounds: [16, 22], max_sounds: 26,
    rounds: 1.5, tokens: 2, output: 2, credits: 1, cost: 'ราว 2–2.5 เท่า'},
  // Shorts takes three minutes at most. The slowest voice measured so far reads the longest script allowed here in 2:59.
  {seconds: 180, th: '3 นาที', aim: [145, 165], hard: [120, 168], scenes: [17, 20], max_scenes: 22, sounds: [22, 30], max_sounds: 34,
    rounds: 2, tokens: 3, output: 2.5, credits: 4 / 3, cost: 'ราว 3–4 เท่า', note: 'จบก่อน 3 นาทีเล็กน้อย เพราะ YouTube Shorts รับคลิปยาวไม่เกิน 3 นาที'},
];

/** The length of a stored draft. Drafts from before the choice, and Parallax, have the default. */
export const clipLength = (seconds: unknown): ClipLength =>
  LENGTHS.find(l => l.seconds === seconds) ?? LENGTHS.find(l => l.seconds === DEFAULT_SECONDS)!;
/** Only a length that is not the default changes anything in a run. */
export const chosenSeconds = (seconds: unknown) => { const l = clipLength(seconds); return l.seconds === DEFAULT_SECONDS ? undefined : l.seconds; };

export function parseClipLength(value: unknown): number {
  if (value == null) return DEFAULT_SECONDS;
  if (typeof value !== 'number' || !LENGTHS.some(l => l.seconds === value))
    throw new Error(`เลือกความยาวคลิปได้เฉพาะ ${LENGTHS.map(l => l.th).join(' · ')}`);
  return value;
}

const clock = (secs: number) => `${Math.floor(Math.round(secs) / 60)}:${String(Math.round(secs) % 60).padStart(2, '0')}`;
const ends = (l: ClipLength) => l.seconds <= DEFAULT_SECONDS ? `${l.aim[0]}–${l.aim[1]} วินาที` : `${clock(l.aim[0])}–${clock(l.aim[1])} นาที`;
export const spoken = (secs: number) => { const s = Math.round(secs), m = Math.floor(s / 60);
  return !m ? `${s} วินาที` : s % 60 ? `${m} นาที ${s % 60} วินาที` : `${m} นาที`; };

// Characters without spaces per second of finished clip. Classic: the median segment of three finished episodes (whole clips
// 10.6–12.4), and the picture runs 1.8 s longer than the voice. The faster estimate of the hook rules would end a clip too late.
const PACE: Record<Engine, {rate: number; tail: number}> = {classic: {rate: 11.3, tail: 1.8}, lemo: {rate: LEMO_CPS, tail: 0}};
const letters = (script: {text: string}[]) => script.reduce((n, s) => n + s.text.replace(/\s+/g, '').length, 0);
export const clipSeconds = (script: {text: string}[], engine: Engine) => letters(script) / PACE[engine].rate + PACE[engine].tail;
/** Rounded to tens: the instructions, the check and its message name the same numbers. */
export const clipCharacters = (secs: number, engine: Engine) => Math.round((secs - PACE[engine].tail) * PACE[engine].rate / 10) * 10;

export type LengthProblem = StoryProblem & {hard: boolean; short: boolean};
/** What is wrong with the length of a script, or null. The default length has its own limits in checkDraft. The clip is measured in
 *  whole seconds, as the messages name it: up to nine characters outside the numbers of the instructions are no reason for a repair.
 *  `rests`: seconds of the plan in which nobody speaks. */
export function lengthProblem(length: ClipLength, script: {text: string}[], engine: Engine, rests = 0): LengthProblem | null {
  if (length.seconds === DEFAULT_SECONDS) return null;
  const secs = clipSeconds(script, engine) + rests;
  if (Math.round(secs) >= length.aim[0] && Math.round(secs) <= length.aim[1]) return null;
  const n = letters(script), [low, high] = length.aim.map(s => clipCharacters(s - rests, engine)), short = n < low;
  const change = short ? `add ${low - n}–${high - n}` : `remove ${n - high}–${n - low}`;
  return {short, hard: engine === 'classic' && (n < clipCharacters(length.hard[0], engine) || n > clipCharacters(length.hard[1], engine)),
    en: `clip length: the narration has ${n} characters without spaces and runs about ${Math.round(secs)} seconds${rests ? ` with ${Math.round(rests * 10) / 10} s in which nobody speaks` : ''}; the owner chose about ${length.seconds} seconds, which is ${low}–${high} characters, so ${change} characters`,
    th: `บทยาวราว ${spoken(secs)} แต่เลือกความยาวคลิปไว้ ${length.th} (จบราว ${ends(length)})`};
}

/** For a finished draft: what the owner reads before the approval when its script misses the chosen length, or null.
 *  `open`: its script can still be changed. */
export function lengthNotice(length: ClipLength, script: {text: string}[], engine: Engine, open = true, rests = 0): string | null {
  const off = lengthProblem(length, script, engine, rests);
  if (!off) return null;
  const long = clipSeconds(script, engine) + rests > clipLength(180).hard[1];
  return `${off.th}${long ? ' · อาจยาวเกิน 3 นาที ซึ่ง YouTube Shorts ไม่รับ' : ''}${open ? ' · ถ้าต้องการให้ตรงกับที่เลือก ให้ปรับบทก่อนยืนยันผลิต' : ''}`;
}

/** The tool result for a Classic plan that goes back before anything is drawn. It stays the working copy that revise_story repairs. */
export function scriptFeedback(problems: StoryProblem[]): string {
  const off = problems.find((p): p is LengthProblem => 'short' in p);
  return 'Script check: this storyboard is kept as a working copy. Nothing is drawn before its narration has the length that the owner chose and keeps the hook rules.\n' +
    problems.map(p => `- ${p.en}`).join('\n') + '\n' +
    (!off ? '' : off.short
      ? 'Reach the length with more story: another documented example, a cause, a consequence, a counter-example. Research more first if the sources do not carry it. Never pad, repeat or recap. '
      : 'Drop the weakest point as a whole instead of thinning out every sentence. ') +
    'To reword or retag segments call revise_story with only those segments, and keep the words their sounds are anchored to. To add, split or remove segments call plan_story with the complete plan.';
}

/** The owner reads this when a script misses the chosen length for good. Nothing is drawn by then. */
export const lengthStop = (length: ClipLength, script: {text: string}[]) =>
  `หยุดก่อนวาดภาพ: บทยังยาวราว ${spoken(clipSeconds(script, 'classic'))} ${clipSeconds(script, 'classic') < length.aim[0] ? 'ไม่ถึง' : 'เกิน'}ความยาวที่เลือกไว้ ${length.th} (จบราว ${ends(length)}) · ` +
  'บทเก็บไว้แล้วและยังไม่ได้เริ่มวาดภาพ · กด “ลองใหม่” ให้สมองแก้บทนี้ต่อ หรือสั่งเขียนใหม่ด้วยความยาวอื่น';

const span = (r: Range) => `${r[0]}–${r[1]}`;
const characters = (l: ClipLength, e: Engine) => `${clipCharacters(l.aim[0], e)}–${clipCharacters(l.aim[1], e)}`;
// Every place where the instructions name the length, scenes or sounds of a one-minute clip.
const PHRASES: [string, (l: ClipLength, e: Engine) => string][] = [
  ['Design a 45–75 second 1080×1920 film.', l => `Design a ${span(l.aim)} second 1080×1920 film.`],
  ['vertical video, 45–75 seconds, narrated', l => `vertical video, ${span(l.aim)} seconds, narrated`],
  ['Total narration 450–1000 Thai characters.', (l, e) => `Total narration ${characters(l, e)} Thai characters without spaces.`],
  ['prefer 6–8 concise shots and reusable art helpers', l => `${span(l.scenes)} concise shots and reusable art helpers`],
  ['Prefer 6–8 shots, with', l => `Plan ${span(l.scenes)} shots, with`],
  ['target 8–12 motivated SFX cues in a 45–75 second clip', l => `target ${span(l.sounds)} motivated SFX cues (at most ${l.max_sounds}) in this ${span(l.aim)} second clip`],
];

// The longest segments of which two fit between one hook or re-hook and the next, with the reading speed that the check of each
// engine uses. Lemo reads slower, so its clips need about one re-hook more.
const PAIR_CHARS: Record<Engine, number> = {classic: 95, lemo: 80};

function lengthRules(l: ClipLength, e: Engine): string {
  const rules = [`## Clip length: the owner chose about ${l.seconds} seconds
- The finished clip has to run ${span(l.aim)} seconds. That is ${characters(l, e)} Thai characters of narration without spaces, in ${span(l.scenes)} segments (never more than ${l.max_scenes}).
- Studio counts the characters of script[].text when the storyboard is saved, before anything is drawn, and sends a script outside this range back. This count decides, not the reading speed named in the hook rule.`];
  if (l.seconds < DEFAULT_SECONDS) rules.push(`- A clip this short carries ONE idea: one concrete situation, one surprising fact that explains it, one payoff and one closing question. Leave out every side point, however interesting.`);
  else rules.push(`- A longer clip needs more story, not slower or repeated narration. Build it in acts of 20–30 seconds: each act pays off a part of the central question and opens the next one, the stakes rise, and the main answer comes only in the last act.
- Every act brings something new: another documented example, a cause, a consequence, a counter-example, what people can do about it. Research enough for all acts before you write. Never pad, repeat or recap to reach the length.
- The re-hook rule holds to the end: this clip needs about ${Math.round((l.scenes[0] + l.scenes[1]) / 4) - (e === 'lemo' ? 0 : 1)} re-hooks. Segments of up to ${PAIR_CHARS[e]} characters need one in every second segment, longer ones need more. Vary settings, framing and layouts from act to act.
- Send the complete storyboard in ONE plan_story call. Keep every descriptive field (visual, action, camera, continuity, motion_beats, subjects, creative and sound fields) to one short sentence, so that the whole plan fits into one answer.`);
  return rules.join('\n');
}

/** The instructions for the chosen length. For the default they come back unchanged. */
export function fitPrompt(prompt: string, length: ClipLength, engine: Engine): string {
  if (length.seconds === DEFAULT_SECONDS) return prompt;
  for (const [text, fit] of PHRASES) prompt = prompt.replace(text, () => fit(length, engine));
  return prompt + '\n\n' + lengthRules(length, engine);
}

// Models in use answer with 64,000 tokens or more (Claude 4.5 with 64,000, Gemini 3 with 65,536, the others with 128,000).
const MOST_OUTPUT = 64_000;
/** The output limit of one request: a whole plan with 20 scenes does not fit into the limit of a one-minute plan. */
export const outputLimit = (limit: number, length: ClipLength) => Math.max(limit, Math.min(MOST_OUTPUT, Math.round(limit * length.output)));

type Limits = {max_input_tokens: number; max_turns: number; max_credits: number; max_output_tokens: Record<string, Record<string, number>>};
/** The maxima of one draft of this length. */
export const lengthLimits = (l: ClipLength, base: Limits): Limits => ({
  max_input_tokens: Math.round(base.max_input_tokens * l.tokens), max_turns: Math.round(base.max_turns * l.rounds),
  max_credits: Math.round(base.max_credits * l.credits),
  max_output_tokens: Object.fromEntries(Object.entries(base.max_output_tokens).map(([provider, stages]) =>
    [provider, Object.fromEntries(Object.entries(stages).map(([stage, limit]) => [stage, outputLimit(limit, l)]))])),
});
/** The choices for the page, each with the maxima that come with it. */
export const lengthOptions = (base: Limits) => LENGTHS.map(l => ({seconds: l.seconds, label: l.th, ends: ends(l), scenes: [...l.scenes],
  ...(l.cost ? {cost: l.cost} : {}), ...(l.note ? {note: l.note} : {}), limits: lengthLimits(l, base)}));
