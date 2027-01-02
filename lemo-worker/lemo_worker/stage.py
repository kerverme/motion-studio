"""The stage of a story that stays in one world: what the approved plan and the real narration say about camera, light and time.

`stage.js` draws with this. The code of the drawing brain only paints the world and says who is where."""
import json
import math
import re
from pathlib import Path

from PIL import Image

from motion_worker import pipeline, timeline as spoken

from . import typography

FORM = 'one_world'
VERSION = 'one-world-v1'
SIZES = {'frame': (1080, 1920), 'wide': (2160, 1920), 'tall': (1080, 3840)}
MARKER = 'motion-trusted-stage'
# Two camera marks closer than this are one: the plan said so by mistake, and no eye could follow it.
APART = .25
# What changes the measure of the story takes at least so many seconds.
ACT = .8
# The painter looks at its scene at this many moments, and at an act this long after it began.
LOOKS, LANDED = 8, .6
# A finished movie stays in use while nothing in it happens earlier or later than this.
NOTICED = .1
SURVEYED = 4
# The part of the picture's height in which the words stand.
WORDS = (.61, .73)
# The last picture of a check is a bill: its white bar says how long the full render will take.
COST = -99
# A white field further down says that some frame of the check showed nothing at all.
EMPTY = (.82, .88)
# And the time at which it shows every actor of the world side by side.
ACTORS = -50
# In a film with people from photos, the time at which it shows the head of every person large enough to compare it with the photo.
HEADS = -60
# What the plan says about words, sound and cuts. Studio makes those itself, so no picture depends on them.
SILENT = ('sound', 'lettering', 'hush', 'rest', 'transition')


def active(creative):
    """Whether this clip was approved as a story in one world."""
    return (creative or {}).get('stage_version') is not None


def check(creative):
    if active(creative) and creative['stage_version'] != VERSION:
        raise RuntimeError('เวอร์ชันเวทีของเรื่องสั้นไม่ตรงกับ worker ตัวนี้ ต้องอัปเดต lemo-worker ก่อนผลิต')


def painted(world):
    """What a picture shows of the planned world. The other fields are about words and sound."""
    return {**{key: value for key, value in world.items() if key not in ('beds', 'refrain', 'idea')},
            'measure': {key: value for key, value in world['measure'].items() if key not in ('badge', 'unit')}}


def shown(scene):
    return {key: value for key, value in scene.items() if key not in SILENT}


def drawn(plan):
    """The approved plan as far as the drawing brain needs it."""
    return {'identity': plan['identity'], 'world': painted(plan['world']), 'scenes': [shown(scene) for scene in plan['scenes']]}


def place(world):
    """Width and height of the painted world, the line where sky and ground meet, and every named spot, all in pixels."""
    width, height = SIZES[world['shape']]
    return {'w': width, 'h': height, 'horizon': round(world['horizon'] * height)}, \
           {spot['id']: [round(spot['x'] * width), round(spot['y'] * height)] for spot in world['spots']}


def moment(timed, segment, start, duration):
    """Seconds into the scene at which this mark of the plan happens: when its word is spoken, else at its part of the scene."""
    word = timed.get('word')
    if word:
        found, exact = spoken.word_time([segment], segment['id'], word, near=False)
        if exact:
            return min(max(0, found - start), duration)
    return timed['at'] * duration


def camera(scene, spots, segment, start, duration):
    """The camera marks with real times, in order and never on top of each other."""
    marks = []
    for key in scene['keys']:
        x, y = spots[key['spot']]
        mark = {'t': round(moment(key, segment, start, duration), 3) if marks else 0, 'x': x, 'y': y, 'zoom': key['zoom'],
                'mood': key['mood'], 'level': key['level'], **({'cut': True} if key.get('cut') and marks else {})}
        if marks and mark['t'] < marks[-1]['t'] + APART:
            mark['t'] = round(marks[-1]['t'] + APART, 3)
        marks.append(mark)
    # A short scene can have less room than its marks need. The last ones then share what is left.
    if marks[-1]['t'] > duration:
        scale = duration / marks[-1]['t']
        marks = [{**mark, 't': round(mark['t'] * scale, 3)} for mark in marks]
    return marks


