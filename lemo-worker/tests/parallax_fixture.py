"""Offline Parallax exercise. No network access and no provider credentials required.

The paper-cut artwork, score, water, chimes and Thai script are original fixtures.
eSpeak NG is an optional *test-only* Thai voice with experimental pronunciation.
Run with the worker PYTHONPATH. See docs/parallax/BENCHMARK.md for commands.
"""
import argparse
import ctypes as C
import hashlib
import json
import math
import os
import random
import re
import resource
import shutil
import subprocess
import tempfile
import threading
import time
import wave
from pathlib import Path

import numpy as np
from PIL import Image, ImageColor, ImageDraw

# Each line is an independent spoken beat with a known cue in the recording.
BEATS = [
    ('hook', 'เคยเห็นดาวที่ลอยอยู่กลางสายน้ำไหม', 'ดาว', 'push', 'dissolve', 'water'),
    ('context', 'ก่อนฟ้ามืด เด็กคนหนึ่งพับเรือกระดาษ', 'เรือ', 'pan', 'match', 'none'),
    ('question', 'เขาซ่อนแสงดวงเล็กไว้ในเรือลำนั้น', 'แสง', 'focus', 'cut', 'dust'),
    ('departure', 'แล้วปล่อยให้ลอย ตามทางของสายน้ำ', 'ลอย', 'truck_left', 'motion', 'water'),
    ('turn', 'ลมพัดแรงขึ้น แสงนั้นเริ่มสั่นไหว', 'ลม', 'drift', 'occlusion', 'none'),
    ('wait', 'ในความมืด เขายังเห็นแสงอยู่ไกลไกล', 'แสง', 'tilt', 'dissolve', 'stars'),
    ('reveal', 'ทันใดนั้น แสงอีกดวงก็ลอยตามมา', 'แสง', 'reveal', 'cut', 'fireflies'),
    ('rise', 'จากบ้านอีกหลัง ตรงโค้งน้ำด้านโน้น', 'บ้าน', 'truck_right', 'directional', 'none'),
    ('climax', 'เรือกระดาษนับสิบ ค่อยค่อยลอยมาพบกัน', 'เรือ', 'depth', 'parallax', 'water'),
    ('wonder', 'บนฟ้ามีดาว ในน้ำก็มีดาวเหมือนกัน', 'ฟ้า', 'orbit', 'l_cut', 'stars'),
    ('answer', 'ดาวในน้ำ คือแสงที่เราแบ่งให้กัน', 'แบ่ง', 'hold', 'j_cut', 'fireflies'),
    ('resolution', 'คืนนี้ แม่น้ำทั้งสายจึงสว่างไสว', 'แม่น้ำ', 'pull', 'cut', 'water'),
]
LONG = [
    ('question', 'ถ้าเราส่งความฝันไปกับสายน้ำได้', 'ฝัน'),
    ('context', 'ตอนเย็นที่หมู่บ้านริมฝั่งแม่น้ำ', 'แม่น้ำ'),
    ('context', 'กระดาษหนึ่งแผ่นถูกพับอย่างเบามือ', 'พับ'),
    ('departure', 'เรือออกเดินทาง จากฝั่งที่คุ้นเคย', 'เดินทาง'),
    ('turn', 'เมื่อดวงอาทิตย์ลับแนวเขาไปแล้ว', 'เขา'),
    ('wait', 'ท้องฟ้าเปลี่ยนเป็นสีน้ำเงินเข้ม', 'ท้องฟ้า'),
    ('reveal', 'ที่ปลายฟ้า มีดวงจันทร์มาทักทาย', 'ดวงจันทร์'),
    ('rise', 'หน้าต่างหลายบาน เริ่มมีแสงสว่าง', 'หน้าต่าง'),
    ('climax', 'จากดวงเดียวเป็นสอง จากสองเป็นสิบ', 'สิบ'),
    ('wonder', 'เงาของภูเขา ค่อยค่อยเลือนหายไป', 'ภูเขา'),
    ('answer', 'มองผ่านแสงนั้น เราเห็นเพื่อนบ้าน', 'เพื่อน'),
    ('resolution', 'ดูสิ แสงเล็กเล็กมีพลังแค่ไหน', 'แสง'),
]
RES = {'1K': (756, 1344), '2K': (1530, 2720)}
SAMPLE_RATE = 24000


