"""A single private integration check. Never enters episode delivery or publication."""
import hashlib
import json
import os
import re
import tempfile
from pathlib import Path

from psycopg.types.json import Jsonb
from motion_worker import config, eleven, timeline
from motion_worker.creative_ledger import Ledger, digest
from motion_worker.db import ClaimLost, lemo_claim_guard
from motion_worker.storage import sha256_file
from . import images

KEY = 'parallax-trial-v1'
RETRY_KEY = KEY + '-images-after-402'
FIXED_KEY = KEY + '-images-v2'
# Free re-composition from the saved voice and images. One key per attempt; never calls a provider.
RENDER_PREFIX = KEY + '-render-'
PARTS = ('main', 'l1', 'l2', 'l3', 'l4')
TEXT = 'แสงเล็ก ๆ จากเรือกระดาษ กำลังล่องไปตามสายน้ำยามค่ำคืน'
PROMPT = """A portrait storybook gouache illustration, serene Thai river at blue hour. Bold distinct
silhouettes, textured paper grain, painterly ultramarine and jade, one luminous amber focal point.
Four clearly separated depth groups. 1. Continuous open river under a violet twilight sky with
a small crescent moon and distant blue mountains. 2. One small teak stilt house and a palm on
a narrow island at upper left. 3. Hero, a single ivory folded paper boat carrying a tiny golden
candle, centered at 54 percent height and about half the width of the frame. 4. Close dark teal
reeds entering just at the lower right edge. Keep the boat separate from the island and reeds.
Quiet negative space below the boat for subtitles. No people, no border, no text, no grid."""
GROUPS = """Return exactly four registered layers for this one picture.
1. Complete opaque sky, moon, distant mountains and river, filling all holes underneath the other objects.
2. Only the island with stilt house and palm, on real transparency.
3. Only the folded boat, candle, flame and halo, on real transparency.
4. Only the foreground reeds, on real transparency.
Preserve every original contour, color and position. No new objects, no checkerboard, no labels."""


def capabilities():
    if os.getenv('PARALLAX_ENABLED') != 'true':
        return {'version': 1, 'storage': False}
    voice = bool(config.ELEVENLABS_API_KEY and config.DEFAULT_VOICE_ID
                 and config.ELEVENLABS_BASE == 'https://api.elevenlabs.io'
                 and os.getenv('MOTION_FAKE_ELEVEN') != '1')
    return {'version': 1, 'imageRequestVersion': images.REQUEST_VERSION, 'storage': bool(config.BUCKET), 'voice': voice,
            'voiceHash': hashlib.sha256(config.DEFAULT_VOICE_ID.encode()).hexdigest(), 'image': images.probe()}


def claim(db, worker_id):
    # An interrupted trial requires inspection. Never take over a previously started paid test.
    return db.one("""UPDATE jobs SET locked_by=%s,locked_until=now()+interval '10 minutes',
      attempts=1,status='RUNNING',updated_at=now(),
      stage_results=jsonb_set(stage_results,'{LEMO_ACTIVITY}',jsonb_build_object('claimed_at',clock_timestamp()))
      WHERE id=(SELECT id FROM jobs WHERE (idempotency_key IN (%s,%s,%s) OR idempotency_key LIKE %s) AND kind='lemo_director'
        AND package#>>'{creative,engine}'='parallax_trial' AND status='NEW' AND attempts=0
        AND removed_at IS NULL AND episode_id IS NULL FOR UPDATE SKIP LOCKED) RETURNING *""",
        (worker_id, KEY, RETRY_KEY, FIXED_KEY, RENDER_PREFIX + '%'))


def _save(ctx, part, path, mime):
    key = ctx.prefix + '/trial/' + part + '/' + sha256_file(path) + Path(path).suffix
    return ctx.save('px_trial', str(path), key, mime, {'part': part})


