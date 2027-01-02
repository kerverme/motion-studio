import {z} from 'zod';
import {DEFAULT_SECONDS, LENGTHS, clipCharacters, clipLength, clipSeconds, type ClipLength} from './clip-length.js';
import {HOOK_CHARS, HOOK_SECS, LEMO_CPS, REHOOK_SECS, storyFeedback, storyProblems, type StoryProblem} from './story-gate.js';

/** "เรื่องสั้นในโลกเดียว": a Lemo clip that tells one short story inside one painted world.
 *
 * The writer plans the world once: its places, its light over time and the one thing in it that grows or shrinks with the story.
 * Studio does the camera, the light, the written words and the ambience from this plan (lemo-worker/lemo_worker/stage.py and
 * lettering.py), so the drawing brain only paints the world and says who is where. A draft without the form keeps its
 * instructions, tools, requests and price exactly as they were.
 */
export const STORY_FORMS = ['one_world'] as const;
export type StoryForm = typeof STORY_FORMS[number];
/** What an approved clip asks of its worker, which refuses a version that it does not know: VERSION in lemo-worker/lemo_worker/stage.py. */
export const STAGE_VERSION = 'one-world-v1';
/** How its words are written, which the free repair of the words names: VERSION in lemo-worker/lemo_worker/lettering.py. */
export const LETTERING_VERSION = 'one-world-lettering-v1';
/** The styles that can carry one illustrated world. The others are charts, interfaces, photographs or pure typography. */
export const WORLD_STYLES: readonly string[] = ['crayon-book', 'watercolor', 'impasto', 'colored-pencil', 'ink-wash', 'shadow-puppet', 'ukiyoe', 'papercut-red', 'paper-lantern',
  'stained-glass', 'gilded-illumination', 'risograph', 'woodcut', 'engraving', 'silkscreen-poster', 'printed-long-take', 'pop-art', 'art-deco', 'bauhaus-shapes', 'flat-space-explainer',
  'silhouette-rhythm', 'rubber-hose', 'cel-anime-80s', 'scifi-toon', 'midcentury-toon', 'pixel-rpg', 'hd-2d', 'silent-film', 'firefly-pointillism', 'neon-tubes', 'brick-toy',
  'paper-popup', 'tilt-shift', 'lowpoly-island', 'isometric-picture-book', 'crayon-world'];
export const isWorld = (settings: {story_form?: string | null} | null | undefined) => settings?.story_form === 'one_world';

// A scene has to render within 300 seconds. Nine seconds of narration leave room for a slow voice. The last picture stays longer than
// its words.
export const WORLD_SCENE_SECS = 9;
const TAIL_SECS = 1.8;
export const WORLD_SCENE_CHARS = Math.floor(WORLD_SCENE_SECS * LEMO_CPS);
export const WORLD_LAST_CHARS = Math.floor((WORLD_SCENE_SECS - TAIL_SECS) * LEMO_CPS);
/** What fits on one line of lettering. */
export const PIECE_CHARS = 26;
const AVERAGE_SCENE_SECS = 7.4, CLOSE = 2.5;
/** How long one recording of the place is. The mix repeats it without a seam, so it costs the same in every clip. */
export const BED_SECS = 24;
/** All moments without a voice together. A short film stands still sooner, so the check allows about a tenth of the story. */
const ALL_RESTS = 5;

