"""Classic scene selection, timing, recovery and approval boundaries. All assets are local."""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from motion_worker import audio, config, hf_classic, pipeline
from motion_worker.creative_ledger import Ledger, digest
from motion_worker.storage import LocalStorage
from motion_worker.text_video import ApprovalRequired, JobCancelled

PLAN = {'feature': 'classic', 'renderer': 'hybrid', 'version': '0.10.45',
        'effect': 'focus', 'segments': ['bye']}
QUOTE = {'hyperframes': PLAN, 'hf_cost': {'estimate_usd': .001, 'reason': ''}}


class ClassicTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        package = {'scene_code': 'fixture', 'script': [{'id': 'hello'}, {'id': 'bye'}],
                   'creative': {'engine': 'classic', 'allocations': {'compute': .1}}}
        stages = {'BUILDING_TIMELINE': {'timeline_key': 'fixture'}}
        job = {'id': 'job', 'kind': 'episode', 'status': 'NEW', 'stage_results': stages, 'package': package}
        db = Mock()
        db.one.return_value = {'status': 'RENDERING'}
        db.save_stage.side_effect = lambda job, key, stage: job['stage_results'].update({key: stage})
        with patch.object(config, 'WORKDIR', str(self.root / 'work')):
            self.ctx = pipeline.Ctx(db, LocalStorage(str(self.root / 'store')), job)
        self.timeline = {'timeline': package['script'], 'end': .4, 'cues': []}

    def test_legacy_ledger_request_is_unchanged(self):
        with patch.object(Ledger, 'execute') as reserve:
            pipeline.stage_render(self.ctx)
        self.assertEqual(reserve.call_args.args[:6],
                         ('classic-render-v1', 'infrastructure', 'classic', 'compute',
                          {'scene_code': digest('fixture'), 'timeline': {'timeline_key': 'fixture'}}, .1))
        self.ctx.db.one.assert_not_called()

    def test_hybrid_is_bound_to_the_existing_compute_reservation(self):
        self.ctx.pkg['creative'].update(settings={'hf_mode': 'hybrid', 'hyperframes': PLAN}, revision='approved')
        self.ctx.db.one.return_value = {'revision': 'approved', 'quote': QUOTE}
        with patch.dict(os.environ, HF_CLASSIC_ENABLED='true'), patch('motion_worker.hyperframes._plate'), \
                patch.object(Ledger, 'execute') as reserve:
            pipeline.stage_render(self.ctx)
        self.assertEqual(reserve.call_count, 1)
        self.assertEqual(reserve.call_args.args[4]['hyperframes'], PLAN)
        self.assertEqual(reserve.call_args.args[5], .1)

    def test_disabled_or_changed_approval_blocks_before_audio_and_compute(self):
        self.ctx.r.clear()
        self.ctx.pkg['creative'].update(settings={'hf_mode': 'hybrid', 'hyperframes': PLAN}, revision='approved')
        with patch.object(pipeline, 'STAGES') as stages, patch.object(Ledger, 'execute') as reserve:
            for flag, revision, approved in [('false', 'approved', PLAN), ('true', 'stale', PLAN),
                                              ('true', 'approved', {**PLAN, 'segments': ['hello']}),
                                              ('true', 'approved', {**PLAN, 'effect': 'data'})]:
                self.ctx.db.one.return_value = {'revision': revision, 'quote': {**QUOTE, 'hyperframes': approved}}
                with patch.dict(os.environ, HF_CLASSIC_ENABLED=flag):
                    with self.assertRaises(ValueError):
                        pipeline.run_episode(self.ctx, 'test')
                    with self.assertRaises(ValueError):
                        pipeline.stage_render(self.ctx)
            reserve.assert_not_called()
            stages.__getitem__.assert_not_called()

    def test_mismatched_scene_order_stops_before_draw(self):
        self.timeline['timeline'] = list(reversed(self.timeline['timeline']))
        draw = Mock()
        with self.assertRaises(ApprovalRequired):
            hf_classic.render(self.ctx, self.timeline, PLAN, draw, .55, .7)
        draw.assert_not_called()

    def test_unapproved_selection_stops_before_audio(self):
        self.ctx.r.clear()
        with patch('motion_worker.hyperframes.plan_for') as plan, patch.object(pipeline, 'STAGES') as stages:
            for ids in ([], ['missing'], ['bye', 'bye'], 'bye'):
                plan.return_value = {**PLAN, 'segments': ids}
                with self.assertRaises(ApprovalRequired):
                    pipeline.run_episode(self.ctx, 'test')
            plan.return_value = PLAN
            self.ctx.pkg.pop('creative')
            with self.assertRaises(ApprovalRequired):
                pipeline.run_episode(self.ctx, 'test')
            stages.__getitem__.assert_not_called()

    def test_missing_or_duplicate_timeline_stop_before_adapter(self):
        with patch('motion_worker.hyperframes.apply') as apply:
            for timeline in ([], [{'id': 'hello'}, {'id': 'hello'}], [{'id': 'hello'}, {'id': 'other'}]):
                with self.assertRaises((ValueError, ApprovalRequired)):
                    hf_classic.enhance(['a', 'b'], {0: 1, 1: 1}, timeline, PLAN, self.root)
            apply.assert_not_called()

    def test_cancelled_before_or_during_overlay_never_reaches_mux(self):
        self.ctx.db.one.return_value = {'status': 'CANCELLED'}
        with patch('motion_worker.hyperframes.apply') as apply, patch.object(pipeline.rendering, 'concat') as concat, \
                patch.object(pipeline, 'load_timeline', return_value=self.timeline):
            with self.assertRaises(JobCancelled):
                pipeline._stage_render(self.ctx, PLAN)
            apply.assert_not_called()
            def cancel(*args, progress, **kwargs):
                self.ctx.db.one.return_value = {'status': 'CANCELLED'}
                progress(.5)
            self.ctx.db.one.return_value = {'status': 'RENDERING'}
            apply.side_effect = cancel
            with patch.object(hf_classic, '_sources', return_value=(['a', 'b'], {0: 1, 1: 1}, [])):
                with self.assertRaises(JobCancelled):
                    pipeline._stage_render(self.ctx, PLAN)
            concat.assert_not_called()

    def test_corrupt_local_cache_or_changed_inputs_invalidate_reuse(self):
        def generate():
            paths = [self.ctx.path('scenes', f'scene_{i:02d}.mp4') for i in range(2)]
            for p in paths:
                Path(p).write_bytes(b'original')
            return paths, {0: 1, 1: 1}, [['one', 'word', 0]]
        draw = Mock(side_effect=generate)
        source = hf_classic._sources(self.ctx, self.timeline, draw)
        self.assertEqual(hf_classic._sources(self.ctx, self.timeline, draw), source)
        self.assertEqual(draw.call_count, 1)
        Path(source[0][1]).write_bytes(b'broken')
        hf_classic._sources(self.ctx, self.timeline, draw)
        self.ctx.pkg['style'] = 'comic'
        hf_classic._sources(self.ctx, self.timeline, draw)
        self.assertEqual(draw.call_count, 3)

    def test_mux_refuses_the_observed_118_frame_truncation_and_audio_drift(self):
        video = {'codec_type': 'video', 'avg_frame_rate': '30/1', 'nb_frames': '118', 'duration': '3.933333'}
        sound = {'codec_type': 'audio', 'duration': '4.000000'}
        with patch.object(pipeline.rendering, 'mux', return_value='out') as mux, \
                patch('motion_worker.hyperframes.streams', return_value=[video, sound]):
            with self.assertRaises(RuntimeError):
                pipeline._mux_video(self.ctx, 'silent', 'mix', 120, PLAN)
            mux.assert_called_once_with('silent', 'mix', self.ctx.path('final.mp4'), shortest=False)
            video.update(nb_frames='120', duration='4.000000')
            sound.update(duration='4.250000')
            with self.assertRaises(RuntimeError):
                pipeline._mux_video(self.ctx, 'silent', 'mix', 120, PLAN)
            sound.update(duration='4.000000')
            self.assertEqual(pipeline._mux_video(self.ctx, 'silent', 'mix', 120, PLAN), 'out')

    def test_lemo_v2_qa_keeps_precise_mux_only_for_hybrid(self):
        self.ctx.job['kind'] = 'lemo'
        self.ctx.pkg['creative'].update(engine='lemo', visual_version=2)
        self.ctx.r.update(GENERATING_AUDIO={}, RENDERING={'frames': 12, 'final_key': 'v', 'silent_key': 's',
                                                          'hyperframes': {**PLAN, 'feature': 'lemo'}})
        tracks = [{'codec_type': 'video', 'avg_frame_rate': '30/1', 'nb_frames': '12', 'duration': '.4'},
                  {'codec_type': 'audio', 'duration': '.4'}]
        with patch.object(self.ctx, 'fetch'), patch.object(self.ctx, 'save'), \
                patch.object(pipeline, 'load_timeline', return_value=self.timeline), \
                patch.object(pipeline, 'do_mix', return_value=('wav', {}, [], {})), \
                patch.object(pipeline.rendering, 'mux', return_value='final') as mux, \
                patch.object(pipeline.qa, 'run', return_value={'ok': True, 'checks': []}), \
                patch('motion_worker.hyperframes.streams', return_value=tracks) as inspect:
            self.assertTrue(pipeline.stage_qa(self.ctx)['qa_ok'])
            self.assertEqual(mux.call_args.kwargs, {'shortest': False})
            self.ctx.r['RENDERING'].pop('hyperframes')
            self.assertTrue(pipeline.stage_qa(self.ctx)['qa_ok'])
            self.assertEqual(mux.call_args.kwargs, {})
            inspect.assert_called_once_with('final')

    def test_overlay_timeout_reuses_inputs_and_real_concat_keeps_frame_and_audio_contract(self):
        wav = str(self.root / 'sync.wav')
        subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.4', wav], check=True)
        def draw(*args, **kwargs):
            paths = [self.ctx.path('scenes', f'scene_{i:02d}.mp4') for i in range(2)]
            for p, color in zip(paths, ['blue', 'orange']):
                subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
                                f'color={color}:s=1080x1920:r=30', '-frames:v', '6', '-c:v', 'libx264',
                                '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', p], check=True)
            return paths, {0: 6, 1: 6}, []
        def pass_through(src, dst, plan, *, progress, **kwargs):
            self.assertEqual(Path(src).name, 'scene_01.mp4')
            self.assertEqual(plan, PLAN)
            progress(.5)
            return shutil.copyfile(src, dst)
        with patch.object(pipeline, 'load_timeline', return_value=self.timeline), \
                patch.object(pipeline.rendering, 'render_all', side_effect=draw) as render, \
                patch.object(pipeline, 'do_mix', return_value=(wav, {}, [], {})) as mix, \
                patch('motion_worker.hyperframes.apply', side_effect=TimeoutError()) as apply:
            with self.assertRaises(TimeoutError):
                pipeline._stage_render(self.ctx, PLAN)
            mix.assert_not_called()
            apply.side_effect = pass_through
            result = pipeline._stage_render(self.ctx, PLAN)
            self.assertEqual(render.call_count, 1)
            self.assertEqual(apply.call_count, 2)
            self.assertEqual(result['hyperframes']['frames'], 6)
            self.assertEqual(result['frames'], 12)
            self.assertEqual(result['hyperframes']['segments'], ['bye'])
            output = self.ctx.path('final.mp4')
            streams = audio.ffprobe(output)['streams']
            self.assertEqual([s['codec_name'] for s in streams], ['h264', 'aac'])
            self.assertEqual(streams[0]['nb_frames'], '12')
            self.assertEqual(float(streams[0]['duration']), .4)
            self.assertAlmostEqual(float(streams[1]['duration']), .4, delta=.025)
            with self.assertRaises(RuntimeError):
                hf_classic._check_clip(output, 12)  # unexpected audio in a silent intermediate
            with self.assertRaises(RuntimeError):
                hf_classic._check_clip(self.ctx.path('hf', 'scene_01.mp4'), 5)

    @unittest.skipUnless(os.getenv('HF_TEST_CLASSIC_RENDER') == '1', 'requires local pinned HyperFrames runtime')
    def test_real_hybrid_preserves_the_first_scene_and_aac_and_changes_the_selected_scene(self):
        from hf_classic_fixture import generate, SERIES_TAG
        from motion_worker import testpkg
        original = self.root / 'a'
        a = generate(original)['output']
        self.ctx.store.put_file('fixture', str(original / 'timeline.json'))
        self.ctx.pkg.update(scene_code=testpkg.SCENE_CODE, series_tag=SERIES_TAG)
        self.ctx.pkg['creative'].update(settings={'hf_mode': 'hybrid', 'hyperframes': PLAN}, revision='approved')
        self.ctx.db.one.return_value = {'status': 'RENDERING', 'revision': 'approved', 'quote': QUOTE}
        wav = str(original / 'audio.wav')
        marker = audio.decode(wav)
        with patch.dict(os.environ, HF_CLASSIC_ENABLED='true'), patch.object(config, 'RENDER_PROCS', 1), \
                patch.object(Ledger, 'reserve', return_value={'id': 'local', 'status': 'reserved'}) as reserve, \
                patch.object(pipeline.rendering, 'mux', wraps=pipeline.rendering.mux) as mux, \
                patch.object(pipeline, 'do_mix', return_value=(wav, {'vo': marker, 'sfx': marker * 0}, [], {})):
            rendered = pipeline.stage_render(self.ctx)
            self.assertEqual(reserve.call_count, 1)
            self.assertEqual(rendered['hyperframes']['frames'], 60)
            self.ctx.r.update(GENERATING_AUDIO={}, RENDERING=rendered)
            self.assertTrue(pipeline.stage_qa(self.ctx)['qa_ok'])
            self.assertEqual([c.kwargs.get('shortest') for c in mux.call_args_list], [False, False])
        b = self.ctx.path('final.mp4')
        def sha(file, track, *args):
            return subprocess.check_output(['ffmpeg', '-v', 'error', '-i', file, '-map', track, *args,
                                            '-f', 'hash', '-hash', 'sha256', '-'])
        for path in [a, b]:
            vs, astream = audio.ffprobe(path)['streams']
            self.assertEqual((vs['nb_frames'], vs['r_frame_rate']), ('120', '30/1'))
            self.assertEqual((float(vs['duration']), float(astream['duration'])), (4., 4.))
        self.assertEqual(sha(a, '0:a', '-c', 'copy'), sha(b, '0:a', '-c', 'copy'))
        self.assertEqual(sha(a, '0:v', '-frames:v', '60'), sha(b, '0:v', '-frames:v', '60'))
        self.assertNotEqual(sha(a, '0:v', '-ss', '2'), sha(b, '0:v', '-ss', '2'))


if __name__ == '__main__':
    unittest.main()