def levels(marks, events, duration):
    """How full the measure of the story is over the scene, as points of second and level. It moves softly from point to point; two
    points at one second are a cut.

    A door does not move before a hand is there: between two marks the change begins with the first act after the earlier one and is
    done at the later one. Only where nobody acts it takes the whole time."""
    points, free = [(marks[0]['t'], marks[0]['level'])], sorted(events)
    for i, (a, b) in enumerate(zip(marks, marks[1:])):
        last, now = points[-1]
        if b.get('cut'):
            points += [(b['t'], now), (b['t'], b['level'])]
        elif b['level'] != now:
            act = next((event for event in free if a['t'] - APART < event <= b['t'] + .001), a['t'])
            free = [event for event in free if event > act]
            begin, limit = max(a['t'], act, last), marks[i + 2]['t'] if i + 2 < len(marks) else duration
            points += [(begin, now), (max(b['t'], min(begin + ACT, limit)) if begin > a['t'] else b['t'], b['level'])]
    return [[round(t, 3), level] for t, level in points]


def level_at(points, t):
    """The level at this time, exactly as the stage draws it."""
    i = max((i for i, (at, _) in enumerate(points) if at <= t + 1e-6), default=0)
    (begin, a), (end, b) = points[i], points[min(i + 1, len(points) - 1)]
    u = min(1, max(0, (t - begin) / (end - begin))) if end > begin else 0
    return a + (b - a) * u * u * (3 - 2 * u)


