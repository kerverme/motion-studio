"""A drawing brain that refuses, breaks off or returns nothing drawable must not strand a Lemo job.

Runs the real worker loop and the real owner API against a disposable database.
Only the providers' HTTP answers and the scene renderer are replaced."""
import json
import os
import subprocess
import tempfile
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import psycopg
import requests
from psycopg.types.json import Jsonb

from test_scene_providers import TEXT, claude, refused, stream
from lemo_worker import coding, main, render
from motion_worker import config, pipeline
from motion_worker.db import DB
from motion_worker.storage import LocalStorage

ROOT = Path(__file__).resolve().parents[2]
CLAUDE = {'provider': 'anthropic', 'model': 'claude-opus-5-6', 'reasoning': 'xhigh'}


def cut():
    return stream(*claude(TEXT[:40], 'max_tokens'))


def refusal():
    return stream(*claude('', 'refusal', stop_details={'type': 'refusal', 'category': 'bio'}))


def lost():
    return stream(*claude()[:-2], broken=requests.exceptions.ChunkedEncodingError('connection lost'))


def openai(status, **data):
    return SimpleNamespace(status_code=200, raise_for_status=lambda: None, json=lambda: {'id': 'resp_saved', 'status': status, **data})


def drawn():
    return openai('completed', output=[{'content': [{'type': 'output_text', 'text': TEXT}]}])


def film(path):
    """A real six-frame scene. An inspection reads a finished scene before it keeps it."""
    subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=s=1080x1920:r=30', '-frames:v', '6',
                    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', str(Path(path)/'video.mp4')], check=True)