def package(duration=30, fps=30, resolution='1K', layers='auto'):
    """A minimal worker package. The independent UI and planner have their own tests."""
    if duration not in (30, 60, 120) or fps not in (30, 60):
        raise ValueError('Supported fixture durations are 30, 60 and 120s at 30 or 60 fps')
    board = {
        'version': 1, 'settings': dict(duration=duration, scene_count='auto', layer_count=layers,
            resolution=resolution, style='paper', custom_style='', intensity='medium', camera='auto',
            consistency=True, atmosphere=True, transitions=True, music=True, sfx=True,
            subtitles='word', fps=fps, voice_model='fixture', max_usd=0,
            scene_brain={'provider': 'fixture'}, writing_brain={'provider': 'fixture'}),
        'characters': [], 'style_bible': {'direction': 'Paper lanterns on an indigo river'},
        'scenes': [],
    }
    order = [0, 1, 3, 6, 10, 11] if duration == 30 else list(range(12))
    chosen = [(idx, BEATS[idx]) for idx in order]
    if duration == 120:
        chosen = [pair for i in order for pair in
                  ((i, BEATS[i]), (i, (*LONG[i], BEATS[(i + 2) % 12][3], 'cut', 'none')))]
    for i, (idx, (beat, line, keyword, camera, transition, effect)) in enumerate(chosen):
        n = (3, 4, 5, 6, 4, 3)[i % 6] if layers == 'auto' else int(layers)
        if not 3 <= n <= 6:
            raise ValueError('3–6 layers')
        desc = ['Sunset and water', 'Mountain and clouds', 'River village', 'Boats',
                'Birds', 'Near reeds']
        groups = _groups(n)
        plan = [dict(id='l' + str(j + 1), z=n - j, order=j + 1, description=desc[k[0]],
                     motion='float' if 3 in k else 'drift' if k == [4] else 'sway' if 5 in k else 'none')
                for j, k in enumerate(groups)]
        board['scenes'].append(dict(id='s%02d' % (i + 1), beat=beat, text=line, keyword=keyword,
            start=i * 5., end=i * 5. + 5, duration=5., visual='แม่น้ำและเรือกระดาษ',
            characters=[], prompt='A floating paper boat at dusk', location='river', emotion='wonder',
            camera=camera, transition=transition, effect=effect, layers=plan, fixture_index=idx,
            sfx='A single soft chime' if idx in (0, 3, 6, 8, 10) else '',
            ambience='Gentle river noise', music='Quiet plucked strings'))
    return dict(title_th='ดวงดาวในแม่น้ำ', parallax=board, creative=dict(engine='parallax_25d'),
                script=[{k: scene[k] for k in ('id', 'text', 'beat')} for scene in board['scenes']],
                voice=dict(model_id='fixture', voice_id='espeak-ng-th'))


def _groups(n):
    # Related elements share the same plane in simpler arrangements.
    return {3: [[0, 1, 2], [3, 4], [5]], 4: [[0, 1], [2], [3, 4], [5]],
            5: [[0], [1], [2], [3, 4], [5]], 6: [[0], [1], [2], [3], [4], [5]]}[n]


def _rgb(a, b, t):
    def color(c):
        return ImageColor.getrgb(c) if isinstance(c, str) else c
    return tuple(round(x * (1 - t) + y * t) for x, y in zip(color(a), color(b)))


