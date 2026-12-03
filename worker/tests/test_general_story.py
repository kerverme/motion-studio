import sys,unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from motion_worker.artcheck import check

class GeneralStoryTests(unittest.TestCase):
    def payload(self,code):
        return {'strict_art':True,'script':[{'id':'water','text':'แก้วน้ำกับแสงเช้า'}],'cast':[],'art':'','scenes':[{'seg':'water','type':'custom','code':code}]}
    def test_character_free_scene_reaches_real_artcheck(self):
        r=check(self.payload('def draw(c,t,p):\n    c.grad("sky","cream")\n    c.rect(400,600,240,360,"teal")'))
        self.assertEqual(r['scenes'][0]['errors'],[])
        self.assertEqual(len(r['scenes'][0]['frames']),2)
    def test_character_free_error_cannot_turn_into_generic_mascot(self):
        r=check(self.payload('def draw(c,t,p):\n    c.grad("sky","cream")\n    x = 1 / 0'))
        self.assertTrue(r['scenes'][0]['errors'])
        self.assertEqual(r['scenes'][0]['frames'],[])

    def test_invalid_ellipse_reports_its_missing_fill_before_rotation(self):
        payload = self.payload('def draw(c,t,p):\n    c.ellipse(290,220,28,13,-22*p,1,"#263449",5)')
        scene = check(payload)['scenes'][0]
        self.assertEqual(scene['frames'], [])
        self.assertIn('supply the fill color before the rotation', scene['errors'][0])

    def test_slow_preflight_counts_render_cpu_only(self):
        from engine import render
        from PIL import Image
        original_frame, original_save = render.frame, Image.Image.save
        payload = self.payload('def draw(c,t,p):\n    c.grad("sky","cream")')
        payload['opening_frame_cover'] = True
        for seconds in (0.125, 2.0):
            with self.subTest(seconds=seconds):
                cpu = 0.0
                def timed_frame(*args, **kwargs):
                    nonlocal cpu
                    cpu += seconds
                    return original_frame(*args, **kwargs)
                def expensive_encoding(image, *args, **kwargs):
                    nonlocal cpu
                    cpu += 4.0
                    return original_save(image, *args, **kwargs)
                with patch('motion_worker.artcheck.time.process_time', side_effect=lambda: cpu), \
                     patch.object(render, 'frame', side_effect=timed_frame), \
                     patch.object(Image.Image, 'save', expensive_encoding):
                    scene = check(payload)['scenes'][0]
                self.assertEqual(len(scene['frames']), 3)
                self.assertEqual(scene['ms'], int(seconds * 1000))
                self.assertEqual(any('drawing is slow' in error for error in scene['errors']), seconds > 1.8)

if __name__=='__main__':unittest.main()
