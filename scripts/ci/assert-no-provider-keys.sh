#!/usr/bin/env bash
# CI must never be able to spend money. Tests talk to local fakes only, so a
# credential in the environment is a configuration error: stop before a single
# test runs. The names are read from the code, so a provider that is added later
# is covered too; the ones listed here are the known ones and those that
# libraries read by themselves. This sees what the whole job is given. A key is
# usually handed to one step, so the workflow itself must not mention one either.
set -euo pipefail
cd "$(dirname "$0")/../.."
names=$({
  printf '%s\n' OPENAI_API_KEY ANTHROPIC_API_KEY GEMINI_API_KEY GOOGLE_API_KEY ELEVENLABS_API_KEY FAL_KEY \
    FIRECRAWL_API_KEY BUFFER_API_KEY NOTION_TOKEN LEMO_EXECUTOR_TOKEN RAILWAY_TOKEN DATABASE_URL \
    AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN GOOGLE_APPLICATION_CREDENTIALS
  git grep -hoE '\b[A-Z][A-Z0-9_]*(_KEY|_KEY_ID|_TOKEN|_SECRET|_PASSWORD|_WEBHOOK_URL|DATABASE_URL)\b' -- \
    api/src worker/motion_worker lemo-worker trend-worker/src ':!api/src/*.test.ts' ':!lemo-worker/tests'
} | sort -u)
found=()
for k in $names; do
  if [ -n "${!k:-}" ]; then found+=("$k"); fi
done
if [ ${#found[@]} -gt 0 ]; then
  echo "::error::Refusing to run tests with real credentials present: ${found[*]}" >&2
  exit 1
fi
steps=$(grep -v '^ *#' .github/workflows/ci.yml)
handed=$(grep -oE '\bsecrets\b|\b[A-Z][A-Z0-9_]*\b' <<<"$steps" | sort -u | grep -xF -e secrets -f <(echo "$names") || true)
if [ -n "$handed" ]; then
  echo "::error::.github/workflows/ci.yml hands a credential to a step:" $handed >&2
  exit 1
fi
echo "None of the $(wc -w <<<"$names") credentials and database addresses that the code reads is set."
