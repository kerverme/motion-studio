"""Narration-first assembly. Paid provider operations live only in prepare_audio."""
from __future__ import annotations

import hashlib
import json
import math
import os
from pathlib import Path
import re
import subprocess
import wave

import numpy as np

from motion_worker import audio as pcm, eleven, timeline as timing
from motion_worker.creative_ledger import RefusedCall
from motion_worker.storage import sha256_file

SR = pcm.SR
MAX_DURATION = 225
SFX_MODEL = 'eleven_text_to_sound_v3'
MUSIC_MODEL = 'music_v1'


def _local(ctx, key):
    path = ctx.fetch(key, ctx.path('audio', hashlib.sha256(str(key).encode()).hexdigest()))
    expected = Path(key).stem
    if re.fullmatch('[a-f0-9]{64}', expected):
        if sha256_file(path) != expected:
            raise ValueError('Cached audio hash mismatch')
    elif 'production' in ctx.pkg:
        raise ValueError('Cached audio missing digest')
    return path


def _save(ctx, kind, path, mime):
    digest = sha256_file(path)
    return ctx.save(kind, path, f'{ctx.prefix}/audio/{digest}{Path(path).suffix}', mime)


def _asset(ctx, name, model, category, payload, units, make):
    from .billing import paid

    def generate():
        try:
            response = make()
        except RefusedCall:
            raise  # Nothing was made, so nothing waits for the owner's check. Its text is written for the owner.
        except Exception:
            # Keep response bodies, prompts and credentials out of job errors.
            raise RuntimeError('ElevenLabs outcome unknown, reconcile before retry') from None
        data, meta = response[0], response[-1]
        if not data or len(data) > 12_000_000:
            raise ValueError('Unexpected ElevenLabs audio size')
        path = ctx.path('audio', hashlib.sha256(data).hexdigest() + '.mp3')
        Path(path).write_bytes(data)
        duration = float(subprocess.check_output(
            ['ffprobe', '-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', 'mp3',
             '-show_entries', 'format=duration', '-of', 'csv=p=0', str(Path(path).resolve())], timeout=20))
        if not .1 <= duration <= (min(60, MAX_DURATION) if category == 'narration' else units + 1):
            raise ValueError('Unexpected ElevenLabs audio length')
        key = _save(ctx, category, path, 'audio/mpeg')
        result = {'audio_key': key, 'asset_keys': [key], 'duration': duration,
                  'model': model, 'provider_id': meta.get('request_id'),
                  'usage': {'character_cost': meta.get('character_cost'), 'units': units}}
        if category == 'narration':
            alignment = response[1]
            if max(alignment['character_end_times_seconds']) > duration + .15:
                raise ValueError('Narration alignment exceeds recorded duration')
            al = ctx.path('audio', 'chunk.json')
            Path(al).write_text(json.dumps(alignment), encoding='utf8')
            result['alignment_key'] = _save(ctx, 'alignment', al, 'application/json')
            result['asset_keys'].append(result['alignment_key'])
        return result

    return paid(ctx, name, 'elevenlabs', model, category, payload, units, generate)


def _decode(path, limit):
    # Refuse unbounded input and never allow ffmpeg to load a playlist or network URL.
    raw = subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-protocol_whitelist', 'file',
                          '-format_whitelist', 'mp3,wav', '-i', str(Path(path).resolve()), '-t', str(limit + .1),
                          '-f', 'f32le', '-ac', '2', '-ar', str(SR), '-'],
                         capture_output=True, timeout=90, check=True).stdout
    arr = np.frombuffer(raw, np.float32).reshape(-1, 2)
    if not .05 * SR <= len(arr) <= limit * SR or not np.isfinite(arr).all():
        raise ValueError('Invalid or out-of-bounds audio')
    return arr


# ElevenLabs times the alignment against the MP3 stream it encoded. Decoding drops the
# encoder padding, so the last characters can end a few hundredths of a second after the
# decoded audio. Up to this much is padding (silence after the speech), never words.
MP3_PADDING = .1


def fit_alignment(starts, ends, duration):
    """Clamp character times inside the decoded audio when they pass it by padding only."""
    over = max([0.] + list(starts) + list(ends)) - duration
    if over > MP3_PADDING:
        raise ValueError(f'Alignment overruns decoded narration by {over:.3f}s')
    if over <= 0:
        return starts, ends
    return [min(t, duration) for t in starts], [min(t, duration) for t in ends]


