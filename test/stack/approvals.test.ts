// Passkey sign-off, approval texts, and proposal expiry against the real
// local database. Run it through scripts/run-stack-tests.sh on a freshly
// seeded stack. It changes Harbor Ridge's and Blue Heron's data, so it runs
// after the suites that assert exact counts, and the reset suite after it
// restores the baseline.
//
// What it proves:
// - a viewer or an adjuster can't register a passkey, even holding a
//   challenge and a valid attestation
// - a supervisor registers through the app and decides through the app,
//   and the decision records which passkey signed
// - the database refuses a decision with no valid assertion: the session
//   path while passkey sign-off is on, a forged attestation, a spent or
//   missing challenge, a counter that went backwards, and another firm's
//   passkey or challenge
// - only a passkey's owner reads it, and nobody reads a challenge
// - the scheduled handler expires a proposal past its deadline to its
//   default, and the policyholder's next conversation record says so
// - filing a proposal prepares one text per person who turned texts on,
//   and the job sends it through the text sender port
// - a passkey decision stores the verified assertion, which checks out
//   again later with the passkey's public key, under UUIDv7 ids, and the
//   console's A2H page rebuilds the request and response from what was
//   stored, for admins and supervisors only
// - a form that mixes two sign-offs is refused as assertion_invalid with
//   no key-mismatch alert, and a real key mismatch still logs one
// - an approval text a run left in sending goes back to prepared if its
//   send never started, and is closed as failed if it may have gone out
import { createHash, createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { createSupabasePort } from "../../src/agent/supabase-port";
import { APPROVAL_JOBS_CRON, runApprovalJobs, type TextMessage } from "../../src/approvals/jobs";
import { isUuidV7 } from "../../src/approvals/types";
import { attestDecision, attestRegistration, deriveChallenge, verifyAssertion, type PublicKeyJwk } from "../../src/approvals/webauthn";
import { demonstrationPersonaOf } from "../../src/seed/scenario";
import { worker, type WorkerEnv } from "../../src/worker";
import { app } from "../../src/index";
import {
  anon,
  appEnv,
  blueHeron,
  countRows,
  firmIdOf,
  firstUserWith,
  harborRidge,
  SERVICE_ROLE_KEY,
  service,
  signInClient,
  signInThroughApp,
} from "./harness";
import { createSoftwareAuthenticator, type SoftwareAuthenticator } from "../approvals/software-authenticator";

const ORIGIN = "http://localhost";

const RP_ID = "localhost";

const supervisor = firstUserWith(harborRidge, (user) => user.active && user.role === "supervisor");
const admin = firstUserWith(harborRidge, (user) => user.active && user.role === "admin");
const adjuster = firstUserWith(harborRidge, (user) => user.active && user.role === "adjuster");
const viewer = firstUserWith(harborRidge, (user) => user.active && user.role === "viewer");
const agent = firstUserWith(harborRidge, (user) => user.active && user.role === "agent");
const heronSupervisor = firstUserWith(blueHeron, (user) => user.active && user.role === "supervisor");

let verifierKey = "";
let harborId = "";
let heronId = "";
let supervisorClient: SupabaseClient;
let supervisorId = "";
let heronSupervisorClient: SupabaseClient;
let heronSupervisorId = "";
let supervisorCookie = "";
let heronCookie = "";
let supervisorPasskey: SoftwareAuthenticator;
let heronPasskey: SoftwareAuthenticator;

/**
 * An assertion's JSON text for calls that reach the database's own checks
 * without a browser. It names the supervisor's passkey, as a real one would.
 */
const assertionText = () =>
  JSON.stringify({ credentialId: supervisorPasskey.credentialId, clientDataJSON: "e30", authenticatorData: "AA", signature: "AA", userHandle: null });

const env = () => ({ ...appEnv, PASSKEY_VERIFIER_KEY: verifierKey, APP_ORIGIN: ORIGIN });

const post = (path: string, fields: Record<string, string>, cookie: string) =>
  Promise.resolve(
    app.request(
      path,
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams(fields).toString() },
      env(),
    ),
  );

const attributeOf = (html: string, name: string): string => {
  const match = new RegExp(`${name}="([^"]*)"`).exec(html);
  if (!match) throw new Error(`no ${name} in the page`);
  return match[1]!;
};

/** Reads the verifier key the database holds, or sets one for this run. */
const ensureVerifierKey = async (): Promise<string> => {
  const { data } = await service.from("passkey_verifier").select("key").maybeSingle();
  const stored = (data as { key: string } | null)?.key;
  if (stored && stored.startsWith("\\x")) return Buffer.from(stored.slice(2), "hex").toString("utf8");
  const generated = createHash("sha256").update(`stack-${Date.now()}`).digest("hex");
  const { error } = await service.rpc("passkey_verifier_key_set", { p_key: generated });
  expect(error).toBeNull();
  return generated;
};

/** Registers a software passkey through the app's own routes. */
const registerThroughApp = async (cookie: string, seed: number): Promise<SoftwareAuthenticator> => {
  const authenticator = await createSoftwareAuthenticator(seed);
  const begun = await post("/console/approvals/passkeys/register", { label: "Stack phone" }, cookie);
  const html = await begun.text();
  expect(begun.status, html).toBe(200);
  const response = await authenticator.register({ challenge: attributeOf(html, "data-challenge"), origin: ORIGIN, rpId: RP_ID });
  const finished = await post(
    "/console/approvals/passkeys",
    {
      challenge_id: attributeOf(html, 'name="challenge_id" value'),
      nonce: attributeOf(html, 'name="nonce" value'),
      label: "Stack phone",
      credential_id: response.credentialId,
      client_data: response.clientDataJSON,
      attestation_object: response.attestationObject,
    },
    cookie,
  );
  expect(finished.status, await finished.text()).toBe(303);
  return authenticator;
};