def looks(events, duration):
    """Times of real frames at which the painter looks at its scene again: the first and the last one, every act once it has been
    done, and the middle of the longest waits between them."""
    last = math.ceil(duration * 30) - 1
    frames, apart = [0, last], min(7.5, last / LOOKS)
    for event in sorted(events):
        frame = min(last, round((event + LANDED) * 30))
        if len(frames) < LOOKS and all(abs(frame - other) >= apart for other in frames):
            frames.append(frame)
    while len(frames) < min(LOOKS, last + 1):
        frames.sort()
        gap, before = max((b - a, a) for a, b in zip(frames, frames[1:]))
        frames.append(before + gap // 2)
    return [frame / 30 for frame in sorted(frames)]


def views(plan, opening):
    """How later scenes will see the world: other moods, places and distances than the opening scene, the most different first."""
    moments = [{'set': scene.get('set') or 1, **{name: key[name] for name in ('mood', 'spot', 'zoom', 'level')}} for scene in plan['scenes'] for key in scene['keys']]
    seen, out = [{'set': opening.get('set') or 1, **key} for key in opening['keys']], []
    for names in (('set',), ('mood', 'spot'), ('mood',), ('spot',)):
        for view in moments:
            if len(out) < SURVEYED and all(view[name] not in {other[name] for other in seen} for name in names):
                seen.append(view)
                out.append(view)
    return out


def scene_data(plan, scene, segment, start, duration, proof=False):
    """Everything `stage.js` needs to know about one scene."""
    world = plan['world']
    size, spots = place(world)
    data = {'version': VERSION, 'start': round(start, 3), 'duration': round(duration, 3), 'set': scene.get('set') or 1, 'proof': proof, 'world': size, 'spots': spots,
            'moods': {mood['id']: {key: value for key, value in mood.items() if key not in ('id', 'name') and value is not None} for mood in world['moods']},
            'keys': camera(scene, spots, segment, start, duration),
            'events': [round(moment(event, segment, start, duration), 3) for event in scene['events']]}
    data['levels'] = levels(data['keys'], data['events'], data['duration'])
    if proof:
        data.update(survey=views(plan, scene), words=WORDS)
    return data


def cost(picture):
    """Seconds that the full render will take: the white bar reaches across the picture at ten minutes."""
    with Image.open(picture) as image:
        bar = image.convert('L').resize((600, 1), box=(0, image.height * .45, image.width, image.height * .55))
        return sum(value > 127 for value in bar.tobytes())


def blank(picture):
    """Whether a frame of this check showed nothing. The stage says so itself: the edges of its lens and the lines of the check lie over every frame."""
    with Image.open(picture) as image:
        field = image.convert('L').resize((1, 1), box=(image.width * .25, image.height * EMPTY[0], image.width * .75, image.height * EMPTY[1]))
        return field.tobytes()[0] > 127


def install(prepared, data):
    """The stage runs after the trusted text runtime and before any code of the drawing brain."""
    if MARKER in prepared:
        raise ValueError('Source already contains a stage; use its original source')
    end = prepared.index('</script>', prepared.index(f'<script id="{typography.MARKER}">')) + len('</script>')
    # Spot names and other words of the plan are data. They must not be able to end the script they stand in.
    given = json.dumps(data, ensure_ascii=False).replace('<', '\\u003c').replace('\u2028', '\\u2028').replace('\u2029', '\\u2029')
    js = Path(__file__).with_suffix('.js').read_text().replace('__STAGE_DATA__', given)
    result = prepared[:end] + f'<script id="{MARKER}">{js}</script>' + prepared[end:]
    if len(result) > 600000 or len(result.encode()) > 750000:
        raise ValueError('Scene plus trusted fonts and stage exceeds renderer input limit')
    return result


def directed(plan, timing, i, proof=False, opening=False):
    """What `stage.js` gets for scene number i of a narrated film. It is on screen from its first word to the first word of the next
    scene. `opening`: this check is for the scene that paints the world of all."""
    scenes = timing['timeline']
    cuts = [0, *(scene['s'] for scene in scenes[1:]), timing['end']]
    data = scene_data(plan, plan['scenes'][i], scenes[i], cuts[i], cuts[i + 1] - cuts[i], proof)
    # Nobody can make the world lighter later, so its check counts for the scene that needs it longest.
    return {**data, 'longest': round(max(end - start for start, end in zip(cuts, cuts[1:])), 3)} if opening else data


def timed(ctx, seg, proof=False, opening=False):
    """What the stage knows about this scene of the job, or None for a clip without a stage."""
    creative = ctx.pkg['creative']
    if not active(creative):
        return None
    check(creative)
    plan = creative['selection']['plan']
    i = next(i for i, scene in enumerate(plan['scenes']) if scene['seg'] == seg)
    return directed(plan, pipeline.load_timeline(ctx), i, proof, opening)


def kept(ctx, seg):
    """What a finished movie of this scene remembers, so that a later version can tell whether it still fits."""
    data = timed(ctx, seg)
    return {'stage': {name: data[name] for name in ('keys', 'events', 'levels')}} if data else {}


def fits(now, then):
    """Whether a movie made with the stage data `then` still shows everything when the voice says it. Only the times can differ:
    the plan of both is the same."""
    if not now or not then:
        return not now and not then
    new, old = ([*(mark['t'] for mark in data['keys']), *data['events'], *(t for t, _ in data['levels'])] for data in (now, then))
    return len(new) == len(old) and all(abs(a - b) <= NOTICED for a, b in zip(new, old))


def prepare(ctx, seg, html, text_version, proof=False, opening=False):
    """The code of a scene as the renderer gets it. A clip without a stage gets exactly what it always got."""
    prepared, data = typography.prepare_source(html, text_version), timed(ctx, seg, proof, opening)
    return install(prepared, data) if data else prepared


SHELL = '''<!doctype html>
<html lang="th"><head><meta charset="utf-8"><title>scene</title></head><body><canvas width="1080" height="1920"></canvas>
<script data-part="world">(() => {
%s
})();</script>
<script data-part="scene">(() => {
%s
})();</script>
</body></html>
'''
PART = re.compile(r'<script\b([^>]*)>([\s\S]*?)</script\s*>', re.I)
# Both parts run as plain scripts. An import would stop them before the first line.
IMPORT = re.compile(r'^\s*import\b\s*[({*\'"\w$]', re.M)


def parts(html):
    """World and scene code in an answer or in a saved source. The wrapper that Studio puts around them is taken off again."""
    found = {}
    for attributes, code in PART.findall(html):
        name = re.search(r'''data-part\s*=\s*["']?(world|scene)\b''', attributes)
        if name:
            if name[1] in found:
                raise ValueError(f'มีสคริปต์ส่วน {name[1]} ซ้ำกัน')
            body = code.strip()
            if body.startswith('(() => {\n') and body.endswith('\n})();'):
                body = body[len('(() => {\n'):-len('\n})();')]
            found[name[1]] = body.strip()
    return found


def assemble(html, world=None, before=''):
    """The complete, self-contained source of a scene.

    `world` is the code that every scene of the clip shares, once it exists. `before` is the source that this answer corrects:
    it keeps the scripts that the answer leaves out."""
    answer = parts(html)
    # A short answer can also be the plain scene code without its script element.
    if not answer and 'Stage.scene(' in html and '<' not in html.lstrip()[:1]:
        answer = {'scene': html.strip()}
    if not answer:
        raise ValueError('คำตอบไม่มีสคริปต์ของฉาก')
    found = {**parts(before), **answer}
    if world:
        found['world'] = world
    for name, call in (('world', 'Stage.world('), ('scene', 'Stage.scene(')):
        code = found.get(name)
        if not code:
            raise ValueError(f'คำตอบไม่มีสคริปต์ data-part="{name}"')
        if call not in code:
            raise ValueError(f'สคริปต์ {name} ไม่ได้เรียก {call[:-1]}')
        if IMPORT.search(code):
            raise ValueError(f'สคริปต์ {name} ใช้ import ซึ่งเวทีไม่มีให้')
    return SHELL % (found['world'], found['scene'])
