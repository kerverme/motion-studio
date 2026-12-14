"""Offline end-to-end private trial. Only disposable local Postgres is allowed."""
import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

url = os.environ['LEMO_TEST_DATABASE_URL']
parsed = urlsplit(url)
if parsed.hostname not in ('127.0.0.1', 'localhost') or parsed.path != '/lemo_test' or parsed.query:
    raise RuntimeError('Invalid fixture database')
base = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(base / 'worker'), str(base / 'lemo-worker')]
with tempfile.TemporaryDirectory() as tmp:
    os.environ.update(DATABASE_URL=url, PARALLAX_ENABLED='true', PARALLAX_PRODUCTION='false',
                      MOTION_DEFAULT_VOICE_ID='fixture', MOTION_WORKDIR=tmp, BUCKET='local', ELEVENLABS_API_KEY='fixture')
    import requests
    from motion_worker.db import DB
    from motion_worker.storage import LocalStorage
    from lemo_worker import main
    from lemo_worker.parallax import trial, production
    from parallax_fixture import artwork

    def fail(*args, **kwargs):
        raise AssertionError('No external calls')

    requests.Session.request = trial.images._request = fail
    trial.images.probe = lambda: {'available': True}
    work = Path(tmp) / 'art'
    artwork(trial._scene(), work)
    events = []
    mode = sys.argv[1]
    bucket = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(tmp) / 'store'

    def images(prompt, refs, tier, mode, paths):
        events.append(mode)
        if mode == 'main' and sys.argv[1] == 'payment':
            raise trial.images.ImageProviderError('http_402', uncertain=True)
        if mode == 'decompose' and sys.argv[1] == 'timeout':
            raise trial.images.ImageProviderError('timeout', uncertain=True)
        for dest in paths:
            shutil.copyfile(work / Path(dest).name, dest)
        return {'outputs': len(paths)}

    def voice(text, voice_id, model, language):
        events.append('voice')
        assert text == trial.TEXT and model == 'eleven_v4' and language == 'th'
        data = subprocess.check_output(['ffmpeg', '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i',
                                        'sine=frequency=330:duration=4', '-q:a', '4', '-f', 'mp3', '-'])
        tick = 3.8 / len(text)
        return data, {'characters': list(text), 'character_start_times_seconds': [i*tick for i in range(len(text))],
                      'character_end_times_seconds': [(i+1)*tick for i in range(len(text))]}, {'character_cost': len(text)}

    trial.images.generate = images
    trial.eleven.tts_with_timestamps = voice
    db = DB()
    assert production.claim(db, 'full') is None
    job = trial.claim(db, 'trial')
    assert job and trial.claim(db, 'trial2') is None
    assert job['package']['trial']['voiceHash'] == hashlib.sha256(b'fixture').hexdigest()
    if mode == 'damaged':
        for f in bucket.rglob('*.mp3'):
            f.write_bytes(b'bad checksum')
    main.run_claimed_job(db, LocalStorage(str(bucket)), job)
    result = db.one('SELECT status,result,error FROM jobs WHERE id=%s', (job['id'],))
    expected = {'payment': ['voice', 'main'], 'recover': ['main', 'decompose'], 'damaged': []}
    assert events == expected.get(mode, ['voice', 'main', 'decompose']), (result, events)
    assert trial.claim(db, 'trial3') is None
    if mode == 'payment':
        assert result['result']['errors'] == {'main': 'http_402'}, result
    elif mode == 'damaged':
        assert result['result']['errors'] == {'restore': 'ValueError'}, result
    elif mode == 'timeout':
        assert result['result']['errors'] == {'decompose': 'timeout'}, result
    else:
        assert result['status'] == 'TRIAL_DONE', result
        print(result)