/** A fresh pending proposal in Harbor Ridge, filed by the admin, on an inspection with no pending proposal. */
const fileProposal = async (): Promise<{ proposalId: string; appointmentId: string }> => {
  const { client } = await signInClient(admin);
  const { data: pending } = await service.from("proposals").select("appointment_id").eq("firm_id", harborId).eq("status", "pending");
  const busy = new Set((pending ?? []).map((row) => row.appointment_id as string));
  const { data: candidates } = await service
    .from("appointments")
    .select("id")
    .eq("firm_id", harborId)
    .in("status", ["scheduled", "confirmed"])
    .gt("starts_at", new Date().toISOString())
    .order("starts_at", { ascending: true });
  const appointmentId = (candidates ?? []).map((row) => row.id as string).find((id) => !busy.has(id));
  if (!appointmentId) throw new Error("no appointment without a pending proposal");
  const { data, error } = await client.rpc("proposal_create", {
    p_appointment_id: appointmentId,
    p_change: "cancel",
    p_recommendation: "decline",
    p_evidence: { channel: "sms", request: "Synthetic request from the approvals suite." },
  });
  expect(error).toBeNull();
  return { proposalId: data as string, appointmentId };
};

/**
 * Takes a proposal one of this suite's own tests left waiting out of the
 * way, so its inspection is free for the tests after it. Harbor Ridge has
 * a fixed number of upcoming inspections, and each holds one waiting
 * proposal at a time.
 */
const setAside = async (proposalId: string) => {
  const { error } = await service.from("proposals").update({ status: "expired", decided_at: new Date().toISOString() }).eq("id", proposalId);
  expect(error).toBeNull();
};

/** Starts a decision on the supervisor's own session and returns what the browser would sign. */
const begin = async (client: SupabaseClient, proposalId: string, decision: "approve" | "decline") => {
  const { data, error } = await client.rpc("passkey_decision_begin", { p_proposal_id: proposalId, p_decision: decision });
  expect(error, error?.message).toBeNull();
  return data as { challenge_id: string; challenge: string; nonce: string; firm_id: string; user_id: string };
};

beforeAll(async () => {
  verifierKey = await ensureVerifierKey();
  harborId = await firmIdOf(harborRidge);
  heronId = await firmIdOf(blueHeron);
  ({ client: supervisorClient, userId: supervisorId } = await signInClient(supervisor));
  ({ client: heronSupervisorClient, userId: heronSupervisorId } = await signInClient(heronSupervisor));
  supervisorCookie = await signInThroughApp(supervisor);
  heronCookie = await signInThroughApp(heronSupervisor);
  supervisorPasskey = await registerThroughApp(supervisorCookie, 11);
  heronPasskey = await registerThroughApp(heronCookie, 12);
}, 60_000);

afterAll(async () => {
  await service.from("approval_text_settings").delete().in("firm_id", [harborId, heronId]);
});

// Each test starts with no open challenges, so the cap of 5 open ones a
// person may hold only counts the test's own. The suite runs under the
// database lock, so no one else's challenges are touched.
beforeEach(async () => {
  const { error } = await service.from("passkey_challenges").delete().not("id", "is", null);
  expect(error).toBeNull();
});

describe("registering a deciding passkey", () => {
  it.each([
    ["a viewer", viewer],
    ["an adjuster", adjuster],
  ])("refuses %s at the start", async (_name, user) => {
    const { client } = await signInClient(user);
    const { error } = await client.rpc("passkey_registration_begin", { p_firm_id: harborId });
    expect(error?.code).toBe("42501");
  });

  it.each([
    ["a viewer", viewer],
    ["an adjuster", adjuster],
  ])("refuses %s at the finish, even with a challenge and a valid attestation", async (_name, user) => {
    const { client, userId } = await signInClient(user);
    const nonce = "stack-forged-nonce";
    const challenge = await deriveChallenge({ purpose: "register", nonce, userId, firmId: harborId, proposalId: null, decision: null });
    const { data: issued, error: insertError } = await service
      .from("passkey_challenges")
      .insert({ firm_id: harborId, user_id: userId, purpose: "register", nonce, challenge, expires_at: new Date(Date.now() + 60_000).toISOString() })
      .select("id")
      .single();
    expect(insertError).toBeNull();
    const publicKeyText = JSON.stringify({ kty: "EC", crv: "P-256", x: "x", y: "y" });
    const credentialId = `forged${userId.replace(/-/g, "")}`;
    const attestation = await attestRegistration(verifierKey, {
      challengeId: (issued as { id: string }).id,
      challenge,
      userId,
      firmId: harborId,
      credentialId,
      algorithm: -7,
      signCount: 0,
      publicKeyText,
    });
    const { error } = await client.rpc("passkey_registration_finish", {
      p_challenge_id: (issued as { id: string }).id,
      p_credential_id: credentialId,
      p_public_key: publicKeyText,
      p_algorithm: -7,
      p_sign_count: 0,
      p_label: "forged",
      p_attestation: attestation,
    });
    expect(error?.code).toBe("42501");
    expect(await countRows(service, "passkey_credentials")).toBe(2);
  });

  it("stored the supervisors' passkeys, readable by the owner and the firm's admins only", async () => {
    const { data: own } = await supervisorClient.from("passkey_credentials").select("credential_id, firm_id");
    expect(own).toEqual([{ credential_id: supervisorPasskey.credentialId, firm_id: harborId }]);
    const { client: adminClient } = await signInClient(admin);
    expect(await countRows(adminClient, "passkey_credentials")).toBe(1);
    const { client: viewerClient } = await signInClient(viewer);
    expect(await countRows(viewerClient, "passkey_credentials")).toBe(0);
    expect(await countRows(heronSupervisorClient, "passkey_credentials")).toBe(1);
    expect(await countRows(anon, "passkey_credentials")).toBe(0);
    for (const table of ["passkey_challenges", "passkey_verifier", "approval_texts"]) {
      const { error } = await supervisorClient.from(table).select("*").limit(1);
      expect(error?.code ?? error?.message, table).toMatch(/42501|permission denied/);
    }
  });
});

