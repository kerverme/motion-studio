"""Official structured-output adapters for Lemo scene authors. One POST per reservation."""
import json
import os
import re
import time
from html.parser import HTMLParser
import requests
from motion_worker.creative_ledger import ProviderBusy, RefusedCall, UnusableReply
from . import world

SCHEMA = {'type': 'object', 'properties': {'html': {'type': 'string'}, 'description': {'type': 'string'}},
          'required': ['html', 'description'], 'additionalProperties': False}
KEYS = {'openai': 'OPENAI_API_KEY', 'gemini': 'GEMINI_API_KEY', 'anthropic': 'ANTHROPIC_API_KEY'}
NAMES = {'openai': 'OpenAI', 'gemini': 'Gemini', 'anthropic': 'Claude'}
# HTTP answers to a request the provider did not process, so nothing is billed. Any other failure
# (a timeout, a broken connection, a server error) may still have been billed and is never sent again.
REFUSED = {400, 401, 402, 403, 404, 413, 422}
BUSY = {'openai': {429}, 'anthropic': {429, 529}, 'gemini': {429, 500, 502, 503, 504}}
# Exact IDs that accept thinking {type:'adaptive'}, as in api/src/planner-providers.ts. Claude 4.6-4.8
# draw without any thinking unless it is requested, whatever effort the owner approved.
ADAPTIVE = {'claude-fable-5-2', 'claude-mythos-5-2', 'claude-fable-5-1', 'claude-mythos-5-1', 'claude-fable-5', 'claude-mythos-5',
            'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6',
            'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-haiku-5-5'}
# Reasoning counts against the output ceiling and is billed even when the scene is cut off,
# so the deepest levels get room for both.
DEEP_OUTPUT = {'xhigh': 40000, 'max': 64000}
STREAM_SECONDS = 1800
# The request that paints the world of a whole film writes for longer. Whoever stops waiting pays for nothing.
LONG_SECONDS = 2700


def check_accepted(reply, provider):
    status = getattr(reply, 'status_code', 200)
    if status in REFUSED or status in BUSY[provider]:
        try:
            body = reply.json()
            detail = str((body[0] if isinstance(body, list) else body)['error']['message'])
        except (ValueError, KeyError, IndexError, TypeError, requests.RequestException):
            detail = ''
        # Provider texts can quote part of a key or an internal address. Keep the readable words only.
        detail = re.sub(r'\S*(?:://|\bsk-|\bAIza)\S*|\S{24,}', '…', ' '.join(detail.split()))[:200]
        busy = status in BUSY[provider]
        raise (ProviderBusy if busy else RefusedCall)(
            f"{NAMES[provider]} {'ยังรับคำขอเขียนฉากไม่ได้' if busy else 'ไม่รับคำขอเขียนฉากนี้'} (HTTP {status}"
            + (f': {detail}' if detail else '') + ') · คำขอนี้ไม่ถูกคิดเงิน')
    reply.raise_for_status()


def output_limit(provider, effort, room=0):
    """Output ceiling of one drawing request, including reasoning tokens. `room` is for an answer that is longer than one scene."""
    limit = min(32000, max(12000, int(os.environ.get('LEMO_CODE_MAX_OUTPUT_TOKENS', '12000'))))
    if provider == 'gemini':
        # The model catalog only guarantees 32,000 output tokens for a Gemini model.
        return 32000 if room or effort in DEEP_OUTPUT else limit
    limit = max(limit, DEEP_OUTPUT.get(effort, 0))
    return min(96000, limit + room) if room else limit


def scene_brain(creative):
    saved = creative.get('scene_brain') or creative.get('settings', {}).get('scene_brain')
    return saved or {'provider': 'openai', 'model': creative.get('model')}


def parse_scene(text, required=('html', 'description')):
    try:
        scene = json.loads(text)
    except ValueError:
        raise ValueError('ผลการเขียนฉากไม่ใช่ JSON ที่สมบูรณ์') from None
    if (not isinstance(scene, dict) or set(scene) != {'html', 'description'}
            or not all(isinstance(v, str) for v in scene.values()) or not all(scene[k].strip() for k in required)
            or len(scene['html'].encode()) > 600000):
        raise ValueError('ผลการเขียนฉากไม่ตรงกับ schema ของ renderer')
    return scene


