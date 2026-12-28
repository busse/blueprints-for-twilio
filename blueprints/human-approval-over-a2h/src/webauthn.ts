// WebAuthn verification for passkey sign-off, on the Web Crypto API.
//
// The Worker checks every WebAuthn rule here. Postgres can't check an
// ECDSA or RSA signature, so the database trusts an attestation (an HMAC
// under a key it shares with the Worker) that this module produces only
// after an assertion passes. See supabase/migrations/
// 20261211300002_approvals.sql for the database half.
//
// Scope, on purpose:
// - ES256 (COSE -7) and RS256 (COSE -257), the two algorithms the browser
//   is offered. Every platform passkey provider supports ES256.
// - Attestation "none". The attestation statement isn't checked, because
//   the blueprint doesn't restrict which authenticator makes a passkey.
// - User verification is required: the authenticator must report that it
//   checked a PIN, a fingerprint, or a face, not only a tap.
//
// What this file does not check, and when a maintained library is the
// better choice, are in WRITEUP.md under "We verify WebAuthn ourselves".

import {
  COSE_ES256,
  coseToJwk,
  concatBytes,
  CREDENTIAL_ID_BYTES,
  decodeCborExactly,
  equalBytes,
  fromBase64Url,
  parseAuthenticatorData,
  sha256,
  toBase64Url,
  utf8,
  type AuthenticatorData,
  type CborValue,
  type CoseAlgorithm,
  type PublicKeyJwk,
} from "./cbor";

// The helpers moved to src/cbor.ts stay importable from here.
export {
  COSE_ES256,
  COSE_RS256,
  coseToJwk,
  CREDENTIAL_ID_BYTES,
  decodeCbor,
  decodeCborExactly,
  fromBase64Url,
  parseAuthenticatorData,
  toBase64Url,
  type AuthenticatorData,
  type CoseAlgorithm,
  type PublicKeyJwk,
} from "./cbor";

/** What the Worker knows about a registered passkey. */
export type StoredCredential = {
  readonly credentialId: string;
  readonly publicKey: PublicKeyJwk;
  readonly algorithm: CoseAlgorithm;
  readonly signCount: number;
};

/** Where the ceremony must have happened. */
export type RelyingParty = {
  /** The host name the passkey is scoped to, such as localhost. */
  readonly id: string;
  /** The exact origin the browser must report, such as http://localhost:8793. */
  readonly origin: string;
};

export type VerificationFailure =
  | "malformed"
  | "wrong_type"
  | "wrong_challenge"
  | "wrong_origin"
  | "cross_origin"
  | "wrong_relying_party"
  | "user_not_present"
  | "user_not_verified"
  | "unknown_credential"
  | "wrong_user"
  | "unsupported_algorithm"
  | "unsupported_attestation"
  | "bad_public_key"
  | "reserved_flags"
  | "bad_signature"
  | "counter_rollback";

export type Verified<Value> = { readonly ok: true; readonly value: Value } | { readonly ok: false; readonly reason: VerificationFailure };

const fail = <Value>(reason: VerificationFailure): Verified<Value> => ({ ok: false, reason });
/**
 * The WebAuthn user handle: the bytes of the person's UUID and the
 * business's, base64url. A device keeps one passkey per site and handle, so
 * with the person alone, a passkey for a second business would replace the
 * first one.
 */
export const userHandleOf = (userId: string, businessId: string): string => {
  const hex = `${userId}${businessId}`.replace(/-/g, "");
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new RangeError("not two UUIDs");
  return toBase64Url(Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16)));
};

// ------------------------------------------------------------ challenge

export type ChallengeBinding = {
  readonly purpose: "register" | "decide";
  readonly nonce: string;
  readonly userId: string;
  readonly businessId: string;
  readonly proposalId: string | null;
  readonly decision: "approve" | "decline" | null;
};

/**
 * The challenge the browser signs: base64url(SHA-256) of the purpose, the
 * database's nonce, the user, the business, the proposal, and the decision.
 * The SQL twin is passkey_challenge_for, and the two must agree.
 */
export const deriveChallenge = async (binding: ChallengeBinding): Promise<string> =>
  toBase64Url(
    await sha256(
      utf8(
        [
          `a2h-approval.passkey.${binding.purpose}.v1`,
          binding.nonce,
          binding.userId,
          binding.businessId,
          binding.proposalId ?? "",
          binding.decision ?? "",
        ].join("|"),
      ),
    ),
  );

// ------------------------------------------------------------ client data

/** `crossOrigin` is true unless the field is absent or exactly false. */
type ClientData = { type: string; challenge: string; origin: string; crossOrigin: boolean };

const parseClientData = (bytes: Uint8Array): ClientData | null => {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record["type"] !== "string" || typeof record["challenge"] !== "string" || typeof record["origin"] !== "string") {
      return null;
    }
    return {
      type: record["type"],
      challenge: record["challenge"],
      origin: record["origin"],
      crossOrigin: Object.hasOwn(record, "crossOrigin") && record["crossOrigin"] !== false,
    };
  } catch {
    return null;
  }
};

