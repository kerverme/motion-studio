"""How the words, the cards and the camera of one scene move.

A scene may carry `motion`: {"enter": a cut (engine/cuts.py), "text": a move, "items": a move, "camera": a camera}. The API chooses the
names from the verb of the scene (api/src/motion-language.ts), so that a climb climbs and a shiver shivers. Without `motion`, or with a
name this engine does not know, everything moves as it always did: words and cards pop, lists slide in and the camera stands still.

A move is a function of the seconds since its cue. It ends in the resting place within about 0.7 seconds; what may still move after that is
small, because the words have to be read."""
import math, random
import numpy as np
from PIL import Image, ImageDraw
from . import core
from .core import W, H, clamp, lerp, eo, eio, eob, comp
from .cuts import CUTS, closer, way

PI2 = 2 * math.pi


# ---------------------------------------------------------------- one picture, moved
def place(dst, im, cx, cy, sx=1.0, sy=1.0, rot=0.0, alpha=1.0):
    """Draw im with its centre at (cx, cy) in one resampling step. Parts of a pixel count, so a slow move does not jump.
    A positive rot turns against the clock, as in core.put."""
    if min(abs(sx), abs(sy)) < .02 or alpha < .02:
        return
    if abs(sx - 1) < .002 and abs(sy - 1) < .002 and abs(rot) < .05 and alpha > .998:
        return comp(dst, im, cx - im.width / 2, cy - im.height / 2)
    r = math.radians(rot)
    c, s = math.cos(r), math.sin(r)
    bw = abs(im.width * sx * c) + abs(im.height * sy * s) + 4
    bh = abs(im.width * sx * s) + abs(im.height * sy * c) + 4
    x0, y0 = max(0, int(cx - bw / 2)), max(0, int(cy - bh / 2))
    x1, y1 = min(dst.width, int(cx + bw / 2) + 1), min(dst.height, int(cy + bh / 2) + 1)
    if x1 <= x0 or y1 <= y0:
        return
    ox, oy = x0 - cx, y0 - cy
    out = im.transform((x1 - x0, y1 - y0), Image.AFFINE,
                       (c / sx, -s / sx, (c * ox - s * oy) / sx + im.width / 2, s / sy, c / sy, (s * ox + c * oy) / sy + im.height / 2), Image.BICUBIC)
    if alpha < .998:
        out.putalpha(out.getchannel('A').point(lambda v: int(v * alpha)))
    dst.alpha_composite(out, (x0, y0))


def squash(x, strength=.13, f=5.0, damp=11.0):
    """The squash after a landing: above 0 = wider and lower."""
    return strength * math.exp(-damp * x) * math.cos(PI2 * f * x) if x >= 0 else 0.0


def _side(i):
    return 1 if i % 2 == 0 else -1


def _heart(x):
    """Two beats of a heart, again and again (0..1)."""
    if x < 0:
        return 0.0
    y = x % .95
    return math.exp(-((y - .08) / .05) ** 2) + .6 * math.exp(-((y - .27) / .06) ** 2)


# Each returns (dx, dy, scale x, scale y, turn, alpha) at x seconds after the cue for picture number i of w * h pixels.
def pop(x, i, w, h):
    s = eob(x / .32)
    return 0, 0, s, s, 0, 1


def slam(x, i, w, h):
    """From in front of the lens onto the wall."""
    u = clamp(x / .15)
    s, q = 2.7 - 1.7 * u * u, squash(x - .15)
    return 0, 0, s * (1 + q), s * (1 - q), 7 * _side(i) * (1 - u), clamp(u * 2)


def drop(x, i, w, h):
    """Falls, bounces twice and is squashed a little by the ground."""
    u = x / .27
    if u < 1:
        return 0, -1000 * (1 - u * u), .95, 1.07, 0, 1
    y, up = x - .27, 0.0
    for start, dur, high in ((0, .19, 56), (.19, .12, 15)):
        if start <= y < start + dur:
            z = (y - start) / dur
            up = high * 4 * z * (1 - z)
    q = squash(y, .15, 4.2, 12)
    return 0, h * q / 2 - up, 1 + q * .7, 1 - q, 0, 1


