"""Offline end-to-end private trial. Only disposable local Postgres is allowed."""
import base64
import hashlib
import json
import os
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
                      MOTION_DEFAULT_VOICE_ID='fixture', MOTION_WORKDIR=tmp, BUCKET='local', ELEVENLABS_API_KEY='fixture',
                      GEMINI_API_KEY='fixture')
    import requests
    from motion_worker.db import DB
    from motion_worker.storage import LocalStorage
    from lemo_worker import main
    from lemo_worker.parallax import trial, production
    from parallax_fixture import artwork

    def fail(*args, **kwargs):
        raise AssertionError('No external calls')

    requests.Session.request = fail
    work = Path(tmp) / 'art'
    artwork(trial._scene(), work)
    events = []
    mode = sys.argv[1]
    bucket = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(tmp) / 'store'

    def google(key, body=None, max_bytes=None):
        # Exercise the real adapter up to its TLS boundary. No network fallback.
        assert key == 'fixture'
        if body is None:
            return {'name': 'models/' + trial.images.MODEL, 'supportedGenerationMethods': ['generateContent']}
        payload = json.loads(body)
        split = len(payload['input']) == 2
        events.append('decompose' if split else 'main')
        assert payload['generation_config'] == {'thinking_level': 'high' if split else 'medium'}
        if not split and mode == 'payment':
            raise trial.images.ImageProviderError('http_402', uncertain=True)
        if not split and mode == 'rejected':
            raise trial.images.ImageProviderError('http_400')
        if split and mode == 'timeout':
            raise trial.images.ImageProviderError('timeout', uncertain=True)
        files = ['l1.png', 'l2.png', 'l3.png', 'l4.png'] if split else ['main.png']
        blocks = [{'type': 'image', 'mime_type': 'image/png',
                   'data': base64.b64encode((work / f).read_bytes()).decode()} for f in files]
        return {'model': trial.images.MODEL, 'status': 'completed',
                'steps': [{'type': 'model_output', 'content': blocks}]}

    def voice(text, voice_id, model, language):
        events.append('voice')
        assert text == trial.TEXT and model == 'eleven_v4' and language == 'th'
        data = subprocess.check_output(['ffmpeg', '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i',
                                        'sine=frequency=330:duration=4', '-q:a', '4', '-f', 'mp3', '-'])
        tick = 3.8 / len(text)
        # As ElevenLabs does, the last character ends at the end of the encoded MP3 stream,
        # which runs past the decoded audio by up to about 0.1 s (encoder padding).
        ends = [(i+1)*tick for i in range(len(text))]
        ends[-1] = 4.12
        return data, {'characters': list(text), 'character_start_times_seconds': [i*tick for i in range(len(text))],
                      'character_end_times_seconds': ends}, {'character_cost': len(text)}

    trial.images._request = google
    trial.eleven.tts_with_timestamps = voice
    if mode == 'renderfail':
        # Composition fails after every paid input was saved.
        def broken(*args, **kwargs):
            raise ValueError('Scene is outside narration boundaries boat')
        trial._finish = broken
    db = DB()
    assert production.claim(db, 'full') is None
    job = trial.claim(db, 'trial')
    assert job and trial.claim(db, 'trial2') is None
    if mode == 'rerender':
        assert job['idempotency_key'].startswith(trial.RENDER_PREFIX) and job['package']['trial']['maxUsd'] == 0
    else:
        assert job['package']['trial']['voiceHash'] == hashlib.sha256(b'fixture').hexdigest()
    if mode == 'damaged':
        for f in bucket.rglob('*.mp3'):
            f.write_bytes(b'bad checksum')
    main.run_claimed_job(db, LocalStorage(str(bucket)), job)
    result = db.one('SELECT status,result,error FROM jobs WHERE id=%s', (job['id'],))
    expected = {'payment': ['voice', 'main'], 'recover': ['main', 'decompose'], 'damaged': [],
                'rejected': ['main'], 'changed': [], 'rerender': []}
    assert events == expected.get(mode, ['voice', 'main', 'decompose']), (result, events)
    assert trial.claim(db, 'trial3') is None
    if mode == 'payment':
        assert result['result']['errors'] == {'main': 'http_402'}, result
    elif mode == 'rejected':
        assert result['result']['errors'] == {'main': 'http_400'}, result
        # Restore the fingerprint of the pre-v2 request in this disposable test ledger.
        old = trial.digest({'prompt': trial.PROMPT, 'resolution': '1K', 'mode': 'main',
                            'revision': '2026-05-20', 'source': []})
        db.q("UPDATE creative_calls SET request_hash=%s WHERE job_id=%s AND call_key='main'", (old, job['id']))
    elif mode == 'damaged':
        assert result['result']['errors'] == {'restore': 'ValueError: Voice integrity error'}, result
    elif mode == 'changed':
        assert result['result']['errors'] == {'restore': 'ValueError: Unverified prior rejection'}, result
    elif mode == 'renderfail':
        assert result['status'] == 'FAILED', result
        assert result['result']['errors'] == {'render': 'ValueError: Scene is outside narration boundaries boat'}, result
        assert 'composite' in [r['part'] for r in db.q("SELECT meta->>'part' AS part FROM assets WHERE job_id=%s", (job['id'],))]
    elif mode == 'timeout':
        assert result['result']['errors'] == {'decompose': 'timeout'}, result
    else:
        assert result['status'] == 'TRIAL_DONE', result
        print(result)
