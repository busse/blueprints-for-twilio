// The claim, against real Postgres behind Supabase Auth (this blueprint's
// own local stack). A request outside policy becomes a proposal, and only
// a supervisor's verified passkey assertion decides it:
//
// - A decision without a valid passkey assertion is refused by the
//   database itself, whatever path calls it, and not only by the page.
// - A challenge is single use, and bound to one proposal, one decision,
//   one person, and one business.
// - Two concurrent requests with the same assertion decide once.
// - The person who filed a proposal can't decide it.
// - A proposal past its deadline takes its default, decline.
//
// The passkey is a software authenticator that signs real ES256
// assertions. The Worker's routes run in Node through app.request, with
// the same code wrangler dev runs.
import { createHmac, randomBytes } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { LOCAL } from "../scripts/local";
import { answerCustomer } from "../src/assistant";
import { app, expireDueProposals } from "../src/app";
import { beginDecision, finishDecision, type Decision } from "../src/signoff";
import { deriveChallenge, verifyAssertion, type PublicKeyJwk } from "../src/webauthn";
import {
  cleanSlate,
  config,
  env,
  extraVisit,
  fileProposal,
  ORIGIN,
  proposalRow,
  registerPasskey,
  RP_ID,
  sameSession,
  saturdaySlot,
  service,
  signIn,
  visitStart,
  type Person,
} from "./helpers";
import type { SoftwareAuthenticator } from "./software-authenticator";

let assistant: Person;
let leopold: Person;
let philippa: Person;
let agathe: Person;
let cosmo: Person;
let ione: Person;

beforeAll(async () => {
  assistant = await signIn({ email: LOCAL.agentEmail, password: LOCAL.agentPassword });
  leopold = await signIn(LOCAL.people.leopold);
  philippa = await signIn(LOCAL.people.philippa);
  agathe = await signIn(LOCAL.people.agathe);
  cosmo = await signIn(LOCAL.people.cosmo);
  ione = await signIn(LOCAL.people.ione);
});

beforeEach(cleanSlate);
// The last test's rows would get in a person's way when they go back to the app.
afterAll(cleanSlate);

const callerOf = (person: Person, business: string = LOCAL.quillfeather) => ({ userId: person.userId, businessId: business });

/** Starts a sign-off and has the passkey sign the challenge, as the browser would. */
const signedFor = async (person: Person, authenticator: SoftwareAuthenticator, proposal: string, decision: Decision, signCount = 1) => {
  const begun = await beginDecision(person.client, config, callerOf(person), proposal, decision);
  if (!begun.ok) throw new Error(`sign-off did not start: ${JSON.stringify(begun.problem)}`);
  const assertion = await authenticator.assert({ challenge: begun.value.challenge, origin: ORIGIN, rpId: RP_ID, signCount });
  return { ceremony: begun.value, form: { challengeId: begun.value.challengeId, nonce: begun.value.nonce, assertion } };
};

/** An attestation made with the verifier key, as only the Worker can. Lets a test reach the database's own checks. */
const attestationFor = (fields: string[]): string => createHmac("sha256", LOCAL.verifierKey).update(fields.join("|"), "utf8").digest("hex");

