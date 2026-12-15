"""Lemo Hybrid checks. All footage is synthetic and the storage backend is local."""
from copy import deepcopy
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT/'worker'), str(ROOT/'lemo-worker')]
from lemo_worker import hf_lemo, render, subtitles
from motion_worker import config, hyperframes as hf, pipeline
from motion_worker.creative_ledger import AmbiguousCall, Ledger, LEMO_HYBRID_COMPOSE
from motion_worker.db import ClaimLost, DB
from motion_worker.storage import LocalStorage, sha256_file

PLAN = {'feature': 'lemo', 'version': hf.VERSION, 'renderer': 'hybrid',
        'segments': ['meet'], 'effect': 'focus', 'reason': 'เน้นช่วงพบกัน'}


def package():
    ids = ['hook', 'meet']
    return {'creative': {'engine': 'lemo', 'revision': 'fixture', 'visual_version': 2,
                         'settings': {'hf_mode': 'hybrid', 'hyperframes': deepcopy(PLAN)},
                         'selection': {'plan': {'identity': {}, 'scenes': [{'seg': s} for s in ids]}},
                         'scene_brain': {'provider': 'gemini', 'model': 'fixture', 'reasoning': 'high'},
                         'allocations': {'compute': .4}},
            'script': [{'id': s, 'text': 'ภาพทดสอบ'} for s in ids]}


def quote():
    return {'hyperframes': deepcopy(PLAN), 'hf_cost': {'estimate_usd': .01, 'reason': ''}}


def fake_clip(path, color):
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
                    f'color={color}:s=1080x1920:r=30', '-frames:v', '3', '-an',
                    '-pix_fmt', 'yuv420p', '-threads', '1', '-c:v', 'libx264', str(path)],
                   check=True, timeout=30)


