// The verifier's stricter rules from the security review: attestation
// "none" only, no trailing bytes, no duplicate CBOR keys, keys that import,
// RSA limits, credential id lengths, strict DER, cross-origin values, and
// reserved flag bits. Each test fails if its rule is removed.
import { describe, expect, it } from "vitest";

import {
  coseToJwk,
  decodeCbor,
  decodeCborExactly,
  deriveChallenge,
  derToRawSignature,
  fromBase64Url,
  toBase64Url,
  verifyAssertion,
  verifyRegistration,
  type StoredCredential,
} from "../src/webauthn";
import { createSoftwareAuthenticator, encodeCbor, type CborInput, type RegistrationOptions } from "./software-authenticator";

const RELYING_PARTY = { id: "localhost", origin: "http://localhost:8793" };
const USER = "00000000-0000-4000-8000-0000000000a1";
const BUSINESS = "00000000-0000-4000-8000-000000000001";
const CHALLENGE = "expected-challenge";

const register = async (change: Partial<RegistrationOptions> = {}, seed = 1, authenticatorOptions = {}) => {
  const authenticator = await createSoftwareAuthenticator(seed, authenticatorOptions);
  const response = await authenticator.register({ challenge: CHALLENGE, origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id, ...change });
  return { authenticator, result: await verifyRegistration(response, { challenge: CHALLENGE, relyingParty: RELYING_PARTY }) };
};

const storedFrom = async (authenticatorOptions = {}) => {
  const { authenticator, result } = await register({}, 1, authenticatorOptions);
  if (!result.ok) throw new Error(result.reason);
  return { authenticator, stored: result.value as StoredCredential };
};

describe("registration accepts attestation none only", () => {
  it("accepts fmt none with an empty statement", async () => {
    expect((await register()).result.ok).toBe(true);
  });

  it("refuses another format", async () => {
    expect((await register({ fmt: "packed" })).result).toEqual({ ok: false, reason: "unsupported_attestation" });
  });

  it("refuses fmt none with a statement", async () => {
    const attStmt = new Map<CborInput, CborInput>([["sig", new Uint8Array([1, 2, 3])]]);
    expect((await register({ attStmt })).result).toEqual({ ok: false, reason: "unsupported_attestation" });
  });
});

describe("registration refuses extra or malformed bytes", () => {
  it("refuses bytes after the attestation object", async () => {
    expect((await register({ trailingAfterObject: [0x00] })).result).toEqual({ ok: false, reason: "malformed" });
  });

  it("refuses bytes after the COSE key when the extension flag is clear", async () => {
    expect((await register({ trailingAfterKey: [0xa0] })).result).toEqual({ ok: false, reason: "malformed" });
  });

  it("accepts an extensions map after the key when the extension flag is set", async () => {
    expect((await register({ trailingAfterKey: [0xa0], extraFlags: 0x80 })).result.ok).toBe(true);
  });

  it("refuses a CBOR map with a duplicate key", () => {
    expect(() => decodeCbor(Uint8Array.from([0xa2, 0x01, 0x02, 0x01, 0x03]))).toThrow(/duplicate/);
  });

  it.each([
    ["an item that ends early", [0x62, 0x61]],
    ["an indefinite length", [0x5f, 0x41, 0x00, 0xff]],
    ["an unsupported simple value", [0xf8, 0x20]],
    ["a map key that is itself a map", [0xa1, 0xa0, 0x01]],
  ])("refuses malformed CBOR: %s", (_name, bytes) => {
    expect(() => decodeCbor(Uint8Array.from(bytes))).toThrow();
  });

  it("decodeCborExactly refuses trailing bytes", () => {
    expect(() => decodeCborExactly(Uint8Array.from([0x01, 0x02]))).toThrow(/trailing/);
    expect(decodeCborExactly(Uint8Array.from([0x01]))).toBe(1);
  });

  it("refuses a reported credential id that differs from the one in the authenticator data", async () => {
    expect((await register({ reportedCredentialId: toBase64Url(new Uint8Array(20).fill(9)) })).result).toEqual({
      ok: false,
      reason: "malformed",
    });
  });

  it.each([
    [15, false],
    [16, true],
    [1023, true],
    [1024, false],
  ])("a credential id of %i bytes is accepted: %s", async (length, accepted) => {
    expect((await register({}, 1, { credentialIdLength: length })).result.ok).toBe(accepted);
  });

  it("refuses a registration without user presence", async () => {
    expect((await register({ userPresent: false })).result).toEqual({ ok: false, reason: "user_not_present" });
  });

  it("refuses reserved flag bits", async () => {
    expect((await register({ extraFlags: 0x02 })).result).toEqual({ ok: false, reason: "reserved_flags" });
    expect((await register({ extraFlags: 0x20 })).result).toEqual({ ok: false, reason: "reserved_flags" });
  });
});