describe("deciding with a passkey", () => {
  it("approves through the app and records which passkey signed", async () => {
    const { proposalId, appointmentId } = await fileProposal();
    const page = await post(`/console/approvals/${proposalId}/approve/sign`, {}, supervisorCookie);
    const html = await page.text();
    expect(page.status, html).toBe(200);
    const assertion = await supervisorPasskey.assert({ challenge: attributeOf(html, "data-challenge"), origin: ORIGIN, rpId: RP_ID });
    const decided = await post(
      `/console/approvals/${proposalId}/approve`,
      {
        challenge_id: attributeOf(html, 'name="challenge_id" value'),
        nonce: attributeOf(html, 'name="nonce" value'),
        credential_id: assertion.credentialId,
        client_data: assertion.clientDataJSON,
        authenticator_data: assertion.authenticatorData,
        signature: assertion.signature,
        user_handle: "",
      },
      supervisorCookie,
    );
    expect(decided.status, await decided.text()).toBe(303);
    const { data: proposal } = await service.from("proposals").select("status, decided_by, decided_with, decided_credential_id").eq("id", proposalId).single();
    const { data: credential } = await service.from("passkey_credentials").select("id").eq("credential_id", supervisorPasskey.credentialId).single();
    expect(proposal).toEqual({ status: "approved", decided_by: supervisorId, decided_with: "passkey", decided_credential_id: (credential as { id: string }).id });
    const { data: appointment } = await service.from("appointments").select("status").eq("id", appointmentId).single();
    expect(appointment).toEqual({ status: "cancelled" });
    const { data: audit } = await service
      .from("audit_log")
      .select("actor_id, detail")
      .eq("entity_id", proposalId)
      .eq("action", "proposal.approved")
      .single();
    expect(audit).toMatchObject({ actor_id: supervisorId, detail: { signoff: "passkey", credential_id: (credential as { id: string }).id } });
  });

  it("stores the verified assertion, under UUIDv7 ids, and the A2H page rebuilds the request and response from it", async () => {
    const { proposalId } = await fileProposal();
    expect(isUuidV7(proposalId)).toBe(true);
    const signPage = await post(`/console/approvals/${proposalId}/decline/sign`, {}, supervisorCookie);
    const html = await signPage.text();
    expect(signPage.status, html).toBe(200);
    const nonce = attributeOf(html, 'name="nonce" value');
    const assertion = await supervisorPasskey.assert({ challenge: attributeOf(html, "data-challenge"), origin: ORIGIN, rpId: RP_ID });
    const decided = await post(
      `/console/approvals/${proposalId}/decline`,
      {
        challenge_id: attributeOf(html, 'name="challenge_id" value'),
        nonce,
        credential_id: assertion.credentialId,
        client_data: assertion.clientDataJSON,
        authenticator_data: assertion.authenticatorData,
        signature: assertion.signature,
        user_handle: "",
      },
      supervisorCookie,
    );
    expect(decided.status, await decided.text()).toBe(303);

    const { data: stored } = await service
      .from("proposals")
      .select("a2h_request_message_id, decided_assertion, decided_nonce, decided_with")
      .eq("id", proposalId)
      .single();
    const row = stored as { a2h_request_message_id: string; decided_assertion: typeof assertion; decided_nonce: string; decided_with: string };
    expect(row.decided_with).toBe("passkey");
    expect(isUuidV7(row.a2h_request_message_id)).toBe(true);
    // The form posted no user handle, so the stored assertion has none.
    expect(row.decided_assertion).toEqual({ ...assertion, userHandle: null });

    // Anyone with the passkey's public key can check the stored assertion again, against the challenge rebuilt from the stored nonce.
    expect(row.decided_nonce).toBe(nonce);
    const { data: key } = await service
      .from("passkey_credentials")
      .select("credential_id, public_key, algorithm")
      .eq("credential_id", supervisorPasskey.credentialId)
      .single();
    const credential = key as { credential_id: string; public_key: PublicKeyJwk; algorithm: number };
    const challenge = await deriveChallenge({ purpose: "decide", nonce: row.decided_nonce, userId: supervisorId, firmId: harborId, proposalId, decision: "decline" });
    const recheck = await verifyAssertion(
      row.decided_assertion,
      { credentialId: credential.credential_id, publicKey: credential.public_key, algorithm: credential.algorithm as -7, signCount: 0 },
      { challenge, relyingParty: { id: RP_ID, origin: ORIGIN }, userId: supervisorId },
    );
    expect(recheck.ok, JSON.stringify(recheck)).toBe(true);
    // The same assertion doesn't check out against any other decision.
    const other = await deriveChallenge({ purpose: "decide", nonce, userId: supervisorId, firmId: harborId, proposalId, decision: "approve" });
    expect(
      (
        await verifyAssertion(
          row.decided_assertion,
          { credentialId: credential.credential_id, publicKey: credential.public_key, algorithm: credential.algorithm as -7, signCount: 0 },
          { challenge: other, relyingParty: { id: RP_ID, origin: ORIGIN }, userId: supervisorId },
        )
      ).ok,
    ).toBe(false);

    // The console's A2H page, for an admin, built from what was stored.
    const adminCookie = await signInThroughApp(admin);
    const page = await app.request(`/console/approvals/${proposalId}/a2h`, { headers: { cookie: adminCookie } }, env());
    const a2hHtml = await page.text();
    expect(page.status, a2hHtml).toBe(200);
    const decode = (text: string) => text.replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'");
    const blocks = [...a2hHtml.matchAll(/<code>([\s\S]*?)<\/code>/g)].map((match) => JSON.parse(decode(match[1]!)) as Record<string, unknown>);
    const [request, response] = blocks as [Record<string, unknown>, Record<string, unknown>];
    expect(request).toMatchObject({ type: "AUTHORIZE", interaction_id: proposalId, message_id: row.a2h_request_message_id, principal_id: supervisorId });
    expect(response).toMatchObject({
      type: "RESPONSE",
      interaction_id: proposalId,
      responds_to: row.a2h_request_message_id,
      decision: "DECLINE",
      evidence: { factor: "passkey.webauthn.v1", proof: row.decided_assertion },
    });

    // The detail page links to it for a supervisor, and not for an adjuster.
    const detail = await (await app.request(`/console/approvals/${proposalId}`, { headers: { cookie: supervisorCookie } }, env())).text();
    expect(detail).toContain(`/console/approvals/${proposalId}/a2h`);
    const adjusterCookie = await signInThroughApp(adjuster);
    const adjusterDetail = await (await app.request(`/console/approvals/${proposalId}`, { headers: { cookie: adjusterCookie } }, env())).text();
    expect(adjusterDetail).not.toContain(`/console/approvals/${proposalId}/a2h`);

    // The database answers admins and supervisors of the firm only.
    expect((await supervisorClient.rpc("proposal_a2h_record", { p_proposal_id: proposalId })).error).toBeNull();
    for (const user of [adjuster, viewer, agent]) {
      const { client } = await signInClient(user);
      expect((await client.rpc("proposal_a2h_record", { p_proposal_id: proposalId })).error?.code).toBe("42501");
    }
    expect((await heronSupervisorClient.rpc("proposal_a2h_record", { p_proposal_id: proposalId })).error?.code).toBe("P0002");
    expect((await anon.rpc("proposal_a2h_record", { p_proposal_id: proposalId })).error).not.toBeNull();
    const refused = await app.request(`/console/approvals/${proposalId}/a2h`, { headers: { cookie: adjusterCookie } }, env());
    expect(refused.status).toBe(403);
    const elsewhere = await app.request(`/console/approvals/${proposalId}/a2h`, { headers: { cookie: heronCookie } }, env());
    expect(elsewhere.status).toBe(404);
  });

  it("refuses a form that mixes two sign-offs as assertion_invalid, with no key-mismatch alert, and still alerts on a real key mismatch", async () => {
    const { proposalId } = await fileProposal();
    const first = await (await post(`/console/approvals/${proposalId}/decline/sign`, {}, supervisorCookie)).text();
    const second = await (await post(`/console/approvals/${proposalId}/decline/sign`, {}, supervisorCookie)).text();
    const assertion = await supervisorPasskey.assert({ challenge: attributeOf(second, "data-challenge"), origin: ORIGIN, rpId: RP_ID });
    const fields = (page: string, nonceFrom: string) => ({
      challenge_id: attributeOf(page, 'name="challenge_id" value'),
      nonce: attributeOf(nonceFrom, 'name="nonce" value'),
      credential_id: assertion.credentialId,
      client_data: assertion.clientDataJSON,
      authenticator_data: assertion.authenticatorData,
      signature: assertion.signature,
      user_handle: "",
    });
    const alerts = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // The first sign-off's challenge id with the second's nonce: the passkey checks out for the second's challenge.
      const tampered = await post(`/console/approvals/${proposalId}/decline`, fields(first, second), supervisorCookie);
      expect(tampered.status).not.toBe(303);
      const logged = alerts.mock.calls.map((call) => String(call[0]));
      expect(logged.some((line) => line.includes("verifier_key_mismatch"))).toBe(false);
      const { data: pending } = await service.from("proposals").select("status").eq("id", proposalId).single();
      expect(pending).toEqual({ status: "pending" });

      // The same post with a different verifier key in the Worker is a real key mismatch, and it is logged.
      alerts.mockClear();
      const mismatched = await Promise.resolve(
        app.request(
          `/console/approvals/${proposalId}/decline`,
          {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", cookie: supervisorCookie },
            body: new URLSearchParams(fields(second, second)).toString(),
          },
          { ...env(), PASSKEY_VERIFIER_KEY: "a-different-verifier-key-".padEnd(40, "z") },
        ),
      );
      expect(mismatched.status).not.toBe(303);
      expect(alerts.mock.calls.map((call) => String(call[0])).some((line) => line.includes("verifier_key_mismatch"))).toBe(true);
    } finally {
      alerts.mockRestore();
      await setAside(proposalId);
    }
  });

  it("refuses the tampered challenge at the database as assertion_invalid before it looks at the attestation", async () => {
    const { proposalId } = await fileProposal();
    const one = await begin(supervisorClient, proposalId, "decline");
    const two = await begin(supervisorClient, proposalId, "decline");
    const { error } = await supervisorClient.rpc("proposal_decide_signed", {
      p_challenge_id: one.challenge_id,
      p_challenge: two.challenge,
      p_credential_id: supervisorPasskey.credentialId,
      p_sign_count: 0,
      p_assertion: assertionText(),
      p_attestation: "0".repeat(64),
    });
    expect(error).toMatchObject({ code: "42501", hint: "assertion_invalid" });
    await setAside(proposalId);
  });

  it("refuses the session-only path while passkey sign-off is on", async () => {
    const { proposalId } = await fileProposal();
    const { error } = await supervisorClient.rpc("proposal_decide", { p_proposal_id: proposalId, p_decision: "decline" });
    expect(error).toMatchObject({ code: "42501", hint: "passkey_required" });
  });

  it("refuses a forged attestation, a missing challenge, and a spent one", async () => {
    const { proposalId } = await fileProposal();
    const issued = await begin(supervisorClient, proposalId, "decline");
    const forged = await supervisorClient.rpc("proposal_decide_signed", {
      p_challenge_id: issued.challenge_id,
      p_challenge: issued.challenge,
      p_credential_id: supervisorPasskey.credentialId,
      p_sign_count: 1,
      p_assertion: assertionText(),
      p_attestation: "0".repeat(64),
    });
    expect(forged.error).toMatchObject({ code: "42501", hint: "attestation_mismatch" });
    const missing = await supervisorClient.rpc("proposal_decide_signed", {
      p_challenge_id: "00000000-0000-4000-8000-000000000000",
      p_challenge: issued.challenge,
      p_credential_id: supervisorPasskey.credentialId,
      p_sign_count: 1,
      p_assertion: assertionText(),
      p_attestation: "0".repeat(64),
    });
    expect(missing.error?.code).toBe("VL005");

    const signed = (signCount: number) =>
      attestDecision(verifierKey, {
        challengeId: issued.challenge_id,
        challenge: issued.challenge,
        userId: supervisorId,
        firmId: harborId,
        proposalId,
        decision: "decline",
        credentialId: supervisorPasskey.credentialId,
        signCount,
        assertionText: assertionText(),
      });
    const accepted = await supervisorClient.rpc("proposal_decide_signed", {
      p_challenge_id: issued.challenge_id,
      p_challenge: issued.challenge,
      p_credential_id: supervisorPasskey.credentialId,
      p_sign_count: 0,
      p_assertion: assertionText(),
      p_attestation: await signed(0),
    });
    expect(accepted.error).toBeNull();
    const replayed = await supervisorClient.rpc("proposal_decide_signed", {
      p_challenge_id: issued.challenge_id,
      p_challenge: issued.challenge,
      p_credential_id: supervisorPasskey.credentialId,
      p_sign_count: 0,
      p_assertion: assertionText(),
      p_attestation: await signed(0),
    });
    expect(replayed.error?.code).toBe("VL005");
  });

  it("refuses a signature counter that went backwards", async () => {
    const { proposalId } = await fileProposal();
    await service.from("passkey_credentials").update({ sign_count: 5 }).eq("credential_id", supervisorPasskey.credentialId);
    const issued = await begin(supervisorClient, proposalId, "decline");
    const { error } = await supervisorClient.rpc("proposal_decide_signed", {
      p_challenge_id: issued.challenge_id,
      p_challenge: issued.challenge,
      p_credential_id: supervisorPasskey.credentialId,
      p_sign_count: 4,
      p_assertion: assertionText(),
      p_attestation: await attestDecision(verifierKey, {
        challengeId: issued.challenge_id,
        challenge: issued.challenge,
        userId: supervisorId,
        firmId: harborId,
        proposalId,
        decision: "decline",
        credentialId: supervisorPasskey.credentialId,
        signCount: 4,
        assertionText: assertionText(),
      }),
    });
    expect(error?.code).toBe("VL006");
    await service.from("passkey_credentials").update({ sign_count: 0 }).eq("credential_id", supervisorPasskey.credentialId);
  });

  it("never lets one firm's passkey decide another firm's proposal", async () => {
    const { proposalId } = await fileProposal();
    // Blue Heron's supervisor can't start a decision on it: it reads as missing.
    const started = await heronSupervisorClient.rpc("passkey_decision_begin", { p_proposal_id: proposalId, p_decision: "approve" });
    expect(started.error?.code).toBe("P0002");

    // Nor spend Harbor Ridge's challenge, even with a valid attestation for it.
    const issued = await begin(supervisorClient, proposalId, "approve");
    const attestationFor = (credentialId: string) =>
      attestDecision(verifierKey, {
        challengeId: issued.challenge_id,
        challenge: issued.challenge,
        userId: supervisorId,
        firmId: harborId,
        proposalId,
        decision: "approve",
        credentialId,
        signCount: 0,
        assertionText: assertionText(),
      });
    const stolen = await heronSupervisorClient.rpc("proposal_decide_signed", {
      p_challenge_id: issued.challenge_id,
      p_challenge: issued.challenge,
      p_credential_id: heronPasskey.credentialId,
      p_sign_count: 0,
      p_assertion: assertionText(),
      p_attestation: await attestationFor(heronPasskey.credentialId),
    });
    expect(stolen.error?.code).toBe("VL005");

    // And Harbor Ridge's supervisor can't sign with Blue Heron's passkey.
    const borrowed = await supervisorClient.rpc("proposal_decide_signed", {
      p_challenge_id: issued.challenge_id,
      p_challenge: issued.challenge,
      p_credential_id: heronPasskey.credentialId,
      p_sign_count: 0,
      p_assertion: assertionText(),
      p_attestation: await attestationFor(heronPasskey.credentialId),
    });
    expect(borrowed.error).toMatchObject({ code: "42501", hint: "assertion_invalid" });
    const { data } = await service.from("proposals").select("status").eq("id", proposalId).single();
    expect(data).toEqual({ status: "pending" });
    expect(heronSupervisorId).not.toBe(supervisorId);
  });
});

