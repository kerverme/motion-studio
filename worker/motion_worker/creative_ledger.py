"""Durable reservations. An ambiguous POST is never retried automatically."""
import hashlib, json, math
from psycopg.types.json import Jsonb


class AmbiguousCall(RuntimeError):
    pass


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def local_classic_render(job, key, provider, model, category):
    """Only this known local render can be replayed without a provider POST."""
    return (job.get('kind') == 'episode'
            and (job.get('package') or {}).get('creative', {}).get('engine') == 'classic'
            and (key, provider, model, category) ==
                ('classic-render-v1', 'infrastructure', 'classic', 'compute'))


LEMO_HYBRID_COMPOSE = 'lemo-composition-kanit-portrait-v2-hybrid-v1'


def local_lemo_render(job, key, provider, model, category):
    """Only the trusted, local, post-sandbox composition can resume on a new lease."""
    creative = (job.get('package') or {}).get('creative') or {}
    return (job.get('kind') == 'lemo' and creative.get('engine') == 'lemo'
            and (key, provider, model, category) ==
                (LEMO_HYBRID_COMPOSE, 'infrastructure', 'ffmpeg', 'compute'))


def approved_local_reclaim(conn, job, job_id, old, repair_id, cap):
    """After explicit inspection, a new repair approval can reuse the one local hold."""
    if str(old['repair_id'] or '') == str(repair_id or ''):
        return True
    if not repair_id:
        return False
    row = conn.execute('SELECT quote FROM lemo_repair_approvals WHERE id=%s AND job_id=%s',
                       (repair_id, job_id)).fetchone()
    quote = row['quote'] if row else {}
    local = quote.get('local_composition') or {}
    return (quote.get('compose') is True and quote.get('write') == [] and quote.get('render') == []
            and quote.get('package_hash') == digest(job['package'])
            and local.get('call_id') == str(old['id']) and local.get('request_hash') == old['request_hash']
            and cap <= min(quote['composition_cap'], quote['allocations']['compute'], quote['max_usd']) + 1e-8)


