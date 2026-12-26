import json, threading, time
import psycopg
from psycopg.pq import TransactionStatus
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from . import config

TERMINAL = ('READY_TO_POST', 'FAILED', 'CANCELLED')
# Seconds one database address gets to answer. psycopg's own limit is 130 for each address, and the addresses of a
# database container that was just replaced never answer: on 2026-12-23 the queues stood still for 4.5 minutes after
# a restart that took PostgreSQL itself 6 seconds.
CONNECT_SECONDS = 10
# How long a worker waits for a database that is away. An answer a provider was paid for exists only in memory until it is saved.
WAIT_SECONDS = 30 * 60


class ClaimLost(RuntimeError):
    """The Lemo worker no longer owns the attempt that produced this update."""


def lemo_claim_guard(job):
    claim = (job.get('stage_results') or {}).get('LEMO_ACTIVITY') or {}
    if job.get('kind') in ('lemo','lemo_director') and claim.get('claimed_at'):
        return " AND status<>'CANCELLED' AND locked_by IS NOT NULL AND locked_until>now() AND stage_results#>>'{LEMO_ACTIVITY,claimed_at}'=%s", (claim['claimed_at'],)
    return '', ()


def connect():
    # prepare_threshold=None: never use server-side prepared statements. These
    # long-lived autocommit connections run `SELECT *` / `RETURNING *` queries;
    # once psycopg has prepared one, an additive migration on that table makes
    # every later execution fail with "cached plan must not change result type"
    # until the process restarts (this stopped the queue after migration 042).
    return psycopg.connect(config.DATABASE_URL, row_factory=dict_row, autocommit=True,
                           prepare_threshold=None, connect_timeout=CONNECT_SECONDS)


def connect_when_ready():
    """A connection, as soon as the database gives one. Each attempt looks its address up again."""
    started = time.monotonic()
    said = None
    while True:
        try:
            conn = connect()
        except psycopg.OperationalError as error:
            waited = time.monotonic() - started
            if waited >= WAIT_SECONDS:
                raise
            if said is None or waited - said >= 60:
                print(f'database is away, waiting ({waited:.0f}s): {type(error).__name__}: {str(error)[:200]}', flush=True)
                said = waited
            time.sleep(2)
        else:
            if said is not None:
                print(f'database is back after {time.monotonic() - started:.0f}s', flush=True)
            return conn


