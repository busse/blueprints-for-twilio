// Vitest global setup. Bundles the Worker with the same Wrangler build the
// dry run uses, so the tests load exactly what would be uploaded.

import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SPIKE_DIRECTORY = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const BUNDLE_DIRECTORY = ".wrangler/test-bundle";

export const setup = (): void => {
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--outdir", BUNDLE_DIRECTORY], {
    cwd: SPIKE_DIRECTORY,
    stdio: "pipe",
    env: {
      ...process.env,
      TAC_ANALYTICS_DISABLED: "true",
      WRANGLER_SEND_METRICS: "false",
      WRANGLER_HIDE_BANNER: "true",
    },
  });
};
