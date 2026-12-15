"""Blind comparison of two locally rendered, trusted portrait MP4 fixtures.

Supply frame boundaries including 0 and the exclusive end, for example
  python scripts/hyperframes/qa-compare.py A.mp4 B.mp4 out --frames 0 60 120
Requires ffmpeg/ffprobe, numpy and Pillow. Neither renderer is imported.
"""
import argparse
from fractions import Fraction
from hashlib import sha256
import json
from pathlib import Path
import subprocess

import numpy as np
from PIL import Image, ImageDraw


def ffmpeg(path, *args):
    return ['ffmpeg', '-v', 'error', '-xerror', '-threads', '2', '-i', str(path), *args]


def analyze(path, size, fps, frames):
    inspect = subprocess.check_output([
        'ffprobe', '-v', 'error', '-show_entries',
        'stream=codec_type,codec_name,width,height,avg_frame_rate,duration,start_time,sample_rate,channels',
        '-of', 'json', str(path)], timeout=60)
    streams = json.loads(inspect)['streams']
    video, = [s for s in streams if s['codec_type'] == 'video']
    if (video['width'], video['height']) != size or Fraction(video['avg_frame_rate']) != fps:
        raise ValueError(f'Unexpected geometry/frame rate {video}')
    pts = subprocess.check_output([
        'ffprobe', '-v', 'error', '-select_streams', 'v:0', '-threads', '2',
        '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'json', str(path)], timeout=150)
    times = np.array([float(f['best_effort_timestamp_time']) for f in json.loads(pts)['frames']])
    if len(times) != frames[-1]:
        raise ValueError(f'Expected {frames[-1]} frames and found {len(times)}')
    err = np.max(np.abs(times - np.arange(len(times)) / fps))
    if err > .001 or abs(float(video['duration']) - len(times) / fps) > .001:
        raise ValueError('Frame timing drift exceeds 1 ms')
    audio = next((s for s in streams if s['codec_type'] == 'audio'), None)
    if audio is not None:
        pcm = subprocess.check_output(ffmpeg(path, '-map', '0:a:0', '-f', 's16le', '-'), timeout=60)
        peak = np.max(np.abs(np.frombuffer(pcm, dtype='<i2').astype(np.int32)))
        audio.update(pcm_sha256=sha256(pcm).hexdigest(), peak=float(peak / 32768),
                     end_delta_s=round(float(audio['start_time']) + float(audio['duration']) - len(times) / fps, 6))
    selected = {p for a, b in zip(frames, frames[1:]) for p in (a, a + (b-a)//2, b-1)}
    selected.update(p for i in frames[1:-1] for p in (i-3, i-2, i-1, i, i+1, i+2))
    samples, blank, still, delta = {}, [], [], []
    last = None
    # Decode every frame, holding only selected frames and one 90×160 luma plane.
    cmd = ffmpeg(path, '-map', '0:v:0', '-vf', 'scale=360:640:flags=area', '-fps_mode', 'passthrough',
                 '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-')
    with subprocess.Popen(cmd, stdout=subprocess.PIPE) as decoder:
        for index in range(len(times)):
            im = Image.frombytes('RGB', (360, 640), decoder.stdout.read(360 * 640 * 3))
            if index in selected:
                samples[index] = im
            gray = np.asarray(im.convert('L').resize((90, 160), Image.Resampling.BOX), dtype=np.int16)
            if gray.max() < 8 or gray.std() < 2:
                blank.append(index)
            if last is not None:
                mad = float(np.abs(gray - last).mean())
                delta.append(mad)
                if mad < .01:
                    still.append(index)
            last = gray
        if decoder.stdout.read() or decoder.wait(timeout=10):
            raise ValueError('Frame decode mismatch')
    with path.open('rb') as f:
        checksum = sha256()
        for block in iter(lambda: f.read(1 << 20), b''):
            checksum.update(block)
    stats = dict(sha256=checksum.hexdigest(), frames=len(times), video=video, audio=audio,
                 max_pts_error_ms=round(float(err * 1000), 5), low_variance_frames=blank,
                 near_static_pairs=len(still), median_mad=round(float(np.median(delta)), 4),
                 cut_mad={cut: round(delta[cut-1], 4) for cut in frames[1:-1]})
    return stats, samples


def sheet(rows, indices, path, width):
    height = width * 16 // 9
    img = Image.new('RGB', (width * len(indices), 2 * (height + 24)), '#181a1c')
    draw = ImageDraw.Draw(img)
    for row, (label, images) in enumerate(rows.items()):
        for column, index in enumerate(indices):
            x, y = width * column, (height + 24) * row
            img.paste(images[index].resize((width, height)), (x, y+24))
            draw.text((x+6, y+4), f'{label}    frame {index}', fill='white', font_size=14)
    img.save(path, quality=91, subsampling=0)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('a', 'b', 'output'):
        parser.add_argument(name, type=Path)
    parser.add_argument('--frames', nargs='+', type=int, required=True)
    parser.add_argument('--fps', type=int, choices=(30, 60), default=30)
    parser.add_argument('--width', type=int, default=1080)
    args = parser.parse_args()
    bounds = args.frames
    if len(bounds) < 2 or bounds[0] != 0 or any(b-a < 3 for a, b in zip(bounds, bounds[1:])):
        parser.error('Expected at least 3 frames per scene and a zero start')
    args.output.mkdir(parents=True, exist_ok=True)
    rows = {}
    report = {'boundaries': bounds}
    for label, file in zip('AB', (args.a, args.b)):
        report[label], rows[label] = analyze(file, (args.width, args.width * 16 // 9), args.fps, bounds)
    report['identical_decoded_audio_and_timing'] = (
        report['A']['audio'] == report['B']['audio'] if report['A']['audio'] else None)
    for i, (start, end) in enumerate(zip(bounds, bounds[1:])):
        sheet(rows, [start, start + (end-start)//2, end-1], args.output / f'scene-{i+1}.jpg', 360)
        if i:
            sheet(rows, range(start-3, start+3), args.output / f'cut-{start}.jpg', 216)
    (args.output / 'decode.json').write_text(json.dumps(report, indent=2) + '\n')


if __name__ == '__main__':
    main()
