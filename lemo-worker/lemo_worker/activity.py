from motion_worker.db import ClaimLost


def record_activity(ctx, phase, seg=None, call_id=None):
    """Publish this claim's current step without replacing another attempt's state."""
    previous = ctx.r.get('LEMO_ACTIVITY')
    if not previous or not previous.get('claimed_at'):
        return
    activity = {key: previous[key] for key in ('attempt', 'claimed_at', 'approval_id') if key in previous}
    activity['phase'] = phase
    if seg is not None:
        activity['seg'] = seg
    if call_id is not None:
        activity['call_id'] = str(call_id)
    if activity == previous:
        return
    ctx.db.save_stage(ctx.job, 'LEMO_ACTIVITY', activity)
