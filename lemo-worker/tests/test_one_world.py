"""A story that stays in one world: the opening scene paints the world, every other scene only uses it.

Runs the real worker loop and the real owner API against a disposable database.
Only the providers' HTTP answers, the voice and the scene renderer are replaced."""
import copy
import json
import re
import subprocess
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
from psycopg.types.json import Jsonb

from test_scene_outcomes import CLAUDE, lost
from test_scene_providers import PHOTO, claude, stream
from test_scene_redraw import Versions
from test_scene_review import RATES, REVIEW
from lemo_worker import coding, lettering, main, render, review, stage, world
from lemo_worker.typography import VERSION
from motion_worker.creative_ledger import cache_key
from motion_worker.timeline import build_timeline

STORY = json.loads((Path(__file__).parent / 'fixtures' / 'one-world.json').read_text())
WORLD = "Stage.world({finish: 'crayon', layers: [{depth: 1, paint(c, k) { k.ground(c, '#b98d62', [[0, 1400], [1080, 1400]]); }}], actors: {granny: {draw(c, p, s) {}}}});"
MENDED = WORLD.replace("'#b98d62'", "'#a87c51'")
NOTE = 'ยายหันหลังให้ตะกร้าไหม ให้หันหน้ามา'
BEFORE = WORLD.replace('granny', 'tum')  # The world of an earlier clip.
COMPOSE = render.compose_video  # The harness replaces it. The films below go through the real one.
VOICE, PLACE = 180, 3000  # Hertz of the two sounds, so that each can be measured in the finished film.


def code(name):
    return f"Stage.scene({{cast: s => [{{who: 'granny', at: 'chair'}}]}}); // {name}"


def part(name, script):
    return f'<script data-part="{name}">\n{script}\n</script>'


def billed(events, tokens):
    """The same reply at the price of this many tokens."""
    events[-2]['usage']['output_tokens'] = tokens
    return stream(*events)


def answer(scene=None, world=None, description='วาดฉาก', tokens=900):
    """One reply of the drawing brain with the scripts it returns."""
    html = (part('world', world) if world else '') + (part('scene', code(scene)) if scene else '')
    return billed(claude(json.dumps({'html': html, 'description': description}, ensure_ascii=False)), tokens)


