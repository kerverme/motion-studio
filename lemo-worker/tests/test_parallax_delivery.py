"""No network. Parallax hands finished work to Cloudflare R2 when it is configured, without Google Drive."""
from contextlib import contextmanager
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

from motion_worker import config, r2
from lemo_worker.parallax import delivery, production

R2_SETTINGS = dict(R2_BUCKET='motion', R2_ENDPOINT='https://account.r2.cloudflarestorage.com', R2_KEY='key',
                   R2_SECRET='secret', R2_PUBLIC_BASE_URL='https://media.example', R2_PREFIX='ready-to-post')
NO_R2 = {k: '' for k in R2_SETTINGS if k != 'R2_PREFIX'}


class NoDrive:
    def __init__(self, *args, **kwargs):
        raise AssertionError('Google Drive used while R2 is configured')


class Result:
    def fetchone(self):
        return {'id': 1}


class Conn:
    def __init__(self):
        self.executed = []

    @contextmanager
    def transaction(self):
        yield

    def execute(self, sql, args=None):
        self.executed.append((' '.join(sql.split()), args))
        return Result()


class Db:
    def __init__(self, drive=False):
        self.lock = threading.Lock()
        self.conn = Conn()
        self.drive = drive
        self.queries = []

    def assign_episode_number(self, episode_id):
        return 7

    def q(self, sql, args=None):
        return []

    def one(self, sql, args=None):
        self.queries.append(sql)
        return {'?column?': 1} if self.drive else None


class Ctx:
    def __init__(self, folder):
        self.dir = folder
        self.prefix = 'jobs/fixture'
        self.job = {'id': '12345678-aaaa-bbbb-cccc-000000000000', 'episode_id': 'episode'}
        self.db = Db()
        self.saved = []
        self.r = {'GENERATING_AUDIO': {}, 'PARALLAX': {'counts': {'delivery': {'done': 0, 'total': 1}}}}
        self.pkg = {'parallax': {'scenes': [], 'characters': [], 'style_bible': {}, 'settings': {'writing_brain': {}}},
                    'script': [], 'original_script': [], 'production': {'plan': {}, 'quote': {}},
                    'creative': {'scene_brain': {}, 'revision': 'r1'}}

    def path(self, *parts):
        q = os.path.join(self.dir, *parts)
        os.makedirs(os.path.dirname(q), exist_ok=True)
        return q

    def save(self, kind, local, key=None, ctype=None, meta=None):
        self.saved.append(key)
        return key


def _files(folder):
    final = Path(folder, 'final.mp4')
    final.write_bytes(b'video')
    Path(folder, 'final.mp4.srt').write_text('1\n00:00:00,000 --> 00:00:01,000\nทดสอบ\n', encoding='utf8')
    for pos in ('first', 'middle', 'last'):
        Path(folder, f'clip0.{pos}.png').write_bytes(b'png')
    return str(final), [str(Path(folder, 'clip0'))]


def _verified(client, path, key, mime):
    data = Path(path).read_bytes()
    return {'key': key, 'url': 'https://media.example/' + key, 'bytes': len(data), 'md5': 'md5', 'verified': True}


class R2Delivery(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.ctx = Ctx(self.tmp.name)
        self.final, self.clips = _files(self.tmp.name)
        self.patches = [patch.multiple(config, **R2_SETTINGS), patch.object(delivery, 'Drive', NoDrive),
                        patch.object(delivery, 'live', lambda ctx: None),
                        patch.object(delivery, 'lemo_claim_guard', lambda job: ('', ())),
                        patch.object(r2, '_client', lambda: object())]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.tmp.cleanup()

    def deliver(self):
        delivery.deliver(self.ctx, self.final, [], {'video': {'transitions': []}}, {}, [], self.clips)
        job = next(a for s, a in self.ctx.db.conn.executed if s.startswith("UPDATE jobs SET status='READY_TO_POST'"))
        return job[0].obj

    def test_r2_receives_every_file_and_the_handoff_links_the_video(self):
        with patch.object(r2, 'upload_verified', side_effect=_verified) as upload:
            result = self.deliver()
        prefix = 'ready-to-post/EP007_Parallax_12345678'
        self.assertEqual(result['storage'], 'r2')
        self.assertEqual(result['folder_id'], prefix)
        self.assertEqual(result['folder_url'], f'https://media.example/{prefix}/EP007_Parallax.mp4')
        self.assertEqual(upload.call_count, len(result['files']))
        self.assertTrue(all(f['url'].startswith('https://media.example/' + prefix + '/') for f in result['files']))
        self.assertTrue(all(f['verified'] and f['storage_key'] for f in result['files']))
        sql = [s for s, _ in self.ctx.db.conn.executed]
        self.assertTrue(any(s.startswith('INSERT INTO publication_handoffs') for s in sql))
        episode = next(a for s, a in self.ctx.db.conn.executed if s.startswith('UPDATE episodes'))
        self.assertEqual(episode[:2], (prefix, result['folder_url']))

    def test_unverified_r2_upload_blocks_the_handoff(self):
        def broken(client, path, key, mime):
            return {**_verified(client, path, key, mime), 'verified': key.endswith('.mp4')}
        with patch.object(r2, 'upload_verified', side_effect=broken):
            with self.assertRaisesRegex(RuntimeError, 'R2 verification failed'):
                self.deliver()
        self.assertEqual(self.ctx.db.conn.executed, [])

    def test_check_before_spending_needs_no_drive_connection(self):
        db = Db(drive=False)
        delivery.check(db)
        self.assertEqual(db.queries, [])


class Readiness(unittest.TestCase):
    def setUp(self):
        self.env = patch.dict(os.environ, PARALLAX_ENABLED='true', PARALLAX_PRODUCTION='true')
        self.env.start()
        self.probe = patch.object(production.images, 'probe', lambda: {'available': True})
        self.probe.start()

    def tearDown(self):
        self.probe.stop()
        self.env.stop()

    def capabilities(self, **settings):
        with patch.multiple(config, ELEVENLABS_API_KEY='eleven', BUCKET='work', **settings):
            return production.capabilities()

    def test_r2_delivery_is_ready_without_the_drive_token(self):
        cap = self.capabilities(INTERNAL_TOKEN='', **R2_SETTINGS)
        self.assertTrue(cap['ready'])
        self.assertEqual(cap['delivery'], 'r2')

    def test_partial_r2_settings_are_not_ready(self):
        cap = self.capabilities(INTERNAL_TOKEN='token', **{**R2_SETTINGS, 'R2_PUBLIC_BASE_URL': ''})
        self.assertFalse(cap['ready'])
        self.assertIsNone(cap['delivery'])

    def test_drive_remains_the_fallback_without_r2(self):
        cap = self.capabilities(INTERNAL_TOKEN='token', **NO_R2)
        self.assertTrue(cap['ready'])
        self.assertEqual(cap['delivery'], 'drive')
        self.assertFalse(self.capabilities(INTERNAL_TOKEN='', **NO_R2)['ready'])


if __name__ == '__main__':
    unittest.main()
