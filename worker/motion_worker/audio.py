"""Audio decoding, sample-accurate mixing (narration + SFX + ducked music), stems for QA, and loudness finishing."""
import json, subprocess
import numpy as np

SR = 44100


def ffprobe(path):
    out = subprocess.run(['ffprobe', '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path],
                         capture_output=True, text=True, check=True).stdout
    return json.loads(out)


def duration(path):
    return float(ffprobe(path)['format']['duration'])


def decode(path, sr=SR):
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-f', 'f32le', '-ac', '2', '-ar', str(sr), '-'],
                         capture_output=True, check=True).stdout
    return np.frombuffer(raw, dtype=np.float32).reshape(-1, 2).copy()


def write_wav(path, x, sr=SR):
    x = np.clip(x, -1, 1)
    p = subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'f32le', '-ac', '2', '-ar', str(sr), '-i', '-', '-c:a', 'pcm_s16le', path],
                       input=x.astype(np.float32).tobytes(), check=True)
    return path


def moving_avg(a, n):
    """Same result as np.convolve(a, ones(n)/n, 'same') in O(N) instead of O(N*n)
    (the direct convolution took minutes per mix on the worker's CPU)."""
    a = np.asarray(a, np.float64)
    L, n = len(a), max(1, int(n))
    off = (n - 1) // 2
    c = np.concatenate(([0.0], np.cumsum(a)))
    idx = np.arange(L) + off + 1
    return (c[np.clip(idx, 0, L)] - c[np.clip(idx - n, 0, L)]) / n


def envelope(x, win=0.05, sr=SR):
    m = np.abs(x).max(axis=1)
    return moving_avg(m, max(1, int(win * sr)))


def db(v):
    return 20 * np.log10(max(float(v), 1e-9))


def rms(x):
    return float(np.sqrt(np.mean(np.square(x, dtype=np.float64)))) if len(x) else 0.0