def _voice(ctx):
    def generate(_):
        data, align, meta = eleven.tts_with_timestamps(TEXT, config.DEFAULT_VOICE_ID, 'eleven_v4', 'th')
        path = Path(ctx.path('voice.mp3'))
        path.write_bytes(data)
        asset = _save(ctx, 'voice', path, 'audio/mpeg')
        return {'audio_key': asset, 'alignment': align, 'provider_id': meta.get('request_id'),
                'usage': {'characters': len(TEXT), 'character_cost': meta.get('character_cost')}}
    return Ledger(ctx).execute('voice', 'elevenlabs', 'eleven_v4', 'narration',
                               {'voice_hash': ctx.pkg['trial']['voiceHash'], 'text': TEXT, 'language': 'th'}, .01, generate)


def _verify_rejection(ctx, quote):
    """Recheck the paid ledger at execution time, including the exact old main-image request."""
    previous = quote['correction']
    old_hash = digest({'prompt': PROMPT, 'resolution': '1K', 'mode': 'main',
                       'revision': '2026-05-20', 'source': []})
    rejected = ctx.db.one("""SELECT j.id FROM jobs j JOIN creative_calls m ON m.job_id=j.id
        JOIN creative_approvals p ON p.job_id=j.id AND p.quote=j.package->'trial'
        WHERE j.id=%s AND j.idempotency_key=%s AND j.kind='lemo_director' AND j.status='FAILED'
          AND j.removed_at IS NULL AND j.episode_id IS NULL AND j.locked_by IS NULL
          AND j.package#>>'{creative,engine}'='parallax_trial' AND j.package#>>'{creative,draft_id}'=%s
          AND j.package#>'{trial,reuse}'=%s AND NOT (j.package->'trial' ? 'imageRequestVersion')
          AND j.result->'errors'='{"main":"http_400"}'::jsonb
          AND m.id=%s AND m.call_key='main' AND m.category='images' AND m.request_hash=%s
          AND m.provider='gemini' AND m.model=%s AND m.status='reconciled' AND m.actual_usd=0
          AND m.error='http_400' AND m.provider_id IS NULL AND m.result IS NULL AND coalesce(m.usage,'{}')='{}'
          AND (SELECT count(*) FROM creative_calls WHERE job_id=j.id)=1
          AND NOT EXISTS(SELECT 1 FROM assets WHERE job_id=j.id AND kind='px_trial'
                         AND meta->>'part' IS DISTINCT FROM 'probe')""",
        (previous['id'], RETRY_KEY, ctx.pkg['creative']['draft_id'], Jsonb(quote['reuse']),
         previous['refusal'], old_hash, images.MODEL))
    if not rejected:
        raise ValueError('Unverified prior rejection')


def _restore_voice(ctx, quote):
    # Never synthesize a replacement. Verify the original reservation, asset and
    # alignment before this owner-authorized retry can spend on even one image.
    source = quote['reuse']
    if ctx.job['idempotency_key'] == FIXED_KEY:
        _verify_rejection(ctx, quote)
    voice = ctx.db.one("""SELECT v.result FROM jobs j JOIN creative_calls v ON j.id=v.job_id
        JOIN creative_calls m ON j.id=m.job_id JOIN assets a ON a.job_id=j.id
        WHERE j.id=%s AND j.idempotency_key=%s AND j.removed_at IS NULL AND j.status='FAILED'
          AND j.result#>>'{errors,main}'='http_402' AND j.package#>>'{trial,text}'=%s
          AND j.package#>>'{creative,draft_id}'=%s AND j.package#>>'{trial,voiceHash}'=%s
          AND m.id=%s AND m.call_key='main' AND m.status='uncertain' AND m.model=%s AND m.provider='gemini'
          AND m.provider_id IS NULL AND m.result IS NULL AND m.error='ImageProviderError'
          AND coalesce(m.usage,'{}')='{}' AND (m.actual_usd IS NULL OR m.actual_usd=0)
          AND (SELECT count(*) FROM creative_calls WHERE job_id=j.id)=2
          AND v.id=%s AND v.call_key='voice' AND v.model='eleven_v4' AND v.status='complete'
          AND v.provider='elevenlabs' AND a.kind='px_trial' AND a.meta->>'part'='voice'
          AND a.storage_key=v.result->>'audio_key' AND a.sha256=%s""",
        (source['id'], KEY, TEXT, ctx.pkg['creative']['draft_id'], quote['voiceHash'],
         source['refusal'], images.MODEL, source['voice'], source['sha256']))
    if not voice or not re.fullmatch('[a-f0-9]{64}', source['sha256']):
        raise ValueError('Missing paid voice receipt')
    item = voice['result']
    key = 'jobs/' + source['id'] + '/trial/voice/' + source['sha256'] + '.mp3'
    if item['audio_key'] != key or sha256_file(ctx.fetch(key, ctx.path('voice.mp3'))) != source['sha256']:
        raise ValueError('Voice integrity error')
    eleven.validated_alignment({'alignment': item['alignment']}, TEXT)
    from . import audio
    audio._decode(ctx.path('voice.mp3'), 20)
    return item


