import { describe, expect, it } from "vitest";

import {
  attestDecision,
  attestRegistration,
  coseToJwk,
  decodeCbor,
  deriveChallenge,
  derToRawSignature,
  fromBase64Url,
  toBase64Url,
  userHandleOf,
  verifyAssertion,
  verifyRegistration,
  type StoredCredential,
} from "../src/webauthn";
import { createSoftwareAuthenticator, encodeCbor } from "./software-authenticator";

const RELYING_PARTY = { id: "localhost", origin: "http://localhost:8793" };
const USER = "00000000-0000-4000-8000-0000000000a1";
const BUSINESS = "00000000-0000-4000-8000-000000000001";
const OTHER_BUSINESS = "00000000-0000-4000-8000-000000000002";
const PROPOSAL = "00000000-0000-4000-8000-000000000141";
const OTHER_PROPOSAL = "00000000-0000-4000-8000-000000000142";

const decideChallenge = (overrides: Partial<{ nonce: string; businessId: string; proposalId: string; decision: "approve" | "decline" }> = {}) =>
  deriveChallenge({
    purpose: "decide",
    nonce: overrides.nonce ?? "nonce-one",
    userId: USER,
    businessId: overrides.businessId ?? BUSINESS,
    proposalId: overrides.proposalId ?? PROPOSAL,
    decision: overrides.decision ?? "approve",
  });

/** Registers a software passkey and returns it with the stored credential. */
const registered = async (seed = 1): Promise<{ authenticator: Awaited<ReturnType<typeof createSoftwareAuthenticator>>; stored: StoredCredential }> => {
  const authenticator = await createSoftwareAuthenticator(seed);
  const challenge = await deriveChallenge({ purpose: "register", nonce: "n", userId: USER, businessId: BUSINESS, proposalId: null, decision: null });
  const response = await authenticator.register({ challenge, origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id });
  const result = await verifyRegistration(response, { challenge, relyingParty: RELYING_PARTY });
  if (!result.ok) throw new Error(`registration failed: ${result.reason}`);
  return { authenticator, stored: { ...result.value } };
};

describe("encoding helpers", () => {
  it("round-trips base64url without padding", () => {
    const bytes = Uint8Array.from([0, 255, 62, 63, 1]);
    expect(toBase64Url(bytes)).not.toMatch(/[=+/]/);
    expect(fromBase64Url(toBase64Url(bytes))).toEqual(bytes);
    expect(fromBase64Url("not base64!")).toBeNull();
  });

  it("gives a person a different 32-byte user handle at each business, so one passkey never replaces another", () => {
    expect(fromBase64Url(userHandleOf(USER, BUSINESS))).toHaveLength(32);
    expect(userHandleOf(USER, BUSINESS)).not.toBe(userHandleOf(USER, OTHER_BUSINESS));
  });

  it("decodes CBOR maps with integer and text keys", () => {
    const encoded = encodeCbor(new Map<string | number, string | number>([[1, 2], ["fmt", "none"], [-3, -257]]));
    const { value } = decodeCbor(encoded);
    expect(value).toEqual(new Map<unknown, unknown>([[1, 2], ["fmt", "none"], [-3, -257]]));
  });

  it("converts a DER ECDSA signature to r||s", () => {
    const der = Uint8Array.from([0x30, 0x08, 0x02, 0x02, 0x00, 0x81, 0x02, 0x02, 0x01, 0x02]);
    const raw = derToRawSignature(der);
    expect(raw).toHaveLength(64);
    expect(raw?.[31]).toBe(0x81);
    expect(raw?.[62]).toBe(0x01);
    expect(derToRawSignature(Uint8Array.from([0x31, 0x00]))).toBeNull();
  });

  it("refuses a COSE key with an algorithm it wasn't offered", () => {
    expect(coseToJwk(new Map<unknown, unknown>([[1, 1], [3, -8]]) as never)).toBeNull();
  });
});

describe("the challenge", () => {
  it("changes with every value it is bound to", async () => {
    const base = await decideChallenge();
    expect(await decideChallenge()).toBe(base);
    expect(await decideChallenge({ nonce: "nonce-two" })).not.toBe(base);
    expect(await decideChallenge({ businessId: OTHER_BUSINESS })).not.toBe(base);
    expect(await decideChallenge({ proposalId: OTHER_PROPOSAL })).not.toBe(base);
    expect(await decideChallenge({ decision: "decline" })).not.toBe(base);
  });
});

