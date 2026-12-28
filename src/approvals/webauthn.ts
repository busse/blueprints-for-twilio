// WebAuthn verification for passkey sign-off, on the Web Crypto API.
//
// The Worker checks every WebAuthn rule here. Postgres can't check an
// ECDSA or RSA signature, so the database trusts an attestation (an HMAC
// under a key it shares with the Worker) that this module produces only
// after an assertion passes. See supabase/migrations/
// 20261211200001_approval_signoff.sql for the database half.
//
// Scope, on purpose:
// - ES256 (COSE -7) and RS256 (COSE -257), the two algorithms the browser
//   is offered. Every platform passkey provider supports ES256.
// - Attestation "none". The attestation statement isn't checked, because
//   the app doesn't restrict which authenticator makes a passkey.
// - User verification is required: the authenticator must report that it
//   checked a PIN, a fingerprint, or a face, not only a tap.
//
// docs/approvals.md explains why this uses Web Crypto with no library.

export const COSE_ES256 = -7;
export const COSE_RS256 = -257;

export type CoseAlgorithm = typeof COSE_ES256 | typeof COSE_RS256;

export type PublicKeyJwk =
  | { readonly kty: "EC"; readonly crv: "P-256"; readonly x: string; readonly y: string }
  | { readonly kty: "RSA"; readonly n: string; readonly e: string };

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
  /** The exact origin the browser must report, such as http://localhost:8789. */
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

// ------------------------------------------------------------ encoding

const BASE64URL = /^[A-Za-z0-9_-]*$/;

export const toBase64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/** Decodes base64url without padding. Returns null for anything else. */
export const fromBase64Url = (text: string): Uint8Array | null => {
  if (!BASE64URL.test(text) || text.length % 4 === 1) return null;
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
};

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const sha256 = async (bytes: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));

const equalBytes = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  return difference === 0;
};

const concatBytes = (...parts: Uint8Array[]): Uint8Array => {
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
};

/** The 16 bytes of a UUID, base64url. Used as the WebAuthn user handle. */
export const userHandleOf = (userId: string): string => {
  const hex = userId.replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new RangeError("not a UUID");
  return toBase64Url(Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16)));
};

// ------------------------------------------------------------ challenge

export type ChallengeBinding = {
  readonly purpose: "register" | "decide";
  readonly nonce: string;
  readonly userId: string;
  readonly firmId: string;
  readonly proposalId: string | null;
  readonly decision: "approve" | "decline" | null;
};

/**
 * The challenge the browser signs: base64url(SHA-256) of the purpose, the
 * database's nonce, the user, the firm, the proposal, and the decision.
 * The SQL twin is passkey_challenge_for, and the two must agree.
 */
export const deriveChallenge = async (binding: ChallengeBinding): Promise<string> =>
  toBase64Url(
    await sha256(
      utf8(
        [
          `visitline.passkey.${binding.purpose}.v1`,
          binding.nonce,
          binding.userId,
          binding.firmId,
          binding.proposalId ?? "",
          binding.decision ?? "",
        ].join("|"),
      ),
    ),
  );

// ------------------------------------------------------------ CBOR

type CborValue = number | string | boolean | null | undefined | Uint8Array | CborValue[] | Map<CborValue, CborValue>;