def artwork(scene, folder, resolution='1K'):
    """Draw a new registered set of opaque and straight-RGBA assets, far to near."""
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    w, h = RES[resolution]
    idx = scene.get('fixture_index', 0)
    rng = random.Random(8142 + idx)
    night = (0.60, 0, 0.09, 0.21, 0.38, 0.64, 0.80, 0.87, 0.97, 1, 1, 0.90)[idx]
    moon_x = [360, 405, 184, 368, 360, 224, 375, 197, 220, 372, 272, 282][idx]
    horizon = [489, 518, 447, 493, 475, 385, 431, 534, 403, 530, 472, 439][idx]
    sky = _rgb('#6C5583', '#131A42', night)
    glow = _rgb('#FFE19C', '#B892AC', night)
    rose = _rgb('#F99B74', '#53598C', night)
    sea = _rgb('#A95665', '#15365C', night)
    ink = _rgb('#432745', '#0A112B', night)
    scale = 2 if resolution == '1K' else 3
    size = (576 * scale, 1024 * scale)
    planes = [Image.new('RGBA', size) for _ in range(6)]

    def draw(layer):
        nonlocal d
        d = ImageDraw.Draw(layer)

    def coords(p):
        return tuple(round(v * scale) for v in p)

    def poly(ps, color):
        d.polygon([coords(p) for p in ps], fill=color)

    def oval(x, y, rx, ry, color):
        d.ellipse(coords((x-rx, y-ry, x+rx, y+ry)), fill=color)

    def stroke(ps, color, width):
        d.line([coords(p) for p in ps], fill=color, width=max(1, round(width*scale)), joint='curve')

    d = None
    draw(planes[0])
    gradient = [(0, sky), (.55*horizon, rose), (horizon-1, glow),
                (horizon, _rgb(rose, sky, .4)), (horizon+160, sea), (1024, ink)]
    for (a, color), (b, end) in zip(gradient, gradient[1:]):
        for y in range(int(a*scale), int(b*scale)):
            d.line((0, y, size[0], y), fill=_rgb(color, end, (y/scale-a)/(b-a)))
    for _ in range(int(25 + 220 * night)):
        x, y = rng.randrange(576), rng.randrange(300)
        r = rng.uniform(.2, 1.55)
        oval(x, y, r, r, _rgb(rose, '#FFEFD0', rng.uniform(.2, .95)))
        if r > 1.49:
            stroke([(x, y-r*3), (x, y+r*3)], '#FFE7B4', .6)
            stroke([(x-r*2, y), (x+r*2, y)], '#FFE7B4', .6)
    my = 182 + math.sin(idx*3.7) * 50
    radius = (68, 111, 93, 66, 77, 74, 92, 85, 66, 84, 108, 94)[idx]
    for j in (4, 3, 2, 1):
        r = radius * (1 + .21*j)
        ring = Image.new('RGBA', size)
        ImageDraw.Draw(ring).ellipse(coords((moon_x-r, my-r, moon_x+r, my+r)), (255, 206, 120, 16))
        planes[0].alpha_composite(ring)
    oval(moon_x, my, radius, radius, '#FFF0CA')
    for _ in range(750):
        x, y = rng.randrange(576), rng.randrange(horizon + 4, 1024)
        base = _rgb(sea, ink, min(1, (y-horizon)/500))
        color = _rgb(base, '#FCA35D' if abs(x-moon_x) < rng.uniform(20, 87) else glow,
                     rng.uniform(.05, .5) * (1-(y-horizon)/650))
        oval(x, y, rng.uniform(2, 31), rng.uniform(.25, 1.4), color)
    for _ in range(96):
        y = rng.randrange(horizon+8, horizon+250)
        oval(moon_x+rng.gauss(0, 15), y, rng.uniform(2, 25), .82,
             _rgb('#FFD37A', sea, (y-horizon)/310))
    draw(planes[1])
    for _ in range(9):
        x, y = rng.randrange(640), rng.randrange(127, 347)
        tint = _rgb(rose, '#FFF4D7', rng.uniform(.13, .52))
        for j in range(5):
            oval(x+j*19, y + 2*math.sin(j), rng.randrange(12, 66), rng.uniform(2, 7), tint)
    for ridge in range(3):
        bottom = horizon + 1 + ridge*9
        ps = [(0, bottom)]
        for x in range(-10, 620, 8):
            y = bottom - (145 - ridge*42) * (1.1 + .43*math.sin(x*.018 + idx + ridge*3)
                       + .2*math.sin(.04*x + idx*3 + ridge)) + rng.uniform(-6, 6)
            ps.append((x, y))
        ps.append((615, bottom))
        poly(ps, _rgb(rose, ink, .30 + .21*ridge))
    draw(planes[2])
    # Distant tree line and warmly lit village, positioned on a different bank in each shot.
    for side in (-1, 1):
        def X(x):
            return x if side == -1 else 576-x
        extent = (246 if (idx % 3 == 0) == (side == 1) else 163) + rng.randrange(-21, 21)
        land = _rgb(ink, sea, .26)
        poly([(X(-40), horizon-44), (X(extent), horizon+25), (X(-40), horizon+59)], land)
        for _ in range(47):
            x = rng.randrange(-20, extent)
            y = horizon + (25*x/extent) - 3
            height = rng.uniform(.09, .7) * (extent-x)
            poly([(X(x-16), y), (X(x), y-height), (X(x+17), y+1)], land)
        for j in range(3 if side == -1 else 4):
            x = X(extent - 34 - j*50)
            y, a = horizon + 19 + rng.randrange(7), rng.uniform(.66, 1.21)
            poly([(x-20*a, y), (x+20*a, y), (x+20*a, y-27*a), (x-20*a, y-27*a)], ink)
            for u in (-12, 0, 12):
                if rng.random() > .27:
                    tint = rng.choice(('#FFAE50', '#FFDF8A', '#E47A47'))
                    oval(x+u*a, y-15*a, 3.1*a, 5.7*a, tint)
                    for _ in range(8):
                        oval(x+u*a+rng.uniform(-4, 4), y+rng.randrange(12, 57),
                             rng.uniform(.8, 4.2), .7, _rgb(sea, tint, rng.uniform(.16, .83)))
            roof = [(x+a*u, y+a*v) for u, v in ((-32,-26), (-17,-30), (0,-58), (16,-30), (32,-26))]
            poly(roof, ink)
            stroke(roof, _rgb(rose, '#FFB056', .62), 1.55)
        if side == (1 if idx % 3 else -1):
            x = X(39 + rng.randrange(42))
            y = horizon - 35
            poly([(x-31,y), (x+31,y), (x,y-152)], ink)
            for j in range(4):
                a = 47-j*8
                yy = y-20-j*24
                poly([(x-a,yy), (x-a*.46,yy-7), (x,yy-35), (x+a*.46,yy-7), (x+a,yy)], ink)
                stroke([(x-a,yy), (x-a*.46,yy-7), (x,yy-35)], '#F59964', 1.5)
            oval(x,y-152, 2, 7, '#F5AC68')
    # A candle-lit paper vessel. Remaining boats are a separate scene motif.
    def boat(x, y, s):
        halo = Image.new('RGBA', size)
        hd = ImageDraw.Draw(halo)
        for j in range(70, 3, -1):
            r = j*s*1.7
            hd.ellipse(coords((x-r, y-65*s-r, x+r, y-65*s+r)), (255, 139, 32, int(125*(1-j/70)**2)))
        planes[3].alpha_composite(halo)
        draw(planes[3])
        for _ in range(48):
            oval(x+rng.gauss(0, 20*s), y+s*rng.uniform(1, 103), s*rng.uniform(2, 25),
                 s*rng.uniform(.4, 1.64), _rgb(sea, '#FFAC50', rng.uniform(.2, .86)))
        def piece(ps, color):
            poly([(x+s*a, y+s*b) for a, b in ps], color)
        piece([(-90,-39), (0,-73), (90,-39), (0,-5)], '#DD7550')
        piece([(-14,-20), (14,-20), (14,-71), (-14,-71)], '#FFBD4F')
        piece([(-10,-68), (-6,-83), (4,-101), (6,-85), (11,-76), (5,-68)], '#FFF4A9')
        oval(x, y-78*s, 4*s, 8*s, '#FFFEED')
        piece([(-111,-56), (0,-20), (56,0), (-60,0)], '#FFCF87')
        piece([(111,-56), (0,-20), (-55,0), (58,0)], '#FFF5D5')
        piece([(-56,0), (0,-20), (12,0)], '#F39D54')
        stroke([(x-59*s,y), (x+58*s,y)], '#DE7545', 3*s)
    count = [3, 0, 0, 0, 0, 0, 1, 3, 9, 8, 6, 12][idx]
    for j in range(count):
        boat(76+(j*151)%444, horizon+57+(j*33)%78, .16 + .02*(j%8))
    boat([260, 280, 255, 343, 241, 362, 168, 320, 267, 332, 279, 271][idx],
         [616, 666, 639, 668, 639, 570, 640, 643, 617, 648, 638, 622][idx],
         [.89, 1.36, 1.88, 1.14, 1.04, .47, .85, .84, .94, .69, 1.55, .74][idx])
    draw(planes[4])
    for j in range(6):
        x = 123+46*j + rng.randrange(-25, 25)
        y = 267 + rng.randrange(-40, 67)
        a = rng.uniform(.48, 1.3)
        poly([(x+a*u, y+a*v) for u,v in
              ((-19,-8), (-9,-8), (0,-1), (7,-7), (20,-10), (11,-4), (0,4), (-8,-3))], ink)
    draw(planes[5])
    # Frame the open centre with arching reeds and painterly foreground accents.
    for side in (-1, 1):
        for j in range(32):
            x0 = rng.uniform(-68, 150)
            x1 = x0 + rng.uniform(-90, 69)
            y1 = rng.uniform(613, 992) + max(0, x1)*.9
            a = rng.uniform(5, 21)
            ps = []
            for k in range(21):
                t = k/20
                x = (1-t)**2*x0 + 2*(1-t)*t*(x0-55) + t*t*x1
                y = 1060 + t*(y1-1060)
                r = a*math.sin(t*math.pi)
                ps.append((x, y, r))
            poly([((x+r*i) if side == -1 else 576-(x+r*i), y) for i in (-1,1)
                 for x,y,r in ps[::i]], _rgb('#050B23', '#194050', rng.uniform(.03, .87)))
        for j in range(32):
            x, y = rng.uniform(-40, 120), rng.randrange(706, 1066)
            x = x if side < 0 else 576-x
            r = rng.uniform(.5, 3.3)
            oval(x, y, r, r, rng.choice(('#FFD376', '#FFC972', '#E68256')))
    paths = []
    composite = Image.new('RGBA', (w, h))
    for i, group in enumerate(_groups(len(scene['layers']))):
        layer = planes[group[0]]
        for j in group[1:]:
            layer.alpha_composite(planes[j])
        if layer.size != (w, h):
            layer = layer.resize((w, h), Image.Resampling.LANCZOS)
        path = folder / f'l{i+1}.png'
        layer.save(path, compress_level=2)
        paths.append(str(path))
        composite.alpha_composite(layer)
    main = folder / 'main.png'
    composite.convert('RGB').save(main, compress_level=2)
    return str(main), paths


