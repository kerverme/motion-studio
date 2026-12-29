"""The movements a scene can ask for: each one is drawn, comes to rest and keeps the words readable; scenes without any stay as they were."""
import ast, contextlib, inspect, itertools, json, math, re, sys, tempfile, unittest
from pathlib import Path
from unittest import mock
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter
from engine import acts, artkit, characters, core, cuts, gauges, moves, render, templates
from motion_worker.artcheck import FRAMES, check
from motion_worker.motion_metrics import capture_motion
from motion_worker.preview import scene_code

API = Path(__file__).resolve().parents[2] / 'api' / 'src'
PLAIN = 'def draw(c,t,p):\n  c.rect(240,900,600,300,"teal")'
EMPTY = 'def draw(c,t,p):\n  c.grad("blue","blue")'
# As the instructions ask for it: arms and legs with c.limb, the head last.
PORTRAIT = '''def draw(c,t,p):
  for part, x in (("leg_l", -34), ("leg_r", 34)):
    x2, y2, a = c.limb(part, x, 214, rgb(50,60,120), 46)
    c.ellipse(x2, y2, 34, 18, "black")
  x2, y2, a = c.limb("arm_l", -62, 128, "orange", 38)
  c.circle(x2, y2, 22, rgb(236,190,150))
  c.rect(-72, 92, 144, 146, "orange", 40)
  x2, y2, a = c.limb("arm_r", 62, 128, "orange", 38)
  c.circle(x2, y2, 22, rgb(236,190,150))
  c.circle(0, 0, 100, rgb(236,190,150))
  c.circle(-34, -6, 4 if c.mood == "sleep" else 11, "black")
  c.circle(34, -6, 4 if c.mood == "sleep" else 11, "black")'''
STIFF = 'def draw(c,t,p):\n  c.rect(-72,92,144,270,"orange",40)\n  c.circle(0,0,100,rgb(236,190,150))\n  c.circle(34,-6,11,"black")'
LINE = {'text': 'ปีนต่อไหวไหม', 'at': 'สอง'}
GRAPHICS = [{'type': 'illustration'}, {'type': 'hook', 'lines': [{'text': 'หนาวมาก'}, LINE]}, {'type': 'number', 'value': 8849, 'at': 'หนึ่ง', 'label': {'text': 'เมตร', 'at': 'สาม'}},
            {'type': 'compare', 'items': [{'label': 'ก่อน', 'value': 3, 'at': 'หนึ่ง'}, {'label': 'หลัง', 'value': 1, 'at': 'สาม'}]}, {'type': 'list', 'items': [LINE, {**LINE, 'at': 'สาม'}]},
            {'type': 'truth', 'statement': LINE, 'verdict': False, 'verdict_text': 'ยังไม่แน่', 'verdict_at': 'สี่'},
            {'type': 'chat', 'title': 'เพื่อน', 'messages': [{**LINE, 'from': 'left'}, {**LINE, 'at': 'สาม', 'from': 'right'}]},
            {'type': 'icons', 'items': [{'icon': 'book', 'label': 'อ่าน', 'at': 'หนึ่ง'}, {'icon': 'brain', 'label': 'คิด', 'at': 'สาม'}]}, {'type': 'outro', 'lines': [LINE], 'icon_at': 'สาม'}]
WORDS = 'หนึ่ง สอง สาม สี่'


@contextlib.contextmanager
def clip(scenes, style='classic', cast=(), presentation=1, art='', first=.3, words=WORDS):
    """A clip whose scenes last 4 seconds each; the first of the four words comes at second `first`, the next ones .9 s apart."""
    script = [{'id': f's{i}', 'text': words} for i in range(len(scenes))]
    spec = {'presentation_version': presentation, 'strict_art': True, 'opening_frame_cover': True, 'cast': list(cast), 'art': art, 'script': script, 'text': {s['id']: s['text'] for s in script},
            'scenes': [{'seg': f's{i}', 'type': 'custom', 'code': PLAIN, 'bg': ('sky', 'sun')[i % 2], 'headline': {'text': 'ขึ้นยอดเขา'}, 'graphic': GRAPHICS[0], **sc} for i, sc in enumerate(scenes)]}
    lines = [{'id': s['id'], 's': 4 * i + .2, 'e': 4 * i + 4, 'phrases': [{'text': words, 's': 4 * i + .2, 'e': 4 * i + 4, 'words': [{'w': w, 's': 4 * i + first + k * .9, 'e': 4 * i + first + .8 + k * .9} for k, w in enumerate(words.split())]}]}
             for i, s in enumerate(script)]
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / 'scenes.py'
        path.write_text(scene_code(spec), encoding='utf-8')
        yield render.load_episode_module(str(path), lines, 4 * len(scenes) + .4, '', style)


def far(a, b):
    """Mean difference of two pictures, 0..255."""
    return float(np.abs(np.asarray(a.convert('RGB'), np.int16) - np.asarray(b.convert('RGB'), np.int16)).mean())


def ink(im, colour, near=60):
    """Where a picture has this colour, as rows and columns of True."""
    return np.abs(np.asarray(im.convert('RGB'), np.int16) - colour[:3]).sum(axis=2) < near


def around(there):
    """(left, top, right, bottom) of the places that are True, or None."""
    rows, columns = np.flatnonzero(there.any(axis=1)), np.flatnonzero(there.any(axis=0))
    return (int(columns[0]), int(rows[0]), int(columns[-1]), int(rows[-1])) if len(rows) else None


def picture(a, b):
    im = Image.new('RGB', (core.W, core.H), a)
    d = ImageDraw.Draw(im)
    for i in range(0, core.H, 240):
        d.ellipse((60 + i % 700, i, 360 + i % 700, i + 200), fill=b)
    return im


class NamesTests(unittest.TestCase):
    def test_the_api_offers_exactly_what_this_engine_draws(self):
        source = (API / 'motion-language.ts').read_text(encoding='utf-8')
        for const, known in (('CUTS', cuts.CUTS), ('MOVES', moves.MOVES), ('CAMERAS', moves.CAMERAS), ('ACTS', acts.ACTS), ('GAUGES', gauges.KINDS)):
            offered = re.findall(r"'([a-z]+)'", re.search(rf'export const {const} = \[(.*?)\] as const', source, re.S).group(1))
            self.assertEqual(sorted(offered), sorted(known), const)

    def test_the_instructions_name_the_arguments_in_the_order_of_the_engine(self):
        source = (API / 'studio.ts').read_text(encoding='utf-8')
        for name in ('grad', 'rect', 'circle', 'ellipse', 'poly', 'blob', 'line', 'path', 'arc', 'text', 'person', 'meter', 'cat', 'limb'):
            # The line that explains the method, not a call in an example or in a hint.
            written = max(re.findall(rf'\bc\.{name}\(((?:[^()]|\([^()]*\))*)\)', source), key=lambda arguments: arguments.count('='))
            known = list(inspect.signature(getattr(artkit.Canvas, name)).parameters.values())[1:]
            by_name = False
            for i, argument in enumerate(re.split(r',\s*(?![^\[(]*[\])])', written)):
                with self.subTest(method=name, argument=argument):
                    word, _, default = argument.partition('=')
                    if argument == '*':
                        by_name = True
                    elif word.isidentifier():
                        self.assertIn(word, [k.name for k in known])
                        if not by_name:
                            self.assertEqual(word, known[i].name, 'given without its name it would be read as something else')
                        used = next(k for k in known if k.name == word).default
                        if default and used is not None:
                            self.assertEqual(ast.literal_eval(default), used)

    def test_the_instructions_promise_only_acts_that_exist(self):
        source = (API / 'studio.ts').read_text(encoding='utf-8')
        promised = re.search(r'only then can the figure ([a-z, ]+)\.', source).group(1)
        self.assertLessEqual(set(re.findall(r'[a-z]+', promised)) - {'or'}, set(acts.ACTS))

    def test_the_instructions_say_with_which_movements_a_number_does_not_count(self):
        source = (API / 'presentation.ts').read_text(encoding='utf-8')
        named = re.search(r'\(with ([a-z, ]+) it is there at once\)', source).group(1)
        self.assertEqual(set(re.findall(r'[a-z]+', named)) - {'or'}, {name for name in moves.MOVES if moves.counting(name)[1] <= .2})

    def test_the_example_of_the_instructions_is_drawn_without_an_error(self):
        source = (API / 'studio.ts').read_text(encoding='utf-8')
        art, code = (re.search(rf'^{name}: (def .*)$', source, re.M).group(1).replace('\\\\n', '\n').replace('\\n', '\n') for name in ('art', 'scene code'))
        self.assertIn('key(t,', code)
        result = check({'presentation_version': 1, 'strict_art': True, 'script': [{'id': 's0', 'text': 'แล้ว ลิง ก็โผล่มา'}], 'cast': [{'name': 'ตั้ม', 'portrait_code': PORTRAIT}], 'art': art,
                        'scenes': [{'seg': 's0', 'type': 'custom', 'code': code, 'headline': {'text': 'ลิงมาแล้ว'}, 'graphic': {'type': 'illustration'}, 'motion': {'verb': 'show', 'enter': 'curtain'}}]})
        self.assertEqual(result['scenes'][0]['errors'], [])
        self.assertEqual(len(result['scenes'][0]['frames']), 2)


