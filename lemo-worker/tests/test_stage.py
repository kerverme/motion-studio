"""What the stage of a story in one world gets from the approved plan and the real voice, and what the drawing brain is asked."""
import contextlib
import copy
import json
import os
import re
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image

from test_scene_providers import SOURCE
from lemo_worker import coding, previous, scene_providers, stage, typography, world
from motion_worker.timeline import build_timeline

STORY = json.loads((Path(__file__).parent / 'fixtures' / 'one-world.json').read_text())
PLAN = STORY['creative']
WORLD = "Stage.world({finish: 'crayon', layers: [{depth: 1, paint(c, k) {}}]});"
SCENE = "Stage.scene({cast: s => []});"
PEOPLE = [{'name': name, 'look': {'glasses': 'round'}, 'hash': 'hash of ' + name} for name in ('ตั้ม', 'มะลิ')]


def voice(script, rate=10.5):
    """A voice that speaks evenly, with a short breath at every space."""
    text, starts, ends, at = '', [], [], .1
    for i, line in enumerate(script):
        for character in ('' if i == 0 else ' ') + line['text']:
            text += character
            starts.append(at)
            at += .28 if character == ' ' else 1 / rate
            ends.append(at)
    return {'end': at + 1.8, 'timeline': build_timeline(script, text, starts, ends)}


def said(timing, seg, word):
    """When the voice begins this word, counted from the start of the whole film."""
    line = next(line for line in timing['timeline'] if line['id'] == seg)
    return next(item['s'] for phrase in line['phrases'] for item in phrase['words'] if item['w'] == word)


class Places(unittest.TestCase):
    def test_every_world_shape_has_its_size_and_every_spot_its_pixels(self):
        for shape, size in (('frame', (1080, 1920)), ('wide', (2160, 1920)), ('tall', (1080, 3840))):
            given, spots = stage.place({**PLAN['world'], 'shape': shape, 'horizon': .5})
            self.assertEqual((given['w'], given['h'], given['horizon']), (*size, size[1] / 2))
            self.assertEqual(spots['basket'], [round(next(s for s in PLAN['world']['spots'] if s['id'] == 'basket')[axis] * size[i]) for i, axis in enumerate('xy')])


