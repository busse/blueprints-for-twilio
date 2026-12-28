#!/usr/bin/env bash
# Runs a command with the running local Supabase stack's URL and keys in
# the environment. Values already set in the environment win, so CI or a
# shell can point the command elsewhere.
#
# By default it reads the working stack (supabase/config.toml), the one a
# person tests with. With SUPABASE_STACK=test it reads the test stack
# (supabase/test-stack), which only the automated stack suites use.
#
# When the working database runs without Docker (make db-start-direct), its
# URL and keys come from that stack instead of the Supabase CLI.
#
#   scripts/stack-env.sh npx tsx scripts/seed.ts
#   SUPABASE_STACK=test scripts/stack-env.sh npx vitest run test/stack/routes.test.ts
set -euo pipefail
script_directory="$(cd "$(dirname "$0")" && pwd)"
repository_root="$(cd "$script_directory/.." && pwd)"

case "${SUPABASE_STACK:-working}" in
  working) stack_arguments=(--workdir "$repository_root") stack_start="supabase start" ;;
  test) stack_arguments=(--workdir "$repository_root/supabase/test-stack") stack_start="npm run test-db:start" ;;
  *)
    echo "error: SUPABASE_STACK must be working or test" >&2
    exit 1
    ;;
esac

direct_status="${DIRECT_STACK_FOLDER:-$repository_root/.direct-stack}/status.env"
if [ "${SUPABASE_STACK:-working}" = working ] && [ -f "$direct_status" ] \
  && npx tsx "$script_directory/direct-stack/stack.ts" status >/dev/null; then
  status="$(cat "$direct_status")"
elif ! command -v supabase >/dev/null; then
  echo "error: the Supabase CLI is not installed (https://supabase.com/docs/guides/cli)" >&2
  exit 1
else
  status="$(supabase status "${stack_arguments[@]}" -o env 2>/dev/null)" || {
    echo "error: the local stack is not running. Run '$stack_start' first." >&2
    exit 1
  }
fi

read_status_value() {
  echo "$status" | sed -n "s/^$1=\"\{0,1\}\([^\"]*\)\"\{0,1\}\$/\1/p" | head -1
}

export SUPABASE_URL="${SUPABASE_URL:-$(read_status_value API_URL)}"
export SUPABASE_ANON_KEY="${SUPABASE_ANON_KEY:-$(read_status_value ANON_KEY)}"
export SUPABASE_SERVICE_ROLE_KEY="${SUPABASE_SERVICE_ROLE_KEY:-$(read_status_value SERVICE_ROLE_KEY)}"

if [ -z "$SUPABASE_ANON_KEY" ] || [ -z "$SUPABASE_SERVICE_ROLE_KEY" ]; then
  echo "error: could not read keys from 'supabase status -o env'" >&2
  exit 1
fi

exec "$@"
