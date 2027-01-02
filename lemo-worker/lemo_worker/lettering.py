"""The written words of a story in one world: one short line at a time, cut where the voice breathes.

White tells, yellow carries the thought, a plate hits, and the idea gets its name on a line of its own. How a piece moves means what it
says. Every movement is computed here for each output frame, so the caption renderer only has to put letters where it is told."""
import colorsys
import math
import re
from functools import lru_cache
from pathlib import Path

from PIL import ImageFont

from engine.core import FD

from . import stage
from .subtitles import literal, rounded_box
from .transitions import FPS, boundaries, frame

VERSION = 'one-world-lettering-v1'
WIDTH = 900
# Both lines stand inside stage.WORDS, the band that every scene keeps free.
CENTER, ENGLISH_CENTER = 1246, 1366
THAI, LATIN = Path(FD) / 'Kanit-800.ttf', Path(FD) / 'Kanit-700.ttf'
SIZES = {'say': 84, 'key': 88, 'punch': 94, 'name': 116}
ENGLISH_SIZE, BADGE_SIZE = 37, 40
ENGLISH_ROW = 26  # Below this size the English line is broken instead of made smaller.
SMALLEST = .8   # Below this part of its size a line is broken instead of made smaller.
PADDING = 34    # Plate beside its word.
LEAD = 2        # Frames that a line comes before its first sound.
HOLD = .8       # Seconds that it stays when nobody speaks.
GLANCE = 10     # Frames that an eye needs for the shortest line.
FONTS = (THAI, LATIN)
AGAIN = 14      # Frames in which the end of the film turns into its beginning.
YELLOW, RED, WHITE, CREAM, INK, NIGHT = '#FFD94A', '#D9482B', '#FFFFFF', '#FFF6E4', '#150C12', '#081024'
LETTERWISE = ('type', 'drop', 'rise', 'wave', 'fade')
# The narration timeline carries no punctuation.
SILENT = re.compile(r'[\s.?!…,"“”\'()\[\]]')
# What belongs together in Thai: a vowel written in front, its consonant and everything above, below and right behind it.
CLUSTER = re.compile(r'[เ-ไ]?[ก-ฮ][ัิ-ฺ็-๎ำ]*|.', re.S)


@lru_cache(maxsize=256)
def face(path, size):
    return ImageFont.truetype(str(path), size)


def measure(text, size, path=THAI):
    return face(path, size).getlength(literal(text))


def spoken(segment):
    """Every letter of a narrated line with its time, and the letters at which words and phrases begin."""
    letters, words, phrases = [], [], []
    for phrase in segment['phrases']:
        phrases.append(len(letters))
        for word in phrase['words']:
            text = SILENT.sub('', word['w'])
            if text:
                words.append(len(letters))
            letters += [(char, word['s'] + (word['e'] - word['s']) * i / len(text), word['s'] + (word['e'] - word['s']) * (i + 1) / len(text)) for i, char in enumerate(text)]
    return letters, words, set(phrases)


def chain(texts, line):
    """Where each text stands in the line, in order. Texts that are not spoken any more are left out, so that as many letters as
    possible keep their piece."""
    best = {0: (0, [])}  # Where the last text ended: letters kept, places.
    for i, text in enumerate(texts):
        found = [at for at in range(len(line)) if text and line.startswith(text, at)]
        for at in found:
            kept, places = max((state for end, state in best.items() if end <= at), key=lambda state: state[0])
            if kept + len(text) > best.get(at + len(text), (-1, None))[0] and (not places or places[-1][0] < i):
                best[at + len(text)] = (kept + len(text), [*places, (i, at)])
    return max(best.values(), key=lambda state: state[0])[1]


