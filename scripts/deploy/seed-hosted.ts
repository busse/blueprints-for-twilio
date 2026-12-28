// The hosted demo database's part of a deploy, run by deploy.ts right
// after Wrangler deploys the Worker. The database's staff sign-ins are
// public, so the seed treats it as public (src/seed/public-database.ts):
// the demo firm's agent account gets the random password this deploy just
// gave the Worker, every other agent account gets a random password nobody
// keeps, and the firm row cap is on.
//
// With reseed on, it runs restoreBaseline, the full reset npm run
// demo:reset runs locally, stores the passkey verifier key in the database
// so passkey sign-off in the Worker and the database share it, and writes
// a job_runs receipt. With reseed off, it only sets the agent accounts'
// passwords and leaves the data as it is.
//
// It prints firm counts and the demonstration persona, which are
// fictional, and never a key or a password.

import { PUBLIC_DATABASE_ROW_CAP, publicAgentPasswords } from "../../src/seed/public-database";
import { restoreBaseline, serviceClient, type SeedTarget } from "../../src/seed/runner";
import { buildScenario } from "../../src/seed/scenario";

type Environment = Readonly<Record<string, string | undefined>>;

export const HOSTED_SEED_REQUIRED = ["SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "PASSKEY_VERIFIER_KEY"] as const;

/** Each agent account's new password, set through the admin API. Only for a run without a reseed. */
const setAgentPasswords = async (target: SeedTarget, known: Readonly<Record<string, string>>): Promise<void> => {
  const service = serviceClient(target);
  const passwords = publicAgentPasswords(buildScenario(), known);
  const listed = await service.auth.admin.listUsers({ page: 1, perPage: 1000 });
  if (listed.error) throw new Error(`listUsers (${listed.error.code ?? "unknown"})`);
  const idByEmail = new Map(listed.data.users.map((user) => [user.email ?? "", user.id]));
  for (const [email, password] of passwords) {
    const id = idByEmail.get(email);
    if (!id) throw new Error(`${email} has no account. Run the deploy with reseed on.`);
    const { error } = await service.auth.admin.updateUserById(id, { password });
    if (error) throw new Error(`updateUser ${email} (${error.code ?? "unknown"})`);
  }
  const cap = await service.from("firm_row_cap").update({ max_rows: PUBLIC_DATABASE_ROW_CAP }).eq("id", true);
  if (cap.error) throw new Error(`firm row cap (${cap.error.code ?? "unknown"})`);
};

export const seedHostedDatabase = async (
  environment: Environment,
  input: { reseed: boolean; agentEmail: string; agentPassword: string },
): Promise<void> => {
  const missing = HOSTED_SEED_REQUIRED.filter((name) => !environment[name]);
  if (missing.length > 0) throw new Error(`seed: ${missing.join(", ")} missing`);
  const known = { [input.agentEmail]: input.agentPassword };
  const target: SeedTarget = {
    url: environment["SUPABASE_URL"] ?? "",
    anonKey: environment["SUPABASE_ANON_KEY"] ?? "",
    serviceRoleKey: environment["SUPABASE_SERVICE_ROLE_KEY"] ?? "",
    log: (line: string) => console.log(line),
    publicDatabase: { agentPasswords: known },
  };

  if (!input.reseed) {
    await setAgentPasswords(target, known);
    console.log("seed: agent passwords set, data left as it is");
    return;
  }

  const startedAt = new Date().toISOString();
  const firms = await restoreBaseline(target);
  const service = serviceClient(target);
  const verifier = await service.rpc("passkey_verifier_key_set", { p_key: environment["PASSKEY_VERIFIER_KEY"] });
  if (verifier.error) throw new Error(`passkey verifier key (${verifier.error.code ?? "unknown"})`);
  const { error } = await service.from("job_runs").insert({
    job: "seed",
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    ok: true,
    detail: { firms, hosted: true },
  });
  if (error) throw new Error(`job_runs receipt (${error.code ?? "unknown"})`);
  console.log("seed complete, hosted baseline rebuilt");
};
