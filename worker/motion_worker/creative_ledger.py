"""Durable reservations. An ambiguous POST is never retried automatically."""
import hashlib, json, math
from psycopg.types.json import Jsonb


class AmbiguousCall(RuntimeError):
    def __init__(self, message, call=None):
        super().__init__(message)
        self.call = call


class CallInProgress(AmbiguousCall):
    """The provider or another worker is still busy with this request, so its answer can still arrive."""


class RefusedCall(RuntimeError):
    """The provider did not start this request, or it was never sent. Nothing ran and nothing was billed."""


class ProviderBusy(RefusedCall):
    """Rate limited, overloaded or not reachable. The same approved request may be sent again later."""


class UnusableReply(RuntimeError):
    """The provider finished and billed this request, but its answer cannot be used."""

    def __init__(self, reason, usage=None, receipt=None, call_id=None):
        super().__init__(reason)
        self.usage, self.receipt, self.call_id = usage or {}, receipt, call_id


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def local_classic_render(job, key, provider, model, category):
    """Only this known local render can be replayed without a provider POST."""
    return (job.get('kind') == 'episode'
            and (job.get('package') or {}).get('creative', {}).get('engine') == 'classic'
            and (key, provider, model, category) ==
                ('classic-render-v1', 'infrastructure', 'classic', 'compute'))


def local_composition(job, key, provider, model, category):
    """The Lemo worker joins finished scenes itself. No provider runs or bills it, so it can be done again."""
    return (job.get('kind') == 'lemo' and key.startswith('lemo-composition-')
            and (provider, model, category) == ('infrastructure', 'ffmpeg', 'compute'))


