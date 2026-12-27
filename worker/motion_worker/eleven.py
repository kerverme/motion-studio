"""ElevenLabs REST client used directly from the Railway worker (no signed media URLs involved)."""
import base64, hashlib, json, math, re, time
from contextlib import contextmanager
import requests
from . import config
from .creative_ledger import ProviderBusy, RefusedCall, UnusableReply


class ElevenError(RuntimeError):
    """Why the voice step stopped. The owner reads this text, so it never holds a link, a key or request data."""
    def __init__(self, *args, status=None):
        super().__init__(*args)
        self.status = status  # The HTTP status, when ElevenLabs answered with one.


class ElevenNotSent(RefusedCall, ElevenError):
    """The request never left this worker, so ElevenLabs cannot have made or billed anything."""


class ElevenUnreachable(ProviderBusy, ElevenNotSent):
    """No connection was opened. The same request may be sent again later."""


class ElevenRejected(RefusedCall, ElevenError):
    """ElevenLabs answered with a 4xx error instead of audio."""


class ElevenBusy(ProviderBusy, ElevenRejected):
    """ElevenLabs takes no more requests at the moment."""


class ElevenUnknownOutcome(ElevenError):
    """The request was sent, but nothing tells whether the audio was made and billed. Never send it again by itself."""


class ElevenUnusable(UnusableReply, ElevenError):
    """ElevenLabs answered with audio that cannot be used. It counts as billed."""


class ElevenResendBlocked(ElevenError):
    """A clip without a ledger has a request that may have been billed. Only the owner may have it sent again."""


def unusable(reason, meta):
    return ElevenUnusable(f'ElevenLabs ทำเสียงให้แล้วแต่ใช้ไม่ได้ ({reason})', meta, meta.get('request_id'))


@contextmanager
def _checked(meta):
    """Whatever is wrong with an answer that arrived is a known outcome, so it keeps its receipt."""
    try:
        yield
    except ElevenUnusable:
        raise
    except (ElevenError, ValueError, TypeError, AttributeError) as error:
        raise unusable(str(error) if isinstance(error, ElevenError) else 'รูปแบบคำตอบไม่ถูกต้อง', meta) from error


def _headers():
    key = config.ELEVENLABS_API_KEY
    if not key:
        raise ElevenNotSent('ElevenLabs ยังไม่ได้รับคำขอนี้ เพราะเซิร์ฟเวอร์ไม่มี ELEVENLABS_API_KEY')
    if not (key.isascii() and key.isprintable()):  # A header cannot carry a pasted quotation mark or line break.
        raise ElevenNotSent('ElevenLabs ยังไม่ได้รับคำขอนี้ เพราะ ELEVENLABS_API_KEY บนเซิร์ฟเวอร์ผิดรูปแบบ')
    return {'xi-api-key': key, 'content-type': 'application/json'}


def _not_received(error):
    """The error to raise when no answer came back. Only a connection that was never opened proves that nothing was sent."""
    from urllib3.exceptions import NewConnectionError
    reason = getattr(error.args[0], 'reason', None) if error.args else None
    if isinstance(error, requests.exceptions.ConnectTimeout) or isinstance(reason, NewConnectionError):
        return ElevenUnreachable('ElevenLabs ติดต่อไม่ได้ในขณะนี้ · ยังไม่ได้ส่งคำขอทำเสียงนี้')
    if isinstance(error, ValueError):  # requests checks the address and the headers before it connects.
        return ElevenNotSent('ElevenLabs ยังไม่ได้รับคำขอนี้ เพราะที่อยู่หรือ ELEVENLABS_API_KEY บนเซิร์ฟเวอร์ผิดรูปแบบ')
    return _unknown('รอคำตอบเกินเวลา' if isinstance(error, requests.Timeout) else 'การเชื่อมต่อขาดก่อนได้คำตอบ')


def _unknown(reason, status=None):
    return ElevenUnknownOutcome(f'ElevenLabs ไม่ได้ส่งผลคำขอทำเสียงนี้กลับมา ({reason}) · อาจทำเสียงและคิดเงินไปแล้ว', status=status)