def parse_review(text):
    """The same answer shape as a drawing request. Empty html keeps the scene as it is."""
    return parse_scene(text, required=())


class SceneMarkup(HTMLParser):
    def __init__(self):
        super().__init__()
        self.canvas = self.script = False

    def handle_starttag(self, tag, attrs):
        self.canvas |= tag == 'canvas'
        self.script |= tag == 'script'
        if tag in ('iframe','object','embed','base'):
            raise ValueError('โค้ดฉากมีองค์ประกอบที่ renderer ไม่รองรับ')
        for name, value in attrs:
            if name in ('src','href') and value and not (tag == 'script' and value == '/core/lib.js'):
                raise ValueError('ฉากต้องใช้ทรัพยากรที่ renderer อนุญาต')


def validate_source(source):
    parser = SceneMarkup()
    parser.feed(source)
    parser.close()
    if not parser.script or not (parser.canvas or 'createElement' in source and 'canvas' in source):
        raise ValueError('โค้ดฉากต้องมี Canvas และสคริปต์วาดภาพ')
    if not re.search(r'\b(?:(?:window|globalThis)\s*\.\s*render|function\s+render)\b', source) or 'READY' not in source:
        raise ValueError('โค้ดฉากขาด render หรือ READY ที่ renderer ต้องใช้')


def usable(provider, check, content, usage, receipt):
    """Check a finished answer. It is billed whether or not it holds a scene."""
    try:
        return check(content)
    except ValueError as error:
        raise UnusableReply(f'{NAMES[provider]} ตอบโค้ดฉากที่ใช้ไม่ได้ ({error})', usage, receipt) from error


def content_parts(items, claude):
    """Texts and saved images in the order the brain should read them."""
    parts = []
    for item in items:
        if isinstance(item, str):
            parts.append({'type': 'text', 'text': item} if claude else {'text': item})
            continue
        match = re.fullmatch(r'data:(image/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)', item['reference_image'])
        if not match:
            raise ValueError('อ่านรูปอ้างอิงตัวละครที่บันทึกไว้ไม่ได้')
        mime, data = match.groups()
        parts.append({'type': 'image', 'source': {'type': 'base64', 'media_type': mime, 'data': data}}
                     if claude else {'inlineData': {'mimeType': mime, 'data': data}})
    return parts


def structured_response(ctx, reservation, brain, prompt, references, parse=parse_scene, room=0):
    provider, model = brain['provider'], brain['model']
    if provider not in ('gemini', 'anthropic') or not re.fullmatch(r'[a-zA-Z0-9._-]{1,120}', model):
        raise ValueError('สมองเขียนฉากไม่ถูกต้อง')
    key = os.environ.get(KEYS[provider])
    if not key:
        raise RuntimeError(f'{provider} ยังไม่ได้ตั้งค่าบน lemo-worker')
    claude, effort = provider == 'anthropic', brain.get('reasoning')
    limit = output_limit(provider, effort, room)
    parts = content_parts((prompt, *references), claude)
    if claude:
        alike, now, own = prompt.partition(world.NOW)
        if now and not room:
            # Requests that follow each other begin alike here. A scene is rendered in between, so five minutes, the usual time, would be too short.
            parts[:1] = [{'type': 'text', 'text': alike, 'cache_control': {'type': 'ephemeral', 'ttl': '1h'}}, {'type': 'text', 'text': now + own}]
        url = 'https://api.anthropic.com/v1/messages'
        headers = {'x-api-key': key, 'anthropic-version': '2023-06-01'}
        body = {'model': model, 'max_tokens': limit, 'stream': True, 'output_config': {'format': {'type': 'json_schema', 'schema': SCHEMA}},
                'messages': [{'role': 'user', 'content': parts}]}
        if model in ADAPTIVE:
            body['thinking'] = {'type': 'adaptive'}
    else:
        url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':streamGenerateContent?alt=sse'
        headers = {'x-goog-api-key': key}
        body = {'contents': [{'role': 'user', 'parts': parts}],
                'generationConfig': {'maxOutputTokens': limit, 'responseMimeType': 'application/json', 'responseJsonSchema': SCHEMA}}
    if effort and effort != 'auto':
        if claude:
            body['output_config']['effort'] = effort
        else:
            body['generationConfig']['thinkingConfig'] = {'thinkingLevel': effort.upper()}

    def save(receipt, usage):
        ctx.db.q('UPDATE creative_calls SET provider_id=%s,usage=%s WHERE id=%s', (receipt, json.dumps({**usage, 'painted_world': True} if room else usage), reservation))

    # Deep reasoning can outlast any single-response timeout. A stream keeps the connection alive
    # and records the receipt before the scene is finished.
    with requests.post(url, headers=headers, json=body, timeout=(10, 300), allow_redirects=False, stream=True) as reply:
        check_accepted(reply, provider)
        text, reason, detail, usage, receipt = (claude_reply if claude else gemini_reply)(reply, save, LONG_SECONDS if room else STREAM_SECONDS)
    name = NAMES[provider]
    if not reason:
        raise RuntimeError(f'{name} ส่งฉากมาไม่ครบก่อนการเชื่อมต่อจบ ตรวจคำขอเดิมก่อนเขียนใหม่')
    if reason in ('max_tokens', 'MAX_TOKENS'):
        raise UnusableReply(f'{name} ใช้ครบ {limit:,} โทเค็นก่อนเขียนฉากจบ', usage, receipt)
    if reason not in ('end_turn', 'STOP'):
        raise UnusableReply(f'{name} ปฏิเสธหรือหยุดเขียนฉากนี้ ({detail or reason})', usage, receipt)
    return usable(provider, parse, text, usage, receipt), usage, receipt


