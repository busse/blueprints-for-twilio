// The database's own rules, against the real local stack: row-level
// security denies by default, no API role writes a table, nobody reads a
// challenge or the verifier key, only a passkey's owner and the business's
// admins read it, only decision-makers add a passkey and only within 30
// minutes of a password sign-in, and only the owner or an admin removes one.
import { createHmac } from "node:crypto";

import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { answerCustomer } from "../src/assistant";
import { LOCAL } from "../scripts/local";
import { cleanSlate, registerPasskey, service, signIn, stack, type Person } from "./helpers";

const TABLES = [
  "approval_numbers",
  "audit_log",
  "business_policies",
  "businesses",
  "customers",
  "memberships",
  "passkey_challenges",
  "passkey_credentials",
  "passkey_verifier",
  "proposals",
  "visits",
];

let greg: Person;
let dana: Person;
let beth: Person;
let tina: Person;
let carl: Person;
let assistant: Person;

beforeAll(async () => {
  greg = await signIn(LOCAL.people.greg);
  dana = await signIn(LOCAL.people.dana);
  beth = await signIn(LOCAL.people.beth);
  tina = await signIn(LOCAL.people.tina);
  carl = await signIn(LOCAL.people.carl);
  assistant = await signIn({ email: LOCAL.agentEmail, password: LOCAL.agentPassword });
});

beforeEach(cleanSlate);
// The last test's rows would get in a person's way when they go back to the app.
afterAll(cleanSlate);

