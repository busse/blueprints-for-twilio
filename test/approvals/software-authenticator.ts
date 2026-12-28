// A software passkey for tests. It makes real ES256 or RS256 keys with Web
// Crypto and produces the same bytes a browser hands the page: an
// attestation object with format "none" at registration, and authenticator
// data, client data, and a signature for each assertion. Every field can
// be bent to test one refusal at a time.

import { toBase64Url } from "../../src/approvals/webauthn";

export type CborInput = number | string | Uint8Array | CborInput[] | Map<CborInput, CborInput>;

const head = (major: number, length: number): number[] => {
  if (length < 24) return [(major << 5) | length];
  if (length < 256) return [(major << 5) | 24, length];
  if (length < 65536) return [(major << 5) | 25, length >> 8, length & 255];
  return [(major << 5) | 26, (length >>> 24) & 255, (length >> 16) & 255, (length >> 8) & 255, length & 255];
};

export const encodeCbor = (value: CborInput): Uint8Array => {
  if (typeof value === "number") return Uint8Array.from(value >= 0 ? head(0, value) : head(1, -1 - value));
  if (typeof value === "string") {
    const bytes = new TextEncoder().encode(value);
    return Uint8Array.from([...head(3, bytes.length), ...bytes]);
  }
  if (value instanceof Uint8Array) return Uint8Array.from([...head(2, value.length), ...value]);
  if (Array.isArray(value)) return Uint8Array.from([...head(4, value.length), ...value.flatMap((item) => [...encodeCbor(item)])]);
  return Uint8Array.from([
    ...head(5, value.size),
    ...[...value.entries()].flatMap(([key, item]) => [...encodeCbor(key), ...encodeCbor(item)]),
  ]);
};

