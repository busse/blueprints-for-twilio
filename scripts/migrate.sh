#!/usr/bin/env bash
# Applies new migrations to the working database in place. Uses the direct
# stack when it's running (make db-start-direct), and the Supabase CLI
# otherwise.
set -euo pipefail
script_directory="$(cd "$(dirname "$0")" && pwd)"
cd "$script_directory/.."

if npx tsx scripts/direct-stack/stack.ts status >/dev/null 2>&1; then
  exec npx tsx scripts/direct-stack/stack.ts migrate
fi
exec supabase migration up --local --include-all