def _alignment_problem(text, starts, ends, duration):
    if not text or len(text) != len(starts) or len(starts) != len(ends):
        return 'character count does not match its times'
    if any(a < 0 or a > b for a, b in zip(starts, ends)):
        return 'a character ends before it starts'
    if max(ends) > duration + .02:
        return f'ends at {max(ends):.3f}s after {duration:.3f}s of audio'
    if any(t != sorted(t) for t in [starts, ends]):
        return 'character times are out of order'
    return None


def _verify_duration(duration, target):
    if not .65 * target <= duration <= min(MAX_DURATION, target * 1.25):
        raise ValueError('ระยะเสียงจริงต่างจากเวลาที่เลือกเกินกำหนด กรุณาปรับบทหรือเลือกความยาวใหม่')


def _narrate(ctx, scenes, voice, target):
    model = voice['model_id']
    flat = {'text': '', 'start': [], 'end': [], 'boundaries': [0.]}
    results = []
    wav = ctx.path('audio', 'voice.wav')
    with wave.open(str(wav), 'wb') as stream:
        stream.setparams((2, 2, SR, 0, 'NONE', 'NONE'))
        for i, scene in enumerate(scenes):
            if hasattr(ctx, 'progress'):
                ctx.progress('audio', scene['id'], i, len(scenes))
            text = scene['text']
            if not 0 < len(text.strip()) <= 2000:
                raise ValueError('Invalid narration length')
            current = dict(voice)
            # Per-beat pacing is supported on speech models. Dialogue v4 uses
            # punctuation and actual pauses, with no unsupported speed or tags.
            if model != 'eleven_v4' and 'speed' not in current:
                pace = scene.get('voice_direction', {}).get('pace')
                current['speed'] = {'brisk': 1.04, 'measured': .95}.get(pace, 1.)
            request = {'text': text, 'voice': current, 'contract': 'parallax-vo-1'}

            def generate():
                return eleven.tts_with_timestamps(
                    text, current['voice_id'], model, current.get('language_code', 'th'),
                    current.get('stability', .4), current.get('similarity_boost', .75),
                    speed=current.get('speed') if model != 'eleven_v4' else None)

            item = _asset(ctx, 'audio:' + scene['id'], model, 'narration', request, len(text), generate)
            results.append(item)
            data = _decode(_local(ctx, item['audio_key']), 60)
            alignment = json.loads(Path(_local(ctx, item['alignment_key'])).read_text(encoding='utf8'))
            align, _ = eleven.validated_alignment({'alignment': alignment}, text)
            offset = stream.getnframes() / SR
            chars, start, end = timing.flatten_alignment(align, offset)
            if len(chars) != len(start) or not start:
                raise ValueError('Expected per-character timestamps')
            stream.writeframesraw((np.clip(data, -1, 1) * 32767).astype('<i2').tobytes())
            boundary = stream.getnframes() / SR
            # Each scene's times stay inside its own decoded audio, so the next scene starts after it.
            start, end = fit_alignment(start, end, boundary)
            if i:
                flat['text'] += ' '
                flat['start'].append(offset)
                flat['end'].append(offset)
            flat['text'] += chars
            flat['start'].extend(start)
            flat['end'].extend(end)
            if boundary > min(MAX_DURATION, 1.25 * target):
                raise ValueError('เสียงพากย์ยาวเกินเวลาที่เลือก กรุณาปรับบทก่อนผลิตต่อ')
            flat['boundaries'].append(boundary)
    _verify_duration(boundary, target)
    path = ctx.path('audio', 'alignment.json')
    Path(path).write_text(json.dumps(flat, ensure_ascii=False), encoding='utf8')
    return {'narration_key': _save(ctx, 'narration', wav, 'audio/wav'),
            'alignment_key': _save(ctx, 'alignment', path, 'application/json'),
            'narration_duration': boundary, 'narration_manifest': results}


def music_license(pkg):
    """The rights record for music: a standing licence, else the owner's confirmation at approval for this draft."""
    standing = os.getenv('PARALLAX_MUSIC_LICENSE_ID', '').strip()
    if standing:
        return standing
    creative = pkg.get('creative') or {}
    confirmed = (creative.get('music_rights') or {}).get('id')
    draft = creative.get('draft_id')
    return confirmed if draft and confirmed == 'owner-confirmed:' + str(draft) else ''


