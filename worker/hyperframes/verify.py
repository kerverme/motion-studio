"""CI preflight on the isolated staging build. No credentials required."""
import hashlib
import json
from pathlib import Path
import subprocess as sp
import sys
from tempfile import TemporaryDirectory

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root))
from motion_worker import hyperframes as hf


def verify():
    lock = json.loads((root / 'hyperframes' / 'runtime.lock.json').read_text())
    if (lock['version'] != hf.VERSION or lock['sha256'] != hf.RUNTIME or
            hashlib.sha256((root/'hyperframes'/'capture.cjs').read_bytes()).hexdigest() != hf.TEMPLATE):
        raise ValueError('Capture or player changed. Rebuild and review the motion bank first.')
    with TemporaryDirectory() as d:
        source = Path(d) / 'base.mp4'
        sp.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=#24354e:size=1080x1920:rate=30',
                '-frames:v', '60', '-c:v', 'libx264', '-threads', '2', '-pix_fmt', 'yuv420p', source],
               check=True, env=hf.MEDIA_ENV, timeout=60)
        hashes = set()
        for effect in hf.EFFECTS:
            plan = dict(feature='classic', version=hf.VERSION, renderer='hybrid', effect=effect)
            output = hf.apply(source, Path(d)/(effect+'.mp4'), plan)
            pixels = sp.check_output(['ffmpeg','-v','error','-threads','1','-i',output,
                '-vf','scale=180:320,format=gray','-f','rawvideo','pipe:1'],env=hf.MEDIA_ENV,timeout=60)
            stride = 180*320
            if len(pixels) != 60*stride:
                raise ValueError('Incorrect decoded frame count')
            samples = [pixels[i*stride:(i+1)*stride] for i in range(60)]
            if len(set(samples[1:40])) < 20 or max(samples[-1])-min(samples[-1])>2:
                raise ValueError('Effect is static or persists beyond cue')
            hashes.add(hashlib.sha256(pixels).hexdigest())
            print(effect, 'PASS · 60 frames · motion and clean tail')
        if len(hashes) != len(hf.EFFECTS):
            raise ValueError('Duplicate effect captures')


if __name__ == '__main__':
    verify()