class FixtureContext:
    def __init__(self, pkg, folder):
        self.pkg, self.folder, self.r = pkg, Path(folder), {}

    def path(self, *parts):
        p = self.folder.joinpath(*parts)
        p.parent.mkdir(exist_ok=True, parents=True)
        return str(p)

    def fetch(self, key, local):
        return str(key)


def _thai_voice():
    # espeak-ng C API (Synchronous mode). Read word markers directly from the
    # recording, then interpolate character times *within* each marked word.
    import espeakng_loader as ng

    class Event(C.Structure):
        _fields_ = [('type', C.c_int), ('uid', C.c_uint), ('pos', C.c_int),
                    ('length', C.c_int), ('time', C.c_int), ('sample', C.c_int),
                    ('data', C.c_void_p), ('id', C.c_uint64)]

    lib = ng.load_library()
    hz = lib.espeak_Initialize(2, 0, ng.get_data_path().encode(), 0)
    if hz <= 0 or lib.espeak_SetVoiceByName(b'th'):
        raise RuntimeError('Thai eSpeak NG voice unavailable')
    chunks, markers = [], {}

    @C.CFUNCTYPE(C.c_int, C.POINTER(C.c_short), C.c_int, C.POINTER(Event))
    def callback(wav, n, events):
        if wav and n:
            chunks.append(np.ctypeslib.as_array(wav, (n,)).copy())
        j = 0
        while events and events[j].type:
            e = events[j]
            if e.type == 1:
                markers[e.pos - 1] = e.time / 1000
            j += 1
        return 0

    lib.espeak_SetSynthCallback(callback)

    def say(text):
        encoded = text.encode('utf-8')
        rate = 140
        for _ in range(3):
            chunks.clear()
            markers.clear()
            lib.espeak_SetParameter(1, rate, 0)
            # Keep the callback in this closure while C synthesis is running.
            if not callback or lib.espeak_Synth(encoded, len(encoded)+1, 0, 1, 0, 1, None, None):
                raise RuntimeError('Fixture voice synthesis failed')
            data = np.concatenate(chunks).astype(np.float32)
            if 3.5*hz <= len(data) < 4.8*hz:
                break
            rate = min(255, max(93, round(rate * len(data) / (hz*4.1))))
        seconds = min(4.76, len(data) / hz)
        samples = np.interp(np.arange(round(seconds*SAMPLE_RATE)) * len(data) / (seconds*SAMPLE_RATE),
                            np.arange(len(data)), data)
        if not markers or len(samples) < SAMPLE_RATE or abs(samples).max() == 0:
            raise ValueError('Invalid fixture narration')
        markers.setdefault(0, 0.)
        markers[len(text)] = len(data)/hz
        indexes = sorted(markers)
        times = np.interp(np.arange(len(text)+1), indexes, [markers[i] for i in indexes])
        return samples * (.65/abs(samples).max()), times * (seconds*hz/len(data))

    return say


