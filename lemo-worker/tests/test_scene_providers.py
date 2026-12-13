import json
import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path[:0] = [str(Path(__file__).resolve().parents[1]), str(Path(__file__).resolve().parents[2] / 'worker')]
from lemo_worker import coding
from lemo_worker.scene_providers import SCHEMA, parse_scene, validate_source

SOURCE = '<html><head></head><body><canvas></canvas><script>window.READY=true;window.render=t=>{};</script></body></html>'
TEXT = json.dumps({'html': SOURCE, 'description': 'ฉากทดสอบ'})
PHOTO = {'reference_image': 'data:image/png;base64,bW9jaw=='}


class SceneProviderTests(unittest.TestCase):
    def test_three_selected_models_receive_schema_and_reference(self):
        for provider, model, key in [('openai','gpt-6.2-sol','OPENAI_API_KEY'),('anthropic','claude-sonnet-4-6','ANTHROPIC_API_KEY'),
                                     ('gemini','gemini-4-neon','GEMINI_API_KEY')]:
            with self.subTest(provider=provider):
                brain = {'provider': provider, 'model': model, 'reasoning':'xhigh' if provider=='gemini' else 'max'}
                ctx = SimpleNamespace(pkg={'creative': {'model':'planner-only','reasoning':'medium','scene_brain':brain}}, db=Mock())
                ctx.db.one.return_value = None
                data = {'openai':{'status':'completed','id':'openai-id','output':[{'content':[{'type':'output_text','text':TEXT}]}]},
                        'anthropic':{'stop_reason':'end_turn','id':'claude-id','content':[{'type':'text','text':TEXT}]},
                        'gemini':{'responseId':'gemini-id','candidates':[{'finishReason':'STOP','content':{'parts':[{'text':TEXT}]}}]}}[provider]
                with patch.dict(os.environ,{key:'fixture'},clear=True), patch('requests.post') as post:
                    post.return_value.json.return_value = data
                    scene,_,receipt = coding.response(ctx,'reservation-id','style, duration, Thai film',[PHOTO])
                    self.assertTrue(receipt);validate_source(scene['html'])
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
                        self.assertEqual(url,'https://generativelanguage.googleapis.com/v1beta/models/'+model+':generateContent')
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
