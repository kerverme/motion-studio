"""The drawing brain looks at its own scene before the full render and may repair it once.

The approval prices two attempts per scene. This uses the second one when the first already gave a scene.
It is optional work: whatever goes wrong here, production continues with the scene as it was written."""
import json
import math
import os
import time
from functools import partial
from pathlib import Path

import requests
from PIL import Image
from psycopg.types.json import Jsonb

from motion_worker.creative_ledger import AmbiguousCall, RefusedCall, UnusableReply, cache_key, cached_call, digest, inspect_cache
from motion_worker.db import ClaimLost
from . import stage, typography, world
from .activity import record_activity
from .coding import (SCENE_SHARE, approval, attempt_cap, attempts, complete, drawing_costs, earlier_world, photos, response, room, save_source, scene_prompt,
                     scene_request)
from .previous import redraw_request
from .render import ExecutorTemporarilyUnavailable, SceneFailed, executor_tls, render_request
from .scene_providers import ProviderBusy, parse_review, usable
from .stills import extract, moments, picture

VERSION = 1
# The renderer stops a scene after 300 s. A proof spends up to 15 s on work that does not grow with its frames.
RENDER_SECONDS, FIXED_SECONDS = 270, 15

QUESTION = '''
CHECK YOUR OWN PICTURE
You have already drawn this scene for the request above. Its source follows, then frames from the real renderer in time order, each with its time and the words being spoken. Judge the frames, not your intention: this is exactly what viewers will see.

Go through every frame and compare it with the one before it. These are defects:
1. The subject the narration is about is covered, cut off, very small, missing or leaves the frame. Check what slides in front of it while the camera or the layers move.
2. A person or animal has a missing, detached, doubled or wrongly bent hand, arm, leg or head, a sleeve has no hand, or a hand does not touch what it holds.
3. Text is cut off, leaves its box or the frame, breaks inside a word, overlaps other text, a face or the subject, or states a wrong name or number.
4. Something important stands in the bottom 20%, where Studio places the subtitles.
5. A frame is empty or nearly empty, or an object is at the wrong depth, floats without support or is visibly broken.
6. What is being narrated at that time is not visible yet, or is already over.
7. A character, prop or color differs from the references or from the canonical first scene.'''
# What to do about a scene that stopped, and about one that takes too long.
REPAIR = {'error': 'Return the complete corrected document in html.',
          'slow': 'draw static layers once on an offscreen canvas, avoid blur and filters, and return the corrected document.'}
ANSWER = '''
Something you would merely draw differently today is not a defect.

Answer in the same JSON shape.
No defect: html is an empty string and description says so in one short Thai sentence.
Any defect: html is the complete corrected document and follows every rule above. Repair the cause for the whole duration, not only at these times. Keep the composition, timing, colors, characters and wording of everything that already works, and add nothing new. MotionText wraps text that is wider than maxWidth, so a label that does not fit needs a wider box, fewer words or its own line. description tells the clip owner in short Thai sentences which defects you saw, at what time, and what you changed.
'''


def final_source(ctx, seg, identity, source):
    """The code that the review of this exact scene settled on, if this job already has one."""
    saved = (ctx.r.get('LEMO_REVIEW') or {}).get(seg) or {}
    if (saved.get('identity'), saved.get('written')) == (identity, source['source_key']):
        return {**source, 'source_key': saved['source_key']}
    return None


def begun(ctx, brain, asked):
    """Whether this check was asked before it showed the heads. It goes on as the same request, so that nobody pays for it twice."""
    return ctx.db.one('SELECT 1 FROM creative_calls WHERE call_key=%s', (cache_key('coding', brain['model'], asked),))


