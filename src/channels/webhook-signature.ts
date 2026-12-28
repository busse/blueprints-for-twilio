// One signature check for every Twilio webhook the Worker answers: the SMS
// channel's Conversation Orchestrator webhook, the voice channel's form
// webhooks, and the Conversation Relay socket upgrade.
//
// Twilio signs a webhook with one of two secrets:
//
// - A shared key (Webhooks configuration API). The request then carries
//   X-Twilio-Webhooks-Signature-Settings: key=<sharedKeyId>,algorithm=<algorithm>,
//   and the signature is made with that key's secret and that algorithm,
//   HMAC_SHA1 or HMAC_SHA256.
// - The account auth token, when that header is absent. That's HMAC-SHA1.
//
// The decision, in order:
//
// 1. With the settings header, parse it strictly. The key id must be the
//    configured TWILIO_WEBHOOK_SIGNING_KEY_ID and the algorithm one this
//    module supports. Verify with the shared secret and that algorithm.
//    Anything else is refused. The auth token is never tried.
// 2. Without the header, refuse when TWILIO_REQUIRE_SHARED_KEY_SIGNATURE is
//    true. Otherwise verify with the auth token, when one is configured.
// 3. With no usable secret, refuse.
//
// What is computed (see docs/twilio-setup.md for the sources):
//
// - The string to sign is the URL followed by each parameter name and value,
//   sorted by name, which is what Twilio documents for the auth token and
//   what the twilio package's getExpectedTwilioSignature builds.
// - The HMAC key is the secret's UTF-8 bytes, used as given (not base64
//   decoded), and the result is base64. For HMAC_SHA1 with the auth token
//   that matches the twilio package. For a shared key, and for HMAC_SHA256,
//   Twilio's pages don't say how the key or the output is encoded, so this
//   is an assumption that a real account has to confirm.
// - A JSON webhook's URL carries bodySHA256, the hex SHA-256 of the raw body,
//   checked whatever the algorithm. That's also an assumption for
//   HMAC_SHA256.
// - Each URL is tried with and without its port and with the legacy query
//   string encoding, as the twilio package's validateRequest does.
// - Each URL is also tried on the public HTTPS address (candidateUrls): a
//   tunnel can hand the Worker http://<host>/... for a request Twilio
//   signed as https://<host>/.... Every candidate is still checked against
//   the secret, so this can't accept a request that wasn't signed with it.
//
// Signatures and digests are compared in constant time. Nothing here logs,
// and no verdict holds a secret or a signature.

import { parse as parseQueryString, stringify as stringifyQueryString } from "node:querystring";

export const SIGNATURE_HEADER = "x-twilio-signature";
export const SIGNATURE_SETTINGS_HEADER = "x-twilio-webhooks-signature-settings";
/** The header name from the feature's public beta. Noted in the log, never trusted. */
export const BETA_SIGNATURE_SETTINGS_HEADER = "x-twilio-webhook-signature-settings";

export const SUPPORTED_ALGORITHMS = ["HMAC_SHA1", "HMAC_SHA256"] as const;
export type SigningAlgorithm = (typeof SUPPORTED_ALGORITHMS)[number];

export const SIGNING_KEY_ID_BINDING = "TWILIO_WEBHOOK_SIGNING_KEY_ID";
export const SIGNING_SECRET_BINDING = "TWILIO_WEBHOOK_SIGNING_SECRET";
export const AUTH_TOKEN_BINDING = "TWILIO_AUTH_TOKEN";
export const REQUIRE_SHARED_KEY_BINDING = "TWILIO_REQUIRE_SHARED_KEY_SIGNATURE";

export type WebhookSigningConfiguration = {
  /** Empty when no auth token is configured. */
  authToken: string;
  /** Both empty when no shared key is configured. */
  sharedKeyId: string;
  sharedSecret: string;
  /** Refuse any request without the settings header. */
  requireSharedKey: boolean;
  /**
   * The public host Twilio calls (TWILIO_VOICE_PUBLIC_DOMAIN), or "". A
   * tunnel or proxy can hand the Worker a URL with another scheme than the
   * one Twilio signed, so the check also tries this host over HTTPS.
   */
  publicHost: string;
  /** Configuration mistakes worth a log line, such as a key id without its secret. Never a value. */
  problems: readonly string[];
};

export const PUBLIC_HOST_BINDING = "TWILIO_VOICE_PUBLIC_DOMAIN";