const Id = z.string().regex(/^[a-z0-9_]{1,24}$/), Hex = z.string().regex(/^#[0-9a-fA-F]{6}$/), Part = z.number().min(0).max(1);
const Said = z.string().trim().min(2).max(500), Word = z.string().trim().min(1).max(60);
const WhenSpoken = Word.describe('exact words of this line: it happens when they are spoken');

const Mood = z.object({
  id: Id, name: z.string().trim().min(2).max(60), sky: z.array(Hex).length(3).describe('top, middle, horizon'),
  ambient: Hex.describe('color of the shadows; dark and cool at night'), light: Hex.describe('color of the sun, the moon or the lamps'), haze: Hex.describe('color that the distance takes on'),
  dark: Part.describe('how dark everything gets that no lamp reaches: 0 noon, 0.35 dusk, 0.7 night, 0.85 blackout'), fog: Part, stars: Part,
  orb: z.object({x: Part, y: Part, r: z.number().min(.01).max(.2), color: Hex}).strict().optional().describe('sun or moon in the sky, in parts of the picture; leave it out when none is seen'),
}).strict();
export const World = z.object({
  place: Said, hero: Said.describe('the one thing that carries the idea: where it stands, how it looks when it is full and when it is empty'), look: Said,
  second: Said.optional().describe('only when scenes use set 2: what the same place is in its second version'),
  shape: z.enum(['frame', 'wide', 'tall']).describe('frame: one picture; wide: two pictures side by side; tall: two pictures on top of each other'),
  horizon: z.number().min(.15).max(.95).describe('where sky or wall meets the ground, 0 top to 1 bottom of the world'),
  person: z.number().min(.04).max(.5).describe('how tall a grown-up stands, as a part of the height of one picture at zoom 1'),
  spots: z.array(z.object({id: Id, x: Part.describe('0 left to 1 right edge of the world'), y: Part.describe('0 top to 1 bottom of the world'), what: Said}).strict()).min(3).max(10),
  moods: z.array(Mood).min(2).max(5),
  measure: z.object({
    name: z.string().trim().min(2).max(24), what: Said, full: z.number().min(0).max(1e9).describe('the number at level 1'), empty: z.number().min(0).max(1e9).describe('the number at level 0; full 1 and empty 0 when nothing is counted'),
    unit: z.string().trim().max(12).describe('Thai, or empty'), badge: z.boolean().describe('show the number small in the corner; only when the story itself counts it'),
  }).strict(),
  refrain: z.string().trim().min(3).max(60).describe('the short sentence that returns, exactly as it is spoken'),
  idea: z.string().trim().max(40).describe('the name that the idea gets late in the story, exactly as it is spoken, or empty'),
  beds: z.array(z.object({id: Id, prompt: z.string().trim().min(8).max(300).describe('English: a quiet recording of the place, no music, no voices'), gain: z.number().min(.03).max(.3).describe('loudness next to the voice'),
    from: Id.describe('first segment in which it is heard'), to: Id.describe('last segment in which it is heard; one before from: over the end of the film into its beginning')}).strict()).min(1).max(2),
}).strict();
export type WorldT = z.infer<typeof World>;

const Key = z.object({
  at: Part.describe('0 to 1 through the scene, its rest included; the first key is at 0'), word: WhenSpoken.optional(), spot: Id, zoom: z.number().min(1).max(5), mood: Id,
  level: Part.describe('how full the measure is: 1 full, 0 empty'), cut: z.boolean().optional().describe('jump here instead of travelling'),
}).strict();
export const LEVELS = ['say', 'key', 'punch', 'name'] as const;
export const TRICKS = ['none', 'pop', 'type', 'shake', 'drop', 'rise', 'shrink', 'grow', 'glow', 'wave', 'fade', 'strike', 'stamp'] as const;
const Piece = z.object({
  text: z.string().trim().min(1).max(80).describe('the next words of the line, unchanged'), level: z.enum(LEVELS), trick: z.enum(TRICKS).default('none'),
  en: z.string().trim().max(70).default('').describe('short natural English of this piece'), join: z.boolean().optional().describe('true: stands beside the piece before it'),
}).strict();
const Hush = z.object({word: WhenSpoken, occurrence: z.number().int().min(0).max(20).default(0), seconds: z.number().min(.3).max(1.6)}).strict();
/** What a scene and an event of this form say besides the fields of every Lemo clip. */
export const WorldScene = {
  set: z.number().int().min(1).max(2).optional().describe('2 shows the second version of the place for the whole scene'),
  keys: z.array(Key).min(2).max(5), lettering: z.array(Piece).min(1).max(12), hush: z.array(Hush).max(2),
  rest: z.number().min(0).max(1.5).optional().describe('seconds that the picture goes on after the line while nobody speaks'),
};
export const WorldEvent = {word: WhenSpoken.optional()};

type Scene = {seg: string; set?: number; events: {at: number; action: string; word?: string}[]; keys?: z.infer<typeof Key>[]; lettering?: z.infer<typeof Piece>[]; hush?: z.infer<typeof Hush>[]; rest?: number};
type Plan = {world?: WorldT; scenes: Scene[]};
type Line = {id: string; text: string};
/** Whether a plan says something that only this form understands. */
export const hasWorld = (plan: Plan) => !!plan.world || plan.scenes.some(scene => scene.set || scene.keys || scene.lettering || scene.hush || scene.rest !== undefined || scene.events.some(event => event.word));

/** An act that begins later than this many seconds before the end of its scene is not seen. */
const LAST_ACT = .7;
const bare = (text: string) => text.replace(/\s+/g, '');
const letters = (text: string) => [...bare(text)].length;
const spoken = (line: string, words: string, occurrence = 0) => {
  for (let from = 0, n = 0; ; n++) {
    const found = line.indexOf(words, from);
    if (found < 0 || n === occurrence) return found >= 0;
    from = found + 1;
  }
};

/** What the stage could not draw at all. Checked for every plan, also for one that the owner has edited. */
export function worldFaults(plan: Plan): string[] {
  const {world} = plan, faults: string[] = [];
  if (!world) return ['creative.world: Required'];
  const spots = world.spots.map(s => s.id), moods = world.moods.map(m => m.id), segs = plan.scenes.map(s => s.seg);
  for (const [name, ids] of [['spots', spots], ['moods', moods], ['beds', world.beds.map(b => b.id)]] as const)
    for (const id of new Set(ids.filter((id, i) => ids.indexOf(id) !== i))) faults.push(`creative.world.${name}: "${id}" is defined twice`);
  for (const bed of world.beds) for (const seg of [bed.from, bed.to]) if (!segs.includes(seg)) faults.push(`creative.world.beds ${bed.id}: there is no segment "${seg}"`);
  for (const scene of plan.scenes) for (const key of scene.keys ?? []) {
    if (!spots.includes(key.spot)) faults.push(`creative.scenes ${scene.seg} keys: unknown spot "${key.spot}"; the world has ${spots.join(', ')}`);
    if (!moods.includes(key.mood)) faults.push(`creative.scenes ${scene.seg} keys: unknown mood "${key.mood}"; the world has ${moods.join(', ')}`);
  }
  return [...new Set(faults)];
}

/** What the writer has to repair, in the same list as the hook rules. Words that are not spoken are placed by their part of the scene
 *  and lettering that does not fit shows the plain line, so a plan that keeps such a point can still be produced. */
export function worldProblems(plan: Plan, script: Line[]): StoryProblem[] {
  const {world, scenes} = plan, problems: StoryProblem[] = [];
  if (!world) return problems;
  const add = (en: string, th: string) => { problems.push({en, th}); };
  scenes.forEach((scene, i) => {
    const line = script[i]?.text ?? '', seg = scene.seg, keys = scene.keys ?? [];
    const marks = [...keys, ...scene.events].flatMap(mark => mark.word && !spoken(line, mark.word) ? [mark.word] : []);
    const quiet = (scene.hush ?? []).flatMap(hush => spoken(line, hush.word, hush.occurrence) ? [] : [hush.word]);
    for (const [lost, where, th] of [[marks, 'keys or events', 'ภาพตรงนั้นจะเกิดตามเวลาของฉากแทน'], [quiet, 'hush', 'ช่วงเงียบตรงนั้นจะไม่เกิด']] as const) if (lost.length)
      add(`creative.scenes ${seg}: ${[...new Set(lost)].map(w => `"${w}"`).join(', ')} in ${where} is not spoken in this line; copy the exact words`, `ฉาก ${seg} มีจังหวะที่ผูกกับ ${[...new Set(lost)].map(w => `“${w}”`).join(' ')} ซึ่งไม่มีในบท ${th}`);
    if (keys.some((key, n) => n ? key.at <= keys[n - 1].at : key.at !== 0)) add(`creative.scenes ${seg} keys: the first key is at 0 and every next one later than the one before`, `ฉาก ${seg} ลำดับมุมกล้องไม่ถูกต้อง`);
    const pieces = scene.lettering ?? [], long = pieces.filter(piece => letters(piece.text) > PIECE_CHARS);
    if (bare(pieces.map(piece => piece.text).join('')) !== bare(line)) add(`creative.scenes ${seg} lettering: joined in order the pieces have to be exactly the spoken line, nothing added, left out or reworded`, `ฉาก ${seg} คำบนจอไม่ตรงกับบทพูด คำที่ต่างไปจะขึ้นเป็นตัวสีขาวธรรมดา`);
    if (long.length) add(`creative.scenes ${seg} lettering: ${long.map(piece => `"${piece.text}"`).join(', ')} has more than ${PIECE_CHARS} characters; split it where the speaker breathes`, `ฉาก ${seg} มีคำบนจอที่ยาวเกินหนึ่งบรรทัด`);
    if (pieces.filter(piece => piece.level === 'punch' || piece.level === 'name').length > 1) add(`creative.scenes ${seg} lettering: one plate or name card per scene at most, or none of them hits`, `ฉาก ${seg} เน้นคำแรงเกินหนึ่งจุด`);
  });
  const rests = scenes.slice(0, -1).map(scene => scene.rest ?? 0), pause = rests.reduce((sum, rest) => sum + rest, 0);
  scenes.forEach((scene, i) => {
    // The stage takes the word itself before the same letters in a longer one, and only the worker knows which that is. So the last place counts.
    const line = script[i]?.text ?? '', last = scene.events.at(-1), at = last?.word ? line.lastIndexOf(last.word) : -1;
    if (!line || !last) return;
    const seconds = letters(line) / LEMO_CPS + (rests[i] ?? TAIL_SECS), left = Math.round((seconds - (at < 0 ? last.at * seconds : letters(line.slice(0, at)) / LEMO_CPS)) * 10) / 10;
    if (left <= LAST_ACT) add(`creative.scenes ${scene.seg} events: the last act begins ${left} s before the scene ends, and nobody sees it; ${at > line.indexOf(last.word ?? '') ? `"${last.word}" stands in this line more than once, so take a neighbor with it, or ` : ''}begin it with an earlier word or give the scene a rest`, `ฉาก ${scene.seg} สิ่งที่เกิดท้ายสุดเริ่มก่อนตัดภาพแค่ ${left} วินาที คนดูอาจมองไม่ทัน`);
  });
  rests.forEach((rest, i) => {
    const count = letters(script[i]?.text ?? ''), most = Math.floor((WORLD_SCENE_SECS - rest) * LEMO_CPS);
    if (rest && count > most && count <= WORLD_SCENE_CHARS) add(`${scenes[i].seg} has ${count} characters without spaces and a rest of ${rest} s after them, which is longer than one scene can be: at most ${most} with this rest`, `ฉาก ${scenes[i].seg} บทพูดยาวเกินไปเมื่อรวมกับช่วงที่ภาพเดินต่อโดยไม่มีเสียงพูด`);
  });
  const pauses = Math.min(ALL_RESTS, Math.floor(clipSeconds(script, 'lemo') * 1.1) / 10);
  if (pause > pauses + .051) add(`the rests add up to ${Math.round(pause * 10) / 10} s; at most ${pauses} s in this film, or the story stands still`, 'ช่วงที่ไม่มีเสียงพูดรวมกันยาวเกินไป เรื่องจะหยุดนิ่ง');
  const at = (seg: string) => scenes.findIndex(scene => scene.seg === seg);
  const silent = scenes.filter((_, i) => !world.beds.some(({from, to}) => at(from) <= at(to) ? at(from) <= i && i <= at(to) : i >= at(from) || i <= at(to))).map(scene => scene.seg);
  if (silent.length) add(`world.beds: nothing of the place is heard in ${silent.join(', ')}; together the beds cover every segment, and hush makes the silences`, `ไม่มีเสียงบรรยากาศในฉาก ${silent.join(', ')}`);
  const tail = letters(script.at(-1)?.text ?? '');
  if (tail > WORLD_LAST_CHARS && tail <= WORLD_SCENE_CHARS) add(`the last segment has ${tail} characters without spaces, and its picture stays ${TAIL_SECS} s after the voice: at most ${WORLD_LAST_CHARS}, or the scene can fail to render`, 'ประโยคปิดเรื่องยาวเกินไป ภาพสุดท้ายต้องค้างต่ออีกเล็กน้อยหลังเสียงจบ');
  const returns = script.filter(line => bare(line.text).includes(bare(world.refrain))).length;
  if (returns < 2) add(`the refrain "${world.refrain}" is spoken in ${returns} segment${returns === 1 ? '' : 's'}; the same words have to return in a later segment, where they mean something else`, `ประโยคซ้ำ “${world.refrain}” ยังไม่กลับมาอีกครั้งในเรื่อง`);
  if (world.idea && !script.some(line => bare(line.text).includes(bare(world.idea)))) add(`the name of the idea "${world.idea}" is never spoken; say it once, late in the story, or leave idea empty`, `ชื่อของแนวคิด “${world.idea}” ยังไม่ถูกพูดในเรื่อง`);
  if (scenes.some(scene => scene.set === 2) && !world.second) add('scenes use set 2, but world.second does not say what the place is in its second version', 'ยังไม่ได้บอกว่าโลกแบบที่สองเป็นอย่างไร');
  const keys = scenes.flatMap(scene => scene.keys ?? []), levels = keys.map(key => key.level), first = scenes[0].keys?.[0], last = scenes.at(-1)!.keys?.at(-1);
  const apart = (a: number, b: number) => Math.round(Math.abs(a - b) * 1000) / 1000;
  if (apart(Math.max(...levels), Math.min(...levels)) < .5) add('the measure hardly changes: level has to travel by at least 0.5 over the clip, because what viewers see filling or emptying is the story', 'สิ่งที่เป็นหัวใจของเรื่องแทบไม่เปลี่ยน คนดูจะไม่เห็นเรื่องเดินหน้า');
  if (new Set(keys.map(key => key.mood)).size < 2) add('every key has the same mood; hours, weather or light have to pass with the story', 'แสงและเวลาไม่เปลี่ยนเลยทั้งเรื่อง');
  if (keys.filter(key => key.zoom >= CLOSE).length < 2) add(`the camera never goes close: at least two keys need zoom ${CLOSE} or more, where a hand, a face or the thing itself fills the picture`, 'ไม่มีภาพใกล้เลย ทุกฉากมองจากไกลเท่ากัน');
  if (first && last && (first.spot !== last.spot || first.mood !== last.mood || Math.abs(Math.log(first.zoom / last.zoom)) > .3 || apart(first.level, last.level) > .25))
    add(`the last key has to be the opening picture again (spot "${first.spot}", mood "${first.mood}", zoom ${first.zoom}, level ${first.level}), so that the clip ends where it began and can loop; the opening may already show how the story ends`, 'ภาพสุดท้ายยังไม่กลับไปเป็นภาพเปิดเรื่อง คลิปจะวนต่อไม่เนียน');
  return problems;
}

/** What the owner reads before the approval: the weak points that the writer left, and what an edited line no longer fits. Its scenes
 *  have numbers here, as on the page. */
export function worldNotes(plan: Plan, script: (Line & {beat: string})[]): string[] {
  const number = (seg: string) => String(script.findIndex(line => line.id === seg) + 1), lines = script.map(line => ({...line, id: number(line.id)}));
  const world = plan.world && {...plan.world, beds: plan.world.beds.map(bed => ({...bed, from: number(bed.from), to: number(bed.to)}))};
  return [...storyProblems(lines, WORLD_SCENE_SECS), ...worldProblems({world, scenes: plan.scenes.map(scene => ({...scene, seg: number(scene.seg)}))}, lines)].map(problem => problem.th);
}

/** Why such a clip cannot be produced. The renderer gives up on a scene after five minutes, which is about this many seconds of a
 *  painted world with room for a slower voice, and by then its drawing is paid. */
const RENDER_SECS = 11.5;
export function worldTooLong(plan: Plan, script: Line[]): string | undefined {
  const after = (i: number) => i === script.length - 1 ? TAIL_SECS : plan.scenes[i]?.rest ?? 0;
  const at = script.findIndex((line, i) => letters(line.text) > Math.floor((RENDER_SECS - after(i)) * LEMO_CPS));
  if (at >= 0) return `ฉาก ${at + 1} มีบทพูดยาวเกินกว่าที่จะวาดได้ทัน กรุณาตัดให้เหลือไม่เกิน ${Math.floor((WORLD_SCENE_SECS - after(at)) * LEMO_CPS)} ตัวอักษร (ไม่นับช่องว่าง) แล้วบันทึกก่อนยืนยันผลิต`;
}

/** Seconds of the film in which nobody speaks, besides its last picture. */
export const worldRests = (plan: Plan | null | undefined) => plan?.world ? plan.scenes.slice(0, -1).reduce((sum, scene) => sum + (scene.rest ?? 0), 0) : 0;

/** The forms that this server can make, with the styles that suit them and how many scenes a clip of each length has. */
export const storyForms = (styles: {id: string}[]) => STORY_FORMS.map(id => ({id, styles: styles.map(style => style.id).filter(style => WORLD_STYLES.includes(style)),
  scenes: Object.fromEntries(LENGTHS.map(length => [length.seconds, worldScenes(length)]))}));

/** What this form adds to the sounds of a clip: recordings of the place, words that stand alone, and pictures that go on without a
 *  voice. The owner may have changed a line since it was planned, so only a word that is still spoken stands alone. */
export const worldSounds = (plan: Plan, script: Line[], model_id: string) => ({
  beds: (plan.world?.beds ?? []).map(bed => ({...bed, duration: BED_SECS, model_id})),
  hushes: plan.scenes.flatMap((scene, i) => (scene.hush ?? []).flatMap(({word, occurrence, seconds}) => spoken(script[i]?.text ?? '', word, occurrence) ? [{seg: scene.seg, word, n: occurrence, seconds}] : [])),
  // The last picture stays longer in every clip.
  rests: plan.scenes.slice(0, -1).flatMap(({seg, rest}) => rest ? [{seg, seconds: rest}] : []),
});

/** The tool result for such a plan. What belongs to the words of a segment is repaired together with them. */
export const worldFeedback = (problems: StoryProblem[]) => storyFeedback(problems).replace('and keep the words their sound cues are anchored to.',
  () => 'and send the complete creative scene of every segment whose words, keys, events, lettering, hush or sounds change, because they are tied to the spoken words; a correction of the world goes into world.');

/** What the channel has told in this form lately, so that the next story looks and sounds different. All versions of one story share
 *  their research job and their topic: such a story counts once, and the one that is being written not at all. Ideas from one list of
 *  suggestions share only the research job. */
export async function recentWorlds(db: {query: (sql: string, args: unknown[]) => Promise<{rows: any[]}>}, research: string, topic: string): Promise<string> {
  const {rows} = await db.query(`SELECT world, style FROM (
      SELECT DISTINCT ON (research_job_id, topic) creative->'selection'->'plan'->'world' AS world, creative->'selection'->'selected'->>'id' AS style, created_at FROM drafts
      WHERE creative->'settings'->>'story_form'='one_world' AND creative->'selection'->'plan' ? 'world' AND status IN ('ready','submitted') AND (research_job_id<>$1 OR topic<>$2)
      ORDER BY research_job_id, topic, created_at DESC) AS told ORDER BY created_at DESC LIMIT 6`, [research, topic]);
  return rows.length ? '\n\nThe last short stories of this channel, newest first. Choose another place, another thing that carries the idea, another returning sentence and other light:\n' +
    rows.map(({world, style}) => `- ${world.place} | ${world.hero} | "${world.refrain}" | style: ${style}`).join('\n') : '';
}

/** Scenes are shorter than elsewhere, so a clip of the same length has a few more of them. */
export const worldScenes = (length: ClipLength): [number, number] => {
  const [low, high] = length.aim.map(seconds => Math.ceil(seconds / AVERAGE_SCENE_SECS));
  return [Math.min(low, length.max_scenes - 1), Math.min(high, length.max_scenes)];
};

/** The same length with room for the answer that carries the plan: there are more scenes, and each says more than in another clip. */
export const worldAnswer = (length: ClipLength): ClipLength => ({...length, output: Math.max(length.output, worldScenes(length)[1] / clipLength(DEFAULT_SECONDS).scenes[1])});

const range = (r: readonly number[]) => `${r[0]}–${r[1]}`;
/** The writer's instructions in place of those of every other Lemo clip. `research` is the owner's research rule, `opening` how the series
 *  begins, and `counted` false where it does not count the name again. */
export function worldInstructions(given: {series: string; today: string; length: ClipLength; research: string; opening: string; counted?: boolean}): string {
  const {length} = given, [low, high] = worldScenes(length), chars = range(length.aim.map(seconds => clipCharacters(seconds, 'lemo')));
  return `You write and direct Thai short films for "${given.series}". Today is ${given.today}. This one is a SHORT STORY IN ONE WORLD: an animated 1080×1920 film of ${range(length.aim)} seconds that happens in a single painted place. Viewers forget that something is being explained to them. They feel it first and understand it a moment later.

## Fact or fable
Decide this first. When the topic is a person, an event, a number or a finding, the story carries facts: each needs a source that you retrieved, and the pictures illustrate it. When you invent people or a place, it is a fable: it stays recognizable as one, is never told as news or as a true case, its statements are recorded as opinion or assumption, and sources stay empty. Whoever asks for a short story about something real usually wants a fable with the true thing under it: it needs a source only where somebody in the story states it as a fact. A fable needs no research unless it names a real concept or number, and no "สมมติ" in its words${given.opening && given.counted !== false ? ', except for the count of a name' : ''}. In health content keep uncertainty, and keep experience apart from medical fact. The research rule below is for everything that is told as a fact. The small numbers inside a fable, ten years or three cups, are part of its world and need neither a source nor a label.
${given.research}
For sources[].published use the actual publication date or year. If none can be verified, use a different dated source or remove the unsupported claim. Never substitute its access date.

## The form
- ONE THING CARRIES THE IDEA. Find one object of the place that everybody understands at a glance and that can fill or empty, grow or shrink, light up or go out. What it does is the graph of the story. It is in the first picture and in the last one. No charts, icons, presenters or screens.
- ONE PLACE. Everything happens there. The camera travels through it, people come and go, hours, seasons and weather pass, and these changes tell what other films explain. Choose a place with depth and with three to ten spots worth visiting, and give the story a reason to visit them. Never cut to another location.
- ONE SENTENCE RETURNS. A short everyday sentence that somebody in the story could really say. The first time it is harmless. When the very same words come back, they hurt, or they heal. Never explain the difference. One voice reads the whole film: begin the sentence after them with the person or thing that acts next, or it sounds as if the same person went on speaking.
- CAUSE AND EFFECT. Each scene happens because of the one before it: small concrete acts in the order in which they happened, seen from close by, then the consequence that nobody was watching.
- A TURN. Around the middle the viewer sees something that changes what came before. One strong way: the same place returns in a second version with the same shapes, another time or another meaning, and nobody has to say what it stands for (scenes with set 2; they may also show that other time earlier, as a memory).
- THE NAME COMES LATE. After viewers have felt it, the idea may get a short name of its own, or its real term when there is one.${length.seconds < DEFAULT_SECONDS ? ' A film as short as this one is usually stronger without it: leave world.idea empty then.' : ''}
- THE VIEWER IS MEANT. The last segment turns to "คุณ" and asks one specific question that can be answered with a memory, a name or a number. Never "คุณคิดว่าไง".
- IT ENDS WHERE IT BEGAN. The last picture is the first one again: same spot, framing, light and state of the thing. What changed is what the viewer knows. The story may open on its last moment and then tell how it came to that.
The tone comes from the story: funny, tender, eerie, hopeful. Longing for what is gone is only one of them. Three outlines, to show the shape only. Never reuse them: (1) A rain barrel behind a noodle shop, nearly empty at dawn > the evening before it was full and a boy took one ladle: "ตักเดียวเอง" > everybody takes one, the light turns orange, the barrel sinks > each of them saw only their own ladle > at night a pan catches fire and the barrel answers with a hollow sound > the grandmother pours the last one: "ตักเดียวเอง" > what it is called > what have you taken only one ladle of? > the barrel at dawn. (2) A wall in a repair shop where every clock that runs again is hung up: it fills, and the last empty nail is for the one that the repairer's father never came to collect. (3) A fridge in a shared house disappears under small notes, each with "ของใครของมัน" > the notes get ruder, a fence of milk cartons grows inside > one night the power fails and everything in it will spoil by morning > they eat all of it together on the floor by candlelight, and somebody lifts a note with a full mouth: "ของใครของมัน" > laughter > what have you guarded that tastes better shared? > the fridge, full of notes again, but now they say whose turn it is to cook.

## The words (script[].text), read by a synthetic Thai voice at about ${LEMO_CPS} characters per second without spaces
- ${low}–${high} segments with together ${chars} characters without spaces, less ${LEMO_CPS} for every second of rest (see the creative plan)${length.seconds === DEFAULT_SECONDS ? '' : `; the owner chose about ${length.seconds} seconds, and Studio counts both`}. One segment is one scene: one or two sentences, at most ${WORLD_SCENE_CHARS} characters without spaces (${WORLD_SCENE_SECS} s), because a longer scene can fail to render; the last one at most ${WORLD_LAST_CHARS}, because its picture stays a little longer. Count them.
- Segment 1 has beat "hook" and at most ${HOOK_CHARS} characters (${HOOK_SECS} s). It puts the thing and its trouble into one sentence, in the middle of the situation. No greeting, no "รู้หรือไม่", no "วันนี้เราจะมา", no announcement of a topic.
- RE-HOOK at least every ${REHOOK_SECS} s: a segment with beat "rehook" turns the story with a discovery, a consequence or something nobody expected to see. It is counted from the start of one to the start of the next, and from the last one to the closing question; "payoff" and "info" do not count. In practice every second segment, and everything from the last rehook up to the closing question, the payoff included, has to fit into these ${REHOOK_SECS} s: about ${Math.floor(REHOOK_SECS * LEMO_CPS)} characters.
- "payoff" marks the segment that answers what the opening promised, "info" everything between. The last segment has beat "cta".
- Spoken Thai of today, the way a friend tells it late at night: short main clauses, familiar verbs, concrete nouns. Show feelings instead of naming them: what the hand, the door, the kettle does. Cut every sentence that explains the one before it, every adjective that the picture shows, and every textbook word.
- Rhythm: short, short, then one longer sentence. The strongest word stands at the end of a segment.
- Separate phrases with single spaces. NO digits, % or symbols: write numbers as Thai words, brand and English names in Thai script. Segment ids: short lowercase ascii.
${given.opening ? given.opening + '\n' : ''}${length.seconds > DEFAULT_SECONDS ? `- This film is long for one place. Build it in turns of 20–30 seconds: each changes who holds the thing or what it stands for, opens the next question and looks closely at a spot that was only passed before. The answer comes in the last turn. Never pad, repeat or recap.\n` : ''}
## The storyboard
Save narrative {premise,central_question,throughline,payoff}. Every shot says what is seen in the one world: visual, action, camera, characters, continuity {from,to} as the state that is handed on, 2–5 motion_beats {start,end,action,purpose} that cover the shot from 0 to 1 without gaps, and subjects [{id,description}]. A few words per field, though not fewer than the tool asks for: the painter follows the scenes of the creative plan below, which count wherever the two disagree, so the shots only name what those do not say. layout is not used here. Every person is described once, in creative.identity.characters; character_notes, subjects and scenes only name them and say what is different about them there. Authors and experts of your sources belong into sources, not into the picture, unless the story is about them. The complete storyboard comes in one plan_story call. Plan ${range(length.sounds)} sound cues for the whole film, never more than ${length.max_sounds}. sound_policy stays {mode:"designed"}, unless the owner's note asks for quiet in its own words, which then go into owner_quote.

## Captions
captions: facebook, instagram, tiktok, youtube (title-style, ≤ 90 chars), twitter (≤ 260 chars). Thai. They open with the returning sentence or the trouble of the story, never give away the turn, and close with the question of the last segment. One short "อ้างอิง:" line with sources and years only when the story uses sources. 5–8 fitting hashtags, except in the title for youtube.

Think the whole story through to its last picture, then save script, shots, character_notes and the creative plan with plan_story. When Studio has accepted it, call submit_episode with title_th, angle, sources, claims and captions. The drawing worker makes the film after the owner has approved it.`;
}

/** How to fill the creative plan, in place of the text for every other Lemo clip. `styles` are the rows that may be chosen from. */
export const worldPlanPrompt = (styles: string, settings: unknown) => `
## creative: the plan of the world
Include the complete creative object in the same plan_story call. Analyze the actual story, not keywords. Reasons and directions in Thai, descriptions of sounds in English. All positions and amounts are parts from 0 to 1 unless the field says otherwise.
- candidates: one to three styles of the list below whose material carries this story, with honest scores. In manual mode include the style that the owner chose. analysis: a few words per field, "ไม่มี" where this story has nothing to say. identity: one stable look for the whole film. characters describes every person once, by age, build, hair and clothes with their colors, so that they are recognized from far away, and says what changes when they are older or younger.
- world.place, hero, look: what a painter has to know: materials, colors, sizes, what stands beside what. shape "frame" for a room, a yard, a boat; "wide" when the story travels sideways; "tall" when it goes up or down.
- world.person: how tall a grown-up stands, as a part of the height of one picture: about 0.15 out of doors, 0.25 in a room. Everything in the world is built to it.
- world.spots: what the camera aims at and where people stand. Put each where it really is: people stand on the ground, a little below the horizon; the sky is above it. The camera holds the spot a little above the middle of the picture, so a spot at somebody's feet shows the whole person only up to a zoom of about 0.4 / person. For a closer look the face, the hands or the small thing is a spot of its own at its own height (a face is 0.9 × person above the ground, half of that in a tall world), otherwise the picture shows shoes. Sideways the camera sees only 1 / zoom of a picture, half of it to each side of the spot: at zoom 2.5 that is 0.2 of the world to the left and to the right, in a wide world 0.1. Whoever acts at that mark has to be within it. The thing that carries the idea is a spot. Keep them at least 0.1 apart; what stands closer together shares one spot, and zoom does the rest.
- world.moods: two to five states of light and weather, clearly different in color. They pass in the order of the story, and the last key comes back to the first.
- world.measure: what exactly is full at level 1 and empty at level 0 in the picture, with the numbers that belong to it, for example full 100 and empty 0, or full 1 and empty 12; unit in Thai. When nothing is counted, full 1, empty 0 and an empty unit. badge only when the story counts.
- world.beds: one or two quiet recordings of the place itself (rain on a tin roof, a far road, a humming fridge). Studio repeats them under the whole film, so together they cover every segment. gain is the loudness next to the voice: 0.06 a still night, 0.1 a room, 0.2 rain. A second bed is for the turn. A bed whose to comes before its from goes on over the end of the film into its beginning, for a story that opens on its last moment.
- scenes[].set: 2 shows the second version of the place for the whole scene; the change comes with the cut or the dissolve between two scenes.
- scenes[].keys: two to five camera marks, the first at 0. at counts from the first word of the line (0) to the first word of the next scene (1), a rest included. At a mark the camera and the light have ARRIVED, exactly when its word is spoken; on the way from the mark before they travel softly, and after the last mark the picture stays and only creeps a little closer. Two marks with the same values hold the picture. Choose two that make one movement with a meaning: closer when something is understood, away when somebody is left alone. zoom 1 shows one whole picture, 2 half of it, 4 a hand. Change the distance from scene to scene, and go to ${CLOSE} or closer at least twice. level follows the story: from one mark to the next the measure moves with the first event between them, once a hand is there, and without an event evenly all the way; it has arrived at the next mark, or a moment later when the event has the word of that mark. Over the film it travels by at least 0.5, and the last key repeats the first one: spot, mood, about the same zoom, and a level at most 0.25 away. cut:true only inside a scene, for two things at the same time.
- word in keys and events: the exact words of the line with which it happens. Use it wherever picture and voice should meet; at stays the fallback. Words that are spoken more than once in the line mean the first time, so take a neighbor with them.
- scenes[].events: two to four visible acts in order. Somebody or something does them; a feeling is not an act. What changes the level is an act of its own. Viewers see an act only where the camera is at that moment, and it needs its time: half a second for a hand, one for sitting down, two for crossing a room. So the last act begins at least a second before its scene ends, with an earlier word, or the scene gets a rest.
- scenes[].transition: how the scene leaves: "cut" is the rule, "dissolve" when time passes, "match cut" when the next scene begins with the same shape in the same place: then its first key has the spot and the zoom of this scene's last one, although the distance changes everywhere else.
- scenes[].lettering: the spoken line once more, cut into the pieces that stand on screen, in order and unchanged. A piece is what one breath says, at most ${PIECE_CHARS} characters. level "say" is the normal white line. "key" is yellow for the words that carry the thought, about one piece in four. "punch" is a plate for the one word that hits, at most one in a scene, not in every scene and never in the scene of the name card. "name" is that card, large, for world.idea, once in the film. join:true keeps a short key or punch piece beside the piece before it. trick is how the piece moves and must mean what its words mean: shrink less, grow more, drop falling or losing, rise hope or growing, shake fear or a blow, type a thought that forms, wave something soft or unsure, fade what disappears, glow warmth, strike what is no longer true, stamp a verdict, pop a small surprise, none for most pieces. en is natural English, as short as the Thai.
- scenes[].sound: one or two cues, each for an event that is seen, anchored to the word of that event (offset counts seconds from the start of the word), described in English as the real sound it makes: material, size, distance. No whooshes, risers or music. Silence is a decision too, with empty cues.
- scenes[].hush: where all background sound stops for 0.5 to 1.2 seconds because one word should be heard alone. Two or three times in the whole film, otherwise [].
- scenes[].rest: seconds in which the picture goes on after the line and nobody speaks, 0 in most scenes. Give 0.6 to 1.5 seconds to the two to four moments that have to be seen or heard before the story goes on: the barrel answers with a hollow sound, a light goes out, somebody looks back. The sound of that moment starts there, with offset counted from its word. The scene with the name card gets about 1 second too, or nobody can read the card. The line of such a scene is shorter by the same time, ${LEMO_CPS} characters for each second. Together they take at most a tenth of the film, and never more than ${ALL_RESTS} seconds. The last picture stays without it.
Styles, as ID | name | category | typical uses:
${styles}
Settings: ${JSON.stringify(settings)}.
After plan_story, submit_episode with title_th, angle, sources, claims and captions only. Do NOT call drawing tools or write code.`;