describe("expiry on the schedule", () => {
  it("expires a proposal past its deadline to decline, and the policyholder's record says so", async () => {
    const persona = demonstrationPersonaOf(harborRidge);
    const { data: claim } = await service.from("claims").select("id").eq("firm_id", harborId).eq("claim_number", persona.claim.claimNumber).single();
    const { data: appointment } = await service
      .from("appointments")
      .select("id, starts_at, status")
      .eq("claim_id", (claim as { id: string }).id)
      .single();
    const target = appointment as { id: string; starts_at: string; status: string };
    const { client: adminClient } = await signInClient(admin);
    const { data: proposalId, error } = await adminClient.rpc("proposal_create", {
      p_appointment_id: target.id,
      p_change: "cancel",
      p_recommendation: "approve",
      p_evidence: { channel: "sms", request: "Synthetic cancellation from the approvals suite." },
    });
    expect(error).toBeNull();
    await service.from("proposals").update({ expires_at: new Date(Date.now() - 60_000).toISOString() }).eq("id", proposalId as string);

    const jobEnv = { ...appEnv, SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY } as WorkerEnv;
    await worker.scheduled({ cron: APPROVAL_JOBS_CRON } as ScheduledController, jobEnv);

    const { data: expired } = await service.from("proposals").select("status, decided_with").eq("id", proposalId as string).single();
    expect(expired).toEqual({ status: "expired", decided_with: null });
    const { data: unchanged } = await service.from("appointments").select("starts_at, status").eq("id", target.id).single();
    expect(unchanged).toEqual({ starts_at: target.starts_at, status: target.status });

    const { client: agentClient } = await signInClient(agent);
    const port = createSupabasePort({ client: agentClient, firmId: harborId });
    const lookup = await port.loadContext({ firmId: harborId, senderPhone: persona.policyholder.phone, now: new Date() });
    if (lookup.kind !== "found") throw new Error(`no context: ${lookup.kind}`);
    expect(lookup.context.latestRequest).toMatchObject({ change: "cancel", status: "expired" });
  });
});

