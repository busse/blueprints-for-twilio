import { defineConfig } from "vitest/config";

// The claim test and the call test reset the same local database, so the
// files run one at a time.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
  },
});
