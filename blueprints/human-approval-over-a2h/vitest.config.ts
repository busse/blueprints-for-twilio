import { defineConfig } from "vitest/config";

// The claim and database tests share one local stack and reset its rows
// between cases, so the files run one at a time.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
  },
});