class DB:
    def __init__(self):
        self.conn = connect_when_ready()
        self.lock = threading.RLock()

    def q(self, sql, args=None):
        with self.lock:
            # Another connection would neither see nor keep what an open transaction has done so far.
            in_transaction = self.conn.info.transaction_status == TransactionStatus.INTRANS
            try:
                cur = self.conn.execute(sql, args or ())
            except psycopg.OperationalError:
                if in_transaction:
                    raise
                self.conn = connect_when_ready()
                cur = self.conn.execute(sql, args or ())
            try:
                return cur.fetchall()
            except psycopg.ProgrammingError:
                return []

    def one(self, sql, args=None):
        rows = self.q(sql, args)
        return rows[0] if rows else None

    # ---------------------------------------------------------------- jobs
    def claim(self, worker):
        return self.one(
            """UPDATE jobs SET locked_by=%s, locked_until=now() + interval '10 minutes', attempts=attempts+1, error=NULL, updated_at=now()
               WHERE id = (SELECT id FROM jobs WHERE status NOT IN ('READY_TO_POST','FAILED','CANCELLED')
                           AND kind NOT IN ('lemo','lemo_director')
                           AND (locked_until IS NULL OR locked_until < now())
                           ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
               RETURNING *""", (worker,))

    def heartbeat(self, job_id, worker):
        self.q("UPDATE jobs SET locked_until=now() + interval '10 minutes' WHERE id=%s AND locked_by=%s", (job_id, worker))

    def status(self, job, status, stage=None, progress=None, message=None, data=None, level='info'):
        guard, owner = lemo_claim_guard(job)
        updated = self.q("""UPDATE jobs SET status=%s, stage=COALESCE(%s, stage), progress=COALESCE(%s, progress), updated_at=now(),
                  finished_at=CASE WHEN %s IN ('READY_TO_POST','FAILED') THEN now() ELSE finished_at END WHERE id=%s
                  AND status<>'CANCELLED'""" + guard + ' RETURNING id', (status, stage, progress, status, job['id']) + owner)
        if not updated:
            if guard:
                raise ClaimLost()
            from .text_video import JobCancelled
            raise JobCancelled('Production job was cancelled')
        if job.get('episode_id'):
            self.q('UPDATE episodes SET status=%s, updated_at=now() WHERE id=%s', (status, job['episode_id']))
        if message:
            self.event(job['id'], message, data, level, status)
        job['status'] = status

    def event(self, job_id, message, data=None, level='info', status=None):
        self.q('INSERT INTO job_events (job_id, status, level, message, data) VALUES (%s,%s,%s,%s,%s)',
               (job_id, status, level, message, Jsonb(data) if data is not None else None))

    def save_stage(self, job, stage, result):
        guard, owner = lemo_claim_guard(job)
        updated = self.q("UPDATE jobs SET stage_results = stage_results || %s::jsonb, updated_at=now() WHERE id=%s"
                         + guard + ' RETURNING id', (json.dumps({stage: result}), job['id']) + owner)
        if guard and not updated:
            raise ClaimLost()
        job['stage_results'][stage] = result

    def add_credits(self, job, credits):
        if credits:
            self.q('UPDATE jobs SET used_credits = used_credits + %s WHERE id=%s', (credits, job['id']))
            job['used_credits'] = float(job.get('used_credits') or 0) + float(credits)

    def asset(self, job, kind, key, nbytes=None, sha=None, meta=None):
        self.q("""INSERT INTO assets (job_id, episode_id, kind, storage_key, bytes, sha256, meta) VALUES (%s,%s,%s,%s,%s,%s,%s)
                  ON CONFLICT (job_id, storage_key) DO UPDATE SET bytes=EXCLUDED.bytes, sha256=EXCLUDED.sha256, meta=EXCLUDED.meta""",
               (job['id'], job.get('episode_id'), kind, key, nbytes, sha, Jsonb(meta) if meta is not None else None))

    def attempt_start(self, job, stage, worker):
        r = self.one('INSERT INTO render_attempts (job_id, stage, attempt, status, worker) VALUES (%s,%s,%s,%s,%s) RETURNING id',
                     (job['id'], stage, job['attempts'], 'running', worker))
        return r['id']

    def attempt_end(self, attempt_id, ok, error=None):
        self.q('UPDATE render_attempts SET status=%s, error=%s, finished_at=now() WHERE id=%s',
               ('succeeded' if ok else 'failed', error, attempt_id))

    def fail(self, job, error, final):
        guard, owner = lemo_claim_guard(job)
        if final:
            # A job that was cancelled meanwhile stays cancelled, but its last request may have been billed, so the reason is kept.
            updated = self.q("""UPDATE jobs SET error=%s, locked_by=NULL, locked_until=NULL, updated_at=now(),
                                  status=CASE status WHEN 'CANCELLED' THEN status ELSE 'FAILED' END,
                                  finished_at=CASE status WHEN 'CANCELLED' THEN finished_at ELSE now() END
                                WHERE id=%s""" + guard + ' RETURNING status', (error[:4000], job['id']) + owner)
            if not updated:
                return
            if updated[0]['status'] == 'CANCELLED':
                self.event(job['id'], 'job was cancelled; its last error: ' + error[:500], None, 'warn', 'CANCELLED')
                return
            if job.get('episode_id'):
                self.q("UPDATE episodes SET status='FAILED', updated_at=now() WHERE id=%s", (job['episode_id'],))
            self.event(job['id'], 'job failed: ' + error[:500], None, 'error', 'FAILED')
        else:
            backoff = 60 * job['attempts']
            updated = self.q("UPDATE jobs SET error=%s, locked_by=NULL, locked_until=now() + (%s || ' seconds')::interval, updated_at=now() WHERE id=%s"
                             + guard + ' RETURNING id', (error[:4000], str(backoff), job['id']) + owner)
            if guard and not updated:
                return
            self.event(job['id'], f'stage failed, retrying in {backoff}s: ' + error[:500], None, 'warn', job['status'])

    def release(self, job):
        guard, owner = lemo_claim_guard(job)
        self.q('UPDATE jobs SET locked_by=NULL, locked_until=NULL, error=NULL WHERE id=%s' + guard, (job['id'],) + owner)

    # ---------------------------------------------------------------- cache / episodes
    def cache_get(self, key):
        return self.one('SELECT * FROM audio_cache WHERE cache_key=%s', (key,))

    def cache_put(self, key, kind, storage_key, credits, meta):
        self.q("""INSERT INTO audio_cache (cache_key, kind, storage_key, credits, meta) VALUES (%s,%s,%s,%s,%s)
                  ON CONFLICT (cache_key) DO NOTHING""", (key, kind, storage_key, credits, Jsonb(meta)))

    def episode(self, episode_id):
        return self.one('SELECT * FROM episodes WHERE id=%s', (episode_id,))

    def assign_episode_number(self, episode_id):
        ep = self.episode(episode_id)
        if ep['number']:
            return ep['number']
        with self.lock:
            with self.conn.transaction():
                n = self.conn.execute("UPDATE counters SET value=value+1 WHERE name='episode_number' RETURNING value").fetchone()['value']
                self.conn.execute('UPDATE episodes SET number=%s WHERE id=%s AND number IS NULL', (n, episode_id))
        return self.episode(episode_id)['number']


class Heartbeat(threading.Thread):
    def __init__(self, db, job_id, worker):
        super().__init__(daemon=True)
        self.db, self.job_id, self.worker = db, job_id, worker
        self.stop = threading.Event()

    def run(self):
        while not self.stop.wait(60):
            try:
                self.db.heartbeat(self.job_id, self.worker)
            except Exception:
                pass
