// Approving a different time against the real local database. Run it
// through scripts/run-stack-tests.sh on a freshly seeded test stack. It
// files and decides proposals in Harbor Ridge, so it runs after the
// approvals suite, and the reset suite after it restores the baseline.
//
// What it proves:
// - a supervisor picks an open time through the console and approves it
//   with a passkey, and the record keeps the time requested, the time
//   approved, who decided, and which passkey signed
// - the stored assertion checks out again against the challenge rebuilt
//   from the nonce and the approved time, and against no other time
// - the policyholder's next conversation record names the approved time
// - the database refuses a forged attestation, a time swapped after the
//   challenge was issued, the ordinary decision path spending the
//   challenge, a replay of a decision that went through, and the session
//   path while passkey sign-off is on
// - the database refuses a time that breaks a fixed limit, at the start
//   and again at the decision, with the limit's name as the hint
// - another firm, a viewer, and an adjuster are refused
// - Today shows each adjuster's booked visits against the firm's limit
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import { describeLatestRequest } from "../../src/agent/prompt";
import { createSupabasePort } from "../../src/agent/supabase-port";
import { attestAlternative, deriveAlternativeChallenge } from "../../src/console/alternative-time";
import { addCalendarDays, localDateTime, zonedInstant, type LocalDate } from "../../src/domain/time";
import { verifyAssertion, type PublicKeyJwk } from "../../src/approvals/webauthn";
import { app } from "../../src/index";
import { anon, appEnv, blueHeron, firmIdOf, firstUserWith, harborRidge, service, signInClient, signInThroughApp } from "./harness";
import { createSoftwareAuthenticator, type SoftwareAuthenticator } from "../approvals/software-authenticator";

const ORIGIN = "http://localhost";
const RP_ID = "localhost";
const HOUR_MS = 3_600_000;

const supervisor = firstUserWith(harborRidge, (user) => user.active && user.role === "supervisor");
const admin = firstUserWith(harborRidge, (user) => user.active && user.role === "admin");
const adjuster = firstUserWith(harborRidge, (user) => user.active && user.role === "adjuster");
const viewer = firstUserWith(harborRidge, (user) => user.active && user.role === "viewer");
const agent = firstUserWith(harborRidge, (user) => user.active && user.role === "agent");
const heronSupervisor = firstUserWith(blueHeron, (user) => user.active && user.role === "supervisor");

let verifierKey = "";
let harborId = "";
let zone = "";
let supervisorClient: SupabaseClient;
let supervisorId = "";
let supervisorCookie = "";
let passkey: SoftwareAuthenticator;
let filed: string[] = [];

const env = () => ({ ...appEnv, PASSKEY_VERIFIER_KEY: verifierKey, APP_ORIGIN: ORIGIN });

const request = (path: string, cookie: string, fields?: Record<string, string>) =>
  Promise.resolve(
    app.request(
      path,
      fields
        ? {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", cookie },
            body: new URLSearchParams(fields).toString(),
          }
        : { headers: { cookie } },
      env(),
    ),
  );

const attributeOf = (html: string, name: string): string => {
  const match = new RegExp(`${name}="([^"]*)"`).exec(html);
  if (!match) throw new Error(`no ${name} in the page`);
  return match[1]!;
};

const radios = (html: string): string[] => Array.from(html.matchAll(/name="starts_at" value="([^"]+)"/g), (match) => match[1]!);

/** Reads the verifier key the database holds, or sets one for this run. */
const ensureVerifierKey = async (): Promise<string> => {
  const { data } = await service.from("passkey_verifier").select("key").maybeSingle();
  const stored = (data as { key: string } | null)?.key;
  if (stored && stored.startsWith("\\x")) return Buffer.from(stored.slice(2), "hex").toString("utf8");
  const generated = createHash("sha256").update(`alternative-${Date.now()}`).digest("hex");
  const { error } = await service.rpc("passkey_verifier_key_set", { p_key: generated });
  expect(error).toBeNull();
  return generated;
};