class CutTests(unittest.TestCase):
    def test_every_cut_fills_the_frame_and_ends_on_the_new_picture(self):
        old, new = picture((60, 170, 230), (250, 220, 90)), picture((240, 150, 120), (80, 200, 140))
        middle = {}
        for k, name in enumerate(cuts.CUTS):
            with self.subTest(cut=name):
                steps = {u: cuts.between(name, lambda: old, lambda: new, u, k) for u in (.02, .45, .7, .99, 1)}
                for im in steps.values():
                    self.assertEqual((im.size, im.getchannel('A').getextrema()), ((core.W, core.H), (255, 255)))
                    self.assertLess((np.asarray(im.convert('L')) < 20).mean(), .5, 'the check of the finished clip calls more than this a black picture')
                self.assertLess(far(steps[1], new), 3)
                self.assertLess(far(steps[.99], new), 3, 'no jump at the end')
                self.assertGreater(max(min(far(im, old), far(im, new)) for im in steps.values()), 4, 'something can be seen between the two pictures')
                middle[name] = [np.asarray(steps[u].resize((135, 240)).convert('RGB'), np.int16) for u in (.02, .45, .7)]
                self.assertLessEqual(cuts.CUTS[name][0], .7, 'the narration has already begun')
        for a, b in itertools.combinations(middle, 2):
            self.assertGreater(max(np.abs(x - y).mean() for x, y in zip(middle[a], middle[b])), 4, f'{a} looks like {b}')

    def test_the_cut_of_a_scene_shows_both_pictures_in_every_style(self):
        for style, names in (('classic', list(cuts.CUTS)), ('comic', ['pan', 'climb', 'tear'])):
            with clip([{}] + [{'motion': {'enter': name}} for name in names], style) as mod:
                for i, name in enumerate(names, 1):
                    with self.subTest(style=style, cut=name):
                        start, picture_only = core.STARTS[i], lambda t: render.frame(mod, t).crop((0, 200, 1080, 1300))
                        old, new = picture_only(start - .02), picture_only(start + 1.5)
                        self.assertGreater(max(min(far(im, old), far(im, new)) for im in (picture_only(start + u * cuts.CUTS[name][0]) for u in (.08, .5))), 3)
                        first, last = (picture_only(start + u * cuts.CUTS[name][0]) for u in (.02, .99))
                        if name not in ('cut', 'quake'):      # the first shows the new scene at once, the second begins with a white flash
                            self.assertLess(far(first, old), far(first, new), 'it begins with the scene before')
                        self.assertLess(far(last, new), far(last, old))

    def test_every_cut_takes_its_own_time_and_a_scene_without_one_keeps_the_round_one(self):
        quick, *_, slow = sorted(set(cuts.CUTS) - {'cut', 'iris'}, key=lambda name: (cuts.CUTS[name][0], name))
        look = [{'code': f'def draw(c,t,p):\n  c.grad("{colour}","{colour}")', 'headline': None} for colour in ('blue', 'orange', 'blue', 'orange')]
        with clip([look[0], {**look[1], 'motion': {'enter': slow}}, {**look[2], 'motion': {'enter': quick}}, look[3]]) as mod:
            def new(k, x):
                """The share of the new scene in the picture x seconds after its beginning, between the tag of the series and the spoken line."""
                return ink(render.frame(mod, core.STARTS[k] + x).crop((0, 160, 1080, 1300)), artkit.NAMES[('blue', 'orange')[k % 2]], 30)
            for k, name in ((1, slow), (2, quick)):
                seconds = cuts.CUTS[name][0]
                self.assertLess(new(k, .5 * seconds).mean(), 1, name)
                self.assertEqual(new(k, seconds + .01).mean(), 1, name)
            opening = new(3, .1)
            self.assertTrue(opening[740, 540] and not opening[[0, 0, -1, -1], [0, -1, 0, -1]].any() and .02 < opening.mean() < .9)

    def test_a_cut_in_stop_motion_draws_every_picture_once_and_none_from_before_its_scene(self):
        """The clip asks for 30 frames a second, the style draws 12, and a scene begins between two drawings."""
        asked = []
        def drawn(mod, sid, t):
            asked.append((sid, t))
            return Image.new('RGBA', (core.W, core.H), (90, 120, 200, 255))
        with clip([{}, {'motion': {'enter': 'climb'}}], 'claymation') as mod, mock.patch.object(render, 'scene_frame', drawn):
            start, seconds = core.STARTS[1], cuts.CUTS['climb'][0]
            for k in range(math.ceil(seconds * 30) + 3):
                render.frame(mod, start + k / 30)
        self.assertEqual({sid for sid, _ in asked}, {'s0', 's1'})
        self.assertEqual(len(asked), len(set(asked)), 'the same picture is not drawn again for the next frame')
        self.assertGreaterEqual(min(t for sid, t in asked if sid == 's1'), start)

    def test_a_drawing_that_is_shown_again_has_no_words_of_the_frame_before(self):
        """The spoken word changes while the style still holds the same drawing."""
        times, scenes = (1.19, 1.21), [{'motion': {'enter': 'cut', 'text': 'slam'}}]
        self.assertEqual(*(render.styles.hold_time('claymation', t) for t in times))
        with clip(scenes, 'claymation') as mod:
            before, after = (render.frame(mod, t) for t in times)
        with clip(scenes, 'claymation') as mod:
            alone = render.frame(mod, times[1])
        self.assertGreater(far(before, alone), 0)
        self.assertIsNone(ImageChops.difference(after.convert('RGB'), alone.convert('RGB')).getbbox())

    def test_the_drawings_of_the_clip_before_are_forgotten(self):
        """The scenes of the next clip in the same process have the same names and begin at the same times."""
        seen = []
        for colour in ('red', 'blue'):
            with clip([{'code': f'def draw(c,t,p):\n  c.grad("{colour}","{colour}")', 'headline': None, 'motion': {'enter': 'cut'}}], 'claymation') as mod:
                seen.append(render.frame(mod, 2))
        self.assertGreater(far(*seen), 30)


