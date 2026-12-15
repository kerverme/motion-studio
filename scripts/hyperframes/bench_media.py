"""Offline fixture measurement helpers. No worker credentials or storage access."""
import hashlib
import json
import secrets
import subprocess
from fractions import Fraction

FRAMES = {'classic': 120, 'lemo': 136, 'parallax': 150}
FPS = 30
FFMPEG = ['ffmpeg', '-nostdin', '-loglevel', 'error', '-xerror', '-y']


def sha(path):
    with open(path, 'rb') as fp:
        return hashlib.file_digest(fp, 'sha256').hexdigest()


def ff(*args):
    return subprocess.check_output([*FFMPEG, *args])


def inspect(path, count):
    # Check presentation order, not decode order. Just checking MP4 nb_frames
    # misses the dangling forward references left by a stream-copy trim.
    result = json.loads(subprocess.check_output([
        'ffprobe', '-v', 'error', '-of', 'json', '-show_entries',
        'stream=codec_name,width,height,r_frame_rate,duration,sample_rate,time_base:packet=stream_index,pts', path]))
    video, audio = result['streams']
    if ((video['codec_name'], video['width'], video['height'], video['r_frame_rate'],
         audio['codec_name']) != ('h264', 1080, 1920, f'{FPS}/1', 'aac')):
        raise ValueError('Unexpected output streams')
    ordered = sorted(p['pts'] for p in result['packets'] if p['stream_index'] == 0)
    step = Fraction(video['time_base']) * FPS
    if len(ordered) != count or any(pts * step != i for i, pts in enumerate(ordered)):
        raise ValueError(f'Unexpected video cadence, expected {count} frames and got {len(ordered)}')
    end_error = abs(float(audio['duration']) - count / FPS)
    if end_error > .024:
        raise ValueError(f'Audio end deviated by {end_error}s')
    # Hash the decoded PCM for cross-mode equality, including any codec padding.
    pcm = ff('-i', path, '-map', '0:a', '-c:a', 'pcm_s16le', '-f', 'hash', '-hash', 'sha256', '-')
    return dict(frames=count, audio_end_error_s=round(end_error, 6), audio_hz=int(audio['sample_rate']),
                pcm_sha256=pcm.decode().strip().split('=')[1], bytes=path.stat().st_size, sha256=sha(path))


def blind(seeds, feature, destination, private):
    destination.mkdir(parents=True, exist_ok=True)
    labels = ['legacy', 'hybrid']
    secrets.SystemRandom().shuffle(labels)
    key = {}
    for letter, mode in zip('AB', labels):
        path = destination / f'{feature}-{letter}.mp4'
        # Keep source pixels and PCM. Remove metadata, chapters and encoder SEI.
        ff('-i', seeds[mode], '-map', '0:v', '-map', '0:a', '-map_metadata', '-1',
           '-map_chapters', '-1', '-c', 'copy', '-fflags', '+bitexact',
           '-bsf:v', 'filter_units=remove_types=6', path)
        key[letter] = {'mode': mode, **inspect(path, FRAMES[feature])}
    if key['A']['pcm_sha256'] != key['B']['pcm_sha256'] or key['A']['sha256'] == key['B']['sha256']:
        raise ValueError('Blind pair must have matching sound and distinct video')
    (private / f'{feature}-key.json').write_text(json.dumps(key, indent=2) + '\n')
    # The split-screen review is derived media. Timing and QA use the originals.
    ff('-i', destination / f'{feature}-A.mp4', '-i', destination / f'{feature}-B.mp4',
       '-filter_complex', '[0:v]scale=540:960[a];[1:v]scale=540:960[b];[a][b]hstack[v]',
       '-map', '[v]', '-map', '0:a', '-map_metadata', '-1', '-c:v', 'libx264', '-threads', '2',
       '-preset', 'veryfast', '-crf', '17', '-c:a', 'copy', '-movflags', '+faststart',
       private / f'{feature}-AB.mp4')


def prepare(source, folder, frames):
    """Canonical video-only clips and sample-accurate PCM for cached assembly."""
    folder.mkdir()
    samples = frames * 48000 // FPS
    ff('-i', source, '-map', '0:v', '-c:v', 'copy', folder / 'seed.mp4',
       '-map', '0:a', '-af', f'aresample=48000,apad,atrim=end_sample={samples}', folder / 'seed.wav')


def playlist(folder, seconds, frames):
    full, tail = divmod(seconds * FPS, frames)
    body = f'file seed.mp4\nduration {frames / FPS:.9f}\n' * full
    if tail:
        # Encode only the partial final segment during cache preparation so
        # stream copy never cuts a B-frame away from a reference frame.
        leaf = f'tail{tail}.mp4'
        if not (folder / leaf).exists():
            ff('-i', folder / 'seed.mp4', '-frames:v', str(tail), '-c:v', 'libx264',
               '-crf', '18', '-preset', 'veryfast', '-threads', '2', folder / leaf)
        body += f'file {leaf}\n'
    (folder / 'list.txt').write_text(body)


def mux_command(folder, seconds, target):
    return [*FFMPEG, '-f', 'concat', '-safe', '1', '-i', folder / 'list.txt',
            '-stream_loop', '-1', '-i', folder / 'seed.wav', '-map', '0:v', '-map', '1:a',
            '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-t', str(seconds),
            '-movflags', '+faststart', target]
