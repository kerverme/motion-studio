"""The place of a short story as it is heard: a quiet loop under everything, silence around single words, a moment without a voice, a last rise."""
import json, subprocess, tempfile, unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from motion_worker import audio, creative_audio, eleven, pipeline

SR = audio.SR


def noise(seconds, level=.1, seed=1):
    x = np.random.default_rng(seed).normal(0, level, (int(seconds * SR), 1)).astype(np.float32)
    return np.repeat(x, 2, axis=1)


def voice(seconds, words, level=.2):
    """A voice that speaks between the given times and is silent elsewhere."""
    t = np.arange(int(seconds * SR)) / SR
    x = np.zeros(len(t), np.float32)
    for start, end in words:
        x[(t >= start) & (t < end)] = level * np.sin(2 * np.pi * 180 * t[(t >= start) & (t < end)])
    return np.repeat(x[:, None], 2, axis=1).astype(np.float32)


def loud(x, start, end):
    return audio.window_db(x, start, end)


class Mixed(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def file(self, name, x):
        return audio.write_wav(str(self.folder / name), x)

    def mixed(self, seconds=12, words=((1, 3), (4, 10)), bed=None, cues=(), **place):
        vo = self.file('vo.wav', voice(seconds, words))
        bed = self.file('bed.wav', noise(5) if bed is None else bed)
        effect = self.file('ring.wav', noise(4, .3, 2))
        beds = place.pop('beds', [{'start': 0, 'end': seconds, 'gain': .1}])
        return audio.mix(vo, seconds, {'ring': effect}, list(cues), duck_sfx=True, place={'beds': [{'path': bed, **b} for b in beds], 'hushes': [], 'rise': seconds - 2, **place})

    def test_the_place_is_heard_from_the_first_to_the_last_moment_and_stays_behind_the_voice(self):
        _, stems = self.mixed()
        levels = [loud(stems['place'], t, t + .5) for t in np.arange(.5, 11, .5)]
        self.assertLess(max(levels) - min(levels), 9, 'a short recording is repeated without a hole or a seam')
        spoken = loud(stems['vo'], 1, 3)
        for t in np.arange(1.2, 2.6, .2):
            self.assertLess(loud(stems['place'], t, t + .2), spoken - 17)
        self.assertGreater(loud(stems['place'], 3.3, 3.8), spoken - 26, 'between two sentences it can be heard')

    def test_how_loud_a_recording_came_back_does_not_matter(self):
        quiet, strong = (self.mixed(bed=noise(5, level))[1]['place'] for level in (.004, .5))
        self.assertAlmostEqual(loud(quiet, 1, 11), loud(strong, 1, 11), delta=.5)

    def test_a_recording_that_swells_and_dies_makes_an_even_place(self):
        x = noise(8)
        x *= np.interp(np.arange(len(x)) / SR, [0, 1.5, 4, 6.5, 8], [0, .6, 1, .6, 0])[:, None].astype(np.float32)
        _, stems = self.mixed(seconds=24, words=((1, 2),), bed=x)
        levels = [loud(stems['place'], t, t + .5) for t in np.arange(3, 21, .5)]
        self.assertLess(max(levels) - min(levels), 2.5)

    def test_the_place_steps_back_a_little_while_somebody_speaks(self):
        _, stems = self.mixed(words=((1, 4), (7, 10)))
        self.assertGreater(loud(stems['place'], 5, 6), loud(stems['place'], 2, 3) + 2.5)

    def test_an_empty_recording_is_silence_and_not_an_error(self):
        out, stems = self.mixed(bed=np.zeros((SR * 3, 2), np.float32))
        self.assertTrue(np.isfinite(out).all())
        self.assertEqual(float(np.abs(stems['place']).max()), 0)

    def test_a_word_stands_alone(self):
        music = self.file('music.wav', noise(20, .2, 3))
        vo, bed, ring = self.file('v.wav', voice(12, ((1, 10),))), self.file('b.wav', noise(5)), self.file('r.wav', noise(4, .3, 2))
        cues = [{'sfx': 'ring', 't': 4.0, 'gain': .5}, {'sfx': 'ring', 't': 5.0, 'gain': .5}]
        place = {'beds': [{'path': bed, 'start': 0, 'end': 12, 'gain': .1}], 'hushes': [(5.0, 6.0)], 'rise': 10}
        _, stems = audio.mix(vo, 12, {'ring': ring}, cues[:1], music, .2, duck_sfx=True, place=place)
        for name in ('place', 'music', 'sfx'):
            with self.subTest(stem=name):
                self.assertLess(loud(stems[name], 5.05, 5.95), -70)
                self.assertGreater(loud(stems[name], 4.2, 4.8), -60)
                self.assertGreater(loud(stems[name], 6.5, 7.5), -60)
        self.assertGreater(loud(stems['vo'], 5.05, 5.95), -20, 'the voice goes on')
        _, stems = audio.mix(vo, 12, {'ring': ring}, cues[1:], music, .2, duck_sfx=True, place=place)
        self.assertGreater(loud(stems['sfx'], 5.1, 5.9), -45, 'an effect that begins with the silence is what the silence is for')

    def test_nothing_clicks_where_a_silence_begins_and_ends(self):
        _, stems = self.mixed(bed=np.full((SR * 5, 2), .1, np.float32), hushes=[(5.0, 6.0)])
        self.assertLess(float(np.abs(np.diff(stems['place'][:, 0])).max()), .0005)

    def test_the_second_place_follows_the_first_without_a_gap(self):
        _, stems = self.mixed(beds=[{'start': 0, 'end': 6, 'gain': .1}, {'start': 6, 'end': 12, 'gain': .1}])
        around = [loud(stems['place'], t, t + .1) for t in np.arange(5, 7, .1)]
        self.assertLess(max(around) - min(around), 7)

    def test_the_place_comes_forward_after_the_last_word_and_ends_softly(self):
        _, stems = self.mixed(rise=10)
        self.assertGreater(loud(stems['place'], 11, 11.5), loud(stems['place'], 3.3, 3.8) + 3)
        self.assertLess(float(np.abs(stems['place'][-60:]).max()), .002)

    def test_effects_of_a_story_are_heard_under_the_voice(self):
        cue = [{'sfx': 'ring', 't': 5.0, 'gain': .3}]
        _, story = self.mixed(cues=cue)
        vo, ring = self.file('v.wav', voice(12, ((1, 3), (4, 10)))), self.file('r.wav', noise(4, .3, 2))
        _, usual = audio.mix(vo, 12, {'ring': ring}, cue, duck_sfx=True)
        self.assertGreater(loud(story['sfx'], 5.2, 6), loud(usual['sfx'], 5.2, 6) + 4)
        self.assertLess(loud(story['sfx'], 5.2, 6), loud(story['vo'], 5.2, 6) - 3)

    def test_a_clip_without_a_place_is_mixed_as_before(self):
        vo, ring = self.file('v.wav', voice(6, ((1, 5),))), self.file('r.wav', noise(1, .3, 2))
        out, stems = audio.mix(vo, 6, {'ring': ring}, [{'sfx': 'ring', 't': 2, 'gain': .5}], duck_sfx=True)
        self.assertEqual(set(stems), {'vo', 'sfx', 'music'})
        self.assertEqual(out.shape, (6 * SR, 2))


class Ordered(unittest.TestCase):
    """What the voice step asks ElevenLabs for, and what the mix makes of it."""
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.asked, self.caps = [], []
        self.pkg = {
            'script': [{'id': 's1', 'text': 'ฝน'}, {'id': 's2', 'text': 'แดด'}, {'id': 's3', 'text': 'ลม'}],
            'voice': {'voice_id': 'fixture', 'model_id': 'eleven_v4'}, 'music': None, 'creative': {'allocations': {'narration': .3, 'sfx': .5}},
            'sfx': [{'id': 'tap', 'prompt': 'a tap', 'duration': 1, 'model_id': 'eleven_text_to_sound_v3', 'cues': [{'seg': 's2', 'word': 'แดด'}]}],
            'beds': [{'id': 'yard', 'prompt': 'a yard', 'duration': 3, 'model_id': 'eleven_text_to_sound_v3', 'gain': .1, 'from': 's1', 'to': 's2'},
                     {'id': 'road', 'prompt': 'a road', 'duration': 6, 'model_id': 'eleven_text_to_sound_v3', 'gain': .2, 'from': 's3', 'to': 's3'}],
            'hushes': [{'seg': 's2', 'word': 'แดด', 'n': 0, 'seconds': .5}], 'rests': [{'seg': 's1', 'seconds': .8}]}

        def sent(ctx, category, model, payload, cap, generate):
            self.caps.append((category, payload.get('prompt') or payload['text'], round(cap, 6)))
            return {**generate(payload, None), 'cache_hit': False}
        self.enterContext(patch.object(creative_audio, 'approved_audio', sent))
        self.enterContext(patch.object(eleven, 'tts_with_timestamps', self.speak))
        self.enterContext(patch.object(eleven, 'sound_effect', self.sound))
        files = {}
        self.ctx = SimpleNamespace(pkg=self.pkg, r={}, job={'id': 'fixture'}, prefix='fixture', path=self.path,
                                   db=SimpleNamespace(event=lambda *a, **k: None),
                                   store=SimpleNamespace(put_file=lambda key, path, *a: files.__setitem__(key, Path(path).read_bytes()),
                                                         put_bytes=lambda key, data, *a: files.__setitem__(key, data)),
                                   save=lambda name, path, *a: files.__setitem__(name, Path(path).read_bytes()) or name,
                                   fetch=lambda key, path: Path(path).write_bytes(files[key]) and path)

    def path(self, *parts):
        path = self.folder.joinpath(*parts)
        path.parent.mkdir(parents=True, exist_ok=True)
        return str(path)

    def mp3(self, source, seconds):
        return subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', source, '-t', str(seconds), '-ar', '44100', '-b:a', '128k', '-f', 'mp3', '-'],
                              capture_output=True, check=True).stdout

    def speak(self, text, *_, **__):
        step = .5 / len(text)
        return self.mp3('sine=f=300', .5), {'characters': list(text), 'character_start_times_seconds': [i * step for i in range(len(text))],
                                            'character_end_times_seconds': [(i + 1) * step for i in range(len(text))]}, {'request_id': 'fixture'}

    def sound(self, prompt, duration, *_, model_id=None, loop=False, **__):
        self.asked.append((prompt, duration, model_id, loop))
        return self.mp3('anoisesrc=a=.2', duration), {'request_id': 'fixture'}

    def stages(self):
        self.ctx.r['GENERATING_AUDIO'] = creative_audio.stage_audio(self.ctx)
        self.ctx.r['BUILDING_TIMELINE'] = pipeline.stage_timeline(self.ctx)
        return json.loads(Path(self.path('timeline.json')).read_text())

    def test_every_sound_is_ordered_once_and_takes_its_part_of_the_budget(self):
        self.stages()
        self.assertEqual(self.asked, [('a tap', 1, 'eleven_text_to_sound_v3', False), ('a yard', 3, 'eleven_text_to_sound_v3', False), ('a road', 6, 'eleven_text_to_sound_v3', False)])
        self.assertEqual([c for c in self.caps if c[0] == 'sfx'], [('sfx', 'a tap', .05), ('sfx', 'a yard', .15), ('sfx', 'a road', .3)])
        self.assertEqual(set(self.ctx.r['GENERATING_AUDIO']['beds']), {'yard', 'road'})

    def test_the_picture_stays_for_a_moment_without_a_voice(self):
        T = self.stages()
        first, second, third = T['timeline']
        self.assertAlmostEqual(second['s'] - first['e'], .8, delta=.12)
        self.assertLess(third['s'] - second['e'], .12)
        vo = audio.decode(self.path('audio', 'narration.mp3'))
        onset = second['s']
        self.assertLess(loud(vo, first['e'] + .1, onset - .1), -60)
        self.assertGreater(loud(vo, onset + .08, onset + .3), -30)
        self.assertLess(loud(vo, onset - .12, onset - .06), -50, 'the words and the voice stay together')

    def test_the_mix_follows_the_real_times_of_the_voice(self):
        T = self.stages()
        _, stems, _, _ = pipeline.do_mix(self.ctx, T)
        word, last = T['timeline'][1]['s'], T['timeline'][2]['s']
        self.assertLess(loud(stems['place'], word + .05, min(word + .45, last)), -70)
        self.assertLess(loud(stems['music'], 0, T['end']), -100)
        self.assertGreater(loud(stems['place'], .2, word - .15), -60)
        self.assertGreater(loud(stems['place'], T['end'] - 1, T['end'] - .5), -55)
        self.assertGreater(loud(stems['sfx'], word + .05, word + .4), -45)

    def test_a_recording_runs_over_the_end_of_the_film_into_its_beginning(self):
        self.pkg['beds'][0].update({'from': 's3', 'to': 's1'}); self.pkg['beds'][1].update({'from': 's2', 'to': 's2'})
        T = self.stages()
        _, second, third = T['timeline']
        beds = pipeline.place_sounds(self.ctx, T)['beds']
        self.assertEqual([(b['start'], b['end']) for b in beds], [(0, second['s']), (third['s'], T['end']), (second['s'], third['s'])])
        self.assertEqual(beds[0]['path'], beds[1]['path'])
        self.assertEqual(len([a for a in self.asked if a[0] == 'a yard']), 1, 'it is ordered once')

    def test_a_silence_finds_the_right_one_of_two_equal_words(self):
        self.pkg['script'][1]['text'] = 'แดด ร่ม แดด'
        self.pkg['hushes'] = [{'seg': 's2', 'word': 'แดด', 'n': n, 'seconds': .5} for n in (0, 1)]
        T = self.stages()
        words = [word for phrase in T['timeline'][1]['phrases'] for word in phrase['words'] if word['w'] == 'แดด']
        self.assertEqual(len(words), 2)
        self.assertEqual([start for start, _ in pipeline.place_sounds(self.ctx, T)['hushes']], [word['s'] for word in words])

    def test_a_silence_whose_word_is_not_spoken_is_left_out(self):
        # The second one comes from a line that the owner has edited: only a part of the word is still spoken.
        self.pkg['hushes'] = [{'seg': 's2', 'word': word, 'n': 0, 'seconds': .5} for word in ('หิมะ', 'แดดร่ม')]
        T = self.stages()
        self.assertEqual(pipeline.place_sounds(self.ctx, T)['hushes'], [])
        _, stems, _, _ = pipeline.do_mix(self.ctx, T)
        word = T['timeline'][1]['s']
        self.assertGreater(loud(stems['place'], word + .05, word + .45), -60)

    def test_a_clip_without_a_place_asks_for_nothing_more(self):
        for name in ('beds', 'hushes', 'rests'):
            del self.pkg[name]
        T = self.stages()
        self.assertEqual(self.asked, [('a tap', 1, 'eleven_text_to_sound_v3', False)])
        self.assertEqual([c for c in self.caps if c[0] == 'sfx'], [('sfx', 'a tap', .5)])
        self.assertEqual(set(self.ctx.r['GENERATING_AUDIO']), {'narration_key', 'alignment_key', 'narration_duration', 'sfx', 'music_key', 'narration_manifest', 'sfx_manifest'})
        self.assertEqual(set(pipeline.do_mix(self.ctx, T)[1]), {'vo', 'sfx', 'music'})


if __name__ == '__main__':
    unittest.main()