def settled_result(row):
    """The result of a finished call. An answer that could not be used is replayed as such, never requested again."""
    reason = (row['result'] or {}).get('unusable')
    if reason:
        raise UnusableReply(reason, row['usage'], row['provider_id'], row['id'])
    return row['result']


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
            if category == 'coding' and not repair_id:
                approved_brain = approval['quote'].get('scene_brain')
                creative = (job['package'] or {}).get('creative', {})
                if approved_brain is None and creative.get('scene_brain'):
                    raise RuntimeError('ไม่พบสมองเขียนฉากในใบอนุมัติ')
                if approved_brain and approved_brain != requested_brain:
                    raise RuntimeError('สมองเขียนฉากต่างจากใบอนุมัติ ต้องขอราคาใหม่')
            old = c.execute('SELECT * FROM creative_calls WHERE job_id=%s AND call_key=%s', (self.job['id'], key)).fetchone()
            if old:
                if old['request_hash'] != digest(payload):
                    raise RuntimeError('Idempotency key changed request')
                if old['status'] in ('complete', 'reconciled') and old['result']:
                    return old
                if (old['status'] == 'reserved'
                        and local_classic_render(job, key, provider, model, category)
                        and local_classic_render(job, old['call_key'], old['provider'], old['model'], old['category'])):
                    # Reclaim inside the job lock. A competing caller sees started
                    # and cannot render concurrently or allocate another budget.
                    return c.execute("UPDATE creative_calls SET status='started',error=NULL,updated_at=now() WHERE id=%s AND status='reserved' RETURNING *", (old['id'],)).fetchone()
                if claim and local_composition(job, old['call_key'], old['provider'], old['model'], old['category']):
                    # This worker holds the job, so whoever started the composition has stopped or lost it.
                    return c.execute("UPDATE creative_calls SET status='started',error=NULL,updated_at=now() WHERE id=%s RETURNING *", (old['id'],)).fetchone()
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
            # The owner accepted a lost voice request as an extra cost, so the request that replaces it takes over its share.
            rows = c.execute("""SELECT category,sum(coalesce(actual_usd,reserved_usd)) AS cost FROM creative_calls c
                WHERE job_id=%s AND repair_id IS NOT DISTINCT FROM %s AND NOT (provider='elevenlabs'
                AND EXISTS(SELECT 1 FROM lemo_replaced_calls r WHERE r.call_id=c.id)) GROUP BY category""", (self.job['id'],repair_id)).fetchall()
            used = {r['category']: float(r['cost']) for r in rows}
            if sum(used.values()) + cap > float(approval['max_usd']) + 1e-8 or used.get(category, 0) + cap > float(approval['allocations'].get(category, 0)) + 1e-8:
                raise RuntimeError('Approved job/category budget exhausted')
            return c.execute("INSERT INTO creative_calls(job_id,call_key,provider,model,category,request_hash,reserved_usd,status,repair_id,render_request) VALUES(%s,%s,%s,%s,%s,%s,%s,'started',%s,%s) RETURNING *",
                             (self.job['id'], key, provider, model, category, digest(payload), cap, repair_id, Jsonb(payload) if provider=='executor' else None)).fetchone()

    def execute(self, key, provider, model, category, payload, cap, call):
        row = self.reserve(key, provider, model, category, payload, cap)
        return self.run({**row, 'call_key': key, 'provider': provider, 'model': model, 'category': category, 'reserved_usd': cap}, call)

    def run(self, row, call):
        if row['status'] in ('complete', 'reconciled'):
            return settled_result(row)
        return self.settle(row, call)

    def settle(self, row, call):
        """Run a reserved call and record its outcome."""
        self.db.q("UPDATE creative_calls SET status='started',updated_at=now() WHERE id=%s AND status IN ('reserved','uncertain')", (row['id'],))
        try:
            result = call(row['id'])
            # Result contains durable artifact keys, never temporary signed URLs.
            usage = result.get('usage', {})
            actual = usage.get('verified_usd')
            if actual is not None and (not math.isfinite(actual) or actual < 0):
                raise ValueError('Invalid reconciled cost')
            self.db.q("UPDATE creative_calls SET status='complete',result=%s,usage=%s,actual_usd=%s,provider_id=coalesce(%s,provider_id),updated_at=now() WHERE id=%s",
                      (Jsonb(result), Jsonb(usage), actual, result.get('provider_id'), row['id']))
            if actual is not None and actual > float(row['reserved_usd']) + 1e-8:
                self.db.event(self.job['id'], 'Provider actual cost exceeded reservation; further spending blocked by ledger', {'category': row['category']}, 'error')
                raise RuntimeError('Actual provider cost exceeded reserved cap')
            return result
        except RefusedCall as error:
            # As for a refused Parallax request: a zero-cost receipt stays and the key is free again.
            self.db.q("""UPDATE creative_calls SET call_key=call_key||':refused:'||id::text,status='reconciled',actual_usd=0,
                         error=%s,updated_at=now() WHERE id=%s AND status='started'""", (str(error)[:500], row['id']))
            raise
        except UnusableReply as error:
            # The outcome is known, so nothing is left to check. Its cost still counts against the approval.
            error.call_id = row['id']
            self.db.q("""UPDATE creative_calls SET status='complete',result=%s,usage=%s,error=%s,provider_id=coalesce(%s,provider_id),
                         updated_at=now() WHERE id=%s""", (Jsonb({'unusable': str(error)}), Jsonb(error.usage), type(error).__name__, error.receipt, row['id']))
            raise
        except Exception as error:
            # Local Classic rendering has no external generation request to
            # reconcile. Preserve its reservation and allow the same work to
            # resume; paid provider/executor outcomes remain uncertain.
            retryable_local = local_classic_render(self.job, row['call_key'], row['provider'], row['model'], row['category'])
            self.db.q("UPDATE creative_calls SET status=%s,error=%s,updated_at=now() WHERE id=%s AND status='started'", ('reserved' if retryable_local else 'uncertain', type(error).__name__, row['id']))
            raise


def cache_key(category, model, payload):
    return digest({'contract': 1, 'category': category, 'model': model, 'payload': payload})


def never_sent(ctx, key):
    """Before a claim and its reservation were stored together, a cancel between the two left claims that no request ever followed."""
    return ctx.db.one("""SELECT 1 FROM creative_cache k WHERE cache_key=%s AND created_at<now()-interval '10 minutes'
                         AND NOT EXISTS(SELECT 1 FROM creative_calls c WHERE c.job_id::text=k.result->>'owner' AND c.call_key=k.cache_key)""", (key,))


