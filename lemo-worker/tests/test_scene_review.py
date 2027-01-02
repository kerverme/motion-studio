"""The drawing brain sees its rendered scene and may repair it once, inside the approved two attempts per scene.

Runs the real worker loop and the real owner API against a disposable database.
Only the providers' HTTP answers and the scene renderer are replaced."""
import json
import math
import os
import subprocess
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import MagicMock, patch

import requests
from PIL import Image
from psycopg.types.json import Jsonb

from test_scene_outcomes import CLAUDE, LemoJob, cut, drawn, film, lost, openai, refusal
from test_scene_providers import PHOTO, SOURCE, claude, refused, stream
from lemo_worker import render, review, stills

REVIEW = {'version': 1}
RATES = {'input': 4, 'output': 20}
FIXED = SOURCE.replace('window.READY=true', 'window.FIXED=true;window.READY=true')
MOVED = 'ย้ายป้ายลงมาไม่ให้บังหน้า'


def answer(html='', description='ภาพครบถ้วน ไม่ต้องแก้'):
    return stream(*claude(json.dumps({'html': html, 'description': description}, ensure_ascii=False)))


def drawing_answer():
    return stream(*claude())


class Pictures(unittest.TestCase):
    def test_the_brain_sees_every_moment_it_is_told_about(self):
        """ffmpeg 7.1 in the worker images took chosen frames for a film with 25 frames per second and left some out. So every check was skipped
        and every redraw stopped. Version 6 does that only with a film that has fewer frames per second, like this one."""
        with tempfile.TemporaryDirectory() as folder:
            film, times = Path(folder) / 'video.mp4', stills.moments(3)
            # Every frame is a little brighter than the one before it.
            subprocess.run(['ffmpeg', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=108x192:r=10', '-vf', "geq=lum='16+2*N':cb=128:cr=128",
                            '-frames:v', '90', '-pix_fmt', 'yuv420p', str(film)], check=True)
            shown = [Image.open(path).convert('L').resize((1, 1)).getpixel((0, 0)) for path in stills.extract(film, Path(folder) / 'pictures', times)]
        for time, light in zip(times, shown, strict=True):
            self.assertAlmostEqual(light, time * 30 * 2 * 255 / 219, delta=2)


class RendererAnswers(unittest.TestCase):
    """Only the scene's own failure may become a question to the brain."""
    def failure(self, text, status=422):
        reply = MagicMock(ok=False, status_code=status, text=json.dumps({'error': text}))
        reply.json.return_value = {'error': text}
        reply.__enter__.return_value = reply
        with patch.dict(os.environ, {'LEMO_EXECUTOR_URL': 'https://executor.example', 'LEMO_EXECUTOR_TOKEN': 'fixture'}), \
                patch('requests.post', return_value=reply), self.assertRaises(RuntimeError) as raised:
            render.remote_render({}, 'unused')
        return raised.exception

    def test_what_the_renderer_saw_is_kept_without_its_stack(self):
        crash = ('Sandbox render failed: \n/renderer/render.mjs:41\npage.evaluate: ReferenceError: card is not defined\n    at render (http://scene/film:9:3)\n'
                 '    at /renderer/render.mjs:41:16\n  name: \'ReferenceError\'\n}')
        self.assertEqual(self.failure(crash).reason, 'page.evaluate: ReferenceError: card is not defined')
        late = 'Sandbox render failed: \nfile:///renderer/render.mjs:44\nError: A character cannot fit the text area\n    at file:///renderer/render.mjs:44:9'
        self.assertEqual(self.failure(late).reason, 'Error: A character cannot fit the text area')
        slow = self.failure('Sandbox render failed: Render execution time exceeded')
        self.assertEqual(slow.reason, 'rendering took longer than 300 seconds')
        started = self.failure('Sandbox render failed: \npage.waitForFunction: Timeout 15000ms exceeded.\n    at /renderer/render.mjs:30:12')
        self.assertIsInstance(started, render.SceneStartupTimeout)
        self.assertIn('window.READY was not true', started.reason)

    def test_a_sandbox_failure_is_not_blamed_on_the_scene(self):
        for text, status in (('Sandbox render failed: docker: Error response from daemon: OCI runtime create failed', 422),
                             ('Invalid render request', 422), ('Sandbox render failed: \n    at /renderer/render.mjs:41:16', 500)):
            self.assertNotIsInstance(self.failure(text, status), render.SceneFailed, text)

    def test_the_frames_shown_are_frames_of_the_full_render(self):
        for duration in (.2, 2, 7.3, 12.733, 40):
            times = review.moments(duration)
            self.assertEqual((times[0], times[-1]), (0, (math.ceil(duration * 30) - 1) / 30))
            self.assertLessEqual(len(times), 8)
            self.assertEqual(times, sorted(set(times)))
            self.assertTrue(all(abs(time * 30 - round(time * 30)) < 1e-9 for time in times))