def rise(x, i, w, h):
    return 0, 130 * (1 - eo(x / .38)), 1, 1, 0, clamp(x / .18)


def climb(x, i, w, h):
    """Two pulls upwards and a slip between them."""
    return 0, way(x, (0, 330), (.2, 130), (.3, 168), (.56, 0)), 1, 1, way(x, (0, -6), (.2, 5), (.3, 5), (.56, 0)), clamp(x / .08)


def slide(x, i, w, h):
    return 700 * (1 - eo(x / .35)), 0, 1, 1, 0, 1


def dash(x, i, w, h):
    """Runs in, stretched by its speed, and has to brake."""
    u = clamp(x / .2)
    left = (1 - u) ** 1.5
    brake = math.sin(math.pi * clamp((x - .2) / .24)) * 40
    return _side(i) * (1250 * left - brake), 0, 1 + .3 * left - .0011 * brake, 1 - .1 * left + .0011 * brake, _side(i) * (-3 * left + .055 * brake), 1


def push(x, i, w, h):
    """Heavy: three shoves with a stop after each."""
    d = way(x, (0, 960), (.15, 560), (.24, 560), (.4, 220), (.49, 220), (.66, 0))
    lean = 2.6 * abs(math.sin(math.pi * clamp(x / .66) * 3)) * (x < .66)
    return _side(i) * d, 0, 1, 1, _side(i) * lean, 1


def swing(x, i, w, h):
    """Hangs from its upper edge and comes to rest."""
    a = 36 * clamp(2.4 * h / max(1, w), .2, 1)
    a = _side(i) * (a * math.exp(-4.2 * x) * math.cos(PI2 * 1.5 * x) + .02 * a * math.sin(2.1 * x) * clamp(x))
    r = math.radians(a)
    return math.sin(r) * h / 2, (math.cos(r) - 1) * h / 2, 1, 1, a, clamp(x / .07)


def flip(x, i, w, h):
    """Turns up around its middle line like a sign."""
    return 0, 0, 1, max(.001, eob(x / .36)), 0, 1


def turn(x, i, w, h):
    """Turns towards us like a playing card."""
    return 0, 0, max(.001, eob(x / .36)), 1, 0, 1


def unfold(x, i, w, h):
    """A line that opens."""
    return 0, 0, eo(x / .2), lerp(.06, 1, eob((x - .15) / .32)), 0, 1


def sink(x, i, w, h):
    """Comes down softly, like something that falls asleep."""
    return 0, -120 * (1 - eio(x / .7)) + 5 * math.sin(1.6 * x + i) * clamp(x - .6), 1, 1, 0, eo(x / .5)


def drift(x, i, w, h):
    """Rises like a balloon and stays in the air."""
    s, air = lerp(.78, 1, eo(x / .55)), clamp(x / .7)
    return 9 * math.sin(1.25 * x + i * 1.7) * air, 150 * (1 - eo(x / .7)) + 8 * math.sin(2.0 * x + i) * air, s, s, 1.3 * math.sin(1.5 * x + i) * air, clamp(x / .3)


def shiver(x, i, w, h):
    a = 13 * math.exp(-2.8 * x) + 1.3
    return math.sin(x * 61 + i) * a, math.sin(x * 47 + 1) * a * .35, 1, 1, math.sin(x * 53) * a * .1 * clamp(500 / max(1, w), .3, 1), clamp(x / .1)


def spin(x, i, w, h):
    """Whirls in and stays a little dizzy."""
    u = eo(x / .5)
    return 0, 0, max(.001, u), max(.001, u), _side(i) * ((1 - u) * 300 + 2.2 * math.sin(2.3 * x) * clamp(x - .4)), 1