class MoveTests(unittest.TestCase):
    def at(self, name, x, words=True, i=0):
        im = templates.tblock('ขึ้นยอดเขา สูงมาก', 88, 960, 800, templates.WHITE, 9, templates.INK, 2)
        out = Image.new('RGBA', (core.W, 900), (0, 0, 0, 0))
        moves.show(out, im, 540, 450, x, name, i, 0, im.info['words'] if words else None)
        return out.getchannel('A')

    def test_every_move_can_be_seen_and_comes_to_rest_at_its_place(self):
        rest = Image.new('RGBA', (core.W, 900), (0, 0, 0, 0))
        im = templates.tblock('ขึ้นยอดเขา สูงมาก', 88, 960, 800, templates.WHITE, 9, templates.INK, 2)
        core.comp(rest, im, 540 - im.width / 2, 450 - im.height / 2)
        rest = rest.getchannel('A')
        whole, box = np.asarray(rest, np.float32).sum(), rest.getbbox()
        started = {}
        for name, words, i in itertools.product(moves.MOVES, (True, False), (0, 1)):
            with self.subTest(move=name, words=words, number=i):
                self.assertIsNone(self.at(name, -.01, words, i).getbbox(), 'nothing before the cue')
                self.assertGreater(np.abs(np.asarray(self.at(name, .06, words, i), np.float32) - np.asarray(rest, np.float32)).sum(), .1 * whole, 'it moves')
                for x, room in ((.8, 34), (2.6, 16), (5, 16)):
                    now = self.at(name, x, words, i)
                    self.assertAlmostEqual(np.asarray(now, np.float32).sum() / whole, 1, delta=.16)
                    for a, b in zip(now.getbbox(), box):
                        self.assertLessEqual(abs(a - b), room, f'{x} s: {now.getbbox()} instead of {box}')
            if words and i == 0:
                started[name] = np.concatenate([np.asarray(self.at(name, x), np.int16)[::4, ::4] for x in (.05, .12, .22)])
        for a, b in itertools.combinations(started, 2):
            self.assertGreater(np.abs(started[a] - started[b]).mean(), .4, f'{a} looks like {b}')

    def test_cards_move_as_they_are_told_and_come_from_both_sides(self):
        def card(name, x, i=0):
            out = Image.new('RGBA', (core.W, 900), (0, 0, 0, 0))
            moves.show(out, templates.card(700, 160), 540, 450, x, name, i)
            return out.getchannel('A')
        for name, (_, same) in moves.WORDS.items():
            with self.subTest(move=name):
                for x in (.05, .12, .2):
                    self.assertIsNone(ImageChops.difference(card(name, x), card(same, x)).getbbox())
                if same != 'pop':
                    self.assertIsNotNone(ImageChops.difference(card(name, .12), card('pop', .12)).getbbox())
        for name in ('dash', 'push', 'deal'):
            left, right = (np.asarray(card(name, .06, i), np.float32) for i in (0, 1))
            with self.subTest(move=name):
                self.assertGreater(np.abs(left - right).mean(), 1)
                self.assertLess(np.abs(left - right[:, ::-1]).mean(), 1, 'the other way round')

    def test_a_text_that_was_moved_word_by_word_is_the_same_text(self):
        """The words are drawn one by one while they move, and as one block when they rest: that must not show."""
        for text, size, weight, colour, lines in (('ขึ้นยอดเขา สูงมาก', 88, 800, templates.WHITE, 2), ('ชื่อนี้มีกี่คน? ลองนับดูกัน!', 118, 900, templates.YEL, 2), ('8,849 เมตร', 74, 900, templates.WHITE, 1)):
            im = templates.tblock(text, size, 960, weight, colour, 10, templates.INK, lines)
            block, there = Image.new('RGBA', (core.W, 700), (0, 0, 0, 0)), Image.new('RGBA', (core.W, 700), (0, 0, 0, 0))
            core.comp(block, im, 540 - im.width / 2, 350 - im.height / 2)
            moves._each(there, im.info['words'](), 540, 350, 0, lambda k, n: (0, 0, 1, 1, 0, 1, 1))
            # No word is more than one pixel away from its place in the block. (In the block the border of a line may touch the letters above it.)
            low, high = (np.asarray(block.filter(near), np.int16) for near in (ImageFilter.MinFilter(3), ImageFilter.MaxFilter(3)))
            now = np.asarray(there, np.int16)
            self.assertLess(((now < low - 60) | (now > high + 60)).any(axis=2).sum(), .002 * (np.asarray(im)[..., 3] > 0).sum(), text)

    def test_the_first_frame_shows_the_whole_title_whatever_its_movement(self):
        def title(motion):
            with clip([{'graphic': GRAPHICS[1], 'headline': None, 'motion': motion}]) as mod:
                a = np.asarray(render.scene_frame(mod, 's0', 0).convert('RGB').crop((0, 440, 1080, 760)), np.int16)
            return int((a.min(axis=2) > 235).sum())
        plain = title(None)
        for name in moves.MOVES:
            with self.subTest(move=name):
                self.assertAlmostEqual(title({'text': name, 'enter': 'climb', 'camera': 'push'}) / plain, 1, delta=.14)

    def test_words_wait_until_the_old_picture_is_half_gone(self):
        enter = max(cuts.CUTS, key=lambda name: cuts.CUTS[name][0])
        for name, words in (('title', {}), ('line below', {'headline': None, 'sub': {'text': 'ช้าลงแล้ว', 'at': 0}}), ('big words', {'headline': None, 'graphic': {'type': 'hook', 'lines': [{'text': 'หนาวมาก'}]}})):
            with self.subTest(words=name), clip([{}, {'bg': 'sky', **words, 'motion': {'enter': enter, 'text': 'rise'}}]) as mod:
                start, half = core.STARTS[1], .5 * cuts.CUTS[enter][0]
                shown = [int((ink(render.scene_frame(mod, 's1', start + x), templates.WHITE) | ink(render.scene_frame(mod, 's1', start + x), templates.YEL)).sum()) for x in (.02, half - .02, half + .2)]
                self.assertEqual(shown[:2], [0, 0])
                self.assertGreater(shown[2], 3000)
        with clip([{}, {}]):
            for a in (0, 'หนึ่ง', None):
                self.assertEqual(templates.cue('s1', {}, a), templates.at('s1', a), 'a scene without movements waits for nothing, as before')
        with clip([{'headline': None, 'sub': {'text': 'ช้าลงแล้ว', 'at': 0}, 'motion': {'enter': enter, 'text': 'rise'}}]) as mod:
            shown = [int(ink(render.scene_frame(mod, 's0', x), templates.YEL).sum()) for x in (core.SEG['s0']['s'] + .4, 3)]
        self.assertGreater(shown[0], .8 * shown[1], 'nothing comes before the opening scene, so its words wait for nothing')

    def test_the_first_part_of_every_layout_waits_as_well(self):
        """Its word may be the first one of the scene; behind the old picture nobody would see it arriving."""
        enter = max(cuts.CUTS, key=lambda name: cuts.CUTS[name][0])
        half = .5 * cuts.CUTS[enter][0]
        def begins_at(graphic, a):
            for part in ('items', 'lines', 'messages'):
                if part in graphic:
                    return {**graphic, part: [{**graphic[part][0], 'at': a}] + graphic[part][1:]}
            return {**graphic, 'statement': {**graphic['statement'], 'at': a}} if 'statement' in graphic else {**graphic, 'at': a}
        for graphic in GRAPHICS[2:]:
            def scene(graphic, x):
                with clip([{}, {'code': EMPTY, 'headline': None, 'graphic': graphic, 'motion': {'enter': enter, 'text': 'rise', 'items': 'rise'}}]) as mod:
                    return np.asarray(render.scene_frame(mod, 's1', core.STARTS[1] + x).convert('RGB').crop((0, 440, 1080, 1300)), np.int16)
            now, other = begins_at(graphic, 0), begins_at(graphic, .6)
            if graphic['type'] == 'chat':        # somebody is typing before a message comes, so here it is another message
                other = {**now, 'messages': [{**now['messages'][0], 'text': 'ไม่ไหวแล้ว'}]}
            there = lambda x: int((np.abs(scene(now, x) - scene(other, x)).sum(axis=2) > 60).sum())
            with self.subTest(layout=graphic['type']):
                self.assertLess(there(half - .12), 60)
                self.assertGreater(there(half + .2), 1500)

    def test_a_number_that_opens_the_clip_is_in_its_first_frame(self):
        """Nothing comes before that scene, so its card waits for nothing."""
        for name in ('pop', 'slam'):
            with self.subTest(move=name), clip([{'code': EMPTY, 'headline': None, 'graphic': GRAPHICS[2], 'motion': {'text': name, 'items': name}}], first=0) as mod:
                card = [int(ink(render.scene_frame(mod, 's0', t).crop((60, 640, 1020, 1000)), templates.WHITE, 40).sum()) for t in (0, 3)]
                self.assertGreater(card[0], .3 * card[1])

    def test_a_verdict_that_is_spoken_first_stands_below_its_statement_from_the_beginning(self):
        enter = max(cuts.CUTS, key=lambda name: cuts.CUTS[name][0])
        for spoken in ('หนึ่ง', 'สอง'):
            graphic = {**GRAPHICS[5], 'statement': {**LINE, 'at': spoken}, 'verdict_at': 'หนึ่ง', 'explain': {'text': 'กาแฟไม่เกี่ยว', 'at': 'หนึ่ง'}}
            with self.subTest(statement=spoken), clip([{}, {'headline': None, 'graphic': graphic, 'motion': {'enter': enter, 'text': 'rise', 'items': 'rise'}}]) as mod, \
                    mock.patch.object(templates, 'stamp', wraps=templates.stamp) as stamp, mock.patch.object(templates, 'arrive', wraps=templates.arrive) as arrive:
                for k in range(60):
                    render.scene_frame(mod, 's1', core.STARTS[1] + k / 30)
                half = core.STARTS[1] + .5 * cuts.CUTS[enter][0]
                for name, drawn in (('verdict', [call.args[3:5] for call in stamp.call_args_list]), ('reason', [call.args[5:7] for call in arrive.call_args_list if call.args[2] == 'text'])):
                    self.assertEqual(len({y for y, _ in drawn}), 1, f'the {name} jumps when the statement comes')
                    self.assertGreaterEqual(min(t for _, t in drawn), half, f'behind the old picture nobody would see the {name} coming')

    def test_the_line_below_the_title_has_its_place_before_the_title_comes(self):
        title = {'text': 'ขึ้นยอดเขาที่สูงที่สุดในโลกเป็นครั้งแรกของชีวิต', 'at': 'สอง'}
        with clip([{'code': PLAIN}, {'bg': 'sky', 'headline': title, 'sub': {'text': 'ช้าลงแล้ว', 'at': 'หนึ่ง'}, 'motion': {'enter': 'cut', 'text': 'rise'}}]) as mod:
            places = [around(ink(render.scene_frame(mod, 's1', core.STARTS[1] + x), templates.YEL)) for x in (.95, 2, 3.5)]
            above = around(ink(render.scene_frame(mod, 's1', core.STARTS[1] + 3.5).crop((0, 0, 1080, 800)), templates.WHITE))
        self.assertIsNotNone(places[0])
        self.assertEqual(places, [places[0]] * 3)
        self.assertGreater(places[0][1], above[3])

    def test_a_number_and_its_label_end_as_they_do_without_a_movement(self):
        def card(motion, **more):
            with clip([{'graphic': {**GRAPHICS[2], 'burst': False, **more}, 'headline': None, 'motion': motion}]) as mod:
                return render.scene_frame(mod, 's0', 3.9).crop((60, 670, 1020, 970))
        plain = card(None)
        self.assertGreater(min(far(card(None, value=8848), plain), far(card(None, label=None), plain)), 1)
        for name in moves.MOVES:
            with self.subTest(move=name):
                self.assertLess(far(card({'text': name, 'items': 'rise'}), plain), .4)

    def unfinished(self, t, name, at='หนึ่ง', first=.3, **more):
        """What a moved number card shows at second t instead of its number. The scene is spoken until 4.0, and the next one begins at 4.2."""
        turning, wheels = [], templates._rolling
        def rolling(text, size, fill, u):
            turning.extend([f'{text} still turns'] if u < 1 else [])
            return wheels(text, size, fill, u)
        graphic = {'type': 'number', 'value': 8849, 'at': at, **more}
        with clip([{'headline': None, 'graphic': graphic, 'motion': {'text': name, 'items': 'rise'}}, {}], first=first) as mod, \
                mock.patch.object(templates, '_rolling', rolling), mock.patch.object(templates, 'text_img', wraps=templates.text_img) as written:
            render.scene_frame(mod, 's0', t)
        return [call.args[0] for call in written.call_args_list if call.args[0] != '8,849'] + turning if written.call_args_list else ['nothing']

    def test_a_number_that_is_spoken_late_is_complete_before_its_scene_is_over(self):
        """A clip that says 500 must not leave the scene at 264."""
        for name in moves.MOVES:
            for first, t in ((.3, 3.81), (.3, 4.16), (1.0, 4.16)):       # the second picture of the preview and the last one of the scene
                with self.subTest(move=name, spoken=first + 2.7, seen=t):
                    self.assertEqual(self.unfinished(t, name, 'สี่', first), [])
                    self.assertEqual(self.unfinished(t, name, 'สี่', first, duration=3), [])

    def test_a_number_counts_for_the_time_that_the_draft_asks_for(self):
        at_once = ('slam', 'smash', 'drop', 'zoom', 'halves', 'burst')
        for name in moves.MOVES:
            with self.subTest(move=name):
                self.assertEqual(self.unfinished(.3 + .52, name, duration=.5), [])
                self.assertEqual(self.unfinished(.3 + 2.2, name, duration=3) == [], name in at_once, 'a number that hits the card is there at once')
                self.assertEqual(self.unfinished(.3 + 2.25, name), [], 'a number takes 2.2 seconds at most')
        def shaken(**more):
            with clip([{'code': EMPTY, 'headline': None, 'graphic': {**GRAPHICS[2], **more}, 'motion': {'text': 'slam', 'items': 'slam'}}]) as mod:
                return render.scene_frame(mod, 's0', .3 + .2)
        self.assertEqual(far(shaken(), shaken(duration=3)), 0, 'and shakes the card at that moment')

    def test_every_wheel_of_a_counter_stands_when_its_time_is_over(self):
        for text in ('7', '8,849', '1,234,567', '123,456,789 คน', '1,000,000,000.25'):
            with self.subTest(text=text):
                turning, now, later = (templates._rolling(text, 118, (40, 60, 160), u) for u in (.9, 1, 2))
                self.assertIsNone(ImageChops.difference(now, later).getbbox())
                self.assertEqual(ImageChops.difference(turning, later).getbbox() is None, text in ('7', '8,849'))

    def test_a_bar_that_is_spoken_late_has_its_height_and_its_value_before_the_scene_is_over(self):
        def value(name, at, first=.3, number=8849):
            """The place of the second value, with some room: right above a bar that is as high as it can be."""
            graphic = {'type': 'compare', 'items': [{'label': 'ก่อน', 'value': 20, 'at': 'หนึ่ง'}, {'label': 'หลัง', 'value': number, 'at': at}]}
            with clip([{'headline': None, 'graphic': graphic, 'motion': {'text': 'rise', 'items': name}}, {}], first=first) as mod:
                return render.scene_frame(mod, 's0', 4.16).crop((620, 1150 - 400 - 62 - 52, 920, 1150 - 400 - 62 + 52))
        there = value('pop', 'หนึ่ง').crop((0, 10, 300, 94))
        def off(im):
            """How much the value differs; a bar that has just landed may still tremble by ten pixels."""
            return min(far(im.crop((0, 10 + dy, 300, 94 + dy)), there) for dy in range(-10, 11))
        self.assertGreater(off(value('pop', 'หนึ่ง', number=8848)), 1)
        for name in moves.MOVES:
            for first in (.3, 1.0):
                with self.subTest(move=name, spoken=first + 2.7):
                    self.assertLess(off(value(name, 'สี่', first)), 1)

    def test_what_is_spoken_late_gets_the_time_that_is_left(self):
        """Complete before the second picture of the preview is taken, and a moment before the scene is over, whatever comes next."""
        for spoken, silence in itertools.product((1.1, 1.4, 2.5, 4, 7), (.05, .35, 2)):
            words = [{'w': 'หนึ่ง', 's': .2, 'e': .5}]
            scene = lambda sid, s: {'id': sid, 's': s, 'e': s + spoken, 'phrases': [{'text': 'หนึ่ง', 's': s, 'e': s + spoken, 'words': words}]}
            core.load_timeline([scene('s0', .2), scene('s1', .2 + spoken + silence)])
            for sid, begin, over in (('s0', .2, .2 + spoken + silence), ('s1', .2 + spoken + silence, core.END)):
                with self.subTest(spoken=spoken, silence=silence, scene=sid):
                    self.assertEqual(templates.in_time(sid, begin, .5), .5)
                    self.assertEqual(templates.in_time(sid, begin + spoken, .5), .12)
                    ready = begin + .6 * spoken + templates.in_time(sid, begin + .6 * spoken, 9)
                    self.assertLessEqual(ready, begin + (spoken + .3) * FRAMES[1])
                    self.assertTrue(over - ready > .13 * (over - begin) and ready > begin + .8 * spoken, (begin, ready, over))

    def test_every_layout_ends_as_it_does_without_a_movement(self):
        def end(graphic, motion):
            title = {} if graphic['type'] == 'illustration' else {'headline': None}
            with clip([{'code': EMPTY, 'sub': {'text': 'ช้าลงแล้ว', 'at': 'หนึ่ง'}, 'graphic': graphic, 'motion': motion, **title}]) as mod:
                return render.scene_frame(mod, 's0', 3.9)
        winner = {**GRAPHICS[3], 'highlight': 0, 'highlight_at': 'สาม'}
        # Without a movement icon cards sway, and big words have rays behind them.
        for graphic, room in ((GRAPHICS[0], .01), (winner, .01), (GRAPHICS[4], .01), (GRAPHICS[5], .01), (GRAPHICS[6], .01), (GRAPHICS[8], .01), (GRAPHICS[7], 1.5), (GRAPHICS[1], .4)):
            plain = end(graphic, None)
            for name in ('pop', 'burst'):
                with self.subTest(layout=graphic['type'], move=name):
                    self.assertLess(far(end(graphic, {'text': name, 'items': name}), plain), room)

    def test_the_title_and_the_statement_stand_where_they_stood_before_there_were_movements(self):
        for scene, left, top, right in (({}, 330, 265, 747), ({'headline': None, 'graphic': GRAPHICS[5]}, 64, 584, 1015)):
            for motion in (None, {'text': 'rise', 'items': 'rise'}):
                with self.subTest(top=top, motion=motion), clip([{'code': EMPTY, 'motion': motion, **scene}]) as mod:
                    there = around(~ink(render.scene_frame(mod, 's0', 3.9), artkit.NAMES['blue'], 30)[160:1300])
                    self.assertLess(max(abs(there[0] - left), abs(there[1] + 160 - top), abs(there[2] - right)), 5, there)

    def test_every_card_begins_to_move_at_its_own_word(self):
        for graphic in (GRAPHICS[3], GRAPHICS[4], GRAPHICS[6], GRAPHICS[7]):
            cards = 'messages' if graphic['type'] == 'chat' else 'items'
            def second(t):
                """How much of the second card can be seen: the picture against the one in which its word comes later."""
                def shown(word):
                    with clip([{'code': EMPTY, 'headline': None, 'graphic': {**graphic, cards: [graphic[cards][0], {**graphic[cards][1], 'at': word}]}, 'motion': {'items': 'rise'}}]) as mod:
                        return np.asarray(render.scene_frame(mod, 's0', t).convert('RGB'), np.int16)
                return int((np.abs(shown('สาม') - shown('สี่')).sum(axis=2) > 60).sum())
            with self.subTest(layout=graphic['type']):
                whole = second(2.9)
                self.assertGreater(whole, 12000)
                self.assertLess(second(1.9), .4 * whole, 'before its word only the dots of somebody who is typing')
                self.assertLess(second(2.13), .4 * whole, 'the word comes at 2.1')
                self.assertGreater(second(2.45), .3 * whole, 'and the card does not come much later')

    def test_every_line_of_big_words_moves(self):
        lines = [{'text': 'หนาวมาก'}, {'text': 'ไปต่อไหม', 'at': 'สอง'}]
        for graphic in ({'type': 'hook', 'lines': lines}, {'type': 'outro', 'lines': lines}):
            with self.subTest(layout=graphic['type']), clip([{'code': EMPTY, 'headline': None, 'graphic': graphic, 'motion': {'text': 'push'}}]) as mod:
                early, late = (around(ink(render.scene_frame(mod, 's0', 1.2 + x).crop((0, 440, 1080, 900)), templates.YEL)) for x in (.1, 1.2))
                self.assertGreater(abs(early[0] + early[2] - late[0] - late[2]), 200)

    def test_paper_rains_only_on_a_moved_number_that_celebrates(self):
        def after(name, t, **more):
            with clip([{'code': EMPTY, 'headline': None, 'graphic': {**GRAPHICS[2], **more}, 'motion': {'text': name, 'items': 'rise'}}]) as mod:
                return render.scene_frame(mod, 's0', t).crop((0, 300, 1080, 1300))
        self.assertLess(far(after('rise', 2.2), after('rise', 2.2, burst=False)), .001, 'many numbers are sad')
        self.assertGreater(far(after('rise', 2.2, burst=True), after('rise', 2.2)), .2)
        self.assertGreater(far(after('burst', .7), after('slam', .7)), .2)

    def test_a_counter_ends_on_the_text_itself(self):
        """Thai signs above and below stay with their letter, and only 0 to 9 are digits that can turn."""
        for text in ('8,849 ม.', '12 ครั้ง', 'น้ำ 3 ลิตร', 'ที่ 1', '-40 °C', '5 m²', '≈3 ①', '1/2 kg³', '😀 7', 'ไม่มีเลย'):
            with self.subTest(text=text):
                for u in (0, .4):
                    templates._rolling(text, 118, (40, 60, 160), u)
                turned, written = templates._rolling(text, 118, (40, 60, 160), 2), templates.text_img(text, 118, 900, (40, 60, 160), 0)
                a, b = (Image.new('RGBA', (900, 200), (0, 0, 0, 0)) for _ in range(2))
                core.put(a, turned, 450, 100)
                core.put(b, written, 450, 100)
                low, high = (np.asarray(b.filter(near), np.int16) for near in (ImageFilter.MinFilter(5), ImageFilter.MaxFilter(5)))
                now = np.asarray(a, np.int16)
                self.assertLess(((now < low - 60) | (now > high + 60)).any(axis=2).sum(), .01 * (np.asarray(b)[..., 3] > 0).sum())

    def test_while_a_number_is_guessed_only_its_digits_change(self):
        with clip([{'graphic': {**GRAPHICS[2], 'suffix': ' ตร.ม.² ①'}, 'headline': None, 'motion': {'text': 'glitch', 'items': 'rise'}}]) as mod, mock.patch.object(templates, 'text_img', wraps=templates.text_img) as written:
            for t in (.5, .7, .9, 3.9):
                render.scene_frame(mod, 's0', t)
        texts = [call.args[0] for call in written.call_args_list if 'ตร.ม.' in str(call.args[0])]
        self.assertGreater(len(set(texts)), 3)
        self.assertEqual({re.sub('[0-9]', '#', text) for text in texts}, {'#,### ตร.ม.² ①'})
        self.assertEqual(texts[-1], '8,849 ตร.ม.² ①')

    def test_a_long_number_stays_on_its_card(self):
        for name in ('pop', 'flaps', 'type'):
            with self.subTest(move=name), clip([{'graphic': {'type': 'number', 'value': 123456789012, 'suffix': ' กิโลเมตร', 'at': 'หนึ่ง'}, 'headline': None, 'motion': {'text': name, 'items': 'rise'}}]) as mod:
                left, _, right, _ = around(ink(render.scene_frame(mod, 's0', 3.9).crop((60, 670, 1020, 970)), (40, 60, 160)))
                self.assertTrue(left > 25 and right < 935, (left, right))

    def test_a_bar_of_a_comparison_ends_at_the_height_of_its_value(self):
        red = (200, 40, 40)
        for name, full in itertools.product(moves.MOVES, (400, 130)):
            with self.subTest(move=name, height=full):
                im = Image.new('RGBA', (400, 700), (255, 255, 255, 255))
                self.assertAlmostEqual(templates._moved_column(ImageDraw.Draw(im, 'RGBA'), 9, 6, name, 200, 600, 230, full, red, False), full, delta=2)
                top, box = around(ink(im, red, 110))[1], around(~ink(im, templates.WHITE, 20))
                self.assertAlmostEqual(600 - top, full, delta=12)
                self.assertTrue(600 - box[1] < full + 22, 'the value stands right above it')
        def values(motion, first=3):
            graphic = {**GRAPHICS[3], 'items': [{**GRAPHICS[3]['items'][0], 'value': first}, GRAPHICS[3]['items'][1]]}
            with clip([{'headline': None, 'graphic': graphic, 'motion': motion}]) as mod:
                im = render.scene_frame(mod, 's0', 3.9)
            return [im.crop((x - 150, y - 42, x + 150, y + 42)) for x, y in ((310, 1150 - 400 - 62), (770, 1150 - 400 / 3 - 62))]
        plain = values(None)
        self.assertGreater(far(values(None, 6)[1], plain[1]), 5)
        for name in ('climb', 'slam', 'swim', 'pop'):
            with self.subTest(layout=name):
                for a, b in zip(values({'text': 'rise', 'items': name}), plain):
                    self.assertLess(far(a, b), .5)

    def test_the_air_behind_big_words_follows_their_movement(self):
        for graphic in (GRAPHICS[1], GRAPHICS[8]):
            seen = {}
            for name in ('pop', 'dash', 'climb', 'drop', 'shiver', 'drift', 'beat', 'shimmer', 'sink', 'glitch', 'type'):
                with clip([{'code': 'def draw(c,t,p):\n  c.grad("blue","blue")', 'headline': None, 'graphic': graphic, 'motion': {'text': name}}]) as mod:
                    seen[name] = render.scene_frame(mod, 's0', 3.9).crop((0, 900, 1080, 1300))
            for a, b in itertools.combinations(seen, 2):
                if graphic['type'] == 'hook' or not {a, b} <= moves.CHEER:       # a cheerful goodbye has hearts, whatever its movement
                    self.assertGreater(far(seen[a], seen[b]), .02, f'{graphic["type"]}: {a} looks like {b}')
            self.assertEqual(ink(seen['type'], artkit.NAMES['blue'], 6).mean(), 1, 'nothing flies about while somebody types')

    def test_every_layout_is_drawn_with_every_movement(self):
        names, cameras = list(moves.MOVES), list(moves.CAMERAS)
        scenes = [{'seg': f's{i}', 'type': 'custom', 'code': PLAIN, 'bg': 'sky', 'headline': {'text': 'ขึ้นยอดเขา'}, 'sub': {'text': 'ช้าลงแล้ว', 'at': 'สาม'}, 'graphic': GRAPHICS[i % len(GRAPHICS)],
                   'motion': {'enter': list(cuts.CUTS)[i % len(cuts.CUTS)], 'text': names[i % len(names)], 'items': names[(i * 5 + 3) % len(names)], 'camera': cameras[i % len(cameras)]}} for i in range(36)]
        result = check({'presentation_version': 1, 'strict_art': True, 'opening_frame_cover': True, 'cast': [], 'script': [{'id': s['seg'], 'text': WORDS} for s in scenes], 'scenes': scenes})
        self.assertEqual([s['errors'] for s in result['scenes']], [[]] * len(scenes))
        self.assertEqual([len(s['frames']) for s in result['scenes']], [3] + [2] * (len(scenes) - 1))

    def test_a_scene_without_movements_or_with_unknown_ones_looks_as_before(self):
        odd = [{'motion': m} for m in ('climb', None, {'verb': 'climb'}, {'enter': 'warp', 'text': 5, 'items': None, 'camera': ['up']}, {'enter': 'slam', 'text': 'iris', 'camera': 'pop'})]
        for i, graphic in enumerate(GRAPHICS):
            with clip([{}, {'graphic': graphic}, {}]) as mod:
                plain = [render.frame(mod, t) for t in (4.1, 4.4, 5.5, 7.9)]
            with clip([{}, {'graphic': graphic, **odd[i % len(odd)]}, {}]) as mod:
                again = [render.frame(mod, t) for t in (4.1, 4.4, 5.5, 7.9)]
            for a, b in zip(plain, again):
                self.assertIsNone(ImageChops.difference(a, b).getbbox(), (graphic['type'], odd[i % len(odd)]))

    def test_the_spoken_word_moves_and_the_line_around_it_stands(self):
        background = Image.new('RGBA', (core.W, core.H), (90, 120, 200, 255))
        def line(t, move):
            im = background.copy()
            core.subtitles(im, t, move)
            return im.crop((0, core.SUB_Y - 250, core.W, core.SUB_Y + 250))
        with clip([{}]):
            for name in moves.MOVES:
                early, plain = line(1.25, name), line(1.25, None)          # the second word began at 1.2
                self.assertIsNotNone(ImageChops.difference(early.convert('RGB'), background.crop((0, 0, *early.size)).convert('RGB')).getbbox())
                # The words before it stay where they are.
                left = ImageChops.difference(early.convert('RGB'), plain.convert('RGB')).getbbox()
                self.assertTrue(left is None or left[0] > 300, (name, left))
                self.assertLess(far(line(1.95, name), line(1.95, None)), 2.3, name)
                first, stands = (around(ink(line(1.05, move), (255, 222, 40), 40)) for move in (name, None))
                self.assertLess(min(abs(first[1] - stands[1] - low) for low in (0, 8)), 2, f'{name}: a quiet word stays in the line, the others stand 8 pixels above it')
        with clip([{}], words='ปั๊มน้ำ'):       # signs above signs: nothing of them is cut off while the word moves
            for name in moves.MOVES:
                whole = ink(line(1, name), (255, 222, 40)).sum()
                for x in (.01, .04, .08):
                    self.assertGreater(ink(line(.3 + x, name), (255, 222, 40)).sum(), .985 * whole, (name, x))

    def test_the_spoken_word_moves_as_its_own_scene(self):
        def lines(*motions):
            with clip([{'code': EMPTY, 'headline': None, 'motion': m} for m in motions]) as mod:
                return [render.frame(mod, 4 * k + 1.24).crop((0, core.SUB_Y - 200, core.W, core.SUB_Y + 200)) for k in range(len(motions))]
        still, moved = lines(None, None, None), lines({'text': 'drop'}, None, {'text': 'dash'})
        self.assertEqual([far(a, b) > .5 for a, b in zip(still, moved)], [True, False, True])
        self.assertGreater(far(moved[0], moved[2]), .5)