def events(reply, name, seconds):
    """The JSON payloads of a server-sent event stream."""
    deadline, data = time.monotonic() + seconds, []
    for line in reply.iter_lines():
        if time.monotonic() > deadline:
            raise TimeoutError(f'{name} เขียนฉากไม่จบภายใน {seconds // 60} นาที ตรวจคำขอเดิมก่อนเขียนใหม่')
        if line.startswith(b'data:'):
            data.append(line[5:].strip())
        elif not line and data:
            yield json.loads(b'\n'.join(data))
            data = []
    if data:
        yield json.loads(b'\n'.join(data))


def claude_reply(reply, save, seconds):
    text, reason, detail, usage, receipt = '', None, None, {}, None
    for event in events(reply, 'Claude', seconds):
        kind = event.get('type')
        if kind == 'message_start':
            receipt, usage = event['message'].get('id'), event['message'].get('usage') or {}
            save(receipt, usage)
        elif kind == 'content_block_delta' and event['delta'].get('type') == 'text_delta':
            text += event['delta']['text']
        elif kind == 'message_delta':
            reason = event['delta'].get('stop_reason') or reason
            detail = (event['delta'].get('stop_details') or {}).get('category') or detail
            usage = {**usage, **(event.get('usage') or {})}
            save(receipt, usage)
        elif kind == 'error':
            raise RuntimeError('Claude หยุดระหว่างเขียนฉาก (' + str((event.get('error') or {}).get('type'))[:80] + ') ตรวจคำขอเดิมก่อนเขียนใหม่')
    return text, reason, detail, usage, receipt


def gemini_reply(reply, save, seconds):
    text, reason, usage, receipt = '', None, {}, None
    for event in events(reply, 'Gemini', seconds):
        if event.get('error'):
            raise RuntimeError('Gemini หยุดระหว่างเขียนฉาก (' + str(event['error'].get('status'))[:80] + ') ตรวจคำขอเดิมก่อนเขียนใหม่')
        first, receipt, usage = receipt is None, event.get('responseId') or receipt, event.get('usageMetadata') or usage
        if first:
            save(receipt, usage)
        candidate = (event.get('candidates') or [{}])[0]
        text += ''.join(part.get('text', '') for part in (candidate.get('content') or {}).get('parts') or [] if not part.get('thought'))
        reason = candidate.get('finishReason') or (event.get('promptFeedback') or {}).get('blockReason') or reason
    save(receipt, usage)
    return text, reason, None, usage, receipt