describe("registration", () => {
  it("accepts a passkey made for this origin and returns its key", async () => {
    const { stored, authenticator } = await registered();
    expect(stored.credentialId).toBe(authenticator.credentialId);
    expect(stored.algorithm).toBe(-7);
    expect(stored.publicKey.kty).toBe("EC");
  });

  it.each([
    ["another origin", { origin: "https://elsewhere.example" }, "wrong_origin"],
    ["an assertion's type", { type: "webauthn.get" }, "wrong_type"],
    ["another relying party", { rpId: "elsewhere.example" }, "wrong_relying_party"],
    ["no user verification", { userVerified: false }, "user_not_verified"],
  ] as const)("refuses %s", async (_name, change, reason) => {
    const authenticator = await createSoftwareAuthenticator();
    const challenge = "expected-challenge";
    const response = await authenticator.register({ challenge, origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id, ...change });
    const result = await verifyRegistration(response, { challenge, relyingParty: RELYING_PARTY });
    expect(result).toEqual({ ok: false, reason });
  });

  it("refuses another challenge", async () => {
    const authenticator = await createSoftwareAuthenticator();
    const response = await authenticator.register({ challenge: "old", origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id });
    expect(await verifyRegistration(response, { challenge: "new", relyingParty: RELYING_PARTY })).toEqual({
      ok: false,
      reason: "wrong_challenge",
    });
  });
});

describe("the sign-off ceremony", () => {
  it("accepts a valid assertion", async () => {
    const { authenticator, stored } = await registered();
    const challenge = await decideChallenge();
    const assertion = await authenticator.assert({ challenge, origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id, signCount: 0 });
    expect(await verifyAssertion(assertion, stored, { challenge, relyingParty: RELYING_PARTY, userId: USER, businessId: BUSINESS })).toEqual({
      ok: true,
      value: { signCount: 0 },
    });
  });

  it("refuses a wrong origin", async () => {
    const { authenticator, stored } = await registered();
    const challenge = await decideChallenge();
    const assertion = await authenticator.assert({ challenge, origin: "https://phish.example", rpId: RELYING_PARTY.id });
    expect(await verifyAssertion(assertion, stored, { challenge, relyingParty: RELYING_PARTY, userId: USER, businessId: BUSINESS })).toEqual({
      ok: false,
      reason: "wrong_origin",
    });
  });

  it("refuses a replayed challenge: an old signature offered for a new challenge", async () => {
    const { authenticator, stored } = await registered();
    const old = await decideChallenge({ nonce: "spent" });
    const fresh = await decideChallenge({ nonce: "fresh" });
    const replayed = await authenticator.assert({ challenge: old, origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id });
    expect(await verifyAssertion(replayed, stored, { challenge: fresh, relyingParty: RELYING_PARTY, userId: USER, businessId: BUSINESS })).toEqual({
      ok: false,
      reason: "wrong_challenge",
    });
  });

  it("refuses a signature for another proposal", async () => {
    const { authenticator, stored } = await registered();
    const signedFor = await decideChallenge({ proposalId: OTHER_PROPOSAL });
    const expected = await decideChallenge();
    const assertion = await authenticator.assert({ challenge: signedFor, origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id });
    expect(await verifyAssertion(assertion, stored, { challenge: expected, relyingParty: RELYING_PARTY, userId: USER, businessId: BUSINESS })).toEqual({
      ok: false,
      reason: "wrong_challenge",
    });
  });

  it("refuses a signature bound to another business", async () => {
    const { authenticator, stored } = await registered();
    const signedFor = await decideChallenge({ businessId: OTHER_BUSINESS });
    const expected = await decideChallenge();
    const assertion = await authenticator.assert({ challenge: signedFor, origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id });
    expect(await verifyAssertion(assertion, stored, { challenge: expected, relyingParty: RELYING_PARTY, userId: USER, businessId: BUSINESS })).toEqual({
      ok: false,
      reason: "wrong_challenge",
    });
  });

  it("refuses a signature for the other decision", async () => {
    const { authenticator, stored } = await registered();
    const signedFor = await decideChallenge({ decision: "decline" });
    const expected = await decideChallenge({ decision: "approve" });
    const assertion = await authenticator.assert({ challenge: signedFor, origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id });
    expect((await verifyAssertion(assertion, stored, { challenge: expected, relyingParty: RELYING_PARTY, userId: USER, businessId: BUSINESS })).ok).toBe(false);
  });

  it("refuses a counter that goes backwards", async () => {
    const { authenticator, stored } = await registered();
    const challenge = await decideChallenge();
    const counted = { ...stored, signCount: 7 };
    for (const signCount of [7, 3]) {
      const assertion = await authenticator.assert({ challenge, origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id, signCount });
      expect(await verifyAssertion(assertion, counted, { challenge, relyingParty: RELYING_PARTY, userId: USER, businessId: BUSINESS })).toEqual({
        ok: false,
        reason: "counter_rollback",
      });
    }
    const forward = await authenticator.assert({ challenge, origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id, signCount: 8 });
    expect(await verifyAssertion(forward, counted, { challenge, relyingParty: RELYING_PARTY, userId: USER, businessId: BUSINESS })).toEqual({
      ok: true,
      value: { signCount: 8 },
    });
  });

  it("refuses a signature from another passkey", async () => {
    const { stored } = await registered(1);
    const intruder = await createSoftwareAuthenticator(2);
    const challenge = await decideChallenge();
    const assertion = await intruder.assert({
      challenge,
      origin: RELYING_PARTY.origin,
      rpId: RELYING_PARTY.id,
      credentialId: stored.credentialId,
    });
    expect(await verifyAssertion(assertion, stored, { challenge, relyingParty: RELYING_PARTY, userId: USER, businessId: BUSINESS })).toEqual({
      ok: false,
      reason: "bad_signature",
    });
  });

  it.each([
    ["a registration's type", { type: "webauthn.create" }, "wrong_type"],
    ["another relying party", { rpId: "elsewhere.example" }, "wrong_relying_party"],
    ["no user presence", { userPresent: false }, "user_not_present"],
    ["no user verification", { userVerified: false }, "user_not_verified"],
    ["a cross-origin frame", { crossOrigin: true }, "cross_origin"],
    ["another user's handle", { userHandle: userHandleOf("00000000-0000-4000-8000-0000000000b2", BUSINESS) }, "wrong_user"],
  ] as const)("refuses %s", async (_name, change, reason) => {
    const { authenticator, stored } = await registered();
    const challenge = await decideChallenge();
    const assertion = await authenticator.assert({ challenge, origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id, ...change });
    expect(await verifyAssertion(assertion, stored, { challenge, relyingParty: RELYING_PARTY, userId: USER, businessId: BUSINESS })).toEqual({
      ok: false,
      reason,
    });
  });

  it("accepts the user's own handle", async () => {
    const { authenticator, stored } = await registered();
    const challenge = await decideChallenge();
    const assertion = await authenticator.assert({ challenge, origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id, userHandle: userHandleOf(USER, BUSINESS) });
    expect((await verifyAssertion(assertion, stored, { challenge, relyingParty: RELYING_PARTY, userId: USER, businessId: BUSINESS })).ok).toBe(true);
  });
});

