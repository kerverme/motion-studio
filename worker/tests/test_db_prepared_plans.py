"""A long-lived worker connection must survive an additive migration.

psycopg prepares a statement after it has run five times. With server-side
preparation, `RETURNING *` from DB.claim then fails with "cached plan must not
change result type" after the API adds a column to jobs, until the worker
restarts (production, after migration 042). Run with CLASSIC_TEST_DATABASE_URL
pointed at a local database whose name ends in _test; only a TEMP table is used.
"""
import os, unittest
from motion_worker import config
from motion_worker.db import DB

URL = os.environ.get('CLASSIC_TEST_DATABASE_URL')


@unittest.skipUnless(URL, 'isolated PostgreSQL test database required')
class PreparedPlanTests(unittest.TestCase):
    def setUp(self):
        self.previous = config.DATABASE_URL
        config.DATABASE_URL = URL
        self.db = DB()
        self.assertTrue(self.db.one('SELECT current_database() AS n')['n'].endswith('_test'))
        # Session-local queue shaped like the columns DB.claim touches; it shadows public.jobs.
        self.db.q("""CREATE TEMP TABLE jobs (id serial PRIMARY KEY, kind text NOT NULL, status text NOT NULL,
            locked_by text, locked_until timestamptz, attempts int NOT NULL DEFAULT 0, error text,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(), updated_at timestamptz)""")
        self.db.q("INSERT INTO jobs(kind,status) SELECT 'episode','NEW' FROM generate_series(1,8)")

    def tearDown(self):
        self.db.conn.close()
        config.DATABASE_URL = self.previous

    def claim_six_then_migrate(self):
        for _ in range(6):
            self.assertIsNotNone(self.db.claim('fixture-worker'))
        self.db.q('ALTER TABLE jobs ADD COLUMN migration_fixture text')
        return self.db.claim('fixture-worker')

    def test_worker_connections_do_not_use_server_side_prepared_statements(self):
        self.assertIsNone(self.db.conn.prepare_threshold)

    def test_claim_after_added_column_returns_the_new_shape(self):
        job = self.claim_six_then_migrate()
        self.assertIsNotNone(job)
        self.assertIn('migration_fixture', job)
        self.assertEqual(job['attempts'], 1)

    def test_fixture_reproduces_the_production_failure_with_preparation(self):
        import psycopg
        self.db.conn.prepare_threshold = 5  # psycopg's default, as before the fix
        with self.assertRaises(psycopg.errors.FeatureNotSupported):
            self.claim_six_then_migrate()


if __name__ == '__main__':
    unittest.main()