/** The checks registration and assertion share: type, challenge, origin, and the relying party. */
const checkCeremony = async (
  clientData: ClientData | null,
  authenticatorData: AuthenticatorData,
  expected: { type: "webauthn.create" | "webauthn.get"; challenge: string; relyingParty: RelyingParty },
): Promise<VerificationFailure | null> => {
  if (!clientData) return "malformed";
  if (clientData.type !== expected.type) return "wrong_type";
  if (!equalBytes(utf8(clientData.challenge), utf8(expected.challenge))) return "wrong_challenge";
  if (clientData.origin !== expected.relyingParty.origin) return "wrong_origin";
  if (clientData.crossOrigin) return "cross_origin";
  if (!equalBytes(authenticatorData.rpIdHash, await sha256(utf8(expected.relyingParty.id)))) return "wrong_relying_party";
  if (authenticatorData.reservedFlags) return "reserved_flags";
  if (!authenticatorData.userPresent) return "user_not_present";
  if (!authenticatorData.userVerified) return "user_not_verified";
  return null;
};

// ------------------------------------------------------------ registration

export type RegistrationResponse = {
  /** The credential's raw id, base64url, as the browser reported it. */
  readonly credentialId: string;
  readonly clientDataJSON: string;
  readonly attestationObject: string;
};

export type NewCredential = {
  readonly credentialId: string;
  readonly publicKey: PublicKeyJwk;
  readonly algorithm: CoseAlgorithm;
  readonly signCount: number;
};

export const verifyRegistration = async (
  response: RegistrationResponse,
  expected: { challenge: string; relyingParty: RelyingParty },
): Promise<Verified<NewCredential>> => {
  const clientDataBytes = fromBase64Url(response.clientDataJSON);
  const attestationBytes = fromBase64Url(response.attestationObject);
  if (!clientDataBytes || !attestationBytes) return fail("malformed");
  let authenticatorData: AuthenticatorData;
  let attestationObject: Map<CborValue, CborValue>;
  try {
    const value = decodeCborExactly(attestationBytes);
    if (!(value instanceof Map)) return fail("malformed");
    attestationObject = value;
    const authData = value.get("authData");
    if (!(authData instanceof Uint8Array)) return fail("malformed");
    authenticatorData = parseAuthenticatorData(authData);
  } catch {
    return fail("malformed");
  }
  // Attestation "none" only: the format must say so and carry no statement.
  const statement = attestationObject.get("attStmt");
  if (attestationObject.get("fmt") !== "none" || !(statement instanceof Map) || statement.size !== 0) {
    return fail("unsupported_attestation");
  }
  const problem = await checkCeremony(parseClientData(clientDataBytes), authenticatorData, {
    type: "webauthn.create",
    ...expected,
  });
  if (problem) return fail(problem);
  if (!authenticatorData.attested) return fail("malformed");
  const rawId = authenticatorData.attested.credentialId;
  if (rawId.length < CREDENTIAL_ID_BYTES.minimum || rawId.length > CREDENTIAL_ID_BYTES.maximum) return fail("malformed");
  const credentialId = toBase64Url(rawId);
  if (credentialId !== response.credentialId) return fail("malformed");
  const key = coseToJwk(authenticatorData.attested.publicKey);
  if (!key) return fail("unsupported_algorithm");
  // Importing refuses an EC point that isn't on the curve and a malformed RSA key.
  try {
    await importPublicKey(key.publicKey, key.algorithm);
  } catch {
    return fail("bad_public_key");
  }
  return { ok: true, value: { credentialId, ...key, signCount: authenticatorData.signCount } };
};

// ------------------------------------------------------------ assertion

export type AssertionResponse = {
  readonly credentialId: string;
  readonly clientDataJSON: string;
  readonly authenticatorData: string;
  readonly signature: string;
  /** base64url, or null when the authenticator returned none. */
  readonly userHandle: string | null;
};

/**
 * An ECDSA signature in ASN.1 DER, as WebAuthn sends it, to the 64-byte
 * r||s form Web Crypto verifies. Strict DER only: each integer is positive,
 * non-empty, at most 32 bytes after one sign byte, with no extra leading
 * zero, and nothing follows the sequence.
 */
export const derToRawSignature = (der: Uint8Array): Uint8Array | null => {
  let offset = 0;
  const readInteger = (): Uint8Array | null => {
    if (der[offset] !== 0x02) return null;
    const length = der[offset + 1];
    if (length === undefined || length === 0 || length > 33) return null;
    const value = der.subarray(offset + 2, offset + 2 + length);
    if (value.length !== length) return null;
    offset += 2 + length;
    if ((value[0]! & 0x80) !== 0) return null;
    if (length > 1 && value[0] === 0 && (value[1]! & 0x80) === 0) return null;
    const trimmed = value[0] === 0 && length > 1 ? value.subarray(1) : value;
    if (trimmed.length > 32 || trimmed.every((byte) => byte === 0)) return null;
    const padded = new Uint8Array(32);
    padded.set(trimmed, 32 - trimmed.length);
    return padded;
  };
  if (der.length < 8 || der[0] !== 0x30 || (der[1] ?? 0) + 2 !== der.length) return null;
  offset = 2;
  const r = readInteger();
  const s = readInteger();
  if (!r || !s || offset !== der.length) return null;
  return concatBytes(r, s);
};