def _picture(ctx, mode, prompt, refs, paths):
    def generate(reservation):
        try:
            usage = images.generate(prompt, refs, '1K', mode, paths)
        except images.ImageProviderError as error:
            ctx.db.q('UPDATE creative_calls SET usage=%s,provider_id=%s WHERE id=%s',
                     (Jsonb(error.usage), error.usage.get('provider_id'), reservation))
            if not error.uncertain and not error.usage:
                ctx.db.q("""UPDATE creative_calls SET status='reconciled',actual_usd=0,error=%s,updated_at=now()
                            WHERE id=%s AND status='started'""", (error.code, reservation))
            raise
        keys = [_save(ctx, Path(path).stem, path, 'image/png') for path in paths]
        return {'asset_keys': keys, 'usage': usage, 'provider_id': usage.get('provider_id')}
    return Ledger(ctx).execute(mode, 'gemini', images.MODEL, 'images', {
        'prompt': prompt, 'resolution': '1K', 'mode': mode, 'revision': images.API_REVISION,
        'imageRequestVersion': images.REQUEST_VERSION,
        'source': [sha256_file(p) for p in refs]}, .292 * len(paths), generate)


def _scene():
    return {'id': 'boat', 'text': TEXT, 'keyword': 'เรือกระดาษ', 'camera': 'push', 'transition': 'cut',
            'effect': 'none', 'layers': [{'id': 'l' + str(i), 'z': z, 'order': i, 'motion': motion}
                                        for i, (z, motion) in enumerate([(7, 'none'), (4, 'none'),
                                                                         (2, 'float'), (1, 'sway')], 1)]}


def _finish(ctx, scene, paths, voice):
    from . import audio, renderer
    duration = len(audio._decode(ctx.path('voice.mp3'), 20)) / audio.SR
    chars, starts, ends = timeline.flatten_alignment(voice['alignment'])
    starts, ends = audio.fit_alignment(starts, ends, duration)
    alignment = Path(ctx.path('alignment.json'))
    alignment.write_text(json.dumps({'text': chars, 'start': starts, 'end': ends}), encoding='utf8')
    ctx.r['GENERATING_AUDIO'] = {'narration_key': voice['audio_key'], 'narration_duration': duration,
                                 'alignment_key': _save(ctx, 'alignment', alignment, 'application/json')}
    ctx.pkg['parallax'] = {'scenes': [scene], 'settings': {'duration': duration, 'fps': 30, 'music': False,
                           'sfx': False, 'transitions': False, 'subtitles': 'word'}}
    clock = audio.timeline(ctx)
    clip, output = ctx.path('clip.mp4'), ctx.path('trial.mp4')
    renderer.render_scene(scene, paths, clip, round(duration * 30), 30, cue=clock[0]['cue']/duration, seed=17)
    qa = audio.compose(ctx, clock, [clip], output)
    _save(ctx, 'video', output, 'video/mp4')
    return {k: v for k, v in qa.items() if k not in ('mix', 'transitions')}


