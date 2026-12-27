"""No network. The owner's music-rights confirmation at approval stands in for a standing licence record."""
import os
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from lemo_worker.parallax import audio

DRAFT = '11111111-2222-3333-4444-555555555555'
CONFIRMED = {'id': 'owner-confirmed:' + DRAFT, 'confirmed_at': '2026-12-18T07:00:00Z', 'statement': 'rights'}


def ctx(rights=None, music=True):
    creative = {'draft_id': DRAFT}
    if rights is not None:
        creative['music_rights'] = rights
    return SimpleNamespace(pkg={'creative': creative, 'voice': {'voice_id': '!'},
                                'parallax': {'settings': {'music': music, 'duration': 30}, 'scenes': []}})


class MusicRights(unittest.TestCase):
    def setUp(self):
        self.env = patch.dict(os.environ, {'PARALLAX_MUSIC_LICENSE_ID': ''})
        self.env.start()

    def tearDown(self):
        self.env.stop()

    def test_owner_confirmation_is_the_rights_record_when_no_standing_licence_exists(self):
        self.assertEqual(audio.music_license(ctx(CONFIRMED).pkg), CONFIRMED['id'])
        self.assertEqual(audio.music_license(ctx().pkg), '')

    def test_a_standing_licence_takes_precedence(self):
        os.environ['PARALLAX_MUSIC_LICENSE_ID'] = 'contract-7'
        self.assertEqual(audio.music_license(ctx(CONFIRMED).pkg), 'contract-7')

    def test_confirmation_must_belong_to_this_draft(self):
        other = {**CONFIRMED, 'id': 'owner-confirmed:99999999-2222-3333-4444-555555555555'}
        self.assertEqual(audio.music_license(ctx(other).pkg), '')
        self.assertEqual(audio.music_license(ctx({'id': 'anything'}).pkg), '')

    def test_confirmed_music_passes_the_rights_check_before_any_paid_audio(self):
        # The voice id is invalid on purpose: reaching that check proves the rights gate let the job through.
        with self.assertRaisesRegex(ValueError, 'Invalid voice id'):
            audio.prepare_audio(ctx(CONFIRMED))
        with self.assertRaisesRegex(ValueError, 'ต้องยืนยันสิทธิ์ใช้ดนตรีก่อนการผลิต'):
            audio.prepare_audio(ctx())


if __name__ == '__main__':
    unittest.main()
