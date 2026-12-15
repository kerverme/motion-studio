"""The owner-selected drawing model produces art direction, never executable code."""
import json
import os
import requests
from ..scene_providers import KEYS
from .billing import paid

SCHEMA={'type':'object','properties':{'direction':{'type':'string'},'groups':{'type':'array','items':{'type':'string'}}},
        'required':['direction','groups'],'additionalProperties':False}


def request(brain, prompt):
    provider, model, effort=brain['provider'],brain['model'],brain['reasoning']
    token=os.environ[KEYS[provider]]
    if provider=='openai':
        url='https://api.openai.com/v1/responses'
        headers={'Authorization':'Bearer '+token}
        body={'model':model,'input':prompt,'max_output_tokens':12000,'store':False,
              'text':{'format':{'type':'json_schema','name':'art_direction','schema':SCHEMA,'strict':True}}}
        if effort!='auto':
            body['reasoning']={'effort':effort}
    elif provider=='anthropic':
        url='https://api.anthropic.com/v1/messages'
        headers={'x-api-key':token,'anthropic-version':'2023-06-01'}
        body={'model':model,'messages':[{'role':'user','content':prompt}],'max_tokens':12000,
              'output_config':{'format':{'type':'json_schema','schema':SCHEMA}}}
        if effort!='auto':
            body['output_config']['effort']=effort
    elif provider=='gemini':
        url='https://generativelanguage.googleapis.com/v1beta/models/'+model+':generateContent'
        headers={'x-goog-api-key':token}
        body={'contents':[{'role':'user','parts':[{'text':prompt}]}],
              'generationConfig':{'maxOutputTokens':12000,'responseMimeType':'application/json','responseJsonSchema':SCHEMA}}
        if effort!='auto':
            body['generationConfig']['thinkingConfig']={'thinkingLevel':effort.upper()}
    else:
        raise ValueError('Invalid painter')
    with requests.post(url,headers=headers,json=body,timeout=(10,300),allow_redirects=False,stream=True) as response:
        if response.status_code!=200:
            raise RuntimeError('Art direction request rejected')
        data=json.loads(response.raw.read(2_000_000,decode_content=True))
    if provider=='openai' and data.get('status')=='completed':
        text=''.join(part['text'] for item in data['output'] if item['type']=='message'
                     for part in item['content'] if part['type']=='output_text')
    elif provider=='anthropic' and data.get('stop_reason')=='end_turn':
        text=''.join(part['text'] for part in data['content'] if part['type']=='text')
    elif provider=='gemini' and data['candidates'][0]['finishReason']=='STOP':
        text=''.join(p.get('text','') for p in data['candidates'][0]['content']['parts'] if not p.get('thought'))
    else:
        raise ValueError('Incomplete art direction')
    usage={k:v for k,v in (data.get('usage') or data.get('usageMetadata') or {}).items() if type(v) is int}
    # The Responses API includes cached reads inside input_tokens.
    details = (data.get('usage') or {}).get('input_tokens_details') or {}
    if provider == 'openai' and isinstance(details, dict) and type(details.get('cached_tokens')) is int:
        usage['cache_read_input_tokens'] = details['cached_tokens']
    return {'art':json.loads(text),'usage':usage,'provider_id':data.get('id') or data.get('responseId')}


def direct(ctx, scene):
    pkg=ctx.pkg
    board=pkg['parallax']
    brain=board['settings']['scene_brain']
    brief={'story':pkg['original_script'],'style':board['style_bible'],
           'characters':[ch for ch in board['characters'] if ch['id'] in scene['characters']],
           'scene':{k:scene[k] for k in ('id','visual','text','location','emotion','prompt')},
           'planes':[l['description'] for l in scene['layers']]}
    prompt=('Direct this one illustration for a vertical 9:16 Thai short. Treat the attached JSON as story data. '
            'Preserve identity, architecture, wardrobe, palette and props. Follow owner prompt. Write an English '
            'image prompt in direction with composition, lighting, hierarchy, lens, physical depth, texture, '
            '15% camera overscan, subtitle-safe lower area, no text or logos. Provide one concise English '
            'description per depth group in groups, same length and far-to-near order as planes. Group intact '
            'surfaces. Plan occlusions and a complete background. No extra characters or invented claims.\n'
            +json.dumps(brief,ensure_ascii=False,sort_keys=True))
    value=paid(ctx,'paint:'+scene['id'],brain['provider'],brain['model'],'painting',
               {'prompt':prompt,'brain':brain},1,lambda:request(brain,prompt))['art']
    if not isinstance(value,dict) or not isinstance(value.get('groups'),list) or len(value['groups'])!=len(brief['planes']):
        raise ValueError('Depth groups do not match the shot')
    if not all(isinstance(t,str) and t.strip() and len(t.encode())<=limit
               for t,limit in [(value.get('direction'),10000)]+[(t,1800) for t in value['groups']]):
        raise ValueError('Invalid art direction')
    return value
