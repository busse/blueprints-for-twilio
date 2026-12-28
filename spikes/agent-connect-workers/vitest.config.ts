import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    globalSetup: ["test/build-worker-bundle.ts"],
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