describe("approval texts", () => {
  it("prepares one text for each person who turned texts on, never the filer, and sends it through the port", async () => {
    const saved = await supervisorClient.rpc("approval_text_setting_save", { p_firm_id: harborId, p_phone: "+15555550177", p_enabled: true });
    expect(saved.error).toBeNull();
    const { client: viewerClient } = await signInClient(viewer);
    const refused = await viewerClient.rpc("approval_text_setting_save", { p_firm_id: harborId, p_phone: "+15555550178", p_enabled: true });
    expect(refused.error?.code).toBe("42501");
    const { data: ownSetting } = await supervisorClient.from("approval_text_settings").select("phone, texts_enabled");
    expect(ownSetting).toEqual([{ phone: "+15555550177", texts_enabled: true }]);
    const { client: adminClient } = await signInClient(admin);
    expect(await countRows(adminClient, "approval_text_settings")).toBe(0);

    const { proposalId } = await fileProposal();
    const { data: prepared } = await service.from("approval_texts").select("user_id, phone, status").eq("proposal_id", proposalId);
    expect(prepared).toEqual([{ user_id: supervisorId, phone: "+15555550177", status: "prepared" }]);

    const sent: TextMessage[] = [];
    const outcome = await runApprovalJobs({
      database: service,
      sender: async (message) => {
        sent.push(message);
        return { ok: true };
      },
      appOrigin: "https://visitline.example",
      now: new Date(),
    });
    expect(outcome.texts.sent).toBeGreaterThanOrEqual(1);
    const mine = sent.filter((message) => message.to === "+15555550177");
    expect(mine).toHaveLength(1);
    expect(mine[0]!.body).toContain(`https://visitline.example/console/approvals/${proposalId}`);
    expect(mine[0]!.body).not.toMatch(/Synthetic|claim/i);
    const { data: after } = await service.from("approval_texts").select("status").eq("proposal_id", proposalId).single();
    expect(after).toEqual({ status: "sent" });
  });
});

