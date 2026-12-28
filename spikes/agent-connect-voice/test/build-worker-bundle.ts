// Vitest global setup. Bundles the Worker with the same Wrangler build the
// dry run uses, so the tests load exactly what would be uploaded. It builds
// a second bundle without the ws alias, to show what fails without it.

import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SPIKE_DIRECTORY = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const BUNDLE_DIRECTORY = ".wrangler/test-bundle";
export const BUNDLE_WITHOUT_WS_ALIAS_DIRECTORY = ".wrangler/test-bundle-without-ws-alias";

const buildBundle = (configPath: string, outputDirectory: string): void => {
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "-c", configPath, "--outdir", outputDirectory], {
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

export const setup = (): void => {
  buildBundle("wrangler.toml", BUNDLE_DIRECTORY);
  buildBundle("wrangler.without-ws-alias.toml", BUNDLE_WITHOUT_WS_ALIAS_DIRECTORY);
};