class CameraTests(unittest.TestCase):
    def test_the_camera_begins_with_its_scene_and_goes_where_its_name_says(self):
        code = 'def draw(c,t,p):\n  c.grad("blue","blue")\n  c.rect(440,800,200,200,"red")'
        def mark(name, k, x):
            with clip([{'code': code, 'headline': None, 'motion': {'enter': 'cut', 'camera': name}}] * 2) as mod:
                return around(ink(render.scene_frame(mod, f's{k}', 4 * k + x), artkit.NAMES['red']))
        # When the camera goes to the left, the picture goes to the right.
        for name, way in (('left', lambda a, b: b[0] - a[0]), ('right', lambda a, b: a[0] - b[0]), ('up', lambda a, b: b[1] - a[1]), ('down', lambda a, b: a[1] - b[1]),
                          ('push', lambda a, b: 4 * (b[2] - b[0] - a[2] + a[0])), ('pull', lambda a, b: 4 * (a[2] - a[0] - b[2] + b[0]))):
            for k in (0, 1):
                with self.subTest(camera=name, scene=k):
                    self.assertGreater(way(mark(name, k, .2), mark(name, k, 3.8)), 45)

    def test_the_camera_takes_the_figures_along(self):
        for style in ('classic', 'claymation', 'lego'):
            with self.subTest(style=style), clip([{'code': 'def draw(c,t,p):\n  c.person("กัน",540,800,240)', 'headline': None, 'motion': {'camera': 'push'}}], style=style, cast=[{'name': 'กัน'}]) as mod:
                before, after = (render._layers(mod, 's0', t)[1].getbbox() for t in (.01, 3.99))
                self.assertGreater(after[3] - after[1], 1.05 * (before[3] - before[1]))

    def test_no_camera_shows_the_edge_of_the_picture(self):
        for name, t in itertools.product(moves.CAMERAS, (0, .2, .75, 1.3, 2.6, 3.9, 4.4)):
            with self.subTest(camera=name, t=t):
                a, b = Image.new('RGBA', (core.W, core.H), (40, 160, 90, 255)), Image.new('RGBA', (core.W, core.H), (0, 0, 0, 0))
                ImageDraw.Draw(a).ellipse((340, 700, 740, 1100), fill=(255, 255, 255, 255))
                moves.film(name, (a, b, None), t, 4)
                self.assertEqual(a.getchannel('A').getextrema(), (255, 255))
                self.assertIsNone(b.getchannel('A').getbbox())
                self.assertGreater(a.getpixel((540, 900))[0], 200, 'the subject stays in the middle')

    def test_words_and_cards_stand_outside_the_camera(self):
        with clip([{'graphic': GRAPHICS[4], 'motion': {'camera': 'push', 'text': 'pop', 'items': 'pop'}}]) as mod, clip([{'graphic': GRAPHICS[4], 'motion': {'camera': 'still', 'text': 'pop', 'items': 'pop'}}]) as still:
            moved, stands = render.scene_frame(mod, 's0', 3.9), render.scene_frame(still, 's0', 3.9)
        self.assertGreater(far(moved.crop((200, 860, 880, 1240)), stands.crop((200, 860, 880, 1240))), .2, 'the picture is nearer')
        self.assertIsNone(ImageChops.difference(moved.crop((100, 250, 980, 400)).convert('RGB').point(lambda v: 255 * (v > 235)), stands.crop((100, 250, 980, 400)).convert('RGB').point(lambda v: 255 * (v > 235))).getbbox())

    def test_moved_words_and_cards_lie_above_the_styled_picture(self):
        for motion in (None, {'text': 'rise', 'items': 'rise', 'camera': 'push'}):
            with self.subTest(motion=motion), clip([{'graphic': GRAPHICS[4], 'motion': motion}], style='claymation') as mod:
                world, _, ui = render._layers(mod, 's0', 3.9)
                self.assertGreater(ink(ui.crop((0, 100, 1080, 480)), templates.WHITE).sum(), 3000, 'the title')
                self.assertEqual(ink(world.crop((0, 100, 1080, 480)), templates.WHITE).sum(), 0)

    def test_what_the_engine_moves_is_not_counted_as_movement_of_the_drawing(self):
        """The drawing brain is told how long its own picture stands still; a camera or arriving words must not hide that."""
        for motion in (None, {'enter': 'climb', 'text': 'shiver', 'items': 'drift', 'camera': 'sway'}):
            with clip([{'motion': motion, 'headline': {'text': 'ขึ้นยอดเขา'}}]) as mod:
                before = render.scene_frame(mod, 's0', .4)
                result, _ = capture_motion(render, mod, 's0', 0, 4, float('inf'))
                self.assertIsNone(ImageChops.difference(before, render.scene_frame(mod, 's0', .4)).getbbox(), 'after the check everything moves again')
            self.assertEqual(result['max_changed_fraction'], 0)
            if motion:
                with clip([{'headline': {'text': 'ขึ้นยอดเขา'}}]) as mod:
                    self.assertGreater(far(before, render.scene_frame(mod, 's0', .4)), .5)
        def seen(mod, t):
            world, cast, ui = render._layers(mod, 's0', t, engine_motion=False)
            world.alpha_composite(cast)
            world.alpha_composite(ui)
            return world
        for graphic, name in itertools.product(GRAPHICS, ('pop', 'dash', 'climb', 'swim', 'shiver', 'glitch', 'beat')):
            with self.subTest(layout=graphic['type'], move=name), clip([{'graphic': graphic, 'motion': {'enter': 'cut', 'text': name, 'items': name, 'camera': 'push'}}]) as mod:
                self.assertIsNone(ImageChops.difference(seen(mod, 3.6).convert('RGB'), seen(mod, 3.95).convert('RGB')).getbbox())
        with clip([{'graphic': {**GRAPHICS[2], 'burst': True}, 'motion': {'text': 'climb', 'items': 'climb'}}]) as mod:
            for a, b in ((.42, 1.1), (1.25, 2), (2.12, 2.9)):
                with self.subTest('a number counts, bursts and gets its label', first=a):
                    self.assertIsNone(ImageChops.difference(seen(mod, a).convert('RGB'), seen(mod, b).convert('RGB')).getbbox())
        with clip([{'motion': {'camera': 'sway'}, 'code': 'def draw(c,t,p):\n  c.rect(100+120*t,800,300,300,"black")'}]) as mod:
            self.assertGreater(capture_motion(render, mod, 's0', 0, 4, float('inf'))[0]['max_changed_fraction'], .005)


