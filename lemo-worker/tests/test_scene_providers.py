import io
import json
import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
import requests

sys.path[:0] = [str(Path(__file__).resolve().parents[1]), str(Path(__file__).resolve().parents[2] / 'worker')]
from lemo_worker import coding, scene_providers
from lemo_worker.scene_providers import SCHEMA, parse_scene, validate_source

SOURCE = '<html><head></head><body><canvas></canvas><script>window.READY=true;window.render=t=>{};</script></body></html>'
TEXT = json.dumps({'html': SOURCE, 'description': 'ฉากทดสอบ'})
PHOTO = {'reference_image': 'data:image/png;base64,bW9jaw=='}


class Wire(io.BytesIO):
    """A connection that delivers a few bytes at a time and can break off."""
    broken = None

    def read(self, size=-1):
        chunk = super().read(7)
        if not chunk and self.broken:
            raise self.broken
        return chunk


def stream(*events, broken=None):
    reply = requests.Response()
    reply.status_code, reply.headers['Content-Type'] = 200, 'text/event-stream'
    reply.raw = Wire(''.join(f"event: {event.get('type', 'message')}\r\ndata: {json.dumps(event, ensure_ascii=False)}\r\n\r\n" for event in events).encode())
    reply.raw.broken = broken
    return reply


