"""What a character does with its body: climb, run, fall, shiver, sleep, push …

An act has two parts. The whole figure leans, hops, trembles or falls; that works for every character. Arms and legs move only when the
portrait draws them with c.limb(): it asks here for the angles of the moment.

Units are those of a portrait: the head is 200 wide with its centre at (0, 0), the feet stand at y = 370. The angle of a limb is 0 when it
hangs straight down, positive towards the right side of the frame and 180 straight up. Acts with a direction look to the right."""
import math

FEET, BELLY = 370, 170
ARM, LEG = (58, 58), (76, 76)       # length of the two bones
HIP = (34, 214)                     # where the legs begin, left and right of the middle
IN_THE_AIR = {'climb', 'fall', 'fly', 'swim', 'sleep', 'faint'}      # all others keep their lower foot on the ground
STAND = {'arm_l': (-12, -4), 'arm_r': (12, 4), 'leg_l': (-3, 0), 'leg_r': (3, 0)}
LIMBS = tuple(STAND)


def _s(deg):
    return math.sin(math.radians(deg))


def _mix(a, b, x):
    return a + (b - a) * x


def _u(x, a, b):
    """0 before a, 1 after b, smooth between them."""
    x = max(0.0, min(1.0, (x - a) / (b - a)))
    return x * x * (3 - 2 * x)


def _stand(s):
    return dict(sy=1 + .012 * math.sin(2.4 * s))


def _gait(s, period, swing, bend, arms, elbow, hop, lean):
    """Walking and running: the leg that comes forward bends its knee, the arms swing against the legs."""
    p = 360 * s / period
    a, fwd = _s(p), _s(p + 90)
    return dict(dy=-hop * abs(a), rot=lean + 1.5 * a, leg_l=(swing * a, swing * a - bend * max(0, fwd) - 4), leg_r=(-swing * a, -swing * a - bend * max(0, -fwd) - 4),
                arm_l=(-arms * a, -arms * a + elbow), arm_r=(arms * a, arms * a + elbow))


def _climb(s):
    p = 360 * s / 1.05
    u = (1 + _s(p)) / 2
    return dict(dy=-14 * abs(_s(p + 90)), rot=4 * _s(p), arm_l=(_mix(-108, -168, u), -178), arm_r=(_mix(168, 108, u), 178),
                leg_l=(_mix(-14, -62, 1 - u), _mix(-4, 24, 1 - u)), leg_r=(_mix(14, 62, u), _mix(4, -24, u)))


def _jump(s):
    q = (s % 1.15) / 1.15
    low = _u(q, 0, .14) * (1 - _u(q, .16, .24)) + _u(q, .74, .8) * (1 - _u(q, .84, 1))
    z = max(0.0, min(1.0, (q - .2) / .56))
    air = _u(q, .16, .3) * (1 - _u(q, .64, .78))
    return dict(dy=-190 * 4 * z * (1 - z), sy=1 - .1 * low + .04 * air, sx=1 + .06 * low, arm_l=(_mix(-22 + 40 * low, -130, air), _mix(-14 + 30 * low, -156, air)),
                arm_r=(_mix(22 - 40 * low, 130, air), _mix(14 - 30 * low, 156, air)), leg_l=(-4 - 40 * low - 16 * air, 30 * low - 34 * air), leg_r=(4 + 40 * low + 10 * air, -30 * low - 26 * air))


def _fall(s):
    return dict(rot=13 * math.sin(4.3 * s), pivot=BELLY, arm_l=(-138 + 24 * math.sin(13 * s), -164 + 32 * math.sin(13 * s + 1)), arm_r=(134 + 24 * math.sin(12 * s + 2), 166 + 32 * math.sin(12 * s + 3)),
                leg_l=(-26 + 20 * math.sin(11 * s), -8 + 30 * math.sin(11 * s + 1)), leg_r=(24 + 20 * math.sin(11 * s + 3), 14 + 30 * math.sin(11 * s + 4)))


def _faint(s):
    """Sways, gives way at the knees and lies on the ground."""
    down = _u(s, .45, .85) ** 1.6
    hop = math.sin(math.pi * _u(s, .85, 1.05)) * 5
    return dict(rot=-7 * _u(s, 0, .4) * (1 - _u(s, .4, .55)) + 86 * down - hop, dy=-62 * down, dx=-150 * down, sy=1 - .1 * _u(s, .3, .5) * (1 - _u(s, .55, .8)),
                arm_l=(_mix(-12, 24, down), _mix(-4, 52, down)), arm_r=(_mix(12, 66, down), _mix(4, 84, down)), leg_l=(_mix(-3, -10, down), _mix(0, 14, down)), leg_r=(3, _mix(0, -8, down)))


