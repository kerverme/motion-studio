#!/usr/bin/env bash
# Runs a test command and fails if it left a test out: skipped, or marked as one that may fail (todo, xfail). A
# suite usually skips itself when its variable is not set, and CI would stay green without it. What this cannot
# see is a part inside a test that depends on a variable: every-test-has-a-job.sh compares those names.
#   scripts/ci/no-skips.sh [--except 'reason of a skip that is expected']... command [argument...]
set -euo pipefail
expected=()
while [ "${1:-}" = --except ]; do expected+=(-e "$2"); shift 2; done
[ $# -gt 0 ] || { echo "usage: $0 [--except reason]... command..." >&2; exit 2; }
log=$(mktemp); trap 'rm -f "$log"' EXIT
"$@" 2>&1 | tee "$log"
# node:test ends the line of such a test with "# SKIP" or "# TODO". pytest -rsx lists "SKIPPED [1] file:line: reason"
# and "XFAIL file::test - reason".
left_out=$(grep -E '# (SKIP|TODO)\b|^(SKIPPED \[|XFAIL )' "$log" || true)
if [ ${#expected[@]} -gt 0 ]; then left_out=$(grep -vF "${expected[@]}" <<<"$left_out" || true); fi
[ -z "$left_out" ] || { echo "::error::Tests were left out here that have to run: $(head -n 5 <<<"$left_out" | tr '\n' ';')" >&2; exit 1; }
