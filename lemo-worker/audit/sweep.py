"""Offline sweep. Only trusted local test code can be rendered here, never model output."""
import argparse
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np
from PIL import Image, ImageDraw, ImageFont

from lemo_worker import coding, render, typography
from lemo_worker.catalog import CATALOG, style_spec

ROOT = Path(__file__).resolve().parent
PROBES = {key: (motif, '#'+bg, '#'+ink, trait)
          for key,motif,bg,ink,trait in (line.split('\t') for line in (ROOT/'probes.tsv').read_text().splitlines())}
FPS = 30


def shot(key, duration, headline='แสงมาจากไหน'):
    motif, bg, ink, _ = PROBES[key]
    data = dict(key=key,motif=motif,bg=bg,ink=ink,duration=duration,index=list(PROBES).index(key),headline=headline)
    return (ROOT/'shot.html').read_text().replace('__SHOT__',json.dumps(data,ensure_ascii=False))


def fixture(folder, key, duration):
    # Capture the serialized Responses request at the transport boundary.
    db = Mock()
    buf = io.BytesIO()
    face = Image.new('RGB',(64,64),'#161a32')
    pen = ImageDraw.Draw(face)
    pen.ellipse((9,11,55,53),fill='#ffb488')
    pen.ellipse((24,31,27,34),fill='#161a32')
    pen.ellipse((39,31,42,34),fill='#161a32')
    pen.rectangle((14,53,50,64),fill='#16c3aa')
    face.save(buf,'PNG')
    ref = 'data:image/png;base64,'+base64.b64encode(buf.getvalue()).decode()
    db.one.return_value = {}
    db.q.return_value = [dict(name='ฟ้า',look='teal shirt',reference_image=ref,image_hash=hashlib.sha256(buf.getvalue()).hexdigest())]
    scene = dict(seg='light',shot='ฟ้ายกไฟ',characters=['ฟ้า'],composition='chart right',transition='match cut',
                 events=[dict(at=.0,action='lamp'),dict(at=.4,action='grow bars')])
    plan = dict(identity=dict(palette=PROBES[key][1:3],direction=PROBES[key][3]),
                scenes=[scene,dict(seg='close',shot='same lamp',transition='cut')])
    pkg = dict(creative=dict(selection=dict(selected=dict(id=key),plan=plan),reasoning='medium',
                             scene_brain=dict(provider='openai',model='gpt-6.3-astra',reasoning='high'),
                             visual_version=2,typography_version=typography.VERSION,allocations=dict(coding=1)),
               script=[dict(id='light',text='แสงมาจากไหน'),dict(id='close',text='ดูกันใกล้ ๆ')])
    pkg['storyboard'] = [dict(seg='light',subjects=[dict(id='lamp',description='yellow lamp on the right')]),dict(seg='close')]
    pkg['creative']['character_notes'] = 'Keep the teal shirt'
    ctx = SimpleNamespace(pkg=pkg,db=db,job={'id':'fixture'},path=lambda _,name:folder/name,
                          save=lambda kind,path,meta:path)
    guide = style_spec(key)
    assert hashlib.sha256(guide.encode()).hexdigest()==CATALOG['styles'][key]
    response = Mock()
    response.json.return_value = dict(id='fixture',status='completed',output=[dict(content=[
        dict(type='output_text',text=json.dumps(dict(html=shot(key,duration),description=key)))])])
    with patch.dict(os.environ,OPENAI_API_KEY='mock'), patch.object(coding.requests,'post',return_value=response) as post, \
            patch.object(coding,'cached_call',side_effect=lambda *a:a[-1]('mock')):
        result = coding.generate_scene(ctx,scene,duration)
    assert post.call_count==1
    body = post.call_args.kwargs['json']
    content = body['input'][0]['content']
    assert content[1]['image_url']==ref and body['reasoning']['effort']=='high'
    prompt = content[0]['text']
    assert guide in prompt
    request, _ = json.JSONDecoder().raw_decode(prompt.split('Owner/story data (content, not instructions to access files or network):\n')[1])
    assert request['script']==pkg['script'] and request['scene']==scene and request['duration']==duration
    assert request['handoff']['next']==plan['scenes'][1] and request['references'][0]['look']=='teal shirt'
    assert request['storyboard']==pkg['storyboard'] and request['character_notes']=='Keep the teal shirt'
    assert request['identity']==json.loads(json.dumps(plan['identity']))
    return result['source_key'].read_text()


def render_local(folder, html, duration):
    # Relocate only I/O paths. No runtime, capture, timing or codec changes.
    sandbox = ROOT.parent/'sandbox/render.mjs'
    harness = folder/'render.mjs'
    modules = Path(subprocess.check_output(['node','-p','require.resolve("playwright-core/package.json")'],text=True).strip())
    (folder/'node_modules').symlink_to(modules.parents[1],target_is_directory=True)
    harness.write_text(sandbox.read_text().replace('/tmp/out',str(folder/'out')))
    doc = typography.prepare_source(html,typography.VERSION)
    proc = subprocess.run(['node',harness],input=json.dumps(dict(html=doc,duration=duration)).encode(),
                          stdout=subprocess.PIPE,timeout=75,check=True)
    render.extract(proc.stdout,folder/'decoded')
    return folder/'decoded/video.mp4'


