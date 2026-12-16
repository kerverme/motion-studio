"""The Lemo worker loop keeps polling through database outages.

Production 2026-12-12: Postgres restarted and the next claim raised
psycopg ConnectionTimeout, which ended the process (Railway restarts it at most
three times). A failed claim changes nothing, so the loop logs and polls again.
"""
import io, sys, unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / 'worker'), str(ROOT / 'lemo-worker')]
import psycopg
from lemo_worker import main


class MainLoopTests(unittest.TestCase):
    def setUp(self):
        main.STOP.clear()
        self.addCleanup(main.STOP.clear)

    def run_loop(self, claims, db_factory=None):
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
             patch.object(main.STOP, 'wait') as wait, patch.object(main, 'run_claimed_job') as run, \
             patch.dict(main.os.environ, {'PARALLAX_ENABLED': 'false'}), redirect_stdout(out):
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


if __name__ == '__main__':
    unittest.main()
