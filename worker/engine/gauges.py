"""Gauges that behave like things: liquid sloshes, cells go out one after the other, hearts break, a needle swings past its mark.

c.meter(kind, x, y, w, h, value, …) draws one with its centre at (x, y). `value` is a level from 0 to 1, or a list of (second, level): from
that second of the scene on, the gauge goes to that level. Only the list shows a reaction, because only then the gauge knows what it was.
`bad` is the end of the scale that is bad news: 'low' for strength or money, 'high' for risk, heat or debt. There the gauge is red and beats.
Every kind fits a lying and a standing box; what has a direction fills along the longer side, from the left or from the ground up."""
import math

INK = (30, 22, 50)
WHITE = (255, 255, 255)
GREEN, AMBER, RED = (72, 200, 118), (255, 188, 56), (240, 70, 84)
WARN = .25


def _clamp(x, a=0.0, b=1.0):
    return max(a, min(b, x))


def _blend(a, b, x):
    return tuple(int(a[i] + (b[i] - a[i]) * _clamp(x)) for i in range(3))


def _out(x):
    return 1 - (1 - _clamp(x)) ** 3


class Level:
    """now = the level on its way to goal, before = where it came from, was = the light trace of what has just been lost,
    jolt = how hard the last change was (it dies away), since = the seconds since then."""

    def __init__(self, value, t, bad='low'):
        self.t, self.jolt, self.since, self.bad = t, 0.0, 99.0, 'high' if bad == 'high' else 'low'
        keys = [(0.0, value)] if isinstance(value, (int, float)) else sorted((float(k[0]), k[1]) for k in list(value)[:12])
        keys = [(s, _clamp(float(v))) for s, v in keys] or [(0.0, 0.0)]
        done = [k for k in keys if k[0] <= t] or keys[:1]
        self.now = self.was = self.goal = self.before = done[0][1]
        for (_, _), (start, goal), end in zip(done, done[1:], [k[0] for k in done[2:]] + [t]):
            self.before, self.goal, x = self.now, goal, end - start
            change = goal - self.before
            lost = change < 0
            self.now = _clamp(self.before + change * (1 - math.exp(-(9 if lost else 5.5) * x) * math.cos((10 if lost else 9) * x)))
            self.was = max(self.now, goal - change * (1 - _out((x - .35) / .5))) if lost else self.now
            self.jolt, self.since = abs(change) * math.exp(-3.2 * x), x
        self.lost, self.gained = self.goal < self.before - .001, self.goal > self.before + .001
        self.worse = self.gained if self.bad == 'high' else self.lost

    def good(self, level):
        """0 = the bad end of the scale, 1 = the other one"""
        return 1 - level if self.bad == 'high' else level


def _count(level, n):
    """How many of n whole things a level is; the last one goes only at zero."""
    return 0 if level <= .01 else max(1, int(level * n + .5))


def _colour(color, good):
    if good <= WARN:
        return RED
    if color is not None:
        return color
    return _blend(AMBER, GREEN, (good - .4) / .25) if good > .4 else _blend(RED, AMBER, (good - WARN) / (.4 - WARN))


def _alarm(L):
    """0..1, beating while the level is at the bad end."""
    return .5 + .5 * math.sin(L.t * 9) if L.good(L.goal) <= WARN and L.since > .3 else 0.0


def _bar(c, w, h, L, col):
    c.rect(-w / 2, -h / 2, w, h, INK, h / 2)
    p = h * .13
    iw, ih = w - 2 * p, h - 2 * p
    if L.was > L.now + .004:
        c.rect(-w / 2 + p, -h / 2 + p, max(ih, iw * L.was), ih, (255, 244, 214), ih / 2)
    if L.now > .004:
        fw = max(ih, iw * L.now)
        c.rect(-w / 2 + p, -h / 2 + p, fw, ih, col, ih / 2)
        c.rect(-w / 2 + p + ih * .3, -h / 2 + p + ih * .14, max(1, fw - ih * .6), ih * .24, WHITE, ih * .12, alpha=.42)
        c.rect(-w / 2 + p + ih * .3, h / 2 - p - ih * .24, max(1, fw - ih * .6), ih * .16, INK, ih * .08, alpha=.16)
    for k in (1, 2, 3):
        c.line(-w / 2 + p + iw * k / 4, -h / 2 + p, -w / 2 + p + iw * k / 4, -h / 2 + p + ih * .34, INK, 4, .45)