def _sleep(s):
    """Lies on its side and breathes."""
    b = math.sin(1.9 * s)
    return dict(rot=86, dx=-150, dy=-62, sx=1 + .022 * b, arm_l=(20 + 2 * b, 96), arm_r=(30 + 2 * b, 130), leg_l=(22, -18), leg_r=(30, -30))


def _doze(s):
    """The head sinks slowly and jerks up again."""
    q = (s % 2.8) / 2.8
    sunk = _u(q, 0, .72) * (1 - _u(q, .74, .8))
    return dict(rot=11 * sunk, sy=1 - .03 * sunk + .015 * math.sin(2 * s), arm_l=(-6 + 8 * sunk, 8 * sunk), arm_r=(6 + 10 * sunk, 10 * sunk))


def _shiver(s):
    q = math.sin(70 * s)
    return dict(dx=3.4 * q, rot=.5 * math.sin(59 * s), sy=.975, arm_l=(12 + q, 124 + 3 * q), arm_r=(-12 + q, -124 + 3 * q), leg_l=(9, -7 + 2 * q), leg_r=(-9, 7 + 2 * q))


def _stagger(s):
    p = 360 * s / 1.9
    a = _s(p)
    return dict(rot=10 * a, dx=30 * _s(p + 40), arm_l=(-74 - 20 * a, -92 - 26 * _s(p - 40)), arm_r=(74 - 20 * a, 92 - 26 * _s(p - 40)), leg_l=(16 * _s(p + 60), -6), leg_r=(-16 * _s(p + 60) + 6, 8))


def _push(s):
    q = _u((s % 1.1) / 1.1, 0, .35) * (1 - _u((s % 1.1) / 1.1, .6, 1))
    return dict(rot=15 + 5 * q, dx=16 * q, arm_l=(72 + 10 * q, 92), arm_r=(70 + 12 * q, 88), leg_l=(-30 - 8 * q, -34 - 6 * q), leg_r=(34 - 14 * q, -16 - 6 * q))


def _pull(s):
    q = _u((s % 1.2) / 1.2, 0, .4) * (1 - _u((s % 1.2) / 1.2, .6, 1))
    return dict(rot=-13 - 6 * q, dx=-18 * q, arm_l=(74, 88 + 20 * q), arm_r=(70, 84 + 20 * q), leg_l=(-14, -30), leg_r=(38 + 6 * q, 26))


def _lift(s):
    q = math.sin(24 * s)
    return dict(sy=.955 + .008 * q, arm_l=(-146 + q, 176), arm_r=(146 + q, -176), leg_l=(-30, 18), leg_r=(30, -18))


def _hold(s):
    b = 2 * math.sin(2.2 * s)
    return dict(sy=1 + .01 * math.sin(2.2 * s), arm_l=(-16, 64 + b), arm_r=(16, -64 - b))


def _cheer(s):
    a = _s(360 * s / .62)
    return dict(dy=-34 * abs(a), arm_l=(-128 + 10 * a, -156 + 20 * a), arm_r=(128 + 10 * a, 156 + 20 * a), leg_l=(-10 - 8 * abs(a), 4 - 18 * abs(a)), leg_r=(10 + 8 * abs(a), -4 + 18 * abs(a)))


def _dance(s):
    p = 360 * s / 1.05
    a = _s(p)
    return dict(dx=18 * a, rot=6 * a, dy=-10 * abs(_s(2 * p)), arm_l=(-64 - 40 * a, -118 - 40 * a), arm_r=(64 - 40 * a, 118 - 40 * a), leg_l=(-10 - 12 * a, 6), leg_r=(10 - 12 * a, -6))


def _wave(s):
    return dict(rot=2 * math.sin(2.2 * s), arm_r=(126, 160 + 26 * math.sin(9 * s)))


def _point(s):
    u = _u(s, .1, .3)
    return dict(rot=-3 * _u(s, 0, .12) * (1 - u) + 4 * u, arm_r=(_mix(12, 88, u), _mix(4, 92, u) + 2 * math.sin(3 * s)), arm_l=(-44, 38))


def _think(s):
    return dict(rot=2.4 * math.sin(1.3 * s), arm_l=(-10, 84), arm_r=(62, -142 + 3 * math.sin(2.6 * s)))