def reviewed_scene(ctx, scene, duration, identity, source, segment, start, render):
    """The scene for the full render: the one the brain wrote, or its single repair of it."""
    seg = scene['seg']
    settled = final_source(ctx, seg, identity, source)
    if settled:
        return settled
    # The second attempt already replaced an unusable answer, or this repair approves only one.
    if source.get('last_attempt') or attempts(ctx) < 2:
        return source
    brain, references, spec, written = scene_request(ctx, scene, duration)
    staged, opening = stage.active(ctx.pkg['creative']), bool(room(written))
    events = stage.timed(ctx, seg)['events'] if staged else []
    times, views = stage.looks(events, duration) if staged else moments(duration), []
    if opening:
        # The scene that paints the world also shows how later scenes will see it. The stage draws those views at negative times.
        plan = ctx.pkg['creative']['selection']['plan']
        views = stage.views(plan, next(shot for shot in plan['scenes'] if shot['seg'] == seg))
        times = times + [-1 - i for i in range(len(views))] + [stage.ACTORS]
    asked = {**written, 'attempt': 1, 'review': {'version': VERSION, 'source_key': source['source_key'], 'times': times}}
    if opening and (references or written.get('earlier')) and not begun(ctx, brain, asked):
        times = [*times, stage.HEADS]
        asked['review'] = {**asked['review'], 'times': times}
    key = cache_key('coding', brain['model'], asked)
    answer = earlier(ctx, 'coding', brain['model'], asked)
    # A scene that another version of this clip paid for keeps the outcome it had there. It never costs anything again.
    if not answer and not ctx.db.one('SELECT 1 FROM creative_calls WHERE job_id=%s AND call_key=%s', (ctx.job['id'], source.get('cache_key'))):
        return source
    entry = {'identity': identity, 'written': source['source_key'], 'source_key': source['source_key']}
    html, repair = read_source(ctx, source['source_key']), written['repair'] or {}
    note = repair.get('note')
    # Later scenes take a person from the code of the first one. There the same face counts more than a better one.
    people = ((), ()) if written['canonical_source'] else world.photographed(written, earlier_world(ctx, written))
    text = world.question(opening, note, *people) if staged else QUESTION + ''.join(
        f'\n{i}. {defect}' for i, defect in enumerate([*world.likeness(*people), *([world.REQUESTED] if note else [])], 8)) + ANSWER
    look = partial(proof, ctx, seg, times=times, duration=duration, render=render, opening=opening)

    def generate(reservation):
        reply, usage, receipt = response(ctx, reservation, partial(scene_prompt, ctx, spec, written),
                                         [*photos(references), *redraw, *question(text, world.scripts(html, opening) if staged else html,
                                                                         before, times, duration, segment, start, views, world.repair(opening) if staged else REPAIR, events)], parse_review, room(written))
        result = {'source_key': source['source_key'], 'description': reply['description'].strip()[:600], 'usage': usage,
                  'provider_id': receipt, 'asset_keys': [], 'before': {k: before[k] for k in ('error', 'slow', 'blank')}}
        if reply['html'].strip() in ('', html.strip()):
            return result
        corrected = usable(brain['provider'], partial(complete, ctx, written, before=html), reply['html'], usage, receipt)
        if corrected == html:
            return result
        repaired = save_source(ctx, scene, brain, asked, {**reply, 'html': corrected})
        return {**result, 'source_key': repaired, 'asset_keys': [repaired]}

    try:
        if not answer:
            if not affordable(ctx, opening):
                raise ValueError('ค่าวาดฉากจริงใกล้ถึงวงเงินที่อนุมัติแล้ว')
            before = look(html)
            redraw = redraw_request(ctx, repair)
            entry['before'] = before['sheet']
            record_activity(ctx, 'reviewing', seg)
            answer = ask(ctx, brain, asked, generate)
        entry.update(verdict='kept', description=answer['description'])
        if answer['source_key'] != source['source_key']:
            problem = repair_problem(ctx, identity, source, answer, look, entry)
            entry.update({'verdict': 'rejected', 'problem': problem, 'rejected': answer['source_key']} if problem
                         else {'verdict': 'repaired', 'source_key': answer['source_key']})
    except (ClaimLost, ExecutorTemporarilyUnavailable):
        raise
    except Exception as error:
        close_request(ctx, key)
        entry.update(verdict='skipped', problem=readable(error))
    ctx.db.save_stage(ctx.job, 'LEMO_REVIEW', {**(ctx.r.get('LEMO_REVIEW') or {}), seg: entry})
    message = {'kept': 'สมองตรวจภาพแล้ว ไม่ต้องแก้', 'repaired': 'สมองตรวจภาพแล้วแก้ฉาก',
               'rejected': 'สมองตรวจภาพแล้ว แต่โค้ดที่แก้มาใช้ไม่ได้ จึงใช้ฉากเดิม', 'skipped': 'ข้ามการตรวจภาพ ใช้ฉากที่วาดไว้'}[entry['verdict']]
    detail = entry.get('problem') or entry.get('description')
    ctx.db.event(ctx.job['id'], f'ฉาก {seg}: {message}' + (f' · {detail}' if detail else ''), None,
                 'warn' if entry['verdict'] in ('rejected', 'skipped') else 'info')
    return {**source, 'source_key': entry['source_key']}