def _wav(path, samples):
    with wave.open(path, 'wb') as wav:
        wav.setparams((1, 2, SAMPLE_RATE, 0, 'NONE', 'not compressed'))
        wav.writeframes(np.int16(np.clip(samples, -.95, .95)*32767).tobytes())
    return path


def _music(seconds):
    """An original repeating bass line, with variations and soft bell overtones."""
    result = np.zeros(seconds*SAMPLE_RATE)
    notes = (50, 57, 66, 69, 62, 69, 66, 64, 47, 54, 62, 66, 71, 69, 64, 62,
             43, 50, 59, 62, 66, 69, 74, 71, 45, 52, 61, 64, 69, 66, 64, 57)
    for j in range(int(seconds/.625)):
        f = 440 * 2 ** ((notes[j % len(notes)]-69)/12)
        start = round(j*.625*SAMPLE_RATE)
        sink = result[start:start+3*SAMPLE_RATE]
        t = np.arange(len(sink))/SAMPLE_RATE
        env = (1-np.exp(-68*t))*np.exp(-1.9*t)
        phase = 2*np.pi*f*t
        sink += .16*env*(np.sin(phase) + .2*np.sin(phase*2.004) + .1*np.sin(phase*3.01))
    result[-SAMPLE_RATE:] *= np.linspace(1, 0, SAMPLE_RATE)
    return result


