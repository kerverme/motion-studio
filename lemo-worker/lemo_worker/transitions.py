"""Frame-accurate Lemo joins. Transition belongs to the outgoing storyboard shot."""
import json
import math
import subprocess
from pathlib import Path

FPS = 30
VERSION = 2


def frame(seconds):
    # At exact half frames round consistently. Banker's rounding can assign
    # four output frames to a three-frame scene between 4.5 and 7.5.
    return math.floor(FPS*seconds+.5+1e-8)


def boundaries(timing):
    return [0, *(frame(s['s']) for s in timing['timeline'][1:]), frame(timing['end'])]


def joins(scenes, timing):
    cuts = boundaries(timing)
    lengths = [b-a for a,b in zip(cuts,cuts[1:])]
    if not scenes or len(scenes)!=len(lengths) or min(lengths)<1:
        raise ValueError('ช่วงฉากไม่ตรงกับไทม์ไลน์หรือสั้นกว่าหนึ่งเฟรม')
    radii = [0]
    for i, scene in enumerate(scenes[:-1]):
        # Free text in historical boards is descriptive, never executable filter syntax.
        mode = str(scene.get('transition','')).strip().lower()
        r = min(4, lengths[i]//3, lengths[i+1]//3)
        radii.append(r if mode in ('dissolve','cross dissolve','crossfade','ละลายภาพ') and r>=2 else 0)
    return cuts, radii+[0]


def inputs(parts, scenes, timing, again=0):
    """`again`: the last frames during which the film dissolves into its own first picture, for a clip that plays in a loop."""
    cuts, radii = joins(scenes, timing)
    if len(parts)!=len(scenes):
        raise ValueError('Missing scene video')
    args = ['-filter_complex_threads','2']
    graph = []
    # Extend ONLY the edge exposure under the other shot. Each real source frame
    # still lands at its original timeline time. xfade consumes the two handles.
    for i, part in enumerate(parts):
        args.extend(['-threads','1','-i',str(Path(part).resolve())])
        head, tail = radii[i:i+2]
        length = cuts[i+1]-cuts[i]
        graph.append(f'[{i}:v]trim=end_frame={length},setsar=1,'
                     f'tpad=start={head}:stop={tail}:start_mode=clone:stop_mode=clone,'
                     f'settb=1/{FPS},setpts=N,fps=30[s{i}]')
    stream = 's0'
    for i, r in enumerate(radii[1:-1],1):
        op = (f'xfade=transition=fade:duration={2*r/FPS:.8f}:offset={(cuts[i]-r)/FPS:.8f}'
              if r else 'concat=n=2:v=1:a=0')
        graph.append(f'[{stream}][s{i}]{op},settb=1/{FPS},setpts=N,fps=30[j{i}]')
        stream = f'j{i}'
    if again:
        graph.append(f'[0:v]trim=end_frame=1,setsar=1,loop={again-1}:1,settb=1/{FPS},setpts=N,fps=30[opening]')
        graph.append(f'[{stream}][opening]xfade=transition=fade:duration={again/FPS:.8f}:offset={(cuts[-1]-again)/FPS:.8f},settb=1/{FPS},setpts=N,fps=30[film]')
        stream = 'film'
    return args, ';'.join(graph)+f';[{stream}]'


def verify(video, timing):
    info = json.loads(subprocess.check_output([
        'ffprobe','-v','error','-select_streams','v:0','-show_entries',
        'stream=nb_frames,avg_frame_rate,duration','-of','json',video],timeout=30))['streams'][0]
    if (int(info['nb_frames'])!=boundaries(timing)[-1] or info['avg_frame_rate']!='30/1'
            or abs(float(info['duration'])-timing['end'])>0.017):
        raise ValueError('จำนวนเฟรมวิดีโอไม่ตรงกับไทม์ไลน์ที่อนุมัติ')