def inspect_cache(ctx, category, model, payload):
    key = cache_key(category, model, payload)
    hit = ctx.db.one('SELECT result FROM creative_cache WHERE cache_key=%s AND category=%s', (key, category))
    if not hit:
        # An unusable answer keeps its ledger row but gives up the shared claim.
        own = ctx.db.one('SELECT * FROM creative_calls WHERE job_id=%s AND call_key=%s AND request_hash=%s', (ctx.job['id'], key, digest(payload)))
        if own and own['result']:
            return settled_result(own), own
        return None, None
    saved = hit['result']
    if saved.get('complete'):
        return saved['value'], None
    call = ctx.db.one('SELECT * FROM creative_calls WHERE job_id=%s AND call_key=%s AND category=%s AND request_hash=%s',
                      (saved.get('owner'), key, category, digest(payload)))
    if call and call['status'] in ('complete','reconciled') and call['result']:
        return settled_result(call), call
    if not call:
        if never_sent(ctx, key):
            return None, None
        raise AmbiguousCall('พบการจองเดิม แต่ยังไม่มีหลักฐานผลคำขอ ' + key)
    return None, call


def cached_call(ctx, category, model, payload, cap, generate):
    key = cache_key(category, model, payload)
    provider = payload.get('scene_brain', {}).get('provider', 'openai') if category == 'coding' else ('executor' if category == 'compute' else 'elevenlabs')
    ledger = Ledger(ctx)
    # Global claim prevents concurrent jobs charging for identical assets. It is stored in one transaction with its
    # reservation: a claim that has no ledger row would block this request in every job, and nothing could release it.
    with ctx.db.lock, ctx.db.conn.transaction():
        c = ctx.db.conn
        hit = c.execute('SELECT * FROM creative_cache WHERE cache_key=%s FOR UPDATE', (key,)).fetchone()
        if hit and hit['result'].get('complete'):
            result = hit['result']['value']
            if all(ctx.store.exists(k) for k in result.get('asset_keys', [])):
                return {**result, 'cache_hit': True, 'cache_key': key}
            raise RuntimeError('Cached artifact missing; restore it before requesting paid regeneration')
        if hit and hit['result'].get('owner') != str(ctx.job['id']):
            if not never_sent(ctx, key):
                raise AmbiguousCall('Matching paid asset is already in progress in another job')
            c.execute('UPDATE creative_cache SET result=%s,created_at=now() WHERE cache_key=%s', (Jsonb({'owner': str(ctx.job['id'])}), key))
        if not hit:
            inserted = c.execute('INSERT INTO creative_cache(cache_key,category,result) VALUES(%s,%s,%s) ON CONFLICT DO NOTHING RETURNING cache_key',
                                 (key, category, Jsonb({'owner': str(ctx.job['id'])}))).fetchone()
            if not inserted:
                raise AmbiguousCall('Matching asset claim won by another job; retry after it finishes')
        row = ledger.reserve(key, provider, model, category, payload, cap)
    result = publish(ctx, key, ctx.job['id'], lambda: ledger.run(row, generate))
    return {**result, 'cache_hit': False, 'cache_key': key}


def publish(ctx, key, owner, run):
    """Turn a claim into the shared asset, or drop it when its request will never produce one."""
    try:
        result = run()
    except (RefusedCall, UnusableReply):
        ctx.db.q("DELETE FROM creative_cache WHERE cache_key=%s AND result->>'owner'=%s", (key, str(owner)))
        raise
    ctx.db.q('UPDATE creative_cache SET result=%s WHERE cache_key=%s', (Jsonb({'complete': True, 'value': result}), key))
    return result


def resume_call(ctx, call, generate):
    """Read the answer of a request the provider already accepted and stores. Never sends a new request."""
    return publish(ctx, call['call_key'], call['job_id'], lambda: Ledger(ctx).settle(call, generate))
