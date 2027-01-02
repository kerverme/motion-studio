"""The written words of a story in one world: which words stand where and when, and how they move."""
import copy
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

import numpy as np

from test_stage import PLAN, STORY, said, voice
from lemo_worker import lettering, stage, subtitles, transitions
from lemo_worker.lettering import SILENT

SCRIPT = STORY['script']
REST = {name: value for name, value in lettering.REST.items() if name != 'turn'}


def told(*pieces, text=None, rate=10.5):
    """One scene with these pieces and a voice that reads it."""
    scene = {**copy.deepcopy(PLAN['scenes'][0]), 'lettering': [{'level': 'say', 'trick': 'none', 'en': '', **piece} for piece in pieces]}
    script = [{'id': 's1', 'text': text or ' '.join(piece['text'] for piece in pieces), 'beat': 'hook'}]
    return {**PLAN, 'scenes': [scene]}, voice(script, rate)


def shown(plan, timing):
    return [[piece['text'] for piece in line['pieces']] for line in lettering.lines(plan, timing)]


class Pieces(unittest.TestCase):
    def setUp(self):
        self.timing = voice(SCRIPT)

    def test_every_piece_is_spoken_when_it_appears(self):
        for scene, segment in zip(PLAN['scenes'], self.timing['timeline']):
            pieces = lettering.pieces(scene, segment)
            self.assertEqual([piece['text'] for piece in pieces], [piece['text'] for piece in scene['lettering']])
            self.assertEqual([piece['level'] for piece in pieces], [piece['level'] for piece in scene['lettering']])
            for before, after in zip(pieces, pieces[1:]):
                self.assertLessEqual(before['e'], after['s'] + .001)
            for piece in pieces:
                self.assertEqual(len(piece['starts']), len(SILENT.sub('', piece['text'])))
        fourth = lettering.pieces(PLAN['scenes'][3], self.timing['timeline'][3])
        self.assertAlmostEqual(fourth[1]['s'], said(self.timing, 's4', 'หลาน'), places=3)

    def test_signs_of_the_written_text_stay_although_the_voice_has_none(self):
        plan, timing = told({'text': 'แล้วคุณล่ะ?'}, {'text': '“ไม่เป็นไร”', 'level': 'key'}, text='แล้วคุณล่ะ? “ไม่เป็นไร”')
        self.assertEqual(shown(plan, timing), [['แล้วคุณล่ะ?'], ['“ไม่เป็นไร”']])

    def test_a_line_reworded_by_the_owner_keeps_every_piece_that_is_still_spoken(self):
        plan, timing = told({'text': 'ฝนตกทุกคืน', 'trick': 'fade'}, {'text': 'หลานย้ายมานั่งข้างเตา'}, {'text': 'สักคำ', 'level': 'key'},
                            text='ฝนตกทุกคืน พี่สาวเลยย้ายมานอนข้างเตา ไม่พูดสักคำ')
        pieces = lettering.pieces(plan['scenes'][0], timing['timeline'][0])
        self.assertEqual([(piece['text'], piece['level'], piece['trick']) for piece in pieces],
                         [('ฝนตกทุกคืน', 'say', 'fade'), ('พี่สาวเลยย้ายมานอนข้างเตา', 'say', 'none'), ('ไม่พูด', 'say', 'none'), ('สักคำ', 'key', 'none')])

    def test_nothing_spoken_is_ever_missing_whatever_the_plan_says(self):
        text = 'วันหนึ่งฝนตก แล้วฝนก็หยุด แล้วฝนตกอีก'
        for planned in ([], ['ฝนตก'], ['ฝนตก', 'ฝนตก'], ['ฝนก็หยุด', 'วันหนึ่ง'], ['มังกร'], ['ฝนตกอีก', 'ฝนตก'], ['', 'ฝน']):
            plan, timing = told(*({'text': piece, 'level': 'key'} for piece in planned), text=text)
            pieces = lettering.pieces(plan['scenes'][0], timing['timeline'][0])
            self.assertEqual(SILENT.sub('', ''.join(piece['text'] for piece in pieces)), SILENT.sub('', text), planned)
        # As many planned words as possible keep their piece, even when an earlier one is gone.
        plan, timing = told({'text': 'ฝนตกอีก', 'level': 'key'}, {'text': 'ฝนตก', 'level': 'key'}, text=text)
        kept = [piece['text'] for piece in lettering.pieces(plan['scenes'][0], timing['timeline'][0]) if piece['level'] == 'key']
        self.assertEqual(kept, ['ฝนตกอีก'])

    def test_a_piece_that_is_too_wide_is_broken_between_two_words(self):
        long = 'ความทรงจำที่เราค่อยๆเก็บใส่ตู้เย็นของกาลเวลาไว้ให้กัน'
        plan, timing = told({'text': long, 'level': 'name', 'trick': 'grow'})
        words = [word['w'] for phrase in timing['timeline'][0]['phrases'] for word in phrase['words']]
        pieces = lettering.pieces(plan['scenes'][0], timing['timeline'][0])
        self.assertGreater(len(pieces), 1)
        self.assertEqual(''.join(piece['text'] for piece in pieces), long)
        ends = {''.join(words[:i]) for i in range(len(words) + 1)}
        self.assertTrue(all(''.join(piece['text'] for piece in pieces[:i]) in ends for i in range(len(pieces))))
        self.assertEqual({(piece['level'], piece['trick']) for piece in pieces}, {('name', 'grow')})