def write_audio(ctx):
    """Make real PCM assets and cue points in the same format as prepare_audio."""
    board = ctx.pkg['parallax']
    duration = board['settings']['duration']
    voice = np.zeros(SAMPLE_RATE * duration)
    say = _thai_voice()
    text, starts, ends = '', [], []
    for scene in board['scenes']:
        samples, knots = say(scene['text'])
        begin = scene['start'] + .12
        offset = round(begin * SAMPLE_RATE)
        voice[offset:offset+len(samples)] = samples
        if text:
            text += ' '
            starts.append(ends[-1])
            ends.append(begin)
        text += scene['text']
        starts.extend((begin + knots[:-1]).tolist())
        ends.extend((begin + knots[1:]).tolist())
    alignment = ctx.path('audio', 'words.json')
    Path(alignment).write_text(json.dumps(dict(text=text, start=starts, end=ends,
        boundaries=[s['start'] for s in board['scenes']] + [duration]), ensure_ascii=False), encoding='utf8')
    t = np.arange(SAMPLE_RATE*2)/SAMPLE_RATE
    bell = .23*(np.sin(t*2*np.pi*880)+.3*np.sin(t*2*np.pi*1320))*np.exp(-3.5*t)*(1-np.exp(-200*t))
    chime = _wav(ctx.path('audio', 'chime.wav'), bell)
    noise = np.random.default_rng(365).standard_normal(SAMPLE_RATE*5)
    breeze = np.convolve(noise, np.hanning(39)/39, mode='same')
    river = _wav(ctx.path('audio', 'river.wav'), .33*breeze)
    assets = dict(narration_key=_wav(ctx.path('audio', 'thai.wav'), voice),
                  alignment_key=alignment, narration_duration=duration,
                  music_key=_wav(ctx.path('audio', 'music.wav'), _music(duration)),
                  ambience={s['id']: river for s in board['scenes'] if s['ambience']},
                  sfx={s['id']: chime for s in board['scenes'] if s['sfx']})
    ctx.r['GENERATING_AUDIO'] = assets
    return assets


