import base64, json, unittest
from unittest.mock import patch
import requests
from urllib3.exceptions import MaxRetryError, NewConnectionError, ReadTimeoutError
from motion_worker import config, eleven
from motion_worker.creative_ledger import ProviderBusy, RefusedCall, UnusableReply


class CreativeAudioTests(unittest.TestCase):
    def fixture(self,text='ฝัน'):
        a={'characters':list(text),'character_start_times_seconds':[i*.1 for i in range(len(text))],'character_end_times_seconds':[(i+1)*.1 for i in range(len(text))]}
        return {'audio_base64':base64.b64encode(b'mocked-mp3').decode(),'normalized_alignment':a,'voice_segments':[{'voice_id':'voice-original','start_time_seconds':0,'end_time_seconds':.3,'character_start_index':0,'character_end_index':len(text),'dialogue_input_index':0}]}
    def test_v4_uses_dialogue_settings_original_voice_and_real_alignment(self):
        with patch.object(eleven,'_post',return_value=(self.fixture(),{'request_id':'mock'})) as post:
            _,a,m=eleven.tts_with_timestamps('ฝัน','voice-original',speed=1.1)
            args,kwargs=post.call_args
            self.assertEqual(args[0],'/v1/text-to-dialogue/with-timestamps');self.assertEqual(args[1]['inputs'],[{'text':'ฝัน','voice_id':'voice-original'}])
            self.assertNotIn('voice_settings',args[1]);self.assertEqual(args[1]['model_id'],'eleven_v4');self.assertEqual(kwargs['attempts'],1)
            self.assertEqual(''.join(a['characters']),'ฝัน');self.assertEqual(m['alignment_source'],'normalized_alignment')
    def test_unsupported_v4_does_not_bill_another_model(self):
        with patch.object(eleven,'_post',side_effect=eleven.ElevenError('400 unsupported model')) as post:
            with self.assertRaises(eleven.ElevenError):eleven.tts_with_timestamps('ฝัน','voice-original')
            self.assertEqual(post.call_count,1)
    def test_invalid_or_missing_timing_is_never_estimated(self):
        data=self.fixture();data['normalized_alignment']['character_start_times_seconds'][1]=float('nan')
        with self.assertRaises(eleven.ElevenError):eleven.validated_alignment(data,'ฝัน')
        with self.assertRaises(eleven.ElevenError):eleven.validated_alignment(self.fixture(),'กิน')
        with self.assertRaises(eleven.ElevenError):eleven.validated_alignment({},'ฝัน')
    def test_sfx_v3_explicit_model_and_no_unsupported_loop(self):
        with patch.object(eleven,'_post',return_value=(b'mock-sfx',{})) as post:
            _,meta=eleven.sound_effect('wood tap',1,model_id='eleven_text_to_sound_v3')
            self.assertEqual(post.call_args.args[1]['model_id'],'eleven_text_to_sound_v3');self.assertEqual(meta['duration'],1)
            with self.assertRaises(eleven.ElevenError):eleven.sound_effect('wood tap',1,model_id='eleven_text_to_sound_v3',loop=True)
            self.assertEqual(post.call_count,1)

    def failure(self,outcome,ask=lambda:eleven.music('calm',5000)):
        """The error after exactly one request that ends like this."""
        if isinstance(outcome,tuple):
            status,body=outcome;outcome=requests.Response()
            outcome.status_code=status;outcome._content=body if isinstance(body,bytes) else json.dumps(body).encode()
            outcome.headers.update({'request-id':'receipt','character-cost':'12'})
        with patch.object(config,'ELEVENLABS_API_KEY','fixture'),patch.object(requests,'post',side_effect=[outcome]) as post:
            with self.assertRaises(eleven.ElevenError) as caught:ask()
            post.assert_called_once()
        self.assertRegex(str(caught.exception),'^ElevenLabs ')
        return caught.exception

    def test_an_error_answer_means_that_nothing_was_made(self):
        for status,body,words in [
                (401,{'detail':{'status':'quota_exceeded','message':'This request exceeds your quota.'}},'HTTP 401: This request exceeds your quota.*เติมเครดิต'),
                (402,{'detail':{'type':'payment_required','code':'payment_issue','message':'Payment failed'}},'HTTP 402: Payment failed.*เติมเครดิต'),
                (401,{'detail':{'status':'invalid_api_key','message':'Invalid API key'}},'HTTP 401: Invalid API key.*ELEVENLABS_API_KEY'),
                (400,{'detail':'Voice not found'},'HTTP 400: Voice not found'),
                (422,{'detail':[{'loc':['body','text'],'msg':'field required'}]},'HTTP 422: field required'),
                (404,b'<html>',r'\(HTTP 404\)'),(400,{'detail':[]},r'\(HTTP 400\)'),(400,['unexpected'],r'\(HTTP 400\)')]:
            with self.subTest(status=status,body=body):
                error=self.failure((status,body))
                self.assertRegex(str(error),words)
                self.assertIsInstance(error,RefusedCall);self.assertNotIsInstance(error,ProviderBusy)
                self.assertEqual(error.status,status)

    def test_a_provider_text_never_brings_a_key_or_an_address_to_the_owner(self):
        text=str(self.failure((401,{'detail':{'message':'Key sk_1234567890 (sk-live-1) is wrong, see https://elevenlabs.io/app?token=1 '+'a'*40}})))
        self.assertNotRegex(text,'sk[-_]|https|token|a{24}')
        self.assertRegex(text,'Key … .* is wrong, see')

    def test_a_request_that_could_not_be_taken_may_be_sent_again(self):
        unopened=NewConnectionError(None,'refused')
        for outcome in [(429,{'detail':{'status':'system_busy','message':'The system is busy'}}),requests.ConnectTimeout(),
                        requests.ConnectionError(MaxRetryError(None,'/v1',unopened))]:
            with self.subTest(outcome=outcome):self.assertIsInstance(self.failure(outcome),ProviderBusy)

    def test_an_answer_that_never_arrived_may_have_been_billed(self):
        for outcome,words in [((500,b'<html>'),'HTTP 500'),((503,{'detail':'overloaded'}),'HTTP 503'),((408,b''),'HTTP 408'),(requests.ReadTimeout(),'เกินเวลา'),
                              (requests.ConnectionError(MaxRetryError(None,'/v1',ReadTimeoutError(None,'/v1','late'))),'การเชื่อมต่อขาด'),
                              (requests.exceptions.ChunkedEncodingError('cut'),'การเชื่อมต่อขาด'),(requests.ConnectionError(),'การเชื่อมต่อขาด')]:
            with self.subTest(outcome=outcome):
                error=self.failure(outcome)
                self.assertIsInstance(error,eleven.ElevenUnknownOutcome)
                self.assertNotIsInstance(error,(RefusedCall,UnusableReply))
                self.assertRegex(str(error),words+'.*คิดเงินไปแล้ว')
                self.assertNotIn('ไม่ส่งซ้ำ',str(error),'an old job without a ledger does ask again')

    def test_audio_that_cannot_be_used_keeps_its_receipt(self):
        speech=lambda:eleven.tts_with_timestamps('ฝัน','voice-original')
        broken=[{**self.fixture(),**change} for change in ({'audio_base64':''},{'audio_base64':'!'},{'audio_base64':None},{'normalized_alignment':None},
                                                          {'voice_segments':[]},{'voice_segments':['x']})]
        for body,ask in [*[(b,speech) for b in broken],([],speech),(b'<html>',speech),(b'',lambda:eleven.music('calm',5000)),
                         (b'',lambda:eleven.sound_effect('tap',1))]:
            with self.subTest(body=body):
                error=self.failure((200,body),ask)
                self.assertIsInstance(error,UnusableReply)
                self.assertEqual((error.receipt,error.usage['character_cost']),('receipt',12))

    def test_a_request_that_cannot_be_sent_is_never_sent(self):
        with patch.object(requests,'post') as post:
            for ask in (lambda:eleven.tts_with_timestamps('ฝัน',''),lambda:eleven.tts_with_timestamps('ฝ'*2001,'voice-original'),
                        lambda:eleven.sound_effect('tap',31),lambda:eleven.sound_effect('tap',1,model_id='other')):
                with self.assertRaises(eleven.ElevenNotSent):ask()
            for key in ('','“fixture”','fixture\n','fix\nture'):
                with self.subTest(key=key),patch.object(config,'ELEVENLABS_API_KEY',key),self.assertRaisesRegex(eleven.ElevenNotSent,'ELEVENLABS_API_KEY') as caught:eleven.music('calm',5000)
                self.assertNotIn('fix',str(caught.exception))
            post.assert_not_called()
        self.assertIsInstance(self.failure(requests.exceptions.InvalidHeader('value')),eleven.ElevenNotSent)


if __name__=='__main__':unittest.main()
