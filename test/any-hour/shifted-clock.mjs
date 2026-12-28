// Moves the process clock to another instant, for finding tests that pass
// or fail depending on the hour or the day they run. Load it with
//
//   TEST_CLOCK_START=2026-12-12T03:37:00Z NODE_OPTIONS="--import ./test/any-hour/shifted-clock.mjs" npx vitest run
//
// `new Date()` and `Date.now()` then start at TEST_CLOCK_START and keep
// moving at the real rate, so timeouts and elapsed times still behave.
// Dates built from an explicit value are unchanged. Without
// TEST_CLOCK_START it does nothing. scripts/test-any-hour.ts uses it.
const start = process.env.TEST_CLOCK_START;

if (start) {
  const RealDate = globalThis.Date;
  const target = RealDate.parse(start);
  if (Number.isNaN(target)) throw new Error(`TEST_CLOCK_START is not a date: ${start}`);
  const offset = target - RealDate.now();

  class ShiftedDate extends RealDate {
    constructor(...values) {
      if (values.length === 0) super(RealDate.now() + offset);
      else super(...values);
    }

    static now() {
      return RealDate.now() + offset;
    }
  }

  globalThis.Date = ShiftedDate;
}
