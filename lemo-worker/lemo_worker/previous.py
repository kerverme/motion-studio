"""The versions of this clip that the owner watched before asking for this one.

A new version draws and pays only for what changed. Every other scene keeps the movie the owner has already seen."""
import math

from motion_worker import audio
from motion_worker.creative_ledger import digest
from .stills import extract, moments, picture
from .typography import LEGACY_VERSION


def finished(stages):
    """The newest movie of every finished scene. While a text repair runs, it has the others only in its copy of the old result."""
    before = (stages.get('TYPOGRAPHY_REPAIR') or {}).get('previous') or {}
    return {scene['seg']: scene for saved in (before, stages) for scene in (saved.get('LEMO_RENDER') or {}).get('scenes', [])}


def last_drawn(ctx):
    """For each scene the version that has its newest movie, or an open request for one: the job, its package and the movie.

    A version that stopped does not have every movie it was going to keep. Those are looked for in the versions before it.
    Versions from the release before this one also list requests which an earlier version has already answered."""
    creative, found = ctx.pkg['creative'], {}
    wanted, job = [scene['seg'] for scene in creative['selection']['plan']['scenes']], creative.get('reference_job')
    while job and wanted:
        row = ctx.db.one('SELECT package,stage_results FROM jobs WHERE id=%s', (job,))
        if not row:
            break
        before = row['package']
        movies, requests = finished(row['stage_results'] or {}), before['creative'].get('scene_repairs') or {}
        for seg in [seg for seg in wanted if seg in movies or seg in requests]:
            if seg not in found or seg in movies and answers(movies[seg], before, found[seg][1], seg):
                found[seg] = (str(job), before, movies.get(seg))
        wanted, job = [seg for seg in wanted if seg not in movies], before['creative'].get('reference_job')
    return found


def answers(movie, before, package, seg):
    """Whether this movie of an earlier version is the picture that a later version asked for: the same request, but not where it starts from."""
    nonce, later = ((version['creative'].get('scene_nonces') or {}).get(seg) for version in (before, package))
    return nonce == later and movie['source_key'] != package['creative']['scene_repairs'][seg].get('source_key')


def painted(world):
    """What a picture of a story in one world shows of its world. The other fields are about words and sound."""
    if not world:
        return None
    return {**{key: value for key, value in world.items() if key not in ('beds', 'refrain', 'idea')},
            'measure': {key: value for key, value in world['measure'].items() if key not in ('badge', 'unit')}}


def ingredients(package, seg):
    """What the owner can change that the picture of this scene was drawn from. Its sound and the drawing brain are not part of it.

    api/src/scene-reuse.ts makes the same comparison for the price the owner approves. Change both together."""
    creative = package['creative']
    plan = creative['selection']['plan']
    i = next((i for i, scene in enumerate(plan['scenes']) if scene['seg'] == seg), None)
    if i is None:
        return None
    return {
        'direction': {key: value for key, value in plan['scenes'][i].items() if key not in ('sound', 'transition', 'lettering', 'hush')},
        'world': painted(plan.get('world')), 'stage_version': creative.get('stage_version'),
        'line': next((line for line in package['script'] if line['id'] == seg), None),
        'identity': plan['identity'], 'style': creative['selection']['selected']['id'], 'voice': package.get('voice'),
        'visual_version': creative.get('visual_version') or 1, 'nonce': (creative.get('scene_nonces') or {}).get(seg),
        # Studio makes cuts and dissolves itself. Only a match cut is drawn, into the scenes on both sides of it.
        'matches': [j for j in (i - 1, i) if j >= 0 and plan['scenes'][j].get('transition') == 'match cut'],
    }


def unchanged(package, before, seg):
    """Nobody asked for a new picture of this scene, and nothing it was drawn from is different."""
    new, old = ingredients(package, seg), ingredients(before, seg)
    # A picture that was aligned for a match cut also fits a plain cut.
    return bool(new and old) and set(new.pop('matches')) <= set(old.pop('matches')) and new == old


def stored(ctx, key):
    """Whether the file is there. An error of the storage stops the job: taken for "no", it would draw and bill a kept scene again."""
    return ctx.store.inspect_size(key) is not None


