import { defineConfig } from "vitest/config";

// The database test deactivates an agent for a moment, and the claim test
// signs in as the same agent, so the files run one at a time.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
  },
});