def _shrug(s):
    q = .5 - .5 * math.cos(2 * math.pi * min(1.0, (s % 2.2) / 1.5))
    return dict(dy=-9 * q, arm_l=(-14 - 26 * q, -10 - 112 * q), arm_r=(14 + 26 * q, 10 + 112 * q), rot=3 * q)


def _wai(s):
    """The Thai greeting: palms together, a small bow."""
    u = _u(s, 0, .35)
    bow = _u(s, .35, .75) * (1 - _u(s, 1.3, 1.7))
    return dict(sy=1 - .045 * bow, dy=3 * bow, arm_l=(_mix(-12, 26, u), _mix(-4, 142, u)), arm_r=(_mix(12, -26, u), _mix(4, -142, u)))


def _look(s):
    a = math.sin(1.5 * s)
    return dict(rot=6 * a, dx=14 * a, arm_l=(-30, 30), arm_r=(116, -170))


def _swim(s):
    p = 360 * s / 1.3
    return dict(rot=78, pivot=BELLY, dy=9 * math.sin(3 * s), arm_l=(180 - p, 180 - p + 22), arm_r=(-p, -p + 22), leg_l=(14 * _s(3 * p), 20 * _s(3 * p - 60)), leg_r=(-14 * _s(3 * p), -20 * _s(3 * p - 60)))


def _fly(s):
    p = 360 * s / 1.3
    return dict(dy=-16 * _s(p - 60), rot=4 * math.sin(1.4 * s), pivot=BELLY, arm_l=(-96 - 26 * _s(p), -102 - 38 * _s(p - 50)), arm_r=(96 + 26 * _s(p), 102 + 38 * _s(p - 50)),
                leg_l=(-10, -18 + 8 * _s(p)), leg_r=(6, -14 - 8 * _s(p)))


def _hit(s):
    q = (s % .95) / .95
    back, out = _u(q, 0, .28) * (1 - _u(q, .3, .38)), _u(q, .3, .4) * (1 - _u(q, .56, .9))
    return dict(rot=-7 * back + 9 * out, dx=-8 * back + 22 * out, arm_r=(_mix(_mix(20, -48, back), 92, out), _mix(_mix(70, 62, back), 92, out)), arm_l=(-30, 58), leg_l=(-18 - 10 * out, -12), leg_r=(18 + 8 * out, 4 - 10 * out))


def _hide(s):
    return dict(sy=.84, sx=1.05, dx=2 * math.sin(60 * s), arm_l=(-120, 158), arm_r=(120, -158), leg_l=(-44, 34), leg_r=(44, -34))


def _cry(s):
    q = abs(math.sin(5.5 * s))
    return dict(dy=5 * q, sy=1 - .02 * q, arm_l=(-34, 160 + 6 * q), arm_r=(34, -160 - 6 * q), leg_l=(6, -5), leg_r=(-6, 5))


def _eat(s):
    q = .5 - .5 * math.cos(2 * math.pi * s / .95)
    return dict(sy=1 - .012 * q, arm_l=(-16, 62), arm_r=(_mix(14, 72, q), _mix(-58, -140, q)))


def _type(s):
    return dict(sy=1 + .008 * math.sin(3 * s), arm_l=(-18, 54 + 11 * math.sin(21 * s)), arm_r=(18, -54 - 11 * math.sin(21 * s + 2)))


def _sit(s):
    return dict(sy=1 + .01 * math.sin(2.2 * s), arm_l=(-8, 22), arm_r=(8, -22), leg_l=(-66, -2), leg_r=(66, 2))


def _phone(s):
    return dict(rot=2 * math.sin(1.7 * s), arm_l=(-40, 34), arm_r=(112, -172 + 2 * math.sin(3 * s)))


ACTS = {'stand': _stand, 'walk': lambda s: _gait(s, .95, 27, 34, 24, 12, 8, 2), 'run': lambda s: _gait(s, .5, 47, 78, 46, 84, 20, 9), 'climb': _climb, 'jump': _jump, 'fall': _fall,
        'faint': _faint, 'sleep': _sleep, 'doze': _doze, 'shiver': _shiver, 'stagger': _stagger, 'push': _push, 'pull': _pull, 'lift': _lift, 'hold': _hold, 'cheer': _cheer, 'dance': _dance,
        'wave': _wave, 'point': _point, 'think': _think, 'shrug': _shrug, 'wai': _wai, 'look': _look, 'swim': _swim, 'fly': _fly, 'hit': _hit, 'hide': _hide, 'cry': _cry, 'eat': _eat,
        'type': _type, 'sit': _sit, 'phone': _phone}


