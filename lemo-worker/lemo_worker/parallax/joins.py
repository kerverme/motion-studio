"""Frame-conserving 2.5D editorial joins. Never interpret a user's filter text."""
import json
import math
import os
from pathlib import Path
import shutil
import subprocess

import cv2
import numpy as np

from .. import subtitles

SECONDS = {'cut': 0., 'match': 0., 'directional': .22, 'motion': .27, 'dissolve': .4, 'fade': .48,
           'depth_wipe': .48, 'occlusion': .55, 'push': .35, 'whip': .18, 'flash': .18,
           'iris': .42, 'blur': .34, 'parallax': .44, 'time_jump': .25, 'j_cut': .44, 'l_cut': .44}


def plan(scenes, clock, settings):
    fps = settings['fps']
    if fps not in (30, 60) or not scenes or [s['id'] for s in scenes] != [s['id'] for s in clock]:
        raise ValueError('Invalid composition clock')
    cuts = [round(s['start'] * fps) for s in clock] + [round(clock[-1]['end'] * fps)]
    lengths = [b-a for a, b in zip(cuts, cuts[1:])]
    if cuts[0] or min(lengths) < 1 or any(abs(a['end']-b['start']) > .001 for a,b in zip(clock,clock[1:])):
        raise ValueError('Invalid cut duration')
    joins = []
    for i, scene in enumerate(scenes[:-1]):
        mode = scene['transition'] if settings['transitions'] else 'cut'
        if mode not in SECONDS:
            raise ValueError('Invalid transition')
        r = min(round(SECONDS[mode] * fps / 2), lengths[i]//3, lengths[i+1]//3)
        if mode == 'flash' and any(j['transition'] == 'flash' and cuts[i+1] - j['frame'] < fps * 3 for j in joins):
            mode, r = 'cut', 0
        joins.append({'scene_id': scene['id'], 'transition': mode, 'frame': cuts[i+1], 'radius': r,
                      'direction': -1 if scene['camera'] == 'truck_left' else 1})
    return lengths, joins


def _warp(im, zoom=1., pan=0.):
    h, w = im.shape[:2]
    m = np.float32([[zoom, 0, (1-zoom)*w*.5+w*pan], [0, zoom, (1-zoom)*h*.5]])
    return cv2.warpAffine(im, m, (w,h), borderMode=cv2.BORDER_REFLECT_101)


def _blur(im, amount, horizontal=False):
    if amount < .5:
        return im
    h, w = im.shape[:2]
    if horizontal:
        return cv2.blur(im, (int(amount)*2+1, 1))
    small = cv2.resize(im, (max(1, int(w/amount)), max(1, int(h/amount))), interpolation=cv2.INTER_AREA)
    return cv2.resize(cv2.GaussianBlur(small, (5,5), .9), (w,h))


def _blend(a, b, mask):
    return cv2.blendLinear(a, b, 1-mask, mask)


def transition(a, b, join, t, foreground=None):
    """t=0..1. Edge exposures under a dissolve are handles, never extra frames."""
    mode, direction = join['transition'], join['direction']
    h, w = a.shape[:2]
    u = t*t*(3-2*t)
    envelope = math.sin(math.pi*t)**2
    if mode in ('cut','match'):
        # A match cut preserves the planned shared composition without a dissolve.
        return a if t < .5 else b
    if mode == 'j_cut':
        # Incoming voice leads the image. Animate the handle to avoid a freeze.
        return a if t < .5 else _warp(a, 1+.04*(2*t-1))
    if mode == 'l_cut':
        return b if t >= .5 else _warp(b, 1+.04*(1-2*t))
    if mode == 'fade':
        return cv2.addWeighted(a, (1-u)*(1-.78*envelope), b, u*(1-.78*envelope), 0)
    if mode == 'flash':
        # Single soft exposure bloom, never a full-white frame.
        return cv2.addWeighted(a, 1-u, b, u, 50*envelope)
    if mode == 'time_jump':
        frame = a if t < .5 else b
        mono = cv2.cvtColor(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY), cv2.COLOR_GRAY2BGR)
        return cv2.addWeighted(frame, 1-.85*envelope, mono, .85*envelope, 0)
    if mode == 'motion':
        return _warp(a, 1+.04*u, -direction*.02*u) if t < .5 else _warp(b, 1+.04*(1-u), direction*.02*(1-u))
    if mode in ('directional','whip'):
        x = .05 if mode == 'directional' else .16
        a = _warp(a, 1+x*u, -direction*x*u/2)
        b = _warp(b, 1+x*(1-u), direction*x*(1-u)/2)
        frame = cv2.addWeighted(a, 1-u, b, u, 0)
        return _blur(frame, w*.045*envelope, True) if mode == 'whip' else frame
    if mode == 'push':
        a = _warp(a, 1 + u*.35)
        b = _warp(b, 1 + (1-u)*.08)
    if mode == 'blur':
        return _blur(cv2.addWeighted(a, 1-u, b, u, 0), 1+envelope*w/42)
    if mode in ('iris', 'depth_wipe', 'occlusion', 'parallax'):
        y = np.linspace(-1, 1, h, dtype=np.float32)[:, None]
        x = np.linspace(-1, 1, w, dtype=np.float32)[None, :]
        if mode == 'iris':
            d = np.sqrt(x*x+y*y)/math.sqrt(2)
        elif mode == 'depth_wipe':
            a = _warp(a, 1+.13*u)
            d = .5 + (direction*x*.8 - y*.2)*.5
        elif mode == 'parallax':
            a = _warp(a, 1+.2*u, -direction*.09*u)
            b = _warp(b, 1+.08*(1-u), direction*.03*(1-u))
            d = .5 + (direction*x*.75 + np.sin(y*3.14)*.25)*.5
        else:
            if foreground is None:
                raise ValueError('Foreground missing for occlusion')
            d = np.broadcast_to(.5+direction*x*.5, (h,w))
        mask = np.clip((u*1.18-.09-d)*6+.5,0,1).astype(np.float32)
        image = _blend(a, b, mask)
        if mode == 'occlusion':
            # Foreground uses premultiplied colour before interpolation.
            move = np.float32([[1.25,0,w*(-.125+direction*(2*u-1)*1.15)],[0,1.25,-h*.125]])
            fg = cv2.warpAffine(foreground, move, (w,h))
            image = (fg[:,:,:3] + image*(1-fg[:,:,3:]/255.)).clip(0,255).astype(np.uint8)
        return image
    if mode not in ('dissolve','push'):
        raise ValueError('Invalid transition')
    return cv2.addWeighted(a, 1-u, b, u, 0)


