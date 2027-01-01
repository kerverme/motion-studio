"""Approved v4 narration and SFX v3, with durable per-request checkpoints."""
import json, shutil, subprocess
from functools import partial
from pathlib import Path
from . import audio, eleven, rendering, timeline
from .creative_ledger import AmbiguousCall, ProviderBusy, cache_key, cached_call, digest, publish

ELSEWHERE = 'ElevenLabs กำลังทำเสียงช่วงเดียวกันนี้ให้คลิปอื่น · เมื่อคลิปนั้นได้ไฟล์แล้ว คลิปนี้ใช้ไฟล์เดียวกันได้โดยไม่จ่ายซ้ำ'


def current_request(ctx, category, model, payload):
    """The request that stands for this audio now.

    A lost or unusable answer is never asked for again under its own key. The request that replaces it carries the old call's
    ID, so every clip that needs the same audio finds the same replacement and it is paid for once."""
    request = payload
    while True:
        key = cache_key(category, model, request)
        saved = ctx.db.one('SELECT result FROM creative_cache WHERE cache_key=%s', (key,))
        if saved and saved['result'].get('complete'):
            return request
        # No ElevenLabs request waits longer than ten minutes for its answer.
        call = ctx.db.one("""SELECT c.id,c.job_id=%s AS own,c.result,c.result ? 'unusable' AS unusable,
              c.status IN ('complete','reconciled') AND c.result IS NOT NULL AS answered,
              EXISTS(SELECT 1 FROM lemo_replaced_calls r WHERE r.call_id=c.id) AS replaced,
              c.status='started' AND c.updated_at>now()-interval '11 minutes' AS running
            FROM creative_calls c WHERE c.call_key=%s ORDER BY own DESC,c.created_at LIMIT 1""", (ctx.job['id'], key))
        if not call:
            return request
        if call['replaced']:
            pass  # The owner accepted a new request in its place.
        elif call['own']:
            if call['answered']:
                return request
            raise eleven.ElevenUnknownOutcome('ElevenLabs ไม่ได้ส่งผลคำขอทำเสียงครั้งก่อนกลับมา · อาจทำเสียงและคิดเงินไปแล้ว')
        elif call['answered'] and not call['unusable']:
            # The other clip has this audio, but its worker stopped before it could share it.
            publish(ctx, key, None, lambda: call['result'])
            return request
        elif call['running']:
            raise ProviderBusy(ELSEWHERE)
        request = {**payload, 'nonce': str(call['id'])}


def approved_audio(ctx, category, model, payload, cap, generate):
    request = current_request(ctx, category, model, payload)
    try:
        return cached_call(ctx, category, model, request, cap, partial(generate, request))
    except AmbiguousCall as error:  # Another clip claimed the same audio after this look.
        raise ProviderBusy(ELSEWHERE) from error


def playing_time(path, meta):
    try:
        return audio.duration(path)
    except (subprocess.CalledProcessError, KeyError, ValueError) as error:
        raise eleven.unusable('เปิดไฟล์เสียงไม่ได้', meta) from error


def pause(voice, seconds, out):
    """Silence in the format of this recording, because the lines are joined without decoding them."""
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', voice, '-af', f'volume=0,apad,atrim=end={seconds:.3f}', '-b:a', '128k', out], check=True)
    return out