def _stamina(c, w, h, L, col):
    """Slanted cells, as in a fighting game: a lost one flashes white before it goes out."""
    n, gap, lean = 10, w * .012, h * .45
    cw = (w - lean - gap * (n - 1)) / n
    c.poly([(-w / 2 + lean - 10, -h / 2 - 9), (w / 2 + 14, -h / 2 - 9), (w / 2 - lean + 8, h / 2 + 9), (-w / 2 - 16, h / 2 + 9)], INK)
    for k in range(n):
        x = -w / 2 + k * (cw + gap)
        cell = lambda part: [(x + lean, -h / 2), (x + lean + cw * part, -h / 2), (x + cw * part, h / 2), (x, h / 2)]
        c.poly(cell(1), (74, 62, 100))
        full, was = _clamp(L.now * n - k), _clamp(L.was * n - k)
        if was > full + .02:
            c.poly(cell(was), WHITE if int(L.t * 16) % 2 else (255, 214, 120))
        if full > .02:
            c.poly(cell(full), col)
            c.poly([(x + lean, -h / 2), (x + lean + cw * full, -h / 2), (x + lean * .6 + cw * full, -h / 2 + h * .4), (x + lean * .6, -h / 2 + h * .4)], WHITE, .3)


def _tube(c, w, h, L, col):
    """A glass tube with liquid: it sloshes after every change and bubbles."""
    p, r = max(7, w * .08), w / 2
    c.rect(-w / 2, -h / 2, w, h, (225, 240, 250), r, alpha=.5, outline=INK, ow=9)
    iw, ih = w - 2 * p, h - 2 * p
    x0, bottom, ir = -iw / 2, ih / 2, iw / 2
    top = bottom - ih * L.now
    if L.was > L.now + .01:
        c.rect(x0, bottom - ih * L.was, iw, ih * (L.was - L.now), (255, 244, 214), 8, alpha=.75)
    if L.now > .02:
        wild = 3 + 60 * L.jolt
        tilt = math.sin(L.t * 9) * 46 * L.jolt
        wave = [(x0 + iw * k / 14, top + math.sin(k * .8 + L.t * 5) * min(wild, 16) * .6 + tilt * (k / 7 - 1)) for k in range(15)]

        def edge(x):        # the round bottom of the tube
            y = bottom - ir
            return y + math.sqrt(max(0.0, ir * ir - x * x))
        body = [(x, min(y, edge(x))) for x, y in wave] + [(iw / 2 - iw * k / 14, max(top, edge(iw / 2 - iw * k / 14))) for k in range(15)]
        c.poly(body, col)
        c.path([(x, min(y, edge(x))) for x, y in wave], _blend(col, WHITE, .55), 7)
        for k in range(6):
            q = (L.t * (.28 + .07 * k) + k * .37) % 1
            y = bottom - ir * .5 - q * ih
            if y > top + 14:
                c.circle(math.sin(L.t * 2 + k * 2) * iw * .24, y, 4 + k % 3 * 3, WHITE, .5)
    c.rect(-iw / 2 + iw * .1, -ih / 2 + ir * .5, iw * .13, max(4, ih - ir * 1.2), WHITE, iw * .06, alpha=.5)
    for k in range(1, 5):
        c.line(w / 2 - p - iw * .24, ih / 2 - ih * k / 5, w / 2 - p, ih / 2 - ih * k / 5, INK, 5, .6)
    c.rect(-w / 2 - 10, -h / 2 - 20, w + 20, 34, INK, 12)