def even(x, n):
    """A recording of a place as n samples of the same loudness (RMS 1). A generated recording often swells at its start and dies
    at its end, so its quiet edges are cut off, slow swells evened out, and it follows itself with a crossfade."""
    slow = np.sqrt(moving_avg((x.astype(np.float64) ** 2).mean(axis=1), SR))
    usual = float(np.median(slow)) if len(x) else 0.0
    if usual < 1e-5:
        return np.zeros((n, 2), np.float32)
    heard = np.flatnonzero(slow > usual * .4)
    x, slow = x[heard[0]:heard[-1] + 1], slow[heard[0]:heard[-1] + 1]
    x = x * np.clip(usual / slow, .4, 2.5)[:, None].astype(np.float32)
    seam = min(int(1.5 * SR), len(x) // 3)
    ramp = np.sqrt(np.linspace(0, 1, seam, dtype=np.float32))[:, None]
    out, at = np.zeros((n, 2), np.float32), 0
    while at < n:
        part = x.copy()
        part[len(part) - seam:] *= ramp[::-1]
        if at:
            part[:seam] *= ramp
        part = part[:n - at]
        out[at:at + len(part)] += part
        at += len(x) - seam
    return out / max(rms(out), 1e-9)


def still(n, hushes, at=0):
    """The gain of everything behind the voice for n samples from sample `at`: silence between the start and the end of every hush."""
    gain = np.ones(n, np.float32)
    for start, end in hushes:
        t = np.array([start - .08, start, end, end + .3]) * SR - at
        gain = np.minimum(gain, np.interp(np.arange(n), t, [1, 0, 0, 1]))
    return gain.astype(np.float32)


def scenery(vo, beds, hushes, rise):
    """The place of the story under the whole film, as loud as its plan says next to this voice. After the last word it comes forward."""
    n, out = len(vo), np.zeros_like(vo)
    t, length, loudness = np.arange(n) / SR, n / SR, envelope(vo, .05)
    spoken = rms(vo[loudness > .02]) or .1
    for bed in beds:
        # One place becomes the other during a second. The film itself begins and ends quickly, because it may run again and again.
        come = np.interp(t, [0, .25], [0, 1]) if bed['start'] <= 0 else np.sqrt(np.interp(t, [bed['start'] - .5, bed['start'] + .5], [0, 1]))
        go = np.interp(t, [length - .35, length], [1, 0]) if bed['end'] > length - .01 else np.sqrt(np.interp(t, [bed['end'] - .5, bed['end'] + .5], [1, 0]))
        out += even(decode(bed['path']), n) * (spoken * bed['gain'] * come * go)[:, None].astype(np.float32)
    speech = moving_avg(np.clip(loudness / .05, 0, 1), int(.3 * SR))
    return out * (np.interp(t, [rise, rise + 1], [1, 1.8]) * (1 - .35 * speech) * still(n, hushes))[:, None].astype(np.float32)


def mix(vo_path, end_s, sfx_files, cues, music_path=None, music_volume=0.3, duck_depth=0.6, fade_out=2.5, duck_sfx=False, place=None):
    """Returns (mix, stems) as float32 stereo arrays of exactly end_s seconds. `place` is what a story in one world adds: its quiet
    recordings `beds`, the `hushes` in which only the voice is heard, and when the place may `rise`."""
    N = int(round(end_s * SR))
    vo = np.zeros((N, 2), np.float32)
    v = decode(vo_path)[:N]
    vo[:len(v)] = v
    sfx = np.zeros((N, 2), np.float32)
    cache = {}
    for c in cues:
        if c['sfx'] not in cache:
            cache[c['sfx']] = decode(sfx_files[c['sfx']])
        s = cache[c['sfx']] * float(c['gain'])
        i = int(round(c['t'] * SR))
        if place:  # An effect that begins with a silence is what the silence is for.
            s = s * still(len(s), [h for h in place['hushes'] if h[0] > c['t'] + .25], i)[:, None]
        j = min(N, i + len(s))
        if i < N:
            sfx[i:j] += s[:j - i]
    if duck_sfx:
        speech = np.clip(envelope(vo, .06) / .04, 0, 1)
        gain = 1 - (.5 if place else .78) * moving_avg(speech, int(.12 * SR))
        sfx *= gain[:, None].astype(np.float32)
    mus = np.zeros((N, 2), np.float32)
    if music_path:
        m = decode(music_path)
        if len(m) < N:  # loop with a crossfade if the track is shorter than the clip (e.g. the reused default track)
            xf = min(int(1.5 * SR), len(m) // 4)
            out_m = m.copy()
            while len(out_m) < N and xf > 0:
                ramp = np.linspace(0, 1, xf, dtype=np.float32)[:, None]
                tail = out_m[-xf:] * (1 - ramp) + m[:xf] * ramp
                out_m = np.concatenate([out_m[:-xf], tail, m[xf:]])
            m = out_m if xf > 0 else np.concatenate([m] * (int(np.ceil(N / max(1, len(m)))) + 1))
        m = m[:N] * music_volume
        env = envelope(vo, 0.08)
        speech = np.clip(env / 0.05, 0, 1) ** 0.7
        # smooth the gain so ducking breathes instead of pumping
        k = int(0.25 * SR)
        g = 1 - duck_depth * moving_avg(speech, k)
        m *= g[:, None].astype(np.float32)
        fo = int(fade_out * SR)
        m[-fo:] *= np.linspace(1, 0, fo, dtype=np.float32)[:, None]
        fi = int(0.4 * SR)
        m[:fi] *= np.linspace(0, 1, fi, dtype=np.float32)[:, None]
        mus = m * still(N, place['hushes'])[:, None] if place else m
    stems = {'vo': vo, 'sfx': sfx, 'music': mus}
    out = vo + sfx + mus
    if place:
        stems['place'] = scenery(vo, **place)
        out += stems['place']
    peak = np.abs(out).max()
    if peak > 0.89:
        out *= 0.89 / peak
    return out, stems


def finish(mix_wav, out_m4a_input_wav, target_lufs=-14, trim_db=0.0):
    """Loudness-normalise to target, then a brick-wall limiter at -2 dBFS so the AAC encode cannot overshoot past
    the QA ceiling (-0.5 dBFS). trim_db lowers the whole master further when QA still measures a hot peak."""
    af = f'loudnorm=I={target_lufs}:TP=-2:LRA=11,aresample=44100,alimiter=limit=0.79:attack=1:release=60:level=false'
    if trim_db:
        af += f',volume={trim_db:.2f}dB'
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', mix_wav, '-af', af,
                    '-c:a', 'pcm_s16le', out_m4a_input_wav], check=True)
    return out_m4a_input_wav


def window_db(x, t0, t1, sr=SR):
    a, b = int(t0 * sr), int(t1 * sr)
    seg = x[a:b]
    if len(seg) == 0:
        return -120.0
    return db(np.sqrt(np.mean(seg.astype(np.float64) ** 2)))
