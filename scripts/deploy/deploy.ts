// The deploy workflow's entry point. Two commands:
//
//   npx tsx scripts/deploy/deploy.ts check    names every missing or malformed value, checks the
//                                             hosted project's auth settings, and exits 1 on any problem
//   npx tsx scripts/deploy/deploy.ts deploy   checks again, deploys the Worker, then seeds the database
//
// Both read the process environment, which the workflow fills from the
// repository's secrets and variables. Neither prints a value.
//
// Every deploy gives the demo firm's agent account a new random password.
// It exists only in this process, in the Worker's secrets, and as a hash
// in the database. The secrets go to Wrangler in a file only the runner's
// user can read, which is deleted when Wrangler exits, whatever its
// result. The Worker is deployed first and the database second, so a
// scheduled reset that runs in between already holds the new password.
// If the seed fails after the Worker is deployed, calls can't sign in as
// the agent until the Worker's next scheduled reset sets the password it
// holds, and the workflow run fails.
//
// RESEED is "true" for a full reset of the hosted data. Anything else
// only sets the agent passwords.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { randomAgentPassword } from "../../src/seed/public-database";
import { authSettingsProblems, checkDeployEnvironment, demoFirmOf, workerSecrets, wranglerDeployArguments } from "./plan";
import { seedHostedDatabase } from "./seed-hosted";

const fail = (lines: string[]): never => {
  for (const line of lines) console.error(`deploy check: ${line}`);
  console.error("deploy check: nothing was deployed. docs/deploying.md lists every value and setting.");
  process.exit(1);
};

/** The hosted project's auth settings, read with the anon key. A failed read counts as a problem. */
const readAuthSettings = async (): Promise<unknown> => {
  const url = `${(process.env["SUPABASE_URL"] ?? "").replace(/\/+$/, "")}/auth/v1/settings`;
  try {
    const response = await fetch(url, { headers: { apikey: process.env["SUPABASE_ANON_KEY"] ?? "" } });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
};

const failClosed = async (): Promise<void> => {
  const { missing, problems } = checkDeployEnvironment(process.env);
  if (missing.length > 0 || problems.length > 0) fail([...missing.map((name) => `${name} is missing`), ...problems]);
  const authProblems = authSettingsProblems(await readAuthSettings());
  if (authProblems.length > 0) fail(authProblems);
  console.log("deploy check: every required secret and variable is set, and the project's sign-ups are off");
};

const deploy = async (): Promise<void> => {
  await failClosed();
  const firm = demoFirmOf((process.env["DEMO_FIRM"] ?? "").trim());
  if (!firm) fail(["DEMO_FIRM is not a seeded firm's slug"]);
  const agentPassword = randomAgentPassword();
  const directory = mkdtempSync(join(process.env["RUNNER_TEMP"] ?? tmpdir(), "deploy-"));
  const secretsPath = join(directory, "secrets.json");
  try {
    writeFileSync(secretsPath, JSON.stringify(workerSecrets(process.env, agentPassword)), { mode: 0o600 });
    execFileSync("npx", ["wrangler", ...wranglerDeployArguments(process.env, secretsPath)], { stdio: "inherit" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  await seedHostedDatabase(process.env, {
    reseed: process.env["RESEED"] === "true",
    agentEmail: firm!.agentEmail,
    agentPassword,
  });
};

const command = process.argv[2];
const run = command === "check" ? failClosed : command === "deploy" ? deploy : null;
if (!run) {
  console.error("usage: deploy.ts check | deploy");
  process.exit(2);
}
run().catch((error: unknown) => {
  console.error("deploy failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