def _battery(c, w, h, L, col):
    """Cells that go out one by one; the last one blinks. A flash of lightning while it charges."""
    lying = w >= h
    a, b = (w, h) if lying else (h, w)
    if not lying:
        c.push(); c.rotate(-90)
    c.rect(a / 2 - 4, -b * .2, b * .16, b * .4, INK, 8)
    c.rect(-a / 2, -b / 2, a, b, (246, 248, 252), b * .2, outline=INK, ow=max(7, b * .07))
    n = max(3, min(6, round(a / b * 2)))
    p = b * .15
    cw = (a - 2 * p - p * .5 * (n - 1)) / n
    for k in range(n):
        x = -a / 2 + p + k * (cw + p * .5)
        full, was = _clamp(L.now * n - k), _clamp(L.was * n - k)
        if was > full + .02:
            c.rect(x, -b / 2 + p, cw * was, b - 2 * p, (255, 214, 120), 8, alpha=.85 if int(L.t * 14) % 2 else .3)
        if full > .03:
            blink = L.good(L.now) <= WARN and int(L.t * 4) % 2 == 0
            c.rect(x, -b / 2 + p, cw * full, b - 2 * p, col, 8, alpha=.35 if blink else 1)
            c.rect(x, -b / 2 + p, cw * full, (b - 2 * p) * .32, WHITE, 8, alpha=.32)
    if not lying:
        c.pop()
    if L.gained and L.since < 1.4:
        s = min(w, h) * .012 * (1 + .1 * math.sin(L.t * 20))
        c.poly([(x * s, y * s) for x, y in ((6, -46), (-26, 8), (-4, 8), (-10, 46), (26, -10), (3, -10))], (255, 226, 70), outline=INK, ow=6)


_CRACK = ((.12, .66), (-.1, .34), (.13, .02))         # from the tip up to the notch


def _heart_at(c, x, y, r, col, half=0, turn=0.0, alpha=1.0):
    """A heart, or its left (-1) or right (1) half with the broken edge."""
    around = {0: range(0, 360, 10), 1: range(0, 181, 10), -1: range(180, 361, 10)}[half]
    pts = [(r * 1.05 * math.sin(math.radians(a)) ** 3, -r / 16.5 * (13 * math.cos(math.radians(a)) - 5 * math.cos(math.radians(2 * a)) - 2 * math.cos(math.radians(3 * a)) - math.cos(math.radians(4 * a))))
           for a in around] + [(px * r, py * r) for px, py in (_CRACK[::half] if half else ())]
    c.push(); c.move(x, y); c.rotate(turn)
    c.poly(pts, col, alpha, outline=INK, ow=max(4, r * .11))
    c.pop()


def _hearts(c, w, h, L, col):
    long, short = max(w, h), min(w, h)
    n = max(3, min(8, round(long / short)))
    left, before, r = _count(L.goal, n), _count(L.before, n), min(short * .43, long / n * .46)
    for k in range(n):
        along = long * ((k + .5) / n - .5)
        x, y = (along, 0) if w >= h else (0, -along)
        _heart_at(c, x, y, r, (92, 80, 118))
        if k < left:
            new = _clamp(L.since * 5 - (k - before) * .6) if L.gained and k >= before else 1
            beat = max(.13 * _alarm(L), .035 * math.sin(L.t * 4)) * (k == left - 1)
            if new > .05:
                _heart_at(c, x, y, r * (new * (1 + .5 * (1 - new)) + beat), col if L.own else RED)
                c.ellipse(x - r * .4, y - r * .38, r * .2, r * .13, WHITE, -30, .75 * new)
        elif k < before and L.lost and L.since < .9:
            q = L.since
            for side in (-1, 1):
                _heart_at(c, x + side * 70 * q, y - 120 * q + 520 * q * q, r, col if L.own else RED, side, side * 90 * q, _clamp(1.7 - 1.9 * q))