const sha256 = async (bytes: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** Web Crypto signs ECDSA as r||s. WebAuthn sends ASN.1 DER. */
export const rawToDer = (raw: Uint8Array): Uint8Array => {
  const integer = (bytes: Uint8Array): number[] => {
    let trimmed = Array.from(bytes);
    while (trimmed.length > 1 && trimmed[0] === 0 && ((trimmed[1] ?? 0) & 0x80) === 0) trimmed = trimmed.slice(1);
    if ((trimmed[0] ?? 0) & 0x80) trimmed = [0, ...trimmed];
    return [0x02, trimmed.length, ...trimmed];
  };
  const body = [...integer(raw.subarray(0, 32)), ...integer(raw.subarray(32))];
  return Uint8Array.from([0x30, body.length, ...body]);
};

type FlagOptions = { userPresent?: boolean; userVerified?: boolean; attested?: boolean; extraFlags?: number };

const flagsOf = (options: FlagOptions): number =>
  (options.userPresent === false ? 0 : 0x01) |
  (options.userVerified === false ? 0 : 0x04) |
  (options.attested ? 0x40 : 0) |
  (options.extraFlags ?? 0);

const counterBytes = (count: number): number[] => [(count >>> 24) & 255, (count >> 16) & 255, (count >> 8) & 255, count & 255];

export type RegistrationOptions = {
  challenge: string;
  origin: string;
  rpId: string;
  type?: string;
  userPresent?: boolean;
  userVerified?: boolean;
  extraFlags?: number;
  fmt?: string;
  attStmt?: Map<CborInput, CborInput>;
  /** Bytes appended after the attestation object. */
  trailingAfterObject?: number[];
  /** Bytes appended to the authenticator data after the COSE key. */
  trailingAfterKey?: number[];
  /** Replaces the COSE key map. */
  cose?: Map<CborInput, CborInput>;
  /** Reports this credential id to the page in place of the real one. */
  reportedCredentialId?: string;
};

export type AssertionOptions = {
  challenge: string;
  origin: string;
  rpId: string;
  type?: string;
  signCount?: number;
  userPresent?: boolean;
  userVerified?: boolean;
  extraFlags?: number;
  /** Written into client data as given. Absent when undefined. */
  crossOrigin?: unknown;
  userHandle?: string | null;
  /** Signs with this authenticator's key but reports another credential id. */
  credentialId?: string;
};

export type SoftwareAuthenticator = {
  credentialId: string;
  /** The COSE key the authenticator registers. */
  cose: Map<CborInput, CborInput>;
  register: (options: RegistrationOptions) => Promise<{ credentialId: string; clientDataJSON: string; attestationObject: string }>;
  assert: (options: AssertionOptions) => Promise<{
    credentialId: string;
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle: string | null;
  }>;
};

export const createSoftwareAuthenticator = async (
  seed = 1,
  options: { algorithm?: "ES256" | "RS256"; credentialIdLength?: number } = {},
): Promise<SoftwareAuthenticator> => {
  const algorithm = options.algorithm ?? "ES256";
  const pair = (
    algorithm === "ES256"
      ? await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
      : await crypto.subtle.generateKey(
          { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
          true,
          ["sign", "verify"],
        )
  ) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  const fromJwk = (value: string | undefined): Uint8Array => Uint8Array.from(Buffer.from(value ?? "", "base64url"));
  const rawId = Uint8Array.from({ length: options.credentialIdLength ?? 20 }, (_unused, index) => (index * 31 + seed * 7) & 255);
  const credentialId = toBase64Url(rawId);
  const cose: Map<CborInput, CborInput> =
    algorithm === "ES256"
      ? new Map<CborInput, CborInput>([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, fromJwk(jwk.x)],
          [-3, fromJwk(jwk.y)],
        ])
      : new Map<CborInput, CborInput>([
          [1, 3],
          [3, -257],
          [-1, fromJwk(jwk.n)],
          [-2, fromJwk(jwk.e)],
        ]);

  const clientData = (fields: { type: string; challenge: string; origin: string; crossOrigin?: unknown }): Uint8Array =>
    utf8(
      JSON.stringify({
        type: fields.type,
        challenge: fields.challenge,
        origin: fields.origin,
        ...(fields.crossOrigin === undefined ? {} : { crossOrigin: fields.crossOrigin }),
      }),
    );

  const sign = async (data: Uint8Array): Promise<Uint8Array> =>
    algorithm === "ES256"
      ? rawToDer(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, data as BufferSource)))
      : new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, data as BufferSource));

  return {
    credentialId,
    cose,
    register: async (registration) => {
      const authData = Uint8Array.from([
        ...(await sha256(utf8(registration.rpId))),
        flagsOf({ ...registration, attested: true }),
        ...counterBytes(0),
        ...new Uint8Array(16),
        rawId.length >> 8,
        rawId.length & 255,
        ...rawId,
        ...encodeCbor(registration.cose ?? cose),
        ...(registration.trailingAfterKey ?? []),
      ]);
      const attestationObject = Uint8Array.from([
        ...encodeCbor(
          new Map<CborInput, CborInput>([
            ["fmt", registration.fmt ?? "none"],
            ["attStmt", registration.attStmt ?? new Map()],
            ["authData", authData],
          ]),
        ),
        ...(registration.trailingAfterObject ?? []),
      ]);
      return {
        credentialId: registration.reportedCredentialId ?? credentialId,
        clientDataJSON: toBase64Url(
          clientData({ type: registration.type ?? "webauthn.create", challenge: registration.challenge, origin: registration.origin }),
        ),
        attestationObject: toBase64Url(attestationObject),
      };
    },
    assert: async (assertion) => {
      const authenticatorData = Uint8Array.from([
        ...(await sha256(utf8(assertion.rpId))),
        flagsOf(assertion),
        ...counterBytes(assertion.signCount ?? 0),
      ]);
      const clientDataBytes = clientData({
        type: assertion.type ?? "webauthn.get",
        challenge: assertion.challenge,
        origin: assertion.origin,
        crossOrigin: assertion.crossOrigin,
      });
      const signed = Uint8Array.from([...authenticatorData, ...(await sha256(clientDataBytes))]);
      return {
        credentialId: assertion.credentialId ?? credentialId,
        clientDataJSON: toBase64Url(clientDataBytes),
        authenticatorData: toBase64Url(authenticatorData),
        signature: toBase64Url(await sign(signed)),
        userHandle: assertion.userHandle === undefined ? null : assertion.userHandle,
      };
    },
  };
};