class LemoHybridTests(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(config, 'WORKDIR', folder+'/scratch'))
        self.enterContext(patch.dict(os.environ, HF_LEMO_ENABLED='true'))
        self.enterContext(patch.object(hf, '_plate', return_value='fixture'))
        self.enterContext(patch('requests.post', side_effect=AssertionError('no paid POST')))
        stages = {'GENERATING_AUDIO': {'narration_key': 'approved.mp3', 'sfx': {}},
                  'BUILDING_TIMELINE': {'timeline_key': 'timeline.json'}}
        job = {'id': 'offline', 'kind': 'lemo', 'episode_id': None,
               'package': package(), 'stage_results': stages}
        store = LocalStorage(folder+'/store')
        self.ctx = pipeline.Ctx(Mock(), store, job)
        self.ctx.db.one.return_value = {'revision': 'fixture', 'quote': quote()}
        self.ctx.db.save_stage.side_effect = lambda job, stage, value: stages.update({stage: value})
        self.timing = {'timeline': [{'s': 0, 'phrases': []}, {'s': .1, 'phrases': []}], 'end': .2}
        store.put_bytes('timeline.json', json.dumps(self.timing).encode())
        saved = []
        for i, scene, _, identity in render.scene_specs(self.ctx, self.timing):
            key = f'paid/{i}.mp4'
            store.put_bytes(key, ('frame-'+str(i)).encode())
            saved.append(dict(seg=scene['seg'], identity=identity, video_key=key))
        stages['LEMO_RENDER'] = {'scenes': saved}
        self.parts = [store._p(item['video_key']) for item in saved]
        self.ctx.db.q.return_value = [{'storage_key': f'paid/{i}.mp4', 'sha256': sha256_file(part)}
                                      for i, part in enumerate(self.parts)]

    def test_legacy_has_identical_keys_and_skips_new_dependencies(self):
        self.ctx.pkg['creative']['settings'].clear()
        current = [s[3] for s in render.scene_specs(self.ctx, self.timing)]
        self.assertEqual(current, [row['identity'] for row in self.ctx.r['LEMO_RENDER']['scenes']])
        with patch.object(render, 'Ledger') as ledger, patch.object(hf, 'apply') as apply:
            render.stage_render(self.ctx)
            args = ledger.return_value.execute.call_args.args
            self.assertEqual(args[0], 'lemo-composition-'+subtitles.VERSION)
            self.assertEqual(args[4], {'scenes': current, 'timeline': self.timing, 'captions': subtitles.VERSION})
            apply.assert_not_called()
            self.ctx.db.one.assert_not_called()

    def test_off_expired_wrong_segment_or_missing_font_stops_before_generation(self):
        with patch.dict(os.environ, HF_LEMO_ENABLED='false'), self.assertRaises(ValueError):
            render.preflight(self.ctx)
        with patch.object(subtitles, 'FONT', Path('/nonexistent/font.ttf')), self.assertRaises(OSError):
            render.preflight(self.ctx)
        signed = self.ctx.db.one.return_value
        signed['revision'] = 'stale'
        with self.assertRaises(ValueError):
            render.preflight(self.ctx)
        signed['revision'] = 'fixture'
        plan = self.ctx.pkg['creative']['settings']['hyperframes']
        plan['segments'] = ['unknown']
        with self.assertRaises(ValueError):
            render.preflight(self.ctx)
        signed['quote']['hyperframes'] = plan
        with self.assertRaisesRegex(ValueError, 'สตอรีบอร์ด'):
            render.preflight(self.ctx)

    def test_only_approved_pixels_cross_boundary_and_survive_restart(self):
        paid = Mock(side_effect=AssertionError('reuse paid source'))
        before = deepcopy(self.ctx.r)
        def apply(source, target, plan, **_):
            self.assertEqual(Path(source).read_bytes(), b'frame-1')
            self.assertEqual(plan, PLAN)
            Path(target).write_bytes(b'hybrid')
            return target

        def compose(ctx, timing, parts):
            self.assertEqual([Path(p).read_bytes() for p in parts], [b'frame-0', b'hybrid'])
            return {'silent_key': 'silent.mp4', 'final_key': 'final.mp4', 'usage': {}}

        with patch.object(hf, 'apply', side_effect=apply) as adapter, \
             patch.object(hf_lemo, 'check_clip', return_value=3), \
             patch.object(render, 'compose_video', side_effect=compose), \
             patch.object(render, 'Ledger') as ledger:
            ledger.return_value.execute.side_effect = lambda *a: a[-1](None)
            result = render.stage_render(self.ctx, render=paid, code=paid)
            self.assertEqual(result['hyperframes'], PLAN)
            request = ledger.return_value.execute.call_args.args
            self.assertEqual(request[0], LEMO_HYBRID_COMPOSE)
            self.assertEqual(request[4]['audio'], before['GENERATING_AUDIO'])
            self.assertEqual(request[4]['hyperframes'], PLAN)
            self.assertEqual(request[5], .2)
            self.assertEqual({k: self.ctx.r[k] for k in before}, before)
            shutil.rmtree(self.ctx.dir)
            render.stage_render(self.ctx, render=paid, code=paid)
            self.ctx.r['CAPTION_REPAIR'] = {'version': subtitles.VERSION}
            render.stage_recompose(self.ctx)
            adapter.assert_called_once()
            paid.assert_not_called()
            restored = self.ctx.r[hf_lemo.STAGE]['scenes']['meet']
            self.ctx.store.put_bytes(restored['video_key'], b'corrupt')
            with self.assertRaisesRegex(ValueError, 'meet'):
                render.stage_recompose(self.ctx)
            adapter.assert_called_once()

    def test_invalid_join_or_overflowing_caption_precedes_any_new_scene_call(self):
        self.ctx.r['LEMO_RENDER']['scenes'].clear()
        paid = Mock(side_effect=AssertionError('should fail during preflight'))
        for last, end in [(.01,.2), (.1,42)]:
            timing = {'timeline': [{'s': 0}, {'s': last}], 'end': end}
            with patch.object(render.pipeline, 'load_timeline', return_value=timing), self.assertRaises(ValueError):
                render.stage_render(self.ctx, render=paid, code=paid)
        self.timing['timeline'][0]['phrases'] = [{'s': 0, 'e': .1, 'words': [{'w': 'ทดสอบ' * 32}]}]
        with patch.object(render.pipeline, 'load_timeline', return_value=self.timing), self.assertRaisesRegex(ValueError, 'Caption token'):
            render.stage_render(self.ctx, render=paid, code=paid)
        paid.assert_not_called()

    def test_swapped_source_cannot_enter_a_new_reservation(self):
        self.ctx.store.put_bytes('paid/1.mp4', b'swapped')
        with patch.object(render, 'Ledger') as ledger, self.assertRaisesRegex(ValueError, 'SHA-256.*meet'):
            render.stage_render(self.ctx)
        ledger.assert_not_called()
        # Older fixtures have no asset digest but still bind the actual bytes.
        self.ctx.db.q.return_value = []
        self.assertEqual(hf_lemo.source_hashes(self.ctx, self.parts),
                         [sha256_file(part) for part in self.parts])

    def test_caption_only_checks_originals_including_unselected_shots(self):
        self.ctx.r['CAPTION_REPAIR'] = {'version': subtitles.VERSION}
        self.ctx.store.put_bytes('paid/0.mp4', b'wrong-hook')
        with patch.object(hf, 'apply') as adapter, self.assertRaisesRegex(ValueError, 'SHA-256.*hook'):
            render.stage_recompose(self.ctx)
        adapter.assert_not_called()

    def test_partial_hybrid_retry_only_processes_remaining_clip(self):
        plan = dict(PLAN, segments=['hook','meet'])
        calls = []
        def compose(source, target, *_args, **_kwargs):
            calls.append(Path(source).read_bytes())
            if len(calls) == 2:
                raise OSError('out of scratch space')
            shutil.copyfile(source, target)
            return target
        with patch.object(hf_lemo, 'check_clip', return_value=3), patch.object(hf, 'apply', side_effect=compose):
            with self.assertRaisesRegex(ValueError, 'meet'):
                hf_lemo.enhance(self.ctx, self.timing, self.parts, plan)
            self.assertEqual(list(self.ctx.r[hf_lemo.STAGE]['scenes']), ['hook'])
            hf_lemo.enhance(self.ctx, self.timing, self.parts, plan)
            self.assertEqual(calls, [b'frame-0', b'frame-1', b'frame-1'])

    def test_text_repair_never_triggers_new_unauthorised_effect_or_executor(self):
        self.ctx.r['CAPTION_REPAIR'] = {'version': subtitles.VERSION}
        with patch.object(hf_lemo, 'check_clip', return_value=3), patch.object(hf, 'apply') as adapter:
            with self.assertRaisesRegex(ValueError, 'meet'):
                render.stage_recompose(self.ctx)
            adapter.assert_not_called()
        self.ctx.r['TYPOGRAPHY_REPAIR'] = {'version': 'unsupported'}
        with self.assertRaisesRegex(ValueError, 'อนุมัติ'):
            render.stage_retype(self.ctx)

    def test_black_frames_wrong_length_symlink_and_missing_file(self):
        red, black = Path(self.ctx.path('red.mp4')), Path(self.ctx.path('black.mp4'))
        fake_clip(red, 'red')
        fake_clip(black, 'black')
        self.assertEqual(hf_lemo.check_clip(red, 3), 3)
        self.assertEqual(hf_lemo.check_clip(red, 2), 3)
        with self.assertRaisesRegex(ValueError, 'ภาพดำ'):
            hf_lemo.check_clip(black, 3)
        with self.assertRaises(ValueError):
            hf_lemo.check_clip(red, 1)
        link = red.with_name('other.mp4')
        with self.assertRaises(ValueError):
            hf_lemo.check_clip(link, 3)
        link.symlink_to(red)
        with self.assertRaises(ValueError):
            hf_lemo.check_clip(link, 3)