def _ring(c, w, h, L, col):
    r = min(w, h) / 2
    b = r * .24
    c.arc(0, 0, r - b / 2, 0, 360, INK, b + 14)
    c.arc(0, 0, r - b / 2, 0, 360, (84, 72, 110), b)
    if L.was > L.now + .006:
        c.arc(0, 0, r - b / 2, -90 + 360 * L.now, -90 + 360 * L.was, (255, 244, 214), b)
    if L.now > .006:
        c.arc(0, 0, r - b / 2, -90, -90 + 360 * L.now, col, b)
        a = math.radians(-90 + 360 * L.now)
        c.circle(math.cos(a) * (r - b / 2), math.sin(a) * (r - b / 2), b * .5, _blend(col, WHITE, .5))
    c.text(0, 0, f'{round(L.now * 100)}%', r * .5, WHITE, 7)


def _dial(c, w, h, L, col):
    """A dial whose needle swings past its mark and trembles."""
    r = min(w / 2, h * .92)
    y0 = h / 2 - r * .06
    c.path([(math.cos(math.radians(180 + 6 * k)) * r * .84, y0 + math.sin(math.radians(180 + 6 * k)) * r * .84) for k in range(31)], INK, r * .32 + 16)
    for k, zone in enumerate((RED, AMBER, GREEN) if L.bad == 'low' else (GREEN, AMBER, RED)):
        c.arc(0, y0, r * .84, 180 + 60 * k + 1, 240 + 60 * k - 1, zone, r * .28)
    for k in range(11):
        a = math.radians(180 + 18 * k)
        c.line(math.cos(a) * r * .72, y0 + math.sin(a) * r * .72, math.cos(a) * r * (.8 if k % 5 else .9), y0 + math.sin(a) * r * (.8 if k % 5 else .9), INK, 5, .55)
    a = 180 + 180 * L.now + math.sin(L.t * 31) * (1.1 + 5 * L.jolt)
    k, s = math.cos(math.radians(a)), math.sin(math.radians(a))
    c.poly([(k * r * .8, y0 + s * r * .8), (-s * r * .07, y0 + k * r * .07), (-k * r * .16, y0 - s * r * .16), (s * r * .07, y0 - k * r * .07)], WHITE, outline=INK, ow=7)
    c.circle(0, y0, r * .11, INK)
    c.circle(0, y0, r * .05, WHITE)


def _thermo(c, w, h, L, col):
    """Blue when it is cold, red when it is hot; the column climbs and shrinks."""
    r = w / 2
    stem, y1 = r * .52, h / 2 - r
    col = col if L.own else _blend((70, 150, 255), (255, 70, 60), L.now)
    c.rect(-stem - 9, -h / 2 - 9, 2 * stem + 18, h - r + 9, INK, stem + 9)
    c.circle(0, y1, r + 9, INK)
    c.rect(-stem, -h / 2, 2 * stem, h - r, (240, 246, 252), stem)
    c.circle(0, y1, r, (240, 246, 252))
    c.circle(0, y1, r * .74 * (1 + .05 * L.jolt * math.sin(L.t * 24)), col)
    top = y1 - r * .5 - (h - 2.2 * r) * L.now
    c.rect(-stem * .5, top, stem, y1 - top, col, stem * .5)
    c.circle(-r * .28, y1 - r * .26, r * .17, WHITE, .7)
    for k in range(9):
        y = y1 - r * .5 - (h - 2.2 * r) * k / 8
        c.line(stem + 16, y, stem + (46 if k % 4 == 0 else 32), y, WHITE, 6)


def _stack(c, w, h, L, col):
    """A pile of slabs: new ones drop onto it, lost ones fly off."""
    n = max(4, min(12, round(h / w / .22)))
    bh, left, before = h / n, _count(L.goal, n), _count(L.before, n)
    for k in range(n):
        dx, dy, turn, alpha = math.sin(k * 5) * w * .02, 0.0, 0.0, 1.0
        if k >= left:
            q = L.since - (before - 1 - k) * .05
            if not L.lost or k >= before or q > .8:
                continue
            q, side = max(0.0, q), 1 if k % 2 else -1
            dx, dy, turn, alpha = dx + side * 620 * q, -260 * q + 1500 * q * q, side * 220 * q, _clamp(1.6 - 2 * q)
        elif L.gained and k >= before:
            q = _clamp((L.since - (k - before) * .07) / .2)
            if q <= 0:
                continue
            dy = -300 * (1 - q * q)
        c.push(); c.move(dx, h / 2 - (k + .5) * bh + dy); c.rotate(turn)
        c.rect(-w / 2, -bh * .43, w, bh * .86, col, bh * .22, alpha, outline=INK, ow=6)
        c.rect(-w / 2 + 12, -bh * .3, w - 24, bh * .2, WHITE, bh * .1, alpha=.4 * alpha)
        c.pop()