class ActTests(unittest.TestCase):
    def figure(self, code, act, t, face=1, **more):
        im = Image.new('RGBA', (600, 700), (0, 0, 0, 0))
        artkit.draw_portrait(im, code, 300, 200, 200, t, body=acts.body(act, t, 0, face), **more)
        return im

    def test_every_act_has_its_own_picture_and_stays_near_its_place(self):
        seen = {}
        for name in acts.ACTS:
            for t in np.arange(0, 4, .13):
                p = acts.body(name, float(t))
                values = [v for part in p.values() if not isinstance(part, (str, bool)) for v in (part if isinstance(part, tuple) else (part,))]
                self.assertTrue(all(math.isfinite(v) for v in values), name)
                self.assertTrue(abs(p['dx']) < 200 and abs(p['dy']) < 230 and .7 < p['sx'] < 1.3 and .7 < p['sy'] < 1.3, (name, t))
            seen[name] = [np.asarray(self.figure(PORTRAIT, name, t).getchannel('A').resize((150, 175)), np.int16) for t in (.45, 1.1, 1.75)]
        for a, b in itertools.combinations(seen, 2):
            self.assertGreater(max(np.abs(x - y).mean() for x, y in zip(seen[a], seen[b])), 1, f'{a} looks like {b}')

    def test_a_figure_on_its_legs_keeps_a_foot_on_the_ground(self):
        for name in set(acts.ACTS) - acts.IN_THE_AIR - {'jump', 'run', 'walk', 'cheer', 'dance', 'shrug'}:
            for t in (.5, 1.1, 1.9, 2.7):
                low = self.figure(PORTRAIT, name, t).getchannel('A').getbbox()[3]
                self.assertTrue(556 <= low <= 612, f'{name} at {t}: {low}')

    def test_a_portrait_without_limbs_acts_with_its_whole_body(self):
        for name in ('walk', 'run', 'climb', 'jump', 'fall', 'faint', 'sleep', 'shiver', 'stagger', 'push', 'pull', 'cheer', 'dance', 'swim', 'fly', 'hit', 'hide', 'cry'):
            still = self.figure(STIFF, 'stand', 1.1)
            self.assertGreater(max(far(self.figure(STIFF, name, t).convert('RGB'), still) for t in (1.1, 1.3)), .5, name)

    def test_acts_follow_each_other_and_near_words_are_understood(self):
        steps = [(0, 'walk'), (1, 'faint')]
        self.assertEqual([acts.body(steps, t)['act'] for t in (0, .99, 1.01, 9)], ['walk', 'walk', 'faint', 'faint'])
        self.assertLess(abs(acts.body(steps, 1.02)['rot'] - acts.body(steps, .99)['rot']), 6, 'no jump between two acts')
        self.assertTrue(acts.body(steps, 3)['asleep'] and not acts.body(steps, 1.2)['asleep'])
        # The first picture of a scene (and the cover of the clip) shows the act, not a figure that is about to begin it.
        self.assertEqual(acts.body('climb', 0)['arm_l'], acts.pose('climb', 0)['arm_l'])
        self.assertTrue(acts.body('sleep', 0)['asleep'] and not acts.body([(2, 'sleep')], 2.2)['asleep'] and not acts.body('faint', 0)['asleep'])
        self.assertEqual([acts.known(w) for w in ('climbing', 'Running', 'nap', 'dizzy', 'moonwalk', None, 7)], ['climb', 'run', 'sleep', 'stagger', '', '', ''])
        self.assertEqual(acts.body('moonwalk', 1), acts.body('', 1))
        self.assertEqual(acts.body([], 1)['act'], '')

    def test_a_figure_can_look_to_the_left(self):
        right, left = self.figure(PORTRAIT, 'point', 1), self.figure(PORTRAIT, 'point', 1, -1)
        self.assertGreater(far(right, left), 2)
        self.assertLess(far(right.transpose(Image.FLIP_LEFT_RIGHT), left), far(right, left))

    def test_the_figure_of_the_engine_falls_and_leans_like_a_portrait(self):
        def lean(im):
            """How far the upper half of a figure stands beside its lower half, and its width and height."""
            a = np.asarray(im.getchannel('A'), np.float32)
            top, bottom = im.getchannel('A').getbbox()[1::2]
            columns, middle = np.arange(a.shape[1]), (top + bottom) // 2
            (left, up, right, low), centre = im.getchannel('A').getbbox(), lambda part: (part.sum(axis=0) * columns).sum() / part.sum()
            return centre(a[top:middle]) - centre(a[middle:bottom]), right - left, low - up
        for name, t in (('faint', 2.0), ('fall', .6), ('push', 1.1)):
            for face in (1, -1):
                with self.subTest(act=name, face=face):
                    im = Image.new('RGBA', (900, 900), (0, 0, 0, 0))
                    characters.draw_person(im, 450, 300, 200, t, body=acts.body(name, t, 0, face))
                    portrait = Image.new('RGBA', (900, 900), (0, 0, 0, 0))
                    artkit.draw_portrait(portrait, PORTRAIT, 450, 300, 200, t, body=acts.body(name, t, 0, face))
                    (a, wide, high), (b, wide_b, high_b) = lean(im), lean(portrait)
                    self.assertGreater(a * b, 0, (a, b))
                    self.assertEqual(wide > high, wide_b > high_b)

    def test_a_drawing_can_say_where_a_figure_looks_and_when_it_acts(self):
        def drawn(call):
            with clip([{'code': f'def draw(c,t,p):\n  c.person("กัน",540,800,240,act="point"{call})', 'headline': None}], cast=[{'name': 'กัน', 'portrait_code': PORTRAIT}]) as mod:
                return render.scene_frame(mod, 's0', 1.6)
        self.assertGreater(far(drawn(''), drawn(',face=-1')), .5)
        self.assertGreater(far(drawn(''), drawn(',at=1.5')), .1)

    def test_figures_without_an_act_are_drawn_as_before(self):
        a, b = (Image.new('RGBA', (600, 700), (0, 0, 0, 0)) for _ in range(2))
        artkit.draw_portrait(a, STIFF, 300, 200, 200, 1.3, wave=.6)
        artkit.draw_portrait(b, STIFF, 300, 200, 200, 1.3, wave=.6, body=None)
        self.assertIsNone(ImageChops.difference(a, b).getbbox())
        with clip([{'code': 'def draw(c,t,p):\n  c.person("กัน",540,800,240,act=[(0,"climb"),(c.cue("สาม"),"sleep")])'}], cast=[{'name': 'กัน', 'portrait_code': PORTRAIT}]) as mod:
            early, late = render.scene_frame(mod, 's0', .9), render.scene_frame(mod, 's0', 3.6)
        self.assertGreater(far(early.crop((200, 500, 900, 1300)), late.crop((200, 500, 900, 1300))), 4)

    def test_a_figure_that_grows_out_of_nothing_can_act(self):
        """key() with "anticipate" goes a little below its first value: a size below zero for some frames that no preview shows."""
        code = 'def draw(c,t,p):\n  c.person("กัน",540,800,key(t,[(0,0),(.5,260,"anticipate")]),act="cheer")'
        for look in ({}, {'portrait_code': PORTRAIT}):
            with self.subTest(look=look), clip([{'code': code}], cast=[{'name': 'กัน', **look}]) as mod:
                for t in (0, .04, .08, .12, .3, .5):
                    render.scene_frame(mod, 's0', t)
        for size in (-40, 0, float('nan')):
            characters.draw_person(Image.new('RGBA', (300, 300), (0, 0, 0, 0)), 150, 100, size, 1, body=acts.body('cheer', 1))

    def test_a_sleeper_closes_the_eyes_and_an_old_scene_keeps_them_open(self):
        portrait = 'def draw(c,t,p):\n  c.circle(0,0,100,"red" if c.mood == "sleep" else "blue")'
        for look in ({}, {'portrait_code': portrait}):
            def face(call, motion=None):
                with clip([{'code': f'def draw(c,t,p):\n  c.person("กัน",540,800,300{call})', 'headline': None, 'motion': motion}], cast=[{'name': 'กัน', **look}]) as mod:
                    return render.scene_frame(mod, 's0', 2)
            with self.subTest(look=look):
                awake = face('')
                self.assertIsNone(ImageChops.difference(face(',mood="sleep"').convert('RGB'), awake.convert('RGB')).getbbox(), 'the scenes from before the movements ask for it too')
                self.assertGreater(far(face(',mood="sleep"', {'verb': 'sleep', 'text': 'sink'}), awake), .001)
                self.assertGreater(far(face(',mood="sleep",act="stand"'), face(',act="stand"')), .001)
                self.assertGreater(far(face(',act="sleep"'), face(',mood="think",act="sleep"')), .001)
                self.assertIsNone(ImageChops.difference(face(',act="sleep"').convert('RGB'), face(',mood="sleep",act="sleep"').convert('RGB')).getbbox(), 'who sleeps has closed eyes without a word about it')

    def test_an_unknown_limb_is_named_in_the_error(self):
        with self.assertRaisesRegex(artkit.ArtError, 'arm_l, arm_r, leg_l, leg_r'):
            self.figure('def draw(c,t,p):\n  c.limb("tail",0,0,"red")', 'walk', 1)