class OneWorld(Versions):
    def setUp(self):
        super().setUp()
        self.pace = .03  # Seconds for each character of the voice.
        self.broken = set()  # Drawings whose code stops.
        self.slow = {}  # Seconds of rendering that the check of a drawing foretells.
        self.empty = set()  # Drawings that show nothing at some moment.
        self.stops = {}  # What the renderer says when it draws the whole scene, for drawings that only pass their check.
        self.late = set()  # Drawings whose page is not ready in time when the whole scene is drawn.

    def narrate(self, package):
        """A voice that speaks evenly. The worker's own functions turn it into words with times."""
        text, starts, ends, at = '', [], [], 0.
        for i, line in enumerate(package['script']):
            for character in ('' if i == 0 else ' ') + line['text']:
                text += character
                starts.append(at)
                at += self.pace
                ends.append(at)
        self.timing = {'end': at + .5, 'timeline': build_timeline(package['script'], text, starts, ends)}
        self.save_timing()

    def save_timing(self):
        key = f'timeline-{uuid.uuid4()}.json'
        self.store.put_bytes(key, json.dumps(self.timing).encode())
        self.db.q('UPDATE jobs SET stage_results=stage_results||%s WHERE id=%s', (Jsonb({
            'GENERATING_AUDIO': {'narration_key': 'voice.mp3'}, 'BUILDING_TIMELINE': {'timeline_key': key}}), self.job))

    def begin(self, people=(), **more):
        """An approved job for the first three scenes of the story, with its voice and the photos of these people."""
        plan = copy.deepcopy(STORY['creative'])
        plan['scenes'] = plan['scenes'][:3]
        plan['identity']['palette'] = [*plan['identity']['palette'][:-1], f'#{uuid.uuid4().hex[:6]}']  # No other test may have paid for these scenes.
        selection = {'selected': {'id': 'crayon-book'}, 'plan': plan}
        content = {'script': STORY['script'][:3], 'storyboard': [], 'voice': {'voice_id': 'thai', 'model_id': 'v4'}}
        allocations = {'coding': 1.2, 'compute': 1.2}
        settings = {'engine': 'lemo', 'max_usd': 3, 'scene_brain': CLAUDE, 'story_form': stage.FORM}
        job = self.start(CLAUDE, **{'visual_version': 2, 'typography_version': VERSION, 'stage_version': stage.VERSION, 'selection': selection,
                                    'scene_nonces': {}, 'allocations': allocations, 'max_usd': 3, 'character_notes': STORY['character_notes'], **more})
        self.db.q('UPDATE jobs SET package=package||%s WHERE id=%s', (Jsonb(content), job))
        self.db.q('UPDATE creative_approvals SET allocations=%s,max_usd=3 WHERE job_id=%s', (Jsonb(allocations), job))
        self.db.q("UPDATE drafts SET status='submitted',storyboard='{}',draft=%s,creative=%s WHERE job_id=%s", (
            Jsonb(content), Jsonb({'engine': 'lemo', 'settings': settings, 'selection': selection, 'character_notes': STORY['character_notes']}), job))
        for i, name in enumerate(people):
            self.db.q('INSERT INTO creative_job_references(job_id,reference_id,name,look,reference_image,image_hash) VALUES(%s,%s,%s,%s,%s,%s)',
                      (job, f'00000000-0000-4000-8000-00000000000{i}', name, Jsonb({'glasses': 'round'}), PHOTO['reference_image'], 'hash of ' + name))
        self.narrate(content)
        return job

    def clip(self, *answers, **more):
        job = self.begin(**more)
        self.brain.side_effect = answers or [answer('S1', WORLD), answer('S2'), answer('S3')]
        row = self.work()
        self.assertEqual(row['status'], 'READY_TO_POST', row['error'])
        return job

    def finished(self, **more):
        """A finished clip. From here on nobody may draw without being told to."""
        job = self.clip(**more)
        self.idle()
        return job

    def source(self, seg):
        return stage.parts(Path(self.store.get_file(self.scenes()[seg]['source_key'], str(self.folder / f'{uuid.uuid4()}.html'))).read_text())

    def rendered(self):
        """Which drawings went through the sandbox, by the name in their code."""
        return [self.name(call.args[0]) for call in self.renderer.call_args_list]

    @staticmethod
    def name(spec):
        return re.search(r'// (\w+)\n\}\)\(\);', spec['html'])[1]

    def told(self, number):
        """What the stage knows in one rendered page."""
        page = self.renderer.call_args_list[number].args[0]['html']
        return json.JSONDecoder().raw_decode(page, page.index('{"version": "one-world-v1"'))[0]

    def blocks(self, number):
        """The text of a request before its pictures and questions: one block, or two when Claude keeps the first for the requests after it."""
        content = self.brain.call_args_list[number].kwargs['json'].get('messages', [{'content': []}])[0]['content']
        return content[:2 if content and 'cache_control' in content[0] else 1]

    def prompt(self, number):
        return ''.join(block['text'] for block in self.blocks(number)) or super().prompt(number)

    def asked(self, number=0):
        return super().asked(number)[len(self.blocks(number)) - 1:]

    def limit(self, number):
        return self.brain.call_args_list[number].kwargs['json']['max_tokens']

    def test_the_opening_scene_paints_the_world_and_the_others_only_use_it(self):
        self.clip()
        opening, *later = [self.prompt(i) for i in range(3)]
        self.assertIn('html holds exactly two scripts', opening)
        self.assertNotIn('The world of this film', opening)
        for prompt in later:
            self.assertIn('html holds exactly one script', prompt)
            self.assertEqual(prompt.count(WORLD), 1)
            # One finished scene shows how this world is used. All later scenes get the same one, so that their requests begin alike.
            self.assertEqual([prompt.count(code(name)) for name in ('S1', 'S2')], [1, 0])
        # Claude then reads it again at a small part of its price, if it is marked. One hour, because a scene is rendered between two requests.
        alike, own = self.blocks(1)
        self.assertEqual(alike, {'type': 'text', 'text': alike['text'], 'cache_control': {'type': 'ephemeral', 'ttl': '1h'}})
        self.assertEqual(alike, self.blocks(2)[0])
        self.assertTrue(own['text'].startswith('\nTHE SCENE THAT YOU DRAW NOW') and WORLD in alike['text'])
        self.assertEqual(len(self.blocks(0)), 1)  # Only its own check begins like the opening request. A mark would save nothing.
        # The opening request pays for two scripts, so it may write more. Every other request keeps its limit.
        self.assertEqual([self.limit(i) for i in range(3)], [92000, 40000, 40000])
        self.assertEqual(self.rendered(), ['S1', 'S2', 'S3'])
        for seg, name in (('s1', 'S1'), ('s2', 'S2'), ('s3', 'S3')):
            self.assertEqual(self.source(seg), {'world': WORLD, 'scene': code(name)})

    def test_every_page_knows_its_own_camera_light_and_moments(self):
        self.clip()
        plan = STORY['creative']
        for i, scene in enumerate(plan['scenes'][:3]):
            told = self.told(i)
            self.assertEqual([(key['mood'], key['zoom'], key['level']) for key in told['keys']], [(key['mood'], key['zoom'], key['level']) for key in scene['keys']])
            self.assertEqual(len(told['events']), len(scene['events']))
            self.assertEqual(told['proof'], False)
        first = self.timing['timeline'][0]
        words = {word['w']: word['s'] for phrase in first['phrases'] for word in phrase['words']}
        # The camera reaches the basket when the voice says so, not at the half of the scene that the plan guessed.
        self.assertAlmostEqual(self.told(0)['keys'][1]['t'], words['ก้อน'], delta=.001)
        self.assertAlmostEqual(self.told(1)['start'], self.timing['timeline'][1]['s'], delta=.001)

    def test_the_painter_knows_when_its_acts_really_happen(self):
        self.clip()
        for i, scene in enumerate(STORY['creative']['scenes'][:3]):
            own, told = self.prompt(i).split('THE SCENE THAT YOU DRAW NOW', 1)[1], self.told(i)
            given = json.JSONDecoder().raw_decode(own[own.index('{'):])[0]['this_scene']
            self.assertEqual([event['second'] for event in given['events']], told['events'])
            self.assertEqual([key['second'] for key in given['keys']], [key['t'] for key in told['keys']])
            self.assertEqual(given['level_over_time'], told['levels'])
            self.assertEqual([event['action'] for event in given['events']], [event['action'] for event in scene['events']])

    def test_a_later_scene_cannot_repaint_the_world(self):
        self.clip(answer('S1', WORLD), answer('S2', WORLD.replace('granny', 'stranger')), answer('S3'))
        self.assertEqual({self.source(seg)['world'] for seg in ('s1', 's2', 's3')}, {WORLD})

    def test_an_answer_that_cannot_be_staged_uses_the_second_attempt(self):
        nothing = stream(*claude(json.dumps({'html': '<p>ภาพ</p>', 'description': 'ไม่มีโค้ด'}, ensure_ascii=False)))
        self.clip(answer('S1'), answer('S1', WORLD), nothing, answer('S2'), answer('S3'))
        self.assertRegex(self.prompt(1), 'could not be used: Claude .*data-part="world"')
        self.assertIn('html holds exactly two scripts', self.prompt(1))
        self.assertRegex(self.prompt(3), 'could not be used: Claude .*ไม่มีสคริปต์ของฉาก')
        self.assertEqual(self.brain.call_count, 5)

    def test_the_opening_scene_is_checked_for_the_whole_film(self):
        self.clip(answer('S1', WORLD), answer(world=MENDED, description='ปูพื้นให้เต็ม'), answer('S2'), answer(description='ไม่ต้องแก้'), answer('S3'), answer('S3B'),
                  scene_review=REVIEW, drawing_rates=RATES)
        asked = self.asked(1)
        question = next(text for text in asked if 'CHECK YOUR OWN PICTURE' in text)
        self.assertIn('world, scene or both', question)
        self.assertIn(WORLD, question)
        views = [text for text in asked if text.startswith('The world as a later scene sees it')]
        self.assertEqual(len(views), len(stage.views({**STORY['creative'], 'scenes': STORY['creative']['scenes'][:3]}, STORY['creative']['scenes'][0])))
        self.assertGreater(len(views), 1)
        # And every person and thing of the world, because nobody can repaint them later.
        self.assertEqual(len([text for text in asked if text.startswith('Every actor of your world')]), 1)
        # A picture says which act it shows.
        self.assertRegex('\n'.join(asked), r'(?m)^Frame \d of \d+ at \d\.\d s of \d\.\d s, 0\.\d s after s\.event\(1\) began\. Narration now: ')
        self.assertEqual(asked.count('image'), len([text for text in asked if text.startswith('Frame ')]) + len(views) + 1)
        # An answer with only the world keeps the scene, and every later scene stands in the corrected world.
        self.assertEqual(self.source('s1'), {'world': MENDED, 'scene': code('S1')})
        self.assertIn(MENDED, self.prompt(2))
        self.assertEqual(len({self.blocks(i)[0]['text'] for i in range(2, 6)}), 1, 'the checks of later scenes begin like their drawing requests')
        # It also sees how the finished scene uses this world.
        self.assertIn('Scene s1 of this film, finished in that world', self.prompt(2))
        self.assertIn(code('S1'), self.prompt(2))
        self.assertEqual(self.source('s2'), {'world': MENDED, 'scene': code('S2')})
        # A later scene is judged alone. Its world is approved and stays.
        question = next(text for text in self.asked(5) if 'CHECK YOUR OWN PICTURE' in text)
        self.assertIn('The world itself stays as it is', question)
        self.assertNotIn(MENDED, question)
        self.assertFalse([text for text in self.asked(5) if text.startswith(('The world as a later scene sees it', 'Every actor of your world'))])
        # Its pictures are taken when its acts have been done, which is another moment in every scene.
        told = self.told(-1)
        self.assertEqual([re.search(r' at ([\d.]+) s of', text)[1] for text in self.asked(5) if text.startswith('Frame ')],
                         [f'{moment:.1f}' for moment in stage.looks(told['events'], told['duration'])])
        self.assertEqual(self.source('s3'), {'world': MENDED, 'scene': code('S3B')})
        self.assertEqual([self.limit(i) for i in range(6)], [92000, 92000, 40000, 40000, 40000, 40000])

    def checked(self, *answers, **more):
        """A finished clip whose scenes were all looked at."""
        return self.clip(*(answers or [answer('S1', WORLD), answer(), answer('S2'), answer(), answer('S3'), answer()]), scene_review=REVIEW, drawing_rates=RATES, **more)

    def test_every_photo_stands_below_the_name_of_its_person(self):
        self.checked(people=['ตั้ม', 'มะลิ'])
        for i in range(6):
            first, photo, second, other = self.asked(i)[:4]
            self.assertRegex(first, '^Photo of ตั้ม')
            self.assertRegex(second, '^Photo of มะลิ')
            self.assertEqual((photo, other), ('image', 'image'))
            self.assertEqual(self.prompt(i).count('== THE PEOPLE IN THE PHOTOS =='), 1)
        self.assertEqual(len({self.blocks(i)[0]['text'] for i in range(2, 6)}), 1, 'the requests of all later scenes still begin alike')

    def test_the_check_of_the_world_compares_its_people_with_their_photos(self):
        begun, without = review.begun, []
        with patch.object(review, 'begun', side_effect=lambda ctx, brain, asked: without.append(cache_key('coding', brain['model'], asked)) or begun(ctx, brain, asked)):
            self.checked(people=['ตั้ม', 'มะลิ'])
        # What a request shows is part of what it is known by: this is another one than the check that showed no heads.
        self.assertEqual(len(without), 1)
        self.assertNotIn(without[0], [call['call_key'] for call in self.drawing()])
        asked = self.asked(1)
        self.assertRegex(next(text for text in asked if 'CHECK YOUR OWN PICTURE' in text), r'ตั้ม and มะลิ: compare .* with the photo')
        # The head of each person fills a good part of a picture of its own, so that a likeness can be seen at all.
        self.assertEqual(len([text for text in asked if text.startswith('The head of every person')]), 1)
        self.assertEqual(asked[-1], 'image')
        times = json.loads(re.search(r'const times = (\[[^\]]*\])', self.renderer.call_args_list[0].args[0]['html'])[1])
        self.assertEqual(times[-3:], [stage.ACTORS, stage.HEADS, stage.COST])
        # Nobody can repaint them afterwards, so the checks of later scenes do not ask for it.
        for i in (3, 5):
            self.assertFalse([text for text in self.asked(i) if 'with the photo' in text or text.startswith('The head of every person')])

    def test_a_check_that_began_before_there_was_a_picture_of_the_heads_is_not_paid_twice(self):
        # The release arrives while the opening scene is looked at. The worker before it did not ask for the heads.
        for asked_for, answered in ((answer(world=MENDED), True), (lost(), False)):
            with self.subTest(answered=answered):
                self.brain.reset_mock(side_effect=True)
                self.begin(people=['ตั้ม'], scene_review=REVIEW, drawing_rates=RATES)
                self.brain.side_effect = [answer('S1', WORLD), asked_for]
                with patch.object(review, 'begun', return_value=True), patch.object(review, 'repair_problem', side_effect=KeyboardInterrupt), \
                        patch.object(review, 'close_request', side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
                    self.work()
                self.assertEqual([self.brain.call_count, [text for text in self.asked(1) if str(text).startswith('The head of every person')]], [2, []])
                self.db.q('UPDATE jobs SET locked_by=NULL,locked_until=NULL WHERE id=%s', (self.job,))
                self.brain.side_effect = [answer('S2'), answer(), answer('S3'), answer()]
                self.assertEqual(self.work()['status'], 'READY_TO_POST')
                self.assertEqual(self.brain.call_count, 6, 'nobody asks for this check again')
                self.assertEqual(self.source('s2')['world'], MENDED if answered else WORLD)
                self.assertFalse([call for call in self.drawing() if call['status'] != 'complete'], 'an open request would stop every later version')

    def source_of(self, script, key):
        """A saved scene of an earlier clip."""
        self.store.put_bytes(key, stage.assemble(part('world', script) + part('scene', code('OLD'))).encode())
        return key

    def test_a_person_from_an_earlier_clip_keeps_the_drawing_of_that_clip(self):
        earlier = {'job_id': str(uuid.uuid4()), 'source_key': self.source_of(BEFORE, f'{uuid.uuid4()}.html'), 'style': 'crayon-book', 'people': ['ตั้ม']}
        with patch.object(coding, 'cached_call', wraps=coding.cached_call) as drawn, patch.object(review, 'cached_call', wraps=review.cached_call) as looked:
            self.checked(people=['ตั้ม', 'มะลิ'], earlier=earlier)
        # The request that paints the world and its own check read that code. Later scenes have the person in their world.
        self.assertEqual([self.prompt(i).count(BEFORE) for i in range(6)], [1, 1, 0, 0, 0, 0])
        question = next(text for text in self.asked(1) if 'CHECK YOUR OWN PICTURE' in text)
        self.assertRegex(question, r'มะลิ: compare .* with the photo')
        self.assertRegex(question, r'ตั้ม: compare .* with the code of the earlier film')
        self.assertEqual({self.source(seg)['world'] for seg in ('s1', 's2', 's3')}, {WORLD})
        # What an answer was paid for is found by its request, so only the request that used the code knows it.
        for calls in (drawn, looked):
            self.assertEqual([call.args[3].get('earlier', 'none') for call in calls.call_args_list if call.args[1] == 'coding'], [earlier, 'none', 'none'])

    def test_a_person_without_a_photo_of_today_keeps_the_earlier_drawing(self):
        # The owner removed the person from the list after the order, so the code of the earlier film is all there is.
        self.checked(people=[], earlier={'job_id': str(uuid.uuid4()), 'source_key': self.source_of(BEFORE, f'{uuid.uuid4()}.html'), 'style': 'crayon-book', 'people': ['ตั้ม']})
        self.assertIn(BEFORE, self.prompt(0))
        asked = self.asked(1)
        self.assertRegex(next(text for text in asked if 'CHECK YOUR OWN PICTURE' in text), r'ตั้ม: compare .* with the code of the earlier film')
        self.assertEqual(len([text for text in asked if text.startswith('The head of every person')]), 1)
        self.assertFalse([text for i in range(6) for text in self.asked(i) if 'THE PEOPLE IN THE PHOTOS' in text or 'with the photo' in text])

    def test_a_person_whose_earlier_drawing_is_gone_is_painted_from_the_photo(self):
        self.checked(people=['ตั้ม'], earlier={'job_id': str(uuid.uuid4()), 'source_key': f'{uuid.uuid4()}.html', 'style': 'crayon-book', 'people': ['ตั้ม']})
        for i in (0, 1):
            self.assertNotIn('THE SAME PEOPLE AS BEFORE', self.prompt(i))
            self.assertIn('photo of ตั้ม.', self.prompt(i))
        self.assertRegex(next(text for text in self.asked(1) if 'CHECK YOUR OWN PICTURE' in text), r'ตั้ม: compare .* with the photo')
        told = [row['message'] for row in self.db.q("SELECT message FROM job_events WHERE job_id=%s", (self.job,)) if 'ตอนก่อน' in row['message']]
        self.assertEqual(len(told), 1)
        self.assertIn('วาด ตั้ม จากรูป', told[0])

    def test_a_check_page_shows_the_places_of_later_scenes(self):
        self.clip(answer('S1', WORLD), answer(), answer('S2'), answer(), answer('S3'), answer(), scene_review=REVIEW, drawing_rates=RATES)
        proofs = [(self.told(i), json.loads(re.search(r'const times = (\[[^\]]*\])', call.args[0]['html'])[1]))
                  for i, call in enumerate(self.renderer.call_args_list) if 'const times = [' in call.args[0]['html']]
        self.assertEqual(len(proofs), 3)
        opening, times = proofs[0]
        self.assertTrue(opening['proof'])
        self.assertEqual([time for time in times if time < 0], [*[-1 - i for i in range(len(opening['survey']))], stage.ACTORS, stage.COST])
        self.assertEqual([[time for time in later if time < 0] for _, later in proofs[1:]], [[stage.COST]] * 2)

    def test_the_check_of_the_world_counts_for_the_longest_scene_of_the_film(self):
        # Nobody can repaint the world for a later scene, however short the scene is that paints it.
        self.clip(answer('S1', WORLD), answer(), answer('S2'), answer(), answer('S3'), answer(), scene_review=REVIEW, drawing_rates=RATES)
        opening, *later = [self.told(i) for i, call in enumerate(self.renderer.call_args_list) if 'const times = [' in call.args[0]['html']]
        longest = max(told['duration'] for told in (opening, *later))
        self.assertLess(opening['duration'], longest)
        self.assertEqual([told.get('longest') for told in (opening, *later)], [longest, None, None])

    def test_a_scene_that_renders_too_slowly_is_returned_with_the_reason(self):
        self.slow = {'S1': 290, 'S2': 290}
        self.clip(answer('S1', WORLD), answer('S1B', MENDED), answer('S2'), answer('S2B'), answer('S3'), answer(), scene_review=REVIEW, drawing_rates=RATES)
        told = [[text for text in self.asked(i) if 'to render and Studio stops' in text] for i in (1, 3, 5)]
        self.assertEqual([len(texts) for texts in told], [1, 1, 0])
        self.assertRegex(told[0][0], r'The longest scene of this film would take about 29\d s .* move what never changes into a layer, and draw the actors with fewer')
        self.assertRegex(told[1][0], r'^This scene would take about 29\d s .* That is a defect too: draw the actors with fewer')  # It cannot change a layer.
        self.assertEqual(self.source('s1'), {'world': MENDED, 'scene': code('S1B')})
        # Nobody but Studio reads the picture with the time.
        self.assertEqual(self.asked(3).count('image'), len([text for text in self.asked(3) if text.startswith('Frame ')]))

    def test_a_scene_that_stops_is_returned_with_what_the_renderer_saw(self):
        self.broken = {'S1', 'S2'}
        self.clip(answer('S1', WORLD), answer('S1B'), answer('S2'), answer('S2B'), answer('S3'), answer(), scene_review=REVIEW, drawing_rates=RATES)
        for i in (1, 3):
            self.assertIn('Studio could not render this scene: granny is not defined\nReturn every script that must change, complete, in html.', self.asked(i))
        self.assertEqual(self.source('s1'), {'world': WORLD, 'scene': code('S1B')})
        self.assertEqual(self.source('s2'), {'world': WORLD, 'scene': code('S2B')})

    def movie(self, spec, path):
        """Every check ends with a picture whose white bar says how many seconds the full render would take."""
        if self.name(spec) in self.broken:
            raise render.SceneFailed('Sandbox render failed', 'granny is not defined')
        times = re.search(r'const times = (\[[^\]]*\])', spec['html'])
        if not times and self.name(spec) in self.late:
            raise render.SceneStartupTimeout('ฉากเริ่มวาดภาพไม่ทันเวลาที่ renderer กำหนด', 'window.READY was not true')
        if not times and self.name(spec) in self.stops:
            raise render.SceneFailed('Sandbox render failed', self.stops[self.name(spec)])
        super().movie(spec, path)
        if not times:
            return
        bar = f"enable='gte(n,{len(json.loads(times[1])) - 1})':t=fill"
        seconds, film = self.slow.get(self.name(spec), 30), Path(path) / 'video.mp4'
        empty = f',drawbox=y=1536:h=192:c=white:{bar}' if self.name(spec) in self.empty else ''
        subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', film, '-vf', f'drawbox=c=black:{bar},drawbox=y=768:h=384:w={seconds * 1080 // 600}:c=white:{bar}{empty}',
                        '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', film.with_name('billed.mp4')], check=True)
        film.with_name('billed.mp4').replace(film)

    def verdicts(self):
        return {seg: entry['verdict'] for seg, entry in self.detail()['stage_results']['LEMO_REVIEW'].items()}

    def test_a_correction_that_shows_nothing_at_some_moment_is_not_used(self):
        self.empty = {'S2B'}
        self.clip(answer('S1', WORLD), answer(), answer('S2'), answer('S2B'), answer('S3'), answer(), scene_review=REVIEW, drawing_rates=RATES)
        self.assertEqual(self.verdicts(), {'s1': 'kept', 's2': 'rejected', 's3': 'kept'})
        self.assertEqual(self.source('s2')['scene'], code('S2'))

    # What an answer costs at $20 for a million tokens. The clips of these tests may cost $3.
    PRICE = {'input': 0, 'output': 20}

    def test_looking_at_the_world_is_worth_more_than_its_price_for_every_scene(self):
        # Painting the world costs $0.64 and correcting it as much again. Each scene inside it costs $0.10.
        self.clip(answer('S1', WORLD, tokens=32000), answer(world=MENDED, tokens=32000), answer('S2', tokens=5000), answer(tokens=5000),
                  answer('S3', tokens=5000), answer(tokens=5000), scene_review=REVIEW, drawing_rates=self.PRICE)
        self.assertEqual(self.verdicts(), {'s1': 'repaired', 's2': 'kept', 's3': 'kept'})

    def test_a_very_dear_world_gets_no_second_look_and_leaves_the_money_to_the_scenes(self):
        # $0.80 for the world. Another answer about it costs as much, and then three scenes at half of it might not fit any more.
        self.clip(answer('S1', WORLD, tokens=40000), answer('S2', tokens=5000), answer(tokens=5000), answer('S3', tokens=5000), answer(tokens=5000),
                  scene_review=REVIEW, drawing_rates=self.PRICE)
        self.assertEqual(self.verdicts(), {'s1': 'skipped', 's2': 'kept', 's3': 'kept'})

    def test_a_dear_world_does_not_end_the_film_before_its_second_scene(self):
        # The world costs $1.40. A second request at this price would be too much, but a scene costs a fraction of it.
        self.clip(answer('S1', WORLD, tokens=70000), answer('S2', tokens=5000), answer('S3', tokens=5000), drawing_rates=self.PRICE)

    def test_a_lost_answer_about_the_world_is_no_price_of_a_scene(self):
        # $1.00 for an answer that was cut off and $0.80 for the world. A scene as dear as the lost answer would be too much.
        self.clip(billed(claude('{', 'max_tokens'), 50000), answer('S1', WORLD, tokens=40000), answer('S2', tokens=5000), answer('S3', tokens=5000),
                  drawing_rates=self.PRICE)

    def test_a_lost_check_of_the_world_takes_no_check_from_the_scenes(self):
        # $0.68 for the world and, as nobody knows, as much for the lost answer about it. As the price of a scene it would leave nothing for a check.
        self.clip(answer('S1', WORLD, tokens=34000), lost(), answer('S2', tokens=5000), answer(tokens=5000), answer('S3', tokens=5000), answer(tokens=5000),
                  scene_review=REVIEW, drawing_rates=self.PRICE)
        self.assertEqual(self.verdicts(), {'s1': 'skipped', 's2': 'kept', 's3': 'kept'})

    def test_an_answer_about_the_world_is_awaited_as_long_as_it_may_take(self):
        # Studio listens to the painter of the world for 45 minutes and to every other one for 30, and then up to five minutes to a silent line.
        self.begin()
        self.db.q("UPDATE jobs SET status='CANCELLED',locked_until=NULL WHERE id=%s", (self.job,))
        ctx = SimpleNamespace(db=self.db, job={'id': self.job})
        for usage, minutes, awaited in (({'painted_world': True}, 48, True), ({'painted_world': True}, 52, False), (None, 33, True), (None, 37, False)):
            call = self.db.one("""INSERT INTO creative_calls(job_id,call_key,provider,model,category,request_hash,status,reserved_usd,usage,updated_at)
                VALUES(%s,%s,'anthropic','claude-opus-5-6','coding','x','started',.2,%s,now()-%s*interval '1 minute') RETURNING *""",
                               (self.job, f'waiting-{minutes}', usage and Jsonb(usage), minutes))
            self.assertEqual(coding.in_progress(ctx, call), awaited, (usage, minutes))

    def test_a_request_that_paints_the_world_says_so_from_its_start(self):
        # Another worker may have to tell how long it can still take.
        self.begin()
        seen = []
        def connected(*_, **__):
            seen.append(self.drawing()[-1]['usage'])
            return lost()
        self.brain.side_effect = connected
        self.assertEqual(self.work()['status'], 'FAILED')
        self.assertEqual(seen, [{'painted_world': True}])
        self.assertEqual(self.drawing()[-1]['usage'].get('painted_world'), True)

    def test_a_beginning_that_claude_keeps_for_an_hour_counts_with_its_price(self):
        # The server writes the dearest price of input into the approval: 1.25 times the plain one, for what is kept for five minutes. An hour costs twice the plain one.
        usage = {'input_tokens': 1000, 'cache_creation_input_tokens': 30000, 'cache_creation': {'ephemeral_1h_input_tokens': 30000}, 'output_tokens': 1000}
        self.assertAlmostEqual(coding.request_cost({'status': 'complete', 'actual_usd': None, 'usage': usage}, {'input': 5, 'output': 20}), (1000 * 5 + 30000 * 8 + 1000 * 20) / 1e6)

    def test_dear_scenes_still_stop_the_film_and_one_approval_finishes_it(self):
        self.begin(drawing_rates=self.PRICE)
        self.brain.side_effect = [answer('S1', WORLD, tokens=70000), answer('S2', tokens=35000), answer('S3', tokens=35000)]
        failed = self.work()
        self.assertEqual((failed['status'], self.brain.call_count), ('FAILED', 2))
        self.assertRegex(failed['error'], r'วงเงินที่อนุมัติ \$3\.00.*\$2\.10.*\$0\.70')
        # The new approval asks for the price of a scene and not for that of the world, also after the owner has it calculated again.
        report = self.inspect()
        self.assertEqual((report['quote']['reused'], report['quote']['write']), (['s1', 's2'], ['s3']))
        self.assertAlmostEqual(report['quote']['allocations']['coding'], .7 / .9, places=3)
        report = self.recalculate(report)
        self.assertAlmostEqual(report['quote']['allocations']['coding'], .7 / .9, places=3)
        self.approve(report)
        self.assertEqual(self.work()['status'], 'READY_TO_POST')

    def test_an_approval_that_paints_the_world_again_allows_for_its_price(self):
        self.begin(drawing_rates=self.PRICE, max_usd=10)
        self.brain.side_effect = [billed(claude('{', 'max_tokens'), 50000) for _ in range(2)]
        self.assertEqual(self.work()['status'], 'FAILED')
        report = self.inspect()
        for quote in (report['quote'], self.recalculate(report)['quote']):
            self.assertEqual(quote['write'], ['s1', 's2', 's3'])
            self.assertAlmostEqual(quote['coding_cap_per_scene'], 1 / .9, places=3)

    def test_an_approval_that_only_renders_the_world_again_asks_for_the_price_of_a_scene(self):
        # $1.00 for a world whose movie stopped. Its code is there, so nobody paints it again, and a scene inside it costs a part of that.
        self.stops = {'S1': 'rendering took longer than 300 seconds'}
        self.begin(drawing_rates=self.PRICE, max_usd=10)
        self.brain.side_effect = [answer('S1', WORLD, tokens=50000)]
        self.assertEqual(self.work()['status'], 'FAILED')
        self.prove_stop()
        report = self.inspect()
        for quote in (report['quote'], self.recalculate(report)['quote']):
            self.assertEqual((sorted(quote['sources']), quote['write']), (['s1'], ['s2', 's3']))
            self.assertAlmostEqual(quote['coding_cap_per_scene'], .5 / .9, places=3)

    def test_a_scene_that_is_written_again_is_told_why_it_stopped(self):
        for reason, told in (('Unknown actor "boy". Actors: granny', 'Unknown actor "boy". Actors: granny\n'),
                             ('rendering took longer than 300 seconds', 'rendering took longer than 300 seconds. To be faster, draw the actors with fewer')):
            with self.subTest(reason):
                self.stops = {'S2': reason}
                self.begin()
                self.brain.reset_mock()
                self.renderer.reset_mock()
                self.brain.side_effect = [answer('S1', WORLD), answer('S2'), answer('S2B'), answer('S3')]
                self.assertEqual(self.work()['status'], 'FAILED')
                self.prove_stop()
                report = self.recalculate(self.inspect(), rewrite=['s2'])
                # Another failure of the same job must not change the request that the owner approves now.
                self.approve(report)
                self.db.q("UPDATE jobs SET stage_results=stage_results||'{\"LEMO_SCENE_FAILURE\":{\"error\":\"something else\"}}' WHERE id=%s", (self.job,))
                row = self.work()
                self.assertEqual(row['status'], 'READY_TO_POST', row['error'])
                self.assertIn('Studio could not render the previous version: ' + told, self.prompt(2))
                self.assertIn(code('S2'), self.prompt(2))
                self.assertEqual(self.source('s2')['scene'], code('S2B'))

    def test_a_new_first_scene_keeps_the_world_of_the_others(self):
        self.finished()
        self.version(self.ask('s1', note=NOTE))
        self.produce(answer('NEW'))
        prompt = self.prompt(0)
        self.assertIn('html holds exactly one script', prompt)
        self.assertEqual(prompt.count(WORLD), 1)
        self.assertEqual(prompt.count(code('S1')), 1)
        self.assertTrue(any(NOTE in text for text in self.asked()))
        self.assertEqual(self.source('s1'), {'world': WORLD, 'scene': code('NEW')})
        self.assertEqual(self.rendered(), ['NEW'])

    def slower(self):
        """The owner wants another first picture, and a slower voice: no other scene of this version is finished when that one is drawn."""
        self.finished()
        self.pace = .04
        self.version(self.ask('s1', note=NOTE))

    def test_a_new_first_scene_keeps_the_world_of_scenes_that_are_only_rendered_again(self):
        self.slower()
        self.produce(answer('NEW', MENDED))
        self.assertIn('html holds exactly one script', self.prompt(0))
        self.assertEqual([self.prompt(0).count(text) for text in (WORLD, code('S2'))], [1, 1])
        self.assertEqual(self.limit(0), 40000)
        self.assertEqual({self.source(seg)['world'] for seg in ('s1', 's2', 's3')}, {WORLD})
        self.assertEqual(self.rendered(), ['NEW', 'S2', 'S3'])

    def test_such_a_first_scene_keeps_that_world_when_it_has_to_be_repaired(self):
        self.slower()
        self.stops = {'NEW': 'rendering took longer than 300 seconds'}
        self.brain.side_effect = [answer('NEW'), answer('NEW2', MENDED)]
        self.assertEqual(self.work()['status'], 'FAILED')
        self.prove_stop()
        report = self.recalculate(self.inspect(), rewrite=['s1'])
        quote = report['quote']
        self.assertEqual((quote['write'], sorted(quote['sources']), quote['reused']), (['s1'], ['s2', 's3'], []))
        self.assertEqual(quote['rewrite_sources']['s1']['stopped'], world.stopped('rendering took longer than 300 seconds', False))
        self.approve(report)
        row = self.work()
        self.assertEqual(row['status'], 'READY_TO_POST', row['error'])
        self.assertIn('html holds exactly one script', self.prompt(1))
        self.assertEqual({self.source(seg)['world'] for seg in ('s1', 's2', 's3')}, {WORLD})
        self.assertEqual(self.rendered(), ['NEW', 'NEW2', 'S2', 'S3'])

    def test_a_page_that_starts_too_late_is_returned_with_what_its_painter_can_do(self):
        # Layers are painted with the first frame. Before that only runs what stands outside of every function.
        for late, answers, told, silent in (
                ('S1', [answer('S1', WORLD), answer('S1B', MENDED), answer('S2'), answer('S3')], 'move that work into paint', 'The world script stays as it is'),
                ('S2', [answer('S1', WORLD), answer('S2'), answer('S2B'), answer('S3')], 'The world script stays as it is', 'move that work into paint')):
            with self.subTest(late):
                self.late = {late}
                self.begin()
                self.brain.reset_mock()
                self.renderer.reset_mock()
                self.brain.side_effect = answers
                self.assertEqual(self.work()['status'], 'FAILED')
                self.prove_stop()
                self.approve(self.inspect())
                row = self.work()
                self.assertEqual(row['status'], 'READY_TO_POST', row['error'])
                prompt = self.prompt(1 if late == 'S1' else 2)
                self.assertIn('Studio could not render the previous version: the page was not ready after 15 seconds. Until then only code outside of every function runs', prompt)
                self.assertIn(told, prompt)
                self.assertNotIn(silent, prompt)
                self.assertEqual(len({self.source(seg)['world'] for seg in ('s1', 's2', 's3')}), 1)

    def test_words_silence_sound_and_cuts_change_no_picture(self):
        self.finished()
        def edit(row):
            plan = row['creative']['selection']['plan']
            plan['scenes'][0]['lettering'][1]['trick'] = 'glow'
            plan['scenes'][0].update(hush=[], transition='match cut')
            plan['world'].update(beds=[], idea='')
            plan['world']['measure']['badge'] = False
        self.version(self.unasked('s1'), edit)
        self.assertEqual(set(self.forecast.values()), {'kept'})
        self.produce()
        self.assertEqual(self.renderer.call_count, 0)

    def test_a_longer_line_draws_its_own_scene_and_keeps_the_others(self):
        self.finished()
        def edit(row):
            row['script'][1]['text'] += ' แล้วก็ถักต่อไปเรื่อย ๆ'
        self.version(self.unasked('s1'), edit)
        self.produce(answer('NEW'))
        # The last scene starts later in the film now. Nothing inside it moved.
        self.assertEqual(self.rendered(), ['NEW'])

    def test_a_movie_whose_camera_would_miss_its_word_is_rendered_again_without_drawing(self):
        self.finished()
        reached = self.scenes()['s1']['stage']['keys'][1]['t']
        self.version(self.unasked('s1'))
        for phrase in self.timing['timeline'][0]['phrases']:
            for word in phrase['words']:
                word['s'] = round(word['s'] + .2, 3) if word['w'] == 'ก้อน' else word['s']
        self.save_timing()
        self.produce()
        self.assertEqual(self.rendered(), ['S1'])
        self.assertAlmostEqual(self.scenes()['s1']['stage']['keys'][1]['t'], reached + .2, delta=.001)

    def test_another_world_is_painted_anew_and_every_scene_moves_into_it(self):
        self.finished()
        def edit(row):
            row['creative']['selection']['plan']['world']['place'] = 'ห้องใต้หลังคาที่มีหน้าต่างบานเดียว'
        self.version(self.unasked('s1'), edit)
        self.assertEqual(set(self.forecast.values()), {'edited'})
        self.produce(answer('N1', MENDED), answer('N2'), answer('N3'))
        self.assertIn('html holds exactly two scripts', self.prompt(0))
        self.assertIn(WORLD, self.prompt(0))
        self.assertIn(MENDED, self.prompt(1))
        self.assertNotIn(WORLD, self.prompt(1))
        self.assertIn('It belonged to another world', self.prompt(1))
        self.assertEqual({self.source(seg)['world'] for seg in ('s1', 's2', 's3')}, {MENDED})

    def test_a_render_that_stopped_is_finished_with_the_same_page(self):
        self.begin()
        self.brain.side_effect = [answer('S1', WORLD), answer('S2'), answer('S3')]
        self.renderer.side_effect = self.stop_once
        self.stopped = False
        failed = self.work()
        self.assertEqual(failed['status'], 'FAILED')
        self.assertIn('Scene s2 failed', failed['error'])
        before = self.renderer.call_args_list[-1].args[0]['html']
        self.prove_stop()
        report = self.inspect()
        self.assertEqual((report['quote']['write'], report['quote']['render'], report['quote']['reused']), (['s3'], ['s2', 's3'], ['s1']))
        self.approve(report)
        row = self.work()
        self.assertEqual(row['status'], 'READY_TO_POST', row['error'])
        self.assertEqual(self.rendered(), ['S1', 'S2', 'S2', 'S3'])
        self.assertEqual(self.renderer.call_args_list[2].args[0]['html'], before)
        self.assertEqual(self.brain.call_count, 3)
        self.assertEqual(self.source('s3')['world'], WORLD)

    def stop_once(self, spec, path):
        if self.rendered()[-1] == 'S2' and not self.stopped:
            self.stopped = True
            raise RuntimeError('executor stopped')
        self.movie(spec, path)

    def prove_stop(self):
        """The receipt which proves that the open render stopped without a film."""
        call = self.db.one("SELECT * FROM creative_calls WHERE job_id=%s AND provider='executor' AND status<>'complete'", (self.job,))
        self.store.put_bytes(f"lemo-receipts/{call['id']}/stopped.json", json.dumps({
            'id': str(call['id']), 'hash': call['request_hash'], 'state': 'stopped_without_output', 'sandbox_id': 'fixture'}).encode())

    def film(self, **more):
        """A finished clip with its real last steps: the words on the picture, the mix and the film. Returns what the job saved."""
        job = self.begin(**more)
        for name, hertz, seconds in (('narration.mp3', VOICE, self.timing['end'] - .5), ('room.mp3', PLACE, 6)):
            sound = self.folder / name
            subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', f'sine=f={hertz}:r=48000:d={seconds}', '-b:a', '192k', str(sound)], check=True)
            self.store.put_file(name, str(sound))
        self.timing['cues'] = []
        self.save_timing()
        bed = {'id': 'room', 'prompt': 'quiet room', 'duration': 24, 'model_id': 'v3', 'gain': .3, 'from': 's1', 'to': 's3'}
        episode = self.db.one("INSERT INTO episodes(topic,title_th,status,ui_status) VALUES('one world','one world','NEW','ready') RETURNING id")['id']
        self.db.q('UPDATE jobs SET episode_id=%s,package=package||%s,stage_results=stage_results||%s WHERE id=%s', (
            episode, Jsonb({'beds': [bed], 'hushes': [{'seg': 's2', 'word': 'แถวเดียว', 'n': 0, 'seconds': .5}]}),
            Jsonb({'GENERATING_AUDIO': {'narration_key': 'narration.mp3', 'sfx': {}, 'music_key': None, 'beds': {'room': 'room.mp3'}}}), job))
        self.composer.side_effect = COMPOSE
        self.brain.side_effect = [answer('S1', WORLD), answer('S2'), answer('S3')]
        row = self.work()
        self.assertEqual(row['status'], 'READY_TO_POST', row['error'])
        self.idle()
        return self.composed()

    def composed(self):
        return self.detail()['stage_results']['RENDERING']

    def kept(self, key, name):
        return self.store.get_file(key, str(self.folder / f'{uuid.uuid4()}-{name}'))

    def frame(self, film, second):
        raw = subprocess.check_output(['ffmpeg', '-v', 'error', '-i', film, '-vf', f'select=gte(n\\,{round(second * 30)}),scale=270:480', '-frames:v', '1',
                                       '-f', 'rawvideo', '-pix_fmt', 'gray', '-threads', '1', 'pipe:1'])
        return np.frombuffer(raw, np.uint8).reshape(480, 270).astype(int)

    def test_the_finished_film_has_its_written_words_and_the_sound_of_its_place(self):
        saved = self.film()
        self.assertEqual(saved['caption_version'], lettering.VERSION)
        said = {word['w']: word for phrase in self.timing['timeline'][0]['phrases'] for word in phrase['words']}
        moment = said['ก้อน']['e'] + .3
        film, scene = self.kept(saved['final_key'], 'final.mp4'), self.kept(self.scenes()['s1']['video_key'], 's1.mp4')
        changed = np.abs(self.frame(film, moment) - self.frame(scene, moment)) > 60
        rows = np.flatnonzero(changed.sum(1) > 6) / 480
        line, counter = rows[rows > .3], rows[rows < .3]
        self.assertGreater(len(line), 10)
        self.assertTrue(stage.WORDS[0] - .05 < line.min() and line.max() < stage.WORDS[1] + .05, (line.min(), line.max()))
        self.assertTrue(len(counter) and counter.max() < .2, counter)  # What is left of the yarn, in the corner.
        self.assertIn('Grandma has', Path(self.kept(saved['captions_key'], 'words.ass')).read_text())

        sound = np.frombuffer(subprocess.check_output(['ffmpeg', '-v', 'error', '-i', film, '-ac', '1', '-ar', '48000', '-f', 'f32le', 'pipe:1']), np.float32)
        def loud(hertz, start, end):
            part = sound[round(start * 48000):round(end * 48000)]
            return abs(np.dot(part, np.exp(-2j * np.pi * hertz * np.arange(len(part)) / 48000))) / len(part)
        start = next(word['s'] for phrase in self.timing['timeline'][1]['phrases'] for word in phrase['words'] if word['w'] == 'แถว')
        alone, before = (start + .1, start + .4), (start - .8, start - .3)
        self.assertLess(loud(PLACE, *alone), loud(PLACE, *before) / 20)
        self.assertAlmostEqual(loud(VOICE, *alone) / loud(VOICE, *before), 1, delta=.2)
        self.assertGreater(loud(PLACE, self.timing['end'] - .5, self.timing['end'] - .4), loud(PLACE, *before))

    def old(self, **versions):
        """The finished clip as an earlier release would have left it, ready for the owner's free repair."""
        self.db.q("UPDATE jobs SET stage_results=jsonb_set(stage_results||%s,'{RENDERING}',(stage_results->'RENDERING')||%s) WHERE id=%s", (
            Jsonb({'UPLOADING_DRIVE': {'folder_name': 'story', 'video_url': 'final.mp4'}}), Jsonb(versions), self.job))

    def repair(self, route):
        answer = self.post(route)
        self.assertEqual(answer.status_code, 202, answer.text)
        row = self.work()
        self.assertEqual(row['status'], 'READY_TO_POST', row['error'])
        self.assertEqual(self.brain.call_count, 0)
        return self.composed()

    def test_the_free_repair_of_the_words_writes_them_again_over_the_same_pictures(self):
        before = self.film()
        self.old(caption_version='one-world-lettering-v0')
        after = self.repair('repair-captions')
        self.assertEqual(after['caption_version'], lettering.VERSION)
        self.assertNotEqual(after['captions_key'], before['captions_key'])
        self.assertEqual(*[Path(self.kept(saved['captions_key'], 'words.ass')).read_text() for saved in (before, after)])
        self.assertEqual(self.renderer.call_count, 0)

    def test_the_free_repair_of_text_inside_the_pictures_keeps_the_stage(self):
        self.film()
        pages = {seg: stage.parts(Path(self.kept(scene['source_key'], 'source.html')).read_text()) for seg, scene in self.scenes().items()}
        self.old(typography_version='older')
        self.enterContext(patch.object(main, 'stage_retype', lambda ctx: render.stage_retype(ctx, render=self.renderer)))
        after = self.repair('repair-typography')
        self.assertEqual((after['caption_version'], after['typography_version']), (lettering.VERSION, VERSION))
        self.assertEqual(self.rendered(), ['S1', 'S2', 'S3'])
        for i in range(3):
            self.assertEqual(self.told(i)['start'], 0 if not i else self.timing['timeline'][i]['s'])
        self.assertEqual({seg: self.source(seg) for seg in pages}, pages)

    def test_a_form_this_worker_does_not_know_stops_before_anything_is_paid(self):
        self.begin(stage_version='one-world-v2')
        self.preflight.side_effect = render.preflight
        with patch.object(render, 'style_spec'):
            failed = self.work()
        self.assertEqual((failed['status'], self.brain.call_count), ('FAILED', 0))
        self.assertIn('ต้องอัปเดต lemo-worker', failed['error'])

    def test_the_owner_approves_this_form_and_no_other(self):
        creative = {'selection': {'selected': {'id': 'crayon-book'}}, 'scene_brain': CLAUDE, 'revision': '1', 'stage_version': stage.VERSION}
        ctx = SimpleNamespace(pkg={'creative': creative}, job={'id': 'job'}, r={}, db=SimpleNamespace(
            one=lambda *_: {'revision': '1', 'quote': {'scene_brain': CLAUDE}}))
        with patch.object(render, 'style_spec'), self.assertRaisesRegex(RuntimeError, 'ไม่ตรงกับใบอนุมัติ'):
            render.preflight(ctx)


del Versions  # Its own file runs it.