class SceneReview(LemoJob):
    def setUp(self):
        super().setUp()
        self.store.put_bytes('timeline.json', json.dumps({'end': 2, 'timeline': [{'id': 'cover', 's': 0, 'e': 2, 'phrases': [
            {'text': 'ประโยคแรก', 's': 0, 'e': 1}, {'text': 'ประโยคหลัง', 's': 1.2, 'e': 2}]}]}).encode())
        self.pause = self.enterContext(patch.object(review.time, 'sleep'))
        # What the next proofs show. Each entry is a picture, an exception, or the seconds the renderer needed.
        self.proofs = []

    def movie(self, spec, path):
        super().movie(spec, path)
        if not self.is_proof(spec):
            return
        shown = self.proofs.pop(0) if self.proofs else 'testsrc2'
        if isinstance(shown, Exception):
            raise shown
        seconds = shown if isinstance(shown, int) else 5
        picture = shown if isinstance(shown, str) else 'testsrc2'
        subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', picture + ('=' if '=' not in picture else ':') + 's=108x192:r=30',
                        '-frames:v', str(math.ceil(spec['duration'] * spec['fps'])), '-pix_fmt', 'yuv420p', str(Path(path) / 'video.mp4')], check=True)
        (Path(path) / 'metadata.json').write_text(json.dumps({'render_seconds': seconds}))

    @staticmethod
    def is_proof(spec):
        return 'const times = [' in spec['html']

    def start(self, brain=CLAUDE, nonce=None, **more):
        return super().start(brain, nonce, **{'scene_review': REVIEW, 'drawing_rates': RATES, **more})

    def saved(self):
        """(review entry, rendered scene) of the one scene."""
        stages = self.detail()['stage_results']
        return stages['LEMO_REVIEW']['cover'], stages['LEMO_RENDER']['scenes'][0]

    def rendered(self):
        """Every scene source the renderer got, as (proof or full render, repaired or not)."""
        return [('proof' if self.is_proof(call.args[0]) else 'full', 'window.FIXED' in call.args[0]['html']) for call in self.renderer.call_args_list]

    def nothing_waits(self):
        self.assertEqual({call['status'] for call in self.drawing()} - {'complete', 'reconciled'}, set())
        claims = self.db.q("SELECT 1 FROM creative_cache WHERE result->>'owner'=%s", (self.job,))
        self.assertEqual(claims, [])

    def test_a_scene_without_defects_is_checked_once_and_kept(self):
        self.start()
        self.brain.side_effect = [drawing_answer(), answer()]
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        entry, scene = self.saved()
        self.assertEqual((entry['verdict'], entry['description']), ('kept', 'ภาพครบถ้วน ไม่ต้องแก้'))
        self.assertEqual(scene['source_key'], entry['written'])
        self.assertEqual(self.rendered(), [('proof', False), ('full', False)])

        first, second = (call.kwargs['json'] for call in self.brain.call_args_list)
        self.assertEqual((first['model'], first['output_config']['effort']), (second['model'], second['output_config']['effort']))
        content = second['messages'][0]['content']
        self.assertTrue(content[0]['text'].startswith(first['messages'][0]['content'][0]['text']), 'the original request comes first')
        self.assertIn('CHECK YOUR OWN PICTURE', content[1]['text'])
        self.assertIn(SOURCE, content[1]['text'])
        labels = [part['text'] for part in content[2:] if part['type'] == 'text']
        self.assertEqual(len(labels), 8)
        self.assertEqual([part['type'] for part in content[2:]], ['text', 'image'] * 8)
        self.assertRegex(labels[0], 'Frame 1 of 8 at 0.0 s of 2.0 s.*ประโยคแรก')
        self.assertRegex(labels[4], 'at 1.1 s.*Narration now: none')
        self.assertRegex(labels[7], 'at 2.0 s.*ประโยคหลัง')

        calls = self.drawing()
        self.assertEqual(len(calls), 2)
        self.assertLessEqual(sum(call['reserved_usd'] for call in calls), .5)
        sheet = self.db.one("SELECT * FROM assets WHERE job_id=%s AND kind='scene_proof'", (self.job,))
        self.assertEqual((sheet['storage_key'], sheet['meta']['seg']), (entry['before'], 'cover'))
        self.assertTrue(self.store.exists(sheet['storage_key']))
        self.nothing_waits()

    def test_a_person_from_a_photo_is_named_and_compared_with_it(self):
        self.start()
        self.db.q('INSERT INTO creative_job_references(job_id,reference_id,name,look,reference_image,image_hash) VALUES(%s,%s,%s,%s,%s,%s)',
                  (self.job, str(uuid.uuid4()), 'ตั้ม', Jsonb({'glasses': 'round'}), PHOTO['reference_image'], 'photo'))
        self.brain.side_effect = [drawing_answer(), answer()]
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        for i in (0, 1):
            text, name, photo = [part.get('text', part['type']) for part in self.brain.call_args_list[i].kwargs['json']['messages'][0]['content']][:3]
            self.assertIn('exactly this person', text)
            self.assertRegex(name, '^Photo of ตั้ม')
            self.assertEqual(photo, 'image')
        question = self.brain.call_args_list[1].kwargs['json']['messages'][0]['content'][3]['text']
        self.assertRegex(question, r'(?m)^8\. ตั้ม: compare .* with the photo')

    def test_a_defect_is_repaired_and_the_repair_is_rendered(self):
        self.start()
        self.brain.side_effect = [drawing_answer(), answer(FIXED, MOVED)]
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        entry, scene = self.saved()
        self.assertEqual((entry['verdict'], entry['description']), ('repaired', MOVED))
        self.assertNotEqual(entry['written'], entry['source_key'])
        self.assertEqual(scene['source_key'], entry['source_key'])
        self.assertEqual(self.rendered(), [('proof', False), ('proof', True), ('full', True)])
        self.assertTrue(self.store.exists(entry['before']) and self.store.exists(entry['after']))
        event = self.db.one("SELECT message,level FROM job_events WHERE job_id=%s AND message LIKE '%%แก้ฉาก%%'", (self.job,))
        self.assertEqual((event['message'], event['level']), ('ฉาก cover: สมองตรวจภาพแล้วแก้ฉาก · ' + MOVED, 'info'))
        shown = self.http.get(self.base + self.job + '?view=tracking', timeout=12).json()
        self.assertEqual(shown['stage_results']['LEMO_REVIEW']['cover']['verdict'], 'repaired')
        self.assertEqual({a['storage_key'] for a in shown['assets'] if a['kind'] == 'scene_proof'}, {entry['before'], entry['after']})

    def test_later_scenes_follow_the_repaired_first_scene(self):
        scenes = [{'seg': 'cover'}, {'seg': 'second'}]
        self.store.put_bytes('timeline.json', b'{"end":4,"timeline":[{"id":"cover","s":0,"e":2},{"id":"second","s":2,"e":4}]}')
        job = self.start(allocations={'coding': 1, 'compute': 1}, max_usd=2,
                         selection={'selected': {'id': 'dataviz'}, 'plan': {'identity': {}, 'scenes': scenes}})
        self.db.q("UPDATE jobs SET package=jsonb_set(package,'{script}',%s) WHERE id=%s",
                  (json.dumps([{'id': scene['seg'], 'text': 'บท'} for scene in scenes]), job))
        self.db.q("UPDATE creative_approvals SET allocations=%s,max_usd=2 WHERE job_id=%s", (json.dumps({'coding': 1, 'compute': 1}), job))
        self.brain.side_effect = [drawing_answer(), answer(FIXED, MOVED), drawing_answer(), answer()]
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.assertIn('window.FIXED', self.prompt(2))
        stages = self.detail()['stage_results']
        self.assertEqual({seg: entry['verdict'] for seg, entry in stages['LEMO_REVIEW'].items()}, {'cover': 'repaired', 'second': 'kept'})
        self.assertEqual([call['reserved_usd'] for call in self.drawing()], [self.drawing()[0]['reserved_usd']] * 4)

    def test_a_repair_that_breaks_the_scene_is_not_used(self):
        for proof, reason in ((render.SceneFailed('Renderer', 'page.evaluate: ReferenceError: card is not defined'), 'card is not defined'),
                              ('color=c=black', 'ไม่เห็นภาพ'), (60, 'เรนเดอร์ช้า')):
            with self.subTest(reason=reason):
                self.renderer.reset_mock()
                self.start()
                self.proofs = ['testsrc2', proof]
                self.brain.side_effect = [drawing_answer(), answer(FIXED, MOVED)]
                self.assertEqual(self.work()['status'], 'READY_TO_POST')
                entry, scene = self.saved()
                self.assertEqual(entry['verdict'], 'rejected')
                self.assertIn(reason, entry['problem'])
                self.assertEqual(scene['source_key'], entry['written'])
                self.assertEqual(self.rendered(), [('proof', False), ('proof', True), ('full', False)])

    def test_a_scene_that_cannot_run_is_repaired_from_its_error(self):
        self.start()
        self.proofs = [render.SceneFailed('Renderer', 'page.evaluate: ReferenceError: missing is not defined')]
        self.brain.side_effect = [drawing_answer(), answer(FIXED, 'แก้ตัวแปรที่หายไป')]
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        asked = self.brain.call_args_list[1].kwargs['json']['messages'][0]['content']
        self.assertEqual([part['type'] for part in asked], ['text'] * 3)
        self.assertIn('could not render this scene: page.evaluate: ReferenceError: missing is not defined', asked[-1]['text'])
        self.assertEqual(self.saved()[0]['verdict'], 'repaired')

    def test_a_scene_too_slow_to_render_is_reported_as_a_defect(self):
        self.start()
        self.proofs = [60]
        self.brain.side_effect = [drawing_answer(), answer(FIXED, 'วาดฉากหลังครั้งเดียว')]
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        asked = self.brain.call_args_list[1].kwargs['json']['messages'][0]['content']
        # 45 s for 8 frames is 338 s for the 60 frames of this scene.
        self.assertIn('would take about 338 s to render', asked[-1]['text'])
        self.assertEqual(self.saved()[0]['verdict'], 'repaired')

    def test_a_check_that_fails_never_stops_the_clip(self):
        busy = lambda: refused(429, {'error': {'message': 'Rate limited'}})
        for replies, reason in (([refused(400, {'error': {'message': 'image exceeds 5 MB'}})], 'HTTP 400.*image exceeds 5 MB'),
                                ([cut()], 'Claude.*โทเค็น'), ([refusal()], 'Claude.*bio'), ([lost()], '^ChunkedEncodingError$'),
                                ([answer('<p>ไม่มีภาพ</p>')], 'Canvas'), ([busy(), busy()], 'HTTP 429')):
            with self.subTest(reason=reason):
                self.start()
                self.brain.reset_mock()
                self.brain.side_effect = [drawing_answer(), *replies]
                self.assertEqual(self.work()['status'], 'READY_TO_POST')
                self.assertEqual(self.brain.call_count, 1 + len(replies))
                entry, scene = self.saved()
                self.assertEqual((entry['verdict'], scene['source_key']), ('skipped', entry['written']))
                self.assertRegex(entry['problem'], reason)
                self.nothing_waits()

    def test_an_answer_that_never_arrived_stays_visible_as_an_unknown_cost(self):
        self.start()
        self.brain.side_effect = [drawing_answer(), lost()]
        self.work()
        call = self.drawing()[1]
        self.assertEqual((call['status'], call['usage'], call['actual_usd']), ('complete', None, None))

    def test_openai_checks_its_scene_too_and_a_lost_check_is_closed(self):
        self.start({'provider': 'openai', 'model': 'gpt-6.2-sol', 'reasoning': 'high'})
        self.brain.side_effect = [drawn(), openai('queued')]
        self.saved_answer.side_effect = requests.ConnectionError()
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        content = self.brain.call_args_list[1].kwargs['json']['input'][0]['content']
        self.assertEqual([part['type'] for part in content], ['input_text', 'input_text'] + ['input_text', 'input_image'] * 8)
        self.assertEqual(self.saved()[0]['verdict'], 'skipped')
        self.nothing_waits()

    def test_a_busy_provider_is_asked_once_more_after_a_minute(self):
        self.start()
        self.brain.side_effect = [drawing_answer(), refused(529, {'error': {'message': 'Overloaded'}}), answer()]
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.pause.assert_any_call(60)
        self.assertEqual(self.saved()[0]['verdict'], 'kept')

    def test_the_second_attempt_is_not_spent_twice(self):
        self.start()
        self.brain.side_effect = [cut(), drawing_answer()]
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.assertEqual(self.brain.call_count, 2)
        self.assertEqual(self.rendered(), [('full', False)])
        self.assertNotIn('LEMO_REVIEW', self.detail()['stage_results'])

    def test_a_job_approved_without_the_check_is_drawn_as_before(self):
        self.start(scene_review=None)
        self.brain.side_effect = [drawing_answer()]
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.assertEqual(self.rendered(), [('full', False)])

    def test_a_proof_the_executor_lost_waits_for_it_and_then_continues(self):
        states = iter([409, 409, 404])
        self.saved_answer.side_effect = lambda url, **_: refused(next(states))
        with patch.dict('os.environ', {'LEMO_EXECUTOR_URL': 'https://executor.example', 'LEMO_EXECUTOR_TOKEN': 'fixture'}):
            self.start()
            self.proofs = [requests.ConnectionError('https://executor.example/secret')]
            self.brain.side_effect = [drawing_answer()]
            self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.assertEqual({call.args[0] for call in self.saved_answer.call_args_list}, {'https://executor.example/idle'})
        self.assertEqual(self.saved()[0]['problem'], 'ConnectionError')

    def test_a_renderer_that_stays_busy_defers_the_job(self):
        clock = [0]
        def busy(url, **_):
            clock[0] += 100
            return refused(409)
        self.saved_answer.side_effect = busy
        with patch.dict('os.environ', {'LEMO_EXECUTOR_URL': 'https://executor.example', 'LEMO_EXECUTOR_TOKEN': 'fixture'}):
            self.start()
            self.proofs = [requests.ConnectionError()]
            self.brain.side_effect = [drawing_answer(), answer()]
            with patch.object(review.time, 'monotonic', lambda: clock[0]):
                waiting = self.work()
        self.assertEqual((waiting['status'], waiting['waiting']), ('RENDERING', True))
        self.assertNotIn('LEMO_REVIEW', self.detail()['stage_results'])
        # The same approval continues with the saved scene and still gets its check.
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.assertEqual((self.brain.call_count, self.saved()[0]['verdict']), (2, 'kept'))

    def test_another_version_of_the_clip_keeps_the_look_and_pays_nothing(self):
        for replies, verdicts in (([answer(FIXED, MOVED)], ('repaired', 'repaired')), ([answer()], ('kept', 'kept')), ([refusal()], ('skipped', None))):
            with self.subTest(verdicts=verdicts):
                nonce = str(uuid.uuid4())
                self.start(nonce=nonce)
                self.brain.side_effect = [drawing_answer(), *replies]
                self.work()
                entry, first = self.saved()
                self.assertEqual(entry['verdict'], verdicts[0])
                sent = self.brain.call_count, self.renderer.call_count
                self.start(nonce=nonce)
                self.assertEqual(self.work()['status'], 'READY_TO_POST')
                self.assertEqual((self.brain.call_count, self.renderer.call_count), sent)
                stages = self.detail()['stage_results']
                self.assertEqual((stages.get('LEMO_REVIEW') or {}).get('cover', {}).get('verdict'), verdicts[1])
                self.assertEqual(stages['LEMO_RENDER']['scenes'][0]['source_key'], first['source_key'])
                self.assertEqual(stages['LEMO_RENDER']['scenes'][0]['video_key'], first['video_key'])

    def test_a_repaired_scene_survives_a_failed_render(self):
        self.start()
        self.brain.side_effect = [drawing_answer(), answer(FIXED, MOVED)]
        def interrupted(spec, path):
            if not self.is_proof(spec):
                raise requests.Timeout()
            self.movie(spec, path)
        self.renderer.side_effect = interrupted
        self.assertEqual(self.work()['status'], 'FAILED')
        call = self.db.one("SELECT * FROM creative_calls WHERE job_id=%s AND provider='executor'", (self.job,))
        self.store.put_bytes(f"lemo-receipts/{call['id']}/stopped.json", json.dumps({
            'id': str(call['id']), 'hash': call['request_hash'], 'state': 'stopped_without_output', 'sandbox_id': 'fixture'}).encode())
        report = self.inspect()
        repaired = self.detail()['stage_results']['LEMO_REVIEW']['cover']['source_key']
        self.assertEqual((report['quote']['write'], report['quote']['sources']['cover']['source_key']), ([], repaired))
        self.assertEqual(report['quote']['allocations']['coding'], 0)
        self.approve(report)
        self.renderer.reset_mock()
        self.renderer.side_effect = self.movie
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.assertEqual((self.brain.call_count, self.rendered()), (2, [('full', True)]))

    def test_a_scene_written_again_after_a_repair_quote_is_checked_too(self):
        self.start()
        self.brain.side_effect = [cut(), refusal(), drawing_answer(), answer(FIXED, MOVED)]
        self.assertEqual(self.work()['status'], 'FAILED')
        report = self.inspect()
        self.assertEqual((report['quote']['write'], report['quote']['scene_review'], report['quote']['allocations']['coding']), (['cover'], REVIEW, .5))
        self.assertEqual([item['action'] for item in report['pricing']['items']], ['coding', 'review', 'render', 'compose'])
        self.approve(report)
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.assertEqual(self.saved()[0]['verdict'], 'repaired')

    def start_scenes(self, segs, output):
        """A clip of these scenes. output: USD per million tokens, and every recorded answer has 900 of them."""
        scenes = [{'seg': seg} for seg in segs]
        self.store.put_bytes('timeline.json', json.dumps({'end': .2*len(scenes), 'timeline': [
            {'id': seg, 's': i*.2, 'e': (i+1)*.2} for i, seg in enumerate(segs)]}).encode())
        job = self.start(drawing_rates={'input': 0, 'output': output}, selection={'selected': {'id': 'dataviz'}, 'plan': {'identity': {}, 'scenes': scenes}})
        self.db.q("UPDATE jobs SET package=jsonb_set(package,'{script}',%s) WHERE id=%s", (json.dumps([{'id': seg, 'text': 'บท'} for seg in segs]), job))
        self.renderer.side_effect = lambda spec, path: (self.movie(spec, path), self.is_proof(spec) or film(path))

    def test_an_approval_after_a_spending_stop_pays_for_the_check_too(self):
        # A request is $0.315. Two of them fit the approved $1, so the first scene goes unchecked to leave room for the second one.
        self.start_scenes(['cover', 'second'], 350)
        self.brain.side_effect = [drawing_answer(), cut(), drawing_answer(), answer()]
        self.assertRegex(self.work()['error'], r'วงเงินที่อนุมัติ \$1\.00.*\$0\.63.*\$0\.3')
        report = self.inspect()
        quote = report['quote']
        self.assertEqual((quote['reused'], quote['write'], quote['allocations']['coding'], quote['max_usd']), (['cover'], ['second'], .625, 1))
        self.approve(report)
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        reviews = self.detail()['stage_results']['LEMO_REVIEW']
        self.assertEqual([reviews[seg]['verdict'] for seg in ('cover', 'second')], ['skipped', 'kept'])
        self.assertEqual(self.brain.call_count, 4)

    def test_a_check_whose_answer_was_lost_counts_like_a_drawing(self):
        # A request is $0.14 and reserves $0.0625. The provider may have billed the lost check in full, so no second check is sent.
        segs = ['cover', 'second', 'third', 'fourth']
        self.start_scenes(segs, 155.5)
        self.brain.side_effect = [drawing_answer(), lost(), *(drawing_answer() for _ in range(3))]
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        reviews = self.detail()['stage_results']['LEMO_REVIEW']
        self.assertEqual([reviews[seg]['problem'][:8] for seg in segs], ['ChunkedE', *['ค่าวาดฉา']*3])
        self.assertEqual(self.brain.call_count, 5)

    def test_checks_stop_before_the_real_cost_reaches_the_approved_maximum(self):
        # The recorded answer used 900 output tokens: $0.90 of the approved $1.
        self.start(drawing_rates={'input': 0, 'output': 1000})
        self.brain.side_effect = [drawing_answer()]
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.assertRegex(self.saved()[0]['problem'], 'ใกล้ถึงวงเงินที่อนุมัติ')
        self.assertEqual(self.rendered(), [('full', False)])

    def test_cancelling_during_the_check_sends_nothing_more(self):
        self.start()
        self.brain.side_effect = [drawing_answer()]
        def cancelled(spec, path):
            self.movie(spec, path)
            self.db.q("UPDATE jobs SET status='CANCELLED' WHERE id=%s", (self.job,))
        self.renderer.side_effect = cancelled
        self.assertEqual(self.work()['status'], 'CANCELLED')
        self.assertEqual((self.brain.call_count, self.rendered()), (1, [('proof', False)]))
