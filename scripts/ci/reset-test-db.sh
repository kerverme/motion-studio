#!/usr/bin/env bash
# Recreate disposable PostgreSQL databases for the integration tests.
#   scripts/ci/reset-test-db.sh [--migrate] name_test [name_test ...]
# Only names ending in _test on the local CI server are accepted. --migrate
# applies api/migrations the way motion-api does at boot (some suites expect a
# migrated lemo_test; the others migrate an empty database themselves).
set -euo pipefail
host="${TEST_PGHOST:-127.0.0.1}" port="${TEST_PGPORT:-5432}" user="${TEST_PGUSER:-postgres}"
case "$host" in 127.0.0.1|localhost|::1) ;; *) echo "refusing non-local host $host" >&2; exit 1;; esac
migrate=0
if [ "${1:-}" = --migrate ]; then migrate=1; shift; fi
[ $# -gt 0 ] || { echo "usage: $0 [--migrate] name_test..." >&2; exit 1; }
here="$(cd "$(dirname "$0")" && pwd)"
for db in "$@"; do
  [[ "$db" =~ ^[a-z0-9_]+_test$ ]] || { echo "refusing database name $db" >&2; exit 1; }
  psql -h "$host" -p "$port" -U "$user" -v ON_ERROR_STOP=1 -qtA \
    -c "DROP DATABASE IF EXISTS $db WITH (FORCE)" -c "CREATE DATABASE $db"
  if [ $migrate = 1 ]; then node "$here/migrate-test-db.mjs" "postgresql://$user@$host:$port/$db"; fi
done