def take_over(ctx, specs):
    """The finished scenes of this job, with every unchanged scene of the versions before it.

    Also returns the saved code of unchanged scenes whose length is different now. They are rendered again, not drawn again."""
    done = {scene['seg']: scene for scene in (ctx.r.get('LEMO_RENDER') or {}).get('scenes', [])}
    versions, kept, codes = last_drawn(ctx), [], {}
    for _, scene, duration, identity in specs:
        seg = scene['seg']
        job, before, saved = versions.get(seg, (None, None, None))
        if not saved or (done.get(seg) or {}).get('identity') == identity or not unchanged(ctx.pkg, before, seg):
            continue
        if (saved.get('metadata') or {}).get('frames') == math.ceil(duration * 30) and stored(ctx, saved['video_key']):
            # The receipt of the render belongs to the job that asked for it.
            done[seg] = {**{key: value for key, value in saved.items() if key not in ('executor_call_id', 'request_hash')},
                         'identity': identity, 'carried_from': job}
            kept.append(seg)
        elif stored(ctx, saved['source_key']):
            codes[seg] = {'source_key': saved['source_key'], 'provenance': saved.get('provenance', {}),
                          'typography_version': saved.get('typography_version') or LEGACY_VERSION}
    if kept:
        ctx.db.q("""INSERT INTO assets(job_id,episode_id,kind,storage_key,bytes,sha256,meta)
                    SELECT DISTINCT ON (storage_key) %s::uuid,%s::uuid,kind,storage_key,bytes,sha256,meta FROM assets
                    WHERE kind='preview' AND storage_key=ANY(%s) ON CONFLICT DO NOTHING""",
                 (ctx.job['id'], ctx.job.get('episode_id'), [key for seg in kept for key in done[seg].get('previews', [])]))
        finished = in_plan_order(ctx, done)
        if ctx.job.get('status') == 'CANCELLED':
            ctx.r['LEMO_RENDER'] = finished  # The check of a cancelled job saves everything at its end.
        else:
            ctx.db.save_stage(ctx.job, 'LEMO_RENDER', finished)
            ctx.db.event(ctx.job['id'], f"ใช้ภาพเดิมจากเวอร์ชันก่อน {len(kept)} ฉาก ไม่วาดและไม่เรนเดอร์ใหม่: {', '.join(kept)}")
    return done, codes


def in_plan_order(ctx, done):
    """Finished scenes as they follow each other in the clip, whatever order they were made in."""
    return {'scenes': [done[scene['seg']] for scene in ctx.pkg['creative']['selection']['plan']['scenes'] if scene['seg'] in done]}


def redraw_request(ctx, repair):
    """What the owner wants different in this scene, then frames of the version they watched."""
    repair = repair or {}
    note, video = repair.get('note'), repair.get('video_key')
    if not note and not video:
        return []
    watched = bool(video) and stored(ctx, video)
    lines = ['REDRAW REQUEST', 'The clip owner watched the previous version of this scene. Its source is above and its frames follow in time order.'
             if watched else 'The source above is the previous attempt at this scene.']
    if note:
        lines += ['The owner says what must change:', f'«{note}»',
                  'Make exactly this change, for the whole duration and everywhere it applies. '
                  'Keep the composition, timing, camera, characters, colors and wording of everything the owner did not mention.']
    elif repair.get('edited'):
        lines += ['The owner has since changed the direction or the narration of this scene. '
                  'Draw it as they describe it now, and keep everything of the previous version that still fits.']
    else:
        lines += ['The owner wants a better version and did not say why. Compare the frames with the narration and the direction, '
                  'find what is wrong, unclear or weak, and repair it. Do not return nearly the same picture.']
    lines += ['Where the direction or the narration above differs from the previous version, the current text counts. '
              'The other scenes of the clip stay as they are, so characters, props, places and colors must still match them.']
    parts = ['\n' + '\n'.join(lines)]
    if watched:
        name = digest(video)
        path = ctx.fetch(video, ctx.path('previous', name + '.mp4'))
        times = moments((round(audio.duration(path) * 30) - .5) / 30)
        for time, frame in zip(times, extract(path, ctx.path('previous', name), times)):
            parts += [f'Previous version at {time:.1f} s', picture(frame)]
    return parts