/** A bare host name, as setup writes it. Anything else is ignored. */
const HOST_PATTERN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const textBinding = (bindings: Readonly<Record<string, unknown>>, key: string): string => {
  const value = bindings[key];
  return typeof value === "string" ? value.trim() : "";
};

/** Reads the signing values from the Worker's bindings. Does no I/O. */
export const signingConfigurationFrom = (bindings: Readonly<Record<string, unknown>>): WebhookSigningConfiguration => {
  const problems: string[] = [];
  const keyId = textBinding(bindings, SIGNING_KEY_ID_BINDING);
  const secret = textBinding(bindings, SIGNING_SECRET_BINDING);
  const sharedKeyComplete = keyId.length > 0 && secret.length > 0;
  if (keyId.length > 0 && secret.length === 0) problems.push(`${SIGNING_KEY_ID_BINDING}_without_${SIGNING_SECRET_BINDING}`);
  if (keyId.length === 0 && secret.length > 0) problems.push(`${SIGNING_SECRET_BINDING}_without_${SIGNING_KEY_ID_BINDING}`);
  const requireValue = textBinding(bindings, REQUIRE_SHARED_KEY_BINDING).toLowerCase();
  // An unrecognized value fails closed: the stricter setting applies.
  const requireSharedKey = requireValue !== "" && requireValue !== "false";
  if (requireSharedKey && requireValue !== "true") problems.push(`${REQUIRE_SHARED_KEY_BINDING}_not_true_or_false`);
  const configuredHost = textBinding(bindings, PUBLIC_HOST_BINDING).toLowerCase();
  const publicHost = HOST_PATTERN.test(configuredHost) ? configuredHost : "";
  if (configuredHost.length > 0 && publicHost.length === 0) problems.push(`${PUBLIC_HOST_BINDING}_not_a_host_name`);
  return {
    authToken: textBinding(bindings, AUTH_TOKEN_BINDING),
    sharedKeyId: sharedKeyComplete ? keyId : "",
    sharedSecret: sharedKeyComplete ? secret : "",
    requireSharedKey,
    publicHost,
    problems,
  };
};

export type SignatureSettings =
  | { kind: "valid"; keyId: string; algorithm: SigningAlgorithm }
  | { kind: "malformed" }
  | { kind: "unsupported_algorithm"; keyId: string };

const KEY_ID_PATTERN = /^[A-Za-z0-9_]{1,128}$/;
const ALGORITHM_PATTERN = /^[A-Za-z0-9_]{1,32}$/;

/**
 * Parses `key=<sharedKeyId>,algorithm=<algorithm>`. Exactly those two
 * fields, each once, in either order, with no empty value and nothing else.
 * Spaces around the whole value and around each field are allowed.
 */
export const parseSignatureSettings = (value: string): SignatureSettings => {
  const fields = value.trim().split(",");
  if (fields.length !== 2) return { kind: "malformed" };
  const parsed = new Map<string, string>();
  for (const field of fields) {
    const separator = field.indexOf("=");
    if (separator <= 0) return { kind: "malformed" };
    const name = field.slice(0, separator).trim();
    const fieldValue = field.slice(separator + 1).trim();
    if ((name !== "key" && name !== "algorithm") || parsed.has(name) || fieldValue.length === 0) return { kind: "malformed" };
    parsed.set(name, fieldValue);
  }
  const keyId = parsed.get("key") ?? "";
  const algorithm = parsed.get("algorithm") ?? "";
  if (!KEY_ID_PATTERN.test(keyId) || !ALGORITHM_PATTERN.test(algorithm)) return { kind: "malformed" };
  if (!(SUPPORTED_ALGORITHMS as readonly string[]).includes(algorithm)) return { kind: "unsupported_algorithm", keyId };
  return { kind: "valid", keyId, algorithm: algorithm as SigningAlgorithm };
};

/** One way the request could have been signed: a URL and the parameters appended to it. */
export type SignatureCandidate = { url: string; parameters: Readonly<Record<string, string>> };

export type SignedWebhook = {
  candidates: readonly SignatureCandidate[];
  signature: string | null;
  settingsHeader: string | null;
  /** For a JSON webhook: the raw body, checked against the URL's bodySHA256. */
  rawBody?: string;
  /** The URL that carries bodySHA256, when rawBody is set. */
  bodyHashUrl?: string;
};

export type SecretKind = "shared_key" | "auth_token" | "none";

export type SignatureReason =
  | "valid"
  | "no_signature"
  | "signature_mismatch"
  | "body_hash_missing"
  | "body_hash_mismatch"
  | "settings_header_malformed"
  | "unknown_shared_key"
  | "unsupported_algorithm"
  | "shared_key_not_configured"
  | "shared_key_required"
  | "auth_token_not_configured";

