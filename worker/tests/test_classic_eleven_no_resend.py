"""Classic (non-creative) ElevenLabs requests are never paid for twice without the owner.

No network, database or provider: requests.post is mocked, jobs/audio_cache live in a fake DB that persists
rows as JSON like Postgres, and the bucket is a local directory.
"""
import base64
import collections
import contextlib
import copy
import json
import subprocess
import tempfile
import threading
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

import requests
from botocore.exceptions import ClientError, EndpointConnectionError
from urllib3.exceptions import MaxRetryError, NewConnectionError, ProtocolError

from motion_worker import config, eleven, main, pipeline, testpkg, text_video
from motion_worker.storage import LocalStorage, S3Storage

TONE = subprocess.check_output(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=0.4', '-f', 'mp3', '-'])
VOICE = {'voice_id': 'voice-fixture', 'model_id': 'eleven_v4'}
# Three ~800-character segments: more than one v4 request (2000 characters), so the narration is sent per segment.
SEGMENTS = [{'id': f's{i}', 'text': f'ท่อนที่{i} ' + 'กขค' * 266} for i in (1, 2, 3)]
CHUNK = {i: s['text'] for i, s in enumerate(SEGMENTS, 1)}
EFFECT, MUSIC = 'wood tap fixture', 'calm piano fixture'
CLIP = {'voice': VOICE, 'script': SEGMENTS, 'sfx': [{'id': 'tap', 'prompt': EFFECT, 'duration': 1}], 'music': {'prompt': MUSIC}}
OTHER_STAGES = {'BUILDING_TIMELINE': lambda ctx: {'timeline_key': 'fixture'}, 'RENDERING': lambda ctx: {'final_key': 'fixture'},
                'QUALITY_CHECK': lambda ctx: {'qa_ok': True},
                'UPLOADING_DRIVE': lambda ctx: {'episode_number': 1, 'folder_url': 'local-fixture', 'storage': 'r2'}}


class Killed(BaseException):
    """The worker process dies mid-request (OOM, redeploy past the drain): nothing after this line runs."""


class FakeResponse:
    def __init__(self, status, payload=None, content=b'', headers=None):
        self.status_code, self._payload, self.content, self.headers = status, payload, content, headers or {}

    def json(self):
        if self._payload is None:
            raise ValueError('no JSON body')
        return self._payload

    @property
    def text(self):
        return json.dumps(self._payload) if self._payload is not None else ''


def dialogue(text, voice_id):
    n = len(text)
    align = {'characters': list(text), 'character_start_times_seconds': [i * .001 for i in range(n)],
             'character_end_times_seconds': [(i + 1) * .001 for i in range(n)]}
    return {'audio_base64': base64.b64encode(TONE).decode(), 'normalized_alignment': align,
            'voice_segments': [{'voice_id': voice_id, 'start_time_seconds': 0, 'end_time_seconds': n * .001,
                                'character_start_index': 0, 'character_end_index': n, 'dialogue_input_index': 0}]}


class FakeEleven:
    """Stands in for requests.post. `plan` maps a request text to a list of outcomes, one per POST of that text."""

    def __init__(self, plan=None, on_post=None):
        self.plan, self.on_post, self.sent = {k: list(v) for k, v in (plan or {}).items()}, on_post, collections.Counter()

    def __call__(self, url, headers=None, json=None, params=None, timeout=None):
        assert url.startswith('https://eleven.test/'), url
        assert headers['xi-api-key'] == 'test-key'
        body = json
        text = body['inputs'][0]['text'] if 'inputs' in body else body.get('text') or body['prompt']
        self.sent[text] += 1
        if self.on_post:
            self.on_post(text)
        queue = self.plan.get(text)
        outcome = queue.pop(0) if queue else 'ok'
        if isinstance(outcome, BaseException):
            raise outcome
        if isinstance(outcome, int):
            return FakeResponse(outcome, {'detail': {'status': 'fixture', 'message': f'HTTP {outcome} fixture'}})
        if isinstance(outcome, dict):
            return FakeResponse(200, outcome)
        if isinstance(outcome, bytes):
            return FakeResponse(200, content=outcome)
        if url.endswith(('/v1/sound-generation', '/v1/music')):
            return FakeResponse(200, content=TONE, headers={'request-id': 'sfx-' + str(self.sent[text])})
        return FakeResponse(200, dialogue(text, body['inputs'][0]['voice_id']),
                            headers={'request-id': f'req-{len(text)}-{self.sent[text]}', 'character-cost': str(len(text))})


class Bucket:
    """An S3 client over a local directory. It does not answer for keys that start with `silent`."""

    def __init__(self, root, missing='404'):
        self.files, self.silent, self.missing, self.error = LocalStorage(root), None, missing, None

    def head_object(self, Bucket, Key):
        if self.silent and Key.startswith(self.silent):
            raise EndpointConnectionError(endpoint_url='https://bucket.test')
        size = self.files.inspect_size(Key)
        if size is None or self.error:
            raise ClientError({'Error': {'Code': self.error or self.missing, 'Message': 'fixture'}}, 'HeadObject')
        return {'ContentLength': size}

    def upload_file(self, path, bucket, key, ExtraArgs=None):
        self.files.put_file(key, path)

    def put_object(self, Bucket, Key, Body, ContentType=None):
        self.files.put_bytes(Key, Body)

    def download_file(self, bucket, key, path):
        self.files.get_file(key, path)


class FakeDB:
    """The parts of motion_worker.db.DB these jobs touch. Rows are stored as JSON, as Postgres would return them."""

    def __init__(self):
        self.lock = threading.Lock()
        self.rows, self.cache, self.events = {}, {}, []
        self.default_music = None  # the saved track of the episode that the owner chose as the channel's music

    def new_job(self, kind, package):
        job_id = str(uuid.uuid4())
        self.rows[job_id] = {'id': job_id, 'kind': kind, 'status': 'NEW', 'stage': None, 'package': package, 'stage_results': {},
                             'attempts': 0, 'max_attempts': 3, 'budget_credits': 6000, 'used_credits': 0, 'episode_id': None,
                             'error': None}
        return job_id

    def claim(self, job_id, *, ignore_status=False):
        row = self.rows[job_id]
        assert ignore_status or row['status'] not in ('READY_TO_POST', 'FAILED', 'CANCELLED'), row['status']
        row['attempts'] += 1  # every claim, automatic or not, increases attempts (db.claim)
        return json.loads(json.dumps(row))

    def owner_retry(self, job_id):
        """resumeWithoutLedger in api/src/voice-retry.ts."""
        row = self.rows[job_id]
        assert row['status'] in ('FAILED', 'CANCELLED')
        for mark in row['stage_results'].get(pipeline.INFLIGHT, {}).values():
            mark['allowed'] = True
        row.update(status=row['stage'] or 'GENERATING_AUDIO', error=None, attempts=0)

    def one(self, sql, args=None):
        if sql.startswith('SELECT status FROM jobs WHERE id='):
            return {'status': self.rows[args[0]]['status']}
        if self.default_music and "provider='default_music'" in sql:
            return {'data': {'episode': 2}}
        if self.default_music and "->>'music_key' AS k" in sql:
            return {'k': self.default_music}
        return None

    def q(self, sql, args=None):
        return []

    def status(self, job, status, stage=None, progress=None, message=None, data=None, level='info'):
        row = self.rows[job['id']]
        row['status'] = status
        if stage is not None:
            row['stage'] = stage
        job['status'] = status

    def event(self, job_id, message, data=None, level='info', status=None):
        self.events.append((level, message))

    def save_stage(self, job, stage, result):
        self.rows[job['id']]['stage_results'][stage] = json.loads(json.dumps(result))
        job['stage_results'][stage] = result

    def add_credits(self, job, credits):
        if credits:
            self.rows[job['id']]['used_credits'] += float(credits)
            job['used_credits'] = float(job.get('used_credits') or 0) + float(credits)

    def asset(self, *args, **kwargs):
        pass

    def attempt_start(self, job, stage, worker):
        return 1

    def attempt_end(self, attempt_id, ok, error=None):
        pass

    def fail(self, job, error, final):
        row = self.rows[job['id']]
        row['error'] = error
        if final:
            row['status'] = 'FAILED'

    def cache_get(self, key):
        return copy.deepcopy(self.cache.get(key))

    def cache_put(self, key, kind, storage_key, credits, meta):
        self.cache.setdefault(key, json.loads(json.dumps({'cache_key': key, 'kind': kind, 'storage_key': storage_key,
                                                           'credits': credits, 'meta': meta})))


class ClassicNoResendTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.db, self.store = FakeDB(), LocalStorage(folder.name + '/store')
        for p in (patch.object(config, 'WORKDIR', folder.name + '/work'), patch.object(config, 'ELEVENLABS_API_KEY', 'test-key'),
                  patch.object(config, 'ELEVENLABS_BASE', 'https://eleven.test'), patch.object(config, 'DEFAULT_VOICE_ID', 'voice-fixture'),
                  patch.object(pipeline, 'STAGES', {**pipeline.STAGES, **OTHER_STAGES}), patch.object(eleven.time, 'sleep')):
            p.start()
            self.addCleanup(p.stop)

    def provider(self, plan=None, on_post=None):
        fake = FakeEleven(plan, on_post)
        p = patch.object(eleven.requests, 'post', side_effect=fake)
        p.start()
        self.addCleanup(p.stop)
        return fake

    def episode(self, sfx=()):
        return self.db.new_job('episode', {'voice': VOICE, 'script': SEGMENTS, 'sfx': list(sfx), 'music': None})

    def attempt(self, job_id, **claim):
        """One pass of main.main(): claim, handle, classify the failure."""
        job = self.db.claim(job_id, **claim)
        try:
            main.handle(self.db, self.store, job)
        except pipeline.BudgetExceeded as e:
            self.db.fail(job, str(e), final=True)
            return e
        except Exception as e:
            self.db.fail(job, *main.failure(job, e))
            return e
        return None

    def assertBlockedFinal(self, job_id, error):
        self.assertIsInstance(error, eleven.ElevenResendBlocked)
        self.assertEqual(self.db.rows[job_id]['status'], 'FAILED')
        self.assertRegex(self.db.rows[job_id]['error'], '^ElevenLabs .*อาจทำเสียงและคิดเงินไปแล้ว · ' + pipeline.CHECK_FIRST)

    def test_chunk_timeout_fails_final_and_no_saved_chunk_is_ever_resent(self):
        eleven_api = self.provider({CHUNK[2]: [requests.exceptions.ReadTimeout('read timed out'), 'ok']})
        job = self.episode()
        self.db.rows[job]['budget_credits'] = int(1.06 * sum(len(c) for c in CHUNK.values()))  # Saved parts must not count twice.
        self.assertBlockedFinal(job, self.attempt(job))
        self.assertEqual(eleven_api.sent, {CHUNK[1]: 1, CHUNK[2]: 1})
        self.assertIn('เสียงบรรยายท่อนที่ 2/3', self.db.rows[job]['error'])
        # Even if the job were picked up again automatically, nothing is re-sent.
        self.assertBlockedFinal(job, self.attempt(job, ignore_status=True))
        self.assertEqual(eleven_api.sent, {CHUNK[1]: 1, CHUNK[2]: 1})
        # The owner checked usage and pressed Retry: chunk 1 comes from the bucket, chunk 2 is sent once more on purpose.
        self.db.owner_retry(job)
        self.assertIsNone(self.attempt(job))
        self.assertEqual(self.db.rows[job]['status'], 'READY_TO_POST')
        self.assertEqual(eleven_api.sent, {CHUNK[1]: 1, CHUNK[2]: 2, CHUNK[3]: 1})
        self.assertEqual(self.db.rows[job]['used_credits'], sum(len(c) for c in CHUNK.values()))
        self.assertEqual(self.db.rows[job]['stage_results'][pipeline.INFLIGHT], {})
        self.assertTrue(any('ใช้เสียงบรรยายท่อนที่ 1/3 ที่บันทึกไว้แล้ว' in m for _, m in self.db.events))

    def test_http_5xx_and_dropped_connection_are_final(self):
        for outcome in (503, requests.exceptions.ConnectionError(ProtocolError('Connection aborted.'))):
            with self.subTest(outcome=outcome):
                eleven_api = self.provider({CHUNK[1]: [outcome]})
                job = self.episode()
                self.assertBlockedFinal(job, self.attempt(job))
                self.assertEqual(sum(eleven_api.sent.values()), 1)

    def test_kill_between_marker_and_result_blocks_automatic_resend(self):
        job = self.episode()

        def die_on_chunk_2(text):
            if text == CHUNK[2] and eleven_api.sent[text] == 1:
                # The marker is durable before the paid POST leaves the worker.
                mark = list(self.db.rows[job]['stage_results'][pipeline.INFLIGHT].values())
                self.assertEqual([m['attempt'] for m in mark], [1])
                raise Killed()
        eleven_api = self.provider(on_post=die_on_chunk_2)
        with self.assertRaises(Killed):
            self.attempt(job)
        self.assertEqual(self.db.rows[job]['status'], 'GENERATING_AUDIO')  # lease expires, the job is claimed again
        self.assertBlockedFinal(job, self.attempt(job))
        self.assertIn('ในรอบที่ 1', self.db.rows[job]['error'])
        self.assertEqual(eleven_api.sent, {CHUNK[1]: 1, CHUNK[2]: 1})
        self.db.owner_retry(job)
        self.assertIsNone(self.attempt(job))
        self.assertEqual(eleven_api.sent, {CHUNK[1]: 1, CHUNK[2]: 2, CHUNK[3]: 1})
        self.assertTrue(any(level == 'warn' and 'เจ้าของกดทำต่อ' in m for level, m in self.db.events))

    def test_kill_after_owner_retry_is_blocked_again(self):
        job = self.episode()
        eleven_api = self.provider({CHUNK[2]: [requests.exceptions.ReadTimeout(), Killed()]})
        self.assertBlockedFinal(job, self.attempt(job))
        self.db.owner_retry(job)
        with self.assertRaises(Killed):
            self.attempt(job)
        self.assertBlockedFinal(job, self.attempt(job))
        self.assertEqual(eleven_api.sent, {CHUNK[1]: 1, CHUNK[2]: 2})

    def test_the_permission_of_the_owner_lasts_until_the_request_is_sent(self):
        bucket = Bucket(self.store.root)
        self.store = S3Storage(bucket, 'fixture')
        eleven_api = self.provider({CHUNK[2]: [requests.exceptions.ReadTimeout()]})
        job = self.episode()
        self.assertBlockedFinal(job, self.attempt(job))
        self.db.owner_retry(job)
        bucket.silent = 'cache/'  # Another reason stops the first attempt before it reaches the request.
        self.assertIsInstance(self.attempt(job), EndpointConnectionError)
        self.assertEqual(eleven_api.sent, {CHUNK[1]: 1, CHUNK[2]: 1})
        bucket.silent = None
        self.assertIsNone(self.attempt(job))
        self.assertEqual(eleven_api.sent, {CHUNK[1]: 1, CHUNK[2]: 2, CHUNK[3]: 1})

    def test_429_is_refused_not_charged_and_stays_retryable(self):
        eleven_api = self.provider({CHUNK[2]: [429]})
        job = self.episode()
        error = self.attempt(job)
        self.assertIsInstance(error, eleven.ElevenRejected)
        self.assertNotEqual(self.db.rows[job]['status'], 'FAILED')
        self.assertEqual(self.db.rows[job]['stage_results'][pipeline.INFLIGHT], {})
        self.assertIsNone(self.attempt(job))
        self.assertEqual(self.db.rows[job]['status'], 'READY_TO_POST')
        self.assertEqual(eleven_api.sent, {CHUNK[1]: 1, CHUNK[2]: 2, CHUNK[3]: 1})

    def test_other_4xx_stays_final_and_clears_the_marker(self):
        self.provider({CHUNK[1]: [422]})
        job = self.episode()
        self.assertIsInstance(self.attempt(job), eleven.ElevenRejected)
        self.assertEqual(self.db.rows[job]['status'], 'FAILED')
        self.assertEqual(self.db.rows[job]['stage_results'][pipeline.INFLIGHT], {})

    def test_audio_that_cannot_be_used_or_saved_is_not_ordered_again(self):
        unsaved = patch.object(self.store, 'put_file', side_effect=OSError('https://bucket.test/signed'))
        for answer, fault, reason in (({'audio_base64': ''}, contextlib.nullcontext(), 'ใช้ไม่ได้ (ไม่มีเวลาของตัวอักษรที่ตรงกับบทพูด)'),
                                      ('ok', unsaved, 'บันทึกไฟล์ไม่สำเร็จ (OSError)')):
            with self.subTest(reason=reason), fault:
                eleven_api = self.provider({CHUNK[1]: [answer]})
                job = self.episode()
                self.assertIsInstance(self.attempt(job), eleven.ElevenResendBlocked)
                self.assertEqual(self.db.rows[job]['status'], 'FAILED')
                self.assertEqual(self.db.rows[job]['error'],
                                 f'ElevenLabs ทำเสียงให้แล้วแต่{reason} · {pipeline.CHECK_FIRST} (เสียงบรรยายท่อนที่ 1/3)')
                self.assertBlockedFinal(job, self.attempt(job, ignore_status=True))  # Not even when a worker picks it up again.
                self.assertEqual(eleven_api.sent, {CHUNK[1]: 1})

    def test_a_file_that_does_not_open_is_not_kept_and_the_owner_can_order_it_once_more(self):
        broken = b'this is not an audio file'
        speech = lambda text: {**dialogue(text, 'voice-fixture'), 'audio_base64': base64.b64encode(broken).decode()}
        clip = lambda: self.db.new_job('episode', CLIP)
        for text, answer, new_job in ((CHUNK[2], speech(CHUNK[2]), clip), (EFFECT, broken, clip), (MUSIC, broken, clip),
                                      (testpkg.TTS_TEXT, speech(testpkg.TTS_TEXT), lambda: self.db.new_job('test_tts', {}))):
            with self.subTest(text=text[:20]):
                self.db.cache.clear()
                self.store = LocalStorage(self.enterContext(tempfile.TemporaryDirectory()))
                eleven_api, job = self.provider({text: [answer]}), new_job()
                self.assertIsInstance(self.attempt(job), eleven.ElevenResendBlocked)
                self.assertIn('ทำเสียงให้แล้วแต่ใช้ไม่ได้ (เปิดไฟล์เสียงไม่ได้) · ' + pipeline.CHECK_FIRST, self.db.rows[job]['error'])
                self.assertBlockedFinal(job, self.attempt(job, ignore_status=True))
                self.assertEqual(eleven_api.sent[text], 1)
                self.db.owner_retry(job)
                self.assertIsNone(self.attempt(job))
                self.assertEqual(self.db.rows[job]['status'], 'READY_TO_POST')
                self.assertEqual(eleven_api.sent.pop(text), 2)
                self.assertLessEqual(set(eleven_api.sent.values()), {1})

    def test_audio_in_the_bucket_is_used_although_the_worker_was_stopped_before_it_wrote_the_row(self):
        eleven_api, job, write = self.provider(), self.db.new_job('episode', CLIP), self.db.cache_put

        def stopped_at(unlucky):
            def cache_put(key, kind, *rest):
                if kind == unlucky:
                    raise Killed()
                write(key, kind, *rest)
            return patch.object(self.db, 'cache_put', side_effect=cache_put)
        for kind in ('tts_chunk', 'sfx', 'music'):
            with stopped_at(kind), self.assertRaises(Killed):
                self.attempt(job)
            self.assertEqual([key.split(':')[0] for key in self.db.rows[job]['stage_results'][pipeline.INFLIGHT]], [kind])
        self.assertIsNone(self.attempt(job))
        self.assertEqual(eleven_api.sent, {CHUNK[1]: 1, CHUNK[2]: 1, CHUNK[3]: 1, EFFECT: 1, MUSIC: 1})

    def test_a_bucket_that_does_not_tell_which_files_are_missing_does_not_stop_a_new_clip(self):
        self.store = S3Storage(Bucket(self.store.root, missing='403'), 'fixture')
        eleven_api, job = self.provider({CHUNK[2]: [requests.exceptions.ReadTimeout()]}), self.db.new_job('episode', CLIP)
        self.assertBlockedFinal(job, self.attempt(job))
        self.db.owner_retry(job)
        self.assertIsNone(self.attempt(job))
        self.assertEqual(eleven_api.sent, {CHUNK[1]: 1, CHUNK[2]: 2, CHUNK[3]: 1, EFFECT: 1, MUSIC: 1})
        # The row says that this file was there, so the same answer is no reason to pay for it again.
        effect = next(v for v in self.db.cache.values() if v['kind'] == 'sfx')
        (Path(self.store.s3.files.root) / effect['storage_key']).unlink()
        eleven_api.sent.clear()
        self.assertIsInstance(self.attempt(self.db.new_job('episode', CLIP)), ClientError)
        self.assertEqual(eleven_api.sent, {})

    def test_an_error_of_the_bucket_is_not_a_missing_file(self):
        bucket = Bucket(self.store.root)
        self.store = S3Storage(bucket, 'fixture')
        eleven_api = self.provider()
        new, saved = self.db.new_job('episode', CLIP), self.db.new_job('episode', CLIP)
        bucket.error = '503'
        self.assertIsInstance(self.attempt(new), ClientError)
        self.assertEqual(eleven_api.sent, {})
        bucket.error = None
        with patch.object(self.db, 'cache_put', side_effect=Killed), self.assertRaises(Killed):
            self.attempt(saved)  # The first part is in the bucket now, but it has no row.
        bucket.error = '503'
        self.assertIsInstance(self.attempt(saved), ClientError)
        bucket.error = None
        for job in (saved, new):
            self.assertNotEqual(self.db.rows[job]['status'], 'FAILED')
            self.assertIsNone(self.attempt(job))
        self.assertEqual(eleven_api.sent, {CHUNK[1]: 1, CHUNK[2]: 1, CHUNK[3]: 1, EFFECT: 1, MUSIC: 1})

    def test_only_a_request_with_the_same_content_is_reused(self):
        eleven_api = self.provider()
        self.assertIsNone(self.attempt(self.episode()))
        changed = 'ท่อนใหม่ ' + 'กขค' * 266
        for package, orders in (({'voice': VOICE, 'script': [*SEGMENTS[:2], {'id': 's3', 'text': changed}]}, {changed: 1}),
                                ({'voice': {**VOICE, 'voice_id': 'another-voice'}, 'script': SEGMENTS}, {c: 1 for c in CHUNK.values()})):
            eleven_api.sent.clear()
            self.assertIsNone(self.attempt(self.db.new_job('episode', package)))
            self.assertEqual(eleven_api.sent, orders)
        # Older voice models are sent the lines around a part, so there these lines belong to the request.
        old = {**VOICE, 'model_id': 'eleven_multilingual_v2'}
        keys = {pipeline._chunk_key(old, 'ฝันดี', *near) for near in ((None, None), ('ก่อน', None), (None, 'หลัง'))}
        self.assertEqual(len(keys), 3)

    def test_a_part_without_its_times_is_ordered_again(self):
        eleven_api = self.provider()
        self.assertIsNone(self.attempt(self.episode()))
        part = next(v for v in self.db.cache.values() if v['kind'] == 'tts_chunk' and v['credits'] == len(CHUNK[2]))
        (Path(self.store.root) / part['meta']['alignment_key']).unlink()
        self.db.cache = {k: v for k, v in self.db.cache.items() if v['kind'] == 'tts_chunk'}
        eleven_api.sent.clear()
        self.assertIsNone(self.attempt(self.episode()))
        self.assertEqual(sum(eleven_api.sent.values()), 1)

    def test_no_request_is_sent_beyond_the_budget_and_every_paid_request_counts(self):
        eleven_api = self.provider()
        job = self.db.new_job('episode', {**CLIP, 'script': [{'id': 'a', 'text': 'ฝันดี'}]})
        for budget, sent in ((5, {}), (8, {'ฝันดี': 1}), (20, {'ฝันดี': 1, EFFECT: 1})):  # The voice needs 5.25, the effect 3.4, the music about 44.
            self.db.rows[job]['budget_credits'] = budget
            self.assertIsInstance(self.attempt(job), pipeline.BudgetExceeded)
            self.assertEqual(eleven_api.sent, sent)
            self.db.owner_retry(job)
        self.db.rows[job]['budget_credits'] = 100
        self.assertIsNone(self.attempt(job))
        seconds = self.db.rows[job]['stage_results']['GENERATING_AUDIO']['narration_duration'] + 2.5
        self.assertAlmostEqual(self.db.rows[job]['used_credits'], 5 + 3.4 + 15 * seconds, places=1)

    def test_a_cancelled_clip_orders_no_further_audio(self):
        for last, sent in ((1, {CHUNK[1]: 1}), (3, {c: 1 for c in CHUNK.values()})):
            with self.subTest(last=last):
                self.db.cache.clear()
                self.store = LocalStorage(self.enterContext(tempfile.TemporaryDirectory()))
                job = self.db.new_job('episode', CLIP)
                cancel = lambda text: text == CHUNK[last] and self.db.rows[job].update(status='CANCELLED')
                eleven_api = self.provider(on_post=cancel)
                self.assertIsInstance(self.attempt(job), text_video.JobCancelled)
                self.assertEqual(eleven_api.sent, sent)

    def test_saved_chunks_and_narration_are_reused_by_later_jobs(self):
        eleven_api = self.provider()
        first = self.episode()
        self.assertIsNone(self.attempt(first))
        self.assertEqual(eleven_api.sent, {CHUNK[1]: 1, CHUNK[2]: 1, CHUNK[3]: 1})
        # Without the assembled narration entry, the per-request entries alone still avoid any new POST.
        self.db.cache = {k: v for k, v in self.db.cache.items() if v['kind'] == 'tts_chunk'}
        second = self.episode()
        self.assertIsNone(self.attempt(second))
        self.assertEqual(sum(eleven_api.sent.values()), 3)
        self.assertEqual(self.db.rows[second]['used_credits'], 0)

    def test_saved_audio_is_not_ordered_again_while_the_bucket_does_not_answer(self):
        bucket = Bucket(self.store.root)
        self.store = S3Storage(bucket, 'fixture')
        eleven_api = self.provider()
        new, test_job = self.db.new_job('episode', CLIP), self.db.new_job('test_tts', {})
        bucket.silent = 'cache/'
        self.assertIsInstance(self.attempt(new), EndpointConnectionError)
        self.assertEqual(eleven_api.sent, {})  # New audio could not be saved now, so it is not ordered either.
        bucket.silent = None
        for job in (new, test_job):
            self.assertIsNone(self.attempt(job))
        paid = dict(eleven_api.sent)
        self.assertEqual(set(paid.values()), {1})
        self.db.rows[test_job]['status'] = 'RUNNING'  # The worker was replaced before it could finish this job.
        for silent in ('cache/tts/', 'cache/tts_chunk/', 'cache/sfx/', 'cache/music/', 'jobs/'):
            with self.subTest(silent=silent):
                job = test_job if silent == 'jobs/' else self.db.new_job('episode', CLIP)
                if silent == 'cache/tts_chunk/':  # An interrupted narration has its saved parts only.
                    self.db.cache = {k: v for k, v in self.db.cache.items() if v['kind'] != 'tts'}
                bucket.silent = silent
                self.assertIsInstance(self.attempt(job), EndpointConnectionError)
                self.assertNotEqual(self.db.rows[job]['status'], 'FAILED')  # Later the job tries again by itself.
                bucket.silent = None
                self.assertIsNone(self.attempt(job))
                self.assertEqual(eleven_api.sent, paid)

    def test_the_music_of_the_channel_is_not_replaced_by_paid_music_while_the_bucket_does_not_answer(self):
        bucket = Bucket(self.store.root)
        self.store = S3Storage(bucket, 'fixture')
        self.db.default_music = 'cache/music/ep002.mp3'
        self.store.put_bytes(self.db.default_music, TONE, 'audio/mpeg')
        clip = {'voice': VOICE, 'script': [{'id': 'a', 'text': 'ฝันดี'}], 'sfx': [], 'music': {'source': 'default', 'prompt': 'calm piano fixture'}}
        eleven_api, job = self.provider(), self.db.new_job('episode', clip)
        bucket.silent = self.db.default_music  # one unanswered question is enough: the next one gets its answer
        self.assertIsInstance(self.attempt(job), EndpointConnectionError)
        self.assertNotEqual(self.db.rows[job]['status'], 'FAILED')
        bucket.silent = None
        self.assertIsNone(self.attempt(job))
        self.assertEqual(self.db.rows[job]['stage_results']['GENERATING_AUDIO']['music_key'], self.db.default_music)
        self.assertEqual(eleven_api.sent, {'ฝันดี': 1})
        # Only a track that is really gone is replaced.
        self.db.default_music = 'cache/music/gone.mp3'
        self.assertIsNone(self.attempt(self.db.new_job('episode', clip)))
        self.assertEqual(eleven_api.sent, {'ฝันดี': 1, 'calm piano fixture': 1})

    def test_no_request_stays_open_once_the_clip_has_all_its_audio(self):
        eleven_api = self.provider({CHUNK[2]: [requests.exceptions.ReadTimeout()]})
        stopped, same_script = self.episode(), self.episode()
        self.assertBlockedFinal(stopped, self.attempt(stopped))
        self.assertIsNone(self.attempt(same_script))
        self.db.owner_retry(stopped)
        self.assertIsNone(self.attempt(stopped))  # The other clip already has this narration.
        self.assertEqual(eleven_api.sent, {CHUNK[1]: 1, CHUNK[2]: 2, CHUNK[3]: 1})
        self.assertEqual(self.db.rows[stopped]['stage_results'][pipeline.INFLIGHT], {})

    def test_a_narration_that_was_cut_on_the_disk_is_not_used(self):
        self.provider()
        first, second = self.episode(), self.episode()
        self.assertIsNone(self.attempt(second))
        # The worker was stopped while it joined the parts of the first clip, and it goes on with the same disk.
        cut = Path(config.WORKDIR) / str(first) / 'audio' / 'narration.mp3'
        cut.parent.mkdir(parents=True)
        cut.write_bytes(TONE[:len(TONE) // 3])
        self.assertIsNone(self.attempt(first))
        voices = [Path(self.store.root) / self.db.rows[job]['stage_results']['GENERATING_AUDIO']['narration_key'] for job in (first, second)]
        self.assertEqual(voices[0].read_bytes(), voices[1].read_bytes())

    def test_single_request_narration_is_stored_once(self):
        self.provider()
        job = self.db.new_job('episode', {'voice': VOICE, 'script': [{'id': 'a', 'text': 'ฝันดี'}], 'sfx': [], 'music': None})
        self.assertIsNone(self.attempt(job))
        narration = next(v for v in self.db.cache.values() if v['kind'] == 'tts')
        chunk = next(v for v in self.db.cache.values() if v['kind'] == 'tts_chunk')
        self.assertEqual(narration['storage_key'], chunk['storage_key'])

    def test_sfx_timeout_is_final_and_narration_is_not_resent_on_owner_retry(self):
        fx = {'id': 'tap', 'prompt': 'wood tap fixture', 'duration': 1}
        eleven_api = self.provider({'wood tap fixture': [requests.exceptions.ReadTimeout()]})
        job = self.episode([fx])
        self.assertBlockedFinal(job, self.attempt(job))
        self.assertBlockedFinal(job, self.attempt(job, ignore_status=True))
        self.assertEqual(eleven_api.sent['wood tap fixture'], 1)
        self.db.owner_retry(job)
        self.assertIsNone(self.attempt(job))
        self.assertEqual(eleven_api.sent, {CHUNK[1]: 1, CHUNK[2]: 1, CHUNK[3]: 1, 'wood tap fixture': 2})

    def test_test_tts_timeout_is_final_and_success_is_saved_for_the_job(self):
        eleven_api = self.provider({testpkg.TTS_TEXT: [requests.exceptions.ReadTimeout()]})
        job = self.db.new_job('test_tts', {})
        self.assertBlockedFinal(job, self.attempt(job))
        self.assertBlockedFinal(job, self.attempt(job, ignore_status=True))
        self.assertEqual(eleven_api.sent[testpkg.TTS_TEXT], 1)
        self.db.owner_retry(job)
        self.assertIsNone(self.attempt(job))
        self.assertEqual(eleven_api.sent[testpkg.TTS_TEXT], 2)
        self.assertEqual(self.db.rows[job]['stage_results']['TEST_TTS']['chars_aligned'], len(testpkg.TTS_TEXT))
        self.assertEqual(self.db.rows[job]['used_credits'], len(testpkg.TTS_TEXT))
        # A re-run of the same job reuses the saved result instead of paying again.
        self.db.rows[job]['status'] = 'RUNNING'
        self.assertIsNone(self.attempt(job))
        self.assertEqual(eleven_api.sent[testpkg.TTS_TEXT], 2)


class PostDefaultsTests(unittest.TestCase):
    def setUp(self):
        for p in (patch.object(config, 'ELEVENLABS_API_KEY', 'test-key'), patch.object(config, 'ELEVENLABS_BASE', 'https://eleven.test'),
                  patch.object(eleven.time, 'sleep')):
            p.start()
            self.addCleanup(p.stop)

    def post(self, outcomes, **kwargs):
        outcomes = list(outcomes)

        def fake(*args, **kw):
            outcome = outcomes.pop(0)
            if isinstance(outcome, BaseException):
                raise outcome
            return FakeResponse(outcome, {'ok': True} if outcome < 400 else {'detail': 'fixture'})
        with patch.object(eleven.requests, 'post', side_effect=fake) as post:
            try:
                return eleven._post('/v1/fixture', {}, **kwargs), post.call_count
            except eleven.ElevenError as e:
                return e, post.call_count

    def test_default_is_one_attempt(self):
        import inspect
        self.assertEqual(inspect.signature(eleven._post).parameters['attempts'].default, 1)
        error, calls = self.post([429, 200])
        self.assertIsInstance(error, eleven.ElevenRejected)
        self.assertEqual((error.status, calls), (429, 1))

    def test_ambiguous_outcomes_are_never_resent_even_with_more_attempts(self):
        for outcome in (500, 502, 503, 504, 408, requests.exceptions.ReadTimeout(),
                        requests.exceptions.ConnectionError(ProtocolError('Connection aborted.')),
                        requests.exceptions.ChunkedEncodingError()):
            with self.subTest(outcome=outcome):
                error, calls = self.post([outcome, 200], attempts=4)
                self.assertIsInstance(error, eleven.ElevenUnknownOutcome)
                self.assertEqual(calls, 1)

    def test_only_429_is_resent_when_a_caller_asks(self):
        result, calls = self.post([429, 200], attempts=2)
        self.assertEqual((result[0], calls), ({'ok': True}, 2))

    def test_connection_never_opened_is_not_sent(self):
        refused = requests.exceptions.ConnectionError(MaxRetryError(None, '/v1/fixture', NewConnectionError(None, 'refused')))
        for outcome in (requests.exceptions.ConnectTimeout(), refused):
            with self.subTest(outcome=outcome):
                error, calls = self.post([outcome])
                self.assertIsInstance(error, eleven.ElevenNotSent)
                self.assertNotIsInstance(error, eleven.ElevenUnknownOutcome)

    def test_missing_key_sends_nothing(self):
        with patch.object(config, 'ELEVENLABS_API_KEY', ''):
            error, calls = self.post([200])
        self.assertIsInstance(error, eleven.ElevenNotSent)
        self.assertEqual(calls, 0)


if __name__ == '__main__':
    unittest.main()