class Ledger:
    def __init__(self, ctx):
        self.ctx, self.db, self.job = ctx, ctx.db, ctx.job

    def reserve(self, key, provider, model, category, payload, cap):
        if not math.isfinite(cap) or cap <= 0:
            raise ValueError('A positive bounded reservation is required')
        requested_brain = {'provider':provider, 'model':model}
        if category == 'coding' and payload.get('scene_brain', {}).get('reasoning'):
            requested_brain['reasoning'] = payload['scene_brain']['reasoning']
        with self.db.lock, self.db.conn.transaction():
            c = self.db.conn
            job = c.execute("""SELECT status,kind,package,stage_results#>>'{LEMO_ACTIVITY,claimed_at}' AS claim,
                locked_by IS NOT NULL AND locked_until>now() AS leased FROM jobs WHERE id=%s FOR UPDATE""",
                (self.job['id'],)).fetchone()
            if not job or job['status'] == 'CANCELLED':
                raise RuntimeError('Job cancelled')
            claim = (getattr(self.ctx, 'r', {}).get('LEMO_ACTIVITY') or {}).get('claimed_at')
            if job['kind'] in ('lemo','lemo_director') and claim and (job['claim']!=claim or not job['leased']):
                from .db import ClaimLost
                raise ClaimLost()
            approval = c.execute('SELECT * FROM creative_approvals WHERE job_id=%s', (self.job['id'],)).fetchone()
            if not approval:
                raise RuntimeError('No persisted owner approval')
            repair_id = (getattr(self.ctx, 'r', {}).get('LEMO_REPAIR') or {}).get('approval_id')
            local = local_lemo_render(job, key, provider, model, category)
            if key == LEMO_HYBRID_COMPOSE and not local:
                raise RuntimeError('Hybrid composition requires a Lemo job')
            if local:
                creative = job['package']['creative']
                estimate = (approval['quote'].get('hf_cost') or {}).get('estimate_usd')
                plan = (creative.get('settings') or {}).get('hyperframes')
                if (not claim or type(estimate) not in (int, float) or not 0 < estimate <= cap
                        or not isinstance(plan, dict) or plan.get('renderer') != 'hybrid'
                        or plan.get('feature') != 'lemo' or payload.get('hyperframes') != plan
                        or approval['revision'] != creative.get('revision')
                        or approval['quote'].get('hyperframes') != plan):
                    raise RuntimeError('Missing Hybrid composition approval or active claim')
            if category == 'coding' and not repair_id:
                approved_brain = approval['quote'].get('scene_brain')
                creative = (job['package'] or {}).get('creative', {})
                if approved_brain is None and creative.get('scene_brain'):
                    raise RuntimeError('ไม่พบสมองเขียนฉากในใบอนุมัติ')
                if approved_brain and approved_brain != requested_brain:
                    raise RuntimeError('สมองเขียนฉากต่างจากใบอนุมัติ ต้องขอราคาใหม่')
            lock = ' FOR UPDATE' if local else ''
            old = c.execute('SELECT * FROM creative_calls WHERE job_id=%s AND call_key=%s' + lock,
                            (self.job['id'], key)).fetchone()
            if old:
                if old['request_hash'] != digest(payload):
                    raise RuntimeError('Idempotency key changed request')
                if old['status'] in ('complete', 'reconciled') and old['result']:
                    return old
                if (local and old['status'] in ('started', 'reserved')
                        and local_lemo_render(job, old['call_key'], old['provider'], old['model'], old['category'])
                        and old.get('provider_id') is None and cap <= float(old['reserved_usd']) + 1e-8
                        and approved_local_reclaim(c, job, self.job['id'], old, repair_id, cap)
                        and (old.get('render_request') or {}).get('local_claim')
                        and (old['status'] == 'reserved' or old['render_request']['local_claim'] != claim)):
                    # A hard stop leaves a started row. Only the current job lease can
                    # take it over, and a late result from the old lease cannot settle it.
                    return c.execute('''UPDATE creative_calls SET status='started',error=NULL,
                        render_request=%s,updated_at=now() WHERE id=%s RETURNING *''',
                        (Jsonb({'local_claim': claim}), old['id'])).fetchone()
                if (old['status'] == 'reserved'
                        and local_classic_render(job, key, provider, model, category)
                        and local_classic_render(job, old['call_key'], old['provider'], old['model'], old['category'])):
                    # Reclaim inside the job lock. A competing caller sees started
                    # and cannot render concurrently or allocate another budget.
                    return c.execute("UPDATE creative_calls SET status='started',error=NULL,updated_at=now() WHERE id=%s AND status='reserved' RETURNING *", (old['id'],)).fetchone()
                if old['provider']=='openai' and old.get('provider_id') and old['status'] in ('started','uncertain'):
                    return old  # coding adapter resumes GET of this saved response, never POST
                if old['provider']=='fal' and old.get('provider_id') and old['status'] in ('started','uncertain'):
                    return old  # reverse adapter polls the persisted accepted request; no new POST
                raise AmbiguousCall('Previous request needs reconciliation; will not submit twice')
            if repair_id:
                record = c.execute('SELECT quote FROM lemo_repair_approvals WHERE id=%s AND job_id=%s', (repair_id, self.job['id'])).fetchone()
                if not record:
                    raise RuntimeError('ไม่พบใบอนุมัติซ่อมของงานนี้')
                approval = record['quote']
                coding = category == 'coding' and payload.get('scene', {}).get('seg') in approval['write'] and requested_brain == approval['brain']
                rendering = provider == 'executor' and payload.get('identity') in approval['render_identities']
                composing = provider == 'infrastructure' and model == 'ffmpeg' and key.startswith('lemo-composition-')
                if not (coding or rendering or composing):
                    raise RuntimeError('คำขออยู่นอกใบอนุมัติซ่อม')
            rows = c.execute('SELECT category,sum(coalesce(actual_usd,reserved_usd)) AS cost FROM creative_calls WHERE job_id=%s AND repair_id IS NOT DISTINCT FROM %s GROUP BY category', (self.job['id'],repair_id)).fetchall()
            used = {r['category']: float(r['cost']) for r in rows}
            if sum(used.values()) + cap > float(approval['max_usd']) + 1e-8 or used.get(category, 0) + cap > float(approval['allocations'].get(category, 0)) + 1e-8:
                raise RuntimeError('Approved job/category budget exhausted')
            request = Jsonb({'local_claim': claim}) if local else Jsonb(payload) if provider == 'executor' else None
            return c.execute("INSERT INTO creative_calls(job_id,call_key,provider,model,category,request_hash,reserved_usd,status,repair_id,render_request) VALUES(%s,%s,%s,%s,%s,%s,%s,'started',%s,%s) RETURNING *",
                             (self.job['id'], key, provider, model, category, digest(payload), cap, repair_id, request)).fetchone()

    def execute(self, key, provider, model, category, payload, cap, call):
        row = self.reserve(key, provider, model, category, payload, cap)
        if row['status'] in ('complete', 'reconciled'):
            return row['result']
        local = local_lemo_render(self.job, key, provider, model, category)
        guard, owner = '', ()
        if local:
            guard = """ AND render_request=%s AND status='started' AND EXISTS (
                SELECT 1 FROM jobs j WHERE j.id=creative_calls.job_id AND j.status<>'CANCELLED'
                AND j.locked_by IS NOT NULL AND j.locked_until>now()
                AND j.stage_results#>>'{LEMO_ACTIVITY,claimed_at}'=creative_calls.render_request->>'local_claim'
                ) RETURNING id"""
            owner = (Jsonb(row['render_request']),)
        else:
            self.db.q("UPDATE creative_calls SET status='started',updated_at=now() WHERE id=%s AND status IN ('reserved','uncertain')", (row['id'],))
        try:
            result = call(row['id'])
            # Result contains durable artifact keys, never temporary signed URLs.
            usage = result.get('usage', {})
            actual = usage.get('verified_usd')
            if actual is not None and (not math.isfinite(actual) or actual < 0):
                raise ValueError('Invalid reconciled cost')
            updated = self.db.q("UPDATE creative_calls SET status='complete',result=%s,usage=%s,actual_usd=%s,provider_id=coalesce(%s,provider_id),updated_at=now() WHERE id=%s" + guard,
                      (Jsonb(result), Jsonb(usage), actual, result.get('provider_id'), row['id']) + owner)
            if local and not updated:
                from .db import ClaimLost
                raise ClaimLost()
            if actual is not None and actual > cap:
                self.db.event(self.job['id'], 'Provider actual cost exceeded reservation; further spending blocked by ledger', {'category': category}, 'error')
                raise RuntimeError('Actual provider cost exceeded reserved cap')
            return result
        except Exception as error:
            # Local composition has no external generation request to reconcile.
            # Never release a reservation held by a newer Lemo claim.
            retryable_local = local or local_classic_render(self.job, key, provider, model, category)
            self.db.q("UPDATE creative_calls SET status=%s,error=%s,updated_at=now() WHERE id=%s AND status='started'" + guard,
                      ('reserved' if retryable_local else 'uncertain', type(error).__name__, row['id']) + owner)
            raise