class Lines(unittest.TestCase):
    def setUp(self):
        self.timing = voice(SCRIPT)
        self.lines = lettering.lines(PLAN, self.timing)

    def test_one_line_at_a_time_from_the_first_picture_to_the_last(self):
        self.assertEqual(self.lines[0]['from'], 0)
        self.assertEqual(self.lines[-1]['until'], transitions.boundaries(self.timing)[-1])
        for before, after in zip(self.lines, self.lines[1:]):
            self.assertLessEqual(before['until'], after['from'])
        for line in self.lines:
            self.assertGreaterEqual(line['until'] - line['from'], lettering.GLANCE)
            for piece in line['pieces']:
                plate = lettering.PADDING if piece['level'] == 'punch' else 0
                self.assertGreaterEqual(piece['left'] - plate, 540 - lettering.WIDTH / 2 - 1)
                self.assertLessEqual(piece['left'] + piece['width'] + plate, 540 + lettering.WIDTH / 2 + 1)
                if line is not self.lines[0]:
                    self.assertLessEqual(abs(piece['from'] - transitions.frame(piece['s'])), lettering.LEAD + 3)

    def test_the_first_words_of_a_scene_come_with_its_picture(self):
        cuts = transitions.boundaries(self.timing)
        self.assertLessEqual(set(cuts[:-1]), {line['from'] for line in self.lines})

    def test_joined_pieces_share_a_line_and_keep_their_places_from_the_start(self):
        line = next(line for line in self.lines if line['pieces'][-1]['text'] == 'ด้วยกัน')
        first, second = line['pieces']
        self.assertEqual(line['en'], 'and they knitted the last row together')
        self.assertLess(first['left'] + first['width'], second['left'] - lettering.PADDING)
        self.assertEqual(second['from'], transitions.frame(said(self.timing, 's5', 'ด้วยกัน')) - lettering.LEAD)
        self.assertGreater(second['from'], first['from'])
        self.assertEqual(first['until'], second['until'])
        # Both together stand in the middle.
        self.assertAlmostEqual(first['left'] + second['left'] + second['width'] + lettering.PADDING, 1080, delta=1)

    def test_the_cover_shows_the_complete_first_line_without_any_movement(self):
        self.assertEqual([piece['text'] for piece in self.lines[0]['pieces']], ['ยายเหลือไหมพรม', 'ก้อนเดียว'])
        for piece in self.lines[0]['pieces']:
            self.assertEqual(piece['from'], 0)
            self.assertEqual({**lettering.pose(piece, 0), 'turn': 0}, lettering.REST)
        self.assertFalse(any(piece['stands'] for line in self.lines[1:] for piece in line['pieces']))

    def test_words_that_come_too_fast_for_the_eye_share_a_line(self):
        plan, timing = told({'text': 'ไม่'}, {'text': 'มี'}, {'text': 'ใครรู้เรื่องนี้เลย'}, text='ไม่มีใครรู้เรื่องนี้เลย', rate=20)
        self.assertEqual(shown(plan, timing), [['ไม่', 'มี', 'ใครรู้เรื่องนี้เลย']])

    def test_a_short_word_before_a_long_line_comes_a_little_earlier_instead_of_flashing_by(self):
        plan, timing = told({'text': 'ไหมพรมของยายเล็กลงทุกวัน'}, {'text': 'แต่', 'level': 'key'}, {'text': 'หลานย้ายมานั่งข้างเตาทุกคืน'},
                            text='ไหมพรมของยายเล็กลงทุกวัน แต่หลานย้ายมานั่งข้างเตาทุกคืน', rate=14)
        rows = lettering.lines(plan, timing)
        self.assertEqual([[piece['text'] for piece in row['pieces']] for row in rows], [['ไหมพรมของยายเล็กลงทุกวัน'], ['แต่'], ['หลานย้ายมานั่งข้างเตาทุกคืน']])
        before, short, after = rows
        voiced = transitions.frame(short['pieces'][0]['s']) - lettering.LEAD
        self.assertLess(after['from'] - voiced, lettering.GLANCE)
        self.assertEqual((short['from'], short['until'] - short['from'], before['until']), (after['from'] - lettering.GLANCE, lettering.GLANCE, short['from']))

    def test_a_short_first_word_of_a_scene_stays_until_it_has_been_read(self):
        # Nothing stands before it that could give it time, so the line after it waits a moment.
        plan, timing = told({'text': 'แต่', 'level': 'name'}, {'text': 'หลานย้ายมานั่งข้างเตาทุกคืน'}, text='แต่หลานย้ายมานั่งข้างเตาทุกคืน', rate=14)
        first, second = lettering.lines(plan, timing)
        self.assertLess(transitions.frame(second['pieces'][0]['s']) - lettering.LEAD, lettering.GLANCE)
        self.assertEqual((first['from'], first['until'], second['from']), (0, lettering.GLANCE, lettering.GLANCE))

    def test_a_line_leaves_when_nobody_speaks_for_a_while(self):
        plan, timing = told({'text': 'ฝนหยุดแล้ว'}, {'text': 'แต่เธอยังไม่กลับมา'})
        line = timing['timeline'][0]
        for phrase in line['phrases'][1:]:
            phrase.update(s=phrase['s'] + 3, e=phrase['e'] + 3)
            for word in phrase['words']:
                word.update(s=word['s'] + 3, e=word['e'] + 3)
        timing['end'] += 3
        first, second = lettering.lines(plan, timing)
        self.assertTrue(first['leaves'])
        self.assertEqual(first['until'], transitions.frame(line['phrases'][0]['e'] + lettering.HOLD))
        self.assertFalse(second['leaves'])
        self.assertEqual(second['until'], transitions.frame(timing['end']))