export type SignatureVerdict = {
  accepted: boolean;
  /** Which secret was used, or would have been, for this request. */
  secret: SecretKind;
  algorithm: SigningAlgorithm | "none";
  reason: SignatureReason;
  /** Which spelling of the URL the signature matched. "none" when it matched none. */
  urlBasis: UrlBasis;
};

/**
 * Where a candidate URL came from, for the log. Never the URL itself.
 *   configured_public_host  https (or wss) on TWILIO_VOICE_PUBLIC_DOMAIN, with the received path and query
 *   received                the URL as the Worker received it
 *   received_https          the received URL with http upgraded to https (or ws to wss)
 */
export type UrlBasis = "configured_public_host" | "received" | "received_https" | "none";

/**
 * The URLs a request could have been signed over. A tunnel or proxy can
 * hand the Worker http://<host>/... for a request Twilio sent, and signed,
 * as https://<host>/..., so the public HTTPS address is tried too.
 *
 * This can't accept a forged request: every candidate is still checked
 * against the HMAC of the secret, so a candidate only helps a request
 * that was signed with the secret for that exact URL. The host comes from
 * configuration or from the received URL only. No request header, such as
 * X-Forwarded-Proto, X-Forwarded-Host, or CF-Visitor, is ever read.
 */
export const candidateUrls = (receivedUrl: string, publicHost: string): { basis: Exclude<UrlBasis, "none">; url: string }[] => {
  const received = new URL(receivedUrl);
  const secureScheme = received.protocol === "ws:" || received.protocol === "wss:" ? "wss:" : "https:";
  const pathAndQuery = `${received.pathname}${received.search}`;
  const candidates: { basis: Exclude<UrlBasis, "none">; url: string }[] = [];
  if (publicHost.length > 0) candidates.push({ basis: "configured_public_host", url: `${secureScheme}//${publicHost}${pathAndQuery}` });
  candidates.push({ basis: "received", url: received.toString() });
  if (received.protocol === "http:" || received.protocol === "ws:") {
    candidates.push({ basis: "received_https", url: `${secureScheme}//${received.host}${pathAndQuery}` });
  }
  return candidates.filter((candidate, index) => candidates.findIndex((other) => other.url === candidate.url) === index);
};

/** Reads the three headers the check needs. */
export const signatureHeadersOf = (headers: Headers): { signature: string | null; settingsHeader: string | null; betaSettingsHeader: boolean } => ({
  signature: headers.get(SIGNATURE_HEADER),
  settingsHeader: headers.get(SIGNATURE_SETTINGS_HEADER),
  betaSettingsHeader: headers.has(BETA_SIGNATURE_SETTINGS_HEADER),
});

const encoder = new TextEncoder();

const base64Of = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const hexOf = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Compares two strings in time that depends only on their lengths. */
export const constantTimeEqual = (presented: string, expected: string): boolean => {
  const left = encoder.encode(presented);
  const right = encoder.encode(expected);
  const length = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let index = 0; index < length; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
};

/** The URL followed by each parameter name and value, sorted by name. */
export const stringToSign = (url: string, parameters: Readonly<Record<string, string>>): string =>
  Object.keys(parameters)
    .sort()
    .reduce((accumulated, name) => accumulated + name + (parameters[name] ?? ""), url);

const HASH_OF: Record<SigningAlgorithm, "SHA-1" | "SHA-256"> = { HMAC_SHA1: "SHA-1", HMAC_SHA256: "SHA-256" };

/** The base64 HMAC of the data, keyed with the secret's UTF-8 bytes. */
export const computeSignature = async (secret: string, algorithm: SigningAlgorithm, data: string): Promise<string> => {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: HASH_OF[algorithm] }, false, ["sign"]);
  return base64Of(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(data))));
};

/** The hex SHA-256 of a body, as Twilio puts it in bodySHA256. */
export const bodyHashOf = async (rawBody: string): Promise<string> =>
  hexOf(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(rawBody))));

const withoutPort = (url: URL): string => {
  const copy = new URL(url.toString());
  copy.port = "";
  return copy.toString();
};

const withPort = (url: URL): string => {
  if (url.port) return url.toString();
  const standardPort = url.protocol === "https:" || url.protocol === "wss:" ? "443" : "80";
  const credentials = url.username || url.password ? `${url.username}${url.password ? `:${url.password}` : ""}@` : "";
  return `${url.protocol}//${credentials}${url.host}:${standardPort}${url.pathname}${url.search}${url.hash}`;
};