@unittest.skipUnless(os.getenv('LEMO_TEST_DATABASE_URL'), 'isolated PostgreSQL database required')
class LemoHybridLeaseTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import psycopg
        config.DATABASE_URL = os.environ['LEMO_TEST_DATABASE_URL']
        with psycopg.connect(config.DATABASE_URL, autocommit=True) as c:
            if c.execute('SELECT current_database()').fetchone()[0] != 'lemo_test':
                raise RuntimeError('Refusing a non-test database')
            for path in sorted((ROOT/'api/migrations').glob('*.sql')):
                if (not c.execute("SELECT to_regclass('schema_migrations')").fetchone()[0] or
                        not c.execute('SELECT 1 FROM schema_migrations WHERE name=%s', (path.name,)).fetchone()):
                    c.execute(path.read_text())
                    c.execute('INSERT INTO schema_migrations(name) VALUES(%s)', (path.name,))

    def setUp(self):
        from psycopg.types.json import Jsonb
        self.db = DB()
        self.addCleanup(self.db.conn.close)
        draft = self.db.one("INSERT INTO drafts(topic) VALUES('fixture') RETURNING id")
        self.job = self.db.one("""INSERT INTO jobs(kind,status,package,locked_by,locked_until,stage_results)
            VALUES('lemo','RENDERING',%s,'worker',now()+interval '10 minutes',%s) RETURNING *""",
            (Jsonb(package()), Jsonb({'LEMO_ACTIVITY': {'claimed_at': 'lease-a'}})))
        self.db.q("""INSERT INTO creative_approvals(draft_id,revision,quote,allocations,max_usd,job_id)
            VALUES(%s,'fixture',%s,%s,1,%s)""", (draft['id'], Jsonb(quote()), Jsonb({'compute': .4}), self.job['id']))
        self.ledger = Ledger(pipeline.Ctx(self.db, None, self.job))
        self.args = (LEMO_HYBRID_COMPOSE, 'infrastructure', 'ffmpeg', 'compute', {'hyperframes': PLAN}, .2)

    def test_failed_local_composition_reclaims_one_reservation(self):
        with self.assertRaises(OSError):
            self.ledger.execute(*self.args, Mock(side_effect=OSError('crash')))
        with self.assertRaises(AmbiguousCall):
            self.ledger.reserve(*self.args[:-1], .25)
        result = {'asset_keys': ['hybrid.mp4']}
        self.assertEqual(self.ledger.execute(*self.args, lambda _: result), result)
        self.assertEqual(self.ledger.execute(*self.args, Mock(side_effect=AssertionError())), result)
        rows = self.db.q('SELECT status,reserved_usd FROM creative_calls WHERE job_id=%s', (self.job['id'],))
        self.assertEqual([(r['status'], float(r['reserved_usd'])) for r in rows], [('complete', .2)])

    def test_hard_stop_reclaim_excludes_same_lease_and_late_writer(self):
        def reclaim(_):
            with self.assertRaises(AmbiguousCall):
                self.ledger.reserve(*self.args)
            job = self.db.one("""UPDATE jobs SET stage_results=jsonb_set(stage_results,
                '{LEMO_ACTIVITY,claimed_at}','"lease-b"') WHERE id=%s RETURNING *""", (self.job['id'],))
            other = Ledger(pipeline.Ctx(self.db, None, job))
            other.execute(*self.args, lambda _: {'final_key': 'new.mp4'})
            return {'final_key': 'stale.mp4'}
        with self.assertRaises(ClaimLost):
            self.ledger.execute(*self.args, reclaim)
        row = self.db.one('SELECT status,result FROM creative_calls WHERE job_id=%s', (self.job['id'],))
        self.assertEqual(row, {'status': 'complete', 'result': {'final_key': 'new.mp4'}})

    def test_price_plan_and_external_ambiguity(self):
        with self.assertRaisesRegex(RuntimeError, 'approval'):
            self.ledger.reserve(*self.args[:-1], .005)
        with self.assertRaisesRegex(RuntimeError, 'approval'):
            self.ledger.reserve(*self.args[:-2], {'hyperframes': dict(PLAN, effect='data')}, .2)
        args = ('executor', 'executor', 'canvas2d', 'compute', {'identity': 'fixture'}, .1)
        with self.assertRaises(TimeoutError):
            self.ledger.execute(*args, Mock(side_effect=TimeoutError()))
        with self.assertRaises(AmbiguousCall):
            self.ledger.reserve(*args)

    def test_cancelled_post_pass_is_inspected_then_reuses_exact_hold_after_reapproval(self):
        from psycopg.types.json import Jsonb
        from lemo_worker import recovery
        root = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(config, 'WORKDIR', root+'/work'))
        self.enterContext(patch.dict(os.environ, HF_LEMO_ENABLED='true'))
        self.enterContext(patch.object(hf, '_plate', return_value='fixture'))
        self.enterContext(patch('requests.post', side_effect=AssertionError('no POST')))
        store = LocalStorage(root+'/store')
        ctx = pipeline.Ctx(self.db, store, self.job)
        base = Path(root)/'source.mp4'
        other = Path(root)/'other.mp4'
        fake_clip(base, 'blue')
        fake_clip(other, 'red')
        audio = subprocess.check_output(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
                                         'sine=frequency=240:duration=0.2', '-f', 'mp3', '-'])
        store.put_bytes('voice.mp3', audio)
        timing = {'timeline': [{'s': 0}, {'s': .1}], 'end': .2}
        store.put_bytes('timeline.json', json.dumps(timing).encode())
        scenes = []
        for i, scene, _, identity in render.scene_specs(ctx, timing):
            key = f'paid/{i}.mp4'
            store.put_file(key, str(base))
            scenes.append(dict(seg=scene['seg'], identity=identity, video_key=key))
        self.db.save_stage(self.job, 'GENERATING_AUDIO', {'narration_key': 'voice.mp3'})
        self.db.save_stage(self.job, 'BUILDING_TIMELINE', {'timeline_key': 'timeline.json'})
        self.db.save_stage(self.job, 'LEMO_RENDER', {'scenes': scenes})
        payload = hf_lemo.composition_request(ctx, timing, [base, base], PLAN)
        args = (*self.args[:-2], payload, .2)
        pending = Ledger(ctx).reserve(*args)
        ctx.r.update(LEMO_ACTIVITY={'claimed_at': 'inspection'},
                     LEMO_RECOVERY={'state': 'inspect', 'cancellation_id': 'cancelled'})
        def claim(status):
            job = self.db.one("UPDATE jobs SET status=%s,stage_results=%s WHERE id=%s RETURNING *",
                              (status, Jsonb(ctx.r), self.job['id']))
            return pipeline.Ctx(self.db, store, job)
        ctx = claim('CANCELLED')
        with self.assertRaisesRegex(RuntimeError, 'cancelled'):
            Ledger(ctx).reserve(*args)
        store.put_file('paid/1.mp4', str(other))
        self.assertEqual(recovery.inspect_job(ctx)['state'], 'unknown')
        store.put_file('paid/1.mp4', str(base))
        with self.db.conn.transaction(force_rollback=True):
            self.db.q("""INSERT INTO creative_calls(job_id,call_key,provider,model,category,
                request_hash,reserved_usd,status) VALUES(%s,'paid','elevenlabs','tts','narration','voice',.1,'uncertain')""",
                (self.job['id'],))
            self.assertEqual(recovery.inspect_job(ctx)['state'], 'unknown')
        report = recovery.inspect_job(ctx)
        self.assertEqual(report['state'], 'awaiting_approval')
        self.assertEqual(report['quote']['local_composition']['call_id'], str(pending['id']))
        self.assertEqual(report['quote']['reused'], ['hook','meet'])
        self.assertEqual(self.db.one('SELECT status FROM jobs WHERE id=%s', (self.job['id'],))['status'], 'CANCELLED')
        approval = self.db.one('INSERT INTO lemo_repair_approvals(job_id,revision,quote) VALUES(%s,%s,%s) RETURNING id',
                               (self.job['id'], report['revision'], Jsonb(report['quote'])))
        ctx.r.update(LEMO_ACTIVITY={'claimed_at': 'fresh-lease'}, LEMO_RECOVERY={'state': 'approved'},
                     LEMO_REPAIR={'approval_id': str(approval['id']), 'quote': report['quote']})
        ctx = claim('RENDERING')
        Ledger(ctx).execute(*args, lambda _: {'final_key': 'ready.mp4'})
        rows = self.db.q('SELECT id,status FROM creative_calls WHERE job_id=%s', (self.job['id'],))
        self.assertEqual(rows, [{'id': pending['id'], 'status': 'complete'}])