/** How a map key is compared for duplicates. Only scalar keys are accepted. */
const mapKeyIdentity = (key: CborValue): string => {
  if (key instanceof Uint8Array) return `bytes:${Array.from(key, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  if (key === null || key === undefined || typeof key === "number" || typeof key === "string" || typeof key === "boolean") {
    return `${typeof key}:${String(key)}`;
  }
  throw new RangeError("unsupported CBOR map key");
};

/**
 * A small CBOR decoder for attestation objects and COSE keys (RFC 8949,
 * definite lengths only). A map with the same key twice is refused, so two
 * readers can't disagree about which value counts.
 */
export const decodeCbor = (bytes: Uint8Array, start = 0): { value: CborValue; end: number } => {
  let offset = start;
  const take = (count: number): Uint8Array => {
    if (offset + count > bytes.length) throw new RangeError("CBOR data ends early");
    const slice = bytes.subarray(offset, offset + count);
    offset += count;
    return slice;
  };
  const readLength = (additional: number): number => {
    if (additional < 24) return additional;
    const size = additional === 24 ? 1 : additional === 25 ? 2 : additional === 26 ? 4 : 0;
    if (size === 0) throw new RangeError("unsupported CBOR length");
    return Array.from(take(size)).reduce((total, byte) => total * 256 + byte, 0);
  };
  const read = (depth: number): CborValue => {
    if (depth > 16) throw new RangeError("CBOR nested too deeply");
    const initial = take(1)[0]!;
    const major = initial >> 5;
    const additional = initial & 31;
    switch (major) {
      case 0:
        return readLength(additional);
      case 1:
        return -1 - readLength(additional);
      case 2:
        return take(readLength(additional)).slice();
      case 3:
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(take(readLength(additional)));
      case 4: {
        const length = readLength(additional);
        return Array.from({ length }, () => read(depth + 1));
      }
      case 5: {
        const length = readLength(additional);
        const map = new Map<CborValue, CborValue>();
        const seen = new Set<string>();
        for (let index = 0; index < length; index += 1) {
          const key = read(depth + 1);
          const identity = mapKeyIdentity(key);
          if (seen.has(identity)) throw new RangeError("CBOR map has a duplicate key");
          seen.add(identity);
          map.set(key, read(depth + 1));
        }
        return map;
      }
      case 7:
        if (additional === 20) return false;
        if (additional === 21) return true;
        if (additional === 22) return null;
        if (additional === 23) return undefined;
        throw new RangeError("unsupported CBOR simple value");
      default:
        throw new RangeError("unsupported CBOR type");
    }
  };
  const value = read(0);
  return { value, end: offset };
};

/** Decodes one CBOR item that must fill the bytes exactly, with nothing after it. */
export const decodeCborExactly = (bytes: Uint8Array): CborValue => {
  const { value, end } = decodeCbor(bytes);
  if (end !== bytes.length) throw new RangeError("CBOR data has trailing bytes");
  return value;
};

// ------------------------------------------------------------ authenticator data

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_ATTESTED_CREDENTIAL = 0x40;
const FLAG_EXTENSIONS = 0x80;
/** Bits 1 and 5 are reserved for future use and must be clear. */
const RESERVED_FLAGS = 0x02 | 0x20;

/** The credential id lengths WebAuthn allows, in bytes. */
export const CREDENTIAL_ID_BYTES = { minimum: 16, maximum: 1023 } as const;

export type AuthenticatorData = {
  readonly rpIdHash: Uint8Array;
  readonly userPresent: boolean;
  readonly userVerified: boolean;
  readonly reservedFlags: boolean;
  readonly signCount: number;
  readonly attested: { readonly credentialId: Uint8Array; readonly publicKey: Map<CborValue, CborValue> } | null;
};

/**
 * Parses authenticator data. The bytes must end exactly where the last
 * part ends: the COSE key, the extensions map when the extension flag is
 * set, or the counter when neither follows.
 */
export const parseAuthenticatorData = (bytes: Uint8Array): AuthenticatorData => {
  if (bytes.length < 37) throw new RangeError("authenticator data is too short");
  const flags = bytes[32]!;
  const signCount = ((bytes[33]! << 24) >>> 0) + (bytes[34]! << 16) + (bytes[35]! << 8) + bytes[36]!;
  let attested: AuthenticatorData["attested"] = null;
  let offset = 37;
  if (flags & FLAG_ATTESTED_CREDENTIAL) {
    if (bytes.length < 55) throw new RangeError("attested credential data is too short");
    const idLength = (bytes[53]! << 8) + bytes[54]!;
    const credentialId = bytes.slice(55, 55 + idLength);
    if (credentialId.length !== idLength) throw new RangeError("credential id ends early");
    const { value, end } = decodeCbor(bytes, 55 + idLength);
    if (!(value instanceof Map)) throw new RangeError("the credential public key is not a COSE map");
    attested = { credentialId, publicKey: value };
    offset = end;
  }
  if (flags & FLAG_EXTENSIONS) {
    const { value, end } = decodeCbor(bytes, offset);
    if (!(value instanceof Map)) throw new RangeError("the extensions are not a CBOR map");
    offset = end;
  }
  if (offset !== bytes.length) throw new RangeError("authenticator data has trailing bytes");
  return {
    rpIdHash: bytes.slice(0, 32),
    userPresent: (flags & FLAG_USER_PRESENT) !== 0,
    userVerified: (flags & FLAG_USER_VERIFIED) !== 0,
    reservedFlags: (flags & RESERVED_FLAGS) !== 0,
    signCount,
    attested,
  };
};

const RSA_EXPONENT_65537 = Uint8Array.from([1, 0, 1]);

/**
 * Converts a COSE public key to a JWK, for ES256 on P-256 and RS256 only.
 * An RSA key needs the exponent 65537 and a modulus of at least 2,048
 * bits. Whether an EC point is on the curve is checked when the key is
 * imported (verifyRegistration does that).
 */
export const coseToJwk = (cose: Map<CborValue, CborValue>): { publicKey: PublicKeyJwk; algorithm: CoseAlgorithm } | null => {
  const kty = cose.get(1);
  const alg = cose.get(3);
  if (kty === 2 && alg === COSE_ES256) {
    const x = cose.get(-2);
    const y = cose.get(-3);
    if (cose.get(-1) !== 1 || !(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) {
      return null;
    }
    return { publicKey: { kty: "EC", crv: "P-256", x: toBase64Url(x), y: toBase64Url(y) }, algorithm: COSE_ES256 };
  }
  if (kty === 3 && alg === COSE_RS256) {
    const n = cose.get(-1);
    const e = cose.get(-2);
    if (!(n instanceof Uint8Array) || !(e instanceof Uint8Array)) return null;
    if (n.length < 256 || n[0] === 0 || !equalBytes(e, RSA_EXPONENT_65537)) return null;
    return { publicKey: { kty: "RSA", n: toBase64Url(n), e: toBase64Url(e) }, algorithm: COSE_RS256 };
  }
  return null;
};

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
  expected: { challenge: string; relyingParty: RelyingParty; userId: string },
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
  if (response.userHandle !== null && response.userHandle !== "" && response.userHandle !== userHandleOf(expected.userId)) {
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
    firmId: string;
    credentialId: string;
    algorithm: CoseAlgorithm;
    signCount: number;
    publicKeyText: string;
  },
): Promise<string> =>
  hmacHex(
    verifierKey,
    [
      "visitline.passkey.register.v1",
      fields.challengeId,
      fields.challenge,
      fields.userId,
      fields.firmId,
      fields.credentialId,
      String(fields.algorithm),
      String(fields.signCount),
      fields.publicKeyText,
    ].join("|"),
  );

/**
 * The attestation proposal_decide_signed checks. Field order matches the
 * SQL. `assertionText` is the verified assertion as the exact JSON text the
 * database stores as the decision's evidence, so the stored assertion is
 * covered too.
 */
export const attestDecision = (
  verifierKey: string,
  fields: {
    challengeId: string;
    challenge: string;
    userId: string;
    firmId: string;
    proposalId: string;
    decision: "approve" | "decline";
    credentialId: string;
    signCount: number;
    assertionText: string;
  },
): Promise<string> =>
  hmacHex(
    verifierKey,
    [
      "visitline.passkey.decide.v2",
      fields.challengeId,
      fields.challenge,
      fields.userId,
      fields.firmId,
      fields.proposalId,
      fields.decision,
      fields.credentialId,
      String(fields.signCount),
      fields.assertionText,
    ].join("|"),
  );

/** The verified assertion as the JSON text the database stores and the attestation covers. */
export const assertionTextOf = (assertion: {
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
  userHandle: string | null;
}): string =>
  JSON.stringify({
    credentialId: assertion.credentialId,
    clientDataJSON: assertion.clientDataJSON,
    authenticatorData: assertion.authenticatorData,
    signature: assertion.signature,
    userHandle: assertion.userHandle,
  });
