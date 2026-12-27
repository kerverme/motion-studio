"""ElevenLabs refusing, being busy or never answering must not strand a clip.

Runs the real worker loop, voice step and owner API against a disposable database.
Only the providers' HTTP answers and the scene renderer are replaced."""
import base64
import json
import subprocess
import uuid
from types import SimpleNamespace
from unittest.mock import patch

import requests
from psycopg.types.json import Jsonb
from urllib3.exceptions import MaxRetryError, NewConnectionError

from test_scene_outcomes import CLAUDE, LemoJob, lost
from test_scene_providers import claude, refused, stream
from lemo_worker import main
from motion_worker import config, creative_audio, pipeline
from motion_worker.creative_ledger import Ledger, cache_key, digest

SPEAK = pipeline.stage_audio  # LemoJob forbids this step, because its own clips already have their narration.
QUOTA = {'detail': {'status': 'quota_exceeded', 'message': 'This request exceeds your quota of 10000. You have 12 credits remaining, '
                    'while 230 credits are required for this request. See https://elevenlabs.example/billing key sk_fixture_key'}}
BUSY = {'detail': {'status': 'too_many_concurrent_requests', 'message': 'Too many concurrent requests'}}
ALLOCATIONS = {'coding': .5, 'compute': .5, 'narration': .4, 'sfx': .1, 'music': .1}


def answer(content):
    reply = requests.Response()
    reply.status_code, reply._content = 200, content if isinstance(content, bytes) else json.dumps(content).encode()
    reply.headers.update({'request-id': 'voice-receipt', 'character-cost': '40'})
    return reply


def unreachable():
    """The connection was never opened, so ElevenLabs cannot have received the request."""
    return requests.ConnectionError(MaxRetryError(None, '/v1', NewConnectionError(None, 'Name or service not known')))