def _reason(error):
    if isinstance(error, images.ImageProviderError):
        return error.code
    if isinstance(error, eleven.ElevenError):
        if error.status:
            return f'http_{error.status}'
        return str(error) if isinstance(error, (eleven.ElevenNotSent, eleven.ElevenUnknownOutcome)) else 'invalid_audio'
    if isinstance(error, ValueError):
        if str(error).startswith('composite misalignment'):
            return 'layer_misalignment'
        if str(error).startswith('Audio QA'):
            return 'loudness'
        # Our own validation messages name the failed check. Keep it, minus paths and URLs,
        # so a failed render can be diagnosed without the worker log.
        detail = re.sub(r'(https?://|/)\S+', '…', ' '.join(str(error).split()))[:160]
        return 'ValueError: ' + detail if detail else 'ValueError'
    return type(error).__name__


def _stepper(ctx, errors):
    def step(stage, progress, fn):
        ctx.db.status(ctx.job, 'RUNNING', stage, progress)
        try:
            return fn()
        except ClaimLost:
            raise
        except Exception as error:
            errors[stage] = _reason(error)
            return None
    return step


def _verify_storage(ctx):
    proof = Path(ctx.path('probe.txt'))
    proof.write_bytes(b'parallax-trial-v1')
    key = _save(ctx, 'probe', proof, 'text/plain')
    if sha256_file(ctx.fetch(key, ctx.path('probe-copy.txt'))) != sha256_file(proof):
        raise ValueError('Private storage unavailable')


def _saved(ctx, job_id, part, suffix, path):
    row = ctx.db.one("""SELECT storage_key,sha256 FROM assets WHERE job_id=%s AND kind='px_trial'
        AND meta->>'part'=%s ORDER BY id DESC LIMIT 1""", (job_id, part))
    if (not row or not re.fullmatch('[a-f0-9]{64}', row['sha256'] or '')
            or row['storage_key'] != 'jobs/' + str(job_id) + '/trial/' + part + '/' + row['sha256'] + suffix):
        raise ValueError('Missing saved ' + part)
    if sha256_file(ctx.fetch(row['storage_key'], path)) != row['sha256']:
        raise ValueError('Saved ' + part + ' integrity error')
    return row


def _rerender(ctx, quote):
    """Compose again from the paid voice and images of a failed trial. No provider request."""
    from . import audio, renderer
    plan = quote['render']
    source = ctx.db.one("""SELECT id FROM jobs WHERE id=%s AND kind='lemo_director' AND status='FAILED'
        AND removed_at IS NULL AND episode_id IS NULL AND locked_by IS NULL
        AND package#>>'{creative,engine}'='parallax_trial' AND idempotency_key IN (%s,%s,%s)
        AND result#>'{errors}' ? 'render'""", (plan['source'], KEY, RETRY_KEY, FIXED_KEY))
    if not source:
        raise ValueError('Unverified render source')
    voice = ctx.db.one("""SELECT v.result FROM creative_calls v WHERE v.job_id=%s AND v.call_key='voice'
        AND v.status='complete' AND v.provider='elevenlabs' AND v.model='eleven_v4' AND v.result ? 'alignment'""",
                       (plan['voice_job'],))
    if not voice:
        raise ValueError('Missing paid voice receipt')
    item = voice['result']
    row = _saved(ctx, plan['voice_job'], 'voice', '.mp3', ctx.path('voice.mp3'))
    if item['audio_key'] != row['storage_key']:
        raise ValueError('Voice integrity error')
    eleven.validated_alignment({'alignment': item['alignment']}, TEXT)
    audio._decode(ctx.path('voice.mp3'), 20)
    for part in PARTS:
        _saved(ctx, plan['source'], part, '.png', ctx.path(part + '.png'))
    errors = {}
    result = {'errors': errors}
    step = _stepper(ctx, errors)
    scene = _scene()
    paths = [ctx.path(layer['id'] + '.png') for layer in scene['layers']]
    preview = ctx.path('composite.png')
    report = step('layers', .40, lambda: renderer.validate_layers(ctx.path('main.png'), paths, scene, preview))
    if report:
        _save(ctx, 'composite', preview, 'image/png')
        result['layers'] = {k: report[k] for k in ('mae', 'changed_area', 'warnings')}
        result['video'] = step('render', .70, lambda: _finish(ctx, scene, paths, item))
    return result