def prepare_audio(ctx):
    board = ctx.pkg['parallax']
    settings, scenes = board['settings'], board['scenes']
    license_id = music_license(ctx.pkg)
    if settings['music'] and not license_id:
        raise ValueError('ต้องยืนยันสิทธิ์ใช้ดนตรีก่อนการผลิต')
    voice = ctx.pkg['voice']
    if not re.fullmatch(r'[a-zA-Z0-9_-]{5,100}', voice['voice_id']):
        raise ValueError('Invalid voice id')
    if not 1 <= len(scenes) <= 42 or settings['duration'] not in (30, 60, 90, 120, 180):
        raise ValueError('Invalid narration plan')
    # Validate editable graphics before any billable work. These preview
    # boundaries are used only for text fitting. Real times come from TTS.
    for scene in scenes:
        if scene.get('overlay'):
            _overlay(scene['overlay'], {'start': 0., 'cue': 0., 'end': 1.})
    assets = _narrate(ctx, scenes, voice, settings['duration'])
    if hasattr(ctx, 'progress'):
        ctx.progress('audio', None, len(scenes))
    assets.update(sfx={}, ambience={}, music_key=None, sound_manifest=[])
    for scene in scenes if settings['sfx'] else []:
        if hasattr(ctx, 'progress') and (scene['sfx'] or scene['ambience']):
            ctx.progress('sound', scene['id'], len(assets['sound_manifest']))
        for kind, seconds in [('sfx', 2), ('ambience', 5)]:
            prompt = scene.get(kind, '').strip()
            if not prompt:
                continue
            payload = {'prompt': prompt, 'duration': seconds, 'model': SFX_MODEL,
                       'loop': False, 'prompt_influence': .5}
            name = kind + ':' + scene['id']
            item = _asset(ctx, name, SFX_MODEL, 'sfx', payload, seconds,
                          lambda: eleven.sound_effect(prompt, seconds, model_id=SFX_MODEL))
            assets[kind][scene['id']] = item['audio_key']
            assets['sound_manifest'].append({'name': name, 'prompt': prompt, **item})
    if settings['music']:
        if hasattr(ctx, 'progress'):
            ctx.progress('sound', None, len(assets['sound_manifest']))
        seconds = settings['duration']
        directions = [s.get('music', '').strip() or s['beat'] for s in scenes]
        arc = [d for i, d in enumerate(directions) if not i or d != directions[i-1]]
        prompt = ('One continuous original instrumental score under Thai narration. '
                  'Leave room for speech. Follow this arc and finish gently: ' +
                  ' → '.join(d[:40] for d in arc))[:1850]
        payload = {'prompt': prompt, 'length_ms': seconds * 1000, 'model': MUSIC_MODEL,
                   'rights_sha256': hashlib.sha256(license_id.encode()).hexdigest()}
        item = _asset(ctx, 'music', MUSIC_MODEL, 'music', payload, seconds,
                      lambda: eleven.music(prompt, seconds * 1000, MUSIC_MODEL))
        assets['music_key'] = item['audio_key']
        assets['sound_manifest'].append({'name': 'music', **payload, **item})
    return assets


def _cue(scene, text, starts, pos):
    # Map exact normalized text back to the provider character offset, including
    # keywords that begin inside one Thai dictionary token.
    compact = ''.join(scene['text'].split())
    keyword = ''.join(scene['keyword'].split())
    occurrence = scene.get('keyword_occurrence', 0)
    if not isinstance(occurrence, int) or not 0 <= occurrence <= 20:
        raise ValueError('Invalid cue occurrence')
    index = -1
    for _ in range(occurrence+1):
        index = compact.find(keyword, index+1)
        if not keyword or index < 0:
            raise ValueError('Cue missing from narration for ' + scene['id'])
    indices = []
    for c in compact:
        while pos < len(text) and text[pos].isspace():
            pos += 1
        if pos >= len(text) or text[pos] != c:
            raise ValueError('Alignment does not match reviewed narration')
        indices.append(pos)
        pos += 1
    return starts[indices[index]], pos