def claude(text=TEXT, stop='end_turn', **delta):
    middle = len(text) // 2
    return [{'type': 'message_start', 'message': {'id': 'claude-id', 'usage': {'input_tokens': 11, 'output_tokens': 1}}},
            {'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'thinking', 'thinking': ''}},
            {'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'signature_delta', 'signature': 'c2ln'}},
            {'type': 'ping'},
            {'type': 'content_block_start', 'index': 1, 'content_block': {'type': 'text', 'text': ''}},
            {'type': 'content_block_delta', 'index': 1, 'delta': {'type': 'text_delta', 'text': text[:middle]}},
            {'type': 'content_block_delta', 'index': 1, 'delta': {'type': 'text_delta', 'text': text[middle:]}},
            {'type': 'message_delta', 'delta': {'stop_reason': stop, **delta}, 'usage': {'output_tokens': 900}},
            {'type': 'message_stop'}]


def gemini(text=TEXT, finish='STOP'):
    middle = len(text) // 2
    def part(content, **more):
        return {'responseId': 'gemini-id', 'usageMetadata': {'promptTokenCount': 11, 'candidatesTokenCount': 900, 'thoughtsTokenCount': 40},
                'candidates': [{'content': {'parts': content}, **more}]}
    return [part([{'text': 'private plan', 'thought': True}]), part([{'text': text[:middle]}]), part([{'text': text[middle:]}], finishReason=finish)]


REPLIES = {'openai': lambda: Mock(json=lambda: {'status': 'completed', 'id': 'openai-id', 'output': [{'content': [{'type': 'output_text', 'text': TEXT}]}]}),
           'anthropic': lambda: stream(*claude()), 'gemini': lambda: stream(*gemini())}
KEYS = {'openai': 'OPENAI_API_KEY', 'anthropic': 'ANTHROPIC_API_KEY', 'gemini': 'GEMINI_API_KEY'}


def draw(provider, model, reasoning=None, reply=None, env=None):
    """Runs one drawing request against a recorded reply. Returns (result or error, sent body, url, saved receipts)."""
    brain = {'provider': provider, 'model': model, **({'reasoning': reasoning} if reasoning else {})}
    ctx = SimpleNamespace(pkg={'creative': {'model': 'planner-only', 'reasoning': 'medium', 'scene_brain': brain}}, db=Mock())
    ctx.db.one.return_value = None
    with patch.dict(os.environ, {KEYS[provider]: 'fixture', **(env or {})}, clear=True), patch('requests.post') as post:
        post.return_value = reply or REPLIES[provider]()
        try:
            result = coding.response(ctx, 'reservation-id', 'style, duration, Thai film', [PHOTO])
        except Exception as error:
            result = error
    assert post.call_count == 1, 'a drawing request is never sent twice'
    return result, post.call_args.kwargs['json'], post.call_args.args[0], [call.args for call in ctx.db.q.call_args_list]


def ceiling(provider, body):
    return body['max_output_tokens'] if provider == 'openai' else body['max_tokens'] if provider == 'anthropic' else body['generationConfig']['maxOutputTokens']


class SceneProviderTests(unittest.TestCase):
    def test_three_selected_models_receive_schema_and_reference(self):
        for provider, model, key in [('openai','gpt-6.2-sol','OPENAI_API_KEY'),('anthropic','claude-sonnet-4-6','ANTHROPIC_API_KEY'),
                                     ('gemini','gemini-4-neon','GEMINI_API_KEY')]:
            with self.subTest(provider=provider):
                brain = {'provider': provider, 'model': model, 'reasoning':'xhigh' if provider=='gemini' else 'max'}
                ctx = SimpleNamespace(pkg={'creative': {'model':'planner-only','reasoning':'medium','scene_brain':brain}}, db=Mock())
                ctx.db.one.return_value = None
                with patch.dict(os.environ,{key:'fixture'},clear=True), patch('requests.post') as post:
                    post.return_value = REPLIES[provider]()
                    scene,_,receipt = coding.response(ctx,'reservation-id','style, duration, Thai film',[PHOTO])
                    self.assertTrue(receipt);validate_source(scene['html'])
                    self.assertEqual(scene,{'html':SOURCE,'description':'ฉากทดสอบ'})
                    self.assertEqual(post.call_count,1)
                    url = post.call_args.args[0];body = post.call_args.kwargs['json']
                    self.assertIn('bW9jaw==',json.dumps(body));self.assertNotIn('planner-only',json.dumps(body))
                    if provider=='openai':
                        self.assertEqual(body['model'],model);schema=body['text']['format']['schema']
                        self.assertEqual(body['reasoning'],{'effort':'max'})
                    elif provider=='anthropic':
                        self.assertEqual(url,'https://api.anthropic.com/v1/messages')
                        self.assertEqual(body['model'],model);schema=body['output_config']['format']['schema']
                        self.assertEqual(body['output_config']['effort'],'max')
                    else:
                        self.assertEqual(url,'https://generativelanguage.googleapis.com/v1beta/models/'+model+':streamGenerateContent?alt=sse')
                        schema=body['generationConfig']['responseJsonSchema']
                        self.assertEqual(body['generationConfig']['thinkingConfig'],{'thinkingLevel':'XHIGH'})
                    self.assertEqual(schema,SCHEMA)

    def test_missing_keys_and_invalid_output_fail_closed(self):
        for provider in ('openai','gemini','anthropic'):
            with patch.dict(os.environ,{},clear=True),patch('requests.post') as post:
                ctx=SimpleNamespace(pkg={'creative':{'scene_brain':{'provider':provider,'model':'fixture'}}})
                with self.assertRaises(RuntimeError):coding.response(ctx,'id','prompt')
                post.assert_not_called()
        for value in ({'html':SOURCE},{'html':SOURCE,'description':4},{'html':SOURCE,'description':'text','extra':True}):
            with self.assertRaises(ValueError):parse_scene(json.dumps(value))
        with self.assertRaises(ValueError):validate_source('<p>ข้อความ</p>')

    def test_claude_models_that_draw_without_thinking_by_default_are_asked_to_think(self):
        for model in ('claude-opus-4-8','claude-opus-4-7','claude-opus-4-6','claude-sonnet-4-6','claude-opus-5-6','claude-sonnet-5-6','claude-opus-5-5'):
            with self.subTest(model=model):
                self.assertEqual(draw('anthropic',model,'high')[1].get('thinking'),{'type':'adaptive'})
        # Models without adaptive thinking reject the field, so an unknown or older ID never receives it.
        for model in ('claude-opus-4-5','claude-haiku-4-5','claude-next-1'):
            with self.subTest(model=model):
                self.assertNotIn('thinking',draw('anthropic',model)[1])

    def test_long_replies_are_streamed_and_their_receipt_is_saved_before_they_finish(self):
        broken = requests.exceptions.ChunkedEncodingError('connection lost')
        for provider,model,events in [('anthropic','claude-opus-5-6',claude()[:-2]),('gemini','gemini-4-neon',gemini()[:-1])]:
            with self.subTest(provider=provider):
                result,body,_,saved = draw(provider,model,'high',stream(*events,broken=broken))
                self.assertIs(result,broken)
                if provider=='anthropic':self.assertIs(body['stream'],True)
                self.assertEqual(saved[0][1][0],provider.replace('anthropic','claude')+'-id')
                self.assertEqual(saved[0][1][2],'reservation-id')
                usage = json.loads(saved[0][1][1])
                self.assertEqual(usage.get('input_tokens') or usage.get('promptTokenCount'),11)

    def test_finished_reply_saves_the_total_usage(self):
        for provider,model,key in [('anthropic','claude-opus-5-6','output_tokens'),('gemini','gemini-4-neon','candidatesTokenCount')]:
            with self.subTest(provider=provider):
                (_,usage,_),_,_,saved = draw(provider,model,'high')
                self.assertEqual(usage[key],900)
                self.assertEqual(json.loads(saved[-1][1][1])[key],900)

    def test_replies_without_a_scene_name_the_reason_and_keep_what_was_billed(self):
        cases = [('anthropic','claude-opus-5-6',stream(*claude(TEXT[:40],'max_tokens')),'โทเค็น'),
                 ('anthropic','claude-opus-5-6',stream(*claude('','refusal',stop_details={'type':'refusal','category':'bio'})),'ปฏิเสธ.*bio'),
                 ('anthropic','claude-opus-5-6',stream(*claude('<html>')),'JSON'),
                 ('gemini','gemini-4-neon',stream(*gemini(TEXT[:40],'MAX_TOKENS')),'โทเค็น'),
                 ('gemini','gemini-4-neon',stream(*gemini('','SAFETY')),'SAFETY'),
                 ('gemini','gemini-4-neon',stream({'responseId':'gemini-id','promptFeedback':{'blockReason':'OTHER'},'usageMetadata':{'promptTokenCount':11}}),'OTHER')]
        for provider,model,reply,message in cases:
            with self.subTest(provider=provider,message=message):
                result,_,_,saved = draw(provider,model,'high',reply)
                self.assertIsInstance(result,(RuntimeError,ValueError))
                self.assertRegex(str(result),message)
                receipt,usage,reservation = saved[-1][1]
                self.assertTrue(receipt.endswith('-id'));self.assertEqual(reservation,'reservation-id')
                self.assertIn(11,json.loads(usage).values())

    def test_a_reply_that_breaks_off_is_never_taken_for_a_finished_scene(self):
        stopped = {'type':'error','error':{'type':'overloaded_error','message':'Overloaded'}}
        for provider,model,reply,message in [('anthropic','claude-opus-5-6',stream(*claude()[:-2]),'ไม่ครบ'),
                 ('anthropic','claude-opus-5-6',stream(claude()[0],stopped),'overloaded_error'),
                 ('gemini','gemini-4-neon',stream(*gemini()[:-1]),'ไม่ครบ'),
                 ('gemini','gemini-4-neon',stream(gemini()[0],{'error':{'code':503,'status':'UNAVAILABLE'}}),'UNAVAILABLE')]:
            with self.subTest(provider=provider,message=message):
                result,_,_,saved = draw(provider,model,'high',reply)
                self.assertIsInstance(result,RuntimeError)
                self.assertRegex(str(result),message)
                self.assertTrue(saved[0][1][0].endswith('-id'))

    def test_a_reply_that_never_ends_stops_at_the_deadline(self):
        clock = iter(range(0,100000,600))
        with patch.object(scene_providers.time,'monotonic',lambda:next(clock)):
            result,_,_,_ = draw('anthropic','claude-opus-5-6','max')
        self.assertIsInstance(result,TimeoutError)

    def test_deep_levels_get_room_for_reasoning_and_a_complete_scene(self):
        for provider,model in [('openai','gpt-6.3-astra'),('anthropic','claude-opus-5-6')]:
            limits = {level:ceiling(provider,draw(provider,model,level,env={'LEMO_CODE_MAX_OUTPUT_TOKENS':'24000'})[1]) for level in ('low','high','xhigh','max')}
            self.assertEqual(limits,{'low':24000,'high':24000,'xhigh':40000,'max':64000},provider)
        # Studio only knows that a listed Gemini model accepts at least 32,000 output tokens.
        self.assertEqual(ceiling('gemini',draw('gemini','gemini-4-neon','xhigh',env={'LEMO_CODE_MAX_OUTPUT_TOKENS':'24000'})[1]),32000)
        self.assertEqual(ceiling('gemini',draw('gemini','gemini-4-neon','high',env={'LEMO_CODE_MAX_OUTPUT_TOKENS':'24000'})[1]),24000)