def grow(x, i, w, h):
    """Grows out of the ground."""
    s = 1 - .9 * math.exp(-6 * x) * math.cos(9 * x)
    return 0, (1 - s) * h / 2, lerp(.6, 1, clamp(s)) + max(0, s - 1) * .5, max(.001, s), 0, clamp(x / .06)


def beat(x, i, w, h):
    s = eob(x / .3) * (1 + .065 * _heart(x - .36))
    return 0, 0, s, s, 0, 1


def deal(x, i, w, h):
    """Dealt onto the table; no two cards lie exactly straight."""
    u = eo(x / .36)
    return 640 * (1 - u) * _side(i), 980 * (1 - u), 1, 1, ((i * 7) % 5 - 2) * .7 - 56 * (1 - u) * _side(i), 1


def zoom(x, i, w, h):
    s = 1 + .8 * (1 - eo(x / .32))
    return 0, 0, s, s, 0, clamp(x / .16)


def melt(x, i, w, h):
    """Runs down from its upper edge."""
    s = 1 - math.exp(-6.2 * x) * math.cos(10.5 * x)
    return 0, (s - 1) * h / 2, 1 + (1 - clamp(s)) * .08, max(.001, s), 0, 1


# ---------------------------------------------------------------- one picture, changed
def _tint(im, colour):
    out = Image.new('RGBA', im.size, colour + (0,))
    out.putalpha(im.getchannel('A'))
    return out


def _rows(im, amount, wave, phase):
    """The rows of a picture moved sideways along a wave, with room at both sides."""
    pad = int(abs(amount)) + 2
    a = np.zeros((im.height, im.width + 2 * pad, 4), np.uint8)
    src = np.asarray(im)
    for y in range(0, im.height, 3):
        d = pad + int(round(math.sin(y / wave + phase) * amount))
        a[y:y + 3, d:d + im.width] = src[y:y + 3]
    return Image.fromarray(a, 'RGBA')


def _swim(dst, im, cx, cy, x, i, rot):
    amount = 34 * math.exp(-3.6 * x) + 2.6
    im = _rows(im, amount, 26, x * 6)
    place(dst, im, cx, cy + 46 * (1 - eo(x / .5)) + 4 * math.sin(2.4 * x + i), 1, 1, rot, clamp(x / .25))


def _shimmer(dst, im, cx, cy, x, i, rot):
    """Hot air: glowing at first, then only the heat above the road."""
    hot = clamp(1 - x / .55)
    im = _rows(im, 13 * hot + 1.6, 11, -x * 13)
    place(dst, im, cx, cy + 90 * (1 - eo(x / .4)), 1, 1 + .1 * hot, rot, clamp(x / .12))
    if hot > .03:
        place(dst, _tint(im, (255, 150, 40)), cx, cy + 90 * (1 - eo(x / .4)), 1, 1 + .1 * hot, rot, hot * .85)