const cookieOf = async (person: { email: string; password: string }): Promise<string> => {
  const response = await app.request("/login", { method: "POST", body: new URLSearchParams(person) }, env);
  expect(response.status).toBe(303);
  return (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
};

const field = (page: string, name: string): string => new RegExp(`name="${name}" value="([^"]*)"`).exec(page)?.[1] ?? "";
const attribute = (page: string, name: string): string => new RegExp(`${name}="([^"]*)"`).exec(page)?.[1] ?? "";
const post = (path: string, cookie: string, fields: Record<string, string> = {}) =>
  app.request(path, { method: "POST", headers: { cookie, origin: ORIGIN }, body: new URLSearchParams(fields) }, env);

describe("a weekend request becomes a proposal that only a passkey can decide", () => {
  it("files the proposal from the customer's text, and a supervisor approves it through the Worker's pages with a passkey", async () => {
    const reply = await answerCustomer(assistant.client, { from: LOCAL.customerPhone, message: "Could you come Saturday at 10am instead?", timeZone: LOCAL.timeZone, now: new Date() });
    expect(reply).toMatch(/I've asked a supervisor, who has until .* to decide/);
    const { data: filed } = await service.from("proposals").select("id, status, rules, default_outcome, evidence").single();
    expect(filed).toMatchObject({ status: "pending", rules: ["weekend"], default_outcome: "decline" });

    const cookie = await cookieOf(LOCAL.people.leopold);
    const authenticator = await registerPasskey(leopold);
    const signPage = await (await post(`/approvals/${filed!.id}/approve/sign`, cookie)).text();
    const assertion = await authenticator.assert({ challenge: attribute(signPage, "data-challenge"), origin: ORIGIN, rpId: RP_ID, signCount: 1 });
    const decided = await post(`/approvals/${filed!.id}/approve`, cookie, {
      challenge_id: field(signPage, "challenge_id"),
      nonce: field(signPage, "nonce"),
      credential_id: assertion.credentialId,
      client_data: assertion.clientDataJSON,
      authenticator_data: assertion.authenticatorData,
      signature: assertion.signature,
      user_handle: "",
    });
    expect(decided.status).toBe(303);

    const row = await proposalRow(filed!.id);
    expect(row.status).toBe("approved");
    expect(row.decided_by).toBe(leopold.userId);
    expect(row.decided_credential_id).not.toBeNull();
    expect(new Date(await visitStart()).getUTCDay()).toBe(6);
    expect(await answerCustomer(assistant.client, { from: LOCAL.customerPhone, message: "What happened to my request?", timeZone: LOCAL.timeZone, now: new Date() })).toMatch(/was approved by a supervisor/);

    // The A2H RESPONSE carries the assertion as evidence, and anyone with the passkey's public key can check it later.
    const messages = (await (await app.request(`/approvals/${filed!.id}/a2h`, { headers: { cookie } }, env)).json()) as {
      request: { message_id: string; interaction_id: string };
      response: { responds_to: string; decision: string; evidence: { proof: typeof assertion } };
    };
    expect(messages.response).toMatchObject({ decision: "APPROVE", responds_to: messages.request.message_id });
    const { data: key } = await service.from("passkey_credentials").select("credential_id, public_key, algorithm").single();
    // The challenge is rebuilt from the stored nonce, so the check shows which decision was signed.
    const challenge = await deriveChallenge({
      purpose: "decide", nonce: row["decided_nonce"] as string, userId: leopold.userId, businessId: LOCAL.quillfeather, proposalId: filed!.id as string, decision: "approve",
    });
    const recheck = await verifyAssertion(
      messages.response.evidence.proof,
      { credentialId: key!.credential_id as string, publicKey: key!.public_key as PublicKeyJwk, algorithm: -7, signCount: 0 },
      { challenge, relyingParty: { id: RP_ID, origin: ORIGIN }, userId: leopold.userId, businessId: LOCAL.quillfeather },
    );
    expect(recheck.ok).toBe(true);
  });

  it("refuses at the database a decision with no valid passkey assertion, even with a live session and a live challenge", async () => {
    const proposal = await fileProposal(assistant);
    const authenticator = await registerPasskey(leopold);
    const { ceremony } = await signedFor(leopold, authenticator, proposal, "approve");
    const call = (attestation: string | null, assertion = "{}") =>
      leopold.client.rpc("proposal_decide_signed", {
        p_challenge_id: ceremony.challengeId,
        p_challenge: ceremony.challenge,
        p_credential_id: authenticator.credentialId,
        p_sign_count: 1,
        p_assertion: assertion,
        p_attestation: attestation,
      });
    for (const attestation of [null, "", "0".repeat(64), randomBytes(32).toString("hex"), createHmac("sha256", "a-key-the-worker-never-held-0000000").update("x").digest("hex")]) {
      const { error } = await call(attestation);
      expect(error?.code, String(attestation)).toBe("42501");
      expect(error?.hint).toBe("attestation_mismatch");
    }
    // An attestation over a different assertion than the one stored is refused too.
    const fields = ["a2h-approval.passkey.decide.v1", ceremony.challengeId, ceremony.challenge, leopold.userId, LOCAL.quillfeather, proposal, "approve", authenticator.credentialId, "1"];
    expect((await call(attestationFor([...fields, '{"signature":"other"}']), '{"signature":"stored"}')).error?.hint).toBe("attestation_mismatch");

    // No other path decides: no session-only function, no direct write, and a CHECK refuses a decision that names no passkey.
    expect((await leopold.client.rpc("proposal_decide", { p_proposal_id: proposal, p_decision: "approve" })).error).not.toBeNull();
    expect((await leopold.client.from("proposals").update({ status: "approved" }).eq("id", proposal)).error?.code).toBe("42501");
    const forced = await service.from("proposals").update({ status: "approved", decided_at: new Date().toISOString(), decided_by: leopold.userId }).eq("id", proposal);
    expect(forced.error?.code).toBe("23514");

    // The page path refuses a signature that doesn't verify, and records nothing.
    const { form } = await signedFor(leopold, authenticator, proposal, "approve");
    const tampered = { ...form, assertion: { ...form.assertion, signature: Buffer.from("not a signature").toString("base64url") } };
    const result = await finishDecision(leopold.client, config, callerOf(leopold), proposal, "approve", tampered);
    expect(result).toMatchObject({ ok: false, problem: { kind: "verification" } });
    expect((await proposalRow(proposal)).status).toBe("pending");
  });

  it("spends a challenge once, even for a passkey whose counter stays at 0", async () => {
    // Synced passkeys report a counter of 0, so the counter check can't catch a replay. The challenge can.
    const proposal = await fileProposal(assistant);
    const authenticator = await registerPasskey(leopold);
    const { form } = await signedFor(leopold, authenticator, proposal, "decline", 0);
    expect((await finishDecision(leopold.client, config, callerOf(leopold), proposal, "decline", form)).ok).toBe(true);
    const replayed = await finishDecision(leopold.client, config, callerOf(leopold), proposal, "decline", form);
    expect(replayed).toMatchObject({ ok: false, problem: { kind: "database", error: { code: "VL005" } } });
    const { count } = await service.from("audit_log").select("id", { count: "exact", head: true }).eq("action", "proposal.declined");
    expect(count).toBe(1);
  });

  it("binds a challenge to one proposal and one decision", async () => {
    const first = await fileProposal(assistant);
    const second = await fileProposal(assistant, await extraVisit());
    const authenticator = await registerPasskey(leopold);
    const { form } = await signedFor(leopold, authenticator, first, "approve");
    // The same signed challenge, pointed at the other proposal or the other decision.
    expect(await finishDecision(leopold.client, config, callerOf(leopold), second, "approve", form)).toMatchObject({ ok: false, problem: { reason: "wrong_challenge" } });
    expect(await finishDecision(leopold.client, config, callerOf(leopold), first, "decline", form)).toMatchObject({ ok: false, problem: { reason: "wrong_challenge" } });
    // At the database, the challenge row names the proposal and the decision, so an attestation for anything else doesn't match.
    const { ceremony } = await signedFor(leopold, authenticator, first, "approve", 2);
    for (const [proposal, decision] of [[second, "approve"], [first, "decline"]] as const) {
      const fields = ["a2h-approval.passkey.decide.v1", ceremony.challengeId, ceremony.challenge, leopold.userId, LOCAL.quillfeather, proposal, decision, authenticator.credentialId, "3", "{}"];
      const { error } = await leopold.client.rpc("proposal_decide_signed", {
        p_challenge_id: ceremony.challengeId, p_challenge: ceremony.challenge, p_credential_id: authenticator.credentialId, p_sign_count: 3, p_assertion: "{}", p_attestation: attestationFor(fields),
      });
      expect(error?.hint).toBe("attestation_mismatch");
    }
    expect((await proposalRow(first)).status).toBe("pending");
    expect((await proposalRow(second)).status).toBe("pending");
  });

  it("binds a challenge to one person", async () => {
    const proposal = await fileProposal(assistant);
    const leopoldKey = await registerPasskey(leopold, LOCAL.quillfeather, 1);
    const philippaKey = await registerPasskey(philippa, LOCAL.quillfeather, 2);
    const { ceremony } = await signedFor(leopold, leopoldKey, proposal, "approve");
    // Philippa, an admin of the same business, holds Leopold's challenge id and a correct attestation for her own passkey.
    const fields = ["a2h-approval.passkey.decide.v1", ceremony.challengeId, ceremony.challenge, philippa.userId, LOCAL.quillfeather, proposal, "approve", philippaKey.credentialId, "1", "{}"];
    const { error } = await philippa.client.rpc("proposal_decide_signed", {
      p_challenge_id: ceremony.challengeId, p_challenge: ceremony.challenge, p_credential_id: philippaKey.credentialId, p_sign_count: 1, p_assertion: "{}", p_attestation: attestationFor(fields),
    });
    expect(error?.code).toBe("VL005");
    // And Leopold's challenge can't be spent with Philippa's passkey.
    const { error: borrowed } = await leopold.client.rpc("proposal_decide_signed", {
      p_challenge_id: ceremony.challengeId, p_challenge: ceremony.challenge, p_credential_id: philippaKey.credentialId, p_sign_count: 1, p_assertion: "{}", p_attestation: "00",
    });
    expect(borrowed?.hint).toBe("assertion_invalid");
    expect((await proposalRow(proposal)).status).toBe("pending");
  });

  it("binds a challenge and a passkey to one business", async () => {
    const proposal = await fileProposal(assistant);
    // Agathe Merrow supervises both businesses, with a passkey in each.
    const quillfeatherKey = await registerPasskey(agathe, LOCAL.quillfeather, 3);
    const brackenfordKey = await registerPasskey(agathe, LOCAL.brackenford, 4);
    const { ceremony } = await signedFor(agathe, quillfeatherKey, proposal, "approve");
    const fields = ["a2h-approval.passkey.decide.v1", ceremony.challengeId, ceremony.challenge, agathe.userId, LOCAL.quillfeather, proposal, "approve", brackenfordKey.credentialId, "1", "{}"];
    const { error } = await agathe.client.rpc("proposal_decide_signed", {
      p_challenge_id: ceremony.challengeId, p_challenge: ceremony.challenge, p_credential_id: brackenfordKey.credentialId, p_sign_count: 1, p_assertion: "{}", p_attestation: attestationFor(fields),
    });
    expect(error?.hint).toBe("assertion_invalid");
    // Finishing a Quillfeather sign-off as her Brackenford self finds no Quillfeather passkey there.
    const wrongBusiness = await finishDecision(agathe.client, config, callerOf(agathe, LOCAL.brackenford), proposal, "approve", (await signedFor(agathe, quillfeatherKey, proposal, "approve", 2)).form);
    expect(wrongBusiness).toMatchObject({ ok: false, problem: { kind: "unknown_passkey" } });
    // Cosmo Varga, of Brackenford only, can't even see the proposal.
    expect((await cosmo.client.rpc("passkey_decision_begin", { p_proposal: proposal, p_decision: "approve" })).error?.code).toBe("P0002");
    expect((await proposalRow(proposal)).status).toBe("pending");
  });

  it("lets exactly one of two concurrent requests with the same assertion decide", async () => {
    const proposal = await fileProposal(assistant);
    const authenticator = await registerPasskey(leopold);
    // A counter of 0, as synced passkeys report, so the Worker's counter check
    // can't stop the second request and only the database's lock on the
    // challenge decides which one wins.
    const { form } = await signedFor(leopold, authenticator, proposal, "approve", 0);
    const results = await Promise.all([
      finishDecision(sameSession(leopold), config, callerOf(leopold), proposal, "approve", form),
      finishDecision(sameSession(leopold), config, callerOf(leopold), proposal, "approve", form),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    const loser = results.find((result) => !result.ok);
    expect(loser).toMatchObject({ ok: false, problem: { kind: "database", error: { code: "VL005" } } });
    const { count } = await service.from("audit_log").select("id", { count: "exact", head: true }).eq("action", "proposal.approved");
    expect(count).toBe(1);
  });

  it("never lets the person who filed a proposal decide it", async () => {
    await registerPasskey(agathe, LOCAL.quillfeather, 5);
    const proposal = await fileProposal(agathe);
    for (const decision of ["approve", "decline"] as const) {
      const begun = await beginDecision(agathe.client, config, callerOf(agathe), proposal, decision);
      expect(begun).toMatchObject({ ok: false, problem: { error: { code: "42501", hint: "own_proposal" } } });
    }
    const page = await (await app.request(`/approvals/${proposal}`, { headers: { cookie: await cookieOf(LOCAL.people.agathe) } }, env)).text();
    expect(page).toContain("You filed this proposal");
    expect(page).not.toContain("/approve/sign");
  });

  it("refuses to approve when the visit moved after the proposal was filed, and still lets it be declined", async () => {
    const proposal = await fileProposal(assistant);
    const authenticator = await registerPasskey(leopold);
    const moved = new Date((await visitStart()) + 60_000).toISOString();
    const { data: visit } = await service.from("visits").select("ends_at").eq("id", LOCAL.visit).single();
    const movedEnd = new Date(Date.parse((visit as { ends_at: string }).ends_at) + 60_000).toISOString();
    expect((await service.from("visits").update({ starts_at: moved, ends_at: movedEnd }).eq("id", LOCAL.visit)).error).toBeNull();
    const approval = await signedFor(leopold, authenticator, proposal, "approve");
    expect(await finishDecision(leopold.client, config, callerOf(leopold), proposal, "approve", approval.form)).toMatchObject({ ok: false, problem: { error: { code: "VL015" } } });
    expect(await visitStart()).toBe(Date.parse(moved));
    expect((await proposalRow(proposal)).status).toBe("pending");
    const decline = await signedFor(leopold, authenticator, proposal, "decline", 2);
    expect((await finishDecision(leopold.client, config, callerOf(leopold), proposal, "decline", decline.form)).ok).toBe(true);
  });

  it("applies the default, decline, to a proposal past its deadline, and refuses a sign-off started before it", async () => {
    const proposal = await fileProposal(assistant);
    const bookedFor = await visitStart();
    const authenticator = await registerPasskey(leopold);
    const { form } = await signedFor(leopold, authenticator, proposal, "approve");
    await service.from("proposals").update({ expires_at: new Date(Date.now() - 1_000).toISOString() }).eq("id", proposal);

    expect(await finishDecision(leopold.client, config, callerOf(leopold), proposal, "approve", form)).toMatchObject({ ok: false, problem: { error: { code: "VL003" } } });
    expect(await beginDecision(leopold.client, config, callerOf(leopold), proposal, "approve")).toMatchObject({ ok: false, problem: { error: { code: "VL003" } } });
    expect(await answerCustomer(assistant.client, { from: LOCAL.customerPhone, message: "Any news?", timeZone: LOCAL.timeZone, now: new Date() })).toMatch(/got no decision by its deadline/);

    expect(await expireDueProposals({ ...env, SUPABASE_SERVICE_ROLE_KEY: LOCAL.stack().serviceRoleKey })).toBe(1);
    const row = await proposalRow(proposal);
    expect(row).toMatchObject({ status: "expired", default_outcome: "decline", decided_by: null, decided_credential_id: null });
    expect(await visitStart()).toBe(bookedFor);
    const { data: audit } = await service.from("audit_log").select("actor_id").eq("action", "proposal.expired").single();
    expect(audit?.actor_id).toBeNull();
    // A business can't make the default approval.
    expect((await service.from("business_policies").update({ expiry_outcome: "approve" }).eq("business_id", LOCAL.quillfeather)).error?.code).toBe("23514");
  });

  it("refuses a signature counter that went backwards, and a removed passkey", async () => {
    const earlier = await fileProposal(assistant, await extraVisit());
    const proposal = await fileProposal(assistant);
    const authenticator = await registerPasskey(leopold);
    const first = await signedFor(leopold, authenticator, earlier, "approve", 5);
    expect((await finishDecision(leopold.client, config, callerOf(leopold), earlier, "approve", first.form)).ok).toBe(true);
    const rolledBack = await finishDecision(leopold.client, config, callerOf(leopold), proposal, "approve", (await signedFor(leopold, authenticator, proposal, "approve", 4)).form);
    expect(rolledBack).toMatchObject({ ok: false, problem: { reason: "counter_rollback" } });

    const { data: key } = await leopold.client.from("passkey_credentials").select("id").single();
    const { form } = await signedFor(leopold, authenticator, proposal, "approve", 6);
    expect((await leopold.client.rpc("passkey_credential_remove", { p_credential: key!.id })).error).toBeNull();
    expect(await finishDecision(leopold.client, config, callerOf(leopold), proposal, "approve", form)).toMatchObject({ ok: false, problem: { kind: "unknown_passkey" } });
    expect(await beginDecision(leopold.client, config, callerOf(leopold), proposal, "approve")).toMatchObject({ ok: false, problem: { error: { hint: "passkey_missing" } } });
    expect((await proposalRow(proposal)).status).toBe("pending");
  });

  it("shows a supervisor everything they sign: how long the visit is, every piece of evidence, and who filed it", async () => {
    const slot = saturdaySlot();
    const { data: id, error } = await ione.client.rpc("proposal_create", {
      p_visit: LOCAL.visit, p_starts: slot.starts, p_ends: new Date(Date.parse(slot.starts) + 12 * 3_600_000).toISOString(),
      p_recommendation: "approve", p_evidence: { surcharge_dollars: 500, warnings: ["needs two people"] },
    });
    expect(error).toBeNull();
    await registerPasskey(leopold);
    const cookie = await cookieOf(LOCAL.people.leopold);
    const page = await (await app.request(`/approvals/${id}`, { headers: { cookie } }, env)).text();
    expect(page).toContain("500");
    expect(page).toContain("needs two people");
    expect(page).toContain("Ione Petrakis filed this");
    const length = /Requested<\/dt><dd>Saturday, [^<]* at \d+:00am to \d+:00pm/;
    expect(page).toMatch(length);
    const signoff = await (await post(`/approvals/${id}/approve/sign`, cookie)).text();
    expect(signoff).toMatch(length);
    for (const shown of ["500", "needs two people", "Ione Petrakis filed this", "The new time is on a weekend"]) expect(signoff).toContain(shown);
  });

  it("lets a supervisor of two businesses act for one at a time, and nobody choose a business they don't belong to", async () => {
    const proposal = await fileProposal(cosmo, LOCAL.brackenfordVisit);
    const cookie = await cookieOf(LOCAL.people.agathe);
    const open = (chosen: string, who = cookie) => app.request(`/approvals/${proposal}`, { headers: { cookie: `${who}; ${chosen}` } }, env);
    const choice = await post("/business", cookie, { business: LOCAL.brackenford });
    const chosen = (choice.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const [first, second] = [await open("other=1"), await open(chosen)];
    // Her two memberships are the same age, so the lower business id is first: Quillfeather.
    expect(first.status).toBe(404);
    expect(second.status).toBe(200);
    expect(await second.text()).toContain("Agathe Merrow, Brackenford Gutter Works");
    expect((await open(chosen, await cookieOf(LOCAL.people.leopold))).status).toBe(404);
  });

  it("answers a post with no form and a broken cookie with a page, never a bare error", async () => {
    const cookie = await cookieOf(LOCAL.people.leopold);
    expect((await app.request("/login", { method: "POST" }, env)).status).toBe(403);
    expect((await app.request("/passkeys", { method: "POST", headers: { cookie } }, env)).status).toBe(409);
    expect((await app.request("/approvals", { headers: { cookie: "approval-access=a%0Ab" } }, env)).status).toBe(302);
    expect(await (await app.request("/nope", {}, env)).text()).toContain("There is no page at this address");
    const down = await app.request("/login", { method: "POST", body: new URLSearchParams(LOCAL.people.leopold) }, { ...env, SUPABASE_URL: "http://127.0.0.1:1" });
    expect(down.status).toBe(503);
  });

  it("offers no approval once the visit has changed since the request", async () => {
    const proposal = await fileProposal(assistant);
    await registerPasskey(leopold);
    const cookie = await cookieOf(LOCAL.people.leopold);
    const open = async () => (await app.request(`/approvals/${proposal}`, { headers: { cookie } }, env)).text();
    expect(await open()).toContain("Approve proposal");
    const { data: visit } = await service.from("visits").select("starts_at, ends_at").eq("id", LOCAL.visit).single();
    const later = (iso: string) => new Date(Date.parse(iso) + 3_600_000).toISOString();
    await service.from("visits").update({ starts_at: later(visit?.starts_at as string), ends_at: later(visit?.ends_at as string) }).eq("id", LOCAL.visit);
    const moved = await open();
    expect(moved).toContain("can only be declined");
    expect(moved).not.toContain("Approve proposal");
    expect(moved).toContain("Decline proposal");
    await service.from("visits").update({ status: "cancelled" }).eq("id", LOCAL.visit);
    expect(await open()).toContain("The visit was cancelled after this request was filed");
  });
});