const registerThroughApp = async (cookie: string, seed: number): Promise<SoftwareAuthenticator> => {
  const authenticator = await createSoftwareAuthenticator(seed);
  const begun = await request("/console/approvals/passkeys/register", cookie, { label: "Alternative phone" });
  const html = await begun.text();
  expect(begun.status, html).toBe(200);
  const response = await authenticator.register({ challenge: attributeOf(html, "data-challenge"), origin: ORIGIN, rpId: RP_ID });
  const finished = await request("/console/approvals/passkeys", cookie, {
    challenge_id: attributeOf(html, 'name="challenge_id" value'),
    nonce: attributeOf(html, 'name="nonce" value'),
    label: "Alternative phone",
    credential_id: response.credentialId,
    client_data: response.clientDataJSON,
    attestation_object: response.attestationObject,
  });
  expect(finished.status, await finished.text()).toBe(303);
  return authenticator;
};

// The test stack's database container is named after its project id in
// supabase/test-stack.
const DATABASE_CONTAINER = "supabase_db_visitline-test";

/** Runs one query in the test database through psql and returns its unaligned output. */
const psql = (sql: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const query = spawn("docker", ["exec", DATABASE_CONTAINER, "psql", "-U", "postgres", "-d", "postgres", "-Atq", "-v", "ON_ERROR_STOP=1", "-c", sql]);
    let output = "";
    let errors = "";
    query.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    query.stderr.on("data", (chunk: Buffer) => (errors += chunk.toString()));
    query.on("error", reject);
    query.on("close", (code) => (code === 0 ? resolve(output.trim()) : reject(new Error(`psql exited ${code}: ${errors}`))));
  });

/** The advisory lock key the database takes for a text key, as pg_locks shows it. */
const lockMatch = (key: string): string =>
  `l.locktype = 'advisory' and l.objsubid = 1
   and l.classid = ((hashtextextended('${key}', 0) >> 32) & 4294967295)::oid
   and l.objid = (hashtextextended('${key}', 0) & 4294967295)::oid`;

/** How many sessions wait for the advisory lock on a text key. */
const advisoryLockWaiters = async (key: string): Promise<number> =>
  Number(await psql(`select count(*) from pg_locks l where ${lockMatch(key)} and not l.granted`));

