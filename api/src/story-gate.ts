/** Story check for newly written Lemo scripts. Classic has its own check at submit time (checkDraft).
 * The planner sends a plan with problems back at most MAX_STORY_RETURNS times, then takes it as written.
 */
export const MAX_STORY_RETURNS = 2;
// Characters without spaces per second of finished scene, pause included: the median of 15 scenes from
// EP29 and EP38 (range 8.4–11.3). The Classic CPS is faster and under-estimates a Lemo scene by a quarter.
export const LEMO_CPS = 10.5;
export const HOOK_SECS = 5;     // owner's rule: the hook lands within the first 5 seconds
export const REHOOK_SECS = 15;  // and a new hook at least every 15 seconds
// The renderer stops a scene at 300 s. Production needs up to 0.79 s per frame at 30 fps, so scenes from
// about 12.7 s can fail after their drawing has been paid for.
const SCENE_SECS = 12;
// Shorter clips are deliberate gags (EP25, EP26) that need no re-hook, payoff or call to action.
const SHORT_CLIP_SECS = 25;
export const HOOK_CHARS = Math.floor(HOOK_SECS * LEMO_CPS);
export const SCENE_CHARS = Math.floor(SCENE_SECS * LEMO_CPS);
/** The limits below as the Lemo writer reads them, so that a first plan can already pass. */
export const STORY_LIMITS = `- PAYOFF: after the opening, tag the main answer or reveal "payoff", not "rehook".
- LENGTH: ${REHOOK_SECS} s is about ${Math.floor(REHOOK_SECS * LEMO_CPS)} characters. One segment is at most ${SCENE_SECS} s (${SCENE_CHARS} characters); a longer scene can fail to render, so split it into two segments.`;

/** en: what the writing model must fix. th: the same finding for the owner's draft log. */
export type StoryProblem = { en: string; th: string };

export function storyProblems(script: { id: string; text: string; beat: string }[], sceneSecs = SCENE_SECS): StoryProblem[] {
  const problems: StoryProblem[] = [], sceneChars = Math.floor(sceneSecs * LEMO_CPS);
  const add = (en: string, th: string) => { problems.push({ en, th }); };
  let total = 0;
  const lines = script.map(({ id, text, beat }) => {
    const chars = text.replace(/\s+/g, '').length, secs = chars / LEMO_CPS, start = total;
    total += secs;
    return { id, text, beat, chars, secs, start };
  });
  for (const s of lines) {
    if (/[0-9๐-๙%]/.test(s.text)) add(`script ${s.id}: write numbers and % as Thai words (no digits or symbols): "${s.text.slice(0, 60)}"`,
      `ฉาก ${s.id} มีตัวเลขหรือ % ในบทพากย์ เสียงอาจอ่านผิด`);
    if (s.secs > sceneSecs) add(`segment "${s.id}" takes about ${s.secs.toFixed(1)} s (${s.chars} characters); a Lemo scene can fail to render beyond ${sceneSecs} s (${sceneChars} characters), so split it into two segments, or trim it if it is only just over`,
      `ฉาก ${s.id} ยาวราว ${s.secs.toFixed(1)} วินาที เกิน ${sceneSecs} วินาที อาจเรนเดอร์ไม่ทันเวลา`);
  }
  if (total < SHORT_CLIP_SECS) return problems;

  const first = lines[0], last = lines[lines.length - 1];
  if (first.beat !== 'hook') add(`segment 1 (${first.id}) must have beat "hook": open with the question, number or claim that viewers stay for`,
    `ฉากแรก (${first.id}) ยังไม่ใช่ช่วงฮุค`);
  if (first.secs > HOOK_SECS + 0.2) add(`the hook "${first.id}" takes about ${first.secs.toFixed(1)} s (${first.chars} characters); it must land within ${HOOK_SECS} s (≤ ${HOOK_CHARS} characters), so shorten it or move the rest into segment 2`,
    `ฮุค (${first.id}) ยาวราว ${first.secs.toFixed(1)} วินาที เกิน ${HOOK_SECS} วินาที`);
  if (last.beat !== 'cta') add(`the last segment (${last.id}) must have beat "cta" and ask viewers something to answer in the comments`,
    `ฉากสุดท้าย (${last.id}) ยังไม่ชวนคนดูคอมเมนต์`);
  // The same marks as checkDraft: the opening, every hook or rehook, and the closing segment.
  const marks = lines.filter((s, i) => !i || s === last || s.beat === 'hook' || s.beat === 'rehook');
  for (let i = 1; i < marks.length; i++) {
    const from = marks[i - 1], gap = marks[i].start - from.start;
    if (gap > REHOOK_SECS + 0.5) add(`no re-hook for ${gap.toFixed(1)} s after "${from.id}" (about ${from.start.toFixed(0)}–${marks[i].start.toFixed(0)} s); turn a segment in between into a "rehook" or add one, so that there is one at least every ${REHOOK_SECS} s`,
      `หลังฉาก ${from.id} ไม่มีช่วงดึงกลับนาน ${gap.toFixed(1)} วินาที (ไม่ควรเกิน ${REHOOK_SECS})`);
  }
  if (!lines.slice(1).some(s => s.beat === 'payoff')) add(`no payoff after the opening (beats: ${lines.map(s => s.beat).join(' > ')}); tag the main answer or reveal "payoff" (not "rehook"), or rewrite a segment as that answer`,
    'ไม่มีช่วงเฉลยหลังเปิดเรื่อง');
  return problems;
}

/** Tool result for a returned plan, which stays the working copy that revise_story repairs. */
export const storyFeedback = (problems: StoryProblem[]) => 'Story check: this plan is kept as a working copy, but its script must be fixed before the episode is submitted. ' +
  `Fix every point below and keep the facts, sources and lines that already work. Lengths use the measured Lemo rate of ${LEMO_CPS} Thai characters per second without spaces.\n` +
  `- ${problems.map(p => p.en).join('\n- ')}\n` +
  'To reword or retag segments call revise_story with only those segments, and keep the words their sound cues are anchored to. To split, add or remove a segment call plan_story with the complete plan. ' +
  "The owner's direction comes first: keep anything it explicitly asks for.";

const MAX_NOTES = 8;
/** The same findings for the owner's draft log. */
export const storyNotes = (problems: StoryProblem[]) => problems.slice(0, MAX_NOTES).map(p => p.th).join(' · ') +
  (problems.length > MAX_NOTES ? ` · และอีก ${problems.length - MAX_NOTES} จุด` : '');
