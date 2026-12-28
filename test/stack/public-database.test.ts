// The public database switch against the test stack: agent accounts get
// random passwords that change on every run, the published agent password
// is refused, the Worker's scheduled reset keeps the password the Worker
// holds, a reset puts back a person's password a stranger changed, and the
// firm row cap stops one firm's growth without touching another's.
//
// It changes agent passwords and the cap, so it ends with a reset on a
// private database, which puts the published passwords back, clears the
// cap, and leaves the test stack at the baseline for the suites after it.
import { createClient } from "@supabase/supabase-js";
import { afterAll, describe, expect, it } from "vitest";

import { runReset, type JobEnv } from "../../src/jobs/reset";
import { agentAccountsOf, PUBLIC_DATABASE_ROW_CAP, randomAgentPassword } from "../../src/seed/public-database";
import { restoreBaseline, seedBaseline, type SeedTarget } from "../../src/seed/runner";
import { authSettingsProblems } from "../../scripts/deploy/plan";
import {
  SERVICE_ROLE_KEY,
  SUPABASE_ANON_KEY,
  SUPABASE_URL,
  blueHeron,
  firmIdOf,
  harborRidge,
  plan,
  service,
  userOf,
} from "./harness";

const accounts = agentAccountsOf(plan);
const harborAgent = accounts.find((account) => account.slug === harborRidge.slug)!;

const baseTarget: SeedTarget = { url: SUPABASE_URL, anonKey: SUPABASE_ANON_KEY, serviceRoleKey: SERVICE_ROLE_KEY };
const publicTarget = (agentPasswords: Record<string, string>): SeedTarget => ({ ...baseTarget, publicDatabase: { agentPasswords } });

/** Whether an email and password sign in through the auth API with the anon key. */
const signsIn = async (email: string, password: string): Promise<boolean> => {
  const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  return error === null && data.session !== null;
};

const rowCap = async (): Promise<number | null> => {
  const { data, error } = await service.from("firm_row_cap").select("max_rows").eq("id", true).single();
  expect(error).toBeNull();
  return (data as { max_rows: number | null }).max_rows;
};

const freshPasswords = (): Record<string, string> =>
  Object.fromEntries(accounts.map((account) => [account.email, randomAgentPassword()]));

afterAll(async () => {
  await restoreBaseline(baseTarget);
}, 180_000);

describe("agent passwords with the switch on", () => {
  it("refuses every agent's published password, and rotates every agent's password on each run", async () => {
    const first = freshPasswords();
    await seedBaseline(publicTarget(first));
    for (const account of accounts) {
      expect(await signsIn(account.email, account.publishedPassword), account.email).toBe(false);
      expect(await signsIn(account.email, first[account.email]!), account.email).toBe(true);
    }
    expect(await rowCap()).toBe(PUBLIC_DATABASE_ROW_CAP);

    const second = freshPasswords();
    await seedBaseline(publicTarget(second));
    for (const account of accounts) {
      expect(await signsIn(account.email, first[account.email]!), account.email).toBe(false);
      expect(await signsIn(account.email, second[account.email]!), account.email).toBe(true);
      expect(await signsIn(account.email, account.publishedPassword), account.email).toBe(false);
    }
  }, 180_000);

  it("gives an agent the Worker holds no password for a new random one, so its last one stops working", async () => {
    const known = freshPasswords();
    await seedBaseline(publicTarget(known));
    await seedBaseline(publicTarget({ [harborAgent.email]: known[harborAgent.email]! }));
    expect(await signsIn(harborAgent.email, known[harborAgent.email]!)).toBe(true);
    for (const account of accounts.filter((candidate) => candidate.email !== harborAgent.email)) {
      expect(await signsIn(account.email, known[account.email]!), account.email).toBe(false);
      expect(await signsIn(account.email, account.publishedPassword), account.email).toBe(false);
    }
  }, 180_000);

  it("never takes the published password as one the Worker holds", async () => {
    await seedBaseline(publicTarget({ [harborAgent.email]: harborAgent.publishedPassword }));
    expect(await signsIn(harborAgent.email, harborAgent.publishedPassword)).toBe(false);
  }, 180_000);

  it("leaves people's published sign-ins working", async () => {
    await seedBaseline(publicTarget({}));
    for (const user of harborRidge.users.filter((candidate) => candidate.active && candidate.role !== "agent")) {
      expect(await signsIn(user.email, user.password), user.email).toBe(true);
    }
  }, 180_000);
});

