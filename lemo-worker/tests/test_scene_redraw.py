"""The owner asks for one scene again. Only that scene is drawn and paid for, and the brain sees what they saw.

Runs the real worker loop and the real owner API against a disposable database.
Only the providers' HTTP answers, the voice and the scene renderer are replaced."""
import json
import math
import os
import subprocess
import tempfile
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image
from psycopg.types.json import Jsonb

from test_scene_outcomes import CLAUDE, LemoJob, cut
from test_scene_providers import SOURCE, claude, stream
from test_scene_review import REVIEW
from lemo_worker import previous
from lemo_worker.typography import VERSION

NOTE = 'ป้ายชื่อบังหน้าแว่น ย้ายลงมาที่อก'


def picture(name, description='วาดฉาก'):
    """An answer whose code can be told apart from every other one."""
    return stream(*claude(json.dumps({'html': SOURCE.replace('window.READY=true', f'window.{name}=true;window.READY=true'),
                                      'description': description}, ensure_ascii=False)))


class Versions(LemoJob):
    """A finished clip, the owner's new versions of it, and the worker that makes them."""
    @classmethod
    def setUpClass(cls):
        cls.films = Path(cls.enterClassContext(tempfile.TemporaryDirectory()))

    def setUp(self):
        self.enterContext(patch.dict(os.environ, {'LEMO_SCENE_REVIEW': 'off'}))
        super().setUp()
        self.lengths = {'cover': 2.05, 'party': 2.45, 'ask': 1.95}

    def movie(self, spec, path):
        """What the sandbox returns: a real film of exactly this length."""
        folder = Path(path)
        folder.mkdir(parents=True, exist_ok=True)
        frames = math.ceil(spec['duration'] * 30)
        film = self.films / f'{frames}.mp4'
        if not film.exists():
            subprocess.run(['ffmpeg', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1080x1920:r=30', '-frames:v', str(frames),
                            '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', str(film)], check=True)
        (folder / 'video.mp4').write_bytes(film.read_bytes())
        for i in range(3):
            Image.new('RGB', (108, 192)).save(folder / f'preview-{i}.png')
        (folder / 'metadata.json').write_text(json.dumps({'width': 1080, 'height': 1920, 'fps': 30, 'frames': frames, 'render_seconds': 5}))

    def narrate(self, package):
        """Give the job a saved timeline in which every scene has its length."""
        starts, at = [], 0
        for line in package['script']:
            starts.append({'id': line['id'], 's': at, 'e': at + self.lengths[line['id']] - .2, 'phrases': []})
            at += self.lengths[line['id']]
        key = f'timeline-{uuid.uuid4()}.json'
        self.store.put_bytes(key, json.dumps({'end': at, 'timeline': starts}).encode())
        self.db.q('UPDATE jobs SET stage_results=stage_results||%s WHERE id=%s', (Jsonb({
            'GENERATING_AUDIO': {'narration_key': 'voice.mp3'}, 'BUILDING_TIMELINE': {'timeline_key': key}}), self.job))

    def clip(self, **more):
        """A finished three-scene clip, made by the real worker loop."""
        selection = {'selected': {'id': 'dataviz'}, 'plan': {'identity': {'palette': str(uuid.uuid4())}, 'scenes': [
            {'seg': seg, 'composition': 'ภาพกว้าง', 'transition': 'cut', 'sound': {'decision': 'silence', 'cues': []}} for seg in self.lengths]}}
        content = {'script': [{'id': seg, 'beat': 'info', 'text': 'บท ' + seg} for seg in self.lengths],
                   'storyboard': [{'seg': seg, 'visual': 'ภาพ ' + seg} for seg in self.lengths], 'voice': {'voice_id': 'thai', 'model_id': 'v4'}}
        allocations = {'coding': 1.2, 'compute': 1.2}
        job = self.start(CLAUDE, **{'visual_version': 2, 'typography_version': VERSION, 'selection': selection, 'scene_nonces': {},
                                    'allocations': allocations, 'max_usd': 3, **more})
        self.db.q('UPDATE jobs SET package=package||%s WHERE id=%s', (Jsonb(content), job))
        self.db.q('UPDATE creative_approvals SET allocations=%s,max_usd=3 WHERE job_id=%s', (Jsonb(allocations), job))
        self.db.q("UPDATE drafts SET status='submitted',storyboard='{}',draft=%s,creative=%s WHERE job_id=%s", (Jsonb(content), Jsonb({
            'engine': 'lemo', 'settings': {'engine': 'lemo', 'max_usd': 3, 'scene_brain': CLAUDE}, 'selection': selection}), job))
        self.narrate(content)
        self.brain.side_effect = [picture(seg.upper()) for seg in self.lengths]
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.idle()
        return job

    def idle(self):
        """Forget the finished clip's requests. From here on nobody may draw without being told to."""
        self.brain.reset_mock(side_effect=True)
        self.renderer.reset_mock()
        self.brain.side_effect = AssertionError('nobody asked for this drawing')

    def ask(self, seg, draft=None, **request):
        """The owner's button in the finished clip, or in a new version that is not approved yet. Returns the draft."""
        draft = draft or self.db.one('SELECT id FROM drafts WHERE job_id=%s', (self.job,))['id']
        answer = self.http.post(f"{self.base.replace('/jobs/', '/')}{draft}/regenerate-scene", json={'seg': seg, **request}, timeout=12)
        self.assertIn(answer.status_code, (200, 201), answer.text)
        return answer.json()['id']

    def version(self, draft, edit=None):
        """Approve that draft through the owner's page. `edit` first changes it the way the page's form does."""
        row = self.db.one('SELECT creative,draft FROM drafts WHERE id=%s', (draft,))
        if edit:
            edit({'creative': row['creative'], **row['draft']})
            self.db.q('UPDATE drafts SET creative=%s,draft=%s WHERE id=%s', (Jsonb(row['creative']), Jsonb(row['draft']), draft))
        page = f"{self.base.replace('/jobs/', '/')}{draft}/"
        quote = self.http.get(page + 'estimate', timeout=12).json()
        self.forecast = {scene['seg']: scene['state'] for scene in quote['scenes']}
        self.before = {seg: movie for seg, (_, _, movie) in previous.last_drawn(SimpleNamespace(db=self.db, pkg=row)).items() if movie}
        answer = self.http.post(page + 'approve', json={'revision': quote['revision'], 'quote_hash': quote['quote_hash'], 'confirm': True}, timeout=12)
        self.assertEqual(answer.status_code, 201, answer.text)
        self.job = answer.json()['id']
        self.addCleanup(self.db.q, "UPDATE jobs SET status='CANCELLED' WHERE id=%s", (self.job,))
        self.narrate(row['draft'])
        return self.job

    def unasked(self, seg='cover'):
        """A new version in which the owner took the request back again."""
        draft = self.ask(seg)
        self.ask(seg, draft, redraw=False)
        return draft

    def produce(self, *answers):
        """The worker draws exactly the scenes that the owner's quote announced."""
        self.brain.side_effect = list(answers)
        row = self.work()
        self.assertEqual(row['status'], 'READY_TO_POST', row['error'])
        self.assertEqual(self.brain.call_count, len(answers))
        kept = [seg for seg, item in self.scenes().items() if item['source_key'] == self.before.get(seg, {}).get('source_key')]
        self.assertEqual(kept, [seg for seg, state in self.forecast.items() if state == 'kept'])

    def scenes(self, job=None):
        saved = self.db.one('SELECT stage_results FROM jobs WHERE id=%s', (job or self.job,))['stage_results']
        return {item['seg']: item for item in saved['LEMO_RENDER']['scenes']}

    def rendered(self):
        """Which drawings went through the sandbox, by the name in their code."""
        return [next((name for name in ('COVER', 'PARTY', 'ASK', 'NEW', 'FIXED') if f'window.{name}=' in call.args[0]['html']), '?')
                for call in self.renderer.call_args_list]

    def asked(self, number=0):
        """Every part of one request after its main text: the words, or 'image'."""
        body = self.brain.call_args_list[number].kwargs['json']
        return [part.get('text', part['type']) for part in body['messages'][0]['content'][1:]]