// ------------------------------------------------------------ after the security review

/** A token for a person with a password sign-in `secondsAgo` in the past, signed with the test stack's JWT secret. */
const tokenSignedInAgo = (userId: string, secondsAgo: number): string => {
  const secret =
    process.env["SUPABASE_JWT_SECRET"] ??
    (execFileSync("supabase", ["status", "--workdir", "supabase/test-stack", "-o", "env"], { encoding: "utf8" }).match(
      /^JWT_SECRET="?([^"\n]+)"?$/m,
    )?.[1] ?? "");
  expect(secret.length).toBeGreaterThan(0);
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({
    sub: userId,
    role: "authenticated",
    aud: "authenticated",
    iat: now - secondsAgo,
    exp: now + 600,
    amr: [{ method: "password", timestamp: now - secondsAgo }],
  })}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
};

const clientWithToken = (token: string) =>
  createClient(appEnv.SUPABASE_URL, appEnv.SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });

describe("the seed's history and the session switch", () => {
  it("left no firm on session sign-off and recorded its decisions as history", async () => {
    expect(await countRows(service, "approval_settings")).toBe(0);
    const { data } = await service
      .from("proposals")
      .select("decided_with")
      .in("status", ["approved", "declined"])
      .is("decided_credential_id", null);
    const kinds = new Set((data ?? []).map((row) => row.decided_with as string));
    expect(kinds.has("recorded")).toBe(true);
  });

  it("refuses proposal_decide_recorded to a signed-in person", async () => {
    const { proposalId } = await fileProposal();
    const { error } = await supervisorClient.rpc("proposal_decide_recorded", {
      p_proposal_id: proposalId,
      p_decision: "decline",
      p_decided_by: supervisorId,
    });
    expect(error?.code ?? error?.message).toMatch(/42501|permission denied/);
  });
});

describe("the 30-minute rule for adding a passkey", () => {
  it("refuses a session whose password sign-in is older than 30 minutes, and allows a recent one", async () => {
    const stale = await clientWithToken(tokenSignedInAgo(supervisorId, 31 * 60)).rpc("passkey_registration_begin", { p_firm_id: harborId });
    expect(stale.error).toMatchObject({ code: "42501", hint: "reauthentication_required" });
    const recent = await clientWithToken(tokenSignedInAgo(supervisorId, 60)).rpc("passkey_registration_begin", { p_firm_id: harborId });
    expect(recent.error).toBeNull();
  });
});

