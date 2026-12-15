"""Independent regression of approval, reuse and recovery under renderer faults.

Uses an ephemeral PostgreSQL cluster on a private Unix socket, a local bucket
and mock callbacks. Never uses DATABASE_URL or an external provider.
PG_BIN must point to a local PostgreSQL installation. Run as a non-root user.
"""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from contextlib import contextmanager
from pathlib import Path
import os
import subprocess
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from psycopg.types.json import Jsonb

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / 'worker'), str(ROOT / 'lemo-worker')]
from motion_worker import config, hf_classic
from lemo_worker import hf_lemo
from lemo_worker.parallax import production
from motion_worker.creative_ledger import AmbiguousCall, Ledger, cached_call, LEMO_HYBRID_COMPOSE
from motion_worker.db import ClaimLost, DB
from motion_worker.storage import LocalStorage

FEATURES = {'classic': 'episode', 'lemo': 'lemo', 'parallax': 'lemo_director'}


@contextmanager
def database():
    pg = Path(os.environ['PG_BIN']).resolve()
    with tempfile.TemporaryDirectory(prefix='hfqa-') as root, patch.dict(
        os.environ, {'PATH': os.environ['PATH'], 'HOME': root}, clear=True
    ):
        def run(tool, *args):
            subprocess.run([str(pg / tool), *args], check=True, timeout=30, stdout=subprocess.DEVNULL)

        data = str(Path(root, 'pg'))
        run('initdb', '-D', data, '-U', 'qa', '-A', 'trust', '--no-locale', '-E', 'UTF8', '--no-sync')
        run('pg_ctl', '-D', data, '-l', str(Path(root, 'log')), '-o', f"-h '' -k '{root}'", '-w', 'start')
        try:
            with patch.object(config, 'DATABASE_URL', f"dbname=postgres user=qa host='{root}'"):
                db = DB()
                try:
                    for path in sorted((ROOT / 'api/migrations').glob('*.sql')):
                        db.conn.execute(path.read_text())
                        db.q('INSERT INTO schema_migrations(name) VALUES(%s)', (path.name,))
                    count = db.one('SELECT count(*) FROM schema_migrations')['count']
                    print(f'Applied {count} migrations to local test cluster', flush=True)
                    yield db, LocalStorage(str(Path(root, 'fixtures')))
                finally:
                    db.conn.close()
        finally:
            run('pg_ctl', '-D', data, '-m', 'fast', '-w', 'stop')