def _glitch(dst, im, cx, cy, x, i, rot):
    f = max(clamp(1 - x / .42), .55 if x > .5 and (x + i * .37) % 2.1 < .1 else 0)
    if f <= .02:
        return place(dst, im, cx, cy, 1, 1, rot)
    n = random.Random(int(x * 15) * 13 + i)
    if x < .12 and int(x * 30) % 2:
        return
    d = 16 * f
    place(dst, _tint(im, (0, 240, 255)), cx - d, cy, 1, 1, rot, .8)
    place(dst, _tint(im, (255, 30, 90)), cx + d, cy, 1, 1, rot, .8)
    cut = im.copy()
    for _ in range(4):
        y = n.randrange(0, max(1, im.height - 8))
        row = im.crop((0, y, im.width, min(im.height, y + n.randrange(8, max(9, im.height // 4 + 9)))))
        cut.paste((0, 0, 0, 0), (0, y, im.width, y + row.height))
        cut.paste(row, (int(n.uniform(-90, 90) * f), y))
    place(dst, cut, cx, cy, 1, 1, rot)


def _halves(dst, im, cx, cy, x, i, rot):
    """The upper and the lower half come from both sides and close with a bump."""
    u = clamp(x / .3)
    d = 1080 * (1 - u) ** 2 * (1 - .15 * u)
    if d < 1:
        q = squash(x - .3, .07, 5, 12)
        return place(dst, im, cx, cy, 1 + q, 1 - q, rot)
    half = im.height // 2
    for box, side in (((0, 0, im.width, half), 1), ((0, half, im.width, im.height), -1)):
        part = Image.new('RGBA', im.size, (0, 0, 0, 0))
        part.paste(im.crop(box), box[:2])
        place(dst, part, cx + d * side, cy, 1, 1, rot)


# ---------------------------------------------------------------- word by word
def _each(dst, block, cx, cy, turned, at):
    """Every word at its own place in a block that stands `turned` degrees askew: first all outlines, then all fills, so no outline
    covers the word before it. at(k, n) -> (dx, dy, scale x, scale y, turn, alpha, shown part of the height from above) or None."""
    n = len(block['words'])
    c, s = math.cos(math.radians(turned)), math.sin(math.radians(turned))
    todo = [(word, at(k, n)) for k, word in enumerate(block['words'])]
    for layer in ('back', 'front'):
        for word, m in todo:
            if m is None or (layer == 'back' and word['back'] is None):
                continue
            dx, dy, sx, sy, rot, alpha, part = m
            im, (x, y) = word[layer], word[layer + '_at']
            if part < 1:
                # Same line for both layers: what is not up yet is hidden behind the edge under the word.
                hide = word['y1'] - (1 - part) * (word['y1'] - word['y0'])
                keep = int(hide - (y - im.height / 2))
                if keep < 2:
                    continue
                if keep < im.height:
                    im = im.crop((0, 0, im.width, keep))
                    y = y - (word[layer].height - keep) / 2
            x, y = x + dx, y + dy
            place(dst, im, cx + x * c + y * s, cy - x * s + y * c, sx, sy, rot + turned, alpha)


def _step(n, one=.07, all_=.42):
    """Seconds between two words: a long line does not take longer than a short one."""
    return min(one, all_ / max(1, n))


def _reveal(dst, block, cx, cy, x, turned):
    def at(k, n):
        u = eo((x - k * _step(n)) / .3)
        word = block['words'][k]
        return (0, (1 - u) * (word['y1'] - word['y0']), 1, 1, 0, 1, u) if u > 0 else None
    _each(dst, block, cx, cy, turned, at)


def _smash(dst, block, cx, cy, x, turned):
    """One word after the other hits the wall, and the words that are there already feel it."""
    def at(k, n):
        y = x - k * _step(n, .09, .45)
        if y < 0:
            return None
        u = clamp(y / .1)
        s, q = 2.4 - 1.4 * u * u, squash(y - .1, .16)
        late = sum(squash(x - j * _step(n, .09, .45) - .1, 9, 9, 16) for j in range(k + 1, n))
        return 0, late, s * (1 + q), s * (1 - q), 9 * _side(k) * (1 - u), clamp(u * 2), 1
    _each(dst, block, cx, cy, turned, at)


def _gather(dst, block, cx, cy, x, turned):
    def at(k, n):
        r = random.Random(k * 17 + n)
        u = eob(clamp((x - k * _step(n, .04, .2)) / .42))
        a = r.uniform(0, PI2)
        return math.cos(a) * 760 * (1 - u), math.sin(a) * 620 * (1 - u), 1, 1, r.uniform(-160, 160) * (1 - u), clamp(x * 5 - k * .2), 1
    _each(dst, block, cx, cy, turned, at)


def _burst(dst, block, cx, cy, x, turned):
    """All words shoot out of the middle."""
    def at(k, n):
        word, u = block['words'][k], eob(clamp(x / .34))
        px, py = word['front_at']
        return -px * (1 - u), -py * (1 - u), max(.001, u), max(.001, u), (1 - u) * 40 * _side(k), 1, 1
    _each(dst, block, cx, cy, turned, at)


def _wave(dst, block, cx, cy, x, turned):
    """A wave carries the words in and keeps moving a little."""
    def at(k, n):
        y = x - k * _step(n)
        if y < 0:
            return None
        big = math.exp(-4.2 * y)
        return 0, 90 * big * math.cos(8.5 * y) + 5 * math.sin(2.6 * x - k * .8) * clamp(y), 1, 1, 8 * big * math.sin(8.5 * y), clamp(y / .1), 1
    _each(dst, block, cx, cy, turned, at)


def _flaps(dst, block, cx, cy, x, turned):
    """Word after word turns over, as on a departure board."""
    def at(k, n):
        y = x - k * _step(n, .08, .4)
        return (0, 0, 1, max(.001, abs(math.cos(math.pi * 1.5 * clamp(y / .26) + math.pi / 2))) if y < .26 else 1, 0, 1, 1) if y > 0 else None
    _each(dst, block, cx, cy, turned, at)


def _walk(dst, block, cx, cy, x, turned):
    """The words walk in one behind the other, the first one in front."""
    def at(k, n):
        y = x - k * _step(n)
        u = eo(y / .42)
        return (680 * (1 - u), -26 * abs(math.sin(u * math.pi * 3)) * (1 - u), 1, 1, 7 * math.sin(u * math.pi * 6) * (1 - u), clamp(y / .1), 1) if y > 0 else None
    _each(dst, block, cx, cy, turned, at)


def _type(dst, block, cx, cy, x, turned):
    """Typed letter by letter, with a cursor; a typed line always stands straight."""
    letters = sum(len(line['stops']) for line in block['lines'])
    left = int(letters * clamp(x / min(.62, letters / 26))) if x < .62 else letters
    for line in block['lines']:
        n = min(left, len(line['stops']))
        left -= n
        whole = n == len(line['stops'])
        right = line['im'].width if whole else (line['stops'][n - 1] if n else 0)
        px, py = cx + line['x'] - line['im'].width / 2, cy + line['y'] - line['im'].height / 2
        if n:
            comp(dst, line['im'].crop((0, 0, int(right), line['im'].height)), px, py)
        if left <= 0 and x < 2.4:
            if (not whole or line is block['lines'][-1]) and (x < .62 or int(x * 3.2) % 2 == 0):
                edge = px + right + (2 if whole else 6)
                ImageDraw.Draw(dst, 'RGBA').rectangle((edge, py + line['im'].height * .2, edge + 9, py + line['im'].height * .84), fill=block['fill'] + (255,))
            if not whole or n == 0:
                break


SHAPES = {'pop': pop, 'slam': slam, 'drop': drop, 'rise': rise, 'climb': climb, 'slide': slide, 'dash': dash, 'push': push, 'swing': swing, 'flip': flip,
          'turn': turn, 'unfold': unfold, 'sink': sink, 'drift': drift, 'shiver': shiver, 'spin': spin, 'grow': grow, 'beat': beat, 'deal': deal, 'zoom': zoom, 'melt': melt}
EFFECTS = {'swim': _swim, 'shimmer': _shimmer, 'glitch': _glitch, 'halves': _halves}
# Moves of single words, with what a card does when it gets the same name.
WORDS = {'reveal': (_reveal, 'rise'), 'smash': (_smash, 'slam'), 'gather': (_gather, 'zoom'), 'burst': (_burst, 'pop'), 'wave': (_wave, 'drift'), 'flaps': (_flaps, 'flip'),
         'walk': (_walk, 'slide'), 'type': (_type, 'unfold')}
MOVES = tuple(SHAPES) + tuple(EFFECTS) + tuple(WORDS)
WORDS_REST = {'wave'}           # word moves that never stand quite still


def show(dst, im, cx, cy, x, name, i=0, rot=0.0, block=None):
    """Picture number i, x seconds after its cue. `block` gives the words of a text picture when they are needed."""
    if x < 0:
        return
    if name in WORDS:
        fn, card = WORDS[name]
        words = block() if block else None
        if not words:
            name = card
        elif x < 1.0 or name in WORDS_REST or (name == 'type' and x < 2.4):
            return fn(dst, words, cx, cy, x, rot)
        else:
            return place(dst, im, cx, cy, 1, 1, rot)
    if name in EFFECTS:
        return EFFECTS[name](dst, im, cx, cy, x, i, rot)
    dx, dy, sx, sy, a, alpha = SHAPES.get(name, pop)(x, i, im.width, im.height)
    place(dst, im, cx + dx, cy + dy, sx, sy, rot + a, alpha)


# ---------------------------------------------------------------- what the layouts take from the move of the words
LOUD = {'pop', 'slam', 'smash', 'burst', 'dash', 'spin', 'deal', 'gather', 'zoom'}       # big words stand a little askew
CHEER = {'pop', 'burst', 'grow', 'beat', 'wave', 'walk'}                                  # hearts float behind a goodbye with these
_STAY = set(SHAPES) - {'slide', 'dash', 'push', 'drop', 'deal'} | set(EFFECTS) - {'halves'}


def inside(name):
    """The same move for a card that must not leave its frame (a message on the telephone)."""
    name = WORDS[name][1] if name in WORDS else name
    return name if name in _STAY else 'rise'


def _steps(u):
    return way(clamp(u), (0, 0), (.26, .38), (.38, .38), (.62, .74), (.74, .74), (1, 1))


def counting(name):
    """(how a number comes to its value, seconds): a function of the share of time, 'roll' or 'letters'."""
    if name in ('flaps', 'flip', 'turn', 'spin'):
        return 'roll', 1.5
    if name in ('type', 'glitch', 'gather'):
        return 'letters', 1.1
    if name in ('slam', 'smash', 'drop', 'zoom', 'halves', 'burst'):
        return (lambda u: 1), .12
    if name in ('climb', 'push', 'walk', 'grow'):
        return _steps, 1.7
    if name in ('sink', 'melt', 'drift', 'swim'):
        return (lambda u: eio(u)), 2.2
    return (lambda u: eo(u)), 1.6


def filling(name, x):
    """How far a bar is filled x seconds after its cue (1 = its value); heavy things need several pulls, light ones swing."""
    if x <= 0:
        return 0.0
    if name in ('climb', 'push', 'walk', 'deal'):
        return _steps(x / 1.3)
    if name in ('slam', 'smash', 'drop', 'burst', 'zoom', 'halves', 'pop', 'beat', 'grow', 'swing', 'spin'):
        return max(0.0, 1 - math.exp(-6.5 * x) * math.cos(12 * x))
    if name in ('sink', 'melt', 'drift', 'swim', 'wave', 'rise', 'reveal'):
        return eio(x / 1.3)
    return eo(x / .9)


def column(name):
    """What a bar of a comparison is made of when its scene moves like this."""
    if name in ('climb', 'push', 'walk', 'deal', 'flaps', 'type', 'halves'):
        return 'blocks'
    if name in ('slam', 'smash', 'drop', 'burst', 'zoom', 'dash'):
        return 'whole'
    if name in ('swim', 'melt', 'wave', 'sink', 'drift', 'shimmer'):
        return 'glass'
    return 'bar'


def air(d, t, name):
    """What is in the air behind big words. Faint: the picture of the scene stays visible."""
    r = random.Random(8)
    white = (255, 255, 255)
    if name in ('type', 'swing', 'unfold', 'deal'):
        return
    if name in ('dash', 'walk', 'slide', 'push', 'halves'):
        for i in range(22):
            y, long, speed = r.uniform(60, 1500), r.uniform(120, 460), r.uniform(1500, 3000)
            x = W + 200 - (t * speed + r.uniform(0, 1800)) % (W + 800)
            d.line((x, y, x + long, y), fill=white + (int(r.uniform(30, 90)),), width=int(r.uniform(4, 9)))
    elif name in ('climb', 'rise', 'reveal', 'grow', 'drop', 'melt', 'smash'):
        down = name in ('drop', 'melt', 'smash')
        for i in range(20):
            x, long, speed = r.uniform(30, W - 30), r.uniform(90, 330), r.uniform(700, 1700)
            y = (t * speed + r.uniform(0, 2400)) % (H + 700) - 400
            y = y if down else H - y
            d.line((x, y, x, y + long), fill=white + (int(r.uniform(26, 76)),), width=int(r.uniform(4, 8)))
    elif name in ('shiver', 'swim', 'wave', 'drift', 'shimmer', 'sink', 'beat'):
        rising = name not in ('shiver', 'sink')
        for i in range(34):
            size, speed = r.uniform(5, 17), r.uniform(60, 190) * (2.2 if name == 'shimmer' else 1)
            y = (t * speed + r.uniform(0, 2000)) % (H + 80) - 40
            y = H - y if rising else y
            x = r.uniform(0, W) + math.sin(t * r.uniform(.7, 1.8) + i) * 34
            box = (x - size, y - size, x + size, y + size)
            if name in ('swim', 'wave', 'drift'):
                d.ellipse(box, outline=white + (90,), width=4)
            elif name == 'beat':
                core.heart(d, x, y, size * 1.6, (255, 95, 130, 90))
            elif name == 'shimmer':
                d.ellipse((x - size * .5, y - size * .5, x + size * .5, y + size * .5), fill=(255, 190, 70, int(90 + 80 * math.sin(t * 9 + i))))
            elif name == 'sink':
                s = size * (.6 + .4 * math.sin(t * 2 + i))
                d.polygon([(x, y - s), (x + s * .28, y - s * .28), (x + s, y), (x + s * .28, y + s * .28), (x, y + s), (x - s * .28, y + s * .28), (x - s, y), (x - s * .28, y - s * .28)], fill=(255, 250, 210, 120))
            else:
                d.ellipse(box, fill=white + (110,))
    elif name == 'glitch':
        for y in range(int(t * 90) % 14, H, 14):
            d.line((0, y, W, y), fill=(120, 255, 235, 22), width=4)
    else:
        core.rays(d, 540, 900, t if name != 'spin' else t * 3, white + (22,))


# ---------------------------------------------------------------- the word that is being spoken (subtitles)
def spoken(name, x):
    """(dx, dy, scale, turn) of the spoken word, x seconds after it began. Small: the line around it stands still."""
    up = -8 * eo(x / .08)
    if name in ('slam', 'smash', 'burst', 'zoom'):
        return 0, up, 1 + .34 * (1 - eo(x / .16)), 0
    if name in ('shiver', 'glitch'):
        a = 5 * math.exp(-3 * x) + 1
        return math.sin(x * 61) * a, up + math.sin(x * 47) * a * .4, 1, 0
    if name in ('drop', 'deal', 'gather'):
        return 0, up - 34 * (1 - eob(x / .2)), 1, 0
    if name in ('climb', 'rise', 'reveal', 'grow'):
        return 0, up + 26 * (1 - eob(x / .22)), 1, 0
    if name in ('dash', 'push', 'walk', 'slide', 'halves'):
        return -26 * (1 - eo(x / .16)), up, 1, 0
    if name in ('swing', 'spin', 'swim', 'wave'):
        return 0, up, 1, 7 * math.exp(-5 * x) * math.cos(15 * x)
    if name in ('beat', 'turn', 'flip', 'flaps', 'unfold'):
        return 0, up, 1 + .15 * math.sin(math.pi * clamp(x / .24)), 0
    if name in ('sink', 'drift', 'melt', 'shimmer'):
        return 0, -5 * math.sin(math.pi * clamp(x / .5)), 1, 0
    return 0, up, 1, 0


# ---------------------------------------------------------------- the camera on the picture (not on the words)
def _wander(t, k):
    return math.sin(t * 1.9 + k) * .55 + math.sin(t * 3.1 + 2 * k) * .3 + math.sin(t * 5.3 + 3 * k) * .15


# Each returns (zoom, centre x, centre y, turn) at t seconds of a scene that lasts `whole` seconds. The zoom is never below 1.
CAMERAS = {
    'still': lambda t, whole: (1, 540, 900, 0),
    'push': lambda t, whole: (1 + .075 * eio(t / whole), 540, 860, 0),
    'pull': lambda t, whole: (1.08 - .075 * eio(t / whole), 540, 860, 0),
    'left': lambda t, whole: (1.07, lerp(1080, 0, eio(t / whole)), 960, 0),
    'right': lambda t, whole: (1.07, lerp(0, 1080, eio(t / whole)), 960, 0),
    'up': lambda t, whole: (1.07, 540, lerp(1920, 0, eio(t / whole)), 0),
    'down': lambda t, whole: (1.07, 540, lerp(0, 1920, eio(t / whole)), 0),
    'hand': lambda t, whole: (1.04, 540 + 420 * _wander(t, 0), 960 + 560 * _wander(t, 1.7), .45 * _wander(t, 4)),
    'drift': lambda t, whole: (1.05, 540 + 480 * math.sin(.62 * t), 960 + 700 * math.sin(.41 * t + 1), 0),
    'sway': lambda t, whole: (1.06, 540, 960, 1.7 * math.sin(1.7 * t)),
    'breathe': lambda t, whole: (1.03 - .028 * math.cos(1.5 * t), 540, 900, 0),
    'crash': lambda t, whole: (1 + .085 * (1 - math.exp(-9 * max(0, t - .7)) * math.cos(11 * max(0, t - .7))) * (t > .7), 540, 800, 0),
    'shake': lambda t, whole: (1.05, 540 + 5200 * math.exp(-3.4 * t) * math.sin(t * 57) * .16, 960 + 5200 * math.exp(-3.4 * t) * math.sin(t * 43) * .2, 1.6 * math.exp(-3.4 * t) * math.sin(t * 49)),
}


def film(name, layers, t, whole):
    """Move the camera over the finished picture layers, in place."""
    zoom, cx, cy, rot = CAMERAS[name](max(0.0, t), max(.5, whole))
    if zoom <= 1.0005 and not rot:
        return
    for im in layers:
        if im is not None:
            im.paste(closer(im, zoom, cx, cy, rot, Image.BICUBIC))


# ---------------------------------------------------------------- what a scene asks for
KNOWN = {'enter': set(CUTS), 'text': set(MOVES), 'items': set(MOVES), 'camera': set(CAMERAS)}


def of(sp):
    """The movements of a scene that this engine can draw; nothing for scenes from before there were any."""
    asked = sp.get('motion')
    if not isinstance(asked, dict):
        return {}
    return {part: asked[part] for part, names in KNOWN.items() if isinstance(asked.get(part), str) and asked[part] in names}


class Scenes(dict):
    """SCENES of an episode, with the movements of each scene beside its painter."""
    def __init__(self, *a):
        super().__init__(*a)
        self.motion = {}


def enter(scenes, sid):
    """(name of the cut into this scene, its seconds)"""
    name = getattr(scenes, 'motion', {}).get(sid, {}).get('enter', 'iris')
    return name, CUTS[name][0]