describe("the Worker's reset on the demo line", () => {
  const held = randomAgentPassword();
  const jobEnv = {
    SUPABASE_URL,
    SUPABASE_ANON_KEY,
    APP_BUILD_ID: "stack-test",
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY,
    DEMO_LINE: "true",
    AGENT_ACCOUNT_EMAIL_HARBOR_RIDGE: harborAgent.email,
    AGENT_ACCOUNT_PASSWORD_HARBOR_RIDGE: held,
  } as JobEnv;

  it("keeps the password the Worker holds, refuses every published agent password, and turns the cap on", async () => {
    const outcome = await runReset(jobEnv, "dispatch");
    expect(outcome.ok).toBe(true);
    expect(await signsIn(harborAgent.email, held)).toBe(true);
    for (const account of accounts) expect(await signsIn(account.email, account.publishedPassword), account.email).toBe(false);
    expect(await rowCap()).toBe(PUBLIC_DATABASE_ROW_CAP);
  }, 180_000);

  it("puts back a person's published password that someone changed through the auth API", async () => {
    const viewer = userOf(harborRidge, "wren");
    const stranger = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    expect((await stranger.auth.signInWithPassword({ email: viewer.email, password: viewer.password })).error).toBeNull();
    expect((await stranger.auth.updateUser({ password: "changed-by-a-stranger" })).error).toBeNull();
    expect(await signsIn(viewer.email, viewer.password)).toBe(false);

    expect((await runReset(jobEnv, "dispatch")).ok).toBe(true);
    expect(await signsIn(viewer.email, viewer.password)).toBe(true);
    expect(await signsIn(viewer.email, "changed-by-a-stranger")).toBe(false);
  }, 180_000);

  it("uses the published agent passwords and no cap with the demo line off", async () => {
    const { DEMO_LINE: _demoLine, ...privateEnv } = jobEnv as JobEnv & { DEMO_LINE: string };
    expect((await runReset(privateEnv as JobEnv, "dispatch")).ok).toBe(true);
    for (const account of accounts) expect(await signsIn(account.email, account.publishedPassword), account.email).toBe(true);
    expect(await rowCap()).toBeNull();
  }, 180_000);
});

describe("the firm row cap", () => {
  it("is on every table with a firm_id column", async () => {
    const { data, error } = await service.rpc("firm_row_cap_report");
    expect(error).toBeNull();
    const rows = data as { table_name: string; capped: boolean }[];
    expect(rows.length).toBeGreaterThan(20);
    expect(rows.filter((row) => !row.capped).map((row) => row.table_name)).toEqual([]);
  });

  it("stops one firm's writes at the cap, leaves another firm's alone, and lifts when the switch is off", async () => {
    const harborId = await firmIdOf(harborRidge);
    const blueId = await firmIdOf(blueHeron);
    const auditRows = async (firmId: string): Promise<number> => {
      const { count, error } = await service.from("audit_log").select("*", { count: "exact", head: true }).eq("firm_id", firmId);
      expect(error).toBeNull();
      return count ?? 0;
    };
    await seedBaseline(publicTarget({}));
    const harborBefore = await auditRows(harborId);
    const blueBefore = await auditRows(blueId);
    const cap = Math.max(100, harborBefore + 5, blueBefore + 10);
    expect((await service.from("firm_row_cap").update({ max_rows: cap }).eq("id", true)).error).toBeNull();

    // Renaming an office writes one audit row and nothing else, so a
    // signed-in admin can grow audit_log as far as the cap lets it.
    const signInAs = async (email: string, password: string) => {
      const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
      expect((await client.auth.signInWithPassword({ email, password })).error).toBeNull();
      return client;
    };
    const harborAdmin = userOf(harborRidge, "odessa");
    const harborClient = await signInAs(harborAdmin.email, harborAdmin.password);
    const { data: office } = await service.from("offices").select("id, name").eq("firm_id", harborId).limit(1).single();
    const { id: officeId, name: officeName } = office as { id: string; name: string };

    let refusal: { code?: string; hint?: string } | null = null;
    for (let attempt = 0; attempt <= cap - harborBefore && refusal === null; attempt += 1) {
      const { error } = await harborClient.rpc("office_save", { p_firm_id: harborId, p_office_id: officeId, p_name: `Renamed office ${attempt}` });
      refusal = error;
    }
    expect(refusal?.code).toBe("54000");
    expect(refusal?.hint).toBe("firm_row_cap");
    expect(await auditRows(harborId)).toBe(cap);

    const blueAdmin = blueHeron.users.find((user) => user.role === "admin" && user.active)!;
    const blueClient = await signInAs(blueAdmin.email, blueAdmin.password);
    const { data: blueOffice } = await service.from("offices").select("id, name").eq("firm_id", blueId).limit(1).single();
    const blueRow = blueOffice as { id: string; name: string };
    expect((await blueClient.rpc("office_save", { p_firm_id: blueId, p_office_id: blueRow.id, p_name: blueRow.name })).error).toBeNull();

    // A reset with the switch off clears the cap. It also rebuilds the
    // offices, so the rename is undone.
    await restoreBaseline(baseTarget);
    expect(await rowCap()).toBeNull();
    const { data: rebuilt } = await service.from("offices").select("id").eq("firm_id", harborId).eq("name", officeName).single();
    const rebuiltId = (rebuilt as { id: string }).id;
    expect((await harborClient.rpc("office_save", { p_firm_id: harborId, p_office_id: rebuiltId, p_name: "Renamed after the cap" })).error).toBeNull();
  }, 180_000);
});

describe("the auth settings the deploy checks", () => {
  it("pass on the test stack, which has sign-ups and anonymous sign-ins off", async () => {
    const response = await fetch(`${SUPABASE_URL}/auth/v1/settings`, { headers: { apikey: SUPABASE_ANON_KEY } });
    expect(authSettingsProblems(await response.json())).toEqual([]);
  });
});