class GaugeTests(unittest.TestCase):
    SIZE = {'bar': (600, 90), 'stamina': (600, 80), 'tube': (150, 460), 'battery': (460, 200), 'hearts': (600, 120), 'ring': (320, 320), 'dial': (460, 260), 'thermo': (130, 480), 'stack': (300, 420), 'signal': (360, 300)}

    def drawn(self, kind, value, t=1.0, *more, **named):
        im = Image.new('RGBA', (1080, 1000), (0, 0, 0, 0))
        c = artkit.Canvas(im, {'put': core.put, 'text_img': core.text_img})
        c._t = t
        c.meter(kind, 540, 500, *self.SIZE[kind], value, *more, **named)
        return im

    def test_more_is_more_and_the_picture_stays_in_its_place(self):
        blue = (40, 90, 255)
        for kind in gauges.KINDS:
            with self.subTest(kind=kind):
                w, h = self.SIZE[kind]
                full = []
                for value in (0, .5, 1):
                    im = self.drawn(kind, value, color=blue, bad='high' if value < .5 else 'low')       # away from the red end
                    a = np.asarray(im, np.int16)
                    full.append(int((np.abs(a[..., :3] - blue).sum(axis=2) < 40).sum()))
                    x0, y0, x1, y1 = im.getchannel('A').getbbox() or (540, 500, 540, 500)
                    self.assertTrue(x0 > 540 - w / 2 - 80 and x1 < 540 + w / 2 + 80 and y0 > 500 - h / 2 - 80 and y1 < 500 + h / 2 + 80, (x0, y0, x1, y1))
                if kind == 'dial':          # a dial shows its level with a needle
                    self.assertGreater(far(self.drawn(kind, 0), self.drawn(kind, 1)), .4)
                else:
                    self.assertTrue(full[0] < full[1] < full[2], full)

    def test_a_gauge_fills_along_the_longer_side_of_its_box(self):
        """The drawing brain chooses the box; a bar may stand and a thermometer may lie."""
        blue = (40, 90, 255)
        for kind, (w, h) in itertools.product(('bar', 'stamina', 'battery', 'hearts', 'tube', 'thermo', 'petrol'), ((560, 130), (130, 560), (300, 300))):
            with self.subTest(kind=kind, box=(w, h)):
                filled = []
                for value in (.3, .6, 1):
                    im = Image.new('RGBA', (1080, 1000), (0, 0, 0, 0))
                    c = artkit.Canvas(im, {})
                    c._t = 1.0
                    c.meter(kind, 540, 500, w, h, value, blue)
                    x0, y0, x1, y1 = im.getchannel('A').getbbox()
                    self.assertTrue(x0 > 540 - w / 2 - 60 and x1 < 540 + w / 2 + 60 and y0 > 500 - h / 2 - 60 and y1 < 500 + h / 2 + 60, (x0, y0, x1, y1))
                    there = ink(im, blue, 40)
                    filled.append((int(there.sum()), around(there)))
                self.assertTrue(filled[0][0] < filled[1][0] < filled[2][0], filled)
                (left, _, right, bottom), (_, top, _, _) = filled[0][1], filled[2][1]
                if w > h:
                    self.assertTrue(left < 540 - w / 4 and right < 540, 'from the left')
                elif h > w:
                    self.assertTrue(bottom > 500 + h / 4 and top < 500 - h / 4 and filled[0][1][1] > 500, 'from the ground')

    def test_a_loss_is_seen_before_the_gauge_rests_lower(self):
        for kind in gauges.KINDS:
            with self.subTest(kind=kind):
                keys = [(0, .9), (1, .3)]
                rest = self.drawn(kind, .3, 9.0)
                self.assertLess(far(self.drawn(kind, keys, .95), self.drawn(kind, .9, .95)), .01)
                self.assertGreater(far(self.drawn(kind, keys, 1.12), self.drawn(kind, .3, 1.12)), .15)
                self.assertLess(far(self.drawn(kind, keys, 9.0), rest), .35)

    def test_a_gauge_is_at_its_level_half_a_second_after_its_word(self):
        for before, after in ((.9, .1), (.1, .9), (1, 0), (0, 1)):
            self.assertAlmostEqual(gauges.Level([(0, before), (1, after)], 1.5).now, after, delta=.05)

    def test_a_gauge_warns_at_the_end_that_is_bad_news(self):
        """Little energy is bad news, little risk is not."""
        calm = 1.92          # between two beats of the warning
        def red(im):
            a = np.asarray(im, np.int16)
            return int(((np.abs(a[..., :3] - gauges.RED).sum(axis=2) < 60) & (a[..., 3] > 200)).sum())
        for kind in set(gauges.KINDS) - {'hearts', 'thermo'}:       # hearts are red, and a thermometer is red when it is hot
            with self.subTest(kind=kind):
                if kind == 'dial':          # its zones lie the other way round, and the needle stands in the red one in both cases
                    empty, risky = self.drawn(kind, .1, calm), self.drawn(kind, .9, calm, bad='high')
                    self.assertLess(red(empty.crop((540, 0, 1080, 1000))), 50)
                    self.assertLess(red(risky.crop((0, 0, 540, 1000))), 50)
                    self.assertGreater(min(red(empty), red(risky)), 2000)
                    continue
                self.assertGreater(red(self.drawn(kind, .2, calm)), 4 * red(self.drawn(kind, .9, calm)) + 300)
                self.assertGreater(red(self.drawn(kind, .9, calm, bad='high')), 4 * red(self.drawn(kind, .2, calm, bad='high')) + 300)
        # It beats there and only there, whatever its colour; at the other end it stands still. (The liquid of a tube and the needle of a dial always move.)
        beat = calm - math.pi / 9
        for kind, bad in itertools.product(gauges.KINDS, ('low', 'high')):
            with self.subTest(kind=kind, bad=bad):
                worst, best = (.1, .9) if bad == 'low' else (.9, .1)
                moved = lambda value, **more: far(self.drawn(kind, value, calm, bad=bad, **more), self.drawn(kind, value, beat, bad=bad, **more))
                alive = moved(.5)
                self.assertLess(alive, .25)
                self.assertGreater(moved(worst), 2 * alive + .1)
                self.assertLess(moved(best), 2 * alive + .05)
                if kind not in ('hearts', 'thermo', 'dial'):
                    self.assertGreater(red(self.drawn(kind, worst, calm, bad=bad, color=(40, 90, 255))), 300, 'a colour of its own does not hide the warning')
        # It shakes when the news gets worse, and only then.
        for bad, steps in (('low', [(0, .9), (1, .4)]), ('high', [(0, .4), (1, .9)])):
            other = 'high' if bad == 'low' else 'low'
            worse, better = (self.drawn('tube', steps, 1.05, color=(40, 90, 255), bad=b).getchannel('A').getbbox() for b in (bad, other))
            still = self.drawn('tube', steps, .5, color=(40, 90, 255), bad=bad).getchannel('A').getbbox()
            self.assertNotEqual(worse, still)
            self.assertEqual(better, still)

    def test_a_gauge_takes_its_values_in_the_order_of_the_instructions(self):
        """The drawing brain reads c.meter(kind, x, y, w, h, value, color=None, label=None, bad="low")."""
        named = self.drawn('tube', .8, color='teal', label='พลังงาน', bad='high')
        self.assertIsNone(ImageChops.difference(self.drawn('tube', .8, 1.0, 'teal', 'พลังงาน', 'high'), named).getbbox())

    def test_the_label_of_a_gauge_stands_above_it(self):
        for kind, (w, h) in [*self.SIZE.items(), ('battery', (600, 620))]:
            with self.subTest(kind=kind, box=(w, h)), mock.patch.dict(self.SIZE, {kind: (w, h)}):
                plain = self.drawn(kind, .5)
                left, top, right, bottom = around(np.abs(np.asarray(self.drawn(kind, .5, label='แรง'), np.int16) - np.asarray(plain, np.int16)).sum(axis=2) > 60)
                self.assertTrue(bottom <= plain.getchannel('A').getbbox()[1] + 12 and abs((left + right) / 2 - 540) < 12, (left, top, right, bottom))
                self.assertGreater(bottom, min(500 - h / 2, plain.getchannel('A').getbbox()[1]) - 70, 'near its gauge')

    def test_an_empty_bar_glows_red_around_its_frame(self):
        for kind in ('bar', 'stamina', 'battery'):
            with self.subTest(kind=kind):
                w, h = self.SIZE[kind]
                outside = [np.array(self.drawn(kind, value, 1.92 - math.pi / 9)) for value in (.1, .9)]          # at the beat
                for a in outside:
                    a[500 - h // 2 - 2:500 + h // 2 + 2, 540 - w // 2 - 2:540 + w // 2 + 2] = 0
                empty, full = ((np.abs(a[..., :3].astype(np.int16) - gauges.RED).sum(axis=2) < 90) & (a[..., 3] > 20) for a in outside)
                self.assertGreater(empty.sum(), full.sum() + 500)

    def test_hearts_break_and_slabs_come_from_above(self):
        lost = [(0, 1), (1, .4)]
        box = [self.drawn('hearts', value, t).getchannel('A').getbbox() for value, t in ((lost, 1.35), (.4, 1.35), (lost, 9.0))]
        self.assertGreater(box[0][3], max(box[1][3], box[2][3]) + 5, 'the pieces fall')
        ground = self.drawn('stack', 1, 9.0).getchannel('A').getbbox()[3]
        for t in np.arange(1, 2, .06):
            self.assertLessEqual(self.drawn('stack', [(0, .3), (1, .9)], float(t)).getchannel('A').getbbox()[3], ground + 4, t)

    def test_levels_are_kept_in_range_and_unknown_kinds_are_a_bar(self):
        self.assertIsNone(ImageChops.difference(self.drawn('bar', 7), self.drawn('bar', 1)).getbbox())
        self.assertIsNone(ImageChops.difference(self.drawn('bar', []), self.drawn('bar', 0)).getbbox())
        im = Image.new('RGBA', (1080, 1000), (0, 0, 0, 0))
        c = artkit.Canvas(im, {})
        c._t = 1.0
        c.meter('petrol', 540, 500, 600, 90, .5)
        self.assertIsNone(ImageChops.difference(im, self.drawn('bar', .5)).getbbox())
        self.assertGreater(far(self.drawn('bar', .5, label='แรง'), self.drawn('bar', .5)), .2)


class TimingTests(unittest.TestCase):
    def test_key_goes_through_its_points_in_the_way_that_was_asked_for(self):
        key = artkit.GLOBALS['key']
        for how in ('linear', 'ease', 'in', 'out', 'back', 'anticipate', 'spring', 'bounce', 'hold', 'nonsense', None):
            points = [(1, 10), (2, 30, how), (3, 0)]
            self.assertEqual([round(key(t, points), 6) for t in (0, 1, 2, 3, 9)], [10, 10, 30, 0, 0], how)
            self.assertLess(abs(key(1.999, points) - (10 if how == 'hold' else 30)), 1, how)
        way = {how: [key(1 + k / 50, [(1, 0), (2, 1, how)]) for k in range(50)] for how in ('linear', 'ease', 'in', 'out', 'spring', 'bounce')}
        self.assertTrue(way['in'][25] < .3 < way['linear'][25] < .7 < way['out'][25] and abs(way['ease'][25] - .5) < .01 and way['ease'][5] < way['linear'][5], 'slow at first, slow at last, or both')
        self.assertTrue(max(way['spring']) > 1.02 and max(way['bounce']) <= 1 and min(np.diff(way['bounce'])) < 0, 'one swings past the goal, the other jumps back from it')
        self.assertLess(key(1.12, [(1, 10), (2, 30, 'anticipate')]), 10, 'first a little back')
        self.assertGreater(max(key(1 + k / 50, [(1, 10), (2, 30, 'back')]) for k in range(50)), 30.5, 'past the goal')
        self.assertEqual(key(1.5, [(1, (0, 10)), (2, (10, 30), 'linear')]), (5, 20))
        with self.assertRaisesRegex(artkit.ArtError, 'at least one point'):
            key(1, [])

    def test_key_blends_colours_and_names_at_once_what_it_cannot_blend(self):
        """A mistake that only shows between two points would pass the preview and stop the finished clip."""
        key = artkit.GLOBALS['key']
        for red, white in (('red', 'white'), ('#e64646', (255, 255, 255)), ((230, 70, 70), '#fff')):
            points = [(1, red), (2, white, 'linear')]
            self.assertEqual([artkit.col(key(t, points)) for t in (0, 1, 1.5, 2, 9)], [(230, 70, 70)] * 2 + [(242, 162, 162)] + [(255, 255, 255)] * 2)
        mood = [(0, 'normal'), (2, 'shock')]
        self.assertEqual([key(t, mood) for t in (0, 1.9, 2, 5)], ['normal', 'normal', 'shock', 'shock'], 'a word changes at its point')
        self.assertEqual(key(1.5, [(1, 0), (2, 10, ['back'])]), key(1.5, [(1, 0), (2, 10)]))
        for points in ([(0, 1), (5, (1, 2))], [(0, (1, 2)), (5, (1, 2, 3))], [(0, 'red'), (5, 3)], [(0, 'normal'), (5, (1, 2, 3))], [(0, 4), (5, None)], [(0, (1, 2)), (5, (1, None))]):
            for t in (-1, 0, 2, 9):
                with self.subTest(points=points, t=t), self.assertRaisesRegex(artkit.ArtError, 'same kind'):
                    key(t, points)

    def test_a_text_can_come_at_its_word(self):
        code = 'def draw(c,t,p):\n  c.grad("purple","purple")\n  c.text(540,1100,"หมดแรง",120,"white",at=c.cue("สาม"),move="slam")'
        with clip([{'code': code, 'headline': None, 'graphic': {'type': 'illustration'}}]) as mod:
            seen = [int((np.asarray(render.scene_frame(mod, 's0', t).convert('RGB').crop((100, 900, 980, 1300)), np.int16).min(axis=2) > 235).sum()) for t in (1.9, 2.8)]
        self.assertEqual(seen[0], 0)
        self.assertGreater(seen[1], 3000)
        coming = {}
        for name in ('pop', 'drop', 'dash', 'rise'):
            with clip([{'code': code.replace('slam', name), 'headline': None}]) as mod:
                coming[name] = render.scene_frame(mod, 's0', 2.2)
        for a, b in itertools.combinations(coming, 2):
            self.assertGreater(far(coming[a], coming[b]), .3, (a, b))

    def test_the_times_of_the_clip_before_are_forgotten(self):
        """The worker draws one clip after the other in one process; two clips often have a scene of the same name with the same word in it."""
        times = []
        for first in (.3, .9):
            with clip([{}], first=first):
                times.append(round(templates.at('s0', 'สาม'), 3))
        self.assertEqual(times, [2.1, 2.7])


if __name__ == '__main__':
    unittest.main()
