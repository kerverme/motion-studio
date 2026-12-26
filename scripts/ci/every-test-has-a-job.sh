#!/usr/bin/env bash
# A test that no job runs protects nothing, and nobody notices. Unit tests and Python tests are picked up by
# their folder. Every other test file has to be named in .github/workflows/ci.yml: add a step there, or name the
# file below with the reason.
set -euo pipefail
cd "$(dirname "$0")/../.."
workflow=.github/workflows/ci.yml
elsewhere=(
  api/tests/social-captions.browser.cjs    # started by api/src/social-captions.test.ts (CAPTION_TEST_BROWSER)
  api/tests/trend-search.browser.cjs       # started by api/src/trend-top-five.test.ts (TOP_FIVE_TEST_BROWSER)
  lemo-worker/tests/typography-browser.cjs # a tool: takes a film page made by hand, not part of a suite
  trend-worker/src/adapter.test.ts         # runs while the trend-worker image is built, with packages of its own
)
missing=()
while IFS= read -r file; do
  case "$file" in
    worker/tests/test_*.py|lemo-worker/tests/test_*.py) continue ;;
    # The suites that need a database skip themselves in the job that runs src/*.test.ts.
    api/src/*.test.ts) grep -q '_TEST_DATABASE_URL' "$file" || continue ;;
  esac
  for known in "${elsewhere[@]}"; do [ "$file" = "$known" ] && continue 2; done
  grep -v '^ *#' "$workflow" | grep -qF "$(basename "$file")" || missing+=("$file")
done < <(git ls-files | grep -E '(^|/)test_[^/]*\.py$|[._-](test|spec|browser|integration|smoke)\.[cm]?[jt]sx?$')
if [ ${#missing[@]} -gt 0 ]; then
  printf '::error file=%s::No job in %s runs this test. Add a step for it there, or name it with the reason in scripts/ci/every-test-has-a-job.sh.\n' \
    $(for file in "${missing[@]}"; do echo "$file" "$workflow"; done) >&2
  exit 1
fi
echo "Every test file is run by a job."