describe("registration refuses bad keys", () => {
  const withCose = async (edit: (cose: Map<CborInput, CborInput>) => void, algorithm: "ES256" | "RS256" = "ES256") => {
    const authenticator = await createSoftwareAuthenticator(1, { algorithm });
    const cose = new Map(authenticator.cose);
    edit(cose);
    const response = await authenticator.register({ challenge: CHALLENGE, origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id, cose });
    return verifyRegistration(response, { challenge: CHALLENGE, relyingParty: RELYING_PARTY });
  };

  it("refuses a curve other than P-256", async () => {
    expect(await withCose((cose) => cose.set(-1, 2))).toEqual({ ok: false, reason: "unsupported_algorithm" });
  });

  it("refuses a coordinate of the wrong length", async () => {
    expect(await withCose((cose) => cose.set(-2, new Uint8Array(31).fill(1)))).toEqual({ ok: false, reason: "unsupported_algorithm" });
  });

  it("refuses a point that is not on the curve", async () => {
    expect(await withCose((cose) => cose.set(-3, new Uint8Array(32).fill(7)))).toEqual({ ok: false, reason: "bad_public_key" });
  });

  it("accepts an RS256 key with exponent 65537 and a 2,048-bit modulus", async () => {
    const result = await withCose(() => undefined, "RS256");
    expect(result.ok && result.value.algorithm).toBe(-257);
  });

  it("refuses an RSA exponent other than 65537", async () => {
    expect(await withCose((cose) => cose.set(-2, Uint8Array.from([3])), "RS256")).toEqual({ ok: false, reason: "unsupported_algorithm" });
  });

  it("refuses an RSA modulus under 2,048 bits", async () => {
    expect(await withCose((cose) => cose.set(-1, new Uint8Array(255).fill(0xff)), "RS256")).toEqual({
      ok: false,
      reason: "unsupported_algorithm",
    });
  });

  it("coseToJwk refuses an RSA modulus with a leading zero byte", () => {
    const modulus = new Uint8Array(257).fill(0xff);
    modulus[0] = 0;
    expect(coseToJwk(new Map<unknown, unknown>([[1, 3], [3, -257], [-1, modulus], [-2, Uint8Array.from([1, 0, 1])]]) as never)).toBeNull();
  });
});

describe("assertions", () => {
  const challenge = () =>
    deriveChallenge({ purpose: "decide", nonce: "n", userId: USER, businessId: "f", proposalId: "p", decision: "approve" });

  it("verifies an RS256 assertion end to end", async () => {
    const { authenticator, stored } = await storedFrom({ algorithm: "RS256" });
    const expected = await challenge();
    const assertion = await authenticator.assert({ challenge: expected, origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id });
    expect(await verifyAssertion(assertion, stored, { challenge: expected, relyingParty: RELYING_PARTY, userId: USER, businessId: BUSINESS })).toEqual({
      ok: true,
      value: { signCount: 0 },
    });
    const forged = { ...assertion, signature: toBase64Url(new Uint8Array(256).fill(1)) };
    expect(await verifyAssertion(forged, stored, { challenge: expected, relyingParty: RELYING_PARTY, userId: USER, businessId: BUSINESS })).toEqual({
      ok: false,
      reason: "bad_signature",
    });
  });

  it.each([
    ["the string true", "true"],
    ["the number 1", 1],
    ["null", null],
    ["true", true],
  ])("refuses crossOrigin set to %s", async (_name, value) => {
    const { authenticator, stored } = await storedFrom();
    const expected = await challenge();
    const assertion = await authenticator.assert({ challenge: expected, origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id, crossOrigin: value });
    expect(await verifyAssertion(assertion, stored, { challenge: expected, relyingParty: RELYING_PARTY, userId: USER, businessId: BUSINESS })).toEqual({
      ok: false,
      reason: "cross_origin",
    });
  });

  it("accepts crossOrigin absent or false", async () => {
    const { authenticator, stored } = await storedFrom();
    const expected = await challenge();
    for (const crossOrigin of [undefined, false]) {
      const assertion = await authenticator.assert({ challenge: expected, origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id, crossOrigin });
      expect((await verifyAssertion(assertion, stored, { challenge: expected, relyingParty: RELYING_PARTY, userId: USER, businessId: BUSINESS })).ok).toBe(true);
    }
  });

  it("refuses reserved flag bits", async () => {
    const { authenticator, stored } = await storedFrom();
    const expected = await challenge();
    for (const extraFlags of [0x02, 0x20]) {
      const assertion = await authenticator.assert({ challenge: expected, origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id, extraFlags });
      expect(await verifyAssertion(assertion, stored, { challenge: expected, relyingParty: RELYING_PARTY, userId: USER, businessId: BUSINESS })).toEqual({
        ok: false,
        reason: "reserved_flags",
      });
    }
  });

  it("refuses authenticator data with trailing bytes", async () => {
    const { authenticator, stored } = await storedFrom();
    const expected = await challenge();
    const assertion = await authenticator.assert({ challenge: expected, origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id });
    const longer = toBase64Url(Uint8Array.from([...fromBase64Url(assertion.authenticatorData)!, 0]));
    expect(
      await verifyAssertion({ ...assertion, authenticatorData: longer }, stored, { challenge: expected, relyingParty: RELYING_PARTY, userId: USER, businessId: BUSINESS }),
    ).toEqual({ ok: false, reason: "malformed" });
  });
});

