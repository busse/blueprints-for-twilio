#!/usr/bin/env bash
# Runs the usage report (scripts/twilio/usage-report.ts). When the local
# Supabase stack is running, the report also reads its receipts, through
# stack-env.sh. Otherwise it runs without them, so a dry run or a report of
# the usage records alone works with no database.
#
#   scripts/usage-report.sh --from 2026-12-10 --to 2026-12-10 [--dry-run]
set -euo pipefail
script_directory="$(cd "$(dirname "$0")" && pwd)"
report="$script_directory/twilio/usage-report.ts"

if command -v supabase >/dev/null 2>&1 && supabase status -o env >/dev/null 2>&1; then
  exec "$script_directory/stack-env.sh" npx tsx "$report" "$@"
fi
echo "The local stack is not running, so the report leaves out the receipts." >&2
exec npx tsx "$report" "$@"