def stage_audio(ctx):
    p, creative = ctx.pkg, ctx.pkg['creative']
    voice = p['voice']
    chunks = [s['text'] for s in p['script']]
    total_chars = sum(len(c) for c in chunks)
    paths, flat, starts, ends, offset, manifest = [], '', [], [], 0.0, []
    rests = {r['seg']: r['seconds'] for r in p.get('rests', [])}
    for i, text in enumerate(chunks):
        payload = {'text': text, 'voice': voice, 'endpoint_contract': 'dialogue-v4-2026-11-12'}
        def generate(payload, _reservation, text=text):
            data, alignment, meta = eleven.tts_with_timestamps(text, voice['voice_id'], voice['model_id'], voice.get('language_code', 'th'), voice.get('stability', .4), voice.get('similarity_boost', .75), speed=voice.get('speed'))
            key = digest(payload)
            mp3 = ctx.path('audio', key + '.mp3'); Path(mp3).write_bytes(data)
            duration = playing_time(mp3, meta)
            if max(alignment['character_end_times_seconds']) > duration + .15:
                raise eleven.unusable('เวลาของคำยาวกว่าไฟล์เสียง', meta)
            ak = 'creative/audio/' + key + '.mp3'; jk = 'creative/audio/' + key + '.json'
            ctx.store.put_file(ak, mp3, 'audio/mpeg')
            ctx.store.put_bytes(jk, json.dumps(alignment).encode(), 'application/json')
            return {'audio_key': ak, 'alignment_key': jk, 'duration': duration, 'meta': meta, 'usage': meta, 'provider_id': meta.get('request_id'), 'asset_keys': [ak, jk]}
        result = approved_audio(ctx, 'narration', voice['model_id'], payload, creative['allocations']['narration'] * len(text) / total_chars, generate)
        mp3 = ctx.fetch(result['audio_key'], ctx.path('audio', f'chunk{i}.mp3'))
        al = json.loads(Path(ctx.fetch(result['alignment_key'], ctx.path('audio', f'chunk{i}.json'))).read_text(encoding='utf-8'))
        chars, st, en = timeline.flatten_alignment(al, offset)
        if flat:
            flat += ' '; starts.append(st[0]); ends.append(st[0])
        flat += chars; starts += st; ends += en
        offset += audio.duration(mp3); paths.append(mp3); manifest.append(result)
        rest = rests.get(p['script'][i]['id'])
        if rest and i + 1 < len(chunks):  # The picture goes on without a voice.
            paths.append(pause(mp3, rest, ctx.path('audio', f'rest{i}.mp3'))); offset += audio.duration(paths[-1])
    vo = ctx.path('audio', 'narration.mp3')
    if len(paths) == 1:
        shutil.copyfile(paths[0], vo)
    else:
        rendering.concat(paths, vo)
    alpath = ctx.path('audio', 'alignment.json')
    Path(alpath).write_text(json.dumps({'text': flat, 'start': starts, 'end': ends}, ensure_ascii=False), encoding='utf-8')
    sfx, fx_manifest = {}, []
    effects, beds = p.get('sfx', []), p.get('beds', [])
    total_seconds = sum(f['duration'] for f in [*effects, *beds])
    def recorded(fx):
        model = fx.get('model_id', 'eleven_text_to_sound_v3')
        payload = {'prompt': fx['prompt'], 'duration': fx['duration'], 'model': model, 'loop': False, 'prompt_influence': .5}
        def generate(payload, _reservation, model=model):
            data, meta = eleven.sound_effect(payload['prompt'], payload['duration'], model_id=model)
            path = ctx.path('audio', digest(payload) + '.mp3'); Path(path).write_bytes(data)
            duration = playing_time(path, meta)
            if duration > payload['duration'] + 1 or duration < .1:
                raise eleven.unusable('เสียงประกอบยาวไม่ตรงกับที่ขอ', meta)
            key = 'creative/sfx/' + digest(payload) + '.mp3'; ctx.store.put_file(key, path, 'audio/mpeg')
            return {'audio_key': key, 'duration': duration, 'meta': meta, 'usage': meta, 'provider_id': meta.get('request_id'), 'asset_keys': [key]}
        return approved_audio(ctx, 'sfx', model, payload, creative['allocations']['sfx'] * fx['duration'] / total_seconds, generate)
    for fx in effects:
        result = recorded(fx)
        sfx[fx['id']] = result['audio_key']; fx_manifest.append({**fx, **result})
    # The place of a story in one world: recordings that the mix repeats under the whole film.
    bed_manifest = [{**bed, **recorded(bed)} for bed in beds]
    music_key=None
    if (p.get('music') or {}).get('source')=='default':
        from .pipeline import default_music_key
        music_key=default_music_key(ctx)
        if not music_key:ctx.db.event(ctx.job['id'],'Default music unavailable; continuing without a new paid music request')
    elif (p.get('music') or {}).get('source')=='generate':
        music=p['music'];payload={'prompt':music['prompt'],'length_ms':round((audio.duration(vo)+1.8)*1000),'model':music.get('model_id','music_v1')}
        def generate_music(payload,_reservation):
            data,meta=eleven.music(payload['prompt'],payload['length_ms'],payload['model'])
            key='creative/music/'+digest(payload)+'.mp3';ctx.store.put_bytes(key,data,'audio/mpeg')
            return {'audio_key':key,'meta':meta,'usage':meta,'provider_id':meta.get('request_id'),'asset_keys':[key]}
        music_key=approved_audio(ctx,'music',payload['model'],payload,creative['allocations']['music'],generate_music)['audio_key']
    return {'narration_key': ctx.save('narration', vo), 'alignment_key': ctx.save('alignment', alpath), 'narration_duration': audio.duration(vo),
            'sfx': sfx, 'music_key': music_key, 'narration_manifest': manifest, 'sfx_manifest': fx_manifest,
            **({'beds': {b['id']: b['audio_key'] for b in bed_manifest}, 'bed_manifest': bed_manifest} if beds else {})}
