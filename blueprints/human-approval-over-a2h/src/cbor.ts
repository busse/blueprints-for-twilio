// Byte helpers, the CBOR decoder, authenticator data parsing, and the
// COSE key conversion that the WebAuthn verifier in src/webauthn.ts uses.
//
// This file was moved out of src/webauthn.ts unchanged, so the ceremony
// checks there read on their own. Nothing in it decides whether a passkey
// assertion is valid. src/webauthn.ts does that, and re-exports what the
// tests and src/signoff.ts import from it.

export const COSE_ES256 = -7;
export const COSE_RS256 = -257;

export type CoseAlgorithm = typeof COSE_ES256 | typeof COSE_RS256;

export type PublicKeyJwk =
  | { readonly kty: "EC"; readonly crv: "P-256"; readonly x: string; readonly y: string }
  | { readonly kty: "RSA"; readonly n: string; readonly e: string };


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

export const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

export const sha256 = async (bytes: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));

export const equalBytes = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  return difference === 0;
};

export const concatBytes = (...parts: Uint8Array[]): Uint8Array => {
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
};

// ------------------------------------------------------------ CBOR

export type CborValue = number | string | boolean | null | undefined | Uint8Array | CborValue[] | Map<CborValue, CborValue>;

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