def pieces(scene, segment):
    """The planned pieces of a line with the times at which they are spoken.

    The owner can reword a line after it was cut into pieces. What is still spoken keeps its piece, the rest becomes plain text."""
    letters, words, phrases = spoken(segment)
    line = ''.join(char for char, _, _ in letters)
    planned = scene.get('lettering') or []
    out = []

    def add(a, b, piece):
        """Letters a to b as one piece, or as several of about the same width where even small letters would not fit."""
        rows = math.ceil(extent([{**piece, 'text': written(a, b)}], SMALLEST) / WIDTH)
        ends = [i for i in words if a < i < b]
        for row in range(1, rows):
            whole = measure(written(a, b), 84)
            near = min((i for i in ends if i > a), key=lambda i: abs(measure(written(a, i), 84) - whole / (rows - row + 1)), default=b)
            put(a, near, piece)
            a = near
        if a < b:
            put(a, b, piece)

    def written(a, b):
        return ''.join((' ' if i in phrases and i > a else '') + letters[i][0] for i in range(a, b))

    def put(a, b, piece):
        whole = SILENT.sub('', piece.get('text', '')) == line[a:b]
        out.append({'level': piece['level'], 'trick': piece['trick'], 'en': piece['en'], 'join': bool(piece.get('join')), 'text': piece['text'] if whole else written(a, b),
                    's': letters[a][1], 'e': letters[b - 1][2], 'starts': [start for _, start, _ in letters[a:b]]})

    def plain(a, b):
        """Words without a piece. Each phrase gets its own line."""
        begins = [a, *(i for i in sorted(phrases) if a < i < b), b]
        for start, end in zip(begins, begins[1:]):
            if start < end:
                add(start, end, {'level': 'say', 'trick': 'none', 'en': ''})

    at = 0
    for i, start in chain([SILENT.sub('', piece['text']) for piece in planned], line):
        plain(at, start)
        at = start + len(SILENT.sub('', planned[i]['text']))
        add(start, at, planned[i])
    plain(at, len(line))
    return out


def extent(row, scale=1):
    """Width of the pieces that share a line."""
    sizes = [size(piece, scale) for piece in row]
    return sum(measure(piece['text'], em) + (2 * PADDING if piece['level'] == 'punch' else 0) for piece, em in zip(row, sizes)) + sum(em * .3 for em in sizes[1:])


def size(piece, scale):
    return int(SIZES[piece['level']] * scale)


def fitted(row):
    """The largest scale at which the pieces of a line fit beside each other."""
    return next(scale for scale in (1 - i / 100 for i in range(100)) if extent(row, scale) <= WIDTH)


def lines(plan, timing):
    """What stands on screen from which frame to which, for the whole film."""
    cuts, last = boundaries(timing), boundaries(timing)[-1]
    rows = []
    for i, (scene, segment) in enumerate(zip(plan['scenes'], timing['timeline'])):
        first = len(rows)
        for piece in pieces(scene, segment):
            begin = frame(piece['s']) - LEAD
            if len(rows) > first and (piece['join'] or begin < rows[-1]['from'] + GLANCE) and extent([*rows[-1]['pieces'], piece], SMALLEST) <= WIDTH:
                rows[-1]['pieces'].append(piece)
            else:
                # The first words of a scene come with its picture, the others a moment before the voice.
                rows.append({'pieces': [piece], 'from': cuts[i] if len(rows) == first else begin})
    # A short word right before the next line would only flash by. It comes a little earlier then, or the next line a little later. What
    # comes with a new picture stays with it.
    spoken_later = [i for i in range(1, len(rows)) if rows[i]['from'] not in cuts]
    for i in reversed(spoken_later):
        following = rows[i + 1]['from'] if i + 1 < len(rows) else last
        rows[i]['from'] = min(rows[i]['from'], max(rows[i - 1]['from'] + GLANCE, following - GLANCE))
    for i in spoken_later:
        rows[i]['from'] = max(rows[i]['from'], rows[i - 1]['from'] + GLANCE)
    out = []
    for i, row in enumerate(rows):
        following = rows[i + 1]['from'] if i + 1 < len(rows) else last
        until = min(following, frame(row['pieces'][-1]['e'] + HOLD)) if i + 1 < len(rows) else last
        if until <= row['from']:
            continue
        scale = fitted(row['pieces'])
        left = (1080 - extent(row['pieces'], scale)) / 2
        placed, gap = [], .3 * min(size(piece, scale) for piece in row['pieces'])
        for piece in row['pieces']:
            em = size(piece, scale)
            wide, beside = measure(piece['text'], em), PADDING if piece['level'] == 'punch' else 0
            left += em * .3 if placed else 0
            begin = row['from'] if not placed or not out else max(row['from'], frame(piece['s']) - LEAD)
            placed.append({**piece, 'size': em, 'left': left + beside, 'width': wide, 'from': begin, 'until': until,
                           # How large it may grow: never as far as the piece beside it.
                           'most': 2 if len(row['pieces']) == 1 else 1 + .6 * gap / (wide + 2 * beside),
                           # The very first picture is also the cover, so its words already stand.
                           'stands': not out})
            left += wide + 2 * beside
        out.append({'from': row['from'], 'until': until, 'pieces': placed, 'en': ' '.join(dict.fromkeys(piece['en'] for piece in placed if piece['en'])),
                    # After a line that is followed by silence nothing replaces it, so it has to leave by itself.
                    'leaves': until < following})
    return out


