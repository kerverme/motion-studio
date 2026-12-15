"""Run in the isolated, secret-free builder only. The final worker has no browser."""
import hashlib
import json
from pathlib import Path
import subprocess as sp
import sys
import tempfile

ROOT = Path(__file__).resolve().parent
BANK = ROOT / 'bank'
sys.path.insert(0, str(ROOT.parent))
from motion_worker.hyperframes import PLATES, RUNTIME, TEMPLATE, VERSION


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def build():
    BANK.mkdir(exist_ok=True)
    lock = json.loads((ROOT / 'runtime.lock.json').read_text())
    manifest = {'version': lock['version'], 'runtime': lock['sha256'],
                'template': sha(ROOT / 'capture.cjs'), 'files': {}}
    if (lock['version'], lock['sha256'], manifest['template']) != (VERSION, RUNTIME, TEMPLATE):
        raise ValueError('Unreviewed HyperFrames template or player')
    for effect in ('focus', 'data', 'cinematic'):
        with tempfile.TemporaryDirectory(dir=BANK) as tmp:
            pngs = Path(tmp) / 'frames'
            mov = Path(tmp) / (effect + '.mov')
            with pngs.open('wb') as stream:
                sp.run(['node', ROOT / 'capture.cjs', effect], stdout=stream, check=True, timeout=75)
            sp.run(['ffmpeg', '-v', 'error', '-xerror', '-f', 'image2pipe', '-framerate', '30',
                    '-c:v', 'png', '-i', pngs, '-an', '-c:v', 'qtrle', '-pix_fmt', 'argb', mov],
                   timeout=40, check=True)
            info = json.loads(sp.check_output(['ffprobe', '-v', 'error', '-count_frames',
                '-show_streams', '-of', 'json', mov], timeout=20))['streams'][0]
            if (info['width'], info['height'], info['nb_read_frames'], info['pix_fmt']) != (540, 960, '45', 'argb'):
                raise ValueError('Bad capture dimensions or duration')
            manifest['files'][effect] = sha(mov)
            if manifest['files'][effect] != PLATES[effect]:
                raise ValueError(f'Unexpected {effect} pixels or container. Existing plate preserved.')
            mov.replace(BANK / mov.name)
            print(effect, 'captured and verified', flush=True)
    (BANK / 'manifest.json').write_text(json.dumps(manifest, sort_keys=True, indent=2))


if __name__ == '__main__':
    build()
