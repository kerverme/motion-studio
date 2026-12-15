"""Measure local Motion Studio fixture renders and long cached output assembly.

Run from the repo root on Linux. See docs/hyperframes/PERFORMANCE.md.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import monotonic, sleep

from bench_media import FPS, FRAMES, blind, ff, inspect, mux_command, playlist, prepare

ROOT = Path(__file__).resolve().parents[2]
PAGE = os.sysconf('SC_PAGE_SIZE')
MODES = ('legacy', 'hybrid')


def size(root):
    total = 0
    for folder, _, files in os.walk(root):
        for name in files:
            try:
                total += os.stat(os.path.join(folder, name), follow_symlinks=False).st_size
            except FileNotFoundError:
                pass
    return total


def resident(groups):
    total = 0
    for stat in Path('/proc').glob('[0-9]*/stat'):
        try:
            fields = stat.read_text().rsplit(')', 1)[1].split()
            if int(fields[2]) in groups:
                total += int(fields[21]) * PAGE
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            pass
    return total


def measure(commands, work, env):
    """Monitor unique process groups. wait4 counts reaped child CPU even after exit."""
    peak = disk = previous = used = samples = 0
    byte_seconds = 0.
    active = {}
    started = last = monotonic()
    with (work / 'run.log').open('wb') as log:
        try:
            for cmd in commands:
                child = subprocess.Popen(cmd, cwd=ROOT, start_new_session=True, env=env, stdout=log,
                                         stderr=subprocess.STDOUT)
                active[child.pid] = child
            while active:
                now = monotonic()
                if now - started > 360:
                    raise TimeoutError('Local fixture exceeded six minutes')
                rss = resident(active)
                byte_seconds += (now - last) * (rss + previous) / 2
                previous, last = rss, now
                peak = max(peak, rss)
                disk = max(disk, size(work))
                samples += 1
                for pid in list(active):
                    completed, status, stats = os.wait4(pid, os.WNOHANG)
                    if completed:
                        code = os.waitstatus_to_exitcode(status)
                        active.pop(pid).returncode = code
                        if code:
                            raise RuntimeError(f'Fixture exited {code}')
                        used += stats.ru_utime + stats.ru_stime
                if active:
                    sleep(.025)
        except BaseException:
            for child in active.values():
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                child.wait()
            print((work / 'run.log').read_text(errors='replace')[-1800:], file=sys.stderr)
            raise
    elapsed = monotonic() - started
    return dict(wall_s=round(elapsed, 4), cpu_s=round(used, 4), peak_rss=peak,
                ram_byte_seconds=round(byte_seconds), scratch_bytes=disk, samples=samples)


def fixture(feature, mode, work):
    folder = work / 'film'
    cmd = [sys.executable, '-B']
    name = mode
    if feature == 'classic':
        cmd += ['worker/tests/hf_classic_fixture.py', folder]
        if mode == 'hybrid':
            cmd.append('--hybrid')
        else:
            name = 'final'
    elif feature == 'lemo':
        # A real Lemo job starts from verified per-shot executor receipts.
        # Preserve identical Chromium and audio outputs across both paths.
        shutil.copytree(work.parent / 'lemo-sources', folder)
        cmd += ['lemo-worker/audit/hf_sweep.py', '--film', folder, '--only', mode, '--reuse']
    else:
        cmd += ['lemo-worker/tests/hf_parallax_sample.py', folder, f'--{mode}-only']
    return cmd, folder / f'{name}.mp4'


def run(args, root, env):
    modes = MODES if args.mode == 'both' else (args.mode,)
    frames = FRAMES[args.feature]
    out = args.output / f'{args.feature}.jsonl'
    args.output.mkdir(parents=True, exist_ok=True)
    seeds = {}
    cache = {}
    seen_pcm = {}
    decoded = set()
    trials = [('cold', frames, 1)]
    if not args.quick:
        trials += [('cached', t * FPS, 1) for t in (30, 60, 90, 120)]
        trials += [('cached', 30 * FPS, 2)]
    if args.feature == 'lemo':
        sources = root / 'lemo-sources'
        sources.mkdir()
        subprocess.run([sys.executable, '-B', '-c',
                        'import sys; sys.path.insert(0, "lemo-worker/audit"); '
                        'from pathlib import Path; from hf_sweep import film_inputs; '
                        'film_inputs(Path(sys.argv[1]), False)', sources],
                       env=dict(env, TMPDIR=str(root)), cwd=ROOT, check=True, timeout=360)
    with out.open('x') as results:
        for scope, count, workers in trials:
            if scope == 'cached':
                for mode in modes:
                    if mode not in cache:
                        cache[mode] = root / f'{mode}-cache'
                        prepare(seeds[mode], cache[mode], frames)
                    playlist(cache[mode], count // FPS, frames)
            for repeat in range(1 if args.quick else 3):
                for mode in (modes[::-1] if repeat % 2 else modes):
                    row = dict(feature=args.feature, mode=mode, scope=scope, run=repeat + 1, workers=workers,
                               seconds=round(count / FPS, 6))
                    with TemporaryDirectory(dir=root) as temp:
                        work = Path(temp)
                        if scope == 'cold':
                            cmd, video = fixture(args.feature, mode, work)
                            commands = [cmd]
                            outputs = [video]
                        else:
                            outputs = [work / f'{i}.mp4' for i in range(workers)]
                            commands = [mux_command(cache[mode], count // FPS, path) for path in outputs]
                            row['cache_bytes'] = size(cache[mode])
                        try:
                            row.update(measure(commands, work, dict(env, TMPDIR=temp)))
                            video = outputs[0]
                            row.update(inspect(video, count))
                            if seen_pcm.setdefault(count, row['pcm_sha256']) != row['pcm_sha256']:
                                raise ValueError('Audio changed across paired trials')
                            if row['sha256'] not in decoded:
                                ff('-threads', '2', '-i', video, '-map', '0:v', '-f', 'null', '-')
                                decoded.add(row['sha256'])
                            for other in outputs[1:]:
                                if inspect(other, count)['sha256'] != row['sha256']:
                                    raise ValueError('Concurrent output mismatch')
                            if args.retain_long and scope == 'cached' and workers == 1 and repeat == 0:
                                name = f'{args.feature}-{mode}-{count // FPS}s.mp4'
                                shutil.copyfile(video, args.output / name)
                            if scope == 'cold' and mode not in seeds:
                                seeds[mode] = root / f'{mode}.mp4'
                                shutil.copyfile(video, seeds[mode])
                            row['ok'] = True
                        except Exception as exc:
                            row.update(ok=False, error=type(exc).__name__)
                            raise
                        finally:
                            print(json.dumps(row), file=results, flush=True)
                            print(args.feature, scope, count, workers, mode, repeat + 1, row.get('wall_s'), flush=True)
                if scope == 'cold' and args.blind and repeat == 0:
                    blind(seeds, args.feature, args.blind, args.output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('feature', choices=FRAMES)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--blind', type=Path, help='Publish randomized A/B files here, key kept under --output')
    parser.add_argument('--mode', choices=(*MODES, 'both'), default='both')
    parser.add_argument('--retain-long', action='store_true', help='Save first cached MP4 of each length and mode')
    parser.add_argument('--quick', action='store_true', help='One short cold trial per requested mode')
    args = parser.parse_args()
    if args.blind and (args.mode != 'both' or args.blind.resolve() == args.output.resolve()):
        parser.error('Blind QA needs both modes and a separate destination')
    if args.blind and any((args.blind / f'{args.feature}-{label}.mp4').exists() for label in 'AB'):
        parser.error('Refusing to replace an existing blind pair')
    # Allow only local runtimes, fonts and test configuration. Never forward API credentials.
    keep = ('PATH', 'HOME', 'LANG', 'PYTHONPATH', 'NODE_PATH', 'LD_LIBRARY_PATH', 'PYTHAINLP_DATA_DIR',
            'CHROME_BIN', 'FONTCONFIG_PATH', 'FONTCONFIG_FILE', 'LEMO_SANDBOX_IMAGE')
    env = {k: os.environ[k] for k in keep if k in os.environ}
    env.update(OPENBLAS_NUM_THREADS='1', OMP_NUM_THREADS='1', PYTHONDONTWRITEBYTECODE='1',
               HF_CLASSIC_ENABLED='true', HF_LEMO_ENABLED='true', HF_PARALLAX_ENABLED='true')
    with TemporaryDirectory(prefix='hf-bench-') as scratch:
        run(args, Path(scratch), env)


if __name__ == '__main__':
    main()