const withLegacyQueryString = (url: string): string => {
  const parsed = new URL(url);
  if (!parsed.search) return url;
  const query = parseQueryString(parsed.search.slice(1));
  parsed.search = "";
  return `${parsed.toString()}?${stringifyQueryString(query)}`;
};

/**
 * The URL spellings Twilio's own validator accepts for one URL: with and
 * without the port, each with the WHATWG and the legacy query encoding.
 */
export const urlVariants = (url: string): string[] => {
  const parsed = new URL(url);
  const variants = [withoutPort(parsed), withPort(parsed)];
  return [...new Set([...variants, ...variants.map(withLegacyQueryString)])];
};

/** The basis of the first candidate that matches, or "none". */
const matchingBasis = async (
  secret: string,
  algorithm: SigningAlgorithm,
  signature: string,
  candidates: readonly SignatureCandidate[],
  publicHost: string,
): Promise<UrlBasis> => {
  let matched: UrlBasis = "none";
  // Every variant is computed and compared, so the time doesn't say which one matched.
  for (const candidate of candidates) {
    for (const { basis, url: baseUrl } of candidateUrls(candidate.url, publicHost)) {
      for (const url of urlVariants(baseUrl)) {
        const expected = await computeSignature(secret, algorithm, stringToSign(url, candidate.parameters));
        if (constantTimeEqual(signature, expected) && matched === "none") matched = basis;
      }
    }
  }
  return matched;
};

const verdict = (
  accepted: boolean,
  secret: SecretKind,
  algorithm: SigningAlgorithm | "none",
  reason: SignatureReason,
  urlBasis: UrlBasis = "none",
): SignatureVerdict => ({ accepted, secret, algorithm, reason, urlBasis });

const checkWithSecret = async (
  webhook: SignedWebhook,
  secret: string,
  secretKind: SecretKind,
  algorithm: SigningAlgorithm,
  publicHost: string,
): Promise<SignatureVerdict> => {
  if (!webhook.signature) return verdict(false, secretKind, algorithm, "no_signature");
  let bodyHash: string | null = null;
  if (webhook.rawBody !== undefined) {
    bodyHash = new URL(webhook.bodyHashUrl ?? webhook.candidates[0]?.url ?? "https://invalid/").searchParams.get("bodySHA256");
    if (bodyHash === null) return verdict(false, secretKind, algorithm, "body_hash_missing");
  }
  let urlBasis: UrlBasis = "none";
  try {
    urlBasis = await matchingBasis(secret, algorithm, webhook.signature, webhook.candidates, publicHost);
  } catch {
    urlBasis = "none";
  }
  if (urlBasis === "none") return verdict(false, secretKind, algorithm, "signature_mismatch");
  if (webhook.rawBody !== undefined && !constantTimeEqual(bodyHash ?? "", await bodyHashOf(webhook.rawBody))) {
    return verdict(false, secretKind, algorithm, "body_hash_mismatch", urlBasis);
  }
  return verdict(true, secretKind, algorithm, "valid", urlBasis);
};

/** Decides whether a webhook came from Twilio. Never throws. */
export const verifyTwilioSignature = async (
  configuration: WebhookSigningConfiguration,
  webhook: SignedWebhook,
): Promise<SignatureVerdict> => {
  if (webhook.settingsHeader !== null) {
    const settings = parseSignatureSettings(webhook.settingsHeader);
    if (settings.kind === "malformed") return verdict(false, "shared_key", "none", "settings_header_malformed");
    if (configuration.sharedKeyId.length === 0) {
      return verdict(false, "shared_key", settings.kind === "valid" ? settings.algorithm : "none", "shared_key_not_configured");
    }
    if (settings.keyId !== configuration.sharedKeyId) {
      return verdict(false, "shared_key", settings.kind === "valid" ? settings.algorithm : "none", "unknown_shared_key");
    }
    if (settings.kind === "unsupported_algorithm") return verdict(false, "shared_key", "none", "unsupported_algorithm");
    return checkWithSecret(webhook, configuration.sharedSecret, "shared_key", settings.algorithm, configuration.publicHost);
  }
  if (configuration.requireSharedKey) return verdict(false, "shared_key", "none", "shared_key_required");
  if (configuration.authToken.length === 0) return verdict(false, "auth_token", "HMAC_SHA1", "auth_token_not_configured");
  return checkWithSecret(webhook, configuration.authToken, "auth_token", "HMAC_SHA1", configuration.publicHost);
};

