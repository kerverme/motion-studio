"""The ways from one scene into the next.

Each cut takes the two finished pictures and u, how far the change is (0..1), and returns the picture in between. A picture always
fills the whole frame: whatever moves, no edge and no empty area may show. `old` and `new` are functions, so a cut only pays for a
picture it needs at that moment. Which cut a scene gets follows from its verb (engine/moves.py)."""
import math, random
import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter
from .core import W, H, clamp, lerp, eo, eio, eob

MID = (540, 900)
INK = (30, 22, 50)
ACCENTS = [(255, 95, 115), (255, 200, 60), (60, 170, 255), (50, 190, 135)]
_kept = {}


def _once(key, make):
    if key not in _kept:
        _kept[key] = make()
    return _kept[key]


def _between(x, a, b):
    """0 before a, 1 after b."""
    return clamp((x - a) / (b - a))


def closer(im, zoom=1.0, cx=MID[0], cy=MID[1], rot=0.0, how=Image.BILINEAR):
    """The same picture seen from nearer (zoom >= 1), around (cx, cy) and turned by rot degrees. It never shows more than the picture:
    a turned one comes near enough to hide its corners, and the view stops at the edge."""
    if zoom <= 1.0005 and not rot:
        return im
    r = math.radians(rot)
    c, s = math.cos(r), abs(math.sin(r))
    zoom = max(zoom, c + s * H / W)
    w, h = W / zoom, H / zoom
    half_w, half_h = (w * c + h * s) / 2, (w * s + h * c) / 2
    x = clamp(cx + (W / 2 - cx) / zoom, half_w, W - half_w)
    y = clamp(cy + (H / 2 - cy) / zoom, half_h, H - half_h)
    if not rot:
        return im.resize((W, H), how, box=(max(0, x - w / 2), max(0, y - h / 2), min(W, x + w / 2), min(H, y + h / 2)))
    k, s = math.cos(r) / zoom, math.sin(r) / zoom
    return im.transform((W, H), Image.AFFINE, (k, -s, x - k * W / 2 + s * H / 2, s, k, y - s * W / 2 - k * H / 2), how)


def _smear(im, k, upright=False):
    """Motion blur along the way of the camera."""
    if k < 2:
        return im
    small = (W, max(8, int(H / k))) if upright else (max(8, int(W / k)), H)
    return im.resize(small, Image.BOX).resize((W, H), Image.BILINEAR)