@unittest.skipUnless(os.getenv('LEMO_CANCEL_TEST_DATABASE_URL'), 'requires an isolated lemo_cancelled_test database')
class LemoJob(unittest.TestCase):
    """A one-scene job in the real queue, its owner API, a fake brain and a fake renderer."""
    def setUp(self):
        url = os.environ['LEMO_CANCEL_TEST_DATABASE_URL']
        self.enterContext(patch.object(config, 'DATABASE_URL', url))
        with psycopg.connect(url, autocommit=True) as conn:
            self.assertEqual(conn.execute('SELECT current_database()').fetchone()[0], 'lemo_cancelled_test')
            for migration in sorted((ROOT/'api/migrations').glob('*.sql')):
                if not conn.execute("SELECT to_regclass('schema_migrations')").fetchone()[0] or not conn.execute(
                        'SELECT 1 FROM schema_migrations WHERE name=%s', (migration.name,)).fetchone():
                    conn.execute(migration.read_text())
                    conn.execute('INSERT INTO schema_migrations(name) VALUES(%s)', (migration.name,))
        self.db = DB()
        self.addCleanup(self.db.conn.close)
        self.api = subprocess.Popen([str(ROOT/'api/node_modules/.bin/tsx'), 'tests/lemo-recovery-server.ts'],
                                    cwd=ROOT/'api', stdout=subprocess.PIPE, text=True)
        self.addCleanup(self.api.stdout.close)
        self.addCleanup(self.api.wait, 8)
        self.addCleanup(self.api.terminate)
        self.base = 'http://127.0.0.1:' + str(int(self.api.stdout.readline())) + '/app/api/creative/jobs/'
        self.http = requests.Session()
        self.addCleanup(self.http.close)
        self.http.headers['authorization'] = 'Bearer local-fixture'

        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.store = LocalStorage(str(self.folder/'objects'))
        voice = self.folder/'voice.mp3'
        subprocess.run(['ffmpeg', '-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc', '-t', '0.2', str(voice)], check=True)
        self.store.put_file('voice.mp3', str(voice))
        self.store.put_bytes('timeline.json', b'{"timeline":[{"s":0}],"end":0.2}')
        self.enterContext(patch.object(config, 'WORKDIR', str(self.folder/'workers')))
        self.enterContext(patch.dict(os.environ, {'LEMO_SANDBOX_IMAGE': 'fixture', 'LEMO_EXECUTOR_URL': '',
                                                  'ANTHROPIC_API_KEY': 'fixture', 'OPENAI_API_KEY': 'fixture'}))
        self.enterContext(patch.object(coding, 'style_spec', return_value='fixture'))
        self.enterContext(patch.object(coding.time, 'sleep'))
        self.composer = self.enterContext(patch.object(render, 'compose_video', return_value={'final_key': 'final.mp4'}))
        self.enterContext(patch.object(pipeline, 'stage_audio', side_effect=AssertionError('duplicate narration')))
        self.enterContext(patch.object(pipeline, 'stage_qa', return_value={'ok': True}))
        self.enterContext(patch.object(pipeline, 'stage_upload', return_value={'video_url': 'final.mp4'}))
        self.preflight = self.enterContext(patch.object(main, 'preflight'))
        self.renderer = Mock(side_effect=self.movie)
        self.enterContext(patch.object(main, 'stage_render', lambda ctx: render.stage_render(ctx, render=self.renderer)))
        self.brain = self.enterContext(patch('requests.post'))
        self.saved_answer = self.enterContext(patch('requests.get'))

    def movie(self, spec, path):
        folder = Path(path)
        folder.mkdir(parents=True, exist_ok=True)
        for name in ('video.mp4', 'preview-0.png', 'preview-1.png', 'preview-2.png'):
            (folder/name).write_bytes(b'fixture')
        (folder/'metadata.json').write_text('{}')

    def start(self, brain=None, nonce=None, **more):
        """An approved one-scene job with its narration and timeline already saved."""
        allocations = {'coding': .5, 'compute': .5}
        creative = {'engine': 'lemo', 'model': 'gpt-6.2-sol', 'max_usd': 1, 'allocations': allocations,
                    'selection': {'selected': {'id': 'dataviz'}, 'plan': {'identity': {}, 'scenes': [{'seg': 'cover'}]}},
                    'scene_nonces': {'cover': nonce or str(uuid.uuid4())}, **({'scene_brain': brain} if brain else {}), **more}
        row = self.db.one("INSERT INTO jobs(kind,status,package,stage_results) VALUES('lemo','NEW',%s,%s) RETURNING id", (
            Jsonb({'creative': creative, 'script': [{'id': 'cover', 'text': 'หน้าปก'}]}),
            Jsonb({'GENERATING_AUDIO': {'narration_key': 'voice.mp3'}, 'BUILDING_TIMELINE': {'timeline_key': 'timeline.json'}})))
        self.job = str(row['id'])
        draft = self.db.one("INSERT INTO drafts(topic,job_id) VALUES('scene outcome fixture',%s) RETURNING id", (self.job,))
        self.db.q("INSERT INTO creative_approvals(draft_id,revision,quote,allocations,max_usd,job_id) VALUES(%s,'1',%s,%s,1,%s)",
                  (draft['id'], Jsonb({'scene_brain': brain} if brain else {}), Jsonb(allocations), self.job))
        self.addCleanup(self.db.q, "UPDATE jobs SET status='CANCELLED' WHERE id=%s", (self.job,))
        return self.job

    def work(self):
        """One pass of the worker over this job."""
        self.db.q('UPDATE jobs SET locked_until=NULL WHERE id=%s AND locked_by IS NULL', (self.job,))
        claimed = main.claim_job(self.db, 'outcomes')
        self.assertEqual(str(claimed['id']), self.job)
        main.run_claimed_job(self.db, self.store, claimed)
        return self.db.one('SELECT status,error,locked_until>now() AS waiting FROM jobs WHERE id=%s', (self.job,))

    def post(self, action, **data):
        return self.http.post(self.base+self.job+'/'+action, json=data, timeout=12)

    def detail(self):
        response = self.http.get(self.base+self.job, timeout=12)
        response.raise_for_status()
        return response.json()

    def inspect(self):
        """The owner's repair button. It never reaches a paid endpoint."""
        sent = self.brain.call_count, self.renderer.call_count
        self.post('inspect').raise_for_status()
        self.work()
        self.assertEqual((self.brain.call_count, self.renderer.call_count), sent)
        return self.detail()['stage_results']['LEMO_RECOVERY']

    def approve(self, report):
        self.assertEqual(report['state'], 'awaiting_approval', report)
        answer = self.post('approve-repair', revision=report['revision'], price_hash=report['pricing']['price_hash'], confirm=True)
        self.assertEqual(answer.status_code, 200, answer.text)

    def recalculate(self, report, rewrite=(), **level):
        """The owner asks for other code or picks another level of the same model in the repair quote."""
        answer = self.post('repair-quote', revision=report['revision'], rewrite=list(rewrite), scene_brain={**CLAUDE, **level})
        self.assertEqual(answer.status_code, 200, answer.text)
        return self.detail()['stage_results']['LEMO_RECOVERY']

    def stop_renderer(self):
        """The receipt which proves that the open render stopped without a film."""
        call = self.db.one("SELECT * FROM creative_calls WHERE job_id=%s AND provider='executor'", (self.job,))
        self.store.put_bytes(f"lemo-receipts/{call['id']}/stopped.json", json.dumps({
            'id': str(call['id']), 'hash': call['request_hash'], 'state': 'stopped_without_output', 'sandbox_id': 'fixture'}).encode())
        return str(call['id'])

    def drawing(self, job=None):
        return self.db.q("SELECT * FROM creative_calls WHERE job_id=%s AND category='coding' ORDER BY created_at", (job or self.job,))

    def rendered_source(self):
        return self.db.one("SELECT stage_results#>>'{LEMO_RENDER,scenes,0,source_key}' AS key FROM jobs WHERE id=%s", (self.job,))['key']

    def prompt(self, number):
        body = self.brain.call_args_list[number].kwargs['json']
        return body['messages'][0]['content'][0]['text'] if 'messages' in body else body['input'][0]['content'][0]['text']


