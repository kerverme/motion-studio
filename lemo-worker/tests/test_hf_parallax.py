"""No-network coverage for the approved parallax derivative and recovery path."""
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import MagicMock, patch

import cv2 as cv

from hf_parallax_sample import CachedFixture
from lemo_worker.parallax import audio, delivery, production, renderer
from motion_worker import hyperframes as hf
from motion_worker.storage import sha256_file
from test_parallax_renderer import artwork


class HybridTests(unittest.TestCase):
    def setUp(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.folder = Path(td.name)
        self.main, self.paths, self.scene = artwork(self.folder, n=4)
        self.scene.update(id='s01', camera='push', effect='water')
        self.size = (1080, 1920)
        self.clock = {'start': 0, 'end': .1, 'cue': .04}
        self.plan = dict(feature='parallax', renderer='hybrid', version=hf.VERSION,
                         segments=['s01'], effect='cinematic')
        self.board = dict(settings={'fps': 30, 'intensity': 'medium'}, scenes=[self.scene])
        self.ctx = CachedFixture({'creative': {}, 'parallax': self.board}, self.folder)
        self.pkg = self.ctx.pkg
        self.quote = self.pkg['production']['quote']
        self.ctx.approve(self.plan)
        self.enterContext(patch.dict(os.environ, HF_PARALLAX_ENABLED='true'))
        self.enterContext(patch.object(hf, '_plate', return_value='fixture.mov'))
        self.enterContext(patch('requests.sessions.Session.request', side_effect=AssertionError('network')))
        self.enterContext(patch.object(production, 'paid', side_effect=AssertionError('paid call')))

    def choose(self):
        return production._render_plan(self.ctx, self.size)

    def render(self, plan):
        folder = Path(tempfile.mkdtemp(dir=self.folder))
        return production._render(self.ctx, self.scene, self.paths, self.clock, self.size, folder, plan=plan)

    def test_gates_before_narration_and_correct_plan(self):
        self.assertEqual(self.choose(), self.plan)
        with patch.dict(os.environ, HF_PARALLAX_ENABLED='false'), patch.object(audio, 'prepare_audio') as paid:
            with self.assertRaises(ValueError):
                production.produce(self.ctx)
            paid.assert_not_called()
        self.board['settings']['fps'] = 60
        with self.assertRaises(ValueError):
            self.choose()
        self.board['settings']['fps'] = 30
        del self.pkg['hyperframes']
        with self.assertRaises(ValueError):
            self.choose()
        self.ctx.approve(self.plan)
        self.quote['hyperframes']['effect'] = 'data'
        with self.assertRaises(ValueError):
            self.choose()
        self.pkg['hyperframes'] = self.quote['hyperframes'] = {**self.plan, 'segments': ['s42']}
        with self.assertRaises(ValueError):
            self.choose()
        del self.pkg['hyperframes']
        self.quote.clear()
        self.assertIsNone(self.choose())

    def test_missing_or_inadequate_hybrid_allocation_stops_before_paid_work(self):
        for estimate, cap, reason in [(None, .001, ''), (.001, .0001, ''), (.001, .001, 'expired')]:
            with self.subTest(estimate=estimate, cap=cap, reason=reason):
                self.quote.update(hf_cost=dict(estimate_usd=estimate, reason=reason), allocations=dict(compute=cap))
                with patch.object(audio, 'prepare_audio') as paid:
                    with self.assertRaisesRegex(ValueError, 'reservation'):
                        production.produce(self.ctx)
                    paid.assert_not_called()
        self.assertFalse(self.ctx.cache)

    def test_coordinator_preserves_audio_and_selects_only_the_approved_shot(self):
        ctx = self.ctx
        ctx.job = {'episode_id': 'offline'}
        ctx.r['GENERATING_AUDIO'] = {'sound_manifest': []}
        ctx.db = MagicMock()
        ctx.db.one.side_effect = ctx.one
        ctx.db.q.side_effect = lambda sql, args: None if sql.startswith('UPDATE scenes') else ctx.q(sql, args)
        save = ctx.save
        ctx.save = lambda kind, *args: None if kind == 'px_composite' else save(kind, *args)
        self.board['scenes'].append(dict(self.scene, id='s02'))
        clock = [dict(self.clock, id='s01'), dict(id='s02', start=.1, end=.2, cue=.14)]
        originals = (self.main, self.paths, {'source_sha256': sha256_file(self.main)})
        self.enterContext(patch.object(production, '_progress'))
        self.enterContext(patch.object(production, 'live'))
        self.enterContext(patch.object(production, '_references', return_value={}))
        self.enterContext(patch.object(production.director, 'direct'))
        self.enterContext(patch.object(production, '_layers', return_value=originals))
        self.enterContext(patch.object(audio, 'prepare_audio', side_effect=AssertionError('audio replay')))
        self.enterContext(patch.object(audio, 'timeline', return_value=clock))
        self.enterContext(patch.object(audio, 'compose', return_value={'ok': True, 'frames': 6}))
        send = self.enterContext(patch.object(delivery, 'deliver'))
        with patch.object(hf, 'apply', side_effect=lambda src, dest, *a, **kw: shutil.copyfile(src, dest)) as fx:
            production.produce(ctx)
            fx.assert_called_once()
        entries = [call.args[2] for call in ctx.db.save_stage.call_args_list if call.args[1] == 'HF_PX_COMPOSE']
        self.assertEqual([e['scene'] for e in entries], ['s01'])
        ctx.db.save_stage.reset_mock()
        with patch.object(hf, 'apply', side_effect=AssertionError('repeated composition')):
            production.produce(ctx)
        self.assertFalse(any(c.args[1] == 'HF_PX_COMPOSE' for c in ctx.db.save_stage.call_args_list))
        report = send.call_args.args[3]
        self.assertEqual(report['hyperframes'], self.plan)
        first, second = report['scenes']
        self.assertEqual(first['render']['hyperframes'], self.plan)
        self.assertNotIn('hyperframes', second['render'])
        self.assertEqual(len(ctx.cache), 3)  # Two originals, one derivative.

    def test_failure_reuses_source_and_preview_and_never_selects_other_shots(self):
        # A failed enhancement must preserve the silent shot and the exact alpha matte.
        plan = self.choose()
        with patch.object(hf, 'apply', side_effect=TimeoutError()):
            with self.assertRaises(TimeoutError):
                self.render(plan)
        self.assertEqual(len(self.ctx.cache), 1)
        hashes = [sha256_file(p) for p in self.paths]
        with patch.object(renderer, 'render_scene', side_effect=AssertionError('duplicate render')):
            source, old = self.render(None)
            self.assertNotIn('hyperframes', old)
            self.assertEqual(self.render({**plan, 'segments': ['s02']})[1], old)

            def finish(src, dest, signed, *, progress):
                self.assertEqual(signed, self.plan)
                self.assertEqual(sha256_file(src), sha256_file(source))
                progress(.5)
                return shutil.copyfile(src, dest)

            with patch.object(hf, 'apply', side_effect=finish) as accent:
                out, new = self.render(plan)
                self.assertNotEqual(out, source)
                self.assertEqual(new['seed'], old['seed'])
                self.assertEqual(new['hyperframes'], plan)
                self.assertEqual(sha256_file(source+'.fg.png'), sha256_file(out+'.fg.png'))
                for pos in ('first', 'middle', 'last'):
                    frame = cv.imread(out+'.'+pos+'.png')
                    self.assertEqual(frame.shape, (1920, 1080, 3))
                another, restored = self.render(plan)
                self.assertEqual(restored, new)
                self.assertEqual(sha256_file(out), sha256_file(another))
                self.assertEqual(sha256_file(out+'.fg.png'), sha256_file(another+'.fg.png'))
                accent.assert_called_once()
            self.assertEqual(len(self.ctx.cache), 2)
            with patch.object(hf, 'apply', side_effect=TimeoutError()):
                with self.assertRaises(TimeoutError):
                    self.render({**plan, 'effect': 'focus'})
        self.assertEqual([sha256_file(p) for p in self.paths], hashes)
        self.assertEqual(len(self.ctx.cache), 2)

    def test_wrong_frame_count_rejected_before_derivative_cache(self):
        def wrong(src, dest, signed, *, progress):
            renderer.render_scene(self.scene, self.paths, dest, 2, 30, size=self.size)
        with patch.object(hf, 'apply', side_effect=wrong), self.assertRaisesRegex(ValueError, 'clock'):
            self.render(self.choose())
        self.assertEqual(len(self.ctx.cache), 1)

    def test_hybrid_preserves_signed_hero_limit(self):
        for n in (8, 10, 12, 13):
            scene = {'layers': [dict(id=f'l{i+1}', z=n-i) for i in range(n)]}
            if n <= 12:
                renderer._validate_plan(scene, scene['layers'])
            else:
                with self.assertRaisesRegex(ValueError, '3–12'):
                    renderer._validate_plan(scene, scene['layers'])

    def test_same_source_changes_only_local_camera_or_transition(self):
        hashes = [sha256_file(p) for p in self.paths]
        self.size = (180, 320)
        with patch.object(hf, 'apply', side_effect=AssertionError('unapproved derivative')):
            clip, first = self.render(None)
            self.scene.update(transition='occlusion')
            with patch.object(renderer, 'render_scene', side_effect=AssertionError('shot replay')):
                self.assertEqual(self.render(None)[1], first)
            self.scene.update(camera='truck_right')
            new, second = self.render(None)
            self.assertNotEqual(sha256_file(clip), sha256_file(new))
            self.assertNotEqual(first['seed'], second['seed'])
            self.assertEqual(hashes, [sha256_file(p) for p in self.paths])


if __name__ == '__main__':
    unittest.main()