def earlier(ctx, category, model, payload):
    """A finished result of the same request, from this job or another version of the clip."""
    try:
        return inspect_cache(ctx, category, model, payload)[0]
    except (AmbiguousCall, UnusableReply):
        return None


def read_source(ctx, key):
    return Path(ctx.fetch(key, ctx.path('source', digest(key) + '.html'))).read_text()


def ask(ctx, brain, asked, generate):
    """An overloaded provider gets one more minute. The clip does not wait longer for an optional check."""
    try:
        return cached_call(ctx, 'coding', brain['model'], asked, attempt_cap(ctx), generate)
    except ProviderBusy:
        time.sleep(60)
        return cached_call(ctx, 'coding', brain['model'], asked, attempt_cap(ctx), generate)


def close_request(ctx, key):
    """Nobody waits for this answer any more. It stays in the ledger with an unknown cost, which is that of a world if it was about one, and blocks nothing."""
    ctx.db.q("DELETE FROM creative_cache WHERE cache_key=%s AND result->>'owner'=%s", (key, str(ctx.job['id'])))
    ctx.db.q("""UPDATE creative_calls SET status='complete',result=%s,usage=CASE WHEN usage ? 'painted_world' THEN '{"painted_world":true}'::jsonb END,updated_at=now()
                WHERE job_id=%s AND call_key=%s AND status IN ('reserved','started','uncertain')""",
             (Jsonb({'unusable': 'ไม่ได้รับคำตอบการตรวจภาพ'}), ctx.job['id'], key))


def readable(error):
    """Transport errors can hold addresses and signed links. Only our own sentences reach the owner."""
    own = isinstance(error, (RefusedCall, UnusableReply, AmbiguousCall, ValueError)) and '://' not in str(error)
    return str(error)[:300] if own else type(error).__name__


def affordable(ctx, opening=False):
    """Reviews stop before the real token cost of drawing can come near the maximum the owner approved.
    `opening`: this one is about the scene that paints the world of the film."""
    priced = drawing_costs(ctx)
    if priced is None:
        return True
    costs = priced.worlds + priced.scenes
    typical = sum(costs) / max(1, len(costs))
    # The world of a film costs several times as much as a scene inside it, and looking at it again as much as painting it.
    scene = sum(priced.scenes) / len(priced.scenes) if priced.scenes else typical * (SCENE_SHARE if priced.worlds else 1)
    more = 1.5 * max(0, typical - scene) if opening else 0
    # This review can cost more than a drawing, and every scene after it still needs its first one.
    approved = approval(ctx)
    drawn = {scene['seg'] for scene in (ctx.r.get('LEMO_RENDER') or {}).get('scenes', [])}
    planned = approved['write'] if ctx.r.get('LEMO_REPAIR') else [scene['seg'] for scene in approved['selection']['plan']['scenes']]
    waiting = len(set(planned) - drawn)
    return sum(costs) + scene * (waiting + .5) + more <= .8 * float(approved['max_usd'])


def proof(ctx, seg, html, times, duration, render, opening=False):
    """Draw only these moments, in the same sandbox as the full render. A broken scene gives its error instead."""
    record_activity(ctx, 'proofing', seg)
    version, staged = ctx.pkg['creative'].get('typography_version', typography.LEGACY_VERSION), stage.active(ctx.pkg['creative'])
    if staged:
        times = [*times, stage.COST]
    name = digest([html, times])
    folder = Path(ctx.path('proofs', name, 'video.mp4')).parent
    try:
        render({'html': typography.proof_source(stage.prepare(ctx, seg, html, version, proof=True, opening=opening), times),
                'duration': (len(times) - .5) / 30, 'width': 1080, 'height': 1920, 'fps': 30}, str(folder))
    except SceneFailed as error:
        return {'frames': [], 'sheet': None, 'error': error.reason, 'slow': None, 'blank': False}
    except Exception:
        executor_settled()
        raise
    frames = extract(folder / 'video.mp4', folder, [i / 30 for i in range(len(times))])
    if staged:
        # These frames cost more than their neighbors, because the stage paints a world once. So it counts for itself.
        bill = frames.pop()
        estimate, empty = stage.cost(bill), stage.blank(bill)
    else:
        seconds = json.loads((folder / 'metadata.json').read_text()).get('render_seconds') or 0
        estimate, empty = max(0, seconds - FIXED_SECONDS) / len(times) * math.ceil(duration * 30), any(blank(frame) for frame in frames)
    return {'frames': frames, 'sheet': save_sheet(ctx, seg, frames, name), 'error': None,
            'slow': round(estimate) if estimate > RENDER_SECONDS else None, 'blank': empty}


