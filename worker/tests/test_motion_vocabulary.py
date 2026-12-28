"""The movements a scene can ask for: each one is drawn, comes to rest and keeps the words readable; scenes without any stay as they were."""
import ast, contextlib, inspect, itertools, json, math, re, sys, tempfile, unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter
from engine import acts, artkit, core, cuts, gauges, moves, render, templates
from motion_worker.artcheck import check
from motion_worker.motion_metrics import capture_motion
from motion_worker.preview import scene_code

API = Path(__file__).resolve().parents[2] / 'api' / 'src'
PLAIN = 'def draw(c,t,p):\n  c.rect(240,900,600,300,"teal")'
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
def clip(scenes, style='classic', cast=(), presentation=1, art='', first=.3):
    """A clip whose scenes last 4 seconds each; the first of the four words comes at second `first`, the next ones .9 s apart."""
    script = [{'id': f's{i}', 'text': WORDS} for i in range(len(scenes))]
    spec = {'presentation_version': presentation, 'strict_art': True, 'opening_frame_cover': True, 'cast': list(cast), 'art': art, 'script': script, 'text': {s['id']: s['text'] for s in script},
            'scenes': [{'seg': f's{i}', 'type': 'custom', 'code': PLAIN, 'bg': ('sky', 'sun')[i % 2], 'headline': {'text': 'ขึ้นยอดเขา'}, 'graphic': GRAPHICS[0], **sc} for i, sc in enumerate(scenes)]}
    lines = [{'id': s['id'], 's': 4 * i + .2, 'e': 4 * i + 4, 'phrases': [{'text': WORDS, 's': 4 * i + .2, 'e': 4 * i + 4, 'words': [{'w': w, 's': 4 * i + first + k * .9, 'e': 4 * i + first + .8 + k * .9} for k, w in enumerate(WORDS.split())]}]}
             for i, s in enumerate(script)]
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / 'scenes.py'
        path.write_text(scene_code(spec), encoding='utf-8')
        yield render.load_episode_module(str(path), lines, 4 * len(scenes) + .4, '', style)


def far(a, b):
    """Mean difference of two pictures, 0..255."""
    return float(np.abs(np.asarray(a.convert('RGB'), np.int16) - np.asarray(b.convert('RGB'), np.int16)).mean())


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
        with clip([{}]):
            background = Image.new('RGBA', (core.W, core.H), (90, 120, 200, 255))
            def line(t, move):
                im = background.copy()
                core.subtitles(im, t, move)
                return im
            for name in moves.MOVES:
                early, plain = line(1.25, name), line(1.25, None)          # the second word began at 1.2
                self.assertIsNotNone(ImageChops.difference(early.convert('RGB'), background.convert('RGB')).getbbox())
                # The words before it stay where they are.
                left = ImageChops.difference(early.convert('RGB'), plain.convert('RGB')).getbbox()
                self.assertTrue(left is None or left[0] > 300, (name, left))
                self.assertLess(far(line(1.95, name), line(1.95, None)), .6, name)


class CameraTests(unittest.TestCase):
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

    def test_what_the_engine_moves_is_not_counted_as_movement_of_the_drawing(self):
        """The drawing brain is told how long its own picture stands still; a camera or arriving words must not hide that."""
        for motion in (None, {'enter': 'climb', 'text': 'shiver', 'items': 'drift', 'camera': 'sway'}):
            with clip([{'motion': motion, 'headline': {'text': 'ขึ้นยอดเขา'}}]) as mod:
                result, _ = capture_motion(render, mod, 's0', 0, 4, float('inf'))
            self.assertEqual(result['max_changed_fraction'], 0)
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

    def test_figures_without_an_act_are_drawn_as_before(self):
        a, b = (Image.new('RGBA', (600, 700), (0, 0, 0, 0)) for _ in range(2))
        artkit.draw_portrait(a, STIFF, 300, 200, 200, 1.3, wave=.6)
        artkit.draw_portrait(b, STIFF, 300, 200, 200, 1.3, wave=.6, body=None)
        self.assertIsNone(ImageChops.difference(a, b).getbbox())
        with clip([{'code': 'def draw(c,t,p):\n  c.person("กัน",540,800,240,act=[(0,"climb"),(c.cue("สาม"),"sleep")])'}], cast=[{'name': 'กัน', 'portrait_code': PORTRAIT}]) as mod:
            early, late = render.scene_frame(mod, 's0', .9), render.scene_frame(mod, 's0', 3.6)
        self.assertGreater(far(early.crop((200, 500, 900, 1300)), late.crop((200, 500, 900, 1300))), 4)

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

    def test_a_loss_is_seen_before_the_gauge_rests_lower(self):
        for kind in gauges.KINDS:
            with self.subTest(kind=kind):
                keys = [(0, .9), (1, .3)]
                rest = self.drawn(kind, .3, 9.0)
                self.assertLess(far(self.drawn(kind, keys, .95), self.drawn(kind, .9, .95)), .01)
                self.assertGreater(far(self.drawn(kind, keys, 1.12), self.drawn(kind, .3, 1.12)), .15)
                self.assertLess(far(self.drawn(kind, keys, 9.0), rest), .35)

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
        self.assertLess(key(1.12, [(1, 10), (2, 30, 'anticipate')]), 10, 'first a little back')
        self.assertGreater(max(key(1 + k / 50, [(1, 10), (2, 30, 'back')]) for k in range(50)), 30.5, 'past the goal')
        self.assertEqual(key(1.5, [(1, (0, 10)), (2, (10, 30), 'linear')]), (5, 20))
        with self.assertRaisesRegex(artkit.ArtError, 'at least one point'):
            key(1, [])

    def test_a_text_can_come_at_its_word(self):
        code = 'def draw(c,t,p):\n  c.grad("purple","purple")\n  c.text(540,1100,"หมดแรง",120,"white",at=c.cue("สาม"),move="slam")'
        with clip([{'code': code, 'headline': None, 'graphic': {'type': 'illustration'}}]) as mod:
            seen = [int((np.asarray(render.scene_frame(mod, 's0', t).convert('RGB').crop((100, 900, 980, 1300)), np.int16).min(axis=2) > 235).sum()) for t in (1.9, 2.8)]
        self.assertEqual(seen[0], 0)
        self.assertGreater(seen[1], 3000)

    def test_the_times_of_the_clip_before_are_forgotten(self):
        """The worker draws one clip after the other in one process; two clips often have a scene of the same name with the same word in it."""
        times = []
        for first in (.3, .9):
            with clip([{}], first=first):
                times.append(round(templates.at('s0', 'สาม'), 3))
        self.assertEqual(times, [2.1, 2.7])


if __name__ == '__main__':
    unittest.main()