class VoiceOutcomes(LemoJob):
    @classmethod
    def setUpClass(cls):
        cls.sound = subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', '-f', 'mp3', '-'],
                                   capture_output=True, check=True).stdout

    def setUp(self):
        super().setUp()
        self.asked, self.outcomes, self.drawings = [], [], 0
        self.enterContext(patch.object(pipeline, 'stage_audio', SPEAK))
        self.enterContext(patch.object(config, 'ELEVENLABS_API_KEY', 'fixture'))
        self.brain.side_effect = self.provider

    def provider(self, url, **request):
        if not url.startswith(config.ELEVENLABS_BASE):
            self.drawings += 1
            return stream(*claude())
        body = request['json']
        text = body['inputs'][0]['text'] if 'inputs' in body else body.get('text') or body['prompt']
        self.asked.append(text)
        outcome = self.outcomes.pop(0) if self.outcomes else None
        if isinstance(outcome, BaseException):
            raise outcome
        if callable(outcome):  # What happens elsewhere while ElevenLabs works on this request.
            outcome = outcome()
        if outcome is None:  # A refused answer is falsy too.
            return self.speech(text) if 'inputs' in body else answer(self.sound)
        return outcome

    def speech(self, text, **change):
        """A dialogue answer: real audio, and the time of every character."""
        times = [round(i * .9 / len(text), 4) for i in range(len(text) + 1)]
        return answer({'audio_base64': base64.b64encode(self.sound).decode(),
                       'alignment': {'characters': list(text), 'character_start_times_seconds': times[:-1], 'character_end_times_seconds': times[1:]},
                       'voice_segments': [{'voice_id': 'thai', 'dialogue_input_index': 0, 'start_time_seconds': 0, 'end_time_seconds': .9,
                                           'character_start_index': 0, 'character_end_index': len(text)}], **change})

    def clip(self, lines=None, **package):
        """An approved clip that has no voice yet. Its lines are new unless they are given."""
        self.lines = lines or [f'{text} {uuid.uuid4().hex[:8]}' for text in ('สวัสดีครับ', 'วันนี้มีเรื่องเล่า')]
        script = [{'id': f's{i}', 'text': text} for i, text in enumerate(self.lines)]
        plan = {'identity': {}, 'scenes': [{'seg': line['id']} for line in script]}
        self.start(CLAUDE, allocations=ALLOCATIONS, max_usd=1.6, selection={'selected': {'id': 'dataviz'}, 'plan': plan},
                   scene_nonces={line['id']: str(uuid.uuid4()) for line in script})
        self.db.q("UPDATE jobs SET stage_results='{}',package=package||%s WHERE id=%s", (Jsonb(
            {'script': script, 'voice': {'voice_id': 'thai', 'model_id': 'eleven_v4', 'language_code': 'th'}, **package}), self.job))
        items = [{'category': 'narration', 'quantity': sum(map(len, self.lines))}, {'category': 'music', 'quantity': 1},
                 {'category': 'sfx', 'quantity': sum(effect['duration'] for effect in package.get('sfx', []))}]
        self.db.q('UPDATE creative_approvals SET allocations=%s,max_usd=1.6,quote=quote||%s WHERE job_id=%s', (Jsonb(ALLOCATIONS), Jsonb({'items': items}), self.job))
        return self.job

    def voice(self, job=None):
        """What the ledger holds about this clip's ElevenLabs requests."""
        return self.db.q("SELECT * FROM creative_calls WHERE job_id=%s AND provider='elevenlabs' ORDER BY created_at", (job or self.job,))

    def outcome(self):
        return [(call['status'], call['actual_usd'] if call['actual_usd'] is None else float(call['actual_usd'])) for call in self.voice()]

    def stop(self, *outcomes):
        """The next requests end like this, and the clip stops."""
        self.outcomes = list(outcomes)
        row = self.work()
        self.assertEqual(row['status'], 'FAILED', row)
        return row['error']

    def kill(self):
        """The worker dies while ElevenLabs works on the next request, so nothing records how it ended."""
        self.outcomes = [KeyboardInterrupt()]
        with self.assertRaises(KeyboardInterrupt):
            self.work()
        self.db.q("UPDATE creative_calls SET status='started',error=NULL WHERE id=%s", (self.voice()[-1]['id'],))
        self.db.q("UPDATE jobs SET locked_by=NULL,locked_until=NULL WHERE id=%s", (self.job,))

    def version_of(self, parent, lines=None):
        """A new version of a clip. It takes over every scene of the first one that did not change."""
        self.clip(lines)
        self.db.q("UPDATE jobs SET package=jsonb_set(package,'{creative,reference_job}',%s) WHERE id=%s", (Jsonb(parent), self.job))

    def resume(self):
        """The owner's button that costs nothing extra."""
        answered = self.post('retry')
        self.assertEqual(answered.status_code, 200, answered.text)
        self.assertEqual(answered.json()['status'], 'NEW')

    def quote(self):
        """What the owner has to accept before a request that may have been billed is sent once more."""
        job = self.detail()
        summary = self.http.get(self.base + self.job + '?view=tracking', timeout=12).json()
        self.assertEqual(summary['voice_quote'], job['voice_quote'])
        self.assertEqual(summary['tracking'], job['tracking'])
        self.assertEqual((job['tracking']['phase'], job['tracking']['action']), ('failed', 'approve_voice'))
        return job['voice_quote']

    def accept(self, quote):
        return self.post('approve-voice', revision=quote['revision'], confirm=True)

    def finish(self):
        row = self.work()
        self.assertEqual(row['status'], 'READY_TO_POST', row['error'])

    # ---------------------------------------------------------------- refused: nothing was made
    def test_a_refusal_shows_its_reason_and_the_clip_continues_for_free(self):
        self.clip()
        error = self.stop(None, refused(401, QUOTA))
        self.assertRegex(error, '^ElevenLabs .*HTTP 401.*exceeds your quota.*12 credits remaining.*เติมเครดิต')
        self.assertNotRegex(error, 'https|sk_')
        page = self.detail()
        self.assertEqual((page['tracking']['phase'], page['tracking']['action'], page['voice_quote']), ('failed', 'retry', None))
        self.assertIn('exceeds your quota', page['tracking']['detail'])
        self.assertEqual(self.outcome(), [('complete', None), ('reconciled', 0)])
        self.resume()
        self.finish()
        # The first line was already paid for. Only the refused one is asked for again, within the first approval.
        self.assertEqual(self.asked, [self.lines[0], self.lines[1], self.lines[1]])
        self.assertEqual(self.outcome(), [('complete', None), ('reconciled', 0), ('complete', None)])

    def test_a_refusal_leaves_the_same_words_free_for_another_clip(self):
        self.clip()
        self.stop(refused(402, {'detail': {'type': 'payment_required', 'code': 'insufficient_credits', 'message': 'Not enough credits'}}))
        self.clip(self.lines)
        self.finish()

    def test_a_busy_service_is_asked_again_without_the_owner(self):
        self.clip()
        self.outcomes = [refused(429, BUSY), refused(429, BUSY)]
        for _ in range(2):
            waiting = self.work()
            self.assertEqual((waiting['status'], waiting['waiting']), ('GENERATING_AUDIO', True))
            self.assertIsNone(main.claim_job(self.db, 'too-early'))
            tracking = self.detail()['tracking']
            self.assertEqual((tracking['phase'], tracking['action']), ('queued', 'wait'))
            self.assertRegex(tracking['detail'], 'ElevenLabs .*HTTP 429.*ลองใหม่เอง')
        self.finish()
        self.assertEqual(self.outcome(), [('reconciled', 0), ('reconciled', 0), ('complete', None), ('complete', None)])

    def test_a_service_that_stays_busy_stops_the_clip_until_the_owner_continues(self):
        self.clip()
        self.outcomes = [refused(429, BUSY) for _ in range(3)]
        self.work()
        self.work()
        self.assertRegex(self.stop(*self.outcomes), 'HTTP 429')
        self.resume()
        self.finish()

    def test_a_request_that_never_left_is_sent_again_and_a_missing_key_is_named(self):
        self.clip()
        self.outcomes = [unreachable()]
        self.assertTrue(self.work()['waiting'])
        with patch.object(config, 'ELEVENLABS_API_KEY', ''):
            self.assertRegex(self.stop(), '^ElevenLabs .*ELEVENLABS_API_KEY')
        self.assertEqual(len(self.asked), 1)
        self.resume()
        self.finish()
        self.assertEqual(self.outcome(), [('reconciled', 0), ('reconciled', 0), ('complete', None), ('complete', None)])

    # ---------------------------------------------------------------- lost or unusable: possibly billed
    def test_a_lost_answer_is_asked_for_once_more_only_after_the_owner_accepts_the_price(self):
        for broken, reason in [(requests.ReadTimeout('no answer'), 'เกินเวลา'), (refused(502), 'HTTP 502'),
                               (requests.ConnectionError('reset by peer'), 'การเชื่อมต่อขาด')]:
            with self.subTest(reason=reason):
                self.clip()
                self.asked.clear()
                error = self.stop(None, broken)
                self.assertRegex(error, '^ElevenLabs .*' + reason + '.*คิดเงินไปแล้ว')
                refusal = self.post('retry')
                self.assertEqual(refusal.status_code, 409)
                self.assertRegex(refusal.json()['error'], 'ElevenLabs.*ยืนยัน')
                quote = self.quote()
                original = self.voice()[1]
                self.assertEqual((original['status'], quote['requests']), ('uncertain', 1))
                self.assertAlmostEqual(quote['max_usd'], float(original['reserved_usd']))
                self.assertAlmostEqual(quote['estimated_usd'], len(self.lines[1]) * .08 / 1000, 6)
                self.assertEqual(self.accept({'revision': '0' * 64}).status_code, 409)
                self.assertEqual(self.accept(quote).json(), {'id': self.job, 'status': 'NEW'})
                self.assertEqual(self.accept(quote).json(), {'id': self.job, 'duplicate': True})
                self.assertIsNone(self.detail()['voice_quote'])
                self.finish()
                self.assertEqual(self.asked, [self.lines[0], self.lines[1], self.lines[1]])
                # The lost request stays open in the ledger, so its possible charge stays visible.
                self.assertEqual([call['status'] for call in self.voice()], ['complete', 'uncertain', 'complete'])
                self.assertEqual(self.voice()[1]['id'], original['id'])

    def test_every_lost_answer_needs_its_own_acceptance(self):
        self.clip()
        self.stop(requests.ReadTimeout())
        first = self.quote()
        self.accept(first).raise_for_status()
        self.stop(requests.ReadTimeout())
        second = self.quote()
        self.assertNotEqual(first['revision'], second['revision'])
        self.assertEqual(second['requests'], 1)
        self.assertEqual(self.accept(first).json(), {'id': self.job, 'duplicate': True})
        self.assertEqual(self.post('retry').status_code, 409)
        self.accept(second).raise_for_status()
        self.finish()
        self.assertEqual(self.asked.count(self.lines[0]), 3)

    def test_an_accepted_request_that_was_not_sent_yet_needs_no_second_acceptance(self):
        self.clip()
        self.stop(requests.ReadTimeout())
        self.accept(self.quote()).raise_for_status()
        self.stop(refused(401, QUOTA))
        self.resume()
        self.finish()
        self.assertEqual(self.asked.count(self.lines[0]), 3)

    def test_a_worker_that_restarted_during_a_request_counts_as_a_lost_answer(self):
        self.clip()
        self.kill()
        self.assertRegex(self.stop(), '^ElevenLabs .*คิดเงินไปแล้ว')
        self.assertEqual(len(self.asked), 1)
        self.accept(self.quote()).raise_for_status()
        self.finish()

    def test_audio_that_cannot_be_used_is_a_known_result_and_is_not_asked_for_by_itself(self):
        good = {'characters': ['ก'], 'character_start_times_seconds': [0], 'character_end_times_seconds': [.1]}
        for change in ({'alignment': good}, {'audio_base64': ''}, {'voice_segments': []}, {'audio_base64': '!'}):
            with self.subTest(change=change):
                self.clip()
                self.asked.clear()
                error = self.stop(self.speech(self.lines[0], **change))
                self.assertRegex(error, '^ElevenLabs ')
                call = self.voice()[0]
                self.assertEqual((call['status'], call['provider_id'], call['usage']['character_cost']), ('complete', 'voice-receipt', 40))
                quote = self.quote()
                self.assertIn(error, self.detail()['tracking']['detail'])
                self.accept(quote).raise_for_status()
                self.finish()
                self.assertEqual(self.asked.count(self.lines[0]), 2)
                self.assertNotIn('unusable', self.voice()[1]['result'])

    def test_a_file_that_was_not_stored_is_treated_like_a_lost_answer(self):
        self.clip()
        with patch.object(self.store, 'put_file', side_effect=OSError('bucket https://secret.example is away')):
            error = self.stop()
        self.assertNotIn('https', self.detail()['tracking']['detail'])
        self.assertIn('OSError', self.voice()[0]['error'], error)
        self.accept(self.quote()).raise_for_status()
        self.finish()

    def test_an_accepted_price_adds_to_the_first_limit_and_nothing_else_does(self):
        self.clip()
        self.stop(None, requests.ReadTimeout())
        quote = self.quote()
        self.accept(quote).raise_for_status()
        self.finish()
        self.assertAlmostEqual(sum(float(call['reserved_usd']) for call in self.voice()), ALLOCATIONS['narration'] + quote['max_usd'], 5)
        job = self.db.one('SELECT * FROM jobs WHERE id=%s', (self.job,))
        with self.assertRaisesRegex(RuntimeError, 'budget exhausted'):
            Ledger(SimpleNamespace(db=self.db, job=job)).reserve('one more', 'elevenlabs', 'eleven_v4', 'narration', {}, .001)

    def test_sound_effects_and_music_follow_the_same_rules(self):
        effect = {'id': 'pop', 'prompt': f'pop {uuid.uuid4()}', 'duration': 1}
        tune = {'source': 'generate', 'prompt': f'calm {uuid.uuid4()}', 'model_id': 'music_v1'}
        with patch.object(pipeline.tl, 'resolve_cues', return_value=([], [])):
            self.clip(sfx=[effect], music=tune)
            self.stop(None, None, refused(401, QUOTA))
            self.resume()
            self.stop(requests.ReadTimeout())
            quote = self.quote()
            self.assertAlmostEqual(quote['estimated_usd'], .12 / 60)
            self.accept(quote).raise_for_status()
            self.stop(None, requests.ReadTimeout())
            quote = self.quote()
            self.assertIsNone(quote['estimated_usd'], 'the length of the music is not known yet')
            self.accept(quote).raise_for_status()
            self.finish()
        self.assertEqual(self.asked, [*self.lines, *[effect['prompt']] * 3, *[tune['prompt']] * 2])

    # ---------------------------------------------------------------- the same words in two clips
    def test_audio_that_another_clip_is_still_making_is_waited_for_and_reused(self):
        first, others = self.clip(), []
        def another_worker():
            others.append(self.clip(self.lines))
            self.waits()
            self.job = first
        self.outcomes = [another_worker]
        self.finish()
        self.job, = others
        self.finish()
        self.assertEqual(self.asked, self.lines)

    def waits(self):
        """This clip leaves the audio to another clip and comes back by itself."""
        row = self.work()
        self.assertEqual((row['status'], row['waiting']), ('GENERATING_AUDIO', True), row)
        self.assertRegex(self.detail()['tracking']['detail'], 'คลิปอื่น.*ลองใหม่เอง')

    def test_a_clip_that_claims_the_same_audio_a_moment_later_waits_too(self):
        first = self.clip()
        self.db.q("UPDATE jobs SET status='GENERATING_AUDIO',locked_by='another worker',locked_until=now()+interval '10 minutes' WHERE id=%s", (first,))
        self.clip(self.lines)
        look = creative_audio.current_request
        def then_the_other_claims_it(ctx, category, model, payload):
            request = look(ctx, category, model, payload)
            key = cache_key(category, model, request)
            self.db.q('INSERT INTO creative_cache(cache_key,category,result) VALUES(%s,%s,%s)', (key, category, Jsonb({'owner': first})))
            self.db.q("""INSERT INTO creative_calls(job_id,call_key,provider,model,category,request_hash,reserved_usd,status)
                         VALUES(%s,%s,'elevenlabs',%s,%s,%s,.1,'started')""", (first, key, model, category, digest(request)))
            return request
        with patch.object(creative_audio, 'current_request', then_the_other_claims_it):
            self.waits()
        self.assertEqual(self.asked, [])

    def test_a_request_of_a_stopped_worker_holds_another_clip_back_only_while_it_can_still_answer(self):
        first = self.clip()
        self.kill()
        self.db.q("UPDATE jobs SET status='CANCELLED' WHERE id=%s", (first,))
        self.clip(self.lines)
        self.waits()
        self.db.q("UPDATE creative_calls SET updated_at=now()-interval '12 minutes' WHERE job_id=%s", (first,))
        self.finish()
        self.assertEqual(self.asked.count(self.lines[0]), 2)

    def test_a_request_that_the_owner_replaced_never_holds_another_clip_back(self):
        first, others = self.clip(), []
        self.kill()
        self.stop()
        self.accept(self.quote()).raise_for_status()
        def while_the_first_clip_is_drawn(spec, path):
            if not others:
                others.append(self.clip(self.lines))
                self.finish()
                self.job = first
            self.movie(spec, path)
        self.renderer.side_effect = while_the_first_clip_is_drawn
        self.finish()
        self.assertEqual(self.asked, [self.lines[0], *self.lines])

    def test_audio_that_a_stopped_worker_did_not_share_is_reused(self):
        first = self.clip()
        self.finish()
        self.db.q("UPDATE jobs SET status='CANCELLED' WHERE id=%s", (first,))
        self.db.q("""UPDATE creative_cache k SET result=jsonb_build_object('owner',c.job_id) FROM creative_calls c
                     WHERE c.call_key=k.cache_key AND c.job_id=%s AND c.provider='elevenlabs'""", (first,))
        self.clip(self.lines)
        self.finish()
        self.assertEqual(self.asked, self.lines)

    def test_a_request_that_was_closed_by_hand_without_a_file_shares_nothing(self):
        first = self.clip()
        self.stop(requests.ReadTimeout())
        self.db.q("UPDATE creative_calls SET status='reconciled' WHERE job_id=%s AND provider='elevenlabs'", (first,))
        self.clip(self.lines)
        self.finish()

    def test_audio_that_another_clip_lost_is_made_once_and_shared(self):
        first = self.clip()
        self.stop(requests.ReadTimeout())
        second = self.clip(self.lines)
        self.finish()  # Its own approval covers its own narration.
        self.assertEqual(self.asked.count(self.lines[0]), 2)
        self.job = first
        self.accept(self.quote()).raise_for_status()
        self.finish()
        self.assertEqual(self.asked.count(self.lines[0]), 2)
        self.assertEqual([len(self.voice(job)) for job in (first, second)], [1, 2])

    # ---------------------------------------------------------------- everything else before drawing
    def test_a_clip_that_stopped_before_drawing_never_ends_in_an_inspection(self):
        self.clip()
        with patch.object(pipeline.tl, 'build_timeline', side_effect=ValueError('segment s1 not found in narration alignment')):
            self.stop()
        self.assertEqual(self.db.one('SELECT stage FROM jobs WHERE id=%s', (self.job,))['stage'], 'BUILDING_TIMELINE')
        refusal = self.post('inspect')
        self.assertEqual(refusal.status_code, 409)
        self.assertRegex(refusal.json()['error'], 'ก่อนขั้นวาด')
        self.assertEqual(self.detail()['tracking']['action'], 'retry')
        self.resume()
        self.finish()
        self.assertEqual(self.asked, self.lines)

    def test_a_new_version_continues_whatever_became_of_the_drawings_of_the_first_one(self):
        parent, lines, self.renderer.side_effect = self.clip(), self.lines, requests.Timeout()
        self.stop()
        lost_drawing = self.stop_renderer()
        self.approve(self.inspect())
        self.renderer.side_effect = self.movie
        self.finish()
        # That drawing request stays open for good, because the owner replaced it.
        self.assertEqual(self.db.one('SELECT status FROM creative_calls WHERE id=%s', (lost_drawing,))['status'], 'uncertain')
        def goes_on():
            self.assertEqual(self.detail()['tracking']['action'], 'retry')
            self.resume()
            self.finish()
        with self.subTest('its own voice request is refused'):
            self.version_of(parent)
            self.stop(refused(401, QUOTA))
            goes_on()
        with self.subTest('it keeps the narration, and the storage fails once'):
            self.version_of(parent, lines)
            with patch.object(pipeline.tl, 'build_timeline', side_effect=OSError('storage is away')):
                self.stop()
            goes_on()
        with self.subTest('the renderer was away before its first step'):
            self.version_of(parent, lines)
            with patch.object(main, 'preflight', side_effect=main.ExecutorTemporarilyUnavailable('renderer is away')):
                self.work()
                self.work()
                self.stop()
            goes_on()
        with self.subTest('it stops before its first drawing request'):
            self.version_of(parent, lines)
            with patch.object(main, 'stage_render', side_effect=OSError('storage is away')):
                self.stop()
            self.resume()
            self.finish()
        with self.subTest('the first version is being drawn again'):
            self.db.q('DELETE FROM lemo_replaced_calls WHERE call_id=%s', (lost_drawing,))
            self.version_of(parent)
            self.stop(refused(401, QUOTA))
            goes_on()

    def test_a_clip_that_an_earlier_server_left_stuck_can_continue(self):
        self.clip()
        self.stop(requests.ReadTimeout())
        # Until now a refusal was recorded like this too, and the only button led to an inspection without an end.
        self.db.q("""UPDATE jobs SET error='ยังยืนยันผลไม่ได้ ตรวจไฟล์และหลักฐาน executor · ตรวจไฟล์เสียงหรือ timeline เดิมไม่ได้',
            stage_results=stage_results||%s WHERE id=%s""", (Jsonb({
                'LEMO_RECOVERY': {'state': 'unknown', 'message': 'ยังยืนยันผลไม่ได้'},
                'LEMO_RECOVERY_INCIDENT': {'stage': 'GENERATING_AUDIO', 'error': '/v1/text-to-dialogue/with-timestamps -> HTTP 401: {"detail": "secret"}'}}), self.job))
        quote = self.quote()
        self.assertNotRegex(self.detail()['tracking']['detail'], 'secret|/v1/')
        self.accept(quote).raise_for_status()
        saved = self.detail()['stage_results']
        self.assertFalse({'LEMO_RECOVERY', 'LEMO_RECOVERY_INCIDENT', 'LEMO_REPAIR'} & set(saved), saved)
        self.finish()

    def test_a_lost_voice_request_does_not_stand_in_the_way_of_a_drawing_repair(self):
        parent = self.clip()
        self.stop(requests.ReadTimeout())
        self.version_of(parent)
        self.brain.side_effect = lambda url, **request: self.provider(url, **request) if 'elevenlabs' in url else lost()
        self.stop()
        report = self.inspect()
        self.assertEqual(report['state'], 'awaiting_approval', report)

    def test_only_a_stopped_clip_with_an_open_request_can_be_accepted(self):
        self.clip()
        self.stop(requests.ReadTimeout())
        quote = self.quote()
        self.db.q("UPDATE jobs SET locked_by='busy',locked_until=now()+interval '5 minutes' WHERE id=%s", (self.job,))
        self.assertEqual(self.accept(quote).status_code, 409)
        self.db.q("UPDATE jobs SET locked_by=NULL,locked_until=NULL,status='CANCELLED' WHERE id=%s", (self.job,))
        self.assertEqual(self.accept(quote).status_code, 409)
        self.assertEqual(self.post('approve-voice', revision=quote['revision']).status_code, 422)
        self.assertEqual(self.db.q('SELECT 1 FROM lemo_repair_approvals WHERE job_id=%s', (self.job,)), [])