class SceneRedraw(Versions):
    def test_only_the_scene_the_owner_asked_for_is_drawn_again(self):
        first = self.clip()
        before = self.scenes()
        job = self.version(self.ask('party', note=NOTE))
        self.assertEqual(self.forecast, {'cover': 'kept', 'party': 'requested', 'ask': 'kept'})
        self.produce(picture('NEW'))
        self.assertEqual(self.rendered(), ['NEW'])
        after = self.scenes()
        self.assertEqual(list(after), ['cover', 'party', 'ask'])
        for seg in ('cover', 'ask'):
            self.assertEqual((after[seg]['video_key'], after[seg]['source_key'], after[seg]['carried_from']),
                             (before[seg]['video_key'], before[seg]['source_key'], first))
        self.assertNotEqual(after['party']['video_key'], before['party']['video_key'])
        self.assertEqual(len(self.drawing(job)), 1)
        # The progress page of the new version shows the pictures of all three scenes.
        shown = self.http.get(self.base + job + '?view=tracking', timeout=12).json()
        self.assertEqual({asset['storage_key'] for asset in shown['assets'] if asset['kind'] == 'preview'},
                         {key for item in after.values() for key in item['previews']})
        kept = self.db.one("SELECT message FROM job_events WHERE job_id=%s AND message LIKE 'ใช้ภาพเดิม%%'", (job,))
        self.assertIn('2 ฉาก', kept['message'])
        self.assertIn('cover, ask', kept['message'])

    def test_the_brain_reads_the_note_and_sees_what_the_owner_saw(self):
        self.clip()
        self.assertEqual(self.scenes()['party']['metadata']['frames'], 74)
        self.version(self.ask('party', note=NOTE))
        self.produce(picture('NEW'))
        main, (request, *frames) = self.prompt(0), self.asked()
        self.assertIn('window.PARTY=true', main, 'the code of the version the owner watched')
        self.assertIn('window.COVER=true', main, 'the first scene shows how the characters are drawn')
        self.assertIn(f'«{NOTE}»', request)
        self.assertRegex(request, 'watched the previous version.*frames follow')
        self.assertIn('Make exactly this change', request)
        self.assertEqual(frames[1::2], ['image'] * 8)
        self.assertEqual((frames[0], frames[14]), ('Previous version at 0.0 s', 'Previous version at 2.4 s'))

    def test_without_a_note_the_brain_looks_for_the_problem_itself(self):
        self.clip()
        self.version(self.ask('party'))
        self.produce(picture('NEW'))
        request, *frames = self.asked()
        self.assertIn('did not say why', request)
        self.assertNotIn('«', request)
        self.assertEqual(len(frames), 16)

    def test_the_check_of_the_new_picture_knows_the_note(self):
        self.clip()
        job = self.version(self.ask('party', note=NOTE))
        # This version was approved with the check of every new picture.
        self.db.q("UPDATE jobs SET package=jsonb_set(package,'{creative,scene_review}',%s) WHERE id=%s", (Jsonb(REVIEW), job))
        self.db.q("UPDATE creative_approvals SET quote=quote||%s WHERE job_id=%s", (Jsonb({'scene_review': REVIEW}), job))
        self.produce(picture('NEW'), stream(*claude(json.dumps({'html': '', 'description': 'แก้ตามที่ขอแล้ว'}, ensure_ascii=False))))
        parts = self.asked(1)
        self.assertIn(f'«{NOTE}»', parts[0])
        check = next(part for part in parts if 'CHECK YOUR OWN PICTURE' in part)
        self.assertIn('8. The change the clip owner asked for is missing', check)
        self.assertEqual(parts.count('image'), 16, 'the previous version, then the new one')

    def test_a_new_first_scene_leaves_the_others_alone(self):
        self.clip()
        self.version(self.ask('cover', note=NOTE))
        self.produce(picture('NEW'))
        self.assertEqual(self.rendered(), ['NEW'])
        self.assertIn('"canonical_source": null', self.prompt(0))
        self.assertEqual(list(self.scenes()), ['cover', 'party', 'ask'])

    def test_one_new_version_collects_several_requests(self):
        self.clip()
        draft = self.ask('party', note=NOTE)
        self.assertEqual(self.ask('ask', draft, note='สีจืดไป'), draft)
        self.version(draft)
        self.produce(picture('NEW'), picture('FIXED'))
        self.assertEqual(['«' + NOTE + '»' in self.asked(0)[0], '«สีจืดไป»' in self.asked(1)[0]], [True, True])

    def test_an_edit_draws_only_its_own_scene(self):
        self.clip()

        def composition(package):
            package['creative']['selection']['plan']['scenes'][2]['composition'] = 'ภาพใกล้มือที่ถือป้าย'
        self.version(self.unasked(), composition)
        self.assertEqual(self.forecast, {'cover': 'kept', 'party': 'kept', 'ask': 'edited'})
        self.produce(picture('NEW'))
        self.assertEqual(self.rendered(), ['NEW'])
        self.assertIn('ภาพใกล้มือที่ถือป้าย', self.prompt(0))
        self.assertIn('window.ASK=true', self.prompt(0), 'it starts from the picture in the clip')
        request, *frames = self.asked()
        self.assertIn('has since changed the direction or the narration', request)
        self.assertEqual(frames.count('image'), 8)

    def test_a_longer_line_draws_its_scene_and_only_renders_its_neighbour_again(self):
        self.clip(typography_version='all-text-kanit-v2')
        before = self.scenes()
        self.lengths.update(cover=2.15, party=3.05)

        def line(package):
            package['script'][1]['text'] = 'บทของฉากนี้ยาวขึ้น'
        self.version(self.unasked(), line)
        self.produce(picture('NEW'))
        self.assertEqual(self.rendered(), ['COVER', 'NEW'])
        after = self.scenes()
        self.assertEqual(after['cover']['metadata']['frames'], 65)
        self.assertEqual({seg: item['typography_version'] for seg, item in after.items()},
                         {'cover': 'all-text-kanit-v2', 'party': VERSION, 'ask': 'all-text-kanit-v2'})
        self.assertEqual(after['ask']['video_key'], before['ask']['video_key'])

    def test_sound_and_another_brain_change_no_picture(self):
        self.clip()

        def change(package):
            package['creative']['settings']['scene_brain'] = {**CLAUDE, 'reasoning': 'max'}
            for scene in package['creative']['selection']['plan']['scenes']:
                scene.update(transition='dissolve', sound={'decision': 'ambience', 'cues': [{'id': 'wind'}]})
        self.version(self.unasked(), change)
        self.produce()
        self.renderer.assert_not_called()

    def test_what_every_picture_depends_on_draws_all_of_them(self):
        self.clip()
        first = self.job

        def voice(package):
            package['voice']['model_id'] = 'v5'
            self.lengths = {seg: length + .2 for seg, length in self.lengths.items()}  # It speaks at another pace.
        for change in (voice, lambda package: package['creative']['selection']['plan']['identity'].update(palette='แดง'),
                       lambda package: package['creative']['selection']['selected'].update(id='rubber-hose')):
            self.job = first
            self.version(self.unasked(), change)
            self.assertEqual(set(self.forecast.values()), {'edited'})
            self.idle()
            self.produce(picture('NEW'), picture('NEW'), picture('NEW'))

    def test_a_new_match_cut_is_drawn_on_both_sides_of_it(self):
        self.clip()

        def match(package):
            package['creative']['selection']['plan']['scenes'][0]['transition'] = 'match cut'
        self.version(self.unasked(), match)
        self.produce(picture('NEW'), picture('NEW'))
        self.assertIn('carried_from', self.scenes()['ask'])

    def test_a_second_new_version_builds_on_the_first(self):
        self.clip()
        middle = self.version(self.ask('party', note=NOTE))
        self.produce(picture('NEW'))
        before = self.scenes()
        self.idle()
        self.version(self.ask('ask'))
        self.assertEqual(self.forecast, {'cover': 'kept', 'party': 'kept', 'ask': 'requested'})
        self.produce(picture('FIXED'))
        after = self.scenes()
        self.assertEqual([after[seg]['video_key'] for seg in ('cover', 'party')], [before[seg]['video_key'] for seg in ('cover', 'party')])
        self.assertEqual({after[seg]['carried_from'] for seg in ('cover', 'party')}, {middle})

    def test_a_version_that_stopped_before_its_first_picture_loses_nothing(self):
        first = self.clip()
        self.version(self.ask('party', note=NOTE))
        self.db.q("UPDATE jobs SET status='FAILED',error='no voice' WHERE id=%s", (self.job,))
        self.version(self.ask('ask'))
        self.assertEqual(self.forecast, {'cover': 'kept', 'party': 'requested', 'ask': 'requested'})
        self.produce(picture('NEW'), picture('FIXED'))
        self.assertIn(f'«{NOTE}»', self.asked(0)[0])
        self.assertEqual(self.scenes()['cover']['carried_from'], first)

    def test_code_that_a_stopped_version_paid_for_is_not_paid_for_again(self):
        self.clip()

        def composition(package):
            package['creative']['selection']['plan']['scenes'][1]['composition'] = 'มุมสูง'

        def cancelled_while_drawing(*_, **__):
            self.db.q("UPDATE jobs SET status='CANCELLED' WHERE id=%s", (self.job,))
            return picture('NEW')

        self.version(self.unasked(), composition)
        self.brain.side_effect = cancelled_while_drawing
        self.work()
        self.assertEqual((self.brain.call_count, sorted(self.scenes())), (1, ['ask', 'cover']))
        self.idle()
        self.version(self.ask('ask'))
        self.assertEqual(self.forecast, {'cover': 'kept', 'party': 'unfinished', 'ask': 'requested'})
        self.produce(picture('FIXED'))
        self.assertEqual(self.rendered(), ['NEW', 'FIXED'])

    def stopped_early(self):
        """A second version that was cancelled while it drew its first scene. Its untouched second scene still waited for a render,
        because the narration made it longer, so only the third one was taken over. Returns the first version."""
        first = self.clip()

        def cancelled_while_drawing(*_, **__):
            self.db.q("UPDATE jobs SET status='CANCELLED' WHERE id=%s", (self.job,))
            return picture('NEW')

        self.lengths['party'] = 2.65
        self.version(self.ask('cover', note=NOTE))
        self.assertEqual(self.forecast, {'cover': 'requested', 'party': 'kept', 'ask': 'kept'})
        self.brain.side_effect = cancelled_while_drawing
        self.work()
        self.assertEqual((self.brain.call_count, list(self.scenes())), (1, ['ask']))
        self.idle()
        return first

    def test_a_scene_that_a_stopped_version_had_not_reached_keeps_its_picture(self):
        first = self.stopped_early()
        source = self.scenes(first)['party']['source_key']
        self.version(self.ask('ask', note=NOTE))
        self.assertEqual(self.forecast, {'cover': 'unfinished', 'party': 'kept', 'ask': 'requested'})
        self.produce(picture('FIXED'))
        self.assertEqual(self.rendered(), ['NEW', 'PARTY', 'FIXED'])
        self.assertEqual(self.scenes()['party']['source_key'], source)

    def test_a_scene_that_a_stopped_version_had_not_reached_is_redrawn_from_its_picture(self):
        self.stopped_early()
        self.version(self.ask('party', note=NOTE))
        self.assertEqual(self.forecast, {'cover': 'unfinished', 'party': 'requested', 'ask': 'kept'})
        self.produce(picture('FIXED'))
        self.assertIn('window.PARTY=true', self.prompt(0), 'it starts from the picture in the clip')
        words = self.asked()
        self.assertIn(f'«{NOTE}»', words[0])
        self.assertEqual(words.count('image'), 8)

    def stopped_in_the_release_before(self):
        """Two versions as the release before this one leaves them. The second drew `ask` again. The third was asked for `party` and stopped
        there. That server repeated the answered request for `ask`, and that worker took no picture over. Returns what the owner sees."""
        self.clip()
        self.version(self.ask('ask'))
        answered = self.db.one('SELECT package FROM jobs WHERE id=%s', (self.job,))['package']['creative']['scene_repairs']
        self.produce(picture('NEW'))
        seen = self.scenes()
        self.idle()
        self.version(self.ask('party'))
        self.brain.side_effect = [cut(), cut()]
        self.assertEqual(self.work()['status'], 'FAILED')
        self.db.q("""UPDATE jobs SET package=jsonb_set(package,'{creative,scene_repairs}',package#>'{creative,scene_repairs}'||%s),
                     stage_results=jsonb_set(stage_results,'{LEMO_RENDER,scenes}',%s) WHERE id=%s""",
                  (Jsonb(answered), Jsonb([self.scenes()['cover']]), self.job))
        self.idle()
        return seen

    def test_a_request_that_was_answered_before_a_stopped_version_repeated_it_keeps_its_picture(self):
        seen = self.stopped_in_the_release_before()

        def another_line(package):
            package['script'][0]['text'] = 'บทใหม่'

        self.version(self.ask('party', note=NOTE), another_line)
        self.assertEqual(self.forecast, {'cover': 'edited', 'party': 'requested', 'ask': 'kept'})
        self.produce(picture('MORE'), picture('FIXED'))
        self.assertEqual(self.scenes()['ask']['source_key'], seen['ask']['source_key'])

    def test_a_request_that_was_answered_before_a_stopped_version_repeated_it_starts_from_that_picture(self):
        self.stopped_in_the_release_before()
        self.version(self.ask('ask', note=NOTE))
        self.assertEqual(self.forecast, {'cover': 'kept', 'party': 'unfinished', 'ask': 'requested'})
        self.produce(picture('MORE'), picture('FIXED'))
        self.assertIn('window.NEW=true', self.prompt(1))
        self.assertEqual(self.asked(1).count('image'), 8)

    def test_asking_again_after_a_stop_still_shows_what_the_owner_saw(self):
        self.clip()
        self.version(self.ask('party', note=NOTE))
        self.brain.side_effect = [cut(), cut()]
        self.assertEqual(self.work()['status'], 'FAILED')
        self.idle()
        self.version(self.ask('party'))
        self.produce(picture('NEW'))
        words = self.asked(0)
        self.assertIn(f'«{NOTE}»', words[0])
        self.assertIn('image', words)
        self.assertIn('window.PARTY=true', self.prompt(0))

    def test_a_storage_outage_never_draws_a_kept_scene_again(self):
        self.clip()
        files = [self.scenes()['ask'][key] for key in ('video_key', 'source_key')]
        self.version(self.ask('cover'))
        exists, size = self.store.exists, self.store.inspect_size

        def fails(key):
            if key in files:
                raise OSError('storage unavailable')
            return size(key)

        self.brain.side_effect = [picture('NEW'), picture('FIXED')]
        # What the real bucket does: `exists` says no to every error.
        with patch.object(self.store, 'exists', side_effect=lambda key: key not in files and exists(key)), \
                patch.object(self.store, 'inspect_size', side_effect=fails):
            row = self.work()
        self.assertEqual((row['status'], self.brain.call_count), ('FAILED', 0))
        self.assertIn('storage unavailable', row['error'])

    def test_scenes_the_earlier_version_never_finished_are_drawn(self):
        self.clip()
        self.db.q("UPDATE jobs SET status='FAILED',error='Scene party failed: fixture',stage_results=stage_results||%s WHERE id=%s",
                  (Jsonb({'LEMO_RENDER': {'scenes': [self.scenes()['cover']]}}), self.job))
        self.version(self.ask('party'))
        self.assertEqual(self.forecast, {'cover': 'kept', 'party': 'requested', 'ask': 'unfinished'})
        self.brain.side_effect = [picture('NEW')]
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.assertEqual(self.brain.call_count, 1, 'the answer for the third scene was already paid for')
        self.assertIn('Scene party failed: fixture', self.prompt(0))
        self.assertEqual([seg for seg, item in self.scenes().items() if 'carried_from' in item], ['cover'])

    def test_a_clip_whose_text_was_being_repaired_gives_the_newest_picture_of_each_scene(self):
        self.clip(typography_version='all-text-kanit-v2')
        old = self.scenes()
        fresh = {**old['cover'], 'typography_version': VERSION, 'video_key': 'retyped.mp4'}
        self.store.put_bytes('retyped.mp4', Path(self.store._p(old['cover']['video_key'])).read_bytes())
        self.db.q('UPDATE jobs SET stage_results=stage_results||%s WHERE id=%s', (Jsonb({
            'LEMO_RENDER': {'scenes': [fresh]}, 'TYPOGRAPHY_REPAIR': {'version': VERSION, 'previous': {'LEMO_RENDER': {'scenes': list(old.values())}}}}), self.job))
        self.version(self.ask('party'))
        self.produce(picture('NEW'))
        after = self.scenes()
        self.assertEqual((after['cover']['video_key'], after['cover']['typography_version']), ('retyped.mp4', VERSION))
        self.assertEqual((after['ask']['video_key'], after['ask']['typography_version']), (old['ask']['video_key'], 'all-text-kanit-v2'))

    def test_a_failed_redraw_is_repaired_without_touching_the_kept_scenes(self):
        self.clip()
        self.version(self.ask('party', note=NOTE))
        self.brain.side_effect = [cut(), cut()]
        self.assertEqual(self.work()['status'], 'FAILED')
        report = self.inspect()
        self.assertEqual((report['quote']['write'], report['quote']['reused']), (['party'], ['cover', 'ask']))
        self.approve(report)
        self.brain.side_effect = [picture('NEW')]
        self.assertEqual(self.work()['status'], 'READY_TO_POST')
        self.assertIn(f'«{NOTE}»', self.asked(2)[0], 'the paid repair still knows what the owner wanted')
        self.assertEqual(self.rendered(), ['NEW'])

    def test_a_cancelled_redraw_can_be_checked_and_finished(self):
        self.clip()
        self.version(self.ask('party'))
        self.post('cancel').raise_for_status()
        report = self.inspect()
        self.assertEqual((report['quote']['write'], report['quote']['reused'], report['recovered_scenes']), (['party'], ['cover', 'ask'], []))
        self.approve(report)
        self.produce(picture('NEW'))
        self.assertEqual(self.rendered(), ['NEW'])

    def test_a_lost_picture_stops_the_job_with_its_reason(self):
        self.clip()
        Path(self.store._p(self.scenes()['ask']['video_key'])).unlink()
        self.version(self.ask('party'))
        self.brain.side_effect = [picture('NEW')]
        row = self.work()
        self.assertEqual(row['status'], 'FAILED')
        self.assertIn('Cached artifact missing', row['error'])
