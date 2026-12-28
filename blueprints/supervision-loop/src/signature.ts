// The Twilio signature check for the Conversation Intelligence webhook,
// cut from the platform blueprint's check and trimmed to JSON bodies.
//
// Twilio signs a webhook with one of two secrets:
//
// - A shared signing key. The request carries
//   X-Twilio-Webhooks-Signature-Settings: key=<id>,algorithm=<name>, and
//   X-Twilio-Signature is an HMAC with that key's secret, HMAC_SHA1 or
//   HMAC_SHA256.
// - The account auth token, when that header is absent. That's HMAC-SHA1.
//
// Which one Conversation Intelligence uses isn't confirmed, so both are
// accepted. A request that names a shared key is checked with that key only.
// The string signed is the URL, whose bodySHA256 parameter is the hex SHA-256
// of the raw body, and the body hash is checked too. Signatures and digests
// are compared in constant time. Nothing here logs, and no verdict holds a secret.

export type SigningConfiguration = {
  /** Empty when the Worker has no auth token. */
  authToken: string;
  /** Both empty when no shared key is configured. */
  sharedKeyId: string;
  sharedSecret: string;
  /** The public host Twilio posts to, such as a tunnel's, or "". */
  publicHost: string;
};

export type SignatureVerdict = {
  accepted: boolean;
  secret: "shared_key" | "auth_token";
  reason: "valid" | "no_signature" | "no_body_hash" | "signature_mismatch" | "body_hash_mismatch" | "settings_header_not_accepted" | "auth_token_not_configured";
};

const HOST_PATTERN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export const signingConfigurationFrom = (bindings: Readonly<Record<string, unknown>>): SigningConfiguration => {
  const text = (key: string) => (typeof bindings[key] === "string" ? (bindings[key] as string).trim() : "");
  const complete = text("TWILIO_WEBHOOK_SIGNING_KEY_ID") !== "" && text("TWILIO_WEBHOOK_SIGNING_SECRET") !== "";
  const host = text("PUBLIC_DOMAIN").toLowerCase();
  return {
    authToken: text("TWILIO_AUTH_TOKEN"),
    sharedKeyId: complete ? text("TWILIO_WEBHOOK_SIGNING_KEY_ID") : "",
    sharedSecret: complete ? text("TWILIO_WEBHOOK_SIGNING_SECRET") : "",
    publicHost: HOST_PATTERN.test(host) ? host : "",
  };
};

const encoder = new TextEncoder();

/** Compares two strings in time that depends only on their lengths. */
export const constantTimeEqual = (presented: string, expected: string): boolean => {
  const left = encoder.encode(presented);
  const right = encoder.encode(expected);
  let difference = left.length ^ right.length;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  return difference === 0;
};

export const computeSignature = async (secret: string, algorithm: "HMAC_SHA1" | "HMAC_SHA256", data: string): Promise<string> => {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: algorithm === "HMAC_SHA256" ? "SHA-256" : "SHA-1" }, false, ["sign"]);
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(data)))));
};

/**
 * The URLs a request could have been signed over. A tunnel can hand the
 * Worker http://<host>/... for a request Twilio signed as https://<host>/...,
 * so the HTTPS address is tried too, on the configured host and on the
 * received one, each with and without the default port. Every candidate is
 * still checked against the secret. No header such as X-Forwarded-Proto is read.
 */
export const candidateUrls = (receivedUrl: string, publicHost: string): string[] => {
  const received = new URL(receivedUrl);
  const pathAndQuery = `${received.pathname}${received.search}`;
  const bases = [
    ...(publicHost !== "" ? [`https://${publicHost}${pathAndQuery}`] : []),
    received.toString(),
    ...(received.protocol === "http:" ? [`https://${received.host}${pathAndQuery}`] : []),
  ];
  return [...new Set(bases.flatMap((base) => {
    const url = new URL(base);
    const withoutPort = new URL(base);
    withoutPort.port = "";
    const withPort = url.port ? url.toString() : `${url.protocol}//${url.host}:${url.protocol === "https:" ? "443" : "80"}${url.pathname}${url.search}`;
    return [withoutPort.toString(), withPort];
  }))];
};

const parseSettings = (header: string): { keyId: string; algorithm: string } | null => {
  const fields = new Map(header.split(",").map((field) => {
    const [name = "", ...value] = field.split("=");
    return [name.trim(), value.join("=").trim()] as const;
  }));
  const keyId = fields.get("key") ?? "";
  const algorithm = fields.get("algorithm") ?? "";
  return fields.size === 2 && keyId !== "" && algorithm !== "" ? { keyId, algorithm } : null;
};

const check = async (
  request: { url: string; rawBody: string; signature: string | null },
  secret: string,
  secretKind: SignatureVerdict["secret"],
  algorithm: "HMAC_SHA1" | "HMAC_SHA256",
  publicHost: string,
): Promise<SignatureVerdict> => {
  const refuse = (reason: SignatureVerdict["reason"]): SignatureVerdict => ({ accepted: false, secret: secretKind, reason });
  if (!request.signature) return refuse("no_signature");
  const bodyHash = new URL(request.url).searchParams.get("bodySHA256");
  if (!bodyHash) return refuse("no_body_hash");
  let matched = false;
  // Every spelling is computed and compared, so the time doesn't say which one matched.
  for (const url of candidateUrls(request.url, publicHost)) {
    if (constantTimeEqual(request.signature, await computeSignature(secret, algorithm, url))) matched = true;
  }
  if (!matched) return refuse("signature_mismatch");
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(request.rawBody))), (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (!constantTimeEqual(bodyHash, digest)) return refuse("body_hash_mismatch");
  return { accepted: true, secret: secretKind, reason: "valid" };
};

/** Decides whether a JSON webhook came from Twilio. Never throws. */
export const verifyTwilioSignature = async (
  configuration: SigningConfiguration,
  request: { url: string; rawBody: string; headers: Headers },
): Promise<SignatureVerdict> => {
  const signed = { url: request.url, rawBody: request.rawBody, signature: request.headers.get("x-twilio-signature") };
  const settingsHeader = request.headers.get("x-twilio-webhooks-signature-settings");
  if (settingsHeader !== null) {
    const settings = parseSettings(settingsHeader);
    const algorithm = settings?.algorithm;
    if (!settings || configuration.sharedKeyId === "" || settings.keyId !== configuration.sharedKeyId || (algorithm !== "HMAC_SHA1" && algorithm !== "HMAC_SHA256")) {
      // The auth token is never tried for a request that names a shared key.
      return { accepted: false, secret: "shared_key", reason: "settings_header_not_accepted" };
    }
    return check(signed, configuration.sharedSecret, "shared_key", algorithm, configuration.publicHost);
  }
  if (configuration.authToken === "") return { accepted: false, secret: "auth_token", reason: "auth_token_not_configured" };
  return check(signed, configuration.authToken, "auth_token", "HMAC_SHA1", configuration.publicHost);
};
