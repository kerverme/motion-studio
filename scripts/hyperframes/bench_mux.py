"""Reproduce intermittent frame loss from FFmpeg -shortest with equal input lengths."""
import json
from pathlib import Path
from subprocess import check_output
import sys
from tempfile import TemporaryDirectory

from bench_media import sha
from motion_worker import rendering


def run(output, blind):
    pair = json.loads((output / 'classic-key.json').read_text())
    label, = [letter for letter in 'AB' if pair[letter]['mode'] == 'hybrid']
    source = blind / f'classic-{label}.mp4'
    if sha(source) != pair[label]['sha256']:
        raise ValueError('Changed source')
    with TemporaryDirectory() as work:
        video, audio, final = [str(Path(work) / name) for name in ('raw.mp4', 'audio.wav', 'out.mp4')]
        check_output(['ffmpeg', '-v', 'error', '-i', source, '-map', '0:v', '-c:v', 'copy', video,
                      '-map', '0:a', '-af', 'atrim=end_sample=192000', audio])
        for shortest in (True, False):
            counts = []
            for _ in range(25):
                rendering.mux(video, audio, final, shortest=shortest)
                count = check_output(['ffprobe', '-v', 'error', '-select_streams', 'v', '-show_entries',
                                      'stream=nb_frames', '-of', 'csv=p=0', final])
                counts.append(int(count.strip()))
            print(json.dumps(dict(shortest=shortest, expected=120, frames=counts)), flush=True)
            if not shortest and set(counts) != {120}:
                raise AssertionError('Frame count changed even when preserving the full video')


if __name__ == '__main__':
    run(Path(sys.argv[1]), Path(sys.argv[2]))
