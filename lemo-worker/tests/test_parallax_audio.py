"""No network. Exercise the worker with real libass, FFmpeg, MP3 and AAC."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import cv2
import numpy as np

from lemo_worker.parallax import audio, joins


class Context:
    def __init__(self, folder, fps=30):
        self.folder = Path(folder)
        self.prefix = 'jobs/fixture'
        self.scenes = [
            {'id': f's{i}', 'text': 'ไฟในเมืองดับลง ท้องฟ้าสว่าง', 'keyword':'ดับลง',
             'beat':'hook' if i==0 else 'reveal', 'music':'calm', 'camera':'push',
             'sfx':'power failure' if i==1 else '', 'ambience':'wind' if i==0 else '',
             'transition':mode} for i,mode in enumerate(['occlusion','j_cut','dissolve','l_cut','cut'])]
        self.settings = {'duration':30,'fps':fps,'sfx':True,'music':True,'subtitles':'word','transitions':True}
        self.pkg = {'voice':{'voice_id':'valid_voice','model_id':'eleven_v4'},
                    'parallax':{'settings': self.settings, 'scenes':self.scenes}}
        self.r = {}

    def path(self,*parts):
        local = self.folder.joinpath(*parts)
        local.parent.mkdir(exist_ok=True,parents=True)
        return str(local)

    def save(self, kind, path, key, mime):
        target = self.path(*key.split('/'))
        shutil.copyfile(path, target)
        if hashlib.sha256(Path(path).read_bytes()).hexdigest() not in key:
            raise AssertionError('Storage key missing content digest')
        return target

    def fetch(self,key,local):
        return key


def tone(seconds, freq=287):
    return subprocess.check_output(
        ['ffmpeg', '-v','error','-f','lavfi','-i',f'sine=frequency={freq}:duration={seconds}',
         '-af','tremolo=f=5:d=0.5','-b:a','128k','-f','mp3','-'],timeout=20)


def picture(ctx, width, height, frames, fps):
    path = ctx.path('clip.mp4')
    subprocess.run(['ffmpeg','-v','error','-f','lavfi','-i',f'testsrc2=s={width}x{height}:r={fps}',
                    '-frames:v',str(frames),'-c:v','libx264','-threads','1','-y',path],timeout=20,check=True)
    fg = np.zeros((height,width,4),np.uint8)
    fg[:,:width//4] = [20,50,240,255]
    cv2.imwrite(path+'.fg.png',fg)
    return path


class AudioTest(unittest.TestCase):
    def setUp(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.ctx = Context(td.name)

    def fixture(self):
        scenes = self.ctx.scenes
        text = ' '.join(s['text'] for s in scenes)
        ts = [i * 30/(len(text)+1) for i in range(len(text)+1)]
        for i in range(1,len(scenes)):
            for k in range(i*(len(scenes[0]['text'])+1)-1, i*(len(scenes[0]['text'])+1)+1):
                ts[k] = 6*i
        al = {'text':text,'start':ts[:-1],'end':ts[1:],'boundaries':[0,6,12,18,24,30]}
        path = Path(self.ctx.path('alignment.json'))
        path.write_text(json.dumps(al))
        self.ctx.r['GENERATING_AUDIO']={'alignment_key':str(path),'narration_duration':30}
        return al

    def test_timeline_exact_character_cue_and_real_word_boundaries(self):
        al = self.fixture()
        clock = audio.timeline(self.ctx)
        self.assertEqual(clock[0]['cue'],al['start'][al['text'].index('ดับลง')])
        self.assertEqual(clock[-1]['end'],30)
        self.assertGreater(len(clock[1]['words']),2)
        self.ctx.scenes[2]['keyword']='ไม่มีคำนี้'
        with self.assertRaisesRegex(ValueError,'Cue missing'):
            audio.timeline(self.ctx)

    def test_occurrence_stays_within_reviewed_scene(self):
        x = {'id':'s01','text':'คำแรก คำสอง', 'keyword':'คำ', 'keyword_occurrence':1}
        text = x['text']
        cue, pos = audio._cue(x, text, list(range(len(text))), 0)
        self.assertEqual(cue,text.rindex('คำ'))
        self.assertEqual(pos,len(text))
        x['keyword_occurrence'] = 2
        with self.assertRaises(ValueError):
            audio._cue(x,text,list(range(len(text))),0)

    def test_alignment_mismatch_and_duration_are_blocking(self):
        self.fixture()
        self.ctx.scenes[2]['text']='ขาด'
        with self.assertRaises(ValueError):
            audio.timeline(self.ctx)
        self.ctx.r['GENERATING_AUDIO']['narration_duration']=41
        with self.assertRaises(ValueError):
            audio.timeline(self.ctx)

    def test_no_music_license_stops_before_tts(self):
        with patch.dict(os.environ,PARALLAX_MUSIC_LICENSE_ID=''), patch.object(audio.eleven,'tts_with_timestamps') as say:
            with self.assertRaises(ValueError):
                audio.prepare_audio(self.ctx)
            say.assert_not_called()

    def test_missing_or_corrupt_audio_digest_rejected_on_resume(self):
        ctx = self.ctx
        ctx.pkg['production'] = {'plan':{}}
        path = Path(ctx.path('0'*64+'.json'))
        path.write_text('{}')
        with self.assertRaisesRegex(ValueError, 'hash mismatch'):
            audio._local(ctx, str(path))
        with self.assertRaisesRegex(ValueError, 'missing digest'):
            audio._local(ctx, ctx.path('bad.wav'))

    def test_error_sanitized_and_single_attempt(self):
        self.ctx.settings['music']=False
        def paid(*args):
            return args[-1]()
        with patch.dict(sys.modules,{'lemo_worker.parallax.billing':SimpleNamespace(paid=paid)}), \
             patch.object(audio.eleven,'tts_with_timestamps',side_effect=TimeoutError('secret')) as say:
            with self.assertRaises(RuntimeError) as err:
                audio.prepare_audio(self.ctx)
            self.assertNotIn('secret',str(err.exception))
            say.assert_called_once()

    def test_a_refusal_is_told_to_the_owner_instead_of_kept_as_an_unknown_charge(self):
        self.ctx.settings['music']=False
        refused=audio.eleven.ElevenRejected('ElevenLabs ไม่รับคำขอทำเสียงนี้ (HTTP 401)',status=401)
        for error,expected in ((refused,audio.eleven.ElevenRejected),(audio.eleven.ElevenUnknownOutcome('secret'),RuntimeError)):
            with patch.dict(sys.modules,{'lemo_worker.parallax.billing':SimpleNamespace(paid=lambda *args:args[-1]())}), \
                 patch.object(audio.eleven,'tts_with_timestamps',side_effect=error), self.assertRaises(expected) as err:
                audio.prepare_audio(self.ctx)
            self.assertNotIn('secret',str(err.exception))

    def test_a_clip_and_a_trial_name_why_elevenlabs_gave_no_audio(self):
        from lemo_worker.parallax import production, trial
        refused=audio.eleven.ElevenRejected('ElevenLabs ไม่รับคำขอทำเสียงนี้ (HTTP 402)',status=402)
        saved=[]
        db=SimpleNamespace(one=lambda sql,_:{'stage':'audio'} if 'SELECT stage' in sql else None,
                           q=lambda _,args:saved.append(args) or [args],event=lambda *_:None)
        job={'id':'job','episode_id':None,'kind':'lemo_director','stage_results':{'LEMO_ACTIVITY':{'claimed_at':'now'}}}
        with patch.object(production,'live',side_effect=refused):
            production.run(SimpleNamespace(db=db,job=job))
        self.assertEqual(saved[0][:2],('FAILED','audio · '+str(refused)))
        lost=audio.eleven.ElevenUnknownOutcome('ElevenLabs ไม่ได้ส่งผลคำขอทำเสียงนี้กลับมา')
        for error,reason in ((refused,'http_402'),(lost,str(lost)),(audio.eleven.unusable('ไม่มีไฟล์',{}),'invalid_audio')):
            self.assertEqual(trial._reason(error),reason)

    def test_caption_pages_word_phrase_and_off(self):
        self.fixture()
        clock = audio.timeline(self.ctx)
        path = self.ctx.path('test.mp4')
        word = audio._captions(clock,'word',path)
        phrase = audio._captions(clock,'phrase',path)
        self.assertIn('Kanit ExtraBold',word)
        self.assertIn('28DEFF',word)
        self.assertNotIn('28DEFF',phrase)
        self.assertIsNone(audio._captions(clock,'off',path))
        self.assertIn('ดับลง', Path(path+'.srt').read_text(encoding='utf8'))

    def test_editable_overlay_safe_even_with_subtitles_off(self):
        self.fixture()
        clock = audio.timeline(self.ctx)
        self.ctx.scenes[0]['overlay']={'kind':'title','text':r'คำถาม {\pos(0,0)}'}
        self.ctx.scenes[1]['overlay']={'kind':'fact','text':'ไฟดับลง'}
        text = audio._captions(clock,'off',self.ctx.path('overlay.mp4'),self.ctx.scenes)
        self.assertEqual(text.count('Dialogue:'),2)
        self.assertIn('คำถาม',text)
        self.assertNotIn(r'{\pos(0,0)}',text)
        self.assertIn('ไฟดับลง',text)
        self.ctx.scenes[1]['overlay']['text'] = 'a' * 65
        self.ctx.settings['music'] = False
        with patch.object(audio.eleven,'tts_with_timestamps') as say:
            with self.assertRaisesRegex(ValueError,'Invalid text overlay'):
                audio.prepare_audio(self.ctx)
            say.assert_not_called()

    def test_joins_all_modes_and_both_frame_rates(self):
        self.fixture()
        clock = audio.timeline(self.ctx)
        a = np.arange(96*54*3,dtype=np.uint8).reshape(96,54,3)
        b = 255-a
        fg = np.concatenate([a,np.full((96,54,1),255,np.uint8)],axis=2)
        for fps in (30,60):
            self.ctx.settings.update(fps=fps)
            for mode in joins.SECONDS:
                self.ctx.scenes[0]['transition']=mode
                lengths, edits = joins.plan(self.ctx.scenes,clock,self.ctx.settings)
                self.assertEqual(sum(lengths),30*fps)
                for t in (.08,.45,.82):
                    im = joins.transition(a,b,edits[0],t,fg)
                    self.assertEqual(im.shape,a.shape)
                    self.assertGreater(im.max(),0)
        self.ctx.settings.update(transitions=False)
        self.assertEqual([j['radius'] for j in joins.plan(self.ctx.scenes,clock,self.ctx.settings)[1]],[0]*4)

    def test_60_fps_streaming_and_bad_clip(self):
        folder=Path(self.ctx.path('finish'))
        clip = picture(self.ctx,90,160,18,60)
        master = self.ctx.path('master.wav')
        audio.pcm.write_wav(master,np.zeros((44100,2),np.float32))
        target = self.ctx.path('finish.mp4')
        edits = [{'radius':4,'transition':'push','direction':1}]
        joins.encode([clip,clip],[18,18],edits,60,(90,160),master,target,None,folder)
        video = audio.pcm.ffprobe(target)['streams'][0]
        self.assertEqual(int(video['nb_frames']),36)
        self.assertEqual(video['avg_frame_rate'],'60/1')
        with self.assertRaises(ValueError):
            list(joins._frames(clip,17,60,90,160))

    def test_editor_checks_lease_before_next_scene(self):
        ctx = self.ctx
        folder = Path(ctx.path('finish'))
        clip = picture(ctx,90,160,18,60)
        master = ctx.path('master.wav')
        audio.pcm.write_wav(master,np.zeros((44100,2),np.float32))
        checked = []
        def check():
            if checked:
                raise RuntimeError('lease cancelled')
            checked.append(True)
        edits = [{'radius':2,'transition':'push','direction':1}]
        with self.assertRaisesRegex(RuntimeError,'lease cancelled'):
            joins.encode([clip,clip],[18,18],edits,60,(90,160),master,ctx.path('test.mp4'),None,folder,check=check)

    def test_alignment_within_mp3_padding_is_fitted_and_a_real_overrun_is_named(self):
        # ElevenLabs times the last character to the end of the MP3 stream it encoded;
        # decoding drops the encoder padding, so the end can pass the decoded audio slightly.
        starts, ends = audio.fit_alignment([0, 1, 2], [1, 2, 3.04], 3.0)
        self.assertEqual((starts, ends), ([0, 1, 2], [1, 2, 3.0]))
        self.assertEqual(audio.fit_alignment([0, 1], [1, 2], 3.0), ([0, 1], [1, 2]))
        with self.assertRaisesRegex(ValueError, r'overruns decoded narration by 0\.500s'):
            audio.fit_alignment([0, 1], [1, 3.5], 3.0)
        # The timeline names the check that failed instead of a bare 'Invalid narration alignment'.
        al = self.fixture()
        al['end'][-1] = 30.5
        Path(self.ctx.r['GENERATING_AUDIO']['alignment_key']).write_text(json.dumps(al))
        with self.assertRaisesRegex(ValueError, r'Invalid narration alignment: ends at 30\.500s after 30\.000s of audio'):
            audio.timeline(self.ctx)
        al['end'][-1] = 30
        for key in ('start', 'end'):
            al[key][3], al[key][5] = al[key][5], al[key][3]
        Path(self.ctx.r['GENERATING_AUDIO']['alignment_key']).write_text(json.dumps(al))
        with self.assertRaisesRegex(ValueError, r'Invalid narration alignment: character times are out of order'):
            audio.timeline(self.ctx)

    def test_each_scene_narration_ending_in_mp3_padding_still_aligns(self):
        ctx = self.ctx
        ctx.pkg['production'] = {'plan':{}}
        raw = tone(5.95)
        def say(text,*args,**kwargs):
            st = [.04 + i*5.85/len(text) for i in range(len(text)+1)]
            ends = st[1:]
            ends[-1] = 5.99
            return raw,{'characters':list(text),'character_start_times_seconds':st[:-1],
                        'character_end_times_seconds':ends},{}
        def paid(ctx,name,provider,model,category,payload,units,call):
            return call()
        with patch.dict(sys.modules,{'lemo_worker.parallax.billing':SimpleNamespace(paid=paid)}), \
             patch.dict(os.environ,PARALLAX_MUSIC_LICENSE_ID='fixture-only'), \
             patch.object(audio.eleven,'tts_with_timestamps',say), \
             patch.object(audio.eleven,'sound_effect',lambda prompt,duration,model_id:(tone(duration,150),{})), \
             patch.object(audio.eleven,'music',lambda prompt,ms,model:(tone(ms/1000,520),{})):
            ctx.r['GENERATING_AUDIO'] = audio.prepare_audio(ctx)
        clock = audio.timeline(ctx)
        self.assertEqual(len(clock), len(ctx.scenes))
        for a, b in zip(clock, clock[1:]):
            self.assertLessEqual(a['words'][-1]['end'], b['start'] + 1e-9)

    def test_end_to_end_paid_units_alignment_music_sfx_ambience_mix_and_encode(self):
        ctx = self.ctx
        ctx.pkg['production'] = {'plan':{}}
        ctx.scenes[0]['overlay'] = {'kind':'title','text':'เมืองที่มืดลง'}
        calls = []
        def paid(ctx,name,provider,model,category,payload,units,call):
            calls.append((name,category,units))
            return call()
        raw = tone(5.95)
        def say(text,*args,**kwargs):
            st = [.04 + i*5.85/len(text) for i in range(len(text)+1)]
            return raw,{'characters':list(text),'character_start_times_seconds':st[:-1],
                        'character_end_times_seconds':st[1:]},{}
        def sound(prompt,duration,model_id):
            return tone(duration,150),{}
        def score(prompt,ms,model):
            return tone(ms/1000,520),{}
        with patch.dict(sys.modules,{'lemo_worker.parallax.billing':SimpleNamespace(paid=paid)}), \
             patch.dict(os.environ,PARALLAX_MUSIC_LICENSE_ID='fixture-only'), \
             patch.object(audio.eleven,'tts_with_timestamps',say), \
             patch.object(audio.eleven,'sound_effect',sound), patch.object(audio.eleven,'music',score):
            ctx.r['GENERATING_AUDIO'] = audio.prepare_audio(ctx)
        self.assertEqual(calls,[('audio:'+s['id'],'narration',len(s['text'])) for s in ctx.scenes]+[
            ('ambience:s0','sfx',5),('sfx:s1','sfx',2),('music','music',30)])
        clock = audio.timeline(ctx)
        clips=[]
        for i,s in enumerate(clock):
            frames=round(s['end']*30)-round(s['start']*30)
            original = picture(ctx,180,320,frames,30)
            target = ctx.path(str(i)+'.mp4')
            os.rename(original,target)
            os.rename(original+'.fg.png',target+'.fg.png')
            clips.append(target)
        output = ctx.path('final.mp4')
        with patch.dict(os.environ,PARALLAX_MUSIC_LICENSE_ID='changed'), self.assertRaisesRegex(ValueError,'rights'):
            audio.compose(ctx,clock,clips,output,size=(180,320))
        with patch.dict(os.environ,PARALLAX_MUSIC_LICENSE_ID='fixture-only'):
            qa = audio.compose(ctx,clock,clips,output,size=(180,320))
        self.assertEqual(qa['frames'],round(clock[-1]['end']*30))
        self.assertEqual(len(qa['mix']['cues']),2)
        self.assertEqual(qa['mix']['cues'][1]['start'],round(clock[1]['cue']*44100)/44100)
        self.assertTrue(qa['ok'])
        self.assertTrue(Path(output+'.join1.png').is_file())
        self.assertTrue(Path(output+'.srt').is_file())