class SceneOutcomes(LemoJob):
    def test_an_answer_cut_off_by_the_limit_uses_the_second_approved_attempt(self):
        self.start(CLAUDE)
        self.brain.side_effect = [cut(), stream(*claude())]
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        first, second = self.drawing()
        self.assertEqual((first['status'], first['usage']['output_tokens'], first['provider_id']), ('complete', 900, 'claude-id'))
        self.assertEqual(second['status'], 'complete')
        self.assertLessEqual(first['reserved_usd'] + second['reserved_usd'], .5)
        self.assertNotIn('could not be used', self.prompt(0))
        self.assertRegex(self.prompt(1), 'could not be used: Claude .*โทเค็น')
        warned = self.db.one("SELECT message FROM job_events WHERE job_id=%s AND level='warn'", (self.job,))
        self.assertRegex(warned['message'], 'cover.*โทเค็น.*ครั้งที่ 2')

    def test_code_without_a_canvas_is_an_unusable_answer_too(self):
        self.start()
        plain = json.dumps({'html': '<p>ข้อความ</p>', 'description': 'ไม่มีภาพ'})
        self.brain.side_effect = [openai('completed', output=[{'content': [{'type': 'output_text', 'text': plain}]}], usage={'output_tokens': 40}), drawn()]
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.assertEqual([(call['status'], call['usage']) for call in self.drawing()], [('complete', {'output_tokens': 40}), ('complete', {})])
        self.assertRegex(self.prompt(1), 'could not be used: OpenAI .*Canvas')

    def test_two_unusable_answers_show_their_reason_and_a_repair_asks_once_more(self):
        self.start(CLAUDE)
        self.brain.side_effect = [cut(), refusal(), refusal(), stream(*claude())]
        failed = self.work()
        self.assertEqual(failed['status'], 'FAILED')
        self.assertRegex(failed['error'], 'Claude.*bio')
        self.assertRegex(self.detail()['tracking']['detail'], 'cover.*Claude.*bio')
        # Resuming replays both answers from the ledger instead of paying for them again.
        self.post('retry').raise_for_status()
        self.assertEqual(self.work()['error'], failed['error'])
        self.assertEqual(self.brain.call_count, 2)
        for attempts in (3, 4):
            report = self.inspect()
            quote = report['quote']
            self.assertEqual((quote['write'], quote['render'], quote['allocations']['coding']), (['cover'], ['cover'], .25))
            self.assertRegex(quote['spent']['cover']['reason'], 'bio')
            self.assertEqual(quote['spent']['cover']['call_id'], str(self.drawing()[-1]['id']))
            self.assertNotIn('lost', quote)
            self.approve(report)
            job = self.work()
            self.assertEqual(self.brain.call_count, attempts)
            self.assertRegex(self.prompt(attempts-1), 'could not be used: Claude .*bio')
        self.assertEqual(job['status'], 'READY_TO_POST')
        self.assertEqual({call['status'] for call in self.drawing()}, {'complete'})

    def test_an_overloaded_provider_is_asked_again_later_and_costs_nothing(self):
        self.start(CLAUDE)
        busy = [refused(529, {'error': {'message': 'Overloaded'}}), refused(429, {'error': {'message': 'Rate limited'}})]
        self.brain.side_effect = [*busy, stream(*claude())]
        for _ in busy:
            waiting = self.work()
            self.assertEqual((waiting['status'], waiting['waiting']), ('RENDERING', True))
            self.assertIsNone(main.claim_job(self.db, 'too-early'))
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.assertEqual([(call['status'], call['actual_usd'] and float(call['actual_usd'])) for call in self.drawing()],
                         [('reconciled', 0), ('reconciled', 0), ('complete', None)])

    def test_a_refused_request_names_the_reason_without_secrets_and_leaves_the_budget(self):
        self.start(CLAUDE)
        self.brain.side_effect = [refused(400, {'error': {'message': 'Your credit balance is too low. See https://console.example/billing key sk-ant-REDACTED'}}),
                                  stream(*claude())]
        failed = self.work()
        self.assertEqual(failed['status'], 'FAILED')
        self.assertRegex(failed['error'], 'Claude.*400.*credit balance is too low.*ไม่ถูกคิดเงิน')
        self.assertNotRegex(failed['error'], 'https|sk-ant')
        self.assertRegex(self.detail()['tracking']['detail'], 'credit balance is too low')
        self.assertEqual(float(self.drawing()[0]['actual_usd']), 0)
        report = self.inspect()
        self.assertEqual(report['quote']['write'], ['cover'])
        self.assertFalse({'spent', 'lost'} & set(report['quote']))
        self.approve(report)
        self.assertEqual(self.work()['status'], 'READY_TO_POST')

    def test_an_answer_that_never_arrived_becomes_a_priced_new_request(self):
        self.start(CLAUDE)
        self.brain.side_effect = [lost(), lost(), stream(*claude())]
        self.assertEqual(self.work()['status'], 'FAILED')
        self.assertEqual(self.brain.call_count, 1)
        for requests_sent in (2, 3):
            original = self.drawing()[-1]
            self.assertEqual(original['status'], 'uncertain')
            report = self.inspect()
            self.assertEqual(report['quote']['spent'], {'cover': {'call_id': str(original['id'])}})
            self.assertEqual(report['quote']['lost'], [str(original['id'])])
            self.approve(report)
            job = self.work()
            self.assertEqual(self.brain.call_count, requests_sent)
            self.assertNotIn('could not be used', self.prompt(requests_sent-1))
            # The first request stays open in the ledger, so its possible charge stays visible.
            self.assertEqual(self.db.one('SELECT status FROM creative_calls WHERE id=%s', (original['id'],))['status'], 'uncertain')
        self.assertEqual(job['status'], 'READY_TO_POST')

    def test_a_lost_request_that_an_older_server_left_open_is_closed_by_the_worker(self):
        self.start(CLAUDE)
        self.brain.side_effect = [lost(), stream(*claude())]
        self.work()
        self.approve(self.inspect())
        # The server before this one does not know the list in the quote.
        self.assertEqual(len(self.db.q('DELETE FROM lemo_replaced_calls WHERE call_id=%s RETURNING call_id', (self.drawing()[0]['id'],))), 1)
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.assertTrue(self.db.one('SELECT 1 FROM lemo_replaced_calls WHERE call_id=%s', (self.drawing()[0]['id'],)))

    def test_an_answer_kept_by_openai_is_read_without_a_second_request(self):
        self.start()
        self.brain.side_effect = [openai('queued')]
        self.saved_answer.side_effect = requests.ConnectionError()
        self.assertEqual(self.work()['status'], 'FAILED')
        self.assertEqual((self.drawing()[0]['status'], self.drawing()[0]['provider_id']), ('uncertain', 'resp_saved'))
        self.saved_answer.side_effect = [drawn()]
        report = self.inspect()
        self.assertEqual((report['quote']['write'], list(report['quote']['sources'])), ([], ['cover']))
        self.assertEqual(self.drawing()[0]['status'], 'complete')
        self.approve(report)
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.assertEqual(self.brain.call_count, 1)

    def test_an_answer_openai_no_longer_has_is_a_lost_one(self):
        self.start()
        self.brain.side_effect = [openai('queued')]
        self.saved_answer.side_effect = requests.ConnectionError()
        self.work()
        self.saved_answer.side_effect = [refused(404)]
        self.assertEqual(self.inspect()['quote']['lost'], [str(self.drawing()[0]['id'])])

    def test_a_request_another_job_still_waits_for_is_not_lost(self):
        nonce = str(uuid.uuid4())
        first = self.start(CLAUDE, nonce)
        self.brain.side_effect = [lost()]
        self.work()
        call = self.drawing()[0]
        second = self.start(CLAUDE, nonce)
        self.assertRegex(self.work()['error'], 'already in progress in another job')
        self.db.q("UPDATE creative_calls SET status='started' WHERE id=%s", (call['id'],))
        self.db.q("UPDATE jobs SET locked_by='first',locked_until=now()+interval '5 minutes' WHERE id=%s", (first,))
        report = self.inspect()
        self.assertEqual((report['state'], report['owner'], report['call_id']), ('running', first, str(call['id'])))
        self.assertEqual(self.detail()['tracking']['action'], 'inspect')
        self.db.q('UPDATE jobs SET locked_by=NULL,locked_until=NULL WHERE id=%s', (first,))
        report = self.inspect()
        self.assertEqual(report['quote']['lost'], [str(call['id'])])
        # Accepting the loss for one job does not take the same choice away from the other.
        self.approve(report)
        self.job = first
        self.approve(self.inspect())
        self.job = second

    def test_a_replacement_that_was_never_submitted_can_be_approved_again(self):
        self.start(CLAUDE)
        self.brain.side_effect = [stream(*claude())]
        self.renderer.side_effect = requests.Timeout()
        self.work()
        stopped = self.stop_renderer()
        first = self.inspect()
        self.assertEqual(first['quote']['replaces'], {'cover': stopped})
        self.approve(first)
        self.preflight.side_effect = RuntimeError('worker restarted')
        self.assertEqual(self.work()['status'], 'FAILED')
        self.preflight.side_effect = None
        second = self.inspect()
        self.assertEqual(second['quote']['replaces'], first['quote']['replaces'])
        self.approve(second)
        self.renderer.side_effect = self.movie
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.assertEqual(self.brain.call_count, 1)

    def test_drawing_stops_before_its_real_cost_passes_the_approved_maximum(self):
        # 900 output tokens at this price are $0.315. Two of them fit the approved $1, a third one with the voice does not.
        rates = {'input': 0, 'output': 350}
        self.brain.side_effect = lambda *_, **__: stream(*claude())
        self.renderer.side_effect = lambda spec, path: (self.movie(spec, path), film(path))
        # One approval must be enough for every scene that is left. It asks for the price the finished ones really had,
        # with the same reserve on top, and never for more than the maximum of the draft.
        for scenes, coding, maximum in ((['one', 'two', 'three'], .35, .35+1/3), (['one', 'two', 'three', 'four'], .625, 1)):
            with self.subTest(left=scenes[2:]):
                self.brain.reset_mock()
                self.renderer.reset_mock()
                self.store.put_bytes('timeline.json', json.dumps({'end': .2*len(scenes), 'timeline': [{'s': i*.2} for i in range(len(scenes))]}).encode())
                self.start(CLAUDE, drawing_rates=rates, selection={'selected': {'id': 'dataviz'}, 'plan': {'identity': {}, 'scenes': [{'seg': seg} for seg in scenes]}})
                self.db.q("UPDATE jobs SET package=jsonb_set(package,'{script}',%s) WHERE id=%s", (Jsonb([{'id': seg, 'text': seg} for seg in scenes]), self.job))
                failed = self.work()
                self.assertEqual((failed['status'], self.brain.call_count, self.renderer.call_count), ('FAILED', 2, 2))
                self.assertRegex(failed['error'], r'วงเงินที่อนุมัติ \$1\.00.*\$0\.63.*\$0\.3')
                report = self.inspect()
                quote = report['quote']
                self.assertEqual((quote['reused'], quote['write'], quote['drawing_rates']), (['one', 'two'], scenes[2:], rates))
                self.assertAlmostEqual(quote['allocations']['coding'], coding)
                self.assertAlmostEqual(quote['max_usd'], maximum)
                self.approve(report)
                self.assertEqual(self.work()['status'], 'READY_TO_POST')
                self.assertEqual((self.brain.call_count, self.renderer.call_count), (len(scenes), len(scenes)))

    def test_the_automatic_second_request_is_not_sent_past_the_approved_maximum(self):
        self.start(CLAUDE, drawing_rates={'input': 0, 'output': 600})
        self.brain.side_effect = [cut(), stream(*claude())]
        failed = self.work()
        self.assertEqual((failed['status'], self.brain.call_count), ('FAILED', 1))
        self.assertRegex(failed['error'], r'^หยุดวาดก่อนเกินวงเงินที่อนุมัติ \$1\.00.*\$0\.54')
        self.assertRegex(self.detail()['tracking']['detail'], r'หยุดวาดก่อนเกินวงเงินที่อนุมัติ \$1\.00')
        # Nothing was sent, so nothing is left to check and the request is free for a new approval.
        self.assertEqual([(call['status'], call['actual_usd'] and float(call['actual_usd'])) for call in self.drawing()],
                         [('complete', None), ('reconciled', 0)])
        self.assertEqual(self.db.q("SELECT 1 FROM creative_cache WHERE result->>'owner'=%s", (self.job,)), [])
        report = self.inspect()
        self.assertEqual((report['quote']['write'], 'lost' in report['quote']), (['cover'], False))
        self.approve(report)
        self.assertEqual(self.work()['status'], 'READY_TO_POST')

    def test_the_first_request_of_a_repair_is_compared_with_the_price_the_job_already_knows(self):
        # One answer costs $0.95. The repair can allow $1 at most, so not even one more request fits with the reserve.
        self.start(CLAUDE, drawing_rates={'input': 0, 'output': 1055})
        self.brain.side_effect = [cut(), stream(*claude())]
        self.assertEqual(self.work()['status'], 'FAILED')
        report = self.inspect()
        self.assertAlmostEqual(report['quote']['max_usd'], 1)
        self.approve(report)
        failed = self.work()
        self.assertEqual((failed['status'], self.brain.call_count), ('FAILED', 1))
        self.assertRegex(failed['error'], r'อนุมัติ \$1\.00 .*\$0\.00.*\$0\.95.*เวอร์ชันใหม่')
        # A lower level of the same model uses fewer tokens. Nobody knows its price yet, so it may be asked.
        self.db.q("UPDATE creative_calls SET usage=%s WHERE id=%s", (Jsonb({'output_tokens': 47500}), self.drawing()[0]['id']))
        self.approve(self.recalculate(self.inspect(), reasoning='low'))
        self.assertEqual((self.work()['status'], self.brain.call_count), ('READY_TO_POST', 2))

    def test_a_recalculated_quote_is_enough_for_the_price_the_job_already_knows(self):
        # Approved before quotes had token prices. The renderer stopped, and the owner asks the same brain for other code.
        self.start(CLAUDE)
        self.brain.side_effect = lambda *_, **__: stream(*claude())
        self.renderer.side_effect = requests.Timeout()
        self.work()
        self.stop_renderer()
        self.db.q("UPDATE creative_calls SET usage=%s WHERE id=%s", (Jsonb({'output_tokens': 36000}), self.drawing()[0]['id']))
        self.approve(self.recalculate(self.inspect(), rewrite=['cover']))
        self.renderer.side_effect = self.movie
        finished = self.work()
        self.assertEqual((finished['status'], self.brain.call_count), ('READY_TO_POST', 2), finished['error'])

    def test_reading_a_stored_answer_is_never_stopped_by_the_maximum(self):
        self.start(drawing_rates={'input': 0, 'output': 1000})
        self.brain.side_effect = [openai('incomplete', usage={'output_tokens': 400}, incomplete_details={'reason': 'max_output_tokens'}), openai('queued')]
        self.saved_answer.side_effect = requests.ConnectionError()
        self.assertEqual(self.work()['status'], 'FAILED')
        self.assertEqual(self.brain.call_count, 2)
        # The first answer turns out dearer than thought. The second one is already paid for.
        self.db.q("UPDATE creative_calls SET usage=%s WHERE id=%s", (Jsonb({'output_tokens': 990}), self.drawing()[0]['id']))
        self.saved_answer.side_effect = [drawn()]
        report = self.inspect()
        self.assertEqual((report['quote']['write'], list(report['quote']['sources'])), ([], ['cover']))

    def test_a_cancel_between_the_two_requests_does_not_block_the_scene(self):
        self.start(CLAUDE)

        def cancelled_while_drawing(*_, **__):
            self.db.q("UPDATE jobs SET status='CANCELLED' WHERE id=%s", (self.job,))
            return cut()

        self.brain.side_effect = cancelled_while_drawing
        self.work()
        self.assertEqual(self.brain.call_count, 1)
        self.assertEqual(self.db.q("SELECT 1 FROM creative_cache WHERE result->>'owner'=%s", (self.job,)), [], 'a claim nobody can answer or release')
        report = self.inspect()
        self.assertEqual((report['quote']['write'], report['quote'].get('lost')), (['cover'], None))
        self.brain.side_effect = lambda *_, **__: stream(*claude())
        self.approve(report)
        self.assertEqual(self.work()['status'], 'READY_TO_POST')

    def test_a_request_that_was_never_sent_is_not_a_possible_charge(self):
        self.start(CLAUDE, scene_repairs={'cover': {'source_key': 'earlier.html'}})
        failed = self.work()
        self.assertEqual((failed['status'], self.brain.call_count), ('FAILED', 0))
        self.assertIn(failed['error'], self.detail()['tracking']['detail'])
        self.assertEqual([(call['status'], float(call['actual_usd'])) for call in self.drawing()], [('reconciled', 0)])
        self.store.put_bytes('earlier.html', TEXT.encode())
        report = self.inspect()
        self.assertNotIn('lost', report['quote'])
        self.brain.side_effect = lambda *_, **__: stream(*claude())
        self.approve(report)
        self.assertEqual(self.work()['status'], 'READY_TO_POST')

    def test_a_new_version_uses_the_good_second_answer_that_the_earlier_one_paid_for(self):
        nonce = str(uuid.uuid4())
        self.start(CLAUDE, nonce)
        self.brain.side_effect = [cut(), stream(*claude())]
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        source = self.drawing()[1]['result']['source_key']
        # The same request in a new version of the clip, when it draws and when it is inspected.
        self.brain.side_effect = lambda *_, **__: self.fail('paid for the same request again')
        self.start(CLAUDE, nonce)
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.assertEqual((self.drawing(), self.rendered_source()), ([], source))
        self.start(CLAUDE, nonce)
        self.preflight.side_effect = RuntimeError('worker restarted')
        with patch.dict(os.environ, {'LEMO_SANDBOX_IMAGE': 'newer'}):
            self.assertEqual(self.work()['status'], 'FAILED')
            quote = self.inspect()['quote']
        self.assertEqual((quote['write'], quote['sources']['cover']['source_key']), ([], source))

    def test_a_new_version_uses_the_answer_that_a_repair_of_the_earlier_one_paid_for(self):
        def cancelled_while_drawing(*_, **__):
            self.db.q("UPDATE jobs SET status='CANCELLED' WHERE id=%s", (self.job,))
            return stream(*claude())

        for name, failed in (('two unusable answers', [cut(), refusal()]), ('a lost answer', [lost()]), ('an unusable and a lost answer', [cut(), lost()])):
            with self.subTest(name):
                nonce = str(uuid.uuid4())
                self.start(CLAUDE, nonce)
                self.brain.side_effect = failed
                self.assertEqual(self.work()['status'], 'FAILED')
                self.approve(self.inspect())
                self.brain.side_effect = cancelled_while_drawing
                self.work()
                source = self.drawing()[-1]['result']['source_key']
                self.brain.side_effect = lambda *_, **__: self.fail('paid for the same request again')
                self.start(CLAUDE, nonce)
                self.assertEqual(self.work()['status'], 'READY_TO_POST')
                self.assertEqual((self.drawing(), self.rendered_source()), ([], source))

    def test_a_new_version_asks_again_when_the_earlier_one_never_got_a_good_answer(self):
        nonce = str(uuid.uuid4())
        self.start(CLAUDE, nonce)
        self.brain.side_effect = [cut(), refusal()]
        self.assertEqual(self.work()['status'], 'FAILED')
        self.brain.side_effect = [stream(*claude())]
        self.start(CLAUDE, nonce)
        self.assertEqual(self.work()['status'], 'READY_TO_POST')

    def test_a_claim_whose_request_was_never_sent_does_not_block_other_jobs_for_good(self):
        # The version before this one stored a claim before its reservation, so a cancel could leave the claim alone.
        nonce = str(uuid.uuid4())
        owner = self.start(CLAUDE, nonce)
        self.brain.side_effect = [refused(400), stream(*claude())]
        self.assertEqual(self.work()['status'], 'FAILED')
        key = self.drawing()[0]['call_key'].split(':')[0]
        self.db.q("INSERT INTO creative_cache(cache_key,category,result) VALUES(%s,'coding',%s)", (key, Jsonb({'owner': owner})))
        job = self.start(CLAUDE, nonce)
        self.assertRegex(self.work()['error'], 'already in progress in another job')
        self.assertEqual((self.inspect()['state'], self.brain.call_count), ('unknown', 1), 'its worker may be about to send it')
        self.db.q("UPDATE creative_cache SET created_at=now()-interval '11 minutes' WHERE cache_key=%s", (key,))
        self.job = owner
        self.assertEqual(self.inspect()['quote']['write'], ['cover'])
        self.job = job
        self.approve(self.inspect())
        self.assertEqual((self.work()['status'], self.brain.call_count), ('READY_TO_POST', 2))

    def test_an_unusable_answer_is_readable_when_a_crash_left_its_claim(self):
        self.start(CLAUDE)
        self.brain.side_effect = lambda *_, **__: cut()
        self.work()
        for call in self.drawing():
            self.db.q("INSERT INTO creative_cache(cache_key,category,result) VALUES(%s,'coding',%s)", (call['call_key'], Jsonb({'owner': self.job})))
        self.assertEqual(self.inspect()['quote']['write'], ['cover'])