describe("the filer and concurrent sign-offs", () => {
  it("refuses the filer at passkey_decision_begin", async () => {
    const { data: candidates } = await service
      .from("appointments")
      .select("id")
      .eq("firm_id", harborId)
      .in("status", ["scheduled", "confirmed"])
      .gt("starts_at", new Date().toISOString());
    const { data: pending } = await service.from("proposals").select("appointment_id").eq("status", "pending");
    const busy = new Set((pending ?? []).map((row) => row.appointment_id as string));
    const appointmentId = (candidates ?? []).map((row) => row.id as string).find((id) => !busy.has(id))!;
    const filed = await supervisorClient.rpc("proposal_create", {
      p_appointment_id: appointmentId,
      p_change: "cancel",
      p_recommendation: "decline",
      p_evidence: { channel: "sms", request: "Filed by the supervisor in the approvals suite." },
    });
    expect(filed.error).toBeNull();
    const { error } = await supervisorClient.rpc("passkey_decision_begin", { p_proposal_id: filed.data as string, p_decision: "decline" });
    expect(error).toMatchObject({ code: "42501", hint: "own_proposal" });
  });

  it("lets exactly one of two concurrent requests with the same assertion decide", async () => {
    const { proposalId } = await fileProposal();
    const issued = await begin(supervisorClient, proposalId, "decline");
    const attestation = await attestDecision(verifierKey, {
      challengeId: issued.challenge_id,
      challenge: issued.challenge,
      userId: supervisorId,
      firmId: harborId,
      proposalId,
      decision: "decline",
      credentialId: supervisorPasskey.credentialId,
      signCount: 0,
      assertionText: assertionText(),
    });
    const call = () =>
      supervisorClient.rpc("proposal_decide_signed", {
        p_challenge_id: issued.challenge_id,
        p_challenge: issued.challenge,
        p_credential_id: supervisorPasskey.credentialId,
        p_sign_count: 0,
        p_assertion: assertionText(),
        p_attestation: attestation,
      });
    const results = await Promise.all([call(), call()]);
    expect(results.filter((result) => result.error === null)).toHaveLength(1);
    expect(results.find((result) => result.error !== null)?.error?.code).toBe("VL005");
    const { data: audit } = await service.from("audit_log").select("id").eq("entity_id", proposalId).eq("action", "proposal.declined");
    expect(audit).toHaveLength(1);
  });

  it("refuses a sixth open sign-off for one person", async () => {
    const { proposalId } = await fileProposal();
    for (let index = 0; index < 5; index += 1) await begin(supervisorClient, proposalId, "decline");
    const { error } = await supervisorClient.rpc("passkey_decision_begin", { p_proposal_id: proposalId, p_decision: "decline" });
    expect(error?.code).toBe("VL007");
  });

  it("tells a key mismatch apart from a passkey that isn't the caller's", async () => {
    const { proposalId } = await fileProposal();
    const issued = await begin(supervisorClient, proposalId, "decline");
    const wrongKey = await attestDecision("a-different-verifier-key-".padEnd(40, "z"), {
      challengeId: issued.challenge_id,
      challenge: issued.challenge,
      userId: supervisorId,
      firmId: harborId,
      proposalId,
      decision: "decline",
      credentialId: supervisorPasskey.credentialId,
      signCount: 0,
      assertionText: assertionText(),
    });
    const { error } = await supervisorClient.rpc("proposal_decide_signed", {
      p_challenge_id: issued.challenge_id,
      p_challenge: issued.challenge,
      p_credential_id: supervisorPasskey.credentialId,
      p_sign_count: 0,
      p_assertion: assertionText(),
      p_attestation: wrongKey,
    });
    expect(error).toMatchObject({ code: "42501", hint: "attestation_mismatch" });
  });
});

describe("removing a passkey", () => {
  let adminCookie = "";
  let adminPasskeyRow = "";
  let supervisorPasskeyRow = "";

  beforeAll(async () => {
    adminCookie = await signInThroughApp(admin);
    await registerThroughApp(adminCookie, 21);
    const { userId: adminId } = await signInClient(admin);
    const { data } = await service.from("passkey_credentials").select("id, user_id, credential_id").eq("firm_id", harborId);
    adminPasskeyRow = (data ?? []).find((row) => row.user_id === adminId)!.id as string;
    supervisorPasskeyRow = (data ?? []).find((row) => row.credential_id === supervisorPasskey.credentialId)!.id as string;
  }, 60_000);

  it("refuses another firm's admin, reading the passkey as missing", async () => {
    const heronAdmin = firstUserWith(blueHeron, (user) => user.active && user.role === "admin");
    const { client } = await signInClient(heronAdmin);
    const { error } = await client.rpc("passkey_credential_remove", { p_credential: supervisorPasskeyRow });
    expect(error?.code).toBe("P0002");
  });

  it("refuses a supervisor removing someone else's passkey", async () => {
    const { error } = await supervisorClient.rpc("passkey_credential_remove", { p_credential: adminPasskeyRow });
    expect(error?.code).toBe("42501");
  });

  it("refuses a viewer", async () => {
    const { client } = await signInClient(viewer);
    const { error } = await client.rpc("passkey_credential_remove", { p_credential: supervisorPasskeyRow });
    expect(error?.code).toBe("42501");
  });

  it("lets the firm's admin remove it through the console, with an audit row, and then it can never decide", async () => {
    const { proposalId } = await fileProposal();
    const issued = await begin(supervisorClient, proposalId, "decline");
    const removed = await post(`/console/approvals/passkeys/${supervisorPasskeyRow}/remove`, {}, adminCookie);
    expect(removed.status).toBe(303);
    const { data: row } = await service.from("passkey_credentials").select("removed_at").eq("id", supervisorPasskeyRow).single();
    expect((row as { removed_at: string | null }).removed_at).not.toBeNull();
    const { data: audit } = await service.from("audit_log").select("action").eq("entity_id", supervisorPasskeyRow).eq("action", "passkey.removed");
    expect(audit).toHaveLength(1);

    const attestation = await attestDecision(verifierKey, {
      challengeId: issued.challenge_id,
      challenge: issued.challenge,
      userId: supervisorId,
      firmId: harborId,
      proposalId,
      decision: "decline",
      credentialId: supervisorPasskey.credentialId,
      signCount: 0,
      assertionText: assertionText(),
    });
    const { error } = await supervisorClient.rpc("proposal_decide_signed", {
      p_challenge_id: issued.challenge_id,
      p_challenge: issued.challenge,
      p_credential_id: supervisorPasskey.credentialId,
      p_sign_count: 0,
      p_assertion: assertionText(),
      p_attestation: attestation,
    });
    expect(error).toMatchObject({ code: "42501", hint: "assertion_invalid" });
    const again = await supervisorClient.rpc("passkey_decision_begin", { p_proposal_id: proposalId, p_decision: "decline" });
    expect(again.error).toMatchObject({ code: "42501", hint: "passkey_missing" });
  });
});

