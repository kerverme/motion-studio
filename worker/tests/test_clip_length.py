"""A longer clip has more scenes to draw, so its preview may take longer. A one-minute storyboard keeps its limits."""
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from PIL import Image
from motion_worker import artcheck, db as database

# Scenes and seconds. The planner waits as long for its answer: api/src/clip-length.test.ts has the same numbers.
LIMITS = {4: 120, 8: 120, 10: 120, 11: 132, 14: 168, 20: 240, 22: 264}


def payload(count):
    ids = [f's{i + 1}' for i in range(count)]
    return {'motion_review': True, 'script': [{'id': i, 'text': 'แสงค่อย ๆ เปลี่ยนไป'} for i in ids],
            'scenes': [{'seg': i, 'type': 'custom', 'code': 'def draw(c,t,p):\n    c.grad("sky","cream")'} for i in ids]}


class PreviewTimeTests(unittest.TestCase):
    def test_every_scene_beyond_a_one_minute_clip_adds_time(self):
        self.assertEqual({n: artcheck.check_seconds(payload(n)) for n in LIMITS}, LIMITS)
        other = payload(14)
        for scene in other['scenes'][:4]:
            scene['type'] = 'title'
        self.assertEqual(artcheck.check_seconds(other), 120, 'only drawings are checked')

    def test_a_check_is_stopped_at_the_limit_of_its_own_storyboard(self):
        for count, seconds in LIMITS.items():
            with self.subTest(scenes=count):
                db = Mock(one=Mock(return_value={'id': 1, 'payload': payload(count)}))
                run, stops = Mock(return_value=subprocess.CompletedProcess([], 0, '{"scenes": []}\n', '')), iter([False, True])
                with patch.object(database, 'DB', return_value=db), patch.object(artcheck.subprocess, 'run', run):
                    artcheck.poll_loop(lambda: next(stops))
                self.assertEqual(run.call_args.kwargs['timeout'], seconds)

    def movement_ends(self, count, frames_take):
        """Seconds after the start at which the last movement sample has to be drawn."""
        from engine import render
        clock, picture = 1000.0, Image.effect_noise((108, 192), 90).convert('RGB')

        def frame(*_):
            nonlocal clock
            clock += frames_take / (2 * count)
            return picture
        capture = Mock(return_value=({'complete': True}, None))
        with patch('motion_worker.artcheck.time.monotonic', side_effect=lambda: clock), patch.object(render, 'frame', side_effect=frame), \
             patch('motion_worker.motion_metrics.capture_motion', capture):
            artcheck.check(payload(count))
        self.assertEqual(capture.call_count, count)
        return round(capture.call_args.args[-1] - 1000)

    def test_the_movement_of_more_scenes_gets_more_time_too(self):
        self.assertEqual(self.movement_ends(8, 20), 80)
        self.assertEqual(self.movement_ends(20, 20), 160)
        # Slow drawings: the pictures still have to be packed before the check is stopped.
        self.assertEqual(self.movement_ends(8, 100), 105)
        self.assertEqual(self.movement_ends(20, 100), 225)


if __name__ == '__main__':
    unittest.main()