/** Polls a condition until it holds, with a generous deadline for slow runners. */
const waitUntil = async (condition: () => Promise<boolean>, what: string, timeoutMs = 30_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

/**
 * Holds the advisory lock on a text key in a transaction of its own until
 * release is called. held resolves once pg_locks shows the lock granted.
 */
const holdAdvisoryLock = (key: string): { held: Promise<void>; release: () => Promise<number | null> } => {
  const session = spawn("docker", ["exec", "-i", DATABASE_CONTAINER, "psql", "-U", "postgres", "-d", "postgres", "-Atq", "-v", "ON_ERROR_STOP=1"]);
  const closed = new Promise<number | null>((resolve) => session.on("close", resolve));
  session.stdin.write(`begin;\nselect pg_advisory_xact_lock(hashtextextended('${key}', 0));\n`);
  const held = waitUntil(
    async () => Number(await psql(`select count(*) from pg_locks l where ${lockMatch(key)} and l.granted`)) > 0,
    "the other transaction to hold the day",
  );
  const release = async () => {
    session.stdin.end("commit;\n");
    return closed;
  };
  return { held, release };
};

type Appointment = { id: string; starts_at: string; ends_at: string; adjuster_id: string; claim_id: string };

/** The next Saturday at 10:00am in the firm's zone after an instant, with the visit's length: a weekend request. */
const saturdayAfter = (startsAt: string, lengthMs: number) => {
  const local = localDateTime(new Date(startsAt), zone);
  let day: LocalDate = { year: local.year, month: local.month, day: local.day };
  do day = addCalendarDays(day, 1);
  while (localDateTime(zonedInstant(day, "12:00", zone), zone).isoWeekday !== 6);
  const start = zonedInstant(day, "10:00", zone);
  return { startsAt: start.toISOString(), endsAt: new Date(start.getTime() + lengthMs).toISOString() };
};

/**
 * Files a weekend move, as the admin, for the first upcoming inspection
 * with no waiting proposal whose adjuster has open times, and returns the
 * proposal, its inspection, and the open times the console offers.
 */
const fileMove = async (): Promise<{ proposalId: string; appointment: Appointment; times: string[] }> => {
  const { client } = await signInClient(admin);
  const { data: pending } = await service.from("proposals").select("appointment_id").eq("firm_id", harborId).eq("status", "pending");
  const busy = new Set((pending ?? []).map((row) => row.appointment_id as string));
  const { data: candidates } = await service
    .from("appointments")
    .select("id, starts_at, ends_at, adjuster_id, claim_id")
    .eq("firm_id", harborId)
    .eq("kind", "inspection")
    .in("status", ["scheduled", "confirmed"])
    .gt("starts_at", new Date(Date.now() + 3 * HOUR_MS).toISOString())
    .order("starts_at", { ascending: true });
  for (const appointment of ((candidates ?? []) as Appointment[]).filter((row) => !busy.has(row.id))) {
    const requested = saturdayAfter(appointment.starts_at, Date.parse(appointment.ends_at) - Date.parse(appointment.starts_at));
    const { data, error } = await client.rpc("proposal_create", {
      p_appointment_id: appointment.id,
      p_change: "move",
      p_recommendation: "decline",
      p_starts_at: requested.startsAt,
      p_ends_at: requested.endsAt,
      p_evidence: { channel: "sms", request: "Synthetic weekend request from the alternative time suite." },
    });
    if (error) continue;
    const proposalId = data as string;
    filed.push(proposalId);
    const page = await request(`/console/approvals/${proposalId}/alternative`, supervisorCookie);
    const html = await page.text();
    expect(page.status, html).toBe(200);
    const times = radios(html);
    if (times.length >= 2) return { proposalId, appointment, times };
  }
  throw new Error("no upcoming inspection in Harbor Ridge had open times for a different time");
};

/** Starts a passkey approval of one time through the console and signs the challenge the page carries. */
const signThroughApp = async (proposalId: string, startsAt: string) => {
  const page = await request(`/console/approvals/${proposalId}/alternative/sign`, supervisorCookie, { starts_at: startsAt });
  const html = await page.text();
  expect(page.status, html).toBe(200);
  const assertion = await passkey.assert({ challenge: attributeOf(html, "data-challenge"), origin: ORIGIN, rpId: RP_ID });
  return {
    assertion,
    fields: {
      challenge_id: attributeOf(html, 'name="challenge_id" value'),
      nonce: attributeOf(html, 'name="nonce" value'),
      starts_at: attributeOf(html, 'name="starts_at" value'),
      ends_at: attributeOf(html, 'name="ends_at" value'),
      credential_id: assertion.credentialId,
      client_data: assertion.clientDataJSON,
      authenticator_data: assertion.authenticatorData,
      signature: assertion.signature,
      user_handle: "",
    },
  };
};

/**
 * Puts another Harbor Ridge visit on the adjuster's calendar at a time, by
 * moving an upcoming visit of another inspection there, and returns how to
 * put it back.
 */
const blockWith = async (appointment: Appointment, startsAt: string): Promise<() => Promise<void>> => {
  const { data } = await service
    .from("appointments")
    .select("id, starts_at, ends_at, adjuster_id")
    .eq("firm_id", harborId)
    .in("status", ["scheduled", "confirmed"])
    .neq("id", appointment.id)
    .gt("starts_at", new Date(Date.now() + 3 * HOUR_MS).toISOString())
    .order("starts_at", { ascending: false })
    .limit(1)
    .single();
  const blocker = data as { id: string; starts_at: string; ends_at: string; adjuster_id: string };
  const length = Date.parse(blocker.ends_at) - Date.parse(blocker.starts_at);
  const { error } = await service
    .from("appointments")
    .update({ adjuster_id: appointment.adjuster_id, starts_at: startsAt, ends_at: new Date(Date.parse(startsAt) + length).toISOString() })
    .eq("id", blocker.id);
  expect(error, error?.message).toBeNull();
  return async () => {
    const { error: restoreError } = await service
      .from("appointments")
      .update({ adjuster_id: blocker.adjuster_id, starts_at: blocker.starts_at, ends_at: blocker.ends_at })
      .eq("id", blocker.id);
    expect(restoreError, restoreError?.message).toBeNull();
  };
};

type Begun = { challenge_id: string; challenge: string; nonce: string; starts_at: string; ends_at: string };

const begin = async (client: SupabaseClient, proposalId: string, startsAt: string) =>
  client.rpc("passkey_alternative_begin", { p_proposal_id: proposalId, p_starts_at: startsAt });

const assertionText = () =>
  JSON.stringify({ credentialId: passkey.credentialId, clientDataJSON: "e30", authenticatorData: "AA", signature: "AA", userHandle: null });

const proposalState = async (proposalId: string) =>
  (await service.from("proposals").select("status, approved_starts_at, decided_by").eq("id", proposalId).single()).data as {
    status: string;
    approved_starts_at: string | null;
    decided_by: string | null;
  };

beforeAll(async () => {
  verifierKey = await ensureVerifierKey();
  harborId = await firmIdOf(harborRidge);
  zone = ((await service.from("firms").select("time_zone").eq("id", harborId).single()).data as { time_zone: string }).time_zone;
  ({ client: supervisorClient, userId: supervisorId } = await signInClient(supervisor));
  supervisorCookie = await signInThroughApp(supervisor);
  passkey = await registerThroughApp(supervisorCookie, 23);
}, 60_000);

beforeEach(async () => {
  const { error } = await service.from("passkey_challenges").delete().not("id", "is", null);
  expect(error).toBeNull();
});

// Each test's own proposals are taken out of the way, so the next test
// finds an inspection with no waiting proposal.
afterEach(async () => {
  if (filed.length > 0) {
    await service.from("proposals").update({ status: "expired", decided_at: new Date().toISOString() }).in("id", filed).eq("status", "pending");
  }
  filed = [];
});

describe("approving a different time with a passkey", () => {
  it("moves the inspection to the chosen time and records the request, the approval, the decider, and the passkey", async () => {
    const { proposalId, appointment, times } = await fileMove();
    const chosen = times[1]!;
    const { fields } = await signThroughApp(proposalId, chosen);
    const decided = await request(`/console/approvals/${proposalId}/alternative`, supervisorCookie, fields);
    expect(decided.status, await decided.text()).toBe(303);
    expect(decided.headers.get("location")).toBe("/console/approvals?saved=approve_alternative");

    const { data: credential } = await service.from("passkey_credentials").select("id, credential_id, public_key, algorithm").eq("credential_id", passkey.credentialId).single();
    const key = credential as { id: string; credential_id: string; public_key: PublicKeyJwk; algorithm: number };
    const { data: row } = await service
      .from("proposals")
      .select("status, requested_starts_at, approved_starts_at, approved_ends_at, approved_adjuster_id, decided_by, decided_with, decided_credential_id, decided_assertion")
      .eq("id", proposalId)
      .single();
    const stored = row as Record<string, unknown> & { decided_assertion: Parameters<typeof verifyAssertion>[0] };
    const length = Date.parse(appointment.ends_at) - Date.parse(appointment.starts_at);
    expect(stored).toMatchObject({
      status: "approved",
      decided_by: supervisorId,
      decided_with: "passkey",
      decided_credential_id: key.id,
      approved_adjuster_id: appointment.adjuster_id,
    });
    expect(new Date(String(stored["approved_starts_at"])).toISOString()).toBe(chosen);
    expect(Date.parse(String(stored["approved_ends_at"]))).toBe(Date.parse(chosen) + length);
    expect(new Date(String(stored["requested_starts_at"])).toISOString()).not.toBe(chosen);

    const { data: moved } = await service.from("appointments").select("starts_at, ends_at, adjuster_id").eq("id", appointment.id).single();
    const movedRow = moved as { starts_at: string; ends_at: string; adjuster_id: string };
    expect(new Date(movedRow.starts_at).toISOString()).toBe(chosen);
    expect(movedRow.adjuster_id).toBe(appointment.adjuster_id);

    const { data: audit } = await service.from("audit_log").select("action, actor_id, detail").in("entity_id", [proposalId, appointment.id]).order("id");
    const rows = (audit ?? []) as { action: string; actor_id: string; detail: Record<string, unknown> }[];
    const approved = rows.find((entry) => entry.action === "proposal.approved")!;
    expect(approved.actor_id).toBe(supervisorId);
    expect(approved.detail).toMatchObject({ signoff: "passkey", credential_id: key.id, alternative: { adjuster_id: appointment.adjuster_id } });
    expect(new Date(String((approved.detail["alternative"] as Record<string, unknown>)["starts_at"])).toISOString()).toBe(chosen);
    expect(rows.find((entry) => entry.action === "appointment.rescheduled" && entry.detail["proposal_id"] === proposalId)!.detail).toMatchObject({
      policy: "approved_alternative",
    });

    // The stored assertion checks out against the challenge for this time, and no other.
    const binding = { nonce: fields.nonce, userId: supervisorId, firmId: harborId, proposalId, startsAt: fields.starts_at, endsAt: fields.ends_at };
    const check = async (challenge: string) =>
      (
        await verifyAssertion(
          stored.decided_assertion,
          { credentialId: key.credential_id, publicKey: key.public_key, algorithm: key.algorithm as -7, signCount: 0 },
          { challenge, relyingParty: { id: RP_ID, origin: ORIGIN }, userId: supervisorId },
        )
      ).ok;
    expect(await check(await deriveAlternativeChallenge(binding))).toBe(true);
    expect(await check(await deriveAlternativeChallenge({ ...binding, startsAt: times[0]!, endsAt: new Date(Date.parse(times[0]!) + length).toISOString() }))).toBe(false);

    // The detail page shows both times and the passkey.
    const detail = await (await request(`/console/approvals/${proposalId}`, supervisorCookie)).text();
    expect(detail).toContain("Approved instead");
    expect(detail).toContain("Signed with the passkey");
    expect(detail).toContain("Approved with a different time by");

    // The policyholder hears the approved time the next time they get in touch.
    const { data: claim } = await service.from("claims").select("policyholder_id").eq("id", appointment.claim_id).single();
    const { data: holder } = await service.from("policyholders").select("phone").eq("id", (claim as { policyholder_id: string }).policyholder_id).single();
    const { client: agentClient } = await signInClient(agent);
    const port = createSupabasePort({ client: agentClient, firmId: harborId });
    const lookup = await port.loadContext({ firmId: harborId, senderPhone: (holder as { phone: string }).phone, now: new Date() });
    if (lookup.kind !== "found") throw new Error(`no context: ${lookup.kind}`);
    expect(lookup.context.appointment.id).toBe(appointment.id);
    expect(lookup.context.latestRequest).toMatchObject({ status: "approved", approvedStartsAt: chosen });
    expect(describeLatestRequest(lookup.context.latestRequest!, new Date(), zone, lookup.context.appointment.startsAt)).toContain(
      "a supervisor approved a different time",
    );
    expect(describeLatestRequest(lookup.context.latestRequest!, new Date(), zone, lookup.context.appointment.startsAt)).toContain("Your inspection is now");
  });

  it("refuses to replay a decision that went through, through the app and directly", async () => {
    const { proposalId, times } = await fileMove();
    const { fields } = await signThroughApp(proposalId, times[0]!);
    expect((await request(`/console/approvals/${proposalId}/alternative`, supervisorCookie, fields)).status).toBe(303);
    const again = await request(`/console/approvals/${proposalId}/alternative`, supervisorCookie, fields);
    expect(again.status).toBe(409);
    expect(await again.text()).toContain("This sign-off expired or was already used");
  });

  it("refuses the ordinary decision path spending a different time's challenge", async () => {
    const { proposalId, times } = await fileMove();
    const { data, error } = await begin(supervisorClient, proposalId, times[0]!);
    expect(error, error?.message).toBeNull();
    const issued = data as Begun;
    const { error: spent } = await supervisorClient.rpc("proposal_decide_signed", {
      p_challenge_id: issued.challenge_id,
      p_challenge: issued.challenge,
      p_credential_id: passkey.credentialId,
      p_sign_count: 0,
      p_assertion: assertionText(),
      p_attestation: "00",
    });
    expect(spent?.code).toBe("VL005");
    expect((await proposalState(proposalId)).status).toBe("pending");
  });

  it("refuses a forged attestation, and a time swapped after the challenge was issued", async () => {
    const { proposalId, times } = await fileMove();
    const { data } = await begin(supervisorClient, proposalId, times[0]!);
    const issued = data as Begun;
    const fieldsFor = (startsAt: string, endsAt: string, key: string) =>
      attestAlternative(key, {
        challengeId: issued.challenge_id,
        challenge: issued.challenge,
        userId: supervisorId,
        firmId: harborId,
        proposalId,
        startsAt,
        endsAt,
        credentialId: passkey.credentialId,
        signCount: 0,
        assertionText: assertionText(),
      });
    const call = async (attestation: string) =>
      (
        await supervisorClient.rpc("proposal_approve_alternative_signed", {
          p_challenge_id: issued.challenge_id,
          p_challenge: issued.challenge,
          p_credential_id: passkey.credentialId,
          p_sign_count: 0,
          p_assertion: assertionText(),
          p_attestation: attestation,
        })
      ).error;

    // A session holder without the Worker's key.
    const forged = await call(await fieldsFor(issued.starts_at, issued.ends_at, "not-the-verifier-key-".padEnd(40, "z")));
    expect(forged).toMatchObject({ code: "42501", hint: "attestation_mismatch" });
    // Even with the key, an attestation for another time fails, because the database rebuilds it from its own row.
    const otherStart = times[1]!;
    const otherEnd = new Date(Date.parse(otherStart) + (Date.parse(issued.ends_at) - Date.parse(issued.starts_at))).toISOString();
    const swapped = await call(await fieldsFor(otherStart, otherEnd, verifierKey));
    expect(swapped).toMatchObject({ code: "42501", hint: "attestation_mismatch" });
    // A challenge value that isn't the row's own is refused before the attestation.
    const { error: mixed } = await supervisorClient.rpc("proposal_approve_alternative_signed", {
      p_challenge_id: issued.challenge_id,
      p_challenge: `${issued.challenge.slice(1)}A`,
      p_credential_id: passkey.credentialId,
      p_sign_count: 0,
      p_assertion: assertionText(),
      p_attestation: await fieldsFor(issued.starts_at, issued.ends_at, verifierKey),
    });
    expect(mixed).toMatchObject({ code: "42501", hint: "assertion_invalid" });
    expect(await proposalState(proposalId)).toEqual({ status: "pending", approved_starts_at: null, decided_by: null });

    // The attestation over the row's own values goes through once, and a replay of it is refused.
    const right = await fieldsFor(issued.starts_at, issued.ends_at, verifierKey);
    expect(await call(right)).toBeNull();
    expect((await call(right))?.code).toBe("VL005");
    const state = await proposalState(proposalId);
    expect(state.status).toBe("approved");
    expect(new Date(String(state.approved_starts_at)).toISOString()).toBe(issued.starts_at);
  });

  it("checks the time again at the decision, so a visit booked in between refuses it", async () => {
    const { proposalId, appointment, times } = await fileMove();
    const { fields } = await signThroughApp(proposalId, times[0]!);
    // Another visit for the same adjuster lands on that time after the challenge was issued.
    const restore = await blockWith(appointment, fields.starts_at);
    try {
      const refused = await request(`/console/approvals/${proposalId}/alternative`, supervisorCookie, fields);
      expect(refused.status).toBe(409);
      expect(await refused.text()).toContain("The adjuster now has another visit at that time");
      expect((await proposalState(proposalId)).status).toBe("pending");
    } finally {
      await restore();
    }
  });
});

describe("the fixed limits on a different time", () => {
  it("refuses each broken limit with its name, at the start and in the check", async () => {
    const { proposalId, appointment, times } = await fileMove();
    const length = Date.parse(appointment.ends_at) - Date.parse(appointment.starts_at);
    const open = times[0]!;
    const local = localDateTime(new Date(open), zone);
    const saturday = saturdayAfter(open, length).startsAt;
    const soon = new Date(Math.ceil((Date.now() + HOUR_MS) / 60_000) * 60_000).toISOString();
    const lateNight = zonedInstant(local, "23:00", zone).toISOString();
    const taken = times[1]!;
    const cases: [string, string][] = [
      [saturday, "outside_policy"],
      [lateNight, "outside_policy"],
      [soon, "too_soon"],
      [new Date(Date.parse(open) + 30_000).toISOString(), "not_whole_minute"],
      [new Date(appointment.starts_at).toISOString(), "same_time"],
      [taken, "slot_taken"],
    ];
    const { data: policy } = await service.from("firm_policies").select("adjuster_daily_visits").eq("firm_id", harborId).single();
    const before = (policy as { adjuster_daily_visits: number }).adjuster_daily_visits;
    const restore = await blockWith(appointment, taken);
    try {
      for (const [startsAt, hint] of cases) {
        const { error } = await begin(supervisorClient, proposalId, startsAt);
        expect(error, `${hint} at ${startsAt}`).toMatchObject({ code: "VL014", hint });
      }
      const { data: checked, error } = await supervisorClient.rpc("proposal_alternative_check", {
        p_proposal_id: proposalId,
        p_starts_at: [open, ...cases.map(([startsAt]) => startsAt)],
      });
      expect(error).toBeNull();
      const refusals = (checked as { refusal: string | null }[]).map((row) => row.refusal);
      // The open time may share a day with the blocker, which is still under the firm's limit.
      expect(refusals).toEqual([null, ...cases.map(([, hint]) => hint)]);

      // The firm's visits per adjuster per day: at 1, the blocker's day is full.
      await service.from("firm_policies").update({ adjuster_daily_visits: 1 }).eq("firm_id", harborId);
      const blockerDay = localDateTime(new Date(taken), zone);
      const { data: sameDay } = await supervisorClient.rpc("proposal_alternative_check", {
        p_proposal_id: proposalId,
        p_starts_at: ["08:00", "12:00", "16:00"].map((time) => zonedInstant(blockerDay, time, zone).toISOString()),
      });
      expect((sameDay as { refusal: string | null }[]).map((row) => row.refusal)).toContain("daily_limit");
      const { error: full } = await begin(
        supervisorClient,
        proposalId,
        (sameDay as { starts_at: string; refusal: string | null }[]).find((row) => row.refusal === "daily_limit")!.starts_at,
      );
      expect(full).toMatchObject({ code: "VL014", hint: "daily_limit" });
    } finally {
      await service.from("firm_policies").update({ adjuster_daily_visits: before }).eq("firm_id", harborId);
      await restore();
    }
    expect((await proposalState(proposalId)).status).toBe("pending");
  });

  it("refuses a different time for a cancellation", async () => {
    const { client } = await signInClient(admin);
    const { data: pending } = await service.from("proposals").select("appointment_id").eq("firm_id", harborId).eq("status", "pending");
    const busy = new Set((pending ?? []).map((row) => row.appointment_id as string));
    const { data: candidates } = await service
      .from("appointments")
      .select("id")
      .eq("firm_id", harborId)
      .in("status", ["scheduled", "confirmed"])
      .gt("starts_at", new Date().toISOString());
    const appointmentId = (candidates ?? []).map((row) => row.id as string).find((id) => !busy.has(id))!;
    const { data: proposalId } = await client.rpc("proposal_create", {
      p_appointment_id: appointmentId,
      p_change: "cancel",
      p_recommendation: "decline",
      p_evidence: { channel: "sms", request: "Synthetic cancellation from the alternative time suite." },
    });
    filed.push(proposalId as string);
    const { error } = await begin(supervisorClient, proposalId as string, new Date(Date.now() + 48 * HOUR_MS).toISOString());
    expect(error).toMatchObject({ code: "VL014", hint: "not_a_move" });
  });
});

describe("races and a deactivated adjuster", () => {
  it("refuses a different time once the inspection's adjuster is no longer active, at the start, in the check, and at the decision", async () => {
    const { proposalId, appointment, times } = await fileMove();
    const { fields } = await signThroughApp(proposalId, times[0]!);
    const { error: off } = await service.from("memberships").update({ active: false }).eq("id", appointment.adjuster_id);
    expect(off).toBeNull();
    try {
      const { error } = await begin(supervisorClient, proposalId, times[1]!);
      expect(error).toMatchObject({ code: "P0001", hint: "adjuster_inactive" });
      const { data: checked } = await supervisorClient.rpc("proposal_alternative_check", { p_proposal_id: proposalId, p_starts_at: [times[1]!] });
      expect((checked as { refusal: string | null }[])[0]!.refusal).toBe("adjuster_inactive");
      const refused = await request(`/console/approvals/${proposalId}/alternative`, supervisorCookie, fields);
      expect(refused.status).toBe(409);
      expect(await refused.text()).toContain("no longer active in this firm");
      expect((await proposalState(proposalId)).status).toBe("pending");
    } finally {
      await service.from("memberships").update({ active: true }).eq("id", appointment.adjuster_id);
    }
  });

  it("holds the adjuster's day while a decision is open, so a second one waits and then sees the first", async () => {
    const { proposalId, appointment, times } = await fileMove();
    const day = localDateTime(new Date(times[0]!), zone);
    const dayText = `${day.year}-${String(day.month).padStart(2, "0")}-${String(day.day).padStart(2, "0")}`;
    const key = `daily:${appointment.adjuster_id}:${dayText}`;
    // A transaction elsewhere holds the adjuster's day, as an approval in
    // flight would, until the test lets it go. Each step waits on what the
    // database shows (the lock held, then the decision queued behind it), so
    // a slow runner takes longer and nothing depends on a fixed sleep.
    const holder = holdAdvisoryLock(key);
    await holder.held;
    const { data } = await begin(supervisorClient, proposalId, times[0]!);
    const issued = data as Begun;
    let settled = false;
    const decision = Promise.resolve(
      supervisorClient.rpc("proposal_approve_alternative_signed", {
        p_challenge_id: issued.challenge_id,
        p_challenge: issued.challenge,
        p_credential_id: passkey.credentialId,
        p_sign_count: 0,
        p_assertion: assertionText(),
        p_attestation: await attestAlternative(verifierKey, {
          challengeId: issued.challenge_id,
          challenge: issued.challenge,
          userId: supervisorId,
          firmId: harborId,
          proposalId,
          startsAt: issued.starts_at,
          endsAt: issued.ends_at,
          credentialId: passkey.credentialId,
          signCount: 0,
          assertionText: assertionText(),
        }),
      }),
    ).finally(() => {
      settled = true;
    });
    // The decision waits for the other transaction to let go of the day.
    await waitUntil(async () => (await advisoryLockWaiters(key)) > 0 || settled, "the decision to queue behind the held day");
    expect(settled).toBe(false);
    expect((await proposalState(proposalId)).status).toBe("pending");
    expect(await holder.release()).toBe(0);
    const { error } = await decision;
    expect(error).toBeNull();
    expect((await proposalState(proposalId)).status).toBe("approved");
  }, 60_000);
});

describe("who may approve a different time", () => {
  it("refuses the session path while passkey sign-off is on", async () => {
    const { proposalId, times } = await fileMove();
    const { error } = await supervisorClient.rpc("proposal_approve_alternative", { p_proposal_id: proposalId, p_starts_at: times[0]! });
    expect(error).toMatchObject({ code: "42501", hint: "passkey_required" });
    const page = await request(`/console/approvals/${proposalId}/alternative`, supervisorCookie, { starts_at: times[0]! });
    expect(page.status).toBe(403);
    expect((await proposalState(proposalId)).status).toBe("pending");
  });

  it("refuses another firm, a viewer, an adjuster, the filer, and an anonymous caller", async () => {
    const { proposalId, times } = await fileMove();
    const { client: heron } = await signInClient(heronSupervisor);
    expect((await begin(heron, proposalId, times[0]!)).error?.code).toBe("P0002");
    expect((await heron.rpc("proposal_alternative_check", { p_proposal_id: proposalId, p_starts_at: [times[0]!] })).error?.code).toBe("P0002");
    for (const user of [viewer, adjuster]) {
      const { client } = await signInClient(user);
      expect((await begin(client, proposalId, times[0]!)).error?.code, user.email).toBe("42501");
      expect((await client.rpc("proposal_alternative_check", { p_proposal_id: proposalId, p_starts_at: [times[0]!] })).error?.code).toBe("42501");
      expect((await client.rpc("proposal_approve_alternative", { p_proposal_id: proposalId, p_starts_at: times[0]! })).error?.code).toBe("42501");
    }
    const { client: filer } = await signInClient(admin);
    expect((await begin(filer, proposalId, times[0]!)).error).toMatchObject({ code: "42501", hint: "own_proposal" });
    expect((await begin(anon, proposalId, times[0]!)).error).not.toBeNull();
    expect((await proposalState(proposalId)).status).toBe("pending");
  });
});

describe("adjuster load on Today", () => {
  it("shows each adjuster's booked visits against the firm's limit to every role", async () => {
    const { data: policy } = await service.from("firm_policies").select("adjuster_daily_visits").eq("firm_id", harborId).single();
    const limit = (policy as { adjuster_daily_visits: number }).adjuster_daily_visits;
    for (const user of [admin, supervisor, adjuster, viewer]) {
      const cookie = await signInThroughApp(user);
      const page = await request("/console", cookie);
      const html = await page.text();
      expect(page.status, user.email).toBe(200);
      expect(html).toContain("Adjuster load");
      expect(html).toContain(`Limit of ${limit} visits per adjuster per day`);
      expect(html).toMatch(new RegExp(`<meter min="0" max="${limit}"`));
    }
  });
});