# Other words for the same thing, so that a near miss still moves.
ALSO = {'nap': 'sleep', 'lie': 'sleep', 'collapse': 'faint', 'die': 'faint', 'trip': 'stagger', 'dizzy': 'stagger', 'slip': 'stagger', 'tremble': 'shiver', 'shake': 'shiver', 'freeze': 'shiver',
        'drag': 'pull', 'carry': 'hold', 'read': 'hold', 'punch': 'hit', 'fight': 'hit', 'kick': 'hit', 'celebrate': 'cheer', 'laugh': 'cheer', 'greet': 'wave', 'bow': 'wai', 'pray': 'wai', 'call': 'phone',
        'talk': 'point', 'work': 'type', 'write': 'type', 'search': 'look', 'float': 'fly', 'escape': 'run', 'drink': 'eat', 'cook': 'type', 'scared': 'hide', 'sad': 'cry', 'rest': 'sit', 'idle': 'stand'}
RAISED = {'wave': 1.0, 'cheer': 1.0, 'point': .55, 'phone': .8, 'think': .5}       # for portraits that only know c.wave
ASLEEP = {'sleep', 'faint'}


def known(name):
    """The act that a name means ('climbing' is 'climb'), or '' when there is none."""
    name = str(name or '').strip().lower()
    tries = [name]
    if name.endswith('ing') and len(name) > 5:
        stem = name[:-3]
        tries += [stem, stem + 'e', stem[:-1]]
    return next((ALSO.get(n, n) for n in tries if n in ACTS or n in ALSO), '')


def body(act, t, at=0.0, face=1, wave=0.0):
    """The pose at second t of a scene. `act` is one name from second `at` on, or [(second, name), …]; the body flows from one act into the next.
    What a figure does from second 0 on it is already doing in the first picture of the scene."""
    keys = [(at, act)] if isinstance(act, str) else sorted((float(k[0]), k[1]) for k in list(act or [])[:12])
    keys = [(-1e9, '')] + [(s, known(name)) for s, name in keys]
    k = max(i for i, (s, _) in enumerate(keys) if s <= t)
    began, name = keys[k]
    now = pose(name, t - began, face, wave, t)
    u = _u(t - began, 0, .24) if began > 0 else 1.0
    if u < 1:
        before = pose(keys[k - 1][1], t - keys[k - 1][0], face, wave, t)
        turn = lambda a, b: a + ((b - a + 180) % 360 - 180) * u
        for part, value in now.items():
            now[part] = tuple(turn(a, b) for a, b in zip(before[part], value)) if isinstance(value, tuple) else _mix(before[part], value, u)
    asleep = name in ASLEEP and (t - began > .8 or began <= 0 and name == 'sleep')
    now.update(wave=RAISED.get(name, 0.0) * u, asleep=asleep, act=name)
    return now


def pose(name, s, face=1, wave=0.0, t=0.0):
    """Body and limbs of an act s seconds after it began. face = -1 looks to the left. Without an act: standing, with the right arm up for `wave`."""
    out = {'dx': 0.0, 'dy': 0.0, 'rot': 0.0, 'sx': 1.0, 'sy': 1.0, 'pivot': FEET, **STAND}
    if name:
        out.update(ACTS[name](max(0.0, s)))
    elif wave > 0:
        out['arm_r'] = (_mix(12, 126, wave), _mix(4, 160 + 24 * math.sin(8.4 * t), wave))
    if face < 0:
        out['dx'], out['rot'] = -out['dx'], -out['rot']
        for part in ('arm', 'leg'):
            left, right = out[part + '_l'], out[part + '_r']
            out[part + '_l'], out[part + '_r'] = (-right[0], -right[1]), (-left[0], -left[1])
    out['sink'] = 0.0 if name in IN_THE_AIR else _sink(out)
    return out


def _sink(p):
    """How far a figure with bent legs has to come down until its lower foot stands on the ground."""
    low = -1e9
    for side, (a, b) in ((-1, p['leg_l']), (1, p['leg_r'])):
        x, y = side * HIP[0] + LEG[0] * _s(a) + LEG[1] * _s(b), HIP[1] + LEG[0] * _s(a + 90) + LEG[1] * _s(b + 90)
        low = max(low, p['sx'] * x * _s(p['rot']) + p['sy'] * (y - p['pivot']) * _s(p['rot'] + 90) + p['pivot'] - FEET)
    return max(0.0, HIP[1] + sum(LEG) - FEET - low)