def again(plan, timing):
    """Frames in which the end turns into the beginning. Only a story that ends on its first picture can play in a circle."""
    opening, ending = plan['scenes'][0], plan['scenes'][-1]
    first, last = opening['keys'][0], ending['keys'][-1]
    if any(first[name] != last[name] for name in ('spot', 'zoom', 'mood')) or (opening.get('set') or 1) != (ending.get('set') or 1):
        return 0
    cuts = boundaries(timing)
    return min(AGAIN, (cuts[-1] - cuts[-2]) // 3)


def smooth(u):
    u = min(1, max(0, u))
    return u * u * (3 - 2 * u)


def out(u):
    return 1 - (1 - min(1, max(0, u))) ** 3


REST = {'x': 0, 'y': 0, 'scale': 1, 'turn': 0, 'alpha': 1, 'blur': 0}


def pose(piece, f, i=0, n=1):
    """Where letter group i of n is, f frames after its piece appeared."""
    trick, total = piece['trick'], piece['until'] - piece['from']
    said = max(8, min(total, frame(piece['e']) - piece['from']))
    rest = -2 if piece['level'] == 'punch' and trick not in LETTERWISE else 0
    at = {**REST, 'turn': rest, 'scale': .93 + .07 * out((f + 1) / 5)}
    if piece['stands'] and trick in ('pop', 'type', 'drop', 'rise', 'stamp', 'none'):
        return {**REST, 'turn': rest}
    if piece['stands']:
        at = {**REST, 'turn': rest}
    if trick == 'pop':
        u = min(1, (f + 1) / 8)
        at['scale'] = 1 + 2.4 * (u - 1) ** 3 + 1.4 * (u - 1) ** 2 if u < 1 else 1
    elif trick == 'type':
        since = f - (frame(piece['starts'][min(len(piece['starts']) - 1, piece['marks'][i])]) - LEAD - piece['from'])
        at.update(scale=1 + .22 * (1 - out((since + 1) / 4)), alpha=min(1, max(0, (since + 1) / 2)))
    elif trick == 'shake':
        force = max(0, 1 - f / 16)
        at.update(x=24 * math.sin(f * 2.5) * force, y=10 * math.sin(f * 3.7 + 1) * force, turn=rest + 2.2 * math.sin(f * 2.1) * force, scale=1)
    elif trick == 'drop':
        since = f - i * min(.9, 10 / n)
        fall, hop = min(1, max(0, since / 6)), min(1, max(0, (since - 6) / 7))
        at.update(y=-150 * (1 - fall * fall) - 20 * math.sin(math.pi * hop), scale=1, alpha=min(1, max(0, since / 2)))
    elif trick == 'rise':
        since = f - i * min(.8, 9 / n)
        at.update(y=74 * (1 - out(since / 10)), scale=1, alpha=min(1, max(0, since / 5)))
    elif trick in ('shrink', 'grow'):
        a, b = (1.14, .8) if trick == 'shrink' else (.8, 1.12)
        # Without the room to grow it starts smaller.
        at['scale'] = (a + (b - a) * smooth(f / said)) * min(1, piece['most'] / max(a, b))
    elif trick == 'wave':
        at['y'] = 10 * math.sin(2 * math.pi * (f / FPS * 1.1 - i * .11)) * out(f / 8)
    elif trick == 'fade':
        gone = smooth((f - total * (.6 + .25 * i / n)) / 9)
        at.update(y=-16 * gone, alpha=at['alpha'] * (1 - .9 * gone), blur=7 * gone)
    elif trick == 'strike':
        at['alpha'] *= 1 - .38 * smooth((f - struck(piece)) / 8)
    elif trick == 'stamp':
        u = min(1, (f + 1) / 5)
        after = max(0, 1 - max(0, f - 4) / 5) if u == 1 else 0
        at.update(scale=1 + .9 * (1 - u * u), turn=rest - 7 * (1 - u), alpha=min(1, (f + 1) / 3), y=8 * math.sin((f - 4) * 2.6) * after)
    return at


def struck(piece):
    """The frame at which the line through a struck piece starts to be drawn."""
    return round((piece['until'] - piece['from']) * .5)


def halo(piece, f):
    """How much warm light surrounds a piece."""
    if piece['trick'] == 'glow':
        return out((f + 1) / 10) * (.82 + .18 * math.cos(f / FPS * 4.2))
    return .55 * out((f + 1) / 14) if piece['level'] == 'name' else 0


def colors(palette):
    """Yellow and the color of the plate, taken from the colors of the film where those can carry words."""
    key, plate = (0, YELLOW), (0, RED)
    for color in palette:
        if not re.fullmatch(r'#[0-9a-fA-F]{6}', str(color)):
            continue
        red, green, blue = (int(color[i:i + 2], 16) / 255 for i in (1, 3, 5))
        hue, light, rich = colorsys.rgb_to_hls(red, green, blue)
        shine = sum(part * (v / 12.92 if v <= .04045 else ((v + .055) / 1.055) ** 2.4) for part, v in zip((.2126, .7152, .0722), (red, green, blue)))
        # A pale yellow would look like the white of the other words.
        if .09 <= hue <= .17 and 1 - min(red, green, blue) / max(red, green, blue) > .5 and shine > .5:
            key = max(key, (rich * shine, color))
        # White letters need a contrast of four on it, and it must not look black or gray.
        if rich > .4 and .04 < shine < .21 and (red - min(green, blue) > .3 or blue - red > .2 or green - red > .2):
            plate = max(plate, (rich * (1 - abs(shine - .14)), color))
    return key[1], plate[1]


def tint(color):
    return f'&H{color[5:7]}{color[3:5]}{color[1:3]}&'


def veil(alpha):
    return f'&H{round(255 * (1 - min(1, max(0, alpha)))):02X}&'


class Script:
    """Collects what each layer shows in every frame and writes equal neighbors as one line."""
    def __init__(self):
        self.runs = []

    def track(self, layer, style, first, states):
        """`states`: the text of frame first, first+1, … None shows nothing."""
        begin = 0
        for i in range(1, len(states) + 1):
            if i == len(states) or states[i] != states[begin]:
                if states[begin] is not None:
                    self.runs.append((layer, style, first + begin, first + i, states[begin]))
                begin = i

    def lines(self):
        return [f'Dialogue: {layer},{clock(a)},{clock(b)},{style},,0,0,0,,{text}' for layer, style, a, b, text in self.runs]


def clock(n):
    """The time between frame n-1 and frame n. Rounded times of the frames themselves could show a line one frame late."""
    hundredths = max(0, math.ceil((n - .5) * 100 / FPS))
    return f'{hundredths // 360000}:{hundredths // 6000 % 60:02}:{hundredths // 100 % 60:02}.{hundredths % 100:02}'


def put(x, y, at, text, more=''):
    return (f"{{\\an5\\pos({x + at['x']:.1f},{y + at['y']:.1f})\\fscx{at['scale'] * 100:.1f}\\fscy{at['scale'] * 100:.1f}"
            + (f"\\frz{at['turn']:.2f}" if at['turn'] else '') + more + '}' + text)


def write(script, line, ink):
    """One line of Thai with everything that belongs to it."""
    key, plate = ink
    for piece in line['pieces']:
        level, em, total = piece['level'], piece['size'], piece['until'] - piece['from']
        middle = piece['left'] + piece['width'] / 2
        groups, at = [], 0
        if piece['trick'] in LETTERWISE:
            for group in CLUSTER.findall(piece['text']):
                left = measure(piece['text'][:at], em)
                wide = measure(piece['text'][:at + len(group)], em) - left
                if group.strip():
                    groups.append((group, piece['left'] + left + wide / 2, len(SILENT.sub('', piece['text'][:at]))))
                at += len(group)
        else:
            groups = [(piece['text'], middle, 0)]
        piece = {**piece, 'marks': [mark for _, _, mark in groups]}
        fill = {'say': WHITE, 'key': key, 'punch': CREAM, 'name': WHITE}[level]
        height = f"\\fs{sum(face(THAI, em).getmetrics())}"
        leaving = [1 - smooth((f - total + 6) / 6) if line['leaves'] else 1 for f in range(total)]
        for i, (text, x, _) in enumerate(groups):
            poses = [pose(piece, f, i, len(groups)) for f in range(total)]
            seen = [{**at, 'alpha': round(at['alpha'] * leaving[f], 3)} for f, at in enumerate(poses)]
            def layer(number, look, strength=lambda f: 1):
                script.track(number, 'Thai', piece['from'], [put(x, CENTER, at, literal(text), height + look(at, at['alpha'] * strength(f))) if at['alpha'] * strength(f) > .02 else None
                                                             for f, at in enumerate(seen)])
            if level != 'punch':
                layer(0, lambda at, alpha: f'\\bord15\\blur13\\1c{tint(INK)}\\3c{tint(INK)}\\alpha{veil(alpha * .5)}')
                if piece['trick'] == 'glow' or level == 'name':
                    layer(1, lambda at, alpha: f'\\bord12\\blur16\\1c{tint(key)}\\3c{tint(key)}\\alpha{veil(alpha * .8)}', lambda f: round(halo(piece, f), 2))
                # The outlines of all letters lie below all letters. Otherwise each one would cut into its neighbor.
                layer(3, lambda at, alpha: f"\\bord7\\1c{tint(INK)}\\3c{tint(INK)}\\alpha{veil(alpha)}" + (f"\\blur{at['blur']:.1f}" if at['blur'] else ''))
            layer(4, lambda at, alpha: f"\\bord0\\1c{tint(fill)}\\alpha{veil(alpha)}" + (f"\\blur{at['blur']:.1f}" if at['blur'] else ''))
        around = {**piece, 'trick': 'pop' if piece['trick'] in LETTERWISE else piece['trick']}
        poses = [{**at, 'alpha': round(at['alpha'] * leaving[f], 3)} for f, at in enumerate(pose(around, f) for f in range(total))]
        if level == 'punch':
            wide, tall = round(piece['width'] + 2 * PADDING), round(em * 1.5)
            turn = 0 if piece['trick'] in LETTERWISE else None
            shape = rounded_box(0, 0, wide, tall, round(em * .3))
            for number, color, strength, dy in ((1, INK, .45, 9), (2, plate, 1, 0)):
                script.track(number, 'Thai', piece['from'], [put(middle, CENTER + dy, {**at, 'turn': at['turn'] if turn is None else turn}, shape,
                             f"\\bord0\\1c{tint(color)}\\alpha{veil(at['alpha'] * strength)}" + ('\\blur9' if dy else '') + '\\p1') for at in poses])
        if level == 'name':
            states = []
            for f, at in enumerate(poses):
                half = round(piece['width'] * .46 * out((f - 3) / 12)) if not piece['stands'] else round(piece['width'] * .46)
                states.append(f"{{\\an7\\pos(0,0)\\bord2\\3c{tint(INK)}\\1c{tint(key)}\\alpha{veil(at['alpha'])}\\p1}}" + box(middle - half, CENTER + em * .66, middle + half, CENTER + em * .66 + 6) if half else None)
            script.track(3, 'Thai', piece['from'], states)
        if piece['trick'] == 'strike':
            start, states = struck(piece), []
            for f, at in enumerate(poses):
                right = piece['left'] - 12 + (piece['width'] + 24) * smooth((f - start) / 8)
                states.append(f"{{\\an7\\pos(0,0)\\bord3\\3c{tint(INK)}\\1c{tint(plate)}\\alpha{veil(leaving[f])}\\p1}}" + box(piece['left'] - 12, CENTER + 2, right, CENTER + 13) if f > start else None)
            script.track(5, 'Thai', piece['from'], states)


def box(left, top, right, bottom):
    a, b, c, d = (round(v) for v in (left, top, right, bottom))
    return f'm {a} {b} l {c} {b} l {c} {d} l {a} {d}'


def broken(text):
    """English in one row, or in two where one would need letters that nobody can read, with the largest size at which it fits."""
    wide = lambda rows, em: max(measure(row, em, LATIN) for row in rows)
    words = text.split(' ')
    halves = min(([' '.join(words[:i]), ' '.join(words[i:])] for i in range(1, len(words))), key=lambda rows: wide(rows, ENGLISH_ROW), default=[text])
    return next((rows, em) for rows, sizes in (([text], range(ENGLISH_SIZE, ENGLISH_ROW - 1, -1)), (halves, range(ENGLISH_ROW, 0, -1))) for em in sizes if wide(rows, em) <= WIDTH - 48)


def translate(script, line):
    """The small English line below."""
    rows, em = broken(literal(line['en']))
    step, total = round(em * 1.2), line['until'] - line['from']
    wide, tall = max(measure(row, em, LATIN) for row in rows), 58 if len(rows) == 1 else 2 * step + 8
    alphas = [1 - smooth((f - total + 6) / 6) if line['leaves'] else 1 for f in range(total)]
    script.track(3, 'Latin', line['from'], [put(540, ENGLISH_CENTER, REST, rounded_box(0, 0, round(wide + 44), tall, 16), f'\\1c{tint(NIGHT)}\\alpha{veil(alpha * .7)}\\p1') for alpha in alphas])
    for i, text in enumerate(rows):
        y = ENGLISH_CENTER + (i - (len(rows) - 1) / 2) * step
        script.track(4, 'Latin', line['from'], [put(540, y, REST, text, f'\\fs{sum(face(LATIN, em).getmetrics())}\\1c{tint("#EAF0FF")}\\alpha{veil(alpha)}') for alpha in alphas])


def count(script, plan, timing, key):
    """The number of the story in the corner, when the story itself counts."""
    world, cuts = plan['world'], boundaries(timing)
    told, numbers = world['measure'], []
    near = abs(told['full'] - told['empty']) <= 1
    for i in range(len(plan['scenes'])):
        data = stage.directed(plan, timing, i)
        for n in range(cuts[i], cuts[i + 1]):
            level = stage.level_at(data['levels'], (n - cuts[i]) / FPS)
            value = told['empty'] + (told['full'] - told['empty']) * level
            numbers.append(f'{value:,.1f}' if near else f'{math.floor(value + .5):,}')
    name, unit = literal(told['name']), literal(told['unit'])
    space, widest = 14, max(measure(number, BADGE_SIZE + 6) for number in set(numbers))
    widths = measure(name, BADGE_SIZE - 6, LATIN), widest, measure(unit, BADGE_SIZE - 6, LATIN) if unit else -space
    left, y, whole = 60, 286, sum(widths) + 2 * space + 52
    total = len(numbers)
    script.track(1, 'Latin', 0, [f'{{\\an7\\pos({left},{y - 37})\\1c{tint(NIGHT)}\\alpha{veil(.66)}\\p1}}' + rounded_box(0, 0, round(whole), 74, 30)] * total)
    small = f'\\fs{sum(face(LATIN, BADGE_SIZE - 6).getmetrics())}\\1c{tint("#EAF0FF")}'
    at = left + 26
    script.track(2, 'Latin', 0, [put(at + widths[0] / 2, y, REST, name, small)] * total)
    at += widths[0] + space + widths[1]
    script.track(2, 'Thai', 0, [f'{{\\an6\\pos({at:.1f},{y})\\bord0\\fs{sum(face(THAI, BADGE_SIZE + 6).getmetrics())}\\1c{tint(key)}}}{number}' for number in numbers])
    if unit:
        script.track(2, 'Latin', 0, [put(at + space + widths[2] / 2, y, REST, unit, small)] * total)


def ass(plan, timing, english=True):
    script, ink = Script(), colors(plan['identity'].get('palette') or [])
    for line in lines(plan, timing):
        write(script, line, ink)
        if english and line['en']:
            translate(script, line)
    if plan['world']['measure']['badge']:
        count(script, plan, timing, ink[0])
    style = 'Style: {},{},80,&H00FFFFFF,&H00FFFFFF,&H00120C15,&H00000000,{},0,0,0,100,100,0,0,1,0,0,5,0,0,0,1'
    return f'''[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
ScaledBorderAndShadow: yes
WrapStyle: 2

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
{style.format('Thai', 'Kanit ExtraBold', 0)}
{style.format('Latin', 'Kanit', -1)}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
''' + '\n'.join(script.lines()) + '\n'


def film(creative, timing):
    """What the caption step needs for a story in one world. Any other clip keeps its captions."""
    if not stage.active(creative):
        return {}
    plan = creative['selection']['plan']
    return {'text': ass(plan, timing, (creative.get('settings') or {}).get('english_line') is not False), 'fonts': FONTS, 'again': again(plan, timing)}
