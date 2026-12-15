"""Aggregate the raw JSONL from the offline HyperFrames bench."""
import json
from pathlib import Path
from statistics import median
import sys

MIB = 2**20
FEATURES = ('classic', 'lemo', 'parallax')
MODES = ('legacy', 'hybrid')


def prepare(row):
    row['ram'] = row['peak_rss'] / MIB
    row['disk'] = row['scratch_bytes'] / MIB
    row['file'] = row['bytes'] / MIB
    row['cores'] = row['cpu_s'] / row['wall_s']
    # Illustrative list rates, checked 2026-12-15. Billing assumptions are
    # explicit in PERFORMANCE.md. This is never used to issue Studio quotes.
    row['compute'] = (.000463 * row['cpu_s'] + .000231 * row['ram_byte_seconds'] / 1e9) / 60
    row['egress'] = .05 * row['bytes'] / 1e9
    row['storage'] = .015 * row['bytes'] / 1e9
    row['usd'] = row['compute'] / row['workers'] + row['egress'] + row['storage']
    row['thb'] = row['usd'] * 34


def value(rows, field):
    return median(x[field] for x in rows)


def spread(rows, field, digits=2):
    values = [r[field] for r in rows]
    low, mid, high = [f'{v:.{digits}f}' for v in (min(values), median(values), max(values))]
    return mid if low == high else f'{mid} ({low}–{high})'


def chart(cold, out):
    labels = [('cpu_s', 'CPU seconds'), ('ram', 'Peak RSS · MiB'), ('file', 'MP4 · MiB')]
    svg = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 380" role="img">',
           '<title>Median resource use, three local cold trials</title>',
           '<rect width="960" height="380" rx="14" fill="#f7f8f5"/>',
           '<g font-family="Arial,sans-serif" fill="#162a35" font-size="15">',
           '<text x="26" y="37" font-size="21" font-weight="bold">Short fixture · cold runs</text>',
           '<text x="26" y="359">Each column starts at zero and uses its own scale. Values are medians of three runs.</text>']
    colors = ['#275776', '#a64613']
    for j, mode in enumerate(MODES):
        x = 664 + 125*j
        svg.append(f'<rect x="{x}" y="23" width="18" height="14" rx="3" fill="{colors[j]}"/>')
        svg.append(f'<text x="{x+25}" y="36">{mode.title()}</text>')
    for i, feature in enumerate(FEATURES):
        svg.append(f'<text x="26" y="{135+80*i}" font-weight="bold">{feature.title()}</text>')
    for c, (field, label) in enumerate(labels):
        x = 140 + c*270
        limit = max(value(r, field) for r in cold.values())
        svg.append(f'<text x="{x}" y="80" font-weight="bold">{label}</text>')
        for i, feature in enumerate(FEATURES):
            for j, mode in enumerate(MODES):
                y = 105 + i*80 + j*27
                v = value(cold[feature, mode], field)
                w = round(176*v/limit, 2)
                svg.append(f'<rect x="{x}" y="{y}" width="{w}" height="17" rx="2" fill="{colors[j]}"/>')
                svg.append(f'<text x="{x+w+7}" y="{y+14}">{v:.2f}</text>')
    out.write_text('\n'.join([*svg, '</g></svg>']) + '\n')