describe("approval texts at send time", () => {
  it("skips a prepared text when the recipient turned texts off before it was sent", async () => {
    const saved = await supervisorClient.rpc("approval_text_setting_save", { p_firm_id: harborId, p_phone: "+15555550177", p_enabled: true });
    expect(saved.error).toBeNull();
    const { proposalId } = await fileProposal();
    const off = await supervisorClient.rpc("approval_text_setting_save", { p_firm_id: harborId, p_phone: "+15555550177", p_enabled: false });
    expect(off.error).toBeNull();
    const sent: TextMessage[] = [];
    await runApprovalJobs({
      database: service,
      sender: async (message) => {
        sent.push(message);
        return { ok: true };
      },
      appOrigin: "https://visitline.example",
      now: new Date(),
    });
    expect(sent.filter((message) => message.body.includes(proposalId))).toEqual([]);
    const { data } = await service.from("approval_texts").select("status, detail").eq("proposal_id", proposalId).single();
    expect(data).toEqual({ status: "skipped", detail: "texts_off" });
  });
});

describe("approval texts a run left in sending", () => {
  // The tests above leave waiting proposals on most of Harbor Ridge's
  // upcoming inspections, and each inspection holds one at a time, so they
  // are expired first, as the reminders suite does.
  beforeAll(async () => {
    const { error } = await service
      .from("proposals")
      .update({ status: "expired", decided_at: new Date().toISOString() })
      .eq("firm_id", harborId)
      .eq("status", "pending");
    expect(error).toBeNull();
  });

  it("go back to prepared if the send never started, and close as failed if it may have, so none is sent twice", async () => {
    const saved = await supervisorClient.rpc("approval_text_setting_save", { p_firm_id: harborId, p_phone: "+15555550178", p_enabled: true });
    expect(saved.error).toBeNull();
    const { proposalId: unstartedProposal } = await fileProposal();
    const { proposalId: startedProposal } = await fileProposal();
    const textOf = async (proposalId: string) =>
      (await service.from("approval_texts").select("id, status, detail, a2h_message_id").eq("proposal_id", proposalId).eq("user_id", supervisorId).single())
        .data as { id: string; status: string; detail: string | null; a2h_message_id: string };
    const unstarted = await textOf(unstartedProposal);
    const started = await textOf(startedProposal);
    expect(isUuidV7(unstarted.a2h_message_id)).toBe(true);
    const stuck = new Date(Date.now() - 11 * 60_000).toISOString();
    // As a run that stopped after claiming each one, before and after the send started.
    await service.from("approval_texts").update({ status: "sending", claimed_at: stuck }).eq("id", unstarted.id);
    await service.from("approval_texts").update({ status: "sending", claimed_at: stuck, send_started_at: stuck }).eq("id", started.id);

    const jobEnv = { ...appEnv, SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY } as WorkerEnv;
    await worker.scheduled({ cron: APPROVAL_JOBS_CRON } as ScheduledController, jobEnv);

    // The cron's sweep ran: no sender is wired, so the requeued text waits as prepared, and the other is closed.
    expect(await textOf(unstartedProposal)).toMatchObject({ status: "prepared", detail: null });
    expect(await textOf(startedProposal)).toMatchObject({ status: "failed", detail: "send_unconfirmed" });

    // A run with a sender sends the requeued text once, under its stored message id, and never the closed one.
    const sent: TextMessage[] = [];
    await runApprovalJobs({
      database: service,
      sender: async (message) => {
        sent.push(message);
        return { ok: true };
      },
      appOrigin: "https://visitline.example",
      now: new Date(),
    });
    expect(sent.filter((message) => message.body.includes(unstartedProposal))).toHaveLength(1);
    expect(sent.filter((message) => message.body.includes(startedProposal))).toEqual([]);
    expect((await textOf(unstartedProposal)).status).toBe("sent");
    expect((await textOf(startedProposal)).status).toBe("failed");
    await supervisorClient.rpc("approval_text_setting_save", { p_firm_id: harborId, p_phone: "+15555550178", p_enabled: false });
    await setAside(unstartedProposal);
    await setAside(startedProposal);
  });

  it("leaves a text claimed less than 10 minutes ago alone", async () => {
    const saved = await supervisorClient.rpc("approval_text_setting_save", { p_firm_id: harborId, p_phone: "+15555550179", p_enabled: true });
    expect(saved.error).toBeNull();
    const { proposalId } = await fileProposal();
    const { data } = await service.from("approval_texts").select("id").eq("proposal_id", proposalId).eq("user_id", supervisorId).single();
    const id = (data as { id: string }).id;
    await service.from("approval_texts").update({ status: "sending", claimed_at: new Date().toISOString() }).eq("id", id);
    const { error } = await service.rpc("sends_sweep_stuck");
    expect(error).toBeNull();
    const { data: after } = await service.from("approval_texts").select("status").eq("id", id).single();
    expect(after).toEqual({ status: "sending" });
    await supervisorClient.rpc("approval_text_setting_save", { p_firm_id: harborId, p_phone: "+15555550179", p_enabled: false });
    await setAside(proposalId);
  });
});