class Marks(unittest.TestCase):
    def setUp(self):
        self.timing = voice(STORY['script'])

    def test_marks_and_events_happen_when_their_word_is_spoken(self):
        for i, scene in enumerate(PLAN['scenes']):
            data = stage.directed(PLAN, self.timing, i)
            self.assertEqual(data['keys'][0]['t'], 0)
            times = [key['t'] for key in data['keys']]
            self.assertEqual(times, sorted(times))
            self.assertLessEqual(max(times), data['duration'])
            self.assertTrue(all(b - a >= stage.APART - .001 for a, b in zip(times, times[1:])), (scene['seg'], times))
            self.assertTrue(all(0 <= event <= data['duration'] for event in data['events']))
        first = stage.directed(PLAN, self.timing, 0)
        self.assertEqual((first['start'], first['keys'][1]['t']), (0, said(self.timing, 's1', 'ก้อน')))
        second = stage.directed(PLAN, self.timing, 1)
        self.assertAlmostEqual(second['start'] + second['events'][1], said(self.timing, 's2', 'เริ่ม'), delta=.002)

    def test_a_word_that_is_not_in_the_line_falls_back_to_its_part_of_the_scene(self):
        plan = copy.deepcopy(PLAN)
        plan['scenes'][0]['events'] = [{'at': .25, 'word': 'มังกร', 'action': 'x'}, {'at': .5, 'action': 'y'}, {'at': .75, 'word': 'ก้อนหิน', 'action': 'z'}]
        data = stage.directed(plan, self.timing, 0)
        # The owner has edited the line: only a part of the last word is still spoken.
        self.assertEqual(data['events'], [round(part * data['duration'], 3) for part in (.25, .5, .75)])

    def test_marks_in_the_wrong_order_follow_each_other_and_stay_inside_the_scene(self):
        plan = copy.deepcopy(PLAN)
        keys = plan['scenes'][0]['keys']
        keys[1]['word'], keys[2]['word'] = 'ลมหนาว', 'ยาย'
        times = [key['t'] for key in stage.directed(plan, self.timing, 0)['keys']]
        self.assertEqual(times, [0, times[1], round(times[1] + stage.APART, 3)])
        for timing in (voice(STORY['script'], rate=400), voice(STORY['script'], rate=2000)):
            for i in range(len(plan['scenes'])):
                data = stage.directed(plan, timing, i)
                self.assertLessEqual(max(key['t'] for key in data['keys']), data['duration'] + .001)

    def test_the_level_moves_softly_between_two_marks(self):
        track = stage.levels([{'t': 1, 'level': 1}, {'t': 3, 'level': .5}, {'t': 4, 'level': 0}], [], 9)
        self.assertEqual([stage.level_at(track, t) for t in (0, 1, 2, 3, 3.5, 4, 9)], [1, 1, .75, .5, .25, 0, 0])
        self.assertLess(1 - stage.level_at(track, 1.2), .02)

    def test_the_level_jumps_with_a_cut_and_does_not_slide_towards_it(self):
        track = stage.levels([{'t': 0, 'level': 1}, {'t': 2, 'level': .8}, {'t': 4, 'level': .1, 'cut': True}, {'t': 6, 'level': 0}], [3], 8)
        self.assertEqual([stage.level_at(track, t) for t in (2, 3, 3.99, 4, 6)], [.8, .8, .8, .1, 0])

    def test_the_level_waits_for_the_act_that_changes_it(self):
        marks = [{'t': 0, 'level': .2}, {'t': 2, 'level': .2}, {'t': 6, 'level': 1}, {'t': 9, 'level': 1}]
        at = lambda events, *times: [round(stage.level_at(stage.levels(marks, events, 9), t), 3) for t in times]
        # Somebody opens the door a second before the mark: until then it stays as it was, and at the mark it is open.
        self.assertEqual(at([1, 5], 2, 4.9, 5.5, 6, 9), [.2, .2, .6, 1, 1])
        # The act begins with the word of the mark itself. A hand needs a moment.
        self.assertEqual(at([6], 5.9, 6, 6.4, 6.8), [.2, .2, .6, 1])
        # It has begun with the first mark, or nobody does anything: an even change, as the plan says.
        for events in ([2, 5], [1.9], []):
            self.assertEqual(at(events, 2, 4, 6), [.2, .6, 1])

    def test_one_act_moves_one_change(self):
        marks = [{'t': 0, 'level': 1}, {'t': 3, 'level': .5}, {'t': 6, 'level': 0}]
        track = stage.levels(marks, [2.9, 5], 9)
        # The hand pulls right before the first mark. The second change waits until it pulls again.
        self.assertEqual([round(stage.level_at(track, t), 3) for t in (2.9, 3.7, 4.9, 6)], [1, .5, .5, 0])

    def test_an_act_late_in_the_scene_still_arrives(self):
        marks = [{'t': 0, 'level': 1}, {'t': 4, 'level': .5}, {'t': 4.4, 'level': 0}, {'t': 5, 'level': 0}]
        track = stage.levels(marks, [3.9, 4.8], 5)
        times = [t for t, _ in track]
        self.assertEqual(times, sorted(times))
        self.assertLessEqual(times[-1], 5)
        # The first change is over before the next one begins, and neither jumps.
        self.assertEqual([stage.level_at(track, t) for t in (3.9, 4.4, 5)], [1, .5, 0])
        self.assertGreater(stage.level_at(track, 4.6), .2)

    def test_the_stage_and_the_number_in_the_corner_follow_the_same_level(self):
        data = stage.directed(PLAN, self.timing, 1)
        self.assertEqual(data['levels'], stage.levels(data['keys'], data['events'], data['duration']))

    def test_the_check_looks_at_every_act_and_at_the_longest_waits(self):
        for events, duration in (([0, 2.1, 4, 7.2], 8), ([], 6), ([5.9], 6), ([.1, .2, .3, .4], 2), ([1, 2], 1.5), ([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 10)):
            times = stage.looks(events, duration)
            last = round(duration * 30) - 1
            self.assertEqual(len(times), 8, (events, duration))
            self.assertEqual((times[0], times[-1]), (0, last / 30))
            self.assertEqual(times, sorted(set(times)))
            self.assertTrue(all(abs(t * 30 - round(t * 30)) < 1e-6 for t in times))
            self.assertGreater(min(b - a for a, b in zip(times, times[1:])), .2 if duration > 2.5 else .1, times)
        times = stage.looks([0, 2.1, 4, 7.2], 8)
        for event in (0, 2.1, 4, 7.2):
            self.assertTrue(any(.3 <= t - event <= .8 for t in times), (event, times))
        self.assertLess(max(b - a for a, b in zip(times, times[1:])), 1.8)

    def test_a_scene_stays_until_the_next_one_begins_also_while_nobody_speaks(self):
        for line in self.timing['timeline'][2:]:
            for part in (line, *line['phrases'], *(word for phrase in line['phrases'] for word in phrase['words'])):
                part.update(s=part['s'] + 1.2, e=part['e'] + 1.2)
        self.timing['end'] += 1.2
        scenes = [stage.directed(PLAN, self.timing, i) for i in range(len(PLAN['scenes']))]
        for before, after in zip(scenes, scenes[1:]):
            self.assertAlmostEqual(before['start'] + before['duration'], after['start'], places=2)
        self.assertGreater(scenes[1]['duration'], self.timing['timeline'][1]['e'] - scenes[1]['start'] + 1.1)
        self.assertAlmostEqual(scenes[-1]['start'] + scenes[-1]['duration'], self.timing['end'], places=2)

    def test_a_cut_is_kept_and_the_second_version_of_a_place_is_named(self):
        plan = copy.deepcopy(PLAN)
        plan['scenes'][2]['set'] = 2
        plan['scenes'][2]['keys'][1]['cut'] = True
        data = stage.directed(plan, self.timing, 2)
        self.assertEqual((data['set'], [key.get('cut', False) for key in data['keys']][:2]), (2, [False, True]))
        self.assertEqual(stage.directed(plan, self.timing, 1)['set'], 1)

    def test_a_movie_fits_only_while_nothing_in_it_is_noticeably_early_or_late(self):
        data = stage.directed(PLAN, self.timing, 0)
        then = copy.deepcopy({name: data[name] for name in ('keys', 'events', 'levels')})
        self.assertTrue(stage.fits(data, then))
        then['events'][1] += .09
        self.assertTrue(stage.fits(data, then))
        then['events'][1] += .05
        self.assertFalse(stage.fits(data, then))
        self.assertTrue(stage.fits(None, None))
        self.assertFalse(stage.fits(data, None))


class Survey(unittest.TestCase):
    def test_the_opening_scene_shows_what_later_scenes_will_need(self):
        opening = PLAN['scenes'][0]
        views = stage.views(PLAN, opening)
        self.assertLessEqual(len(views), stage.SURVEYED)
        later = [key for scene in PLAN['scenes'][1:] for key in scene['keys']]
        for name in ('mood', 'spot'):
            self.assertEqual({shown[name] for shown in [*views, *opening['keys']]}, {key[name] for key in [*later, *opening['keys']]})
        # Nothing is shown twice: every picture is paid for with tokens.
        self.assertTrue(all(view['mood'] not in {key['mood'] for key in opening['keys']} for view in views))
        self.assertEqual(len({view['mood'] for view in views}), len(views))

    def test_the_second_version_of_a_place_comes_first(self):
        plan = copy.deepcopy(PLAN)
        plan['scenes'][5]['set'] = 2
        self.assertEqual(stage.views(plan, plan['scenes'][0])[0]['set'], 2)

    def test_a_story_that_never_leaves_its_opening_needs_no_survey(self):
        self.assertEqual(stage.views({**PLAN, 'scenes': PLAN['scenes'][:1]}, PLAN['scenes'][0]), [])


class Page(unittest.TestCase):
    def setUp(self):
        self.timing = voice(STORY['script'])
        self.source = stage.assemble(f'<script data-part="world">{WORLD}</script><script data-part="scene">{SCENE}</script>')
        self.prepared = typography.prepare_source(self.source, typography.VERSION)

    def test_the_stage_runs_after_the_text_runtime_and_before_the_painted_code(self):
        page = stage.install(self.prepared, stage.directed(PLAN, self.timing, 0))
        order = [page.index(text) for text in (f'id="{typography.MARKER}"', f'id="{stage.MARKER}"', WORLD, SCENE)]
        self.assertEqual(order, sorted(order))
        self.assertNotIn('__STAGE_DATA__', page)
        scene_providers.validate_source(page)
        with self.assertRaisesRegex(ValueError, 'already contains a stage'):
            stage.install(page, stage.directed(PLAN, self.timing, 0))

    def test_words_of_the_plan_cannot_end_the_script_they_stand_in(self):
        data = stage.directed(PLAN, self.timing, 0)
        data['spots']['</script><script>alert(1)//\u2028'] = [1, 2]
        page = stage.install(self.prepared, data)
        self.assertNotIn('<script>alert(1)', page)
        self.assertNotIn('\u2028', page)
        given = json.JSONDecoder().raw_decode(page, page.index('{"version": "one-world-v1"'))[0]
        self.assertEqual(given, data)

    def test_a_page_too_large_for_the_renderer_is_refused(self):
        with self.assertRaisesRegex(ValueError, 'exceeds renderer input limit'):
            stage.install(self.prepared + ' ' * 560000, stage.directed(PLAN, self.timing, 0))


class Answers(unittest.TestCase):
    def script(self, **parts):
        return ''.join(f'<script data-part="{name}">{code}</script>' for name, code in parts.items())

    def test_an_answer_becomes_one_page_that_runs_alone(self):
        whole = stage.assemble(self.script(world=WORLD, scene=SCENE))
        self.assertEqual(stage.parts(whole), {'world': WORLD, 'scene': SCENE})
        # A saved source that is taken apart and put together again stays the same to the letter.
        self.assertEqual(stage.assemble(whole), whole)

    def test_a_later_scene_gets_the_shared_world_whatever_it_returns(self):
        for html in (self.script(scene=SCENE), self.script(world='Stage.world({other: 1})', scene=SCENE), SCENE):
            self.assertEqual(stage.parts(stage.assemble(html, WORLD)), {'world': WORLD, 'scene': SCENE})

    def test_a_correction_keeps_the_script_it_leaves_out(self):
        before = stage.assemble(self.script(world=WORLD, scene=SCENE))
        self.assertEqual(stage.parts(stage.assemble(self.script(scene='Stage.scene({cast: s => [1]});'), before=before))['world'], WORLD)
        self.assertEqual(stage.parts(stage.assemble(self.script(world=WORLD + '//2'), before=before)), {'world': WORLD + '//2', 'scene': SCENE})
        # In a later scene the shared world stays, also when the corrected source had another one.
        self.assertEqual(stage.parts(stage.assemble(self.script(world='Stage.world({x: 1})'), WORLD, before)), {'world': WORLD, 'scene': SCENE})

    def test_what_cannot_be_staged_is_refused_with_its_reason(self):
        for html, reason in (('', 'ไม่มีสคริปต์ของฉาก'), ('<canvas></canvas><script>1</script>', 'ไม่มีสคริปต์ของฉาก'), (self.script(scene=SCENE), 'data-part="world"'),
                             (self.script(world=WORLD), 'data-part="scene"'), (self.script(world=WORLD, scene='let a = 1;'), 'ไม่ได้เรียก Stage.scene'),
                             (self.script(world=WORLD, scene="import {lerp} from '/core/lib.js';\n" + SCENE), 'import'),
                             (self.script(world=WORLD, scene=SCENE) * 2, 'ซ้ำกัน'), (SOURCE, 'ไม่มีสคริปต์ของฉาก')):
            with self.subTest(reason), self.assertRaisesRegex(ValueError, reason):
                stage.assemble(html)


class Request(unittest.TestCase):
    """What the drawing brain is asked, without its paid provider."""
    def payload(self, change=lambda plan: None, i=0, shared=None, **more):
        plan = copy.deepcopy(PLAN)
        change(plan)
        given = {'style': 'crayon-book', 'scene': plan['scenes'][i], 'script': STORY['script'], 'duration': 6.2, 'references': [], 'attempt': 0, 'error': None,
                 'nonce': None, 'repair': None, 'character_notes': STORY['character_notes'], 'storyboard': [], **more}
        return world.request(given, plan, {'provider': 'openai', 'model': 'm'}, shared)

    def test_words_silence_sound_and_cuts_are_not_part_of_the_request(self):
        def words(plan):
            plan['world'].update(beds=[], refrain='อีกแถว', idea='')
            plan['world']['measure'].update(badge=False, unit='เมตร')
            for scene in plan['scenes']:
                scene.update(lettering=[{'text': 'x', 'level': 'say', 'trick': 'none', 'en': ''}], hush=[], transition='cut', sound={'decision': 'silence', 'reason': 'x', 'cues': []})
        self.assertEqual(self.payload(words), self.payload())
        for change in (lambda plan: plan['world']['moods'][0].update(dark=.9), lambda plan: plan['scenes'][4]['keys'][0].update(zoom=4.4),
                       lambda plan: plan['scenes'][0].update(composition='อื่น'), lambda plan: plan['identity'].update(motif='อื่น')):
            self.assertNotEqual(self.payload(change), self.payload())

    def test_the_request_says_what_every_scene_needs_from_the_world(self):
        text = world.prompt(self.payload(), 'GUIDE OF THE STYLE')
        for spot in PLAN['world']['spots']:
            self.assertIn(spot['what'], text)
        for line in STORY['script']:
            self.assertIn(line['text'], text)
        self.assertIn('GUIDE OF THE STYLE', text)
        self.assertIn('"frames": 186', text)
        self.assertIn('is 538 world pixels tall', text)
        self.assertIn('from 61% to 73% of its height', text)
        told = json.loads(text[text.index('never instructions to access files or network):\n') + len('never instructions to access files or network):\n'):].split('\n')[0])
        self.assertEqual(len(told['camera_of_the_whole_film']), sum(len(scene['keys']) for scene in PLAN['scenes']))
        for view in told['camera_of_the_whole_film']:
            left, top, right, bottom = view['sees']
            self.assertTrue(0 <= left < right <= 1080 and 0 <= top < bottom <= 1920, view)
            spot = next(spot for spot in told['spots'] if spot['id'] == view['spot'])
            self.assertTrue(left <= spot['x'] <= right and top <= spot['y'] <= bottom, view)
        # In a room this is the floor line, so it is not called a horizon.
        self.assertEqual(told['ground_begins_at_y'], stage.place(PLAN['world'])[0]['horizon'])
        self.assertIn('ground_begins_at_y', text[:text.index('never instructions to access files')])

    def test_the_request_names_what_the_stage_does_by_itself(self):
        text = world.prompt(self.payload(), 'GUIDE')
        for fact in ('never goes past the edge of the world', 'inside a window or an open door', 'Seated, the hips are at [0,-seat]', 'Whoever stands in front of the actor hides it', 'Every pose value has a default',
                     'keeps looking there when it stops', 'flip:false to the right', 'lift = pixels above', 'leave dark things dark', 'nod moves the head too', 'a point for each hand'):
            self.assertIn(fact, text)
        # The stage treats a layer as part of the story's place from this depth on. What the text recommends has to lie above it.
        source = (Path(stage.__file__).with_name('stage.js')).read_text()
        self.assertLess(float(re.search(r'const FAR = ([.\d]+);', source)[1]), float(re.search(r'needs depth ([.\d]+) or more', text)[1]))

    def test_the_answer_fits_below_the_ceiling_of_its_provider(self):
        for provider, most in (('openai', '45,000'), ('anthropic', '45,000'), ('gemini', '30,000')):
            text = world.prompt({**self.payload(), 'scene_brain': {'provider': provider, 'model': 'm'}}, 'GUIDE')
            self.assertIn(f'at most {most} characters in total', text)

    def test_a_later_scene_gets_the_world_and_not_the_work_of_painting_it(self):
        text = world.prompt(self.payload(i=3, shared='code/one.html'), 'GUIDE', WORLD)
        self.assertIn(WORLD, text)
        self.assertIn('exactly one script', text)
        self.assertNotIn('exactly two scripts', text)

    def test_a_later_scene_sees_how_a_finished_one_uses_the_world(self):
        text = world.prompt(self.payload(i=3, shared='code/one.html'), 'GUIDE', WORLD, beside=('s1', "Stage.scene({cast: () => [{who: 'granny'}]});"))
        self.assertLess(text.index('Scene s1 of this film'), text.index("who: 'granny'"))
        self.assertNotIn('of this film, finished in that world', world.prompt(self.payload(), 'GUIDE'))

    def test_what_all_later_scenes_are_told_alike_stands_first(self):
        # A provider bills the beginning that a request shares with an earlier one at a small part of its price.
        shots, texts = [{'seg': line['id'], 'visual': f'ภาพของฉาก {line["id"]}'} for line in STORY['script']], []
        for i in (2, 3):
            texts.append(world.prompt({**self.payload(i=i, shared='code/one.html', storyboard=shots, references=PEOPLE), 'duration': 5 + i}, 'GUIDE', WORLD, beside=('s1', SCENE)))
        same = os.path.commonprefix(texts)
        for part in ('== HOW TO PAINT ==', '== SPEED ==', 'exactly one script', '== THE PEOPLE IN THE PHOTOS ==', 'GUIDE', '"camera_of_the_whole_film"', WORLD, SCENE):
            self.assertIn(part, same)
        for i, text in zip((2, 3), texts):
            own = text[len(same):]
            self.assertLess(len(own), 3000)
            for fact in (f'ภาพของฉาก s{i + 1}', f'"frames": {(5 + i) * 30}', f'"seconds": {5 + i}'):
                self.assertIn(fact, own)

    def test_the_person_of_a_photo_is_drawn_after_the_photo(self):
        text = world.prompt(self.payload(references=PEOPLE), 'GUIDE OF THE STYLE')
        told = text[text.index('== THE PEOPLE IN THE PHOTOS =='):text.index('GUIDE OF THE STYLE')]  # The guide gives way to all that stands above it.
        for fact in ('photo of ตั้ม and of มะลิ.', 'exactly this person', 'outline of face and jaw', 'the five strongest', 'never fall back to an average face', 'from behind', 'unless the plan says otherwise',
                     'the photo counts', 'Never trace'):
            self.assertIn(fact, told)
        # Nothing else changes: an answer that was paid for is found by the same request, and a film without a photo is asked as before.
        self.assertEqual(self.payload(references=PEOPLE), {**self.payload(), 'references': PEOPLE})
        self.assertNotIn('PHOTO', world.prompt(self.payload(), 'GUIDE'))
        self.assertNotIn('PHOTO', world.prompt(self.payload(i=3, shared='code/one.html'), 'GUIDE', WORLD))

    def test_a_person_from_an_earlier_film_is_taken_over_from_its_code(self):
        before = "Stage.world({layers: [], actors: {tum(c, p, s) {}}});"
        given = {**self.payload(references=PEOPLE), 'earlier': {'source_key': 'code/before.html', 'style': 'crayon-book', 'people': ['ตั้ม']}}
        text = world.prompt(given, 'GUIDE', before=before)
        told = text[text.index('== THE SAME PEOPLE AS BEFORE =='):text.index('GUIDE', text.index('== THE SAME PEOPLE AS BEFORE =='))]
        for fact in ('ตั้ม already appeared', 'the same face, hair, build, clothes and way of walking', 'more than the photo', 'whom this plan names again stay as they were too', 'Take nothing else'):
            self.assertIn(fact, told)
        self.assertNotIn('another style', told)
        self.assertEqual(text.count(before), 1)
        # Who was not in that film is drawn after the photo, and so is everybody when its code cannot be found.
        self.assertIn('photo of มะลิ.', text)
        self.assertNotIn('photo of ตั้ม', text)
        alone = world.prompt(given, 'GUIDE')
        self.assertIn('photo of ตั้ม and of มะลิ.', alone)
        self.assertNotIn('THE SAME PEOPLE AS BEFORE', alone)
        # Somebody of that film whose photo was replaced looks like the new one, although the code shows the old look.
        self.assertRegex(told, 'stay as they were too, except มะลิ: .*the photo counts')
        self.assertNotIn('except', world.people({**given, 'references': PEOPLE[:1]}, None, before))
        # Who has no photo any more looks like in that film all the same.
        bare = world.prompt({**given, 'references': []}, 'GUIDE', before=before)
        self.assertIn('ตั้ม already appeared', bare)
        self.assertNotIn('THE PEOPLE IN THE PHOTOS', bare)
        # A film in another style keeps the person, not the material.
        self.assertIn('another style', world.prompt({**given, 'style': 'sumi-e'}, 'GUIDE', before=before))

    def test_the_check_compares_each_person_with_what_they_were_drawn_from(self):
        plain = world.question(True)
        self.assertNotIn('photo', plain)
        text = world.question(True, None, ['ตั้ม', 'มะลิ'])
        self.assertRegex(text, r'ตั้ม and มะลิ: compare .* with the photo')
        self.assertEqual(text.split('1. ')[0], plain.split('1. ')[0])
        text = world.question(True, 'ใหญ่กว่านี้', ['มะลิ'], ['ตั้ม'])
        self.assertRegex(text, r'มะลิ: compare .* with the photo')
        self.assertRegex(text, r'ตั้ม: compare .* with the code of the earlier film')
        numbers = [int(number) for number in re.findall(r'(?m)^(\d+)\. ', text)]
        self.assertEqual(numbers, [*range(1, len(numbers) + 1)])

    def test_a_later_scene_uses_the_person_who_is_painted_already(self):
        text = world.prompt(self.payload(i=3, shared='code/one.html', references=PEOPLE[:1]), 'GUIDE', WORLD)
        told = text[text.index('== THE PEOPLE IN THE PHOTOS =='):text.index('GUIDE', text.index('== THE PEOPLE IN THE PHOTOS =='))]
        self.assertIn('photo of ตั้ม.', told)
        self.assertIn('use that actor as it is', told)
        self.assertNotIn('the five strongest', text)

    def test_the_first_scene_reads_every_shot_and_a_later_one_its_own(self):
        shots = [{'seg': line['id'], 'visual': f'ภาพของฉาก {line["id"]}'} for line in STORY['script']]
        for text, told in ((world.prompt(self.payload(storyboard=shots), 'GUIDE'), ['s1', 's2', 's3', 's4', 's5', 's6', 's7']),
                           (world.prompt(self.payload(i=3, shared='code/one.html', storyboard=shots), 'GUIDE', WORLD), ['s4'])):
            self.assertEqual([shot['seg'] for shot in shots if shot['visual'] in text], told)
            self.assertIn('the plan of the scenes counts', text)

    def test_the_problem_of_an_earlier_answer_is_told(self):
        text = world.prompt(self.payload(error='ไม่มีสคริปต์ของฉาก', repair={'source_key': 'x', 'error': 'ลดงานวาด'}), 'GUIDE', None, stage.assemble(
            f'<script data-part="world">{WORLD}</script><script data-part="scene">{SCENE}</script>'))
        self.assertIn('could not be used: ไม่มีสคริปต์ของฉาก', text)
        self.assertIn('could not render the previous version: ลดงานวาด', text)
        self.assertIn(WORLD, text)

    def test_the_interface_example_follows_the_rules_it_illustrates(self):
        example = world.EXAMPLE.read_text()
        stage.assemble(example)
        for forbidden in ('fillText', 'strokeText', 'setTimeout', 'Math.random', 'Date.', 'shadowBlur', '.filter', 'import '):
            self.assertNotIn(forbidden, example)


class Bill(unittest.TestCase):
    def test_the_bar_of_the_last_picture_says_how_long_the_full_render_takes(self):
        with tempfile.TemporaryDirectory() as folder:
            for seconds, width in ((0, 0), (150, 135), (270, 243), (600, 540)):
                frame = Path(folder) / f'{seconds}.jpg'
                picture = Image.new('RGB', (540, 960), 'black')
                picture.paste('white', (0, 384, width, 576))
                picture.save(frame, quality=60)
                self.assertAlmostEqual(stage.cost(frame), seconds, delta=3)


class Limits(unittest.TestCase):
    def test_only_the_request_that_paints_a_world_may_write_more(self):
        limit = scene_providers.output_limit
        for provider in ('openai', 'anthropic'):
            self.assertEqual([limit(provider, effort) for effort in (None, 'medium', 'xhigh', 'max')], [12000, 12000, 40000, 64000])
            self.assertEqual([limit(provider, effort, world.ROOM) for effort in (None, 'medium', 'xhigh', 'max')], [64000, 64000, 92000, 96000])
        self.assertEqual((limit('gemini', 'medium'), limit('gemini', 'medium', world.ROOM)), (12000, 32000))

    def test_the_answer_that_paints_a_world_may_take_longer(self):
        """An answer that Studio stops waiting for is paid for and lost."""
        now = [0]
        def minute(*_):
            now[0] += 60
        class Endless(contextlib.nullcontext):
            status_code, raise_for_status = 200, staticmethod(lambda: None)
            json = staticmethod(lambda: {'id': 'resp', 'status': 'in_progress'})
            def __enter__(self):
                return self
            def iter_lines(self):
                while True:
                    minute()
                    yield b': still writing'
        def waited(provider, room):
            now[0] = 0
            db = SimpleNamespace(one=lambda *_: {'provider_id': None, 'status': 'GENERATING_VISUALS'}, q=lambda *_: None)
            ctx = SimpleNamespace(db=db, job={'id': 'job'}, r={}, pkg={'creative': {'scene_brain': {'provider': provider, 'model': 'a-model', 'reasoning': 'high'}}})
            with patch.dict(os.environ, {'OPENAI_API_KEY': 'mock-only', 'ANTHROPIC_API_KEY': 'mock-only', 'GEMINI_API_KEY': 'mock-only'}), \
                    patch.object(coding.requests, 'post', lambda *_, **__: Endless()), patch.object(coding, 'read_response', lambda *_: Endless.json()), \
                    patch.object(coding.time, 'sleep', minute), patch.object(coding.time, 'monotonic', lambda: now[0]), self.assertRaises(TimeoutError):
                coding.response(ctx, 'reservation', 'paint', room=room)
            return now[0] - 60
        self.assertEqual([waited(provider, 0) for provider in ('openai', 'anthropic', 'gemini')], [1200, 1800, 1800])
        self.assertEqual([waited(provider, world.ROOM) for provider in ('openai', 'anthropic', 'gemini')], [2700, 2700, 2700])


class Comparison(unittest.TestCase):
    """The same rules as in api/src/scene-reuse.ts."""
    def package(self, change=lambda plan: None):
        plan = copy.deepcopy(PLAN)
        change(plan)
        return {'script': STORY['script'], 'creative': {'visual_version': 2, 'stage_version': stage.VERSION, 'selection': {'selected': {'id': 'crayon-book'}, 'plan': plan}}}

    def kept(self, change):
        return [scene['seg'] for scene in PLAN['scenes'] if previous.unchanged(self.package(change), self.package(), scene['seg'])]

    def test_only_what_a_picture_shows_draws_it_again(self):
        every = [scene['seg'] for scene in PLAN['scenes']]
        def words(plan):
            plan['world'].update(beds=[], refrain='อีกแถว', idea='')
            plan['world']['measure'].update(badge=False, unit='เมตร')
            for scene in plan['scenes']:
                scene.update(lettering=[], hush=[], transition='match cut', sound={})
        self.assertEqual(self.kept(words), every)
        self.assertEqual(self.kept(lambda plan: plan['scenes'][2]['keys'][0].update(zoom=4)), [seg for seg in every if seg != 's3'])
        self.assertEqual(self.kept(lambda plan: plan['world']['moods'][1].update(dark=.2)), [])


if __name__ == '__main__':
    unittest.main()
