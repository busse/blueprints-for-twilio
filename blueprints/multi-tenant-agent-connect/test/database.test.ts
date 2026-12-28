// The claim at the database. Real Postgres with row-level security, through
// the blueprint's own local Supabase stack: each firm's agent signs in the
// way the Worker does and reads exactly its own firm's rows, anonymous
// callers read nothing, nobody writes directly, and a row can't point at
// another firm's row even when the service role writes it.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ASHGROVE, JUNIPER_ROW, type FakeFirm } from "../fakes/values";
import { localStack, type LocalStack } from "./helpers";

const TABLES = ["firms", "memberships", "clients", "appointments"] as const;
const FIRM_IDS: Readonly<Record<string, string>> = {
  [JUNIPER_ROW.slug]: "a1000000-0000-4000-8000-000000000001",
  [ASHGROVE.slug]: "b2000000-0000-4000-8000-000000000002",
};
const options = { auth: { persistSession: false, autoRefreshToken: false } };

let stack: LocalStack;
let service: SupabaseClient;
const agents: Record<string, SupabaseClient> = {};

const firmIdColumn = (table: (typeof TABLES)[number]) => (table === "firms" ? "id" : "firm_id");

const signInAs = async (firm: FakeFirm): Promise<SupabaseClient> => {
  const client = createClient(stack.apiUrl, stack.anonKey, options);
  const { error } = await client.auth.signInWithPassword({ email: firm.agentEmail, password: firm.agentPassword });
  if (error) throw new Error(`sign-in failed for ${firm.slug}`);
  return client;
};

beforeAll(async () => {
  stack = localStack();
  service = createClient(stack.apiUrl, stack.serviceRoleKey, options);
  for (const firm of [JUNIPER_ROW, ASHGROVE]) agents[firm.slug] = await signInAs(firm);
});

afterAll(async () => {
  // Leave both agents active, whatever a failed test did.
  await service.from("memberships").update({ active: true }).in("firm_id", Object.values(FIRM_IDS));
});

describe("claim at the database: row-level security denies by default, and each firm reads only its own rows", () => {
  for (const firm of [JUNIPER_ROW, ASHGROVE]) {
    it(`gives ${firm.name}'s agent every one of its own rows and none of the other firm's`, async () => {
      for (const table of TABLES) {
        const everything = await service.from(table).select(firmIdColumn(table));
        const own = (everything.data ?? []).filter((row) => (row as Record<string, string>)[firmIdColumn(table)] === FIRM_IDS[firm.slug]);
        const seen = await agents[firm.slug]!.from(table).select(firmIdColumn(table));
        expect(seen.error).toBeNull();
        expect(own.length).toBeGreaterThan(0);
        expect(seen.data).toHaveLength(own.length);
        expect(new Set((seen.data ?? []).map((row) => (row as Record<string, string>)[firmIdColumn(table)]))).toEqual(new Set([FIRM_IDS[firm.slug]]));
      }
    });

    it(`returns no rows, and no error, when ${firm.name}'s agent asks for the other firm by id`, async () => {
      const otherId = Object.values(FIRM_IDS).find((id) => id !== FIRM_IDS[firm.slug])!;
      for (const table of TABLES) {
        const result = await agents[firm.slug]!.from(table).select("*").eq(firmIdColumn(table), otherId);
        expect(result.error).toBeNull();
        expect(result.data).toEqual([]);
      }
    });
  }

  it("finds the shared client's appointment in the agent's own firm only", async () => {
    const shared = "+15555550150";
    const read = async (slug: string) =>
      (await agents[slug]!.from("appointments").select("service, clients!inner(phone)").eq("clients.phone", shared)).data?.map((row) => (row as { service: string }).service);
    expect(await read(JUNIPER_ROW.slug)).toEqual(["a crown fitting"]);
    expect(await read(ASHGROVE.slug)).toEqual(["a dental check for Biscuit"]);
  });

  it("gives an anonymous caller nothing", async () => {
    const anonymous = createClient(stack.apiUrl, stack.anonKey, options);
    for (const table of TABLES) {
      const result = await anonymous.from(table).select("*");
      expect(result.error).toBeNull();
      expect(result.data).toEqual([]);
    }
  });

  it("gives a deactivated agent nothing", async () => {
    await service.from("memberships").update({ active: false }).eq("firm_id", FIRM_IDS[JUNIPER_ROW.slug]!);
    try {
      for (const table of TABLES) expect((await agents[JUNIPER_ROW.slug]!.from(table).select("*")).data).toEqual([]);
    } finally {
      await service.from("memberships").update({ active: true }).eq("firm_id", FIRM_IDS[JUNIPER_ROW.slug]!);
    }
  });

  it("refuses every direct write by an agent with a permission error", async () => {
    const agent = agents[JUNIPER_ROW.slug]!;
    const attempts = [
      await agent.from("clients").insert({ firm_id: FIRM_IDS[JUNIPER_ROW.slug], name: "Test Client", phone: "+15555550199" }),
      await agent.from("appointments").update({ service: "changed" }).eq("firm_id", FIRM_IDS[JUNIPER_ROW.slug]!),
      await agent.from("clients").delete().eq("firm_id", FIRM_IDS[ASHGROVE.slug]!),
      await agent.from("memberships").update({ firm_id: FIRM_IDS[ASHGROVE.slug] }).eq("firm_id", FIRM_IDS[JUNIPER_ROW.slug]!),
    ];
    for (const attempt of attempts) expect(attempt.error?.code).toBe("42501");
  });

  it("has row-level security on every table, and no write privilege for any API role", async () => {
    const { data, error } = await service.rpc("table_security_report");
    expect(error).toBeNull();
    const rows = data as { table_name: string; rls_enabled: boolean; api_privileges: string[] }[];
    expect(rows.map((row) => row.table_name).sort()).toEqual([...TABLES].sort());
    for (const row of rows) {
      expect(row.rls_enabled, row.table_name).toBe(true);
      expect(row.api_privileges, row.table_name).toEqual([]);
    }
    // Only the service role can run the report.
    expect((await agents[JUNIPER_ROW.slug]!.rpc("table_security_report")).error?.code).toBe("42501");
  });

  it("refuses a row that points at another firm's row, even from the service role", async () => {
    const result = await service.from("appointments").insert({
      firm_id: FIRM_IDS[JUNIPER_ROW.slug],
      client_id: "b2000000-0000-4000-8000-000000000c01",
      service: "a cleaning",
      starts_at: new Date().toISOString(),
    });
    expect(result.error?.code).toBe("23503");
  });
});