def _cpu():
    return sum(t for who in (resource.RUSAGE_SELF, resource.RUSAGE_CHILDREN)
               for t in resource.getrusage(who)[:2])


def _rss(pid):
    import contextlib
    total = 0
    with contextlib.suppress(OSError, ValueError, IndexError):
        root = Path('/proc') / str(pid)
        total += int((root / 'statm').read_text().split()[1]) * os.sysconf('SC_PAGE_SIZE')
        for task in (root/'task').iterdir():
            for child in (task / 'children').read_text().split():
                total += _rss(int(child))
    return total


class Monitor:
    """Sample total resident bytes and workspace files. Linux only."""
    def __init__(self, folder):
        self.folder = folder
        self.disk = self.ram = 0
        self.cpu = _cpu()
        self.start = time.monotonic()
        self.done = threading.Event()
        self.thread = threading.Thread(target=self.sample, daemon=True)
        self.thread.start()

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.done.set()
        self.thread.join()

    def sample(self):
        while True:
            self.ram = max(self.ram, _rss(os.getpid()))
            try:
                self.disk = max(self.disk, sum(f.stat().st_size for f in self.folder.rglob('*') if f.is_file()))
            except FileNotFoundError:
                pass  # A temp file may be removed during sampling.
            if self.done.wait(.25):
                return

    def result(self):
        return dict(wall_s=round(time.monotonic()-self.start, 2), cpu_s=round(_cpu()-self.cpu, 2),
                    sampled_rss_mib=round(self.ram/2**20, 2), disk_mib=round(self.disk/2**20, 2),
                    cpu_affinity=len(os.sched_getaffinity(0)))


def _check_delivery(video, fps, secs):
    """Validate every presentation timestamp and every exported caption interval."""
    frames = subprocess.check_output([
        'ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time',
        '-of', 'csv=p=0', str(video)], text=True, timeout=30)
    pts = sorted(float(x) for x in frames.split())
    if len(pts) != fps*secs or any(abs(a-i/fps) > .00001 for i, a in enumerate(pts)):
        raise AssertionError('Nonuniform or missing video presentation timestamps')

    def seconds(stamp):
        h, m, s = stamp.replace(',', '.').split(':')
        return float(s)+int(m)*60+int(h)*3600

    text = video.with_suffix('.mp4.srt').read_text(encoding='utf-8')
    cues = re.findall(r'([\d:,]+) --> ([\d:,]+)\n([^\n]+)', text)
    last = 0
    for start, stop, line in cues:
        a, b = seconds(start), seconds(stop)
        if not last <= a < b <= secs or not re.search('[ก-๙]', line):
            raise AssertionError('Invalid Thai caption or overlapping captions')
        last = b
    if len(cues) < secs // 5:
        raise AssertionError('Missing subtitle cues')
    return len(cues)


