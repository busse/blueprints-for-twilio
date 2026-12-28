// One signature check for every Twilio request the Worker answers.
//
// Twilio signs a webhook with one of two secrets:
//
// - A shared signing key, which make setup-twilio creates. The request then
//   carries X-Twilio-Webhooks-Signature-Settings: key=<id>,algorithm=<name>,
//   and X-Twilio-Signature is an HMAC with that key's secret, using
//   HMAC_SHA1 or HMAC_SHA256.
// - The account auth token, when that header is absent. That's HMAC-SHA1.
//
// The decision: a request with the settings header must name the configured
// key and a supported algorithm, and is checked with the shared secret only.
// A request without it is checked with the auth token when the Worker has
// one, and refused when it doesn't.
//
// The string signed is the URL followed by each parameter name and value,
// sorted by name. A JSON webhook's URL carries bodySHA256, the hex SHA-256 of
// the raw body, which is checked too. The HMAC key is the secret's UTF-8
// bytes and the signature is base64. Signatures and digests are compared in
// constant time. No verdict holds a secret. logSignature writes one JSON
// line per check with the route, whether the request was accepted, which
// secret was tried, the reason, and which URL matched. It never logs a
// secret, a signature, or a key id.

export const SIGNATURE_HEADER = "x-twilio-signature";
export const SIGNATURE_SETTINGS_HEADER = "x-twilio-webhooks-signature-settings";

export type SigningAlgorithm = "HMAC_SHA1" | "HMAC_SHA256";

export type SigningConfiguration = {
  /** Empty when the Worker has no auth token. */
  authToken: string;
  /** Both empty when no shared key is configured. */
  sharedKeyId: string;
  sharedSecret: string;
  /** TWILIO_VOICE_PUBLIC_DOMAIN, the host Twilio calls, or "". */
  publicHost: string;
};

const HOST_PATTERN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const text = (bindings: Readonly<Record<string, unknown>>, key: string): string => {
  const value = bindings[key];
  return typeof value === "string" ? value.trim() : "";
};

export const signingConfigurationFrom = (bindings: Readonly<Record<string, unknown>>): SigningConfiguration => {
  const keyId = text(bindings, "TWILIO_WEBHOOK_SIGNING_KEY_ID");
  const secret = text(bindings, "TWILIO_WEBHOOK_SIGNING_SECRET");
  const complete = keyId !== "" && secret !== "";
  const host = text(bindings, "TWILIO_VOICE_PUBLIC_DOMAIN").toLowerCase();
  return {
    authToken: text(bindings, "TWILIO_AUTH_TOKEN"),
    sharedKeyId: complete ? keyId : "",
    sharedSecret: complete ? secret : "",
    publicHost: HOST_PATTERN.test(host) ? host : "",
  };
};

/** One way a request could have been signed: a URL and the parameters appended to it. */
export type SignatureCandidate = { url: string; parameters: Readonly<Record<string, string>> };

export type SignedRequest = {
  candidates: readonly SignatureCandidate[];
  signature: string | null;
  settingsHeader: string | null;
  /** For a JSON webhook: the raw body, checked against the URL's bodySHA256. */
  rawBody?: string;
};

/** Which secret checked the request, and why it passed or failed. Never a secret or a signature. */
export type SignatureVerdict = {
  accepted: boolean;
  secret: "shared_key" | "auth_token";
  reason: "valid" | "no_signature" | "signature_mismatch" | "body_hash_mismatch" | "settings_header_not_accepted" | "auth_token_not_configured";
  /** Where the matching URL came from. "configured_public_host" means it matched TWILIO_VOICE_PUBLIC_DOMAIN. */
  urlBasis: "configured_public_host" | "received" | "received_https" | "none";
};

const encoder = new TextEncoder();

/** Compares two strings in time that depends only on their lengths. */
export const constantTimeEqual = (presented: string, expected: string): boolean => {
  const left = encoder.encode(presented);
  const right = encoder.encode(expected);
  let difference = left.length ^ right.length;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
};

const base64Of = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));

const hexOf = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

export const computeSignature = async (secret: string, algorithm: SigningAlgorithm, data: string): Promise<string> => {
  const hash = algorithm === "HMAC_SHA256" ? "SHA-256" : "SHA-1";
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash }, false, ["sign"]);
  return base64Of(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(data))));
};

const stringToSign = (url: string, parameters: Readonly<Record<string, string>>): string =>
  Object.keys(parameters)
    .sort()
    .reduce((signed, name) => signed + name + (parameters[name] ?? ""), url);

/**
 * The URLs a request could have been signed over. A tunnel or proxy can hand
 * the Worker http://<host>/... for a request Twilio signed as
 * https://<host>/..., so the public HTTPS address is tried too: first on the
 * configured host, then on the received host. Every candidate is still checked
 * against the secret, so this only helps a request that was signed with it.
 * No header such as X-Forwarded-Proto is ever read.
 */