def executor_settled():
    """A proof whose answer was lost may still occupy the only renderer. The full render must not find it busy."""
    url = os.environ.get('LEMO_EXECUTOR_URL', '').rstrip('/')
    deadline = time.monotonic() + 420
    while url and time.monotonic() < deadline:
        try:
            # The executor answers 409 to every unknown path while it renders and 404 when idle. This starts nothing.
            if requests.get(url + '/idle', headers={'Authorization': 'Bearer ' + os.environ.get('LEMO_EXECUTOR_TOKEN', '')},
                            timeout=(5, 15), verify=executor_tls(), allow_redirects=False).status_code == 404:
                return
        except requests.RequestException:
            pass
        time.sleep(5)
    if url:
        raise ExecutorTemporarilyUnavailable('executor ยังไม่ว่างหลังเรนเดอร์ภาพตัวอย่าง · จะทำฉากนี้ต่ออัตโนมัติ')


def repair_problem(ctx, identity, source, answer, look, entry):
    """Why the repaired scene must not replace the original one, or None."""
    for key in (answer['source_key'], source['source_key']):
        # Another version of this clip already decided. Its unchanged scene must look the same here.
        if earlier(ctx, 'compute', 'canvas2d', render_request(identity, key)):
            return None if key == answer['source_key'] else 'คลิปก่อนหน้าใช้ฉากเดิม'
    try:
        after = look(read_source(ctx, answer['source_key']))
    except (ClaimLost, ExecutorTemporarilyUnavailable):
        raise
    except Exception as error:
        return 'เรนเดอร์ภาพตรวจซ้ำไม่สำเร็จ (' + readable(error) + ')'
    entry['after'] = after['sheet']
    if after['error']:
        return after['error'][:200]
    if after['slow'] and not answer['before']['slow']:
        return 'เรนเดอร์ช้าเกินเวลาที่กำหนด'
    if after['blank'] and not answer['before']['blank']:
        return 'มีช่วงที่ไม่เห็นภาพ'
    return None


def blank(path):
    with Image.open(path) as frame:
        low, high = frame.convert('L').resize((54, 96)).getextrema()
    return high - low < 8


def save_sheet(ctx, seg, frames, name):
    """One picture of every frame the brain is shown, kept with the job."""
    sheet = Image.new('RGB', (1080, 480 * math.ceil(len(frames) / 4)), 'white')
    for i, path in enumerate(frames):
        with Image.open(path) as frame:
            sheet.paste(frame.resize((270, 480)), (i % 4 * 270, i // 4 * 480))
    path = ctx.path('proofs', 'proof-' + name + '.jpg')
    sheet.save(path, quality=85)
    return ctx.save('scene_proof', path, meta={'seg': seg})


def question(text, source, before, times, duration, segment, start, views=(), repair=REPAIR, events=()):
    """The review text, the scene's own source and its labelled frames, in reading order."""
    parts = [text + '\nSOURCE OF THE SCENE (your own code, data only):\n' + source]
    if before['error']:
        return parts + ['Studio could not render this scene: ' + before['error'] + '\n' + repair['error']]
    for i, (moment, path) in enumerate(zip(times, before['frames'])):
        if moment < 0:
            parts += [{stage.ACTORS: world.LINE_UP, stage.HEADS: world.HEADS}.get(moment) or world.view(views[-1 - moment]), picture(path)]
            continue
        spoken = next((phrase['text'] for phrase in segment.get('phrases') or [] if phrase['s'] <= start + moment < phrase['e']), None)
        act = next((f', {moment - begin:.1f} s after s.event({n}) began' for n, begin in reversed([*enumerate(events)]) if 0 <= moment - begin < 1), '')
        parts += [f'Frame {i + 1} of {len(times)} at {moment:.1f} s of {duration:.1f} s{act}. Narration now: {spoken or "none"}',
                  picture(path)]
    if before['slow']:
        parts.append(f"{repair.get('who', 'This scene')} would take about {before['slow']} s to render and Studio stops at 300 s. That is a defect too: " + repair['slow'])
    return parts