def timeline(ctx):
    board = ctx.pkg['parallax']
    scenes = board['scenes']
    settings = board['settings']
    assets = ctx.r['GENERATING_AUDIO']
    data = json.loads(Path(_local(ctx, assets['alignment_key'])).read_text(encoding='utf8'))
    text, starts, ends = data['text'], data['start'], data['end']
    duration = assets['narration_duration']
    _verify_duration(duration, settings['duration'])
    problem = _alignment_problem(text, starts, ends, duration)
    if problem:
        raise ValueError('Invalid narration alignment: ' + problem)
    source = timing.build_timeline(scenes, text, starts, ends)
    bounds = data.get('boundaries', [0.] + [(a['e'] + b['s']) / 2 for a, b in zip(source, source[1:])] + [duration])
    if len(bounds) != len(scenes) + 1 or bounds[0] != 0 or bounds[-1] != duration:
        raise ValueError('Scene boundaries do not match audio')
    result, pos = [], 0
    for i, (scene, seg) in enumerate(zip(scenes, source)):
        a, b = bounds[i:i+2]
        cue, pos = _cue(scene, text, starts, pos)
        if not (a <= cue < b and b-a >= .12 and a-.02 <= seg['s'] <= seg['e'] <= b+.02):
            raise ValueError('Scene is outside narration boundaries ' + scene['id'])
        words = [{'text': w['w'], 'start': w['s'], 'end': w['e']} for p in seg['phrases'] for w in p['words']]
        result.append({'id': scene['id'], 'start': a, 'end': b, 'cue': cue, 'words': words, 'phrases': seg['phrases']})
    if text[pos:].strip():
        raise ValueError('Extra words in provider alignment')
    return result


def _rms(x):
    return math.sqrt(float(np.mean(x*x, dtype=np.float64)))


def _gain(x, target_db):
    level = _rms(x)
    if level < 1e-4:
        raise ValueError('Silent audio asset')
    return min(8., 10**(target_db/20) / level)