/** A token for a person whose password sign-in was `minutesAgo` minutes ago, signed with the local stack's JWT secret. */
const tokenSignedInAgo = (userId: string, minutesAgo: number): string => {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({
    sub: userId,
    role: "authenticated",
    aud: "authenticated",
    iat: now,
    exp: now + 600,
    amr: [{ method: "password", timestamp: now - minutesAgo * 60 }],
  })}`;
  return `${body}.${createHmac("sha256", stack.jwtSecret).update(body).digest("base64url")}`;
};

describe("the database's own rules", () => {
  it("has row-level security on every table, and no write privilege for any API role", async () => {
    const { data, error } = await service.rpc("table_security_report");
    expect(error).toBeNull();
    const rows = data as { table_name: string; rls_enabled: boolean; api_privileges: string[] }[];
    expect(rows.map((row) => row.table_name).sort()).toEqual(TABLES);
    for (const row of rows) {
      expect(row.rls_enabled, row.table_name).toBe(true);
      expect(row.api_privileges, row.table_name).toEqual([]);
    }
  });

  it("refuses every internal and service-role function to a signed-in person", async () => {
    const calls: [string, Record<string, unknown>][] = [
      ["table_security_report", {}],
      ["passkey_verifier_key_set", { p_key: "x".repeat(40) }],
      ["proposals_expire_due", {}],
      ["passkey_attestation_valid", { p_message: "x", p_attestation: "x" }],
      ["passkey_challenge_issue", { p_purpose: "decide", p_business: LOCAL.quillfeather, p_proposal: null, p_decision: null, p_lifetime: "1 hour" }],
      ["proposal_for_decision", { p_proposal: LOCAL.visit }],
      ["policy_rules_for", { p_business: LOCAL.quillfeather, p_starts: new Date().toISOString(), p_ends: new Date().toISOString() }],
      ["require_role", { target: LOCAL.quillfeather, roles: ["admin"] }],
      ["uuid_v7", {}],
    ];
    for (const [name, args] of calls) {
      expect((await dana.client.rpc(name, args)).error?.code, name).toBe("42501");
    }
  });

  it("gives an anonymous caller nothing, and lets nobody read a challenge or the verifier key", async () => {
    const anonymous = createClient(stack.apiUrl, stack.anonKey, { auth: { persistSession: false } });
    for (const table of TABLES.filter((name) => !name.startsWith("passkey_challenges") && name !== "passkey_verifier")) {
      expect((await anonymous.from(table).select("*")).data, table).toEqual([]);
    }
    await registerPasskey(greg);
    await greg.client.rpc("passkey_registration_begin", { p_business: LOCAL.quillfeather });
    for (const table of ["passkey_challenges", "passkey_verifier"]) {
      expect((await greg.client.from(table).select("*")).error?.code, table).toBe("42501");
      expect((await anonymous.from(table).select("*")).error?.code, table).toBe("42501");
    }
  });

  it("shows another business's rows to nobody", async () => {
    for (const table of ["businesses", "customers", "visits", "memberships"]) {
      const column = table === "businesses" ? "id" : "business_id";
      const seen = (await carl.client.from(table).select(column)).data as Record<string, string>[];
      expect(seen.length, table).toBeGreaterThan(0);
      expect(new Set(seen.map((row) => row[column])), table).toEqual(new Set([LOCAL.brackenford]));
    }
  });

  it("lets a passkey's owner and the business's admins read it, and nobody else", async () => {
    await registerPasskey(greg);
    expect((await greg.client.from("passkey_credentials").select("id")).data).toHaveLength(1);
    expect((await dana.client.from("passkey_credentials").select("id")).data).toHaveLength(1);
    expect((await beth.client.from("passkey_credentials").select("id")).data).toEqual([]);
    expect((await carl.client.from("passkey_credentials").select("id")).data).toEqual([]);
    expect((await greg.client.from("approval_numbers").select("user_id")).data).toEqual([{ user_id: greg.userId }]);
  });

  it("lets only an admin or a supervisor add a passkey, and only within 30 minutes of a password sign-in", async () => {
    for (const person of [tina, assistant]) {
      expect((await person.client.rpc("passkey_registration_begin", { p_business: LOCAL.quillfeather })).error?.code).toBe("42501");
    }
    expect((await carl.client.rpc("passkey_registration_begin", { p_business: LOCAL.quillfeather })).error?.code).toBe("42501");
    const asOf = (minutesAgo: number) =>
      createClient(stack.apiUrl, stack.anonKey, { auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${tokenSignedInAgo(greg.userId, minutesAgo)}` } } });
    const stale = await asOf(31).rpc("passkey_registration_begin", { p_business: LOCAL.quillfeather });
    expect(stale.error).toMatchObject({ code: "42501", hint: "reauthentication_required" });
    expect((await asOf(5).rpc("passkey_registration_begin", { p_business: LOCAL.quillfeather })).error).toBeNull();
  });

  it("refuses a sixth unfinished sign-off for one person", async () => {
    for (let index = 0; index < 5; index += 1) {
      expect((await greg.client.rpc("passkey_registration_begin", { p_business: LOCAL.quillfeather })).error).toBeNull();
    }
    expect((await greg.client.rpc("passkey_registration_begin", { p_business: LOCAL.quillfeather })).error?.code).toBe("VL007");
  });

  it("lets only a passkey's owner or an admin remove it", async () => {
    await registerPasskey(greg);
    const { data } = await service.from("passkey_credentials").select("id").single();
    const id = (data as { id: string }).id;
    expect((await beth.client.rpc("passkey_credential_remove", { p_credential: id })).error?.code).toBe("42501");
    expect((await carl.client.rpc("passkey_credential_remove", { p_credential: id })).error?.code).toBe("P0002");
    expect((await dana.client.rpc("passkey_credential_remove", { p_credential: id })).error).toBeNull();
    const { data: audit } = await service.from("audit_log").select("actor_id").eq("action", "passkey.removed").single();
    expect(audit?.actor_id).toBe(dana.userId);
  });

  it("refuses the assistant a reschedule outside policy, and files the proposal's rules and default itself", async () => {
    const saturday = new Date(Date.now() + ((6 - new Date().getUTCDay() + 7) % 7 || 7) * 86_400_000);
    saturday.setUTCHours(15, 0, 0, 0);
    const slot = { p_visit: LOCAL.visit, p_starts: saturday.toISOString(), p_ends: new Date(saturday.getTime() + 3_600_000).toISOString() };
    const refused = await assistant.client.rpc("visit_reschedule", slot);
    expect(refused.error).toMatchObject({ code: "VL001", details: "weekend" });
    const { data: id } = await assistant.client.rpc("proposal_create", { ...slot, p_recommendation: "approve", p_evidence: {} });
    const { data } = await service.from("proposals").select("rules, default_outcome, expires_at, created_at").eq("id", id as string).single();
    expect(data).toMatchObject({ rules: ["weekend"], default_outcome: "decline" });
    expect(Date.parse(data!.expires_at as string) - Date.parse(data!.created_at as string)).toBe(240 * 60_000);
    // A version 7 UUID, as A2H asks for interaction ids.
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("never lets a deadline outlast the requested time, and refuses a time that has passed", async () => {
    const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    // Twelve hours long, so it always breaks the opening hours, whatever time the test runs.
    const soon = inMinutes(30);
    // Counted from the start, because reading the clock again could make it a millisecond too long.
    const end = new Date(Date.parse(soon) + 12 * 3_600_000).toISOString();
    const filed = await assistant.client.rpc("proposal_create", { p_visit: LOCAL.visit, p_starts: soon, p_ends: end, p_recommendation: "approve", p_evidence: {} });
    expect(filed.error).toBeNull();
    const { data } = await service.from("proposals").select("expires_at").eq("id", filed.data as string).single();
    expect(Date.parse(data?.expires_at as string)).toBe(Date.parse(soon));

    const past = { p_visit: LOCAL.visit, p_starts: inMinutes(-7 * 24 * 60), p_ends: inMinutes(-7 * 24 * 60 + 60) };
    expect((await assistant.client.rpc("visit_reschedule", past)).error?.code).toBe("22023");
    expect((await assistant.client.rpc("proposal_create", { ...past, p_recommendation: "approve", p_evidence: {} })).error?.code).toBe("22023");
  });

  it("answers about the next visit, not a finished one, and says so when a request is already waiting", async () => {
    const say = (message: string) => answerCustomer(assistant.client, { from: LOCAL.customerPhone, message, timeZone: LOCAL.timeZone, now: new Date() });
    const lastMonth = new Date(Date.now() - 30 * 86_400_000);
    const { error } = await service.from("visits").insert({
      business_id: LOCAL.quillfeather, customer_id: "0a000000-0000-4000-8000-000000000c01", service: "an old sweep",
      starts_at: lastMonth.toISOString(), ends_at: new Date(lastMonth.getTime() + 3_600_000).toISOString(),
    });
    expect(error).toBeNull();
    expect(await say("When is my visit?")).toMatch(/^Your chimney inspection is booked for Wednesday/);
    expect(await say("Saturday at 10am please")).toMatch(/I've asked a supervisor/);
    expect(await say("Actually, make it Thursday at 2pm")).toMatch(/^I can't change a request while a supervisor is looking at it\. .* Saturday/);
    expect(await say("Saturday at 10am please")).toMatch(/^Your request to move the visit to Saturday/);
  });

  it("files a new request once the waiting one is past its deadline, before the cron has run", async () => {
    const say = (message: string) => answerCustomer(assistant.client, { from: LOCAL.customerPhone, message, timeZone: LOCAL.timeZone, now: new Date() });
    await say("Saturday at 10am please");
    await service.from("proposals").update({ expires_at: new Date(Date.now() - 1_000).toISOString() }).eq("status", "pending");
    expect(await say("Then Sunday at 11am")).toMatch(/^Sunday, .* I've asked a supervisor/);
    const { data } = await service.from("proposals").select("status").order("created_at");
    expect(data).toEqual([{ status: "expired" }, { status: "pending" }]);
  });

  it("keeps the limit on unfinished sign-offs when requests arrive together", async () => {
    const answers = await Promise.all(Array.from({ length: 20 }, () => greg.client.rpc("passkey_registration_begin", { p_business: LOCAL.quillfeather })));
    expect(answers.filter(({ error }) => error === null)).toHaveLength(5);
  });
});