describe("strict DER signatures", () => {
  const der = (r: number[], s: number[]) => Uint8Array.from([0x30, r.length + s.length + 4, 0x02, r.length, ...r, 0x02, s.length, ...s]);
  const big = (length: number, first = 0x11) => [first, ...new Array<number>(length - 1).fill(0x22)];

  it("accepts minimal 32-byte and 33-byte (sign byte) integers", () => {
    expect(derToRawSignature(der(big(32), big(32)))).toHaveLength(64);
    expect(derToRawSignature(der([0, ...big(32, 0x91)], big(31)))).toHaveLength(64);
  });

  it.each([
    ["a short buffer", Uint8Array.from([0x30, 0x00])],
    ["a zero-length integer", der([], big(32))],
    ["an unneeded leading zero", der([0, ...big(31)], big(32))],
    ["an over-long integer", der([0, ...big(33, 0x91)], big(32))],
    ["a negative integer", der(big(32, 0x91), big(32))],
    ["a zero integer", der([0], big(32))],
    ["a wrong sequence length", Uint8Array.from([...der(big(32), big(32)), 0])],
    ["a missing second integer", Uint8Array.from([0x30, 0x22, 0x02, 0x20, ...big(32)])],
  ])("refuses %s", (_name, bytes) => {
    expect(derToRawSignature(bytes)).toBeNull();
  });

  it("refuses an ES256 assertion whose signature has an unneeded leading zero", async () => {
    const { authenticator, stored } = await storedFrom();
    const expected = await deriveChallenge({ purpose: "decide", nonce: "n", userId: USER, businessId: "f", proposalId: "p", decision: "approve" });
    const assertion = await authenticator.assert({ challenge: expected, origin: RELYING_PARTY.origin, rpId: RELYING_PARTY.id });
    const signature = fromBase64Url(assertion.signature)!;
    // Pad r with a zero byte it doesn't need, adjusting the lengths.
    const rLength = signature[3]!;
    const r = Array.from(signature.subarray(4, 4 + rLength));
    const rest = Array.from(signature.subarray(4 + rLength));
    const padded = Uint8Array.from([0x30, signature[1]! + 1, 0x02, rLength + 1, 0, ...r, ...rest]);
    expect(
      await verifyAssertion({ ...assertion, signature: toBase64Url(padded) }, stored, { challenge: expected, relyingParty: RELYING_PARTY, userId: USER, businessId: BUSINESS }),
    ).toEqual({ ok: false, reason: "bad_signature" });
  });
});

describe("the encoder used by these tests", () => {
  it("round-trips a map", () => {
    const value = new Map<CborInput, CborInput>([["a", 1], [2, new Uint8Array([3])]]);
    expect(decodeCborExactly(encodeCbor(value))).toEqual(value);
  });
});