class Tricks(unittest.TestCase):
    def piece(self, trick, level='key', total=60):
        return {'trick': trick, 'level': level, 'from': 30, 'until': 30 + total, 's': 32 / 30, 'e': 32 / 30 + 1.2, 'stands': False, 'width': 600, 'most': 2,
                'starts': [32 / 30 + i * .1 for i in range(12)], 'marks': list(range(0, 12, 2))}

    def test_every_movement_stays_drawable_and_ends_where_its_meaning_ends(self):
        for trick in ('none', 'pop', 'type', 'shake', 'drop', 'rise', 'shrink', 'grow', 'glow', 'wave', 'fade', 'strike', 'stamp'):
            piece = self.piece(trick)
            for i in range(6):
                poses = [lettering.pose(piece, f, i, 6) for f in range(60)]
                self.assertTrue(all(0 <= at['alpha'] <= 1 and .3 < at['scale'] < 2 and abs(at['x']) < 40 and abs(at['y']) < 160 for at in poses), trick)
                last = {name: value for name, value in poses[45 if trick != 'fade' else 30].items() if name != 'turn'}
                if trick == 'shrink':
                    self.assertLess(last['scale'], .85)
                elif trick == 'grow':
                    self.assertGreater(last['scale'], 1.1)
                elif trick == 'strike':
                    self.assertLess(last['alpha'], .7)
                elif trick != 'wave':
                    self.assertEqual({name: round(value, 3) for name, value in last.items()}, REST, trick)
        for alpha in [lettering.pose(self.piece('fade'), 59, i, 6)['alpha'] for i in range(6)]:
            self.assertLess(alpha, .6)

    def test_typed_letters_follow_the_voice(self):
        piece = self.piece('type')
        for i, mark in enumerate(piece['marks']):
            begin = transitions.frame(piece['starts'][mark]) - lettering.LEAD - piece['from']
            self.assertEqual([lettering.pose(piece, f, i, 6)['alpha'] > 0 for f in range(40)], [f >= begin for f in range(40)])

    @staticmethod
    def edges(piece):
        """How far this piece reaches to the left and to the right, over all its frames."""
        beside = lettering.PADDING if piece['level'] == 'punch' else 0
        middle, half = piece['left'] + piece['width'] / 2, piece['width'] / 2 + beside
        scales = [lettering.pose(piece, f)['scale'] for f in range(piece['until'] - piece['from'])]
        return middle - half * max(scales), middle + half * max(scales), max(scales) - min(scales)

    def test_a_growing_line_never_leaves_the_picture(self):
        for trick in ('grow', 'shrink'):
            for text in ('ใหญ่', 'ความคิดถึงที่ค่อยๆโตขึ้น', 'ความคิดถึงที่ค่อยๆโตขึ้นเรื่อยๆ'):
                for level in lettering.SIZES:
                    plan, timing = told({'text': text, 'level': level, 'trick': trick})
                    piece, = lettering.lines(plan, timing)[0]['pieces']
                    left, right, change = self.edges(piece)
                    self.assertTrue(20 <= left < right <= 1060, (trick, text, level, left, right))
                    self.assertGreater(change, .25)

    def test_a_growing_piece_never_touches_the_one_beside_it(self):
        for trick in ('grow', 'shrink'):
            for levels in (('key', 'say'), ('say', 'punch'), ('punch', 'key')):
                plan, timing = told({'text': 'ความคิดถึง', 'level': levels[0], 'trick': trick}, {'text': 'โตขึ้น', 'level': levels[1], 'trick': trick, 'join': True})
                first, second = lettering.lines(plan, timing)[0]['pieces']
                (_, right, change), (left, _, _) = self.edges(first), self.edges(second)
                self.assertGreater(left - right, 7, (trick, levels))
                self.assertGreater(change, .2)

    def test_a_struck_piece_is_crossed_out_from_left_to_right_after_it_has_been_read(self):
        plan, timing = told({'text': 'ของที่ไม่มีใครใช้แล้ว', 'trick': 'strike'})
        piece, = lettering.lines(plan, timing)[0]['pieces']
        drawn = re.findall(r'^Dialogue: 5,([^,]*),.*\\p1\}m (-?\d+) \d+ l (-?\d+) ', lettering.ass(plan, timing), re.M)
        self.assertEqual(drawn[0][0], lettering.clock(piece['from'] + lettering.struck(piece) + 1))
        self.assertGreaterEqual(lettering.struck(piece), lettering.GLANCE)
        ends = [int(right) for _, _, right in drawn]
        self.assertEqual(ends, sorted(ends))
        self.assertTrue(all(int(left) <= piece['left'] for _, left, _ in drawn) and ends[-1] >= piece['left'] + piece['width'])

    def test_thai_letters_keep_their_vowels_and_tone_marks(self):
        self.assertEqual([group for group in lettering.CLUSTER.findall('น้ำที่ไม่มีใครรู้ 50ปี') if group.strip()],
                         ['น้ำ', 'ที่', 'ไม่', 'มี', 'ใค', 'ร', 'รู้', '5', '0', 'ปี'])


