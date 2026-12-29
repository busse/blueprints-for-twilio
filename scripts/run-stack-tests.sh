#!/usr/bin/env bash
# Runs the suites that need a seeded local Supabase stack, in order, against
# the test stack (supabase/test-stack). The working database a person tests
# with is never touched.
#
# 0. Takes the test stack's run lock (scripts/test-stack-lock.sh), so a
#    second run started at the same time waits for this one instead of
#    resetting the database under it.
# 1. Starts the test stack if it's down (ports 54510-54519).
# 2. Resets it: `supabase db reset` applies every migration to an empty
#    database and writes the test database marker.
# 3. Seeds it with the full baseline, after the seed checks the marker.
# 4. Runs each suite. The suites check the marker too (test/stack/harness.ts),
#    so a suite pointed at any other database refuses to start.
#
# Isolation and routes read only and assert exact counts from the seed plan.
# Costs reads the seeded receipts first and records one agent receipt at
# its end. Operator results stores its own events and moves their received
# times to fixed days. Writes, agent, sms, voice, approvals, supervision,
# guidance, and reminders mutate and assert deltas. Guidance also puts the
# released ruling functions back for a moment, to check how a migration
# corrects old rulings. Reminders puts Harbor Ridge's settings back.
# Public database turns the switch on and off, and ends with a reset.
# Reset runs last, wipes and reseeds, and leaves the test stack at the
# fresh baseline.
#
#   npm run test:stack
set -euo pipefail
script_directory="$(cd "$(dirname "$0")" && pwd)"
repository_root="$(cd "$script_directory/.." && pwd)"
test_stack="$repository_root/supabase/test-stack"
export SUPABASE_STACK=test

if ! command -v supabase >/dev/null; then
  echo "error: the Supabase CLI is not installed (https://supabase.com/docs/guides/cli)" >&2
  exit 1
fi

# shellcheck source=scripts/test-stack-lock.sh
source "$script_directory/test-stack-lock.sh"
test_stack_project_id="$(sed -n 's/^project_id = "\(.*\)"$/\1/p' "$test_stack/supabase/config.toml")"
take_test_stack_lock "$test_stack_project_id"

if ! supabase status --workdir "$test_stack" >/dev/null 2>&1; then
  echo "Starting the test stack (supabase/test-stack, ports 54510-54519)."
  supabase start --workdir "$test_stack"
fi

echo "Resetting the test stack's database."
supabase db reset --workdir "$test_stack"

"$script_directory/stack-env.sh" npx tsx "$script_directory/seed.ts" --test-database

# Local git worktrees under .claude/ hold copies of these suites, so they
# are excluded to keep the filter to this checkout.
run_suite() {
  "$script_directory/stack-env.sh" npx vitest run --exclude '.claude/**' "$1"
}
run_suite test/stack/isolation.test.ts
run_suite test/stack/routes.test.ts
run_suite test/console/stack.test.ts
run_suite test/stack/costs.test.ts
run_suite test/stack/operator-results.test.ts
run_suite test/stack/writes.test.ts
run_suite test/stack/agent.test.ts
run_suite test/stack/sms.test.ts
run_suite test/channels/voice/stack.test.ts
run_suite test/stack/approvals.test.ts
run_suite test/stack/alternative-time.test.ts
run_suite test/stack/supervision.test.ts
run_suite test/stack/guidance.test.ts
run_suite test/stack/reminders.test.ts
run_suite test/stack/firm-records.test.ts
run_suite test/stack/public-database.test.ts
run_suite test/stack/reset.test.ts
