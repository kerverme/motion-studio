"""Fault injection against the staging media boundary, without provider access."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'worker'))
from motion_worker import hyperframes as hf

PLAN = {'feature': 'classic', 'renderer': 'hybrid', 'version': '0.10.45', 'effect': 'data',
        'segments': ['s01'], 'edit': {'scene': 's01', 'template': hf.TEMPLATE, 'runtime': hf.RUNTIME,
        'format': [1080, 1920, 30], 'source': 'verified-local-mp4', 'max_frames': 45,
        'timing': 'approved-timeline', 'audio': 'reuse-mix', 'captions': 'embedded'}}


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


class Boundary(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = Path(cls.enterClassContext(tempfile.TemporaryDirectory()))
        cls.source = cls.root / 'source.mp4'
        subprocess.run(['ffmpeg', '-v', 'error', '-nostdin', '-f', 'lavfi', '-i',
                        'testsrc2=size=1080x1920:rate=30:duration=0.4', '-an', '-c:v', 'libx264',
                        '-preset', 'ultrafast', '-threads', '2', '-pix_fmt', 'yuv420p', cls.source],
                       check=True, timeout=30)
        cls.original = sha(cls.source)

    def setUp(self):
        self.dest = self.root / 'prior.mp4'
        self.dest.write_bytes(b'prior output')

    def tearDown(self):
        self.assertEqual(sha(self.source), self.original)
        self.assertEqual(self.dest.read_bytes(), b'prior output')
        self.assertFalse(list(self.root.glob('.hf-*')))

    def test_unrecognized_input_and_unapproved_asset_fail_closed(self):
        for change in ({'renderer': 'auto'}, {'version': 'latest'}, {'feature': 'unknown'},
                       {'effect': 'unapproved-effect'}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                hf.apply(self.source, self.dest, {**PLAN, **change})
        for field, value in [('scene', 's02'), ('template', 'stale'), ('runtime', 'unverified'),
                             ('format', [1080, 1920, 60]), ('source', 'other'), ('max_frames', 99),
                             ('timing', 'adjust'), ('audio', 'generate'), ('captions', 'studio')]:
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, 'edit contract'):
                hf.apply(self.source, self.dest, {**PLAN, 'edit': {**PLAN['edit'], field: value}})
        with patch.object(hf, 'BANK', self.root):
            with self.assertRaises(FileNotFoundError):
                hf.apply(self.source, self.dest, PLAN)
            manifest = {'version': hf.VERSION, 'runtime': hf.RUNTIME, 'template': hf.TEMPLATE,
                        'files': {'data': '0' * 64}}
            (self.root / 'manifest.json').write_text(json.dumps(manifest))
            (self.root / 'data.mov').write_bytes(b'incomplete plate')
            with self.assertRaises(ValueError):
                hf.apply(self.source, self.dest, PLAN)

    def test_partial_scene_and_source_overwrite_are_rejected(self):
        partial = self.root / 'truncated.mp4'
        partial.write_bytes(self.source.read_bytes()[:128])
        with self.assertRaises((ValueError, subprocess.CalledProcessError)):
            hf.apply(partial, self.dest, PLAN)
        alias = self.root / 'alias.mp4'
        alias.symlink_to(self.source)
        with self.assertRaises(ValueError):
            hf.apply(alias, self.dest, PLAN)
        mixed = self.root / 'audio-video.mp4'
        subprocess.run(['ffmpeg', '-v', 'error', '-nostdin', '-i', self.source, '-f', 'lavfi', '-i',
                        'sine=duration=0.4', '-c:v', 'copy', '-c:a', 'aac', mixed], check=True, timeout=30)
        with self.assertRaisesRegex(ValueError, 'one video stream'):
            hf.apply(mixed, self.dest, PLAN)
        for path in (self.source, alias):
            with self.assertRaises(ValueError):
                hf.apply(self.source, path, PLAN)

    def test_failed_encode_never_publishes_partial_files(self):
        run = subprocess.run
        for error in (MemoryError('local OOM'), subprocess.TimeoutExpired('ffmpeg', 240)):
            def fault(cmd, *args, **kwargs):
                if cmd[0] == 'ffmpeg':
                    Path(cmd[-1]).write_bytes(b'incomplete')
                    raise error
                return run(cmd, *args, **kwargs)

            with self.subTest(fault=type(error).__name__), patch.object(hf.sp, 'run', side_effect=fault):
                with self.assertRaises(type(error)):
                    hf.apply(self.source, self.dest, PLAN)
                self.assertEqual(self.dest.read_bytes(), b'prior output')
                self.assertFalse(list(self.root.glob('.hf-*')))

    def test_storage_failure_then_success(self):
        with patch.object(hf.os, 'replace', side_effect=OSError('storage unavailable')):
            with self.assertRaisesRegex(OSError, 'storage unavailable'):
                hf.apply(self.source, self.dest, PLAN)
        self.assertEqual(self.dest.read_bytes(), b'prior output')
        stages = []
        output = self.root / 'retry.mp4'
        original = subprocess.run
        observed = []

        def capture(command, *args, **kwargs):
            observed.append(command[0])
            self.assertTrue(kwargs.get('env'))
            self.assertFalse(set(kwargs['env']) - {'PATH', 'LANG', 'LC_ALL'})
            self.assertIn(command[0], ('ffprobe', 'ffmpeg'))
            for i, arg in enumerate(command):
                if arg == '-protocol_whitelist':
                    self.assertEqual(command[i+1], 'file')
            self.assertGreaterEqual(command.count('-protocol_whitelist'), max(1, command.count('-i')))
            return original(command, *args, **kwargs)

        with patch.object(hf.sp, 'run', side_effect=capture):
            hf.apply(self.source, output, PLAN, progress=stages.append)
        self.assertEqual(observed.count('ffmpeg'), 1)
        self.assertEqual(stages[0], 0)
        self.assertEqual(stages[-1], 1)
        self.assertEqual(hf._inspect(output).frames, 12)
        self.assertNotEqual(sha(output), self.original)


if __name__ == '__main__':
    unittest.main(verbosity=2)