def cache_key(category, model, payload):
    return digest({'contract': 1, 'category': category, 'model': model, 'payload': payload})


def inspect_cache(ctx, category, model, payload):
    key = cache_key(category, model, payload)
    hit = ctx.db.one('SELECT result FROM creative_cache WHERE cache_key=%s AND category=%s', (key, category))
    if not hit:
        return None, None
    saved = hit['result']
    if saved.get('complete'):
        return saved['value'], None
    call = ctx.db.one('SELECT * FROM creative_calls WHERE job_id=%s AND call_key=%s AND category=%s AND request_hash=%s',
                      (saved.get('owner'), key, category, digest(payload)))
    if call and call['status'] in ('complete','reconciled') and call['result']:
        return call['result'], call
    if not call:
        raise AmbiguousCall('พบการจองเดิม แต่ยังไม่มีหลักฐานผลคำขอ ' + key)
    return None, call


def cached_call(ctx, category, model, payload, cap, generate):
    key = cache_key(category, model, payload)
    # Global claim prevents concurrent jobs charging for identical assets.
    with ctx.db.lock, ctx.db.conn.transaction():
        c = ctx.db.conn
        hit = c.execute('SELECT * FROM creative_cache WHERE cache_key=%s FOR UPDATE', (key,)).fetchone()
        if hit and hit['result'].get('complete'):
            result = hit['result']['value']
            if all(ctx.store.exists(k) for k in result.get('asset_keys', [])):
                return {**result, 'cache_hit': True, 'cache_key': key}
            raise RuntimeError('Cached artifact missing; restore it before requesting paid regeneration')
        if hit and hit['result'].get('owner') != str(ctx.job['id']):
            raise AmbiguousCall('Matching paid asset is already in progress in another job')
        if not hit:
            inserted = c.execute('INSERT INTO creative_cache(cache_key,category,result) VALUES(%s,%s,%s) ON CONFLICT DO NOTHING RETURNING cache_key',
                                 (key, category, Jsonb({'owner': str(ctx.job['id'])}))).fetchone()
            if not inserted:
                raise AmbiguousCall('Matching asset claim won by another job; retry after it finishes')
    provider = payload.get('scene_brain', {}).get('provider', 'openai') if category == 'coding' else ('executor' if category == 'compute' else 'elevenlabs')
    result = Ledger(ctx).execute(key, provider, model, category, payload, cap, generate)
    ctx.db.q('UPDATE creative_cache SET result=%s WHERE cache_key=%s', (Jsonb({'complete': True, 'value': result}), key))
    return {**result, 'cache_hit': False, 'cache_key': key}