def _frames(path, expected, fps, w, h, *, media_env=None):
    info = json.loads(subprocess.check_output(
        ['ffprobe','-v','error','-select_streams','v:0','-show_entries','stream=width,height,avg_frame_rate,nb_frames',
         '-of','json',path], env=media_env, timeout=20))['streams'][0]
    if (info['width'], info['height'], int(info['nb_frames']), info['avg_frame_rate']) != (w, h, expected, f'{fps}/1'):
        raise ValueError('Scene frames disagree with narration clock')
    cmd = ['ffmpeg','-nostdin','-v','error','-threads','1','-filter_threads','1','-i',path,'-an',
           '-fps_mode','passthrough','-pix_fmt','yuv420p','-f','rawvideo','-']
    count = w*h*3//2
    with subprocess.Popen(cmd, stdout=subprocess.PIPE, env=media_env) as proc:
        try:
            for _ in range(expected):
                raw = proc.stdout.read(count)
                if len(raw) != count:
                    raise ValueError('Truncated scene')
                yield raw
            if proc.stdout.read(1) or proc.wait(timeout=30):
                raise ValueError('Scene decoding failed')
        finally:
            if proc.poll() is None:
                proc.kill()


def _bgr(raw, w, h):
    return cv2.cvtColor(np.frombuffer(raw,np.uint8).reshape(h*3//2,w), cv2.COLOR_YUV2BGR_I420)


def _join(tail, head, join, clip, w, h, out):
    fg = None
    if join['transition'] == 'occlusion':
        fg = cv2.imread(str(clip)+'.fg.png', cv2.IMREAD_UNCHANGED)
        if fg is None or fg.shape != (h,w,4) or not fg[:,:,3].any():
            raise ValueError('Invalid foreground for occlusion')
        fg[:,:,:3] = np.rint(fg[:,:,:3]*(fg[:,:,3:].astype(np.float32)/255.)).astype(np.uint8)
    r = len(tail)
    left, right = _bgr(tail[-1],w,h), _bgr(head[0],w,h)
    for i in range(2*r):
        a = _bgr(tail[i],w,h) if i < r else left
        b = right if i < r else _bgr(head[i-r],w,h)
        frame = transition(a,b,join,(i+.5)/(2*r),fg)
        if i == r:
            if not cv2.imwrite(out+'.png',frame):
                raise ValueError('Transition preview unavailable')
        yield cv2.cvtColor(frame, cv2.COLOR_BGR2YUV_I420)


def _edit(clips, lengths, joins, fps, size, output, check):
    # At most two 0.275s handles are retained. The remainder stays planar YUV.
    w,h = size
    tail = []
    for i, path in enumerate(clips):
        if check:
            check()
        incoming = len(tail)
        outgoing = joins[i]['radius'] if i < len(joins) else 0
        frames = _frames(str(Path(path).resolve()), lengths[i], fps, w, h)
        try:
            if incoming:
                head = [next(frames) for _ in range(incoming)]
                yield from _join(tail,head,joins[i-1],clips[i-1],w,h,output+f'.join{i}')
                del head
            tail = []
            for k, raw in enumerate(frames, incoming):
                if k >= lengths[i]-outgoing:
                    tail.append(raw)
                else:
                    yield raw
        finally:
            frames.close()


def encode(clips, lengths, joins, fps, size, master, output, ass_text, folder, *, check=None):
    """No path interpolation in filter expressions. All names in filters are local constants."""
    w,h = size
    if len(clips)!=len(lengths) or w%2 or h%2 or not (0 < w <= 1080 and 0 < h <= 1920):
        raise ValueError('Invalid frame dimensions or clip count')
    cv2.setNumThreads(1)
    folder = Path(folder).resolve()
    folder.mkdir(exist_ok=True,parents=True)
    output = str(Path(output).resolve())
    args = ['ffmpeg','-nostdin','-loglevel','error','-y','-threads','1','-filter_threads','1',
            '-f','rawvideo','-pixel_format','yuv420p','-video_size',f'{w}x{h}','-framerate',str(fps),'-i','-',
            '-i',str(Path(master).resolve()),'-map','0:v:0','-map','1:a:0']
    if ass_text:
        fonts = folder / 'fonts'
        fonts.mkdir(exist_ok=True)
        shutil.copyfile(subtitles.FONT, fonts / subtitles.FONT.name)
        (folder / 'captions.ass').write_text(ass_text,encoding='utf8')
        args += ['-vf','setsar=1,ass=captions.ass:fontsdir=fonts']
    args += ['-c:v','libx264','-threads','2','-preset','veryfast','-crf','18','-pix_fmt','yuv420p',
             '-c:a','aac','-ar','44100','-b:a','192k','-movflags','+faststart',output]
    with subprocess.Popen(args,stdin=subprocess.PIPE,cwd=folder,
                          env={**os.environ,'XDG_CACHE_HOME':str(folder)}) as proc:
        try:
            for frame in _edit(clips,lengths,joins,fps,size,output,check):
                proc.stdin.write(frame)
            proc.stdin.close()
            if proc.wait(timeout=120):
                raise ValueError('Final encoding failed')
        finally:
            if proc.poll() is None:
                proc.kill()