def _failed(r):
    """The error to raise for an HTTP error answer."""
    status = r.status_code
    if status == 408 or status >= 500:
        return _unknown(f'HTTP {status}', status)
    try:
        detail = r.json()['detail']
    except (ValueError, KeyError, TypeError):
        detail = {}
    if isinstance(detail, list):  # Validation errors come as a list.
        detail = detail[0] if detail else {}
    if not isinstance(detail, dict):
        detail = {'message': detail}
    words = ' '.join(str(detail.get('message') or detail.get('msg') or '').split())
    # Provider texts can quote a key or an address. Keep the readable words only.
    words = re.sub(r'\S*(?:://|\bsk[-_])\S*|\S{24,}', '…', words)[:200]
    code = f'HTTP {status}' + (f': {words}' if words else '')
    if status == 429:
        return ElevenBusy(f'ElevenLabs ยังรับคำขอทำเสียงไม่ได้ ({code}) · ยังไม่ได้ทำเสียงนี้', status=status)
    if status == 402 or re.search('quota|credit', f"{detail.get('status')} {detail.get('code')} {words}", re.I):
        hint = ' · เติมเครดิต ElevenLabs แล้วทำต่อได้'
    else:
        hint = ' · ตรวจ ELEVENLABS_API_KEY และสิทธิ์ของบัญชีก่อนทำต่อ' if status in (401, 403) else ''
    return ElevenRejected(f'ElevenLabs ไม่รับคำขอทำเสียงนี้ ({code}) · ยังไม่ได้ทำเสียงนี้{hint}', status=status)


def _post(path, body, params=None, expect_json=True, timeout=300, attempts=1):
    """One paid request. ElevenLabs offers no idempotency key, so only a refusal for being busy (429) is ever repeated here,
    and only for a caller that asks for more attempts. Any other missing answer may already have been billed."""
    url = config.ELEVENLABS_BASE + path
    for attempt in range(attempts):
        try:
            r = requests.post(url, headers=_headers(), json=body, params=params or {}, timeout=timeout)
        except requests.RequestException as error:
            raise _not_received(error) from error
        if r.status_code == 429 and attempt < attempts - 1:
            time.sleep(2 ** attempt * 3)
            continue
        if r.status_code >= 400:
            raise _failed(r)
        cost = r.headers.get('character-cost') or r.headers.get('x-character-count')
        meta = {'request_id': r.headers.get('request-id'), 'character_cost': float(cost) if cost else None}
        with _checked(meta):
            return (r.json() if expect_json else r.content), meta