export const candidateUrls = (receivedUrl: string, publicHost: string): { basis: SignatureVerdict["urlBasis"]; url: string }[] => {
  const received = new URL(receivedUrl);
  const secure = received.protocol === "ws:" || received.protocol === "wss:" ? "wss:" : "https:";
  const pathAndQuery = `${received.pathname}${received.search}`;
  const candidates: { basis: SignatureVerdict["urlBasis"]; url: string }[] = [];
  if (publicHost !== "") candidates.push({ basis: "configured_public_host", url: `${secure}//${publicHost}${pathAndQuery}` });
  candidates.push({ basis: "received", url: received.toString() });
  if (received.protocol === "http:" || received.protocol === "ws:") {
    candidates.push({ basis: "received_https", url: `${secure}//${received.host}${pathAndQuery}` });
  }
  return candidates;
};

/** With and without the port, the way Twilio's helper library checks a URL. */
const urlVariants = (url: string): string[] => {
  const parsed = new URL(url);
  const withoutPort = new URL(url);
  withoutPort.port = "";
  const standardPort = parsed.protocol === "https:" || parsed.protocol === "wss:" ? "443" : "80";
  const withPort = parsed.port ? parsed.toString() : `${parsed.protocol}//${parsed.host}:${standardPort}${parsed.pathname}${parsed.search}`;
  return [...new Set([withoutPort.toString(), withPort])];
};

const parseSettings = (header: string): { keyId: string; algorithm: string } | null => {
  const fields = new Map(
    header.split(",").map((field) => {
      const [name = "", ...value] = field.split("=");
      return [name.trim(), value.join("=").trim()] as const;
    }),
  );
  const keyId = fields.get("key") ?? "";
  const algorithm = fields.get("algorithm") ?? "";
  return fields.size === 2 && keyId !== "" && algorithm !== "" ? { keyId, algorithm } : null;
};

const check = async (
  request: SignedRequest,
  secret: string,
  secretKind: SignatureVerdict["secret"],
  algorithm: SigningAlgorithm,
  publicHost: string,
): Promise<SignatureVerdict> => {
  const refuse = (reason: SignatureVerdict["reason"]): SignatureVerdict => ({ accepted: false, secret: secretKind, reason, urlBasis: "none" });
  if (!request.signature) return refuse("no_signature");
  let matched: SignatureVerdict["urlBasis"] = "none";
  let bodyHashUrl = "";
  // Every spelling is computed and compared, so the time doesn't say which one matched.
  for (const candidate of request.candidates) {
    for (const { basis, url: baseUrl } of candidateUrls(candidate.url, publicHost)) {
      for (const url of urlVariants(baseUrl)) {
        const expected = await computeSignature(secret, algorithm, stringToSign(url, candidate.parameters));
        if (constantTimeEqual(request.signature, expected) && matched === "none") {
          matched = basis;
          bodyHashUrl = url;
        }
      }
    }
  }
  if (matched === "none") return refuse("signature_mismatch");
  if (request.rawBody !== undefined) {
    const digest = hexOf(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(request.rawBody))));
    if (!constantTimeEqual(new URL(bodyHashUrl).searchParams.get("bodySHA256") ?? "", digest)) return refuse("body_hash_mismatch");
  }
  return { accepted: true, secret: secretKind, reason: "valid", urlBasis: matched };
};

/** Decides whether a request came from Twilio. Never throws. */
export const verifyTwilioSignature = async (configuration: SigningConfiguration, request: SignedRequest): Promise<SignatureVerdict> => {
  if (request.settingsHeader !== null) {
    const settings = parseSettings(request.settingsHeader);
    const algorithm = settings?.algorithm;
    if (
      settings === null ||
      configuration.sharedKeyId === "" ||
      settings.keyId !== configuration.sharedKeyId ||
      (algorithm !== "HMAC_SHA1" && algorithm !== "HMAC_SHA256")
    ) {
      // The auth token is never tried for a request that names a shared key.
      return { accepted: false, secret: "shared_key", reason: "settings_header_not_accepted", urlBasis: "none" };
    }
    return check(request, configuration.sharedSecret, "shared_key", algorithm, configuration.publicHost);
  }
  if (configuration.authToken === "") return { accepted: false, secret: "auth_token", reason: "auth_token_not_configured", urlBasis: "none" };
  return check(request, configuration.authToken, "auth_token", "HMAC_SHA1", configuration.publicHost);
};

/** Reads the two headers the check needs. */
export const signatureHeadersOf = (headers: Headers): { signature: string | null; settingsHeader: string | null } => ({
  signature: headers.get(SIGNATURE_HEADER),
  settingsHeader: headers.get(SIGNATURE_SETTINGS_HEADER),
});

/** The one log line every check writes. It holds no secret, signature, or key id. */
export const logSignature = (route: string, verdict: SignatureVerdict): void =>
  console.log(
    JSON.stringify({
      event: "webhook.signature",
      outcome: verdict.accepted ? "accepted" : "refused",
      route,
      secret: verdict.secret,
      reason: verdict.reason,
      url_basis: verdict.urlBasis,
    }),
  );