def _probe(video, fps, secs):
    rows = json.loads(subprocess.check_output(
        ['ffprobe', '-v', 'error', '-show_streams', '-of', 'json', str(video)], timeout=30))['streams']
    vis, sound = [next(r for r in rows if r['codec_type'] == k) for k in ('video', 'audio')]
    if int(vis['nb_frames']) != fps*secs or max(abs(float(r['duration'])-secs) for r in rows) > 1/fps:
        raise AssertionError('AV duration mismatch')
    return dict(thai_cues=_check_delivery(video, fps, secs), size=[vis['width'], vis['height']], frames=int(vis['nb_frames']),
                video=vis['codec_name'], audio=sound['codec_name'],
                video_s=vis['duration'], audio_s=sound['duration'], bytes=video.stat().st_size,
                sha256=hashlib.sha256(video.read_bytes()).hexdigest())


def exercise(output, duration, fps, resolution, size, keep=False):
    # Preload assets and media libraries before starting measurements.
    from lemo_worker.parallax import renderer, audio

    output.mkdir(parents=True, exist_ok=True)
    with (tempfile.TemporaryDirectory(prefix=f'test-{duration}-', dir=output, delete=not keep) as root,
          Monitor(Path(root)) as meter):
        folder = Path(root)
        output_mp4 = folder / 'fixture.mp4'
        pkg = package(duration, fps, resolution)
        ctx = FixtureContext(pkg, folder)
        write_audio(ctx)
        clock = audio.timeline(ctx)
        clips, scene_stats = [], []
        scenes = pkg['parallax']['scenes']
        for i, (scene, segment) in enumerate(zip(scenes, clock, strict=True)):
            start = time.monotonic()
            base = folder / scene['id']
            main, paths = artwork(scene, base, resolution)
            generated = time.monotonic()
            qa = renderer.validate_layers(main, paths, scene, str(base/'composite.png'))
            verified = time.monotonic()
            frames = round(segment['end']*fps) - round(segment['start']*fps)
            cue = (segment['cue'] - segment['start']) / (segment['end'] - segment['start'])
            clip = str(base / 'clip.mp4')
            render = renderer.render_scene(scene, paths, clip, frames, fps, size=size, cue=cue, seed=i)
            clips.append(clip)
            stats = dict(id=scene['id'], layers=len(paths), source_bytes=sum(Path(p).stat().st_size for p in [main, *paths]),
                         generate_s=round(generated-start, 3), validation_s=round(verified-generated, 3),
                         render_s=round(time.monotonic()-verified, 3), composite_mae=qa['mae'], rendered=render)
            scene_stats.append(stats)
            print(json.dumps(stats), flush=True)
        before_mix = time.monotonic()
        final = audio.compose(ctx, clock, clips, str(output_mp4), size=size)
        compose_s = round(time.monotonic()-before_mix, 3)
        result = dict(source=resolution, duration=duration, fps=fps, scene_stats=scene_stats, mix_qa=final,
                      compose_s=compose_s, probe=_probe(output_mp4, fps, duration), **meter.result())
        for suffix in ['.mp4', '.mp4.srt']:
            shutil.copyfile(folder/('fixture'+suffix), output/(str(duration)+suffix))
        (output/f'{duration}.json').write_text(json.dumps(result, indent=2))
        print(json.dumps({k: v for k, v in result.items() if k != 'scene_stats'}), flush=True)
        return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--duration', type=int, choices=(30, 60, 120), default=30)
    parser.add_argument('--fps', type=int, choices=(30, 60), default=30)
    parser.add_argument('--resolution', choices=('1K','2K'), default='1K')
    parser.add_argument('--width', type=int, choices=(270, 540, 1080), default=1080)
    parser.add_argument('--keep', action='store_true', help='Retain intermediate assets after success')
    args = parser.parse_args()
    exercise(args.output.resolve(), args.duration, args.fps, args.resolution,
             (args.width, args.width*16//9), args.keep)
