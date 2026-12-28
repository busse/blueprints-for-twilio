// The CLI entry point for the seed engine (src/seed/runner.ts), which the
// reset job also uses. Each run writes its own job_runs receipt.
//
//   npm run seed                adds what's missing from the baseline and
//                               changes nothing that exists (seedBaseline)
//   npm run demo:reset          the full demo reset (restoreBaseline). It
//                               deletes every firm's receipts, handoffs,
//                               proposals, and conversation records, so it
//                               asks first. --yes skips the question.
//   --test-database             used by scripts/run-stack-tests.sh only. A
//                               full reset of the test stack, after checking
//                               its marker. It leaves .dev.vars and the
//                               local overrides alone, and always uses the
//                               published agent passwords the suites sign
//                               in with.
//
// PUBLIC_DATABASE (src/seed/public-database.ts) decides the agent
// accounts' passwords. Unset, it follows DEMO_LINE, read from the
// environment or from .dev.vars. Off, agent accounts follow the published
// rule. On, every run gives each one a new random password, writes it to
// .dev.vars, and turns on the firm row cap. Only key names are printed.
//
// After a seed or a demo reset on the working database, the passkey
// verifier key and the agent credentials go to .dev.vars (only when a
// value changed), and .local-overrides.json is applied again.
//
// Run it through the stack bridge: npm run seed

import { createInterface } from "node:readline/promises";

import { existsSync, readFileSync } from "node:fs";

import { agentAccountsOf, isPublicDatabase, PUBLIC_DATABASE_VARIABLE, randomAgentPassword } from "../src/seed/public-database";
import { restoreBaseline, seedBaseline, serviceClient, type FirmSummary } from "../src/seed/runner";
import { buildScenario } from "../src/seed/scenario";
import { devVarValue, ensurePasskeyVerifierKey, PASSKEY_VERIFIER_KEY_NAME, writeAgentDevVars } from "./dev-vars";
import { applyLocalOverrides, LOCAL_OVERRIDES_FILE, readLocalOverrides } from "./local-overrides";
import { waitForTestDatabase } from "./test-database";

const supabaseUrl = process.env["SUPABASE_URL"];
const supabaseAnonKey = process.env["SUPABASE_ANON_KEY"];
const serviceRoleKey = process.env["SUPABASE_SERVICE_ROLE_KEY"];

if (!supabaseUrl || !supabaseAnonKey || !serviceRoleKey) {
  console.error(
    "error: SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY are required (run through scripts/stack-env.sh)",
  );
  process.exit(1);
}

const flags = new Set(process.argv.slice(2));
const known = new Set(["--reset", "--yes", "--test-database"]);
const unknown = [...flags].filter((flag) => !known.has(flag));
if (unknown.length > 0) {
  console.error(`error: unknown option ${unknown.join(", ")}. Options: --reset, --yes, --test-database`);
  process.exit(1);
}
const testDatabase = flags.has("--test-database");
const reset = flags.has("--reset") || testDatabase;

const DEV_VARS = ".dev.vars";
const devVars = existsSync(DEV_VARS) ? readFileSync(DEV_VARS, "utf8") : "";
const publicDatabase =
  !testDatabase &&
  isPublicDatabase({
    [PUBLIC_DATABASE_VARIABLE]: process.env[PUBLIC_DATABASE_VARIABLE] ?? devVarValue(devVars, PUBLIC_DATABASE_VARIABLE) ?? "",
    DEMO_LINE: process.env["DEMO_LINE"] ?? devVarValue(devVars, "DEMO_LINE") ?? "",
  });
// On a public database each agent gets a new random password on every run.
// The local Worker reads it from .dev.vars, written below.
const agentPasswords = new Map<string, string>(
  publicDatabase ? agentAccountsOf(buildScenario()).map((account) => [account.email, randomAgentPassword()]) : [],
);

const target = {
  url: supabaseUrl,
  anonKey: supabaseAnonKey,
  serviceRoleKey,
  log: (line: string) => console.log(line),
  ...(publicDatabase ? { publicDatabase: { agentPasswords: Object.fromEntries(agentPasswords) } } : {}),
};

const confirmReset = async (): Promise<boolean> => {
  if (flags.has("--yes") || testDatabase) return true;
  if (!process.stdin.isTTY) {
    console.error("error: the demo reset needs confirmation. Run it in a terminal, or pass --yes (make demo-reset YES=1).");
    return false;
  }
  console.log(`The demo reset deletes every firm's data at ${supabaseUrl} and rebuilds the seeded baseline.`);
  console.log("Receipts, handoffs, proposals, and conversation records from real calls and messages are deleted.");
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question('Type "reset" to continue: ');
  prompt.close();
  return answer.trim() === "reset";
};

const main = async (): Promise<void> => {
  if (testDatabase) await waitForTestDatabase(supabaseUrl, serviceRoleKey);
  if (reset && !(await confirmReset())) {
    console.log("Nothing was changed.");
    process.exitCode = 1;
    return;
  }

  const startedAt = new Date().toISOString();
  const firms: FirmSummary[] = reset ? await restoreBaseline(target) : await seedBaseline(target);

  const service = serviceClient(target);
  // A reset records itself as the reset job does, so anything that reads
  // job_runs for the last baseline (src/jobs/demo-reset.ts) counts it.
  const { error } = await service.from("job_runs").insert({
    job: reset ? "reset" : "seed",
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    ok: true,
    detail: reset ? { trigger: testDatabase ? "test-database" : "cli", firms } : { mode: "keep", firms },
  });
  if (error) throw new Error(`job_runs receipt: ${error.message}`);

  if (testDatabase) {
    // The test database gets a throwaway verifier key. The approvals suite
    // sets its own, and nothing here touches .dev.vars.
    const throwaway = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const verifier = await service.rpc("passkey_verifier_key_set", { p_key: throwaway });
    if (verifier.error) throw new Error(`passkey verifier key: ${verifier.error.message}`);
    console.log("test database reset to the seeded baseline");
    return;
  }

  // The SMS channel signs in as each firm's agent. Locally, wrangler dev
  // reads those credentials from .dev.vars. Only key names are printed.
  const agentValues = writeAgentDevVars(DEV_VARS, agentPasswords);
  console.log(
    publicDatabase
      ? "the database is public (PUBLIC_DATABASE), so each agent account has a new random password and the firm row cap is on"
      : "agent accounts use the published passwords, and the firm row cap is off",
  );
  console.log(
    agentValues.changed
      ? `wrote ${agentValues.keys.length} agent credential values to ${DEV_VARS}`
      : `${DEV_VARS} already holds the ${agentValues.keys.length} agent credential values, so it was left as it is`,
  );

  // Passkey sign-off needs one key the Worker and the database share. The
  // value stays in .dev.vars and the database, and only its name is printed.
  const verifierKey = ensurePasskeyVerifierKey(DEV_VARS);
  const verifier = await service.rpc("passkey_verifier_key_set", { p_key: verifierKey });
  if (verifier.error) throw new Error(`passkey verifier key: ${verifier.error.message}`);
  console.log(`stored ${PASSKEY_VERIFIER_KEY_NAME} from .dev.vars in the database`);

  const overrides = readLocalOverrides();
  if (overrides) {
    for (const line of await applyLocalOverrides(service, overrides)) console.log(line);
  } else {
    console.log(`no ${LOCAL_OVERRIDES_FILE}, so there are no local overrides to apply`);
  }

  console.log(reset ? "demo reset complete, baseline rebuilt" : "seed complete, the baseline is in place");
};

main().catch((error: unknown) => {
  console.error("seed failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
