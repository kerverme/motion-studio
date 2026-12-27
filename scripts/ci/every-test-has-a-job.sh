#!/usr/bin/env bash
# A test that no job runs protects nothing, and nobody notices. Unit tests and Python tests are picked up by
# their folder. Every other test file has to be named in .github/workflows/ci.yml: add a step there, or name the
# file below with the reason. A switch (a variable that turns on a suite or a part of one) has to be set there too.
set -euo pipefail
cd "$(dirname "$0")/../.."
workflow=.github/workflows/ci.yml
switch='\b[A-Z][A-Z0-9_]*(_TEST_DATABASE_URL|_TEST_BROWSER|_TEST_PYTHON|_FIXTURE_PYTHON|_FULL_TEST)\b'
elsewhere=(
  api/tests/social-captions.browser.cjs    # started by api/src/social-captions.test.ts (CAPTION_TEST_BROWSER)
  api/tests/trend-search.browser.cjs       # started by api/src/trend-top-five.test.ts (TOP_FIVE_TEST_BROWSER)
  lemo-worker/tests/typography-browser.cjs # a tool: takes a film page made by hand, not part of a suite
  trend-worker/src/adapter.test.ts         # runs while the trend-worker image is built, with packages of its own
)
tracked=$(git ls-files)
tests=$(grep -E '(^|/)test_[^/]*\.py$|[._-](test|spec|browser|integration|smoke)\.[cm]?[jt]sx?$' <<<"$tracked")
steps=$(grep -v '^ *#' "$workflow")
named=$(tr -s "[:space:]\"'" '\n' <<<"$steps" | sed 's|.*/||')
errors=()
for file in $tests; do
  case "$file" in
    worker/tests/*.py|lemo-worker/tests/*.py) continue ;;
    # The api job takes every unit test except the suites with a database of their own.
    api/src/*.test.ts) grep -q '_TEST_DATABASE_URL' "$file" || continue ;;
  esac
  for known in "${elsewhere[@]}"; do [ "$file" = "$known" ] && continue 2; done
  grep -qxF -- "$(basename "$file")" <<<"$named" ||
    errors+=("No job in $workflow runs $file. Add a step for it there, or name it with the reason in scripts/ci/every-test-has-a-job.sh.")
done
used=$(grep -hoE "$switch" $tests | sort -u)
set_here=$(grep -oE "$switch" <<<"$steps" | sort -u)
for name in $(comm -23 <(echo "$used") <(echo "$set_here")); do
  errors+=("A test waits for $name, but no job in $workflow sets it, so that part never runs.")
done
for name in $(comm -13 <(echo "$used") <(echo "$set_here")); do
  errors+=("$workflow sets $name, but no test reads it. If it was renamed, its suite is switched off now.")
done
if [ ${#errors[@]} -gt 0 ]; then printf '::error::%s\n' "${errors[@]}" >&2; exit 1; fi
echo "Every test file is run by a job, and every switch that a test reads is set."