def _signal(c, w, h, L, col):
    """Five bars that stand up and lie down, as on a telephone."""
    n = 5
    bw = w / (n + (n - 1) * .35)
    for k in range(n):
        full, was = _clamp(L.now * n - k), _clamp(L.was * n - k)
        bh = h * (.28 + .72 * k / (n - 1))
        x = -w / 2 + k * bw * 1.35
        c.rect(x, h / 2 - bh, bw, bh, (84, 72, 110), bw * .24, outline=INK, ow=7)
        if was > full + .02:
            c.rect(x, h / 2 - bh, bw, bh, (255, 244, 214), bw * .24, alpha=.8 if int(L.t * 14) % 2 else .2)
        if full > .05:
            c.rect(x, h / 2 - bh * full, bw, bh * full, col, bw * .24, outline=INK, ow=7)


# Drawn lying (from the left) or standing (from the ground), and at most this thick for their length. In a box of the other shape they are turned.
LYING, STANDING = {'bar': .4, 'stamina': .4}, {'tube': .6, 'thermo': .4}


def _shaped(c, kind, w, h, L, col):
    """The gauge itself in its box; a bar in a high box stands, a thermometer in a wide one lies."""
    turn = -90 if kind in LYING and h > w else 90 if kind in STANDING and w > h else 0
    if turn:
        c.push(); c.rotate(turn)
        KINDS[kind](c, h, w, L, col)
        c.pop()
    else:
        KINDS[kind](c, w, h, L, col)


KINDS = {'bar': _bar, 'stamina': _stamina, 'tube': _tube, 'battery': _battery, 'hearts': _hearts, 'ring': _ring, 'dial': _dial, 'thermo': _thermo, 'stack': _stack, 'signal': _signal}


def draw(c, kind, x, y, w, h, value, t, color=None, label=None, bad='low'):
    L, kind = Level(value, t, bad), kind if kind in KINDS else 'bar'
    w, h = max(30.0, float(w)), max(20.0, float(h))
    thick = LYING.get(kind) or STANDING.get(kind) or 1
    w, h = (w, min(h, w * thick)) if w > h or w == h and kind in LYING else (min(w, h * thick), h)
    col = _colour(color, L.good(L.now))
    L.own = color is not None
    c.push()
    c.move(x + math.sin(t * 57) * 26 * L.jolt * L.worse, y + math.sin(t * 43) * 14 * L.jolt * L.worse)
    beat = _alarm(L)
    c.push(); c.scale(1 + .05 * beat)       # bad news beats like a heart, whatever the gauge
    if beat and kind in ('bar', 'stamina', 'battery'):       # a red glow around a gauge that is nearly empty
        c.rect(-w / 2 - 20, -h / 2 - 20, w + 40, h + 40, RED, min(w, h) * .4, alpha=.34 * beat)
    elif beat and kind == 'ring':
        c.circle(0, 0, min(w, h) / 2 + 24, RED, alpha=.34 * beat)
    elif beat:
        col = _blend(col, WHITE, .4 * beat)
    _shaped(c, kind, w, h, L, col)
    c.pop()
    if label:
        size = max(44, min(64, min(w, h) * .5))
        pole = .16 * w if kind == 'battery' and w < h else 0
        c.text(0, -h / 2 - max(size * (.95 if w >= h else 1.15), pole + size * .85), str(label), size)
    c.pop()