const importPublicKey = (publicKey: PublicKeyJwk, algorithm: CoseAlgorithm): Promise<CryptoKey> =>
  algorithm === COSE_ES256
    ? crypto.subtle.importKey("jwk", { ...publicKey, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"])
    : crypto.subtle.importKey("jwk", { ...publicKey, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
        "verify",
      ]);

export const verifyAssertion = async (
  response: AssertionResponse,
  credential: StoredCredential,
  expected: { challenge: string; relyingParty: RelyingParty; userId: string; businessId: string },
): Promise<Verified<{ signCount: number }>> => {
  if (response.credentialId !== credential.credentialId) return fail("unknown_credential");
  const clientDataBytes = fromBase64Url(response.clientDataJSON);
  const authenticatorBytes = fromBase64Url(response.authenticatorData);
  const signatureBytes = fromBase64Url(response.signature);
  if (!clientDataBytes || !authenticatorBytes || !signatureBytes) return fail("malformed");
  let authenticatorData: AuthenticatorData;
  try {
    authenticatorData = parseAuthenticatorData(authenticatorBytes);
  } catch {
    return fail("malformed");
  }
  const problem = await checkCeremony(parseClientData(clientDataBytes), authenticatorData, {
    type: "webauthn.get",
    challenge: expected.challenge,
    relyingParty: expected.relyingParty,
  });
  if (problem) return fail(problem);
  if (response.userHandle !== null && response.userHandle !== "" && response.userHandle !== userHandleOf(expected.userId, expected.businessId)) {
    return fail("wrong_user");
  }

  const signed = concatBytes(authenticatorBytes, await sha256(clientDataBytes));
  let valid = false;
  try {
    const key = await importPublicKey(credential.publicKey, credential.algorithm);
    if (credential.algorithm === COSE_ES256) {
      const raw = derToRawSignature(signatureBytes);
      valid = raw !== null && (await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, raw as BufferSource, signed as BufferSource));
    } else {
      valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signatureBytes as BufferSource, signed as BufferSource);
    }
  } catch {
    return fail("bad_signature");
  }
  if (!valid) return fail("bad_signature");

  // A counter of 0 on both sides means the authenticator doesn't count,
  // as synced passkeys don't. Otherwise it must move forward.
  const next = authenticatorData.signCount;
  if ((next > 0 || credential.signCount > 0) && next <= credential.signCount) return fail("counter_rollback");
  return { ok: true, value: { signCount: next } };
};

// ------------------------------------------------------------ attestations for the database

const hmacHex = async (key: string, message: string): Promise<string> => {
  const imported = await crypto.subtle.importKey("raw", utf8(key) as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", imported, utf8(message) as BufferSource));
  return Array.from(mac, (byte) => byte.toString(16).padStart(2, "0")).join("");
};

/** The smallest verifier key the database accepts. */
export const VERIFIER_KEY_MINIMUM = 32;

/** The attestation passkey_registration_finish checks. Field order matches the SQL. */
export const attestRegistration = (
  verifierKey: string,
  fields: {
    challengeId: string;
    challenge: string;
    userId: string;
    businessId: string;
    credentialId: string;
    algorithm: CoseAlgorithm;
    signCount: number;
    publicKeyText: string;
  },
): Promise<string> =>
  hmacHex(
    verifierKey,
    [
      "a2h-approval.passkey.register.v1",
      fields.challengeId,
      fields.challenge,
      fields.userId,
      fields.businessId,
      fields.credentialId,
      String(fields.algorithm),
      String(fields.signCount),
      fields.publicKeyText,
    ].join("|"),
  );

/** The attestation proposal_decide_signed checks. Field order matches the SQL. */
export const attestDecision = (
  verifierKey: string,
  fields: {
    challengeId: string;
    challenge: string;
    userId: string;
    businessId: string;
    proposalId: string;
    decision: "approve" | "decline";
    credentialId: string;
    signCount: number;
    /** The verified assertion as the exact JSON text the database stores as the decision's evidence. */
    assertionText: string;
  },
): Promise<string> =>
  hmacHex(
    verifierKey,
    [
      "a2h-approval.passkey.decide.v1",
      fields.challengeId,
      fields.challenge,
      fields.userId,
      fields.businessId,
      fields.proposalId,
      fields.decision,
      fields.credentialId,
      String(fields.signCount),
      fields.assertionText,
    ].join("|"),
  );
