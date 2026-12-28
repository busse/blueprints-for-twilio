#!/usr/bin/env bash
# Runs the clock-sensitive unit suites at several hours, days, and time
# zones, so a test that passes only at some hour of the day fails here
# instead of in someone's afternoon.
#
# A suite counts as clock-sensitive when it mentions the clock or a time
# zone (new Date, Date.now, timeZone, or the time and seed helpers), so a
# new suite joins without a list to keep up. Each run sets the process time
# zone with TZ and moves the process clock with test/any-hour/shifted-clock.mjs,
# which starts `new Date()` and `Date.now()` at a chosen instant and lets
# them run on from there. The stack suites aren't included, since the
# database reads its own clock, and neither are the Workers runtime suites,
# since workerd keeps its own clock.
#
#   npm run test:any-hour
#   npm run test:any-hour -- test/domain.test.ts   (only the files named)
set -euo pipefail
script_directory="$(cd "$(dirname "$0")" && pwd)"
repository_root="$(cd "$script_directory/.." && pwd)"
cd "$repository_root"

# Each line is a time zone and an instant. Together they put the process
# west and east of UTC, on a different calendar day from UTC, on a weekend,
# late in the evening and early in the morning in the seeded firms' zones
# (New York and Chicago), and on both sides of daylight saving time. The
# instants are after the Worker's compatibility date, since Miniflare
# refuses a compatibility date later than its clock.
runs=(
  "UTC 2026-12-12T04:30:00Z"
  "America/New_York 2026-12-12T04:30:00Z"
  "Pacific/Kiritimati 2027-07-04T13:15:00Z"
  "Pacific/Pago_Pago 2027-07-04T13:15:00Z"
  "America/Chicago 2027-03-15T03:45:00Z"
  "Asia/Kolkata 2027-11-08T11:05:00Z"
)

if [ "$#" -gt 0 ]; then
  suites=("$@")
else
  suites=()
  while IFS= read -r suite; do suites+=("$suite"); done < <(
    grep -rlE 'new Date\(|Date\.now\(|timeZone|domain/time|seed/scenario' test --include='*.test.ts' \
      | grep -v '^test/stack/' \
      | grep -v '/stack\.test\.ts$' \
      | grep -v '/workers-runtime\.test\.ts$' \
      | sort
  )
fi

echo "Running ${#suites[@]} clock-sensitive suites at ${#runs[@]} times and zones."
failed=()
for run in "${runs[@]}"; do
  read -r zone instant <<<"$run"
  echo
  echo "TZ=$zone, clock starting at $instant"
  if ! TZ="$zone" TEST_CLOCK_START="$instant" NODE_OPTIONS="--import $repository_root/test/any-hour/shifted-clock.mjs ${NODE_OPTIONS:-}" \
    npx vitest run --exclude '.claude/**' "${suites[@]}"; then
    failed+=("TZ=$zone at $instant")
  fi
done

if [ "${#failed[@]}" -gt 0 ]; then
  echo
  echo "error: the clock-sensitive suites failed in ${#failed[@]} of ${#runs[@]} runs:" >&2
  printf '  %s\n' "${failed[@]}" >&2
  echo "A test that fails only at some times reads the clock. Give it a fixed instant, or choose its times relative to now." >&2
  exit 1
fi
echo
echo "The clock-sensitive suites passed at every time and zone."
