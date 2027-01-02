"""Small pictures of a rendered scene, for the drawing brain to look at."""
import base64
import math
import subprocess
from pathlib import Path

# Parts of the scene from its first frame to its last. Layers drift, so late frames matter as much as early ones.
MOMENTS = (0, .1, .25, .4, .55, .7, .85, 1)


def moments(duration):
    """Times of real frames of the full render."""
    last = math.ceil(duration * 30) - 1
    return [frame / 30 for frame in sorted({round(last * part) for part in MOMENTS})]


def extract(video, folder, times):
    """The frames of a scene movie at these times, 540 pixels wide."""
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    chosen = '+'.join(f'eq(n,{round(time * 30)})' for time in times)
    # Every chosen frame is written whatever its time is. Otherwise ffmpeg fills or leaves out pictures until they fit a frame rate.
    subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', str(video), '-vf', f"select='{chosen}',scale=540:-2", '-fps_mode', 'passthrough',
                    '-q:v', '3', str(folder / 'frame-%d.jpg')], check=True, capture_output=True, timeout=60)
    return [folder / f'frame-{i + 1}.jpg' for i in range(len(times))]


def picture(path):
    """One frame as a part of a drawing request."""
    return {'reference_image': 'data:image/jpeg;base64,' + base64.b64encode(path.read_bytes()).decode()}
