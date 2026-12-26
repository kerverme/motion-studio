#!/usr/bin/env bash
# Runs a test command and fails if it skipped a test. A database or browser suite skips itself when its variable
# is not set, so a renamed variable would switch the suite off while CI stays green.
#   scripts/ci/no-skips.sh [--except 'reason of a skip that is expected']... command [argument...]
set -euo pipefail
expected=()
while [ "${1:-}" = --except ]; do expected+=(-e "$2"); shift 2; done
[ $# -gt 0 ] || { echo "usage: $0 [--except reason]... command..." >&2; exit 2; }
log=$(mktemp); trap 'rm -f "$log"' EXIT
"$@" 2>&1 | tee "$log"
# node:test marks the line of a skipped test with "# SKIP", pytest -rs lists "SKIPPED [1] file:line: reason".
skipped=$(grep -E '# SKIP|^SKIPPED \[' "$log" || true)
if [ ${#expected[@]} -gt 0 ]; then skipped=$(grep -vF "${expected[@]}" <<<"$skipped" || true); fi
[ -z "$skipped" ] || { echo "::error::Tests were skipped here that have to run: $(head -n 5 <<<"$skipped" | tr '\n' ';')" >&2; exit 1; }
