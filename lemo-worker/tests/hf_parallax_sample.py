"""Offline five-second pair using the production shot cache, clock, compositor and QA.

Requires the worker's test dependencies plus espeakng-loader==0.2.4 for the
synthetic Thai narration. No network calls, live jobs, provider keys or uploads.
"""
from copy import deepcopy
import argparse
import hashlib
import os
import json
import shutil
import tempfile
from pathlib import Path
from unittest.mock import patch

from motion_worker.storage import sha256_file
from hf_parallax_layers import ProcessMonitor
from parallax_fixture import FixtureContext, _probe, artwork, package, write_audio
from lemo_worker.parallax import audio, production, renderer


class CachedFixture(FixtureContext):
    """A per-experiment content store and px_render table, with no paid-call API."""
    def __init__(self, pkg, folder):
        super().__init__(pkg, folder)
        self.pkg['creative']['draft_id'] = 'offline-px'
        self.pkg['production'] = {'variants': {}, 'quote': {}}
        self.prefix = 'offline'
        self.db = self.store = self
        self.cache = {}

    def approve(self, plan):
        # Invented test amount, only for exercising the existing signed compute gate.
        self.pkg['hyperframes'] = deepcopy(plan)
        self.pkg['production']['quote'].update(
            hyperframes=deepcopy(plan), hf_cost={'estimate_usd': .001, 'reason': ''},
            allocations={'compute': .001})

    def one(self, sql, args):
        assert "category='px_render'" in sql
        return self.cache.get(args[0])

    def q(self, sql, args):
        assert 'INSERT INTO creative_cache' in sql
        key, value = args
        self.cache[key] = {'result': value.obj}

    def save(self, kind, src, key, mime, meta):
        assert kind == 'px_render'
        shutil.copyfile(src, self.path(key))
        return key

    def get_file(self, key, path):
        shutil.copyfile(self.path(key), path)

    def check(self):
        pass


def sample(output, modes):
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output) as work:
        pkg = package(layers=4)
        board = pkg['parallax']
        board['scenes'] = [board['scenes'][0]]
        board['settings']['duration'] = 5
        scene = board['scenes'][0]
        ctx = CachedFixture(pkg, work)
        main, planes = artwork(scene, Path(work))
        qa = renderer.validate_layers(main, planes, scene, ctx.path('reference.png'))
        def by_hash(asset):
            if isinstance(asset, dict):
                return {k: by_hash(v) for k, v in asset.items()}
            if isinstance(asset, str):
                name = ctx.path('cache', sha256_file(asset) + Path(asset).suffix)
                shutil.copyfile(asset, name)
                return name
            return asset

        # The original fixture score is generated on this machine, never via ElevenLabs.
        assets = ctx.r['GENERATING_AUDIO'] = by_hash(write_audio(ctx))
        licence = 'fixture-original-score'
        assets['sound_manifest'] = [{'name': 'music', 'audio_key': assets['music_key'],
                                    'rights_sha256': hashlib.sha256(licence.encode()).hexdigest()}]
        clock = audio.timeline(ctx)
        for mode in modes:
            root = Path(work) / mode
            root.mkdir()
            if mode == 'hybrid':
                plan = {'feature': 'parallax', 'renderer': 'hybrid', 'version': '0.10.45',
                        'effect': 'cinematic', 'segments': [scene['id']]}
                ctx.approve(plan)
            video = output / (mode + '.mp4')
            with ProcessMonitor(Path(work)) as meter:
                plan = production._render_plan(ctx, (1080, 1920))
                clip, shot = production._render(ctx, scene, planes, clock[0], (1080, 1920), root, plan=plan)
                with patch.dict(os.environ, PARALLAX_MUSIC_LICENSE_ID=licence):
                    review = audio.compose(ctx, clock, [clip], video)
                metrics = meter.result()
            if (mode == 'hybrid') != ('hyperframes' in shot):
                raise AssertionError('Wrong backend')
            result = dict(mode=mode, review=review, metrics=metrics, shot=shot, mae=qa['mae'],
                          cue_s=clock[0]['cue'], file=_probe(video, 30, 5))
            video.with_suffix('.json').write_text(json.dumps(result, indent=2))
            print(json.dumps(result), flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--legacy-only', action='store_true')
    mode.add_argument('--hybrid-only', action='store_true')
    args = parser.parse_args()
    sample(args.output, ['legacy'] if args.legacy_only else ['hybrid'] if args.hybrid_only
           else ['legacy', 'hybrid'])
