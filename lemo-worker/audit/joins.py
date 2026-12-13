"""Regenerate both MP4s from identical checkpoint clips and offline speech + SFX."""
import json
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np

from sweep import shot, render_local
from lemo_worker import render, subtitles, transitions

TIMES = [0, 1.41, 2.82, 3.10, 4.54]
PLAN = [dict(seg=str(i),transition=t) for i,t in enumerate(['dissolve','cut','match cut','cut'])]


def media(*args):
    return subprocess.check_output(['ffmpeg','-v','error','-y',*args])


def encode(folder, assets, timing, precise):
    def path(*parts):
        p = folder.joinpath(*parts)
        p.parent.mkdir(parents=True,exist_ok=True)
        return str(p)
    creative = dict(selection=dict(plan=dict(scenes=PLAN,identity={})), allocations={'compute':1})
    if precise:
        creative['visual_version'] = 2
    stages = dict(LEMO_RENDER=dict(scenes=assets),BUILDING_TIMELINE={'timeline_key':'approved'},
                  GENERATING_AUDIO=dict(narration_key='voice.mp3',sfx={'bell':'bell.mp3'}),
                  CAPTION_REPAIR=dict(version=subtitles.VERSION))
    ctx = SimpleNamespace(pkg=dict(creative=creative,script=[s['phrases'][0] for s in timing['timeline']]),r=stages,path=path,dir=str(folder),
                          fetch=lambda key,local:shutil.copyfile(str(folder.parent/key),local),
                          save=lambda kind,local,**kw:local,store=Mock(),db=Mock(),job={'id':'fixture'})
    with patch.object(render.pipeline,'load_timeline',return_value=timing), \
            patch('requests.post',side_effect=AssertionError('unexpected POST')), \
            patch.object(render,'remote_render',side_effect=AssertionError('unexpected executor')):
        if not precise:
            return render.stage_recompose(ctx)['final_key']
        # Restore completed, versioned checkpoints through the ordinary production stage.
        for i, _, _, identity in render.scene_specs(ctx,timing):
            assets[i]['identity'] = identity
        forbidden = Mock(side_effect=AssertionError('paid call while restoring completed scene'))
        def compose(key,provider,model,category,payload,cap,operation):
            assert (provider,model,category)==('infrastructure','ffmpeg','compute')
            return operation(None)
        with patch.object(render,'Ledger') as ledger:
            ledger.return_value.execute.side_effect = compose
            result = render.stage_render(ctx,render=forbidden,code=forbidden)
            forbidden.assert_not_called()
            ledger.return_value.execute.assert_called_once()
            return result['final_key']


def checks(file):
    probe = json.loads(subprocess.check_output(['ffprobe','-v','error','-select_streams','v',
        '-show_entries','frame=best_effort_timestamp_time','-of','json',file]))
    pts = np.array([float(f['best_effort_timestamp_time']) for f in probe['frames']])
    assert abs(np.diff(pts)-1/30).max()<.00001
    raw = media('-i',file,'-vf','scale=180:320','-f','rawvideo','-pix_fmt','rgb24','pipe:1')
    frames = np.frombuffer(raw,dtype='uint8').reshape(-1,320,180,3).astype(float)
    assert len(frames)==len(pts) and frames.std(axis=(1,2,3)).min()>25
    # Region above the captions. Compare full spatial changes and flat background.
    change = np.abs(np.diff(frames[:,:253],axis=0)).mean(axis=(1,2,3))
    assert change.min()>.01
    bg = frames[:,:10].mean(axis=(1,2))
    delta = np.linalg.norm(np.diff(bg,axis=0),axis=1)
    audio = np.frombuffer(media('-i',file,'-vn','-ac','1','-ar','16000','-f','f32le','pipe:1'),dtype='float32')
    assert abs(len(audio)/16000-TIMES[-1])<.05
    for t in TIMES[1:3]:
        start = int(t*16000)
        # 1.9 kHz cue survives AAC and speech ducking, within one video frame.
        section = audio[start-1600:start+2400].reshape(-1,400)
        amp = abs(np.fft.rfft(section,axis=1))[:,47:49].sum(axis=1)
        assert amp[4:7].max()>amp[:3].mean()*2
    assert audio[2400:12000].std()>.005
    print(Path(file).name,len(pts),'frames, audio',len(audio)/16000,'s, min frame MAD',round(change.min(),3),
          'peak RGB jump near dissolve',round(delta[36:48].max(),2),'hard cut',delta.argmax()+1)
    return frames,delta,audio


def main(output):
    output.mkdir(parents=True,exist_ok=True)
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        media('-f','lavfi','-i',"flite=text='Watch the light. Follow the three bars. Look at the graph.':voice=slt",
              '-af','apad','-t',str(TIMES[-1]),str(root/'voice.mp3'))
        media('-f','lavfi','-i','sine=frequency=1900:duration=0.09','-af','afade=t=out:d=0.09',str(root/'bell.mp3'))
        timing = dict(timeline=[],end=TIMES[-1],cues=[dict(sfx='bell',gain=.55,t=t) for t in TIMES[1:3]])
        assets = []
        for i,(key,text) in enumerate(zip(['blueprint','paper-lantern','swiss-motion','swiss-motion'],
                                        ['มองที่แสง','ตามดูทั้งสามแท่ง','แล้ว','ดูกราฟกัน'])):
            start,end = TIMES[i:i+2]
            folder = root/str(i)
            folder.mkdir()
            src = shot(key,end-start,'แสงและข้อมูล' if i<2 else 'อ่านกราฟ')
            # The host, lamp and chart move continuously across the matched handoff.
            src = src.replace('const p=t/duration;',f'const p=(t+{start if i<2 else start-2.82})/{2.82 if i<2 else 1.72};')
            clip = render_local(folder,src,end-start)
            assets.append(dict(seg=str(i),identity=str(i),video_key=str(clip.relative_to(root))))
            words = [dict(s=start,e=end,w=text)]
            timing['timeline'].append(dict(s=start,phrases=[dict(text=text,s=start,e=end,words=words)]))
        print('boundaries and handles',transitions.joins(PLAN,timing))
        for version in ('before','after'):
            file = encode(root/version,assets,timing,version=='after')
            shutil.copyfile(file,output/(version+'.mp4'))
    before,d1,v1 = checks(output/'before.mp4')
    after,d2,v2 = checks(output/'after.mp4')
    assert len(after)==136 and d2.argmax()+1==85
    assert d2[36:48].max()<.35*d1[36:48].max()
    assert d2[84]>30 and d2[92]<4
    assert np.max(np.abs(v1-v2))<.001
    # Both runs must have exactly the same timed Thai overlays despite the shifted cuts.
    n = min(len(before),len(after))
    assert np.mean(abs(before[:n,257:290]-after[:n,257:290]))<4
    for cut in (42,85,93):
        assert np.mean(abs(after[cut,260:290]-after[cut-1,260:290]))>1
    print('PASS · checkpoint inputs only, no generation or executor calls')


if __name__=='__main__':
    main(Path(sys.argv[1]))