def _execute(ctx):
    from . import renderer
    quote = ctx.pkg['trial']
    approval = ctx.db.one('SELECT quote,revision FROM creative_approvals WHERE job_id=%s', (ctx.job['id'],))
    if quote.get('render'):
        if (os.getenv('PARALLAX_ENABLED') != 'true' or not config.BUCKET or not approval or approval['quote'] != quote
                or approval['revision'] != ctx.pkg['creative']['revision']
                or not ctx.job['idempotency_key'].startswith(RENDER_PREFIX)
                or quote.get('maxUsd') != 0 or quote.get('allocations') != {} or quote.get('text') != TEXT
                or quote.get('imageModel') is not None or quote.get('voiceModel') is not None):
            raise ValueError('Invalid render approval')
        _verify_storage(ctx)
        return _rerender(ctx, quote)
    caps = capabilities()
    if (not caps.get('storage') or not approval or approval['quote'] != quote
            or approval['revision'] != ctx.pkg['creative']['revision'] or quote['voiceHash'] != caps['voiceHash']
            or quote['version'] != 1 or quote['text'] != TEXT or quote['resolution'] != '1K'
            or quote['imageModel'] not in (images.MODEL, None) or quote['voiceModel'] not in ('eleven_v4', None)
            or quote['outputs'] != (5 if quote['imageModel'] else 0)):
        raise ValueError('Invalid trial approval')
    job_key = ctx.job['idempotency_key']
    if (quote.get('imageRequestVersion') != images.REQUEST_VERSION
            or (job_key == FIXED_KEY) != bool(quote.get('correction'))):
        raise ValueError('Unexpected image contract')
    retry = job_key in (RETRY_KEY, FIXED_KEY)
    if retry != bool(quote.get('reuse')) or retry and (quote['voiceModel'] is not None
            or quote['imageModel'] != images.MODEL or quote['allocations'] != {'images': 1.46, 'narration': 0}
            or quote['maxUsd'] != 1.46):
        raise ValueError('Unexpected trial recovery plan')
    # Validate private bucket write + read before spending any credits.
    _verify_storage(ctx)
    errors = {}
    result = {'errors': errors}
    step = _stepper(ctx, errors)

    voice = None
    if retry:
        voice = step('restore', .05, lambda: _restore_voice(ctx, quote))
        if not voice:
            return result
    elif quote['voiceModel'] and caps['voice']:
        voice = step('voice', .05, lambda: _voice(ctx))
    else:
        errors['voice'] = 'unavailable'
    main = ctx.path('main.png')
    if not quote['imageModel'] or not caps['image']['available']:
        errors['main'] = caps['image']['reason'] or 'unavailable'
        return result
    if not step('main', .20, lambda: _picture(ctx, 'main', PROMPT, [], [main])):
        return result
    scene = _scene()
    paths = [ctx.path(layer['id'] + '.png') for layer in scene['layers']]
    if not step('decompose', .45, lambda: _picture(ctx, 'decompose', GROUPS, [main], paths)):
        return result
    preview = ctx.path('composite.png')
    report = step('layers', .70, lambda: renderer.validate_layers(main, paths, scene, preview))
    if report:
        _save(ctx, 'composite', preview, 'image/png')
        result['layers'] = {k: report[k] for k in ('mae', 'changed_area', 'warnings')}
        if voice:
            result['video'] = step('render', .80, lambda: _finish(ctx, scene, paths, voice))
    return result


def run(ctx):
    try:
        with tempfile.TemporaryDirectory(dir=ctx.dir) as folder:
            ctx.dir = folder
            result = _execute(ctx)
    except ClaimLost:
        raise
    except Exception as error:
        result = {'errors': {'setup': _reason(error)}}
    guard, params = lemo_claim_guard(ctx.job)
    status = 'TRIAL_DONE' if result.get('video') else 'FAILED'
    if not ctx.db.q("""UPDATE jobs SET result=%s,status=%s,stage='finished',progress=1,updated_at=now(),
         finished_at=now(),locked_by=NULL,locked_until=NULL WHERE id=%s""" + guard + ' RETURNING id',
                    (Jsonb(result), status, ctx.job['id']) + params):
        raise ClaimLost()