def _place(dst, src, level, fade=.04):
    """Sample-domain blend with overlap at loop seams. Both arrays stereo."""
    count = min(len(src), len(dst))
    if not count:
        return
    gain = _gain(src, level)
    seam = min(int(.22*SR), count//5)
    pos = 0
    while pos < len(dst):
        take = min(len(src), len(dst)-pos)
        part = src[:take]*gain
        n = min(round(fade*SR), take//3)
        if pos:
            n = min(seam,take)
        if n:
            part[:n] *= np.linspace(0,1,n,dtype=np.float32)[:,None]
        n = min(round(fade*SR), take//3) if pos+take == len(dst) else seam
        if n:
            part[-n:] *= np.linspace(1,0,n,dtype=np.float32)[:,None]
        dst[pos:pos+take] += part
        if pos+take == len(dst):
            break
        pos += take-seam


def _duck(bed, vo):
    # Measure speech at a 10 ms control rate. Interpolate smoothed gains in
    # chunks to keep memory bounded on 180-second productions.
    block = SR//100
    blocks = len(vo)//block
    levels = np.max(np.abs(vo[:blocks*block].reshape(blocks,-1)), axis=1)
    active = np.clip((levels-.006)/.05, 0, 1)
    gain = 1-.78*pcm.moving_avg(active, 16)
    pos = np.arange(blocks)*block
    for i in range(0, len(vo), SR):
        part = bed[i:i+SR]
        part *= np.interp(np.arange(i, i+len(part)), pos, gain)[:,None]


def _mix(ctx, clock, joins, folder):
    assets = ctx.r['GENERATING_AUDIO']
    settings = ctx.pkg['parallax']['settings']
    vo = _decode(_local(ctx, assets['narration_key']), MAX_DURATION)
    if abs(len(vo)/SR - clock[-1]['end']) > .022:
        raise ValueError('Narration length differs from alignment')
    vo = vo * _gain(vo,-20)
    bed = np.zeros_like(vo)
    cues, levels = [], []
    if settings['music']:
        if 'production' in ctx.pkg:
            licence = music_license(ctx.pkg)
            authorized = hashlib.sha256(licence.encode()).hexdigest()
            if not licence or not any(x.get('name')=='music' and x.get('rights_sha256')==authorized
                                      and x.get('audio_key')==assets['music_key']
                                      for x in assets.get('sound_manifest',[])):
                raise ValueError('Recheck commercial music rights before composing')
        music = _decode(_local(ctx, assets['music_key']), MAX_DURATION)
        _place(bed, music, -29, fade=1.1)
        del music
    for i, (scene, s) in enumerate(zip(ctx.pkg['parallax']['scenes'], clock)):
        a, b = round(s['start']*SR), round(s['end']*SR)
        speech = vo[a:b]
        started = np.flatnonzero(np.max(np.abs(speech),axis=1) > .015)
        onset = s['start'] + (started[0]/SR if started.size else -1)
        if not started.size or _rms(speech) < .004 or abs(onset - s['words'][0]['start']) > .35:
            raise ValueError('Narration missing or out of sync for ' + s['id'])
        if not settings['sfx']:
            continue
        for kind in ('sfx','ambience'):
            key = assets.get(kind, {}).get(s['id'])
            if not key:
                if scene.get(kind, '').strip():
                    raise ValueError('Missing ' + kind + ' asset for ' + s['id'])
                continue
            part = _decode(_local(ctx, key), 7)
            if kind == 'sfx':
                lo = round(s['cue']*SR)
                hi = min(len(vo), lo+len(part), b+round(.25*SR))
                level = -25
            else:
                lead = .32 if i and joins[i-1]['transition']=='j_cut' else .12
                lag = .32 if i<len(joins) and joins[i]['transition']=='l_cut' else .12
                lo, hi = max(0,a-round(lead*SR)), min(len(vo),b+round(lag*SR))
                level = -34
            _place(bed[lo:hi], part, level, fade=.2 if kind=='ambience' else .012)
            cues.append({'scene_id':s['id'], 'kind':kind, 'start':lo/SR, 'end':hi/SR})
    _duck(bed, vo)
    for s in clock:
        a, b = round(s['start']*SR), round(s['end']*SR)
        margin = pcm.db(_rms(vo[a:b])) - pcm.db(_rms(bed[a:b]))
        if margin < 6:
            bed[a:b] *= 10**((margin-6)/20)
            margin = 6.
        levels.append(round(margin, 2))
    # The bed may end midway through an effect. Never fade out a narrated word.
    n = min(len(vo),round(.12*SR))
    bed[-n:] *= np.linspace(1,0,n,dtype=np.float32)[:,None]
    bed += vo
    bed *= .88/max(.88,float(np.max(np.abs(bed))))
    path = pcm.write_wav(str(folder/'mix.wav'), bed)
    master = pcm.finish(path,str(folder/'master.wav'),target_lufs=-14)
    return master, {'cues':cues,'min_voice_margin_db':min(levels),'onset_sync':True}


def _captions(clock, mode, output, scenes=()):
    from .. import subtitles
    # Keep a separate editable text track even when burn-in is off.
    data = {'timeline':clock, 'end':clock[-1]['end']}
    Path(output+'.srt').write_text(timing.srt(clock, data['end']),encoding='utf8')
    overlays = [s for s in scenes if s.get('overlay')]
    if mode == 'off' and not overlays:
        return None
    if mode not in ('word','phrase','off'):
        raise ValueError('Invalid subtitle mode')
    rendered = subtitles.ass(data if mode != 'off' else {'timeline': [], 'end':data['end']})
    # Raise the entire caption block (including its plate) above platform
    # controls. Only operate on generated event markup, never on owner text.
    lines = []
    for line in rendered.splitlines():
        if line.startswith('Dialogue:'):
            line = line.replace(r'\pos(0,0)',r'\pos(0,-180)',1)
            line = re.sub(r'\\pos\(540,(\d+)\)', lambda m: r'\pos(540,'+str(int(m.group(1))-180)+')', line, count=1)
            if mode == 'phrase':
                line = line.replace(r'{\1c&H28DEFF&}',r'{\1c&HFFFFFF&}')
        lines.append(line)
    for scene, timing_row in zip(scenes, clock):
        if scene.get('overlay'):
            lines.append(_overlay(scene['overlay'], timing_row))
    return '\n'.join(lines)+'\n'


def _verify(output, frames, fps, size):
    info = pcm.ffprobe(output)
    v, = [s for s in info['streams'] if s['codec_type']=='video']
    a, = [s for s in info['streams'] if s['codec_type']=='audio']
    if (v['codec_name']!='h264' or a['codec_name']!='aac' or a['channels']!=2 or int(a['sample_rate'])!=SR
            or (v['width'], v['height'])!=size or v['avg_frame_rate']!=f'{fps}/1'
            or int(v['nb_frames'])!=frames or abs(float(v['duration'])-float(a['duration']))>.05):
        raise ValueError('Final stream/clock mismatch')
    # Decode the *encoded* AAC and MP4 for true peak, silence and empty shots.
    result = subprocess.run(['ffmpeg','-nostdin','-hide_banner','-threads','2','-filter_threads','1',
                             '-i',output,'-af','silencedetect=n=-50dB:d=2.5,loudnorm=I=-14:TP=-2:LRA=11:print_format=json',
                             '-vf','scale=144:256,blackdetect=d=0.10:pix_th=0.04','-f','null','-'],
                            timeout=600,capture_output=True,text=True,check=True)
    report = result.stderr
    metrics = re.search(r'\{\s*"input_i".*?\}',report,re.S)
    if not metrics:
        raise ValueError('Missing final loudness measurement')
    data = json.loads(metrics.group())
    lu, tp = float(data['input_i']), float(data['input_tp'])
    if not (-17.5 <= lu <= -10.5 and -99 < tp <= -.5):
        raise ValueError(f'Audio QA failed. Integrated {lu} LUFS, true peak {tp} dBTP')
    if 'black_start:' in report or 'silence_start:' in report:
        raise ValueError('Unexpected black or silent interval in final encode')
    return {'ok':True, 'frames':frames, 'fps':fps, 'duration':float(v['duration']),
            'audio_duration':float(a['duration']), 'integrated_lufs':lu, 'true_peak_dbtp':tp,
            'size':list(size), 'no_long_silence':True, 'no_black_intervals':True}


def compose(ctx, timeline, clips, output, *, size=(1080,1920)):
    from . import joins
    board = ctx.pkg['parallax']
    settings = board['settings']
    lengths, edits = joins.plan(board['scenes'], timeline, settings)
    output = str(output)
    folder = Path(ctx.path('audio', 'finish'))
    folder.mkdir(parents=True, exist_ok=True)
    check = getattr(ctx, 'check', None)
    if check:
        check()
    master, mix = _mix(ctx, timeline, edits, folder)
    text = _captions(timeline, settings['subtitles'], output, board['scenes'])
    joins.encode(clips, lengths, edits, settings['fps'], size, master, output, text, folder, check=check)
    if check:
        check()
    return {**_verify(output,sum(lengths),settings['fps'],size), 'mix':mix, 'transitions':edits}


def _overlay(overlay, timing_row):
    """Editable native graphics. Never interpolate text into an ASS override."""
    from PIL import ImageFont
    from pythainlp.tokenize import word_tokenize
    from .. import subtitles
    kind = overlay['kind']
    text = overlay['text'].strip()
    if kind not in ('title', 'fact', 'label') or not 1 <= len(text) <= 64:
        raise ValueError('Invalid text overlay')
    text = subtitles.literal(' '.join(text.split()))
    # Kanit line widths in a 1080x1920 portrait. The play resolution is
    # independent of the encode size. Preserve Thai spelling clusters.
    for px in range(78 if kind == 'title' else 62, 33, -4):
        font = ImageFont.truetype(str(subtitles.FONT), px)
        lines = ['']
        for token in word_tokenize(text, engine='newmm'):
            if lines[-1] and font.getlength(lines[-1]+token) > 858:
                lines.append('')
            lines[-1] += token
        if len(lines) <= 3 and all(font.getlength(line) <= 858 for line in lines):
            break
    else:
        raise ValueError('Overlay too long for portrait safe area')
    start = timing_row['start'] if kind == 'title' else timing_row['cue']
    stop = min(timing_row['end'],start + max(2.,len(text)*.075))
    start = max(timing_row['start'], min(start, stop-1))
    a, b = subtitles.timestamp(start), subtitles.timestamp(stop)
    ink = 'FFFFFF' if kind == 'title' else '28DEFF'
    tags = (r'{\an5\pos(510,400)\fad(90,150)\bord5\shad2\fs'
            + str(sum(font.getmetrics())) + r'\1c&H'+ink+'&}')
    return f'Dialogue: 2,{a},{b},Caption,,0,0,0,,'+tags+r'\N'.join(line.strip() for line in lines)
