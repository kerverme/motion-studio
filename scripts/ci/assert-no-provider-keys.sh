#!/usr/bin/env bash
# CI must never be able to spend money. Tests talk to local fakes only, so any
# paid-provider credential in the environment is a configuration error: stop
# before a single test runs. Add new provider variables here when they appear.
set -euo pipefail
keys=(
  OPENAI_API_KEY ANTHROPIC_API_KEY GEMINI_API_KEY ELEVENLABS_API_KEY FAL_KEY
  FIRECRAWL_API_KEY BUFFER_API_KEY NOTION_TOKEN LEMO_EXECUTOR_TOKEN
  R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY AWS_SECRET_ACCESS_KEY DATABASE_URL
)
found=()
for k in "${keys[@]}"; do
  if [ -n "${!k:-}" ]; then found+=("$k"); fi
done
if [ ${#found[@]} -gt 0 ]; then
  echo "::error::Refusing to run tests with real credentials present: ${found[*]}" >&2
  exit 1
fi
echo "No provider credentials or production DATABASE_URL in the environment."
