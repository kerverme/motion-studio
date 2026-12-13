"""Official structured-output adapters for Lemo scene authors. One POST per reservation."""
import json
import os
import re
from html.parser import HTMLParser
import requests

SCHEMA = {'type': 'object', 'properties': {'html': {'type': 'string'}, 'description': {'type': 'string'}},
          'required': ['html', 'description'], 'additionalProperties': False}
KEYS = {'openai': 'OPENAI_API_KEY', 'gemini': 'GEMINI_API_KEY', 'anthropic': 'ANTHROPIC_API_KEY'}


def scene_brain(creative):
    saved = creative.get('scene_brain') or creative.get('settings', {}).get('scene_brain')
    return saved or {'provider': 'openai', 'model': creative.get('model')}


def parse_scene(text):
    scene = json.loads(text)
    if (not isinstance(scene, dict) or set(scene) != {'html', 'description'}
            or not all(isinstance(v, str) and v.strip() for v in scene.values())
            or len(scene['html'].encode()) > 600000):
        raise ValueError('ผลการเขียนฉากไม่ตรงกับ schema ของ renderer')
    return scene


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


def image_parts(references, claude):
    parts = []
    for ref in references:
        match = re.fullmatch(r'data:(image/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)', ref['reference_image'])
        if not match:
            raise ValueError('อ่านรูปอ้างอิงตัวละครที่บันทึกไว้ไม่ได้')
        mime, data = match.groups()
        parts.append({'type': 'image', 'source': {'type': 'base64', 'media_type': mime, 'data': data}}
                     if claude else {'inlineData': {'mimeType': mime, 'data': data}})
    return parts


def structured_response(ctx, reservation, brain, prompt, references):
    provider, model = brain['provider'], brain['model']
    if provider not in ('gemini', 'anthropic') or not re.fullmatch(r'[a-zA-Z0-9._-]{1,120}', model):
        raise ValueError('สมองเขียนฉากไม่ถูกต้อง')
    key = os.environ.get(KEYS[provider])
    if not key:
        raise RuntimeError(f'{provider} ยังไม่ได้ตั้งค่าบน lemo-worker')
    limit = min(32000, max(12000, int(os.environ.get('LEMO_CODE_MAX_OUTPUT_TOKENS', '12000'))))
    claude = provider == 'anthropic'
    parts = image_parts(references, claude)
    if claude:
        url = 'https://api.anthropic.com/v1/messages'
        headers = {'x-api-key': key, 'anthropic-version': '2023-06-01'}
        body = {'model': model, 'max_tokens': limit, 'output_config': {'format': {'type': 'json_schema', 'schema': SCHEMA}},
                'messages': [{'role': 'user', 'content': [{'type': 'text', 'text': prompt}, *parts]}]}
    else:
        url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent'
        headers = {'x-goog-api-key': key}
        body = {'contents': [{'role': 'user', 'parts': [{'text': prompt}, *parts]}],
                'generationConfig': {'maxOutputTokens': limit, 'responseMimeType': 'application/json', 'responseJsonSchema': SCHEMA}}
    effort = brain.get('reasoning')
    if effort and effort != 'auto':
        if claude:
            body['output_config']['effort'] = effort
        else:
            body['generationConfig']['thinkingConfig'] = {'thinkingLevel': effort.upper()}
    reply = requests.post(url, headers=headers, json=body, timeout=(10, 300), allow_redirects=False)
    reply.raise_for_status()
    data = reply.json()
    receipt = data.get('id' if claude else 'responseId')
    usage = data.get('usage' if claude else 'usageMetadata', {})
    ctx.db.q('UPDATE creative_calls SET provider_id=%s,usage=%s WHERE id=%s', (receipt, json.dumps(usage), reservation))
    if claude:
        if data.get('stop_reason') != 'end_turn':
            raise ValueError('Claude เขียนฉากไม่สมบูรณ์ ตรวจคำขอเดิมก่อนเขียนใหม่')
        text = ''.join(block['text'] for block in data['content'] if block.get('type') == 'text')
    else:
        candidate = (data.get('candidates') or [{}])[0]
        if candidate.get('finishReason') != 'STOP':
            raise ValueError('Gemini เขียนฉากไม่สมบูรณ์ ตรวจคำขอเดิมก่อนเขียนใหม่')
        text = ''.join(part.get('text', '') for part in candidate['content']['parts'] if not part.get('thought'))
    return parse_scene(text), usage, receipt
