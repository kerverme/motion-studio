import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT/'worker'),str(ROOT/'lemo-worker')]
from lemo_worker import render, transitions


class JoinTests(unittest.TestCase):
    def test_legacy_description_and_short_clips_do_not_dissolve(self):
        timing = {'timeline':[{'s':n} for n in (0,.12,.5,1.1,2)],'end':3}
        scenes = [{'transition':s} for s in ('dissolve','do not dissolve','match cut','dissolve','cut')]
        self.assertEqual(transitions.joins(scenes,timing),([0,4,15,33,60,90],[0,0,0,0,4,0]))
        with self.assertRaises(ValueError):
            transitions.joins(scenes[:1],timing)

    def test_half_frame_boundaries_never_consume_more_than_the_renderer_emits(self):
        timing = {'timeline':[{'s':n} for n in (0,.15,.25)],'end':.35}
        self.assertEqual(transitions.boundaries(timing),[0,5,8,11])

    def test_cumulative_pts_across_mixed_edits(self):
        with tempfile.TemporaryDirectory() as folder:
            parts = []
            for i,color in enumerate(['red','blue','white','yellow','green']):
                part = str(Path(folder)/f'{i}.mp4')
                subprocess.run(['ffmpeg','-loglevel','error','-f','lavfi','-i',
                    f'color={color}:s=90x160:r=30:d=1','-c:v','libx264','-threads','1',part],check=True)
                parts.append(part)
            for directions in (['cut']*5,['cut','dissolve','dissolve','cut','cut'],['dissolve']*5):
                timing = {'timeline':[{'s':n} for n in (0,.42,.85,1.36,1.71)],'end':2.11}
                args,graph = transitions.inputs(parts,[dict(transition=d) for d in directions],timing)
                out = str(Path(folder)/'cut.mp4')
                subprocess.run(['ffmpeg','-loglevel','error','-y',*args,'-filter_complex',
                    graph+'format=yuv420p[out]','-map','[out]','-c:v','libx264','-threads','1',out],check=True)
                transitions.verify(out,timing)
                probe=json.loads(subprocess.check_output(['ffprobe','-v','error','-show_entries',
                    'frame=best_effort_timestamp_time','-of','json',out]))
                for i, frame in enumerate(probe['frames']):
                    self.assertAlmostEqual(i/30,float(frame['best_effort_timestamp_time']),places=5)

    def test_scene_identity_tracks_new_options_without_rekeying_old_checkpoints(self):
        creative = dict(model='gpt-6.3-astra',reasoning='medium',
                        selection=dict(selected={'id':'dataviz'},plan=dict(identity={},scenes=[{'seg':'intro'}])))
        ctx = SimpleNamespace(pkg=dict(creative=creative,script=[{'text':'ทดสอบ'}]))
        def identity():
            return next(render.scene_specs(ctx,{'timeline':[{'s':0}],'end':.6}))[3]
        original=identity()
        creative['scene_brain']=dict(provider='openai',model='gpt-6.3-astra')
        self.assertEqual(identity(),original)
        creative.update(visual_version=2)
        creative['scene_brain']['reasoning']='high'
        first=identity()
        creative['scene_brain']['reasoning']='max'
        self.assertEqual(len({first,identity(),original}),3)
