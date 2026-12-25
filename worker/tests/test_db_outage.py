"""A database that goes away must neither stop a worker nor lose an answer that was paid for.

Production 2026-12-23: PostgreSQL was away for 6 seconds, but both queues stood still for 4.5 minutes, because every
attempt to connect waited 260 seconds for the two addresses of the container that had been replaced.
"""
import io, os, socket, threading, time, unittest
from contextlib import redirect_stdout
from types import SimpleNamespace
from unittest.mock import Mock, patch

import psycopg
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.pq import TransactionStatus
from motion_worker import artcheck, config, db as database
from motion_worker.creative_ledger import Ledger

URL = os.environ.get('CLASSIC_TEST_DATABASE_URL')


def connection(*answers, status=TransactionStatus.IDLE):
    return Mock(info=SimpleNamespace(transaction_status=status), execute=Mock(side_effect=answers))


class ConnectTests(unittest.TestCase):
    def test_an_address_that_never_answers_is_given_up_soon(self):
        silent = self.enterContext(socket.create_server(('127.0.0.1', 0)))
        ended = threading.Event()

        def attempt():
            with self.assertRaises(psycopg.OperationalError):
                database.connect()
            ended.set()
        with patch.object(config, 'DATABASE_URL', f'postgresql://nobody@127.0.0.1:{silent.getsockname()[1]}/none_test'), \
             patch.object(database, 'CONNECT_SECONDS', 2, create=True):
            threading.Thread(target=attempt, daemon=True).start()
            self.assertTrue(ended.wait(8), 'still waiting for a server that never answers')
        self.assertLessEqual(database.CONNECT_SECONDS, 10)


class WaitTests(unittest.TestCase):
    def query(self, *connects, sql='SELECT 1'):
        self.log = io.StringIO()
        with patch.object(database.psycopg, 'connect', side_effect=connects) as self.connects, \
             patch.object(database.time, 'sleep') as self.sleep, redirect_stdout(self.log):
            return database.DB().q(sql)

    def test_a_query_waits_until_the_database_is_back(self):
        lost = connection(psycopg.OperationalError('terminating connection due to administrator command'))
        back = connection(Mock(fetchall=lambda: [{'n': 1}]))
        away = [psycopg.OperationalError('connection refused'), psycopg.errors.ConnectionTimeout('connection timeout expired'),
                psycopg.OperationalError('the database system is starting up')]
        self.assertEqual(self.query(lost, *away, back), [{'n': 1}])
        self.assertEqual(self.connects.call_count, 5)
        self.assertEqual(self.log.getvalue().count('database is away'), 1)
        self.assertIn('database is back', self.log.getvalue())

    def test_waiting_has_an_end(self):
        lost = connection(psycopg.OperationalError('server closed the connection unexpectedly'))
        with patch.object(database, 'WAIT_SECONDS', 0, create=True), self.assertRaisesRegex(psycopg.OperationalError, 'no such host'):
            self.query(lost, psycopg.OperationalError('no such host'), connection(Mock()))
        self.assertEqual(self.connects.call_count, 2)

    def test_a_transaction_never_goes_on_with_another_connection(self):
        lost = connection(psycopg.OperationalError('the connection is closed'), status=TransactionStatus.INTRANS)
        with self.assertRaisesRegex(psycopg.OperationalError, 'the connection is closed'):
            self.query(lost, connection(Mock()))
        self.assertEqual(self.connects.call_count, 1)

    def test_art_checks_go_on_after_a_first_connection_that_failed(self):
        polls = []
        db = Mock(one=Mock(side_effect=lambda sql: polls.append(sql)))
        with patch.object(database, 'DB', side_effect=[psycopg.OperationalError('connection refused'), db]), \
             patch.object(artcheck.time, 'sleep'), redirect_stdout(io.StringIO()):
            artcheck.poll_loop(lambda: len(polls) == 2)
        self.assertEqual(len(polls), 2)


class Gate:
    """The test database behind a door. Closed, it ends every connection and takes no new one."""

    def __init__(self, url):
        target = conninfo_to_dict(url)
        self.target, self.port, self.sockets = (target.get('host', '127.0.0.1'), int(target.get('port', 5432))), 0, []
        self.open()
        self.url = make_conninfo(url, host='127.0.0.1', port=self.port)

    def open(self):
        self.listener = socket.create_server(('127.0.0.1', self.port))
        self.port = self.listener.getsockname()[1]
        threading.Thread(target=self.accept, args=(self.listener,), daemon=True).start()

    def accept(self, listener):
        while True:
            try:
                near = listener.accept()[0]
            except OSError:
                return
            far = socket.create_connection(self.target)
            self.sockets += [near, far]
            for one, other in ((near, far), (far, near)):
                threading.Thread(target=self.copy, args=(one, other), daemon=True).start()

    @staticmethod
    def copy(source, target):
        try:
            while data := source.recv(65536):
                target.sendall(data)
            target.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def close(self):
        for one in (self.listener, *self.sockets):
            try:
                one.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            one.close()
        self.sockets = []


@unittest.skipUnless(URL, 'isolated PostgreSQL test database required')
class PaidAnswerTests(unittest.TestCase):
    def test_an_answer_that_arrives_while_the_database_is_away_is_saved(self):
        import test_classic_compute_retry as fixture
        fixture.ClassicComputeRetryTests.setUpClass()
        case = fixture.ClassicComputeRetryTests()
        case.setUp()
        self.addCleanup(case.tearDown)
        gate = Gate(URL)
        self.addCleanup(gate.close)
        asked = []

        def provider(_):
            asked.append(time.monotonic())
            gate.close()
            threading.Timer(3, gate.open).start()
            return {'audio_key': 'paid-answer', 'usage': {}}
        with patch.object(config, 'DATABASE_URL', gate.url), redirect_stdout(io.StringIO()):
            ctx = SimpleNamespace(db=database.DB(), job=case.job)
            self.addCleanup(lambda: ctx.db.conn.close())
            result = Ledger(ctx).execute('voice-1', 'elevenlabs', 'eleven_v4', 'narration', {'text': 'fixture'}, .1, provider)
        self.assertEqual(result['audio_key'], 'paid-answer')
        saved = case.db.one('SELECT status,result FROM creative_calls WHERE job_id=%s', (case.job['id'],))
        self.assertEqual((saved['status'], saved['result']['audio_key']), ('complete', 'paid-answer'))
        self.assertEqual(len(asked), 1)


if __name__ == '__main__':
    unittest.main()