class Colors(unittest.TestCase):
    @staticmethod
    def contrast(a, b):
        def light(color):
            parts = (int(color[i:i + 2], 16) / 255 for i in (1, 3, 5))
            return sum(w * (v / 12.92 if v <= .04045 else ((v + .055) / 1.055) ** 2.4) for w, v in zip((.2126, .7152, .0722), parts))
        x, y = sorted((light(a), light(b)))
        return (y + .05) / (x + .05)

    def test_the_colors_of_the_film_are_used_only_where_they_can_carry_words(self):
        self.assertEqual(lettering.colors(['#0b1026', '#ffcf4d', '#b3261e', '#eeeeee']), ('#ffcf4d', '#b3261e'))
        # Pale sand looks white beside white words, and gray or nearly black plates are no accent.
        self.assertEqual(lettering.colors(['#f2d9a0', '#555555', '#0b1026', 'red', None]), (lettering.YELLOW, lettering.RED))
        self.assertEqual(lettering.colors([]), (lettering.YELLOW, lettering.RED))

    def test_words_on_a_plate_can_always_be_read(self):
        for palette in ([], ['#e0503a'], ['#ff7755'], ['#2f6fb0'], ['#1f7a4d'], ['#ffe14d'], ['#7a1f5c'], PLAN['identity']['palette']):
            self.assertGreaterEqual(self.contrast(lettering.colors(palette)[1], lettering.CREAM), 3.4, palette)