describe("attestations for the database", () => {
  const fields = {
    challengeId: "c",
    challenge: "x",
    userId: USER,
    businessId: BUSINESS,
    proposalId: PROPOSAL,
    decision: "approve" as const,
    credentialId: "cred",
    signCount: 0,
    assertionText: "{}",
  };

  it("are HMAC-SHA256 in lowercase hex and change with every field", async () => {
    const key = "k".repeat(32);
    const base = await attestDecision(key, fields);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(await attestDecision(key, { ...fields, businessId: OTHER_BUSINESS })).not.toBe(base);
    expect(await attestDecision(key, { ...fields, challenge: "y" })).not.toBe(base);
    expect(await attestDecision(key, { ...fields, signCount: 1 })).not.toBe(base);
    expect(await attestDecision(key, { ...fields, assertionText: '{"signature":"x"}' })).not.toBe(base);
    expect(await attestDecision("j".repeat(32), fields)).not.toBe(base);
  });

  it("match the message format the database rebuilds", async () => {
    const key = "k".repeat(32);
    const message = `a2h-approval.passkey.decide.v1|c|x|${USER}|${BUSINESS}|${PROPOSAL}|approve|cred|0|{}`;
    const expected = await crypto.subtle
      .importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
      .then((imported) => crypto.subtle.sign("HMAC", imported, new TextEncoder().encode(message)))
      .then((mac) => Buffer.from(mac).toString("hex"));
    expect(await attestDecision(key, fields)).toBe(expected);
    const registration = await attestRegistration(key, {
      challengeId: "c",
      challenge: "x",
      userId: USER,
      businessId: BUSINESS,
      credentialId: "cred",
      algorithm: -7,
      signCount: 0,
      publicKeyText: "{}",
    });
    expect(registration).toMatch(/^[0-9a-f]{64}$/);
  });
});