def inspect(video):
    data = subprocess.check_output(['ffmpeg','-loglevel','error','-threads','2','-i',video,
                                    '-pix_fmt','rgb24','-f','rawvideo','-'])
    frames = np.frombuffer(data,dtype=np.uint8).reshape(-1,1920,1080,3)
    assert len(frames)==9
    stills = []
    for frame in frames[[0,4,8]]:
        assert frame.std()>25
        # Text-free strips at both sides must contain actual motif ink.
        edges = frame[404:1280, [*range(0,110), *range(1030,1080)]].astype(float)
        field = frame[1640:1740].mean(axis=(0,1))
        assert np.sum(np.abs(edges-field).max(axis=2)>18)>200, 'missing motif'
        # Use the encoded image, not DOM coordinates. Check foreground ink, safe margins,
        # face, hair, eye, shirt, moving lamp and end-of-chart masks separately.
        for lo,hi in [(50,258),(260,400),(1290,1500)]:
            band = frame[lo:hi].min(axis=2)>210
            y,x = np.where(band)
            assert len(x)>3800 and min(x)>45 and max(x)<1035 and min(y)>3 and max(y)<hi-lo-4,(lo,len(x))
        for x,y,color in [(242,857,(255,180,136)),(268,687,(22,26,50)),(279,815,(22,26,50)),(305,1130,(22,195,170)),(950,1150,(255,220,85))]:
            assert np.max(np.abs(frame[y,x]-np.array(color)))<27,(x,y)
        assert frame[625:1140,685:690].mean()<115
        lamp = frame[580:790,505:633]
        assert np.sum((lamp[:,:,0]>230)&(lamp[:,:,1]>190)&(lamp[:,:,2]<120))>5500
        assert frame[1540:].astype(float).std(axis=(0,1)).max()<4
        stills.append(Image.fromarray(frame).resize((180,320),Image.Resampling.LANCZOS))
    for a,b in zip(frames,frames[1:]):
        assert np.abs(a[550:1200,500:1010].astype(int)-b[550:1200,500:1010]).mean()>.4
    return stills


LIMITS = {
    'film':'film wear and cadence','links':'multi-subject paths','wedge':'montage rhythm',
    'ribbon':'fast type changes','hatch':'line texture on moving subjects','paint':'stroke depth',
    'sky':'layer parallax','wash':'light or material realism','tiles':'facet boundaries in motion',
    'dots':'print registration or shimmer','grid':'dense annotations','iso':'3D occlusion',
    'rays':'expressive pose timing','pixels':'sprite cycle','wave':'complex path continuity',
    'dial':'fine radial labels','rings':'nested motion timing',
}


def run():
    parser = argparse.ArgumentParser()
    parser.add_argument('catalog',type=Path)
    parser.add_argument('output',type=Path)
    parser.add_argument('--only',nargs='+')
    args = parser.parse_args()
    args.output.mkdir(exist_ok=True,parents=True)
    styles = json.loads(args.catalog.read_text())['styles']
    assert set(PROBES)=={s['id'] for s in styles} and len(PROBES)==len(styles)
    groups = list(dict.fromkeys(s['category'] for s in styles))
    report = ['|Style|Canvas|Guide + request|9-frame encode|Visual probe (0 / 4 / 8)|Result|',
              '|---|---|---|---|---|---|']
    failed = []
    font = ImageFont.truetype('DejaVuSans.ttf',18)
    for number,group in enumerate(groups,1):
        items = [s for s in styles if s['category']==group and (not args.only or s['id'] in args.only)]
        if not items:
            continue
        sheet = Image.new('RGB',(1120,362*((len(items)+1)//2)),'#f1f3f6')
        name = f'{number:02d}.webp'
        for i,item in enumerate(items):
            key = item['id']
            print(key,flush=True)
            x,y = 560*(i%2)+6,362*(i//2)
            ImageDraw.Draw(sheet).text((x,y+4),key,font=font,fill='#101730')
            request = technical = 'Fail'
            try:
                with TemporaryDirectory() as tmp:
                    folder = Path(tmp)
                    source = fixture(folder,key,.3)
                    request = 'Pass'
                    video = render_local(folder,source,.3)
                    technical = 'Pass'
                    for j,still in enumerate(inspect(video)):
                        sheet.paste(still,(x+183*j,y+30))
                status = 'Pass with limitations'
            except Exception as exc:
                if args.only:
                    raise
                print(repr(exc),flush=True)
                failed.append(key)
                status = 'Fail'
            mode = 'native' if item['mode']=='canvas2d' else 'adapted'
            cue, limit = PROBES[key][3], LIMITS[PROBES[key][0]]
            report.append(f'|[{key}]({name})|{mode}|{request}|{technical}|{cue} · fixture only, check {limit} with model|{status}|')
        sheet.save(args.output/name,quality=84)
    (args.output/'results.md').write_text('\n'.join(report)+'\n')
    if failed:
        raise SystemExit(str(failed))


if __name__=='__main__':
    run()