class InterruptedComposition(LemoJob):
    """Joining finished scenes is the worker's own work. Nobody bills it, so it can always be done again."""
    def movie(self, spec, path):
        super().movie(spec, path)
        film(path)

    def compositions(self):
        return self.db.q("SELECT id,status,reserved_usd FROM creative_calls WHERE job_id=%s AND provider='infrastructure'", (self.job,))

    def test_a_worker_that_stops_while_composing_leaves_the_clip_to_the_next_one(self):
        self.start()
        self.brain.return_value = drawn()
        self.composer.side_effect = [KeyboardInterrupt(), {'final_key': 'final.mp4'}]
        with self.assertRaises(KeyboardInterrupt):
            self.work()
        self.assertEqual([call['status'] for call in self.compositions()], ['started'])
        # Nobody released the job. The next worker takes it when the lease has run out.
        self.db.q('UPDATE jobs SET locked_until=now()-interval \'1 second\' WHERE id=%s', (self.job,))
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.assertEqual((self.brain.call_count, self.renderer.call_count, self.composer.call_count), (1, 1, 2))
        self.assertEqual([call['status'] for call in self.compositions()], ['complete'])

    def test_a_failed_composition_needs_no_new_scene(self):
        self.start()
        self.brain.return_value = drawn()
        self.composer.side_effect = [RuntimeError('ffmpeg failed'), {'final_key': 'final.mp4'}]
        self.assertEqual(self.work()['status'], 'FAILED')
        report = self.inspect()
        self.assertEqual((report['quote']['write'], report['quote']['render'], report['quote']['reused']), ([], [], ['cover']))
        self.approve(report)
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.assertEqual((self.brain.call_count, self.renderer.call_count, self.composer.call_count), (1, 1, 2))
        # The composition that was approved with the clip is finished, not paid for a second time.
        self.assertEqual([(call['status'], float(call['reserved_usd'])) for call in self.compositions()], [('complete', .25)])

    def test_a_worker_that_lost_the_job_cannot_compose_it_again(self):
        self.start()
        self.brain.return_value = drawn()

        def taken_over(*_):
            self.db.q('UPDATE jobs SET locked_until=now()-interval \'1 second\' WHERE id=%s', (self.job,))
            self.assertIsNotNone(main.claim_job(self.db, 'next worker'))
            raise RuntimeError('ffmpeg failed')
        self.composer.side_effect = taken_over
        self.work()
        first = self.db.one('SELECT status,error,locked_by FROM jobs WHERE id=%s', (self.job,))
        self.assertEqual((first['status'], first['error'], first['locked_by']), ('RENDERING', None, 'next worker'))
