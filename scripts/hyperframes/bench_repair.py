"""Time three independent local Classic recoveries from one immutable checkpoint."""
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from time import monotonic
from types import SimpleNamespace
from unittest.mock import Mock, patch

from bench_media import inspect, sha

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'worker/tests'))
from hf_classic_fixture import TIMELINE, END, generate
from motion_worker import hf_classic, rendering, pipeline

PLAN = dict(feature='classic', version='0.10.45', renderer='hybrid', effect='focus', segments=['bye'])


def run(root):
    folder = root / 'scenes'
    generate(folder)
    db = Mock()
    db.one.return_value = {'status': 'RENDERING'}
    checkpoint = {}
    db.save_stage.side_effect = lambda job, stage, data: checkpoint.update({stage: data})
    ctx = SimpleNamespace(job={'id': 'fixture'}, pkg={'script': TIMELINE, 'scene_code': (folder/'scenes.py').read_text()},
                          db=db, path=lambda *args: str(root.joinpath(*args)), r=checkpoint)
    timeline = {'timeline': TIMELINE, 'end': END}
    files = [ctx.path('scenes', f'scene_{i:02d}.mp4') for i in range(2)]
    draw = Mock(return_value=(files, {0: 60, 1: 60}, []))
    audio = folder / 'audio.wav'
    before = [sha(f) for f in [*files, audio]]
    # A controlled timeout after persisting the Classic source stage.
    with patch('motion_worker.hyperframes.apply', side_effect=TimeoutError('fixture timeout')):
        try:
            hf_classic.render(ctx, timeline, PLAN, draw, .4, .7)
        except TimeoutError:
            pass
        else:
            raise AssertionError('Expected a simulated timeout')
    frozen = json.loads(json.dumps(checkpoint))
    for i in range(3):
        scratch = root / f'retry-{i}'
        scratch.mkdir()
        ctx.r = json.loads(json.dumps(frozen))
        ctx.path = lambda *p: str((root if p[0] == 'scenes' else scratch).joinpath(*p))
        start = monotonic()
        parts, _, _, meta = hf_classic.render(ctx, timeline, PLAN, draw, .4, .7)
        recovered_s = monotonic() - start
        mux = rendering.concat(parts, str(scratch / 'silent.mp4'))
        out = Path(pipeline._mux_video(ctx, mux, str(audio), 120, PLAN))
        full_s = monotonic() - start
        if (draw.call_count != 1 or before != [sha(f) for f in [*files, audio]]
                or parts[0] != files[0] or parts[1] == files[1] or meta['frames'] != 60):
            raise AssertionError('Checkpoint reuse failed')
        print(json.dumps(dict(feature='classic', scope='recovery', run=i+1, seconds=4, ok=True,
                              selected_frames=60, recovery_s=round(recovered_s, 4), wall_s=round(full_s, 4),
                              **inspect(out, 120))), flush=True)


if __name__ == '__main__':
    with TemporaryDirectory() as work:
        run(Path(work))