def _mask(paint):
    """An L mask painted at half size and enlarged: smooth edges without a slow blur. `paint(draw)` uses frame coordinates / 2."""
    m = Image.new('L', (W // 2, H // 2), 0)
    paint(ImageDraw.Draw(m))
    return m.resize((W, H), Image.BILINEAR)


def _strip(old, new, x, upright, side):
    """Old and new next to each other on one long strip; x = 0 shows the old picture, 1 the new one."""
    out = Image.new('RGB', (W, H))
    size = H if upright else W
    a, b = int(round(-x * size * side)), int(round((1 - x) * size * side))
    # Rounding must not leave a line between the two pictures.
    b = a + size * side
    out.paste(old, (0, a) if upright else (a, 0))
    out.paste(new, (0, b) if upright else (b, 0))
    return out


def way(u, *stops):
    """Position at time u from (time, position) stops, each part slowing down at its end."""
    for (t0, a), (t1, b) in zip(stops, stops[1:]):
        if u < t1:
            return lerp(a, b, eo((u - t0) / (t1 - t0)))
    return stops[-1][1]


def _noise():
    """A soft noise picture whose values are spread evenly, so that a threshold of 30% covers 30% of the frame."""
    def make():
        rng = np.random.default_rng(11)
        a = np.zeros((480, 270), np.float32)
        for cells, amount in ((6, 1.0), (14, .6), (40, .35), (110, .16)):
            grid = Image.fromarray((rng.random((int(cells * 16 / 9), cells)) * 255).astype(np.uint8), 'L')
            a += np.asarray(grid.resize((270, 480), Image.BICUBIC), np.float32) * amount
        rank = np.empty(a.size, np.float32)
        rank[np.argsort(a, axis=None)] = np.arange(a.size, dtype=np.float32)
        return (rank / a.size).reshape(a.shape)
    return _once('noise', make)


def _order(name):
    """In which order the points of the frame change (0 first .. 255 last), as a full-size L picture."""
    def make():
        n = _noise()
        y, x = np.mgrid[0:480, 0:270].astype(np.float32)
        y, x = y / 479, x / 269
        way = {'edges': 1 - np.minimum(np.minimum(x, 1 - x) * 2, np.minimum(y, 1 - y) * 2.4).clip(0, 1), 'up': y, 'any': n}[name]
        way = 1 - way if name in ('edges', 'up') else way
        a = way * .62 + n * .38
        a = (a - a.min()) / (a.max() - a.min())
        return Image.fromarray((a * 255).astype(np.uint8), 'L').resize((W, H), Image.BICUBIC)
    return _once(('order', name), make)


def _eaten(old, new, u, order, glow, dark):
    """The new picture comes through the old one from point to point; the border glows in one colour and is darker outside."""
    level = u * 300 - 22
    done = order.point([255 if v < level else 0 for v in range(256)])
    rim = order.point([int(255 * clamp(1 - abs(v - level - 9) / 14)) if v >= level - 4 else 0 for v in range(256)])
    ash = order.point([int(150 * clamp(1 - (v - level) / 46)) if v >= level else 0 for v in range(256)])
    out = Image.composite(Image.new('RGB', (W, H), dark), old, ash)
    out = Image.composite(new, out, done)
    return Image.composite(Image.new('RGB', (W, H), glow), out, rim)


# ---------------------------------------------------------------- the cuts
def iris(old, new, u, k):
    r = 1150 * eio(u)
    return Image.composite(new(), old(), _mask(lambda d: d.ellipse(((540 - r) / 2, (900 - r) / 2, (540 + r) / 2, (900 + r) / 2), fill=255)))


def cut(old, new, u, k):
    return closer(new(), 1.09 - .09 * eo(u))


def whip(old, new, u, k):
    x = 8 * u ** 4 if u < .5 else 1 - 8 * (1 - u) ** 4
    speed = 32 * min(u, 1 - u) ** 3
    return _smear(_strip(old(), new(), x, False, 1 if k % 2 == 0 else -1), 1 + 13 * speed)


def pan(old, new, u, k):
    side = 1 if k % 2 == 0 else -1
    x = eio(u)
    a, b = old(), new()
    out = a.copy()
    out.paste(a, (int(-x * W * .35 * side), 0))
    edge = int((1 - x) * W * side)
    shade = Image.new('L', (46, 1))
    for i in range(46):
        shade.putpixel((i, 0), int(110 * (i / 45) ** 2))
    shade = shade.resize((46, H))
    shade = shade if side > 0 else shade.transpose(Image.FLIP_LEFT_RIGHT)
    out.paste((0, 0, 0), (edge - 46, 0) if side > 0 else (edge + W, 0), shade)
    out.paste(b, (edge, 0))
    return out


def climb(old, new, u, k):
    """Up in two pulls, with a little slip between them."""
    x = way(u, (0, 0), (.38, .46), (.5, .42), (1, 1))
    return _smear(_strip(old(), new(), x, True, -1), 1 + 5 * (.06 < u < .2) + 5 * (.52 < u < .68), True)


def fall(old, new, u, k):
    """Down, faster and faster, and a short bounce on the ground."""
    x = min(1, (u / .6) ** 2.4) if u < .6 else 1 - .055 * math.sin(math.pi * _between(u, .6, .84)) - .016 * math.sin(math.pi * _between(u, .84, 1))
    return _smear(_strip(old(), new(), x, True, 1), 1 + 16 * (u / .6) ** 2 if u < .6 else 1, True)


def shove(old, new, u, k):
    """A heavy thing is moved: three pushes with a stop after each."""
    x = way(u, (0, 0), (.22, .27), (.34, .27), (.56, .61), (.68, .61), (1, 1))
    return _strip(old(), new(), x, False, 1 if k % 2 == 0 else -1)


def dive(old, new, u, k):
    """Into the middle of the picture: the next scene waits inside."""
    a = closer(old(), 1 + 1.1 * u ** 2)
    s = lerp(.24, 1, eio(u))
    b = new().resize((max(2, int(W * s)), max(2, int(H * s))), Image.BILINEAR)
    r = lerp(40, 540, clamp(u * 1.5)) * s + 640 * clamp((u - .35) / .65) ** 2
    cx, cy = 540, 900
    a.paste(b, (int(cx - cx * s), int(cy - cy * s)),
            _mask(lambda d: d.ellipse(((cx - r) / 2, (cy - r) / 2, (cx + r) / 2, (cy + r) / 2), fill=255)).crop(
                (int(cx - cx * s), int(cy - cy * s), int(cx - cx * s) + b.width, int(cy - cy * s) + b.height)))
    return a


def leave(old, new, u, k):
    """Away from the picture: it becomes a small photo and is gone."""
    out = closer(new(), 1.3 - .3 * eo(u)).copy()
    s = 1 - eio(clamp(u * 1.12))
    if s > .02:
        pad = int(26 * clamp(u * 6))
        photo = Image.new('RGBA', (int(W * s) + 2 * pad, int(H * s) + 2 * pad), (255, 255, 255, 255))
        photo.paste(old().resize((max(1, int(W * s)), max(1, int(H * s))), Image.BILINEAR), (pad, pad))
        photo = photo.rotate(-13 * clamp(u * 1.6) * (1 if k % 2 == 0 else -1), Image.BILINEAR, expand=True)
        out.paste(photo, (int(540 - photo.width / 2), int(lerp(960, 820, u) - photo.height / 2)), photo)
    return out


def quake(old, new, u, k):
    """A blow: the picture is there at once and shakes until it rests."""
    if u < .1:
        return Image.blend(old(), Image.new('RGB', (W, H), (255, 255, 255)), .75)
    f = (1 - u) ** 2
    n = int(u * 12)
    rnd = random.Random(n * 31 + k)
    im = closer(new(), 1 + .09 * f + .012, 540 + rnd.uniform(-1, 1) * 5200 * f, 900 + rnd.uniform(-1, 1) * 5200 * f)
    im = closer(im, 1, rot=rnd.uniform(-1, 1) * 2.6 * f) if f > .05 else im
    return Image.blend(im, Image.new('RGB', (W, H), (255, 255, 255)), .5 * clamp(1 - u * 5)) if u < .2 else im


def flash(old, new, u, k):
    white = Image.new('RGB', (W, H), (255, 255, 250))
    if u < .24:
        return Image.blend(closer(old(), 1 + .12 * u), white, eio(u / .24))
    return Image.blend(white, closer(new(), 1.07 - .07 * u), eo((u - .24) / .76))


def _shards():
    """The frame broken into pieces: (box, mask, centre) for each."""
    rnd = random.Random(7)
    nx, ny = 6, 10
    p = [[(x * W / nx + (rnd.uniform(-62, 62) if 0 < x < nx else 0), y * H / ny + (rnd.uniform(-66, 66) if 0 < y < ny else 0)) for x in range(nx + 1)] for y in range(ny + 1)]
    out = []
    for y in range(ny):
        for x in range(nx):
            q = [p[y][x], p[y][x + 1], p[y + 1][x + 1], p[y + 1][x]]
            for tri in ((q[0], q[1], q[2]), (q[0], q[2], q[3])) if (x + y) % 2 else ((q[0], q[1], q[3]), (q[1], q[2], q[3])):
                x0, y0 = int(min(a for a, _ in tri)), int(min(b for _, b in tri))
                x1, y1 = int(max(a for a, _ in tri)) + 1, int(max(b for _, b in tri)) + 1
                m = Image.new('L', (x1 - x0, y1 - y0), 0)
                ImageDraw.Draw(m).polygon([(a - x0, b - y0) for a, b in tri], fill=255)
                out.append(((x0, y0, x1, y1), m, (sum(a for a, _ in tri) / 3, sum(b for _, b in tri) / 3)))
    return out


def shatter(old, new, u, k):
    """The old picture is hit, cracks and falls down in pieces."""
    if u < .16:
        im = old().copy()
        for box, m, _ in _once('shards', _shards):
            if math.hypot((box[0] + box[2]) / 2 - 540, (box[1] + box[3]) / 2 - 860) < 1500 * u / .16:
                edge = m.filter(ImageFilter.FIND_EDGES)
                im.paste((255, 255, 255), box[:2], edge)
        return closer(im, 1.02)
    s = (u - .16) / .84
    a, out = old(), closer(new(), 1.06 - .06 * s).copy()
    for i, (box, m, (cx, cy)) in enumerate(_once('shards', _shards)):
        rnd = random.Random(i)
        far = math.hypot(cx - 540, cy - 860)
        x = s - far / 9000
        if x <= 0:
            out.paste(a.crop(box), box[:2], m)
            continue
        dx = (cx - 540) * 1.1 * x + rnd.uniform(-60, 60) * x
        dy = -260 * x * (1 - far / 1500) + 3100 * x * x
        if cy + dy > H + 200:
            continue
        shard = a.crop(box).convert('RGBA')
        shard.putalpha(m)
        shard = shard.rotate(rnd.uniform(-210, 210) * x, Image.BILINEAR, expand=True)
        out.paste(shard, (int((box[0] + box[2]) / 2 + dx - shard.width / 2), int((box[1] + box[3]) / 2 + dy - shard.height / 2)), shard)
    return out


def frost(old, new, u, k):
    a = Image.blend(old(), Image.new('RGB', (W, H), (214, 238, 255)), .55 * clamp(u * 2.2))
    return _eaten(a, new(), u, _order('edges'), (246, 252, 255), (150, 200, 238))


def burn(old, new, u, k):
    return _eaten(old(), new(), u, _order('up'), (255, 176, 46), (36, 14, 10))


def dissolve(old, new, u, k):
    return Image.blend(closer(old(), 1 + .05 * u), closer(new(), 1.05 - .05 * u), eio(u))


def blink(old, new, u, k):
    """Two eyelids close over the old scene and open on the next one, a little at first."""
    opened = (1 - eio(u / .36)) if u < .36 else way(u, (.36, 0), (.52, .3), (.62, .12), (1, 1))
    im = (old() if u < .36 else new()).copy()
    gap = 1180 * opened
    lid = (58, 30, 62)
    m = _mask(lambda d: d.ellipse(((540 - 900 - 500 * opened) / 2, (900 - gap) / 2, (540 + 900 + 500 * opened) / 2, (900 + gap) / 2), fill=255) if gap > 3 else None)
    out = Image.composite(im, Image.new('RGB', (W, H), lid), m)
    d = ImageDraw.Draw(out)
    if gap < 900:
        ry = max(6, gap)
        d.arc((540 - 900 - 500 * opened, 900 - ry, 540 + 900 + 500 * opened, 900 + ry), 0, 180, fill=(24, 12, 30), width=26)
        d.arc((540 - 900 - 500 * opened, 900 - ry, 540 + 900 + 500 * opened, 900 + ry), 180, 360, fill=(96, 58, 96), width=12)
        for i in range(9):          # lashes on the lower edge of the closing lid
            a = math.radians(90 + (i - 4) * 9.5)
            x, y = 540 + math.cos(a) * (900 + 500 * opened), 900 + math.sin(a) * ry
            d.line((x, y, x + (4 - i) * -9 * .8, y + 62), fill=(24, 12, 30), width=11)
    return out


def _shape(name, r, cx=540, cy=900):
    if name == 'heart':
        pts = []
        for i in range(72):
            a = i * 2 * math.pi / 72
            pts.append((cx + r * 1.06 * math.sin(a) ** 3, cy - r / 16 * (13 * math.cos(a) - 5 * math.cos(2 * a) - 2 * math.cos(3 * a) - math.cos(4 * a))))
        return pts
    w, h, c = r * 1.12, r * .82, r * .42                    # a speech bubble with its tail
    pts = []
    for sx, sy, a0 in ((1, -1, -90), (1, 1, 0), (-1, 1, 90), (-1, -1, 180)):
        for i in range(8):
            a = math.radians(a0 + i * 90 / 7)
            pts.append((cx + sx * (w - c) + math.cos(a) * c, cy + sy * (h - c) + math.sin(a) * c))
        if (sx, sy) == (1, 1):
            pts += [(cx - w * .1, cy + h), (cx - w * .46, cy + h * 1.42), (cx - w * .44, cy + h)]
    return pts


def _window(old, new, u, name, rim):
    """The next scene appears inside a shape, which beats once before it fills the frame."""
    r = 430 * eob(u / .34) if u < .34 else way(u, (.34, 430), (.52, 372)) if u < .52 else 372 + 3300 * ((u - .52) / .48) ** 2.4
    r = max(1, r)
    edge = 26 if r < 1500 else 26 + (r - 1500) * .1
    out = Image.composite(Image.new('RGB', (W, H), rim), old(), _mask(lambda d: d.polygon([(x / 2, y / 2) for x, y in _shape(name, r + edge)], fill=255)))
    return Image.composite(new(), out, _mask(lambda d: d.polygon([(x / 2, y / 2) for x, y in _shape(name, r)], fill=255)))


def heartbeat(old, new, u, k):
    return _window(old, new, u, 'heart', (255, 95, 125))


def bubble(old, new, u, k):
    return _window(old, new, u, 'bubble', INK)


def lens(old, new, u, k):
    """A magnifying glass finds the next scene."""
    x = way(u, (0, 1180), (.3, 350), (.36, 350), (.58, 620)) if u < .58 else lerp(620, 540, eio((u - .58) / .42))
    y = way(u, (0, 1500), (.3, 720), (.36, 720), (.58, 1010)) if u < .58 else lerp(1010, 900, eio((u - .58) / .42))
    r = 190 if u < .58 else 190 + 1150 * ((u - .58) / .42) ** 2.2
    out = old().copy()
    d = ImageDraw.Draw(out)
    if u < .9:
        a = math.radians(48)
        hx, hy = math.cos(a), math.sin(a)
        d.line((x + hx * (r + 16), y + hy * (r + 16), x + hx * (r + 230), y + hy * (r + 230)), fill=INK, width=66)
        d.line((x + hx * (r + 34), y + hy * (r + 34), x + hx * (r + 218), y + hy * (r + 218)), fill=(196, 120, 60), width=40)
    out = Image.composite(Image.new('RGB', (W, H), INK), out, _mask(lambda m: m.ellipse(((x - r - 40) / 2, (y - r - 40) / 2, (x + r + 40) / 2, (y + r + 40) / 2), fill=255)))
    out = Image.composite(Image.new('RGB', (W, H), (236, 240, 248)), out, _mask(lambda m: m.ellipse(((x - r - 28) / 2, (y - r - 28) / 2, (x + r + 28) / 2, (y + r + 28) / 2), fill=255)))
    b = new() if u > .58 else ImageChops.offset(new(), int((x - 540) * .5), int((y - 900) * .5))
    return Image.composite(b, out, _mask(lambda m: m.ellipse(((x - r) / 2, (y - r) / 2, (x + r) / 2, (y + r) / 2), fill=255)))


def melt(old, new, u, k):
    """The old picture runs down in drops."""
    rnd = random.Random(5 + k)
    n = 40
    a, out = old(), new().copy()
    late = [rnd.uniform(0, .34)]
    for _ in range(n):
        late.append(clamp(late[-1] + rnd.uniform(-.075, .075), 0, .34))
    for i in range(n):
        x0, x1 = i * W // n, (i + 1) * W // n
        y = int(H * 1.02 * clamp((u - late[i]) / .66) ** 2)
        if y < H:
            out.paste(a.crop((x0, 0, x1, H - y)), (x0, y))
    return out


def splash(old, new, u, k):
    """Drops hit the picture and run together."""
    rnd = random.Random(3 + k)
    spots = [(540, 900, 0.0, 1260)] + [(rnd.uniform(0, W), rnd.uniform(60, H - 60), .06 + .4 * i / 13, rnd.uniform(150, 330)) for i in range(13)]

    def drops(d, more):
        for n, (x, y, t0, big) in enumerate(spots):
            if u <= t0:
                continue
            v = (u - t0) / (1 - t0)
            r = (big * (.34 * eob(v / .3) if v < .3 else lerp(.34, 1, ((v - .3) / .7) ** 1.7)) if n == 0 else big * eob(v / .45)) + more
            d.ellipse(((x - r) / 2, (y - r) / 2, (x + r) / 2, (y + r) / 2), fill=255)
            for j in range(6):       # what splashes away from it
                a, far = j * 1.047 + n, r + 30 + 150 * eo(v / .5)
                q = 30 * clamp(1 - v / .55) + (more * .5 if v < .55 else 0)
                if q > 1:
                    d.ellipse(((x + math.cos(a) * far - q) / 2, (y + math.sin(a) * far - q) / 2, (x + math.cos(a) * far + q) / 2, (y + math.sin(a) * far + q) / 2), fill=255)
    out = Image.composite(Image.new('RGB', (W, H), ACCENTS[k % len(ACCENTS)]), old(), _mask(lambda d: drops(d, 34)))
    return Image.composite(new(), out, _mask(lambda d: drops(d, 0)))


def bands(old, new, u, k):
    """Coloured bands run diagonally over the picture and leave the next one behind."""
    out = old().copy()
    lean, n = 520, 4
    span = W + lean
    def lane(x):
        return [(x, 0), (x + 3 * W, 0), (x + 3 * W, H), (x - lean, H)]
    flip = k % 2 == 1
    for i in range(n):
        x = lerp(span + 60, -60, eio(_between(u, i * .11, .62 + i * .11)))
        pts = lane(x)
        if flip:
            pts = [(W - a, b) for a, b in pts]
        if i < n - 1:
            ImageDraw.Draw(out).polygon(pts, fill=ACCENTS[(i + k) % len(ACCENTS)])
        else:
            out = Image.composite(new(), out, _mask(lambda d: d.polygon([(a / 2, b / 2) for a, b in pts], fill=255)))
    return out


def flaps(old, new, u, k):
    """A departure board: the rows turn over from the top to the bottom."""
    n = 11
    a, b = old(), new()
    out = b.copy()
    for i in range(n):
        y0, y1 = i * H // n, (i + 1) * H // n
        x = _between(u, i * .058, .42 + i * .058)
        if x >= 1:
            continue
        src = a if x < .5 else b
        h = max(2, int((y1 - y0) * abs(math.cos(math.pi * x))))
        row = src.crop((0, y0, W, y1)).resize((W, h), Image.BILINEAR)
        ImageDraw.Draw(out).rectangle((0, y0, W, y1 - 1), fill=(24, 20, 34))
        out.paste(Image.blend(row, Image.new('RGB', row.size, (0, 0, 0)), .5 * math.sin(math.pi * x)), (0, (y0 + y1 - h) // 2))
    return out


def clock(old, new, u, k):
    """One turn of the hand, and the time is over."""
    x = eio(u)
    turn = 360 * x
    m = _mask(lambda d: d.pieslice((270 - 1200, 450 - 1200, 270 + 1200, 450 + 1200), -90, -90 + turn, fill=255) if turn > .5 else None)
    out = Image.composite(new(), old(), m)
    d = ImageDraw.Draw(out)
    fade = clamp((1 - u) * 6)
    for a in (-90, -90 + turn):
        end = (540 + math.cos(math.radians(a)) * 2000, 900 + math.sin(math.radians(a)) * 2000)
        d.line((540, 900) + end, fill=INK, width=max(1, int(26 * fade)))
        d.line((540, 900) + end, fill=(255, 255, 255), width=max(1, int(12 * fade)))
    q = 46 * fade
    d.ellipse((540 - q, 900 - q, 540 + q, 900 + q), fill=(255, 225, 60), outline=INK, width=9)
    return out


def scan(old, new, u, k):
    """A line of light reads the picture from the top to the bottom."""
    y = int(lerp(-60, H + 60, eio(u)))
    out = old().copy()
    if y > 0:
        out.paste(new().crop((0, 0, W, min(H, y))), (0, 0))
    bar = _once('scan', lambda: Image.fromarray((np.abs(np.linspace(-1, 1, 180)[:, None] * np.ones((1, W))) * -255 + 255).astype(np.uint8), 'L').point(lambda v: int(255 * (v / 255) ** 2.6)))
    out.paste((90, 255, 220), (0, y - 90), bar)
    ImageDraw.Draw(out).rectangle((0, y - 4, W, y + 4), fill=(255, 255, 255))
    return out


def curtain(old, new, u, k):
    """A stage curtain closes over the old scene and opens on the next one."""
    def cloth():
        x = np.arange(620, dtype=np.float32)
        fold = .5 + .5 * np.cos(x / 620 * 2 * np.pi * 7.5)
        rgb = np.stack([118 + 118 * fold, 16 + 26 * fold, 34 + 32 * fold], 1)
        return Image.fromarray(np.repeat(rgb[None].astype(np.uint8), 4, 0), 'RGB')
    shut = eo(u / .34) if u < .34 else 1 - eio((u - .42) / .58) if u > .42 else 1
    out = (old() if u < .38 else new()).copy()
    w = int(550 * shut)
    if w > 1:
        half = _once('cloth', cloth).resize((w, H), Image.BILINEAR)
        out.paste(half, (0, 0))
        out.paste(half.transpose(Image.FLIP_LEFT_RIGHT), (W - w, 0))
        d = ImageDraw.Draw(out)
        for x in (w - 12, W - w):
            d.rectangle((x, 0, x + 12, H), fill=(255, 205, 90))
    return out


def turn(old, new, u, k):
    """The picture turns over like a card, with the next scene on its back."""
    c = math.cos(math.pi * eio(u))
    im = old() if c > 0 else new()
    w = max(4, int(W * abs(c)))
    out = _once('dark', lambda: Image.merge('RGB', [Image.linear_gradient('L').resize((W, H)).point(lambda v, a=a, b=b: int(a + (b - a) * v / 255)) for a, b in ((44, 18), (30, 12), (74, 34))])).copy()
    h = int(H * (1 + .10 * (1 - abs(c))))
    face = Image.blend(im, Image.new('RGB', (W, H), (0, 0, 0)), .45 * (1 - abs(c))).resize((w, h), Image.BILINEAR)
    out.paste(face, ((W - w) // 2, (H - h) // 2))
    return out


def page(old, new, u, k):
    """A page is turned: the back of the paper is seen on its way."""
    x = lerp(W + 30, -40, eio(u) * .55 + u * .45)
    wide = max(3, int((W - x) * .5) if x > W * .3 else int((W * .35) * clamp((x + 40) / (W * .3 + 40))))
    x = int(x)
    out, a = new().copy(), old()
    if x > 0:
        out.paste(a.crop((0, 0, x, H)), (0, 0))
    paper = _once('paper', lambda: Image.fromarray(np.repeat(np.stack([np.interp(np.linspace(0, 1, 400), (0, .55, .86, 1), v) for v in ((222, 250, 255, 176), (214, 244, 250, 166), (196, 230, 238, 150))], 1).astype(np.uint8)[None], 4, 0), 'RGB'))
    shade = _once('shade', lambda: Image.fromarray(np.repeat((np.linspace(1, 0, 110)[None] ** 1.6 * 120).astype(np.uint8), 4, 0), 'L').resize((110, H)))
    out.paste((20, 14, 30), (x, 0), shade)
    out.paste(paper.resize((wide, H), Image.BILINEAR), (x - wide, 0))
    return out


def tear(old, new, u, k):
    """The old picture is torn in two from the top."""
    rnd = random.Random(9)
    edge = [(540 + (rnd.uniform(18, 58) if i % 2 else -rnd.uniform(18, 58)) + (i - 12) * 9, i * H / 24) for i in range(25)]
    out, a = new().copy(), old()
    x = _between(u, .12, 1) ** 2
    crack = clamp(u / .22)
    if x <= 0:
        out = a.copy()
        ImageDraw.Draw(out).line([p for p in edge if p[1] <= H * crack + 1] or edge[:2], fill=(255, 255, 255), width=16, joint='curve')
        return out
    for side in (-1, 1):
        body = [(-400 if side < 0 else W + 400, -300)] + [(px, py) for px, py in edge] + [(-400 if side < 0 else W + 400, H + 300)]
        for grow, white in ((16, True), (0, False)):
            m = Image.new('L', (W, H), 0)
            ImageDraw.Draw(m).polygon([(px - side * grow if 0 <= py <= H else px, py) for px, py in body], fill=255)
            piece = Image.new('RGBA', (W, H), (250, 248, 242, 255)) if white else a.convert('RGBA')
            piece.putalpha(m)
            piece = piece.rotate(-side * 9 * x, Image.BILINEAR, center=(540 + side * 420, H))
            out.paste(piece, (int(side * 900 * x), int(160 * x)), piece)
    return out


def glitch(old, new, u, k):
    """The signal breaks up and finds the next picture."""
    n = int(u * 11)
    rnd = random.Random(n * 17 + k)
    im = (new() if rnd.random() < u * 1.35 - .12 or u > .8 else old()).copy()
    f = math.sin(math.pi * clamp(u * .92 + .06))
    r, g, b = im.split()
    shift = int(rnd.uniform(14, 40) * f)
    im = Image.merge('RGB', (ImageChops.offset(r, shift, 0), g, ImageChops.offset(b, -shift, 0)))
    for _ in range(int(3 + 12 * f)):
        y, h = rnd.randrange(0, H - 60), rnd.randrange(14, 130)
        row = im.crop((0, y, W, min(H, y + h)))
        im.paste(ImageChops.offset(row, int(rnd.uniform(-260, 260) * f), 0), (0, y))
    d = ImageDraw.Draw(im)
    for _ in range(int(5 * f)):
        y = rnd.randrange(0, H)
        d.rectangle((0, y, W, y + rnd.randrange(4, 16)), fill=rnd.choice([(90, 255, 230), (255, 60, 120), (255, 255, 255)]))
    return im


def spin(old, new, u, k):
    """Everything turns round, fastest in the middle."""
    side = 1 if k % 2 == 0 else -1
    if u < .5:
        x = (u / .5) ** 2.2
        im = closer(old(), 1 + .5 * x, rot=side * 74 * x)
    else:
        x = ((1 - u) / .5) ** 2.2
        im = closer(new(), 1 + .5 * x, rot=-side * 74 * x)
    f = 1 - abs(u - .5) * 2
    return im.filter(ImageFilter.BoxBlur(int(9 * f))) if f > .35 else im


def ripple(old, new, u, k):
    """A wave runs through the picture and carries the next one."""
    f = math.sin(math.pi * u) ** 1.2
    a = np.asarray(closer(Image.blend(old(), new(), eio(_between(u, .2, .8))), 1 + .13 * f))
    y = np.arange(H, dtype=np.float32)
    dx = (np.sin(y / 92 + u * 16) * 52 + np.sin(y / 37 - u * 22) * 14) * f
    x = np.arange(W)
    out = np.empty_like(a)
    for i in range(0, H, 6):
        out[i:i + 6] = a[i:i + 6][:, np.clip(x - int(dx[i]), 0, W - 1)]
    return Image.fromarray(out, 'RGB')


def tiles(old, new, u, k):
    """The next picture is put together from pieces that come from all sides."""
    nx, ny = 4, 7
    b, out = new(), old().copy()
    order = [(x, y) for y in range(ny) for x in range(nx)]
    random.Random(21 + k).shuffle(order)
    for i, (x, y) in enumerate(order):
        s = _between(u, i / len(order) * .5, .5 + i / len(order) * .5)
        if s <= 0:
            continue
        box = (x * W // nx, y * H // ny, (x + 1) * W // nx, (y + 1) * H // ny)
        rnd = random.Random(i + 60)
        a = math.atan2((y + .5) / ny - .5, (x + .5) / nx - .5) + rnd.uniform(-.5, .5)
        far = 1500 * (1 - eo(s))
        piece = b.crop(box)
        if s < 1:
            ImageDraw.Draw(piece).rectangle((0, 0, piece.width - 1, piece.height - 1), outline=(255, 255, 255), width=8)
        out.paste(piece, (int(box[0] + math.cos(a) * far), int(box[1] + math.sin(a) * far)))
    return out


def meet(old, new, u, k):
    """Two halves of the next picture come from both sides and meet in the middle."""
    x = clamp(u / .7) ** 3
    out, b = old().copy(), new()
    gap = int(540 * (1 - x))
    lean = 120
    left = _mask(lambda d: d.polygon([(0, 0), ((540 + lean) / 2, 0), ((540 - lean) / 2, H / 2), (0, H / 2)], fill=255))
    out.paste(b, (-gap - int(lean * (1 - x)), 0), left)
    out.paste(b, (gap + int(lean * (1 - x)), 0), ImageChops.invert(left))
    if u > .66:
        f = clamp((1 - u) / .34)
        ImageDraw.Draw(out).line((540 + lean, 0, 540 - lean, H), fill=(255, 255, 255), width=max(1, int(46 * f)))
        out = closer(out, 1 + .035 * f, 540 + 2600 * f * math.sin(u * 60), 900)
    return out


# Name -> (seconds, function). Every one of them is short: the narration of the next scene has already begun.
CUTS = {'iris': (.3, iris), 'cut': (.24, cut), 'whip': (.36, whip), 'pan': (.46, pan), 'climb': (.56, climb), 'fall': (.54, fall), 'shove': (.62, shove),
        'dive': (.46, dive), 'leave': (.5, leave), 'quake': (.5, quake), 'flash': (.42, flash), 'shatter': (.62, shatter), 'frost': (.6, frost),
        'burn': (.6, burn), 'dissolve': (.5, dissolve), 'blink': (.62, blink), 'heartbeat': (.6, heartbeat), 'bubble': (.52, bubble), 'lens': (.66, lens),
        'melt': (.6, melt), 'splash': (.52, splash), 'bands': (.56, bands), 'flaps': (.56, flaps), 'clock': (.54, clock), 'scan': (.5, scan),
        'curtain': (.66, curtain), 'turn': (.46, turn), 'page': (.52, page), 'tear': (.54, tear), 'glitch': (.42, glitch), 'spin': (.5, spin),
        'ripple': (.54, ripple), 'tiles': (.58, tiles), 'meet': (.46, meet)}


def between(name, old, new, u, k=0):
    """The picture at u (0..1) of the way from old() to new(), as RGBA. `k` varies side and colour from scene to scene."""
    kept = {}
    def once(which, make):
        def get():
            if which not in kept:
                kept[which] = make().convert('RGB')
            return kept[which]
        return get
    return CUTS[name][1](once('old', old), once('new', new), clamp(u), k).convert('RGBA')
