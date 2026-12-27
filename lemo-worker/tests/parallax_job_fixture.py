"""Run only from parallax-routes.test.ts against an isolated, migrated PostgreSQL test DB."""
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import traceback
from urllib.parse import urlsplit
from uuid import UUID

attempt, draft_id = sys.argv[1:]
url = os.environ['LEMO_TEST_DATABASE_URL']
db_url = urlsplit(url)
if (db_url.hostname not in ('127.0.0.1', 'localhost') or db_url.path != '/lemo_test'
        or db_url.query or attempt not in ('first', 'redeliver', 'repair')):
    raise RuntimeError('Expected local test database')
root = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(root / 'worker'), str(root / 'lemo-worker')]
work = Path(tempfile.gettempdir()) / ('px-pg-' + str(UUID(draft_id)))
if attempt == 'first':
    work.mkdir(mode=0o700)
if work.is_symlink() or not work.is_dir() or work.stat().st_uid != os.getuid():
    raise RuntimeError('Invalid test directory')
os.environ.update(DATABASE_URL=url, PARALLAX_ENABLED='true', PARALLAX_PRODUCTION='true',
                  PARALLAX_MUSIC_LICENSE_ID='synthetic', MOTION_WORKDIR=str(work),
                  OPENAI_API_KEY='fixture', MOTION_INTERNAL_TOKEN='fixture')
import requests
from motion_worker.db import DB, ClaimLost
from motion_worker.pipeline import Ctx
from motion_worker.storage import LocalStorage
from lemo_worker.parallax import production, billing, audio, director, images, delivery
from parallax_fixture import artwork


def unexpected(*args, **kwargs):
    raise AssertionError('Unexpected network request')


requests.Session.request = unexpected
images._request = unexpected
db = DB()
store = LocalStorage(str(work / 'store'))
db.q("INSERT INTO integrations(provider,data) VALUES('google_drive','{}') ON CONFLICT DO NOTHING")
job = production.claim(db, 'first')
latency=db.one("SELECT EXTRACT(epoch FROM (updated_at-created_at)) AS seconds FROM jobs WHERE id=%s",(job['id'],))
print('local queue seconds from owner approval incl cancel and resume',float(latency['seconds']))
assert job and job['package']['creative']['draft_id'] == draft_id
assert production.claim(db, 'other') is None
stale = Ctx(db, store, job)
db.q("UPDATE jobs SET locked_until=now()-interval '1 minute' WHERE id=%s", (job['id'],))
job = production.claim(db, 'restart')
try:
    billing.live(stale)
    raise AssertionError('Stale worker could continue')
except ClaimLost:
    pass
scenes = {s['id']: s for s in job['package']['parallax']['scenes']}
outputs = []


def generate(prompt, refs, resolution, mode, paths):
    for dest in paths:
        path = Path(dest)
        sid = path.parent.name
        folder = work / 'art' / sid
        if not (folder / 'main.png').exists():
            artwork({**scenes[sid], 'fixture_index': int(sid[1:])-1}, folder, resolution)
        shutil.copyfile(folder / path.name, path)
        outputs.append((sid, path.name))
    return {'outputs': len(paths)}


def tone(seconds):
    return subprocess.check_output(['ffmpeg', '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i',
                                    f'sine=frequency=330:duration={seconds}', '-q:a', '4', '-f', 'mp3', '-'])


def voice(text, *args, **kwargs):
    tick = 4.8 / len(text)
    return tone(5), {'characters': list(text),
                     'character_start_times_seconds': [i*tick for i in range(len(text))],
                     'character_end_times_seconds': [(i+1)*tick for i in range(len(text))]}, {}


class FakeDrive:
    def find(self, name):
        return None

    def folder(self, name, parent=None):
        return {'id': name, 'webViewLink': 'https://drive.google.com/drive/folders/local'}

    def upload(self, path, name, parent, mime):
        if attempt == 'first' and name == 'qa.json':
            return {'id': name, 'verified': False}
        return {'id': name, 'verified': True, 'size': os.stat(path).st_size,
                'md5Checksum': hashlib.md5(Path(path).read_bytes()).hexdigest()}


production.capabilities = lambda: {'ready': True, 'image': {'available': True}, 'music': True}
director.request = lambda *a: {'art': {'direction': 'A Thai paper boat', 'groups': ['sky','boat','reeds']}, 'usage': {}}
images.generate = generate
audio.eleven.tts_with_timestamps = voice
audio.eleven.sound_effect = lambda prompt, seconds, **k: (tone(seconds), {})
audio.eleven.music = lambda prompt, ms, model: (tone(ms/1000), {})
delivery.Drive = FakeDrive
produce = production.produce


def small(ctx):
    try:
        produce(ctx, size=(180, 320))
    except Exception:
        if attempt != 'first' or sys.exc_info()[1].args != ('Drive verification failed',):
            traceback.print_exc()
        raise


production.produce = small
if attempt == 'redeliver':
    images.generate = director.request = audio.eleven.tts_with_timestamps = unexpected
    audio.eleven.sound_effect = audio.eleven.music = unexpected
    from lemo_worker.parallax import renderer
    renderer.render_scene = unexpected
production.run(Ctx(db, store, job))
row = db.one('SELECT status,error,qa_report,result FROM jobs WHERE id=%s', (job['id'],))
if attempt == 'first':
    assert row['status']=='FAILED' and row['error']=='delivery · RuntimeError', row['error']
    assert len(outputs)==24
    assert db.one('SELECT count(*) n FROM publication_handoffs WHERE job_id=%s',(job['id'],))['n']==0
    print('unverified Drive receipt blocked handoff, images',len(outputs))
    db.conn.close()
    sys.exit(0)
assert row['status'] == 'READY_TO_POST', row['error']
assert row['qa_report']['video']['ok'] and len(row['result']['files']) >= 15
calls = db.q('SELECT status FROM creative_calls WHERE job_id=%s', (job['id'],))
assert all(c['status']=='complete' for c in calls)
if attempt=='redeliver':
    assert not outputs and len(calls)==42
else:
    assert outputs==[('s01','l2.png')] and len(calls)==1
assert db.one('SELECT count(*) n FROM publication_handoffs WHERE job_id=%s', (job['id'],))['n']==1
print(attempt, 'cumulative mock receipts for this job', len(calls), 'images', len(outputs), 'files', len(row['result']['files']))
db.conn.close()
if attempt=='repair':
    shutil.rmtree(work)