/** The one log entry every webhook check writes, accepted or refused. Holds no secret, signature, or key id. */
export type SignatureLogEntry = {
  event: "webhook.signature";
  outcome: "accepted" | "refused";
  route: string;
  secret: SecretKind | "call_token";
  algorithm: SigningAlgorithm | "none";
  reason: SignatureReason | CallTokenReason;
  url_basis: UrlBasis;
  beta_settings_header: boolean;
};

/**
 * The outcome of a socket upgrade admitted on its call token alone, with no
 * signature check (see src/channels/voice/webhook.ts). The reason names the
 * token check, never the token.
 */
export type CallTokenReason =
  | "call_token_valid"
  | "call_token_missing"
  | "call_token_wrong"
  | "call_token_used"
  | "call_token_expired"
  | "call_token_not_issued"
  | "call_token_locked"
  | "call_token_wrong_call"
  | "call_token_no_call";

export const callTokenLogEntry = (route: string, reason: CallTokenReason, betaSettingsHeader: boolean): SignatureLogEntry => ({
  event: "webhook.signature",
  outcome: reason === "call_token_valid" ? "accepted" : "refused",
  route,
  secret: "call_token",
  algorithm: "none",
  reason,
  url_basis: "none",
  beta_settings_header: betaSettingsHeader,
});

export const signatureLogEntry = (route: string, result: SignatureVerdict, betaSettingsHeader: boolean): SignatureLogEntry => ({
  event: "webhook.signature",
  outcome: result.accepted ? "accepted" : "refused",
  route,
  secret: result.secret,
  algorithm: result.algorithm,
  reason: result.reason,
  url_basis: result.urlBasis,
  beta_settings_header: betaSettingsHeader,
});

/** What the configuration accepts, for one log line per isolate. Holds no secret or key id. */
export type SigningConfigurationEntry = {
  event: "webhook.signing_configuration";
  shared_key: "configured" | "not_configured";
  auth_token: "configured" | "not_configured";
  require_shared_key: boolean;
  public_host: "configured" | "not_configured";
  /** What a webhook can be signed with and still be accepted. */
  accepts: "shared_key_and_auth_token" | "shared_key_only" | "auth_token_only" | "nothing";
  problems: string;
};

export const describeSigningConfiguration = (configuration: WebhookSigningConfiguration): SigningConfigurationEntry => {
  const sharedKey = configuration.sharedKeyId.length > 0;
  const authToken = configuration.authToken.length > 0 && !configuration.requireSharedKey;
  const accepts = sharedKey && authToken ? "shared_key_and_auth_token" : sharedKey ? "shared_key_only" : authToken ? "auth_token_only" : "nothing";
  return {
    event: "webhook.signing_configuration",
    shared_key: sharedKey ? "configured" : "not_configured",
    auth_token: configuration.authToken.length > 0 ? "configured" : "not_configured",
    require_shared_key: configuration.requireSharedKey,
    public_host: configuration.publicHost.length > 0 ? "configured" : "not_configured",
    accepts,
    problems: configuration.problems.join(","),
  };
};

export const NOTHING_ACCEPTED_EXPLANATION =
  "No webhook can be verified, so every Twilio webhook is refused. Set TWILIO_WEBHOOK_SIGNING_KEY_ID and TWILIO_WEBHOOK_SIGNING_SECRET, or TWILIO_AUTH_TOKEN.";

/** Where the configuration line goes. The wiring modules (index.ts) pass the Worker's log. */
export type ConfigurationLogWriter = { info: (line: string) => void; error: (line: string) => void };

/**
 * Returns a function that writes the configuration line the first time an
 * isolate checks a webhook, and again only if the configuration changes. A
 * configuration that accepts nothing, or has a problem, goes to the error
 * writer with why.
 */
export const createSigningConfigurationLogger = (writer: ConfigurationLogWriter) => {
  let lastLogged: string | null = null;
  return (configuration: WebhookSigningConfiguration): void => {
    const entry = describeSigningConfiguration(configuration);
    const line = JSON.stringify(entry);
    if (line === lastLogged) return;
    lastLogged = line;
    if (entry.accepts === "nothing") writer.error(JSON.stringify({ ...entry, why: NOTHING_ACCEPTED_EXPLANATION }));
    else if (entry.problems.length > 0) writer.error(JSON.stringify({ ...entry, why: "Check the values named in problems." }));
    else writer.info(line);
  };
};