def cost_chart(cold, out):
    keys = [('compute', '#275776', 'Compute'), ('egress', '#a64613', 'Transfer'), ('storage', '#347652', 'Storage')]
    svg = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 386" role="img">',
           '<title>Short clip cost estimates from compute, transfer and storage</title>',
           '<rect width="960" height="386" rx="14" fill="#f7f8f5"/>',
           '<g font-family="Arial,sans-serif" fill="#162a35" font-size="15">',
           '<text x="26" y="37" font-size="21" font-weight="bold">Short clip · list-rate scenario</text>',
           '<text x="26" y="363">Median subtotal. One upload and one month of storage. Actual production charges are unknown.</text>']
    for i, (_, color, label) in enumerate(keys):
        x = 563 + i * 125
        svg.append(f'<rect x="{x}" y="23" width="18" height="14" rx="3" fill="{color}"/>')
        svg.append(f'<text x="{x+25}" y="36">{label}</text>')
    limit = max(value(r, 'usd') for r in cold.values())
    for i, ((feature, mode), samples) in enumerate(cold.items()):
        # Use the middle trial by total cost, so the displayed parts always sum.
        r = sorted(samples, key=lambda item: item['usd'])[1]
        y = 78 + 40*i + (i//2)*11
        svg.append(f'<text x="26" y="{y+16}" font-weight="bold">{feature.title()}</text>')
        svg.append(f'<text x="128" y="{y+16}">{mode.title()}</text>')
        x = 203
        for key, color, _ in keys:
            width = r[key] * 493 / limit
            svg.append(f'<rect x="{x:.2f}" y="{y}" width="{width:.2f}" height="20" fill="{color}"/>')
            x += width
        svg.append(f'<text x="717" y="{y+16}">USD {r["usd"]:.7f}</text>')
        svg.append(f'<text x="838" y="{y+16}">THB {r["thb"]:.5f}</text>')
    out.write_text('\n'.join([*svg, '</g></svg>']) + '\n')


def build(raw, target):
    rows = []
    for file in sorted(raw.glob('*.jsonl')):
        rows += [json.loads(line) for line in file.read_text().splitlines() if line]
    if not rows or any(not r['ok'] for r in rows):
        raise ValueError('Inspect missing or failed measurements before reporting')
    for feature in FEATURES:
        group = [r for r in rows if r['feature'] == feature and r['scope'] in ('cold', 'cached')]
        for n in {r['frames'] for r in group}:
            if len({r['pcm_sha256'] for r in group if r['frames'] == n}) != 1:
                raise ValueError(f'PCM mismatch in {feature} at {n} frames')
    if sorted(r['seconds'] for r in rows if r['scope'] == 'pass') != [30, 60, 90, 120]:
        raise ValueError('Expected one full-duration adapter stress sequence')
    if sum(r['scope'] == 'recovery' for r in rows) != 3:
        raise ValueError('Expected three recovery measurements')
    target.mkdir(parents=True, exist_ok=True)
    (target / 'measurements.jsonl').write_text(''.join(json.dumps(r, separators=(',', ':'))+'\n' for r in rows))
    for row in rows:
        if row['scope'] != 'recovery':
            prepare(row)
    cold = {}
    warm = []
    measured = [r for r in rows if 'samples' in r]
    interval = [1000*r['wall_s']/r['samples'] for r in measured]
    lines = ['# Offline measurements', '', 'Median (minimum–maximum) across three runs. Equal rounded values appear once.',
             'See [measurement boundaries and rate assumptions](../PERFORMANCE.md).', '',
             f'{len(rows)} timed trials completed. No media assertions failed within the retained series. '
             'See the separate failure analysis for the pre-fix mux loss and rejected approval fixture.', '',
             f'The median observed sampling interval per trial was {median(interval):.0f} ms '
             f'(range {min(interval):.0f}–{max(interval):.0f} ms) including scheduling and process traversal.', '',
             '![Median resource use for the short cold trials](cold.svg)', '',
             '## Cold media runs', '',
             '| Input | Mode | Wall s | CPU s | Mean cores | RSS MiB | Scratch MiB | MP4 MiB |',
             '|---|---|---:|---:|---:|---:|---:|---:|']
    for feature in FEATURES:
        for mode in MODES:
            samples = [r for r in rows if r['feature'] == feature and r['scope'] == 'cold' and r['mode'] == mode]
            if len(samples) != 3:
                raise ValueError(f'Missing cold runs for {feature} {mode}')
            cold[feature, mode] = samples
            body = ' | '.join(spread(samples, k) for k in ('wall_s', 'cpu_s', 'cores', 'ram', 'disk', 'file'))
            lines.append(f'| {feature.title()} | {mode} | {body} |')
            for length, workers in ((30, 1), (60, 1), (90, 1), (120, 1), (30, 2)):
                subset = [r for r in rows if r['scope'] == 'cached' and r['feature'] == feature
                          and r['mode'] == mode and r['seconds'] == length and r['workers'] == workers]
                if len(subset) != 3:
                    raise ValueError(f'Missing cached runs for {feature} {mode} {length} {workers}')
                warm.append((feature, mode, length, workers, subset))
    chart(cold, target / 'cold.svg')
    cost_chart(cold, target / 'cost.svg')
    lines.extend(['', '## Relative change in cold medians', '',
                  'Hybrid median divided by legacy median, minus one. Positive means more time, space or cost.',
                  '', '| Input | Wall | CPU | RAM | Scratch | MP4 | Compute | Modelled subtotal |',
                  '|---|---:|---:|---:|---:|---:|---:|---:|'])
    for feature in FEATURES:
        legacy, hybrid = [cold[feature, m] for m in MODES]
        keys = ('wall_s', 'cpu_s', 'ram', 'disk', 'file', 'compute', 'usd')
        ratios = ' | '.join(f'{value(hybrid, k) / value(legacy, k) - 1:+.1%}' for k in keys)
        lines.append(f'| {feature.title()} | {ratios} |')
    lines.extend(['', '## List-rate scenario per short clip', '',
                  '![Illustrative cost breakdown by component](cost.svg)', '',
                  'One final file stored for one month and transferred once. Full production cost remains unknown.',
                  '', '| Input | Mode | Compute USD | Transfer USD | Storage USD | Subtotal USD | Subtotal THB |',
                  '|---|---|---:|---:|---:|---:|---:|'])
    for (feature, mode), samples in cold.items():
        body = ' | '.join(spread(samples, k, 7 if k != 'thb' else 5)
                          for k in ('compute', 'egress', 'storage', 'usd', 'thb'))
        lines.append(f'| {feature.title()} | {mode} | {body} |')
    lines.extend(['', '## Cached assembly stress trials', '',
                  'One or two concurrent FFmpeg processes. Wall time, CPU, RAM and scratch cover the entire batch.',
                  'File size and list-rate scenario cover one output. The shot cache is already populated.',
                  '', '| Input | Mode | s × workers | Wall s | CPU s | RSS MiB | Scratch MiB | MP4 MiB | USD | THB |',
                  '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|'])
    for feature, mode, length, workers, samples in warm:
        body = ' | '.join(spread(samples, k) for k in ('wall_s', 'cpu_s', 'ram', 'disk', 'file'))
        lines.append(f'| {feature.title()} | {mode} | {length} × {workers} | {body} | '
                     f'{value(samples, "usd"):.7f} | {value(samples, "thb"):.5f} |')
    lines.extend(['', '## Additional long adapter runs', '',
                  'Single trials. Timing starts with a silent local 1080p input and ends at the validated adapter output. '
                  'Mux and decode checks follow measurement.', '',
                  '| Input | Seconds | Frames | Wall s | CPU s | Peak RSS MiB | Scratch MiB | Compute USD | Compute THB |',
                  '|---|---:|---:|---:|---:|---:|---:|---:|---:|'])
    for row in rows:
        if row['scope'] == 'pass':
            lines.append('| {feature} | {seconds} | {frames} | {wall_s:.2f} | {cpu_s:.2f} | '
                         '{ram:.2f} | {disk:.2f} | {compute:.7f} | '.format(**row) + f"{row['compute']*34:.5f} |")
    repairs = [r for r in rows if r['scope'] == 'recovery']
    lines.extend(['', '## Recovery', '',
                  'Three Classic retries from the same validated source checkpoint after an injected adapter timeout.',
                  f'Second shot restored in {spread(repairs, "recovery_s")} seconds. '
                  f'With concatenation and AAC mux the interval was {spread(repairs, "wall_s")} seconds.', ''])
    (target / 'TABLES.md').write_text('\n'.join(lines))


if __name__ == '__main__':
    build(Path(sys.argv[1]), Path(sys.argv[2]))
