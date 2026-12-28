import { defineConfig } from "vitest/config";

// The claim test and the database test reset the same rows in this
// blueprint's local stack, so the files run one at a time.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
  },
});
