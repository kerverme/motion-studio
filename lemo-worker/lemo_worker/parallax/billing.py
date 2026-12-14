"""Authorize each POST against a signed-off work list and the Studio creative ledger."""
import os
from psycopg.types.json import Jsonb
from motion_worker.creative_ledger import Ledger, AmbiguousCall, digest
from motion_worker.db import ClaimLost
from .images import ImageProviderError


def live(ctx):
    claim = ctx.r['LEMO_ACTIVITY']['claimed_at']
    row = ctx.db.one("""SELECT 1 FROM jobs WHERE id=%s AND kind='lemo_director'
          AND status='RUNNING' AND locked_by IS NOT NULL AND locked_until>now() AND removed_at IS NULL
          AND stage_results#>>'{LEMO_ACTIVITY,claimed_at}'=%s""", (ctx.job['id'], claim))
    if not row:
        raise ClaimLost()
    if os.getenv('PARALLAX_ENABLED') != 'true' or os.getenv('PARALLAX_PRODUCTION') != 'true':
        raise RuntimeError('Parallax paused')


def paid(ctx, key, provider, model, category, payload, units, call):
    live(ctx)
    unit = ctx.pkg['production']['plan'].get(key)
    if not unit or (provider, model, category, units) != tuple(unit[k] for k in ('provider','model','category','units')):
        raise ValueError('Work outside the approved plan')
    token = unit['key']
    request = {'contract':1,'key':token,'input':payload}
    if unit.get('reuse'):
        # Stored receipt, same draft only. If an artifact is missing, require repair, never silently pay again.
        old = ctx.db.one("""SELECT c.* FROM creative_calls c JOIN creative_approvals a ON a.job_id=c.job_id
            WHERE c.id=%s AND a.draft_id=%s AND c.call_key=%s AND c.status IN ('complete','reconciled')""",
            (unit['reuse'],ctx.pkg['creative']['draft_id'],token))
        if not old or old['request_hash'] != digest(request) or not old['result']:
            raise RuntimeError('Cached inputs changed')
        return old['result']
    if os.getenv('PARALLAX_PACKED_VERIFIED') != 'true' and ctx.pkg['production']['packed']:
        raise RuntimeError('Unverified batch')
    if ctx.db.one("""SELECT 1 FROM creative_calls WHERE job_id=%s AND status IN ('uncertain','started','reserved')
        AND call_key<>%s LIMIT 1""",(ctx.job['id'],token)):
        raise AmbiguousCall('Check previous charge')
    def run(reservation):
        try:
            result=call()
            # No provider may set verified_usd from an estimate.
            result.get('usage',{}).pop('verified_usd',None)
            return result
        except ImageProviderError as e:
            ctx.db.q("UPDATE creative_calls SET usage=%s,provider_id=%s WHERE id=%s",
                     (Jsonb(e.usage), e.usage.get('provider_id'),reservation))
            if not e.uncertain and not e.usage:
                # Local preflight or explicit refusal. Never a paid timeout. Keep the zero-output receipt.
                ctx.db.q("""UPDATE creative_calls SET call_key=call_key||':refused:'||id::text,
                    status='reconciled',actual_usd=0,error=%s,updated_at=now()
                    WHERE id=%s AND status='started'""",(e.code,reservation))
            raise
    return Ledger(ctx).execute(token,provider,model,category,request,unit['cap'],run)