class Billing(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.db, cls.store = cls.enterClassContext(database())

    def context(self, feature, *, approve=True):
        plan = dict(renderer='hybrid', feature=feature, version='0.10.45', effect='focus', segments=['s01'])
        allocations = {'narration': .75, 'compute': .25}
        quote = {'hyperframes': plan, 'hf_cost': {'estimate_usd': .001, 'reason': ''},
                 'allocations': allocations}
        pkg = {'creative': {'engine': feature, 'settings': {'hf_mode': 'hybrid', 'hyperframes': plan},
                            'allocations': allocations, 'revision': 'v1',
                            'selection': {'plan': {'scenes': [{'seg': 's01'}]}}},
               'script': [{'id': 's01'}]}
        if feature == 'parallax':
            pkg['hyperframes'] = pkg['creative']['settings'].pop('hyperframes')
            pkg['production'] = {'quote': deepcopy(quote)}
            pkg['parallax'] = {'settings': {'fps': 30}, 'scenes': [{'id': 's01'}]}
        job = self.db.one("INSERT INTO jobs(kind,package) VALUES (%s,%s) RETURNING *",
                          (FEATURES[feature], Jsonb(pkg)))
        if approve:
            draft = self.db.one("INSERT INTO drafts(topic) VALUES('local fixture') RETURNING id")
            self.db.q("""INSERT INTO creative_approvals(draft_id,job_id,quote,revision,allocations,max_usd,unknown_ack)
                         VALUES (%s,%s,%s,'v1',%s,1,true)""", (
                draft['id'], job['id'], Jsonb(quote), Jsonb(allocations)))
        return SimpleNamespace(job=job, pkg=job['package'], db=self.db, store=self.store,
                               r=job['stage_results'])

    def calls(self, ctx):
        return self.db.q('SELECT * FROM creative_calls WHERE job_id=%s ORDER BY created_at', (ctx.job['id'],))

    def test_stale_or_disabled_plans_block_all_three_preflights(self):
        for feature, validate in [
            ('classic', hf_classic.plan_for),
            ('lemo', hf_lemo.approved_plan),
            ('parallax', lambda ctx: production._render_plan(ctx, (1080, 1920)))
        ]:
            with self.subTest(feature=feature):
                ctx = self.context(feature)
                flag = 'HF_' + feature.upper() + '_ENABLED'
                with self.assertRaises(ValueError):
                    validate(ctx)
                with patch.dict(os.environ, {flag: 'true'}):
                    plan = validate(ctx)
                    self.assertEqual(plan['feature'], feature)
                    if feature == 'lemo':
                        with patch.object(hf_lemo.subtitles, 'FONT', '/missing/fixture-font.ttf'):
                            with self.assertRaises((OSError, ValueError)):
                                validate(ctx)
                    edited = (ctx.pkg['hyperframes'] if feature == 'parallax'
                              else ctx.pkg['creative']['settings']['hyperframes'])
                    for key, value in [('effect','data'), ('segments',['s01', 's01']), ('version','next')]:
                        with patch.dict(edited, {key: value}):
                            with self.assertRaises(ValueError):
                                validate(ctx)
                    allocations = (ctx.pkg['production']['quote'] if feature == 'parallax'
                                   else ctx.pkg['creative'])['allocations']
                    for cap in (None, 0, .0015 if feature == 'lemo' else .0009):
                        with patch.dict(allocations, compute=cap), self.assertRaises(ValueError):
                            validate(ctx)
                    alternate = ctx.pkg['creative']['settings'] if feature == 'parallax' else ctx.pkg
                    with patch.dict(alternate, hyperframes={}), self.assertRaises(ValueError):
                        validate(ctx)
                    if feature != 'parallax':
                        with patch.dict(ctx.pkg['creative'], revision='stale'), self.assertRaises(ValueError):
                            validate(ctx)
                        with patch.dict(ctx.pkg['creative']['settings'], clear=True, hf_mode='hybrid'):
                            with self.assertRaises(ValueError):
                                validate(ctx)
                with self.assertRaises(ValueError):
                    validate(ctx)
                self.assertIsNone(validate(SimpleNamespace(pkg={}, job={})))
                self.assertFalse(self.calls(ctx))

    def test_approval_cap_and_cancel_precede_calls(self):
        for feature in FEATURES:
            with self.subTest(feature=feature):
                callback = Mock()
                unapproved = self.context(feature, approve=False)
                ctx = self.context(feature)
                fields = ('audio', 'elevenlabs', 'fixture', 'narration', {'clip': 'a'})
                with self.assertRaisesRegex(RuntimeError, 'approval'):
                    Ledger(unapproved).execute(*fields, .1, callback)
                with self.assertRaisesRegex(RuntimeError, 'budget'):
                    Ledger(ctx).execute(*fields, .76, callback)
                self.db.q("UPDATE jobs SET status='CANCELLED' WHERE id=%s", (ctx.job['id'],))
                with self.assertRaisesRegex(RuntimeError, 'cancelled'):
                    Ledger(ctx).execute(*fields, .1, callback)
                callback.assert_not_called()
                self.assertFalse(self.calls(unapproved) or self.calls(ctx))

    def test_browser_error_or_memory_pressure_after_audio(self):
        for feature in FEATURES:
            for error in (MemoryError('local OOM'), RuntimeError('browser closed')):
                with self.subTest(feature=feature, fault=str(error)):
                    ctx = self.context(feature)
                    key = f"fixtures/{ctx.job['id']}.wav"
                    self.store.put_bytes(key, b'local fixture')
                    callback = Mock(return_value={'asset_keys': [key]})
                    fields = ('narration', 'voice', {'key': key}, .1, callback)
                    receipt = cached_call(ctx, *fields)
                    self.db.save_stage(ctx.job, 'GENERATING_AUDIO', {'narration_key': key})
                    # Simulate failure between a committed provider result and the next stage.
                    self.db.fail(ctx.job, str(error), final=True)
                    reloaded = self.db.one("UPDATE jobs SET status='NEW' WHERE id=%s RETURNING *", (ctx.job['id'],))
                    self.assertEqual(reloaded['stage_results']['GENERATING_AUDIO']['narration_key'], key)
                    resumed = SimpleNamespace(db=DB(), job=reloaded, store=self.store)
                    try:
                        reused = cached_call(resumed, *fields)
                        self.assertTrue(reused['cache_hit'])
                        self.assertEqual(receipt['asset_keys'], reused['asset_keys'])
                        Path(self.store.root, key).unlink()
                        with self.assertRaisesRegex(RuntimeError, 'Cached artifact missing'):
                            cached_call(resumed, *fields)
                    finally:
                        resumed.db.conn.close()
                    callback.assert_called_once()
                    rows = self.calls(ctx)
                    self.assertEqual([(r['status'], r['actual_usd']) for r in rows], [('complete', None)])

    def test_parallel_readers_and_uncertain_provider(self):
        for feature in FEATURES:
            for fault in (TimeoutError('network timeout'), OSError('upload interrupted')):
                with self.subTest(feature=feature, fault=str(fault)):
                    ctx = self.context(feature)
                    callback = Mock(side_effect=fault)
                    fields = ('narration', 'voice', {'job': str(ctx.job['id'])}, .1, callback)
                    gate = threading.Barrier(2)

                    def attempt(_):
                        other = SimpleNamespace(job=ctx.job, db=DB(), store=self.store)
                        try:
                            gate.wait(timeout=10)
                            cached_call(other, *fields)
                        except AmbiguousCall:
                            return 'blocked'
                        except OSError:
                            return 'interrupted'
                        finally:
                            other.db.conn.close()

                    with ThreadPoolExecutor(max_workers=2) as pool:
                        self.assertCountEqual(pool.map(attempt, range(2)), ['interrupted', 'blocked'])
                    with self.assertRaises(AmbiguousCall):
                        cached_call(ctx, *fields)
                    callback.assert_called_once()
                    self.assertEqual([(r['status'], r['actual_usd']) for r in self.calls(ctx)], [('uncertain', None)])

    def test_lemo_old_lease_cannot_overwrite_new_lease_result(self):
        ctx = self.context('lemo')
        plan = ctx.pkg['creative']['settings']['hyperframes']
        fields = (LEMO_HYBRID_COMPOSE, 'infrastructure', 'ffmpeg', 'compute', {'hyperframes': plan}, .125)
        winner = Mock(return_value={'asset_keys': ['recovered.mp4']})

        def claim(worker):
            job = self.db.one('''UPDATE jobs SET status='RENDERING', locked_by=%s,
                locked_until=now()+interval '2 minutes',stage_results=%s WHERE id=%s RETURNING *''',
                              (worker, Jsonb({'LEMO_ACTIVITY': {'claimed_at': worker}}), ctx.job['id']))
            return SimpleNamespace(db=self.db, job=job, pkg=job['package'], r=job['stage_results'])

        def stale_callback(_):
            with self.assertRaises(AmbiguousCall):
                Ledger(first).execute(*fields, winner)
            current = claim('replacement')
            Ledger(current).execute(*fields, winner)
            Ledger(current).execute(*fields, winner)
            return {'asset_keys': ['superseded.mp4']}

        first = claim('old')
        with self.assertRaises(ClaimLost):
            Ledger(first).execute(*fields, stale_callback)
        winner.assert_called_once()
        rows = self.calls(ctx)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['status'], 'complete')
        self.assertEqual(rows[0]['result']['asset_keys'], ['recovered.mp4'])

    def test_stale_local_render_payload_cannot_reuse_approval(self):
        ctx = self.context('classic')
        plan = ctx.pkg['creative']['settings']['hyperframes']
        fields = ('classic-render-v1', 'infrastructure', 'classic', 'compute')
        callback = Mock(side_effect=[MemoryError('OOM'), {'asset_keys': ['scene.mp4']}])
        with self.assertRaises(MemoryError):
            Ledger(ctx).execute(*fields, plan, .25, callback)
        self.assertEqual(self.calls(ctx)[0]['status'], 'reserved')
        with self.assertRaisesRegex(RuntimeError, 'Idempotency'):
            Ledger(ctx).execute(*fields, {**plan, 'effect': 'data'}, .25, callback)
        for _ in range(2):
            Ledger(ctx).execute(*fields, plan, .25, callback)
        self.assertEqual(callback.call_count, 2)
        self.assertEqual(len(self.calls(ctx)), 1)
        self.assertEqual(self.calls(ctx)[0]['status'], 'complete')


if __name__ == '__main__':
    unittest.main(verbosity=2)
