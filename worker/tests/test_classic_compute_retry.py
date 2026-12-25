"""Real isolated PostgreSQL checks for Classic local-render recovery.

No provider or production calls: voice/SFX are mocked and all assets are local.
Run with CLASSIC_TEST_DATABASE_URL pointed at a database named lemo_test.
"""
import base64
import concurrent.futures
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'worker'))
from motion_worker import config, main, pipeline, eleven
from motion_worker.db import DB
from motion_worker.creative_ledger import Ledger, AmbiguousCall
from motion_worker.storage import LocalStorage


@unittest.skipUnless(os.environ.get('CLASSIC_TEST_DATABASE_URL'), 'isolated PostgreSQL test database required')
class ClassicComputeRetryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import psycopg
        config.DATABASE_URL = os.environ['CLASSIC_TEST_DATABASE_URL']
        with psycopg.connect(config.DATABASE_URL, autocommit=True) as c:
            if c.execute('SELECT current_database()').fetchone()[0] != 'lemo_test':
                raise RuntimeError('Refusing a non-test database')
            for path in sorted((ROOT / 'api/migrations').glob('*.sql')):
                if not c.execute("SELECT to_regclass('schema_migrations')").fetchone()[0] or not c.execute('SELECT 1 FROM schema_migrations WHERE name=%s', (path.name,)).fetchone():
                    c.execute(path.read_text())
                    c.execute('INSERT INTO schema_migrations(name) VALUES(%s)', (path.name,))

    def setUp(self):
        self.db = DB()
        self.pkg = {'creative': {'engine': 'classic', 'allocations': {'narration': .7, 'sfx': .2, 'compute': .1}}, 'scene_code': 'fixture scene'}
        draft = self.db.one("INSERT INTO drafts(topic) VALUES('isolated Classic compute test') RETURNING id")
        self.job = self.db.one("INSERT INTO jobs(kind,status,package) VALUES('episode','NEW',%s::jsonb) RETURNING *", (json.dumps(self.pkg),))
        self.db.q("INSERT INTO creative_approvals(draft_id,revision,quote,allocations,max_usd,unknown_ack,job_id) VALUES(%s,%s,'{}',%s::jsonb,1,true,%s)", (draft['id'], str(uuid.uuid4()), json.dumps(self.pkg['creative']['allocations']), self.job['id']))
        self.ctx = SimpleNamespace(db=self.db, job=self.job)

    def tearDown(self):
        self.db.conn.close()

    def test_a_cancelled_job_stays_cancelled_and_keeps_the_reason_of_its_last_request(self):
        self.db.q("UPDATE jobs SET status='CANCELLED',locked_by='fixture-worker',locked_until=now()+interval '5 minutes' WHERE id=%s", (self.job['id'],))
        self.db.fail(self.job, 'the last request may have been billed', final=True)
        row = self.db.one('SELECT status,error,locked_by,finished_at FROM jobs WHERE id=%s', (self.job['id'],))
        self.assertEqual(tuple(row.values()), ('CANCELLED', 'the last request may have been billed', None, None))
        event = self.db.one('SELECT status,level,message FROM job_events WHERE job_id=%s', (self.job['id'],))
        self.assertEqual((event['status'], event['level']), ('CANCELLED', 'warn'))
        self.assertIn('the last request may have been billed', event['message'])

    def fail_render(self):
        def fail(_):
            raise OSError('temporary local encoder failure')
        with self.assertRaises(OSError):
            Ledger(self.ctx).execute('classic-render-v1', 'infrastructure', 'classic', 'compute', {'scene': 'fixture'}, .1, fail)

    def test_full_stage_resume_reuses_audio_and_existing_compute_reservation(self):
        tone = subprocess.check_output(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=0.6', '-f', 'mp3', '-'])
        self.pkg.update({'script': [{'id': 'intro', 'text': 'ฝัน'}], 'voice': {'voice_id': 'fixture-' + str(uuid.uuid4()), 'model_id': 'eleven_v4'}, 'sfx': [{'id': 'tap', 'prompt': 'fixture-' + str(uuid.uuid4()), 'duration': .5, 'model_id': 'eleven_text_to_sound_v3'}], 'music': None})
        self.db.q('UPDATE jobs SET package=%s::jsonb WHERE id=%s', (json.dumps(self.pkg), self.job['id']))
        self.job['package'] = self.pkg
        def voice(text, *args, **kwargs):
            return tone, {'characters': list(text), 'character_start_times_seconds': [i * .4 / len(text) for i in range(len(text))], 'character_end_times_seconds': [(i + 1) * .4 / len(text) for i in range(len(text))]}, {'mock': True}
        stages = {**pipeline.STAGES, 'BUILDING_TIMELINE': lambda _: {'timeline_key': 'saved-fixture'}, 'QUALITY_CHECK': lambda _: {'ok': True}, 'UPLOADING_DRIVE': lambda _: {'episode_number': 1, 'folder_url': 'local-fixture', 'storage': 'r2'}}
        with tempfile.TemporaryDirectory() as folder, patch.object(config, 'WORKDIR', folder + '/work'), patch.object(pipeline, 'STAGES', stages), patch.object(eleven, 'tts_with_timestamps', side_effect=voice) as tts, patch.object(eleven, 'sound_effect', return_value=(tone, {'mock': True})) as sfx, patch.object(pipeline, '_stage_render', side_effect=[OSError('temporary encoder failure'), {'final_key': 'saved-final', 'silent_key': 'saved-silent'}]) as render:
            store = LocalStorage(folder + '/store')
            with self.assertRaises(OSError):
                pipeline.run_episode(pipeline.Ctx(self.db, store, self.job), 'fixture-worker')
            before = self.db.one("SELECT * FROM creative_calls WHERE job_id=%s AND category='compute'", (self.job['id'],))
            self.assertEqual(before['status'], 'reserved')
            self.db.fail(self.job, 'fixture failed', final=True)
            self.db.q("UPDATE jobs SET status='NEW',error=NULL WHERE id=%s", (self.job['id'],))
            resumed = self.db.one('SELECT * FROM jobs WHERE id=%s', (self.job['id'],))
            result = pipeline.run_episode(pipeline.Ctx(self.db, store, resumed), 'fixture-worker')
            self.assertEqual(result['episode_number'], 1)
            self.assertEqual(tts.call_count, 1)
            self.assertEqual(sfx.call_count, 1)
            self.assertEqual(render.call_count, 2)
            after = self.db.one("SELECT * FROM creative_calls WHERE job_id=%s AND category='compute'", (self.job['id'],))
            self.assertEqual(before['id'], after['id'])
            self.assertEqual(after['status'], 'complete')
            self.assertEqual(float(after['reserved_usd']), .1)
            self.assertEqual(self.db.one('SELECT count(*) AS n FROM creative_calls WHERE job_id=%s', (self.job['id'],))['n'], 3)

    def voice_clip(self):
        """A Classic clip whose voice requests go through the real client. `answers` holds what the next ones end with."""
        import requests
        folder = self.enterContext(tempfile.TemporaryDirectory())
        tone = subprocess.check_output(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=0.6', '-f', 'mp3', '-'])
        lines = [f'ฝันดี {uuid.uuid4().hex[:6]}', f'ตื่นแล้ว {uuid.uuid4().hex[:6]}']
        self.pkg.update({'script': [{'id': str(i), 'text': text} for i, text in enumerate(lines)], 'music': None,
                         'voice': {'voice_id': 'fixture', 'model_id': 'eleven_v4'}})
        self.db.q('UPDATE jobs SET package=%s::jsonb WHERE id=%s', (json.dumps(self.pkg), self.job['id']))
        answers, asked = [], []
        def post(url, **request):
            text = request['json']['inputs'][0]['text']
            asked.append(text)
            answer = answers.pop(0) if answers else 200
            if isinstance(answer, Exception):
                raise answer
            times = [i * .4 / len(text) for i in range(len(text) + 1)]
            good = {'audio_base64': base64.b64encode(tone).decode(),
                    'alignment': {'characters': list(text), 'character_start_times_seconds': times[:-1], 'character_end_times_seconds': times[1:]},
                    'voice_segments': [{'voice_id': 'fixture', 'dialogue_input_index': 0, 'start_time_seconds': 0, 'end_time_seconds': .4,
                                        'character_start_index': 0, 'character_end_index': len(text)}]}
            reply = requests.Response()
            reply.status_code = answer
            reply._content = json.dumps(good if answer == 200 else {'detail': {'message': 'fixture refusal'}}).encode()
            return reply
        def render(_):
            self.shown = self.db.one('SELECT error FROM jobs WHERE id=%s', (self.job['id'],))['error']
            return {'final_key': 'saved'}
        stages = {**pipeline.STAGES, 'BUILDING_TIMELINE': lambda _: {'timeline_key': 'saved'}, 'RENDERING': render,
                  'QUALITY_CHECK': lambda _: {'ok': True}, 'UPLOADING_DRIVE': lambda _: {'episode_number': 1, 'folder_url': 'local', 'storage': 'r2'}}
        for change in (patch.object(config, 'WORKDIR', folder + '/work'), patch.object(config, 'ELEVENLABS_API_KEY', 'fixture'),
                       patch.object(pipeline, 'STAGES', stages), patch.object(requests, 'post', side_effect=post)):
            self.enterContext(change)
        return LocalStorage(folder + '/store'), lines, answers, asked

    def attempt(self, store):
        """One turn of the worker loop. Returns the job row afterwards."""
        self.db.q("UPDATE jobs SET created_at='2000-01-01',locked_until=NULL,status=CASE status WHEN 'FAILED' THEN 'NEW' ELSE status END WHERE id=%s", (self.job['id'],))
        job = self.db.claim('fixture-worker')
        self.assertEqual(job['id'], self.job['id'])
        try:
            pipeline.run_episode(pipeline.Ctx(self.db, store, job), 'fixture-worker')
        except Exception as error:
            self.db.fail(job, *main.failure(job, error))
        return self.db.one('SELECT * FROM jobs WHERE id=%s', (self.job['id'],))

    def test_a_refused_voice_stops_with_its_reason_and_continues_without_a_second_charge(self):
        store, lines, answers, asked = self.voice_clip()
        answers += [200, 401]
        stopped = self.attempt(store)
        self.assertEqual(stopped['status'], 'FAILED')
        self.assertRegex(stopped['error'], '^ElevenLabs .*HTTP 401: fixture refusal')
        self.db.q("UPDATE jobs SET status='NEW',error=NULL,attempts=0 WHERE id=%s", (self.job['id'],))
        self.assertEqual(self.attempt(store)['stage_results']['UPLOADING_DRIVE']['episode_number'], 1)
        self.assertEqual(asked, [lines[0], lines[1], lines[1]])

    def test_a_busy_voice_service_is_asked_again_and_a_lost_answer_is_not(self):
        import requests
        store, lines, answers, asked = self.voice_clip()
        answers += [429, requests.ReadTimeout()]
        waiting = self.attempt(store)
        self.assertEqual(waiting['status'], 'GENERATING_AUDIO')
        self.assertRegex(waiting['error'], '^ElevenLabs .*HTTP 429')
        for _ in range(2):  # An owner's second click changes nothing.
            stopped = self.attempt(store)
            self.assertEqual(stopped['status'], 'FAILED')
            self.assertRegex(stopped['error'], '^ElevenLabs .*คิดเงินไปแล้ว')
        self.assertEqual(asked, [lines[0]] * 2)
        # What motion-api stores when the owner accepts the price of asking once more (approveVoice in voice-retry.ts).
        lost = self.db.one("SELECT id FROM creative_calls WHERE job_id=%s AND status='uncertain'", (self.job['id'],))
        approval = self.db.one("INSERT INTO lemo_repair_approvals(job_id,revision,quote) VALUES(%s,'fixture','{}') RETURNING id", (self.job['id'],))
        self.db.q('INSERT INTO lemo_replaced_calls(call_id,approval_id) VALUES(%s,%s)', (lost['id'], approval['id']))
        self.assertEqual(self.attempt(store)['stage_results']['UPLOADING_DRIVE']['episode_number'], 1)
        self.assertEqual(asked, [lines[0]] * 3 + [lines[1]])

    def test_the_reason_for_waiting_disappears_when_the_worker_takes_the_clip_again(self):
        store, lines, answers, asked = self.voice_clip()
        answers += [429]
        self.assertRegex(self.attempt(store)['error'], '^ElevenLabs .*HTTP 429')
        self.assertEqual(self.attempt(store)['stage_results']['UPLOADING_DRIVE']['episode_number'], 1)
        self.assertIsNone(self.shown, 'the page would still say that ElevenLabs takes no requests')

    def test_no_job_repeats_a_lost_voice_request_by_itself(self):
        old = {'package': {}, 'attempts': 1, 'max_attempts': 3}
        new = {**old, 'package': {'creative': {'engine': 'classic'}}}
        final = lambda job, error: main.failure(job, error)[1]
        refused, busy = eleven.ElevenRejected('x', status=401), eleven.ElevenBusy('x', status=429)
        lost, broken = eleven.ElevenUnknownOutcome('x', status=503), eleven.unusable('x', {})
        for job in (old, new):
            self.assertEqual([final(job, e) for e in (refused, busy, lost, broken, OSError())], [True, False, True, True, False])
        self.assertTrue(final({**new, 'attempts': 3}, busy))
        self.assertEqual(main.failure(old, OSError('disk'))[0], 'OSError: disk')

    def test_reclaimed_reservation_cannot_render_concurrently(self):
        self.fail_render()
        count = 0
        lock = threading.Lock()
        def render(_):
            nonlocal count
            with lock:
                count += 1
            time.sleep(.15)
            return {'asset_keys': []}
        def caller(_):
            db = DB()
            try:
                return Ledger(SimpleNamespace(db=db, job=self.job)).execute('classic-render-v1', 'infrastructure', 'classic', 'compute', {'scene': 'fixture'}, .1, render)
            except AmbiguousCall:
                return 'blocked'
            finally:
                db.conn.close()
        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as ex:
            list(ex.map(caller, range(5)))
        self.assertEqual(count, 1)
        self.assertEqual(self.db.one('SELECT count(*) AS n FROM creative_calls WHERE job_id=%s', (self.job['id'],))['n'], 1)

    def test_cancelled_or_changed_local_work_cannot_resume(self):
        self.fail_render()
        render = unittest.mock.Mock(return_value={})
        with self.assertRaisesRegex(RuntimeError, 'Idempotency'):
            Ledger(self.ctx).execute('classic-render-v1', 'infrastructure', 'classic', 'compute', {'scene': 'changed'}, .1, render)
        self.db.q("UPDATE jobs SET status='CANCELLED' WHERE id=%s", (self.job['id'],))
        with self.assertRaisesRegex(RuntimeError, 'cancelled'):
            Ledger(self.ctx).execute('classic-render-v1', 'infrastructure', 'classic', 'compute', {'scene': 'fixture'}, .1, render)
        render.assert_not_called()

    def test_historical_uncertain_local_render_needs_explicit_retry_reset(self):
        self.fail_render()
        self.db.q("UPDATE creative_calls SET status='uncertain' WHERE job_id=%s", (self.job['id'],))
        render = unittest.mock.Mock(return_value={'asset_keys': []})
        with self.assertRaises(AmbiguousCall):
            Ledger(self.ctx).execute('classic-render-v1', 'infrastructure', 'classic', 'compute', {'scene': 'fixture'}, .1, render)
        render.assert_not_called()
        self.db.q("UPDATE creative_calls SET status='reserved' WHERE job_id=%s", (self.job['id'],))
        Ledger(self.ctx).execute('classic-render-v1', 'infrastructure', 'classic', 'compute', {'scene': 'fixture'}, .1, render)
        self.assertEqual(render.call_count, 1)

    def test_external_uncertainty_and_wrong_compute_identity_remain_blocked(self):
        self.db.q('UPDATE creative_approvals SET allocations=%s::jsonb WHERE job_id=%s', (json.dumps({'narration': 1, 'compute': 1, 'coding': 1}), self.job['id']))
        cases = [('voice', 'elevenlabs', 'eleven_v4', 'narration'), ('executor', 'executor', 'canvas2d', 'compute'), ('video', 'fal', 'video-model', 'compute'), ('coding', 'openai', 'gpt-6.1-sol', 'coding'), ('wrong-key', 'infrastructure', 'classic', 'compute'), ('classic-render-v1', 'infrastructure', 'other', 'compute')]
        for key, provider, model, category in cases:
            with self.subTest(key=key):
                call = unittest.mock.Mock(side_effect=TimeoutError('lost response'))
                with self.assertRaises(TimeoutError):
                    Ledger(self.ctx).execute(key, provider, model, category, {}, .1, call)
                self.assertEqual(self.db.one('SELECT status FROM creative_calls WHERE job_id=%s AND call_key=%s', (self.job['id'], key))['status'], 'uncertain')
                with self.assertRaises(AmbiguousCall):
                    Ledger(self.ctx).execute(key, provider, model, category, {}, .1, call)
                self.assertEqual(call.call_count, 1)

    def test_lemo_job_cannot_use_local_classic_retry_exception(self):
        self.job['kind'] = 'lemo'
        self.job['package']['creative']['engine'] = 'lemo'
        self.db.q("UPDATE jobs SET kind='lemo',package=%s::jsonb WHERE id=%s", (json.dumps(self.job['package']), self.job['id']))
        call = unittest.mock.Mock(side_effect=OSError('executor outcome unknown'))
        with self.assertRaises(OSError):
            Ledger(self.ctx).execute('classic-render-v1', 'infrastructure', 'classic', 'compute', {}, .1, call)
        self.assertEqual(self.db.one('SELECT status FROM creative_calls WHERE job_id=%s', (self.job['id'],))['status'], 'uncertain')
        with self.assertRaises(AmbiguousCall):
            Ledger(self.ctx).execute('classic-render-v1', 'infrastructure', 'classic', 'compute', {}, .1, call)
        self.assertEqual(call.call_count, 1)


if __name__ == '__main__':
    unittest.main()
