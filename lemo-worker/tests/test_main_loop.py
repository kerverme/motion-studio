"""The Lemo worker loop keeps polling through database outages.

Production 2026-12-12 and 2026-12-23: Postgres restarted and the next claim raised
psycopg ConnectionTimeout, which ended the process (Railway restarts it at most
three times). A failed claim changes nothing, so the loop logs and polls again.
A job the outage stopped is tried again: its stages and paid answers are saved.
"""
import io, sys, unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / 'worker'), str(ROOT / 'lemo-worker')]
import psycopg
from lemo_worker import main


class MainLoopTests(unittest.TestCase):
    def setUp(self):
        main.STOP.clear()
        self.addCleanup(main.STOP.clear)

    def run_loop(self, claims, db_factory=None, run_error=None):
        def claim(db, worker):
            outcome = claims.pop(0)
            if not claims:
                main.STOP.set()
            if isinstance(outcome, BaseException):
                raise outcome
            return outcome
        out = io.StringIO()
        with patch.object(main, 'enabled', return_value=True), \
             patch.object(main, 'serve_health'), patch.object(main.signal, 'signal'), \
             patch.object(main, 'DB', db_factory or Mock()), patch.object(main, 'get_storage'), \
             patch.object(main, 'claim_job', side_effect=claim) as claim_job, \
             patch.object(main.STOP, 'wait') as wait, patch.object(main, 'run_claimed_job', side_effect=run_error) as run, \
             patch.dict(main.os.environ, {'PARALLAX_ENABLED': 'false'}), redirect_stdout(out), redirect_stderr(out):
            main.main()
        return claim_job, wait, run, out.getvalue()

    def test_connection_timeout_during_claim_is_logged_and_polling_continues(self):
        claim_job, wait, run, log = self.run_loop([psycopg.errors.ConnectionTimeout('connection timeout expired'), None])
        self.assertEqual(claim_job.call_count, 2)
        wait.assert_any_call(10)
        run.assert_not_called()
        self.assertIn('Lemo claim error ConnectionTimeout', log)

    def test_failed_first_connection_is_retried_on_the_next_poll(self):
        db = Mock(side_effect=[psycopg.OperationalError('could not translate host name'), Mock()])
        claim_job, wait, run, log = self.run_loop([None], db_factory=db)
        self.assertEqual(db.call_count, 2)
        self.assertEqual(claim_job.call_count, 1)
        self.assertIn('Lemo claim error OperationalError', log)

    def test_a_failure_that_cannot_be_saved_does_not_end_the_worker(self):
        job = {'id': 'job', 'attempts': 1, 'max_attempts': 3}
        claim_job, wait, run, log = self.run_loop([job, None], run_error=psycopg.OperationalError('connection refused'))
        self.assertEqual(claim_job.call_count, 2)
        self.assertIn('connection refused', log)

    def stopped_by_the_database(self, attempts):
        db = Mock()
        with patch.object(main, 'run', side_effect=psycopg.OperationalError('the connection is closed')), patch.object(main.pipeline, 'Ctx'):
            main.run_claimed_job(db, Mock(), {'id': 'job', 'attempts': attempts, 'max_attempts': 3})
        job, message, final = db.fail.call_args.args
        self.assertIn('ฐานข้อมูลขัดข้อง', message)
        return final

    def test_a_job_the_database_stopped_is_tried_again_until_its_attempts_are_used(self):
        self.assertFalse(self.stopped_by_the_database(1))
        self.assertTrue(self.stopped_by_the_database(3))

    def test_a_parallax_clip_the_database_stopped_does_not_count_as_failed(self):
        from lemo_worker.parallax import production
        job = {'id': 'job', 'episode_id': 'episode', 'kind': 'lemo_director', 'stage_results': {'LEMO_ACTIVITY': {'claimed_at': 'now'}}}
        db = Mock(one=Mock(side_effect=[psycopg.OperationalError('the connection is closed'), None, {'stage': 'painting'}]))
        with self.assertRaises(psycopg.OperationalError):
            production.run(SimpleNamespace(db=db, job=job, r=job['stage_results']))
        self.assertEqual(db.one.call_count, 1)
        db.q.assert_not_called()


if __name__ == '__main__':
    unittest.main()