def cache_key(kind, payload):
    return kind + ':' + hashlib.sha256(json.dumps(payload, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def validated_alignment(data, text):
    """Use real character times only. Never interpolate a missing Thai alignment."""
    compact = lambda value: re.sub(r'\s+', '', value)
    for name in ('normalized_alignment', 'alignment'):
        align = data.get(name)
        if not isinstance(align, dict):
            continue
        chars = align.get('characters', [])
        starts = align.get('character_start_times_seconds', [])
        ends = align.get('character_end_times_seconds', [])
        if not chars or len(chars) != len(starts) or len(chars) != len(ends):
            continue
        if not all(isinstance(c, str) for c in chars) or compact(''.join(chars)) != compact(text):
            continue
        if any(not isinstance(t, (int, float)) or not math.isfinite(t) or t < 0 for t in starts + ends):
            continue
        if any(a > b for a, b in zip(starts, ends)) or any(a > b for a, b in zip(starts, starts[1:])) or any(a > b for a, b in zip(ends, ends[1:])):
            continue
        return align, name
    raise ElevenError('ไม่มีเวลาของตัวอักษรที่ตรงกับบทพูด')


def validate_dialogue_segments(data, voice_id, align):
    segments = data.get('voice_segments')
    if not isinstance(segments, list) or not segments:
        raise ElevenError('ไม่มีข้อมูลช่วงเสียง')
    for segment in segments:
        a, b = segment.get('start_time_seconds'), segment.get('end_time_seconds')
        lo, hi = segment.get('character_start_index'), segment.get('character_end_index')
        if segment.get('voice_id') != voice_id or segment.get('dialogue_input_index') != 0 or not all(isinstance(t, (int,float)) and math.isfinite(t) for t in (a,b)) or not 0 <= a <= b or not isinstance(lo,int) or not isinstance(hi,int) or not 0 <= lo <= hi <= len(align['characters']):
            raise ElevenError('เวลาหรือเสียงของผู้พูดไม่ตรงกับที่ขอ')


def tts_with_timestamps(text, voice_id, model_id='eleven_v4', language_code='th', stability=0.4, similarity_boost=0.75,
                        previous_text=None, next_text=None, speed=None):
    if not voice_id:
        raise ElevenNotSent('ElevenLabs ยังไม่ได้รับคำขอนี้ เพราะยังไม่ได้เลือกเสียงพากย์')
    if model_id == 'eleven_v4':
        if len(text) > 2000:
            raise ElevenNotSent('ElevenLabs ยังไม่ได้รับคำขอนี้ เพราะบทพูดช่วงนี้ยาวเกิน 2,000 ตัวอักษร')
        body = {'inputs': [{'text': text, 'voice_id': voice_id}], 'model_id': model_id,
                'language_code': language_code, 'settings': {'stability': stability, 'similarity': similarity_boost}}
        path = '/v1/text-to-dialogue/with-timestamps'
    else:
        body = {'text': text, 'model_id': model_id, 'language_code': language_code,
                'voice_settings': {'stability': stability, 'similarity_boost': similarity_boost}}
        if speed:
            body['voice_settings']['speed'] = max(.7, min(1.2, float(speed)))
        if previous_text:
            body['previous_text'] = previous_text
        if next_text:
            body['next_text'] = next_text
        path = f'/v1/text-to-speech/{voice_id}/with-timestamps'
    # POST has no guaranteed provider idempotency. The caller reserves before it;
    # a timeout/5xx is ambiguous and must not trigger another paid model/request.
    data, meta = _post(path, body, {'output_format': 'mp3_44100_128'}, attempts=1)
    with _checked(meta):
        audio = base64.b64decode(data.get('audio_base64', ''), validate=True)
        align, origin = validated_alignment(data, text)
        if not audio:
            raise ElevenError('ไม่มีไฟล์เสียงพากย์')
        if model_id == 'eleven_v4':
            validate_dialogue_segments(data,voice_id,align)
    meta.update(model_id=model_id, alignment_source=origin, voice_segments=data.get('voice_segments', []),
                speed_ignored=model_id == 'eleven_v4' and bool(speed and speed != 1))
    return audio, align, meta


def sound_effect(prompt, duration, prompt_influence=0.5, model_id='eleven_text_to_sound_v2', loop=False):
    if model_id not in ('eleven_text_to_sound_v3', 'eleven_text_to_sound_v2'):
        raise ElevenNotSent('ElevenLabs ยังไม่ได้รับคำขอนี้ เพราะไม่รองรับโมเดลเสียงประกอบที่เลือก')
    if loop and model_id != 'eleven_text_to_sound_v2':
        raise ElevenNotSent('ElevenLabs ยังไม่ได้รับคำขอนี้ เพราะโมเดลเสียงประกอบ v3 ทำเสียงวนไม่ได้')
    if not .5 <= float(duration) <= 30:
        raise ElevenNotSent('ElevenLabs ยังไม่ได้รับคำขอนี้ เพราะเสียงประกอบต้องยาว 0.5–30 วินาที')
    body = {'text': prompt, 'duration_seconds': duration, 'prompt_influence': prompt_influence, 'model_id': model_id, 'loop': loop}
    audio, meta = _post('/v1/sound-generation', body, {'output_format': 'mp3_44100_128'}, expect_json=False, attempts=1)
    if not audio:
        raise unusable('ไม่มีไฟล์เสียงประกอบ', meta)
    meta.update(model_id=model_id, prompt=prompt, duration=duration)
    return audio, meta


def music(prompt, length_ms, model_id='music_v1'):
    body = {'prompt': prompt, 'music_length_ms': int(max(3000, min(600000, length_ms))), 'model_id': model_id, 'force_instrumental': True}
    audio, meta = _post('/v1/music', body, {'output_format': 'mp3_44100_128'}, expect_json=False, timeout=600, attempts=1)
    if not audio:
        raise unusable('ไม่มีไฟล์เพลง', meta)
    return audio, meta


# ---------------------------------------------------------------- development fake (MOTION_FAKE_ELEVEN=1); never used in production
if __import__('os').environ.get('MOTION_FAKE_ELEVEN') == '1':
    import subprocess as _sp

    def _tone(seconds, freq=220):
        return _sp.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', f'sine=frequency={freq}:duration={seconds:.3f}',
                        '-af', 'volume=0.4,tremolo=f=6:d=0.8', '-b:a', '128k', '-f', 'mp3', '-'], capture_output=True, check=True).stdout

    def tts_with_timestamps(text, voice_id, model_id='fake', language_code='th', stability=0.4, similarity_boost=0.75, previous_text=None, next_text=None, speed=None):
        per = 0.075 / (speed or 1.0)
        chars = list(text)
        st = [0.2 + i * per for i in range(len(chars))]
        en = [s + per for s in st]
        return _tone(0.2 + len(chars) * per + 0.3), {'characters': chars, 'character_start_times_seconds': st, 'character_end_times_seconds': en}, {'model_id': 'fake', 'character_cost': len(text)}

    def sound_effect(prompt, duration, prompt_influence=0.5):
        return _tone(duration, 880), {'character_cost': None}

    def music(prompt, length_ms, model_id='music_v1'):
        return _tone(length_ms / 1000, 330), {'character_cost': None}