class Written(unittest.TestCase):
    LATIN = re.compile(r'^Dialogue: (\d),[^,]*,[^,]*,Latin,.*\\pos\(540\.0,([\d.]+)\)(?:.*\\fs(\d+))?.*\}(.*)$', re.M)

    def test_a_long_english_line_breaks_into_two_rows_instead_of_leaving_the_picture(self):
        english = 'Grandmother kept every single letter that he had ever sent to her', 'and nobody in the whole village knew anything about it at all'
        for pieces, rows in (((english[0][:30], ''), 1), (english, 2), (('W' * 70, 'M' * 70), 2), (('W' * 70, ''), 1)):
            plan, timing = told({'text': 'ยายเก็บจดหมาย', 'en': pieces[0]}, {'text': 'ทุกฉบับ', 'en': pieces[1], 'join': True})
            plan['world'] = {**plan['world'], 'measure': {**plan['world']['measure'], 'badge': False}}
            self.assertEqual(len(lettering.lines(plan, timing)), 1)
            found = self.LATIN.findall(lettering.ass(plan, timing))
            written = [(float(y), int(size), text) for layer, y, size, text in found if layer == '4']
            self.assertEqual(' '.join(text for _, _, text in written), ' '.join(filter(None, pieces)))
            self.assertEqual(len(written), rows)
            for y, size, text in written:
                em = next(em for em in range(1, 60) if sum(lettering.face(lettering.LATIN, em).getmetrics()) == size)
                self.assertLessEqual(lettering.measure(text, em, lettering.LATIN), lettering.WIDTH - 48)
            # The plate behind the rows stays in the band that every scene keeps free, and the rows stay on it.
            (y, shape), = [(float(y), shape) for layer, y, _, shape in found if layer == '3']
            edges = [int(number) for number in re.findall(r'-?\d+', shape)][1::2]
            tall = max(edges) - min(edges)
            self.assertLessEqual(y + tall / 2, stage.WORDS[1] * 1920 + 1)
            self.assertTrue(all(y - tall / 2 <= row - size * .4 and row + size * .4 <= y + tall / 2 for row, size, _ in written), (y, tall, written))

    def test_an_event_begins_between_two_frames(self):
        for n in range(1, 20000):
            hours, minutes, seconds = lettering.clock(n).split(':')
            hundredths = round((int(hours) * 3600 + int(minutes) * 60) * 100 + float(seconds) * 100)
            self.assertLess((n - 1) * 1000 // 30, hundredths * 10)
            self.assertLessEqual(hundredths * 10, n * 1000 // 30)
        self.assertEqual(lettering.clock(0), '0:00:00.00')

    def test_words_are_never_code(self):
        plan, timing = told({'text': '{\\pos(0,0)}ฮา', 'en': '{\\b1}\nDialogue: x'}, text='{\\pos(0,0)}ฮา')
        plan['world'] = {**plan['world'], 'measure': {**plan['world']['measure'], 'name': '{\\fs900}ไหม'}}
        text = lettering.ass(plan, timing)
        self.assertNotRegex(text, r'\{\\pos\(0,0\)\}ฮา|\{\\b1\}|\{\\fs900\}')
        self.assertTrue(all(line.startswith('Dialogue: ') for line in text.split('[Events]\n')[1].splitlines()[1:]))

    def test_only_a_story_in_one_world_has_this_lettering(self):
        timing = voice(SCRIPT)
        creative = {**PLAN, 'selection': {'plan': PLAN}, 'settings': {}}
        self.assertEqual(lettering.film(creative, timing), {})
        creative['stage_version'] = stage.VERSION
        with_english = lettering.film(creative, timing)['text']
        self.assertIn('Grandma has one ball of yarn left', with_english)
        creative['settings'] = {'english_line': False}
        self.assertNotIn('Grandma', lettering.film(creative, timing)['text'])

    def test_the_story_counts_in_the_corner_only_when_the_plan_says_so(self):
        timing = voice(SCRIPT)
        name = PLAN['world']['measure']['name']
        text = lettering.ass(PLAN, timing)
        numbers = [int(number) for number in re.findall(r'\\an6[^}]*\}(\d+)', text)]
        self.assertIn(name, text)
        self.assertEqual((numbers[0], min(numbers), numbers[-1]), (100, 0, 100))
        plan = {**PLAN, 'world': {**PLAN['world'], 'measure': {**PLAN['world']['measure'], 'badge': False}}}
        self.assertNotIn(name, lettering.ass(plan, timing))

    def test_the_end_turns_into_the_beginning_only_on_the_same_picture(self):
        timing = voice(SCRIPT)
        self.assertEqual(lettering.again(PLAN, timing), lettering.AGAIN)
        for change in ({'spot': 'door'}, {'zoom': 2.5}, {'mood': 'night'}):
            plan = copy.deepcopy(PLAN)
            plan['scenes'][-1]['keys'][-1].update(change)
            self.assertEqual(lettering.again(plan, timing), 0, change)
        plan = copy.deepcopy(PLAN)
        plan['scenes'][-1]['set'] = 2
        self.assertEqual(lettering.again(plan, timing), 0)


class Film(unittest.TestCase):
    """The real caption renderer on a small film of plain colors."""
    @classmethod
    def setUpClass(cls):
        cls.folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.folder.cleanup)
        folder = Path(cls.folder.name)
        story = [('ฝนตกทุกคืน', 'say', 'none', 'It rained'), ('มีไฟกองเดียว', 'key', 'pop', 'one fire'), ('หมดเวลา', 'punch', 'stamp', '')]
        scenes = []
        for i, (text, level, trick, english) in enumerate(story):
            scene = copy.deepcopy(PLAN['scenes'][0])
            scene.update(seg=f's{i}', transition='cut', lettering=[{'text': text, 'level': level, 'trick': trick, 'en': english}])
            scene['keys'] = [{**scene['keys'][0], 'at': at} for at in (0, 1)]
            scenes.append(scene)
        cls.plan = {**PLAN, 'scenes': scenes}
        cls.timing = voice([{'id': f's{i}', 'text': row[0], 'beat': 'hook'} for i, row in enumerate(story)], rate=18)
        cls.cuts = transitions.boundaries(cls.timing)
        parts = []
        for i, color in enumerate(('0x204060', '0x206040', '0x402060')):
            parts.append(str(folder / f'{i}.mp4'))
            square = ",drawbox=x=490:y=1480:w=100:h=100:c=white:t=fill:enable='eq(n,0)'" if i == 0 else ''
            subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', f'color={color}:s=1080x1920:r=30{square}', '-frames:v', str(cls.cuts[i + 1] - cls.cuts[i]),
                            '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2', parts[-1]], check=True)
        creative = {'stage_version': stage.VERSION, 'selection': {'plan': cls.plan}}
        cls.film = subtitles.burn(parts, cls.timing, folder / 'out', scenes=scenes, **lettering.film(creative, cls.timing))
        raw = subprocess.check_output(['ffmpeg', '-v', 'error', '-i', cls.film, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-threads', '2', 'pipe:1'])
        cls.frames = np.frombuffer(raw, np.uint8).reshape(-1, 1920, 1080, 3)

    def where(self, n, color, near=40):
        """The box of all pixels of this color between the corner number and the English line: left, top, right, bottom."""
        wanted = np.array([int(color[i:i + 2], 16) for i in (1, 3, 5)])
        y, x = np.where((np.abs(self.frames[n][400:1330].astype(int) - wanted) < near).all(axis=2))
        return (x.min(), y.min() + 400, x.max(), y.max() + 400) if len(x) > 200 else None

    def test_it_has_exactly_the_frames_of_the_narration(self):
        transitions.verify(self.film, self.timing)
        self.assertEqual(len(self.frames), self.cuts[-1])

    def test_words_stand_in_the_band_that_every_scene_keeps_free(self):
        top, bottom = (part * 1920 for part in stage.WORDS)
        for n, color in ((self.cuts[1] - 2, lettering.WHITE), (self.cuts[2] - 2, lettering.YELLOW), (self.cuts[2] + 20, lettering.CREAM)):
            left, upper, right, lower = self.where(n, color, 20)
            self.assertTrue(60 <= left < right <= 1020 and top - 10 <= upper < lower <= bottom, (n, left, upper, right, lower))
            self.assertAlmostEqual(left + right, 1080, delta=24)
        # Nothing is written anywhere else, except the number of the story in its corner.
        for n in (10, self.cuts[1] + 12, self.cuts[2] + 20):
            still = self.frames[n].astype(int)
            changed = (np.abs(still - np.median(still.reshape(-1, 3)[::97], axis=0)) > 24).any(axis=2)
            self.assertFalse(changed[:200].any() or changed[360:int(top) - 25].any() or changed[int(bottom) + 12:].any(), n)

    def test_white_words_have_a_dark_edge_on_every_picture(self):
        n = self.cuts[1] - 2
        frame = self.frames[n].astype(int)
        white = (np.abs(frame - 255) < 20).all(axis=2)
        rows = np.flatnonzero(white[1100:1330].sum(axis=1) > 40) + 1100
        dark = (frame[rows] < 60).all(axis=2)
        # Left and right of every white run there is ink before the picture begins again.
        for row, line, ink in zip(rows, white[rows], dark):
            first, last = np.flatnonzero(line)[[0, -1]]
            self.assertTrue(ink[first - 9:first].any() and ink[last + 1:last + 10].any(), row)

    def test_words_change_with_the_voice_and_not_one_frame_later(self):
        for i, color in ((1, lettering.YELLOW), (2, lettering.CREAM)):
            self.assertIsNone(self.where(self.cuts[i] - 1, color, 20))
            self.assertIsNotNone(self.where(self.cuts[i] + 4, color, 20))

    def test_the_cover_has_its_words_from_the_very_first_frame(self):
        first, later = self.where(0, lettering.WHITE, 20), self.where(12, lettering.WHITE, 20)
        self.assertTrue(all(abs(a - b) <= 2 for a, b in zip(first, later)), (first, later))

    def test_the_last_frame_shows_the_first_picture_again(self):
        # The square in the opening picture is seen in its very first frame only, and comes back at the end.
        square = lambda n: self.frames[n, 1500:1560, 510:570].astype(int).mean()
        self.assertGreater(square(-1), square(2) + 60)
        self.assertGreater(square(0), square(2) + 60)
        corner = lambda n: self.frames[n, 1700, 540].astype(int)
        self.assertLess(np.abs(corner(-1) - corner(0)).max(), 8)
        self.assertGreater(np.abs(corner(-lettering.AGAIN - 1) - corner(0)).max(), 30)


if __name__ == '__main__':
    unittest.main()
