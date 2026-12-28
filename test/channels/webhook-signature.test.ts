// The shared webhook signature verifier, branch by branch. Expected
// signatures are computed here with node:crypto from the documented string
// to sign (the URL, then each parameter name and value, sorted by name),
// independently of the code under test, plus two fixed vectors. Every
// secret, id, and number is fictional.
import { createHash, createHmac } from "node:crypto";

import twilio from "twilio";
import { describe, expect, it } from "vitest";

import { SDK_AUTH_TOKEN_PLACEHOLDER, sdkAuthTokenOf } from "../../src/channels/sms/agent-connect";
import {
  candidateUrls,
  computeSignature,
  constantTimeEqual,
  createSigningConfigurationLogger,
  describeSigningConfiguration,
  parseSignatureSettings,
  signatureLogEntry,
  signingConfigurationFrom,
  stringToSign,
  urlVariants,
  verifyTwilioSignature,
  type SignedWebhook,
  type WebhookSigningConfiguration,
} from "../../src/channels/webhook-signature";

const KEY_ID = `webhooks_sharedkey_${"0".repeat(26)}`;
const OTHER_KEY_ID = `webhooks_sharedkey_${"1".repeat(26)}`;
const SHARED_SECRET = "fake-shared-secret-for-tests";
const AUTH_TOKEN = "fake-auth-token-for-tests";
const CALL_SID = `CA${"0".repeat(32)}`;
const URL_SIGNED = "https://voice.fake-tunnel.test/twiml";
const FIELDS = { To: "+15555550101", CallSid: CALL_SID };

const sign = (secret: string, algorithm: "sha1" | "sha256", url: string, parameters: Record<string, string> = {}) =>
  createHmac(algorithm, secret)
    .update(Object.keys(parameters).sort().reduce((data, name) => data + name + parameters[name], url), "utf8")
    .digest("base64");

const configuration = (bindings: Record<string, string>): WebhookSigningConfiguration => signingConfigurationFrom(bindings);
const BOTH = configuration({ TWILIO_WEBHOOK_SIGNING_KEY_ID: KEY_ID, TWILIO_WEBHOOK_SIGNING_SECRET: SHARED_SECRET, TWILIO_AUTH_TOKEN: AUTH_TOKEN });
const SHARED_ONLY = configuration({ TWILIO_WEBHOOK_SIGNING_KEY_ID: KEY_ID, TWILIO_WEBHOOK_SIGNING_SECRET: SHARED_SECRET });
const TOKEN_ONLY = configuration({ TWILIO_AUTH_TOKEN: AUTH_TOKEN });
const NOTHING = configuration({});

const form = (signature: string | null, settingsHeader: string | null): SignedWebhook => ({
  candidates: [{ url: URL_SIGNED, parameters: FIELDS }],
  signature,
  settingsHeader,
});

const settings = (keyId: string, algorithm: string) => `key=${keyId},algorithm=${algorithm}`;

describe("the signature computation", () => {
  it("builds the string to sign from the URL and the sorted parameters", () => {
    expect(stringToSign(URL_SIGNED, FIELDS)).toBe(`${URL_SIGNED}CallSid${CALL_SID}To+15555550101`);
    expect(stringToSign("https://sms.fake-tunnel.test/webhook?bodySHA256=ab", {})).toBe("https://sms.fake-tunnel.test/webhook?bodySHA256=ab");
  });

  it("matches fixed HMAC_SHA1 and HMAC_SHA256 vectors", async () => {
    const data = stringToSign(URL_SIGNED, FIELDS);
    expect(await computeSignature(SHARED_SECRET, "HMAC_SHA1", data)).toBe("XZuF6thrp4tG50I5GvTA5DWyvHw=");
    expect(await computeSignature(SHARED_SECRET, "HMAC_SHA256", data)).toBe("Mfxb3RHNvRFDbboCjSMi15X3571QSJb1YV+Q3LfZvVo=");
  });

  it("agrees with node:crypto for both algorithms and with the twilio package for HMAC_SHA1", async () => {
    const data = stringToSign(URL_SIGNED, FIELDS);
    expect(await computeSignature(SHARED_SECRET, "HMAC_SHA256", data)).toBe(sign(SHARED_SECRET, "sha256", URL_SIGNED, FIELDS));
    expect(await computeSignature(SHARED_SECRET, "HMAC_SHA1", data)).toBe(twilio.getExpectedTwilioSignature(SHARED_SECRET, URL_SIGNED, FIELDS));
  });

  it("tries the URL with and without its port, as the twilio package does", () => {
    expect(urlVariants("https://voice.fake-tunnel.test/twiml")).toEqual(["https://voice.fake-tunnel.test/twiml", "https://voice.fake-tunnel.test:443/twiml"]);
    expect(urlVariants("wss://voice.fake-tunnel.test/ws?a=1")).toContain("wss://voice.fake-tunnel.test:443/ws?a=1");
  });

  it("compares in constant time and treats any difference, including length, as unequal", () => {
    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("abc", "abd")).toBe(false);
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
    expect(constantTimeEqual("", "a")).toBe(false);
  });
});

describe("the settings header", () => {
  it("parses key and algorithm in either order, with spaces around fields", () => {
    expect(parseSignatureSettings(settings(KEY_ID, "HMAC_SHA256"))).toEqual({ kind: "valid", keyId: KEY_ID, algorithm: "HMAC_SHA256" });
    expect(parseSignatureSettings(` algorithm=HMAC_SHA1 , key=${KEY_ID} `)).toEqual({ kind: "valid", keyId: KEY_ID, algorithm: "HMAC_SHA1" });
  });

  it.each([
    ["an empty value", ""],
    ["a key alone", `key=${KEY_ID}`],
    ["an extra field", `${settings(KEY_ID, "HMAC_SHA256")},extra=1`],
    ["a repeated field", `key=${KEY_ID},key=${KEY_ID}`],
    ["an empty key", "key=,algorithm=HMAC_SHA256"],
    ["the public beta format", `${KEY_ID};HMAC_SHA256`],
    ["a semicolon separator", `key=${KEY_ID};algorithm=HMAC_SHA256`],
    ["a quoted key", `key="${KEY_ID}",algorithm=HMAC_SHA256`],
    ["two joined headers", `${settings(KEY_ID, "HMAC_SHA256")}, ${settings(KEY_ID, "HMAC_SHA256")}`],
  ])("refuses %s as malformed", (_name, value) => {
    expect(parseSignatureSettings(value)).toEqual({ kind: "malformed" });
  });

  it("reports an algorithm it doesn't support", () => {
    expect(parseSignatureSettings(settings(KEY_ID, "HMAC_SHA512"))).toEqual({ kind: "unsupported_algorithm", keyId: KEY_ID });
    expect(parseSignatureSettings(settings(KEY_ID, "hmac_sha256"))).toEqual({ kind: "unsupported_algorithm", keyId: KEY_ID });
  });
});

describe("a request that carries the settings header", () => {
  it("is accepted with a correct HMAC_SHA256 signature and no auth token configured", async () => {
    const result = await verifyTwilioSignature(SHARED_ONLY, form(sign(SHARED_SECRET, "sha256", URL_SIGNED, FIELDS), settings(KEY_ID, "HMAC_SHA256")));
    expect(result).toEqual({ accepted: true, secret: "shared_key", algorithm: "HMAC_SHA256", reason: "valid", urlBasis: "received" });
  });

  it("is accepted with a correct HMAC_SHA1 signature", async () => {
    const result = await verifyTwilioSignature(BOTH, form(sign(SHARED_SECRET, "sha1", URL_SIGNED, FIELDS), settings(KEY_ID, "HMAC_SHA1")));
    expect(result).toEqual({ accepted: true, secret: "shared_key", algorithm: "HMAC_SHA1", reason: "valid", urlBasis: "received" });
  });

  it("is refused when the header names another key, even with a signature that would match", async () => {
    const result = await verifyTwilioSignature(BOTH, form(sign(SHARED_SECRET, "sha256", URL_SIGNED, FIELDS), settings(OTHER_KEY_ID, "HMAC_SHA256")));
    expect(result).toEqual({ accepted: false, secret: "shared_key", algorithm: "HMAC_SHA256", reason: "unknown_shared_key", urlBasis: "none" });
  });

  it("is refused when the header is malformed", async () => {
    const result = await verifyTwilioSignature(BOTH, form(sign(SHARED_SECRET, "sha256", URL_SIGNED, FIELDS), `key:${KEY_ID}`));
    expect(result).toEqual({ accepted: false, secret: "shared_key", algorithm: "none", reason: "settings_header_malformed", urlBasis: "none" });
  });

  it("is refused when the algorithm isn't supported", async () => {
    const result = await verifyTwilioSignature(BOTH, form(sign(SHARED_SECRET, "sha256", URL_SIGNED, FIELDS), settings(KEY_ID, "HMAC_SHA512")));
    expect(result).toMatchObject({ accepted: false, reason: "unsupported_algorithm" });
  });

  it("is refused when the signature uses the other algorithm than the header names", async () => {
    const result = await verifyTwilioSignature(BOTH, form(sign(SHARED_SECRET, "sha1", URL_SIGNED, FIELDS), settings(KEY_ID, "HMAC_SHA256")));
    expect(result).toMatchObject({ accepted: false, reason: "signature_mismatch" });
  });

  it("never falls back to the auth token", async () => {
    const signedWithToken = sign(AUTH_TOKEN, "sha1", URL_SIGNED, FIELDS);
    const result = await verifyTwilioSignature(BOTH, form(signedWithToken, settings(KEY_ID, "HMAC_SHA1")));
    expect(result).toEqual({ accepted: false, secret: "shared_key", algorithm: "HMAC_SHA1", reason: "signature_mismatch", urlBasis: "none" });
    const withoutKey = await verifyTwilioSignature(TOKEN_ONLY, form(signedWithToken, settings(KEY_ID, "HMAC_SHA1")));
    expect(withoutKey).toEqual({ accepted: false, secret: "shared_key", algorithm: "HMAC_SHA1", reason: "shared_key_not_configured", urlBasis: "none" });
  });

  it("is refused with no signature", async () => {
    expect(await verifyTwilioSignature(BOTH, form(null, settings(KEY_ID, "HMAC_SHA256")))).toMatchObject({ accepted: false, reason: "no_signature" });
  });

  it("checks a JSON body against bodySHA256 with HMAC_SHA256", async () => {
    const body = JSON.stringify({ eventType: "COMMUNICATION_CREATED", data: { id: "comm_fake0001" } });
    const url = `https://sms.fake-tunnel.test/webhook?bodySHA256=${createHash("sha256").update(body).digest("hex")}`;
    const signature = sign(SHARED_SECRET, "sha256", url);
    const webhook = (rawBody: string): SignedWebhook => ({
      candidates: [{ url, parameters: {} }],
      signature,
      settingsHeader: settings(KEY_ID, "HMAC_SHA256"),
      rawBody,
      bodyHashUrl: url,
    });
    expect(await verifyTwilioSignature(SHARED_ONLY, webhook(body))).toMatchObject({ accepted: true, secret: "shared_key", algorithm: "HMAC_SHA256" });
    expect(await verifyTwilioSignature(SHARED_ONLY, webhook(body.replace("0001", "0002")))).toMatchObject({ accepted: false, reason: "body_hash_mismatch" });
    const withoutHash = { ...webhook(body), candidates: [{ url: "https://sms.fake-tunnel.test/webhook", parameters: {} }], bodyHashUrl: "https://sms.fake-tunnel.test/webhook" };
    expect(await verifyTwilioSignature(SHARED_ONLY, withoutHash)).toMatchObject({ accepted: false, reason: "body_hash_missing" });
  });
});

describe("a request without the settings header", () => {
  it("is accepted with the auth token's HMAC_SHA1 signature", async () => {
    const result = await verifyTwilioSignature(BOTH, form(sign(AUTH_TOKEN, "sha1", URL_SIGNED, FIELDS), null));
    expect(result).toEqual({ accepted: true, secret: "auth_token", algorithm: "HMAC_SHA1", reason: "valid", urlBasis: "received" });
  });

  it("is accepted when signed over the URL with its port", async () => {
    const result = await verifyTwilioSignature(TOKEN_ONLY, form(sign(AUTH_TOKEN, "sha1", "https://voice.fake-tunnel.test:443/twiml", FIELDS), null));
    expect(result.accepted).toBe(true);
  });

  it("is refused when signed with the shared secret, since the auth token signed it", async () => {
    const result = await verifyTwilioSignature(BOTH, form(sign(SHARED_SECRET, "sha1", URL_SIGNED, FIELDS), null));
    expect(result).toMatchObject({ accepted: false, secret: "auth_token", reason: "signature_mismatch" });
  });

  it("is refused when no auth token is configured", async () => {
    const result = await verifyTwilioSignature(SHARED_ONLY, form(sign(AUTH_TOKEN, "sha1", URL_SIGNED, FIELDS), null));
    expect(result).toEqual({ accepted: false, secret: "auth_token", algorithm: "HMAC_SHA1", reason: "auth_token_not_configured", urlBasis: "none" });
  });

  it("is refused under TWILIO_REQUIRE_SHARED_KEY_SIGNATURE, even with a valid auth token signature", async () => {
    const strict = configuration({ TWILIO_WEBHOOK_SIGNING_KEY_ID: KEY_ID, TWILIO_WEBHOOK_SIGNING_SECRET: SHARED_SECRET, TWILIO_AUTH_TOKEN: AUTH_TOKEN, TWILIO_REQUIRE_SHARED_KEY_SIGNATURE: "true" });
    const result = await verifyTwilioSignature(strict, form(sign(AUTH_TOKEN, "sha1", URL_SIGNED, FIELDS), null));
    expect(result).toEqual({ accepted: false, secret: "shared_key", algorithm: "none", reason: "shared_key_required", urlBasis: "none" });
    const signedWithKey = await verifyTwilioSignature(strict, form(sign(SHARED_SECRET, "sha256", URL_SIGNED, FIELDS), settings(KEY_ID, "HMAC_SHA256")));
    expect(signedWithKey.accepted).toBe(true);
  });
});

describe("no secrets configured", () => {
  it("refuses every request, with or without the header", async () => {
    expect(await verifyTwilioSignature(NOTHING, form(sign(AUTH_TOKEN, "sha1", URL_SIGNED, FIELDS), null))).toMatchObject({ accepted: false, reason: "auth_token_not_configured" });
    expect(await verifyTwilioSignature(NOTHING, form(sign(SHARED_SECRET, "sha256", URL_SIGNED, FIELDS), settings(KEY_ID, "HMAC_SHA256")))).toMatchObject({
      accepted: false,
      reason: "shared_key_not_configured",
    });
  });

  it("describes the configuration as accepting nothing and logs why, once, to the error log", () => {
    expect(describeSigningConfiguration(NOTHING)).toMatchObject({ accepts: "nothing", shared_key: "not_configured", auth_token: "not_configured" });
    const info: string[] = [];
    const errors: string[] = [];
    const log = createSigningConfigurationLogger({ info: (line) => info.push(line), error: (line) => errors.push(line) });
    log(NOTHING);
    log(NOTHING);
    expect(info).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(JSON.parse(errors[0] ?? "{}")).toMatchObject({ event: "webhook.signing_configuration", accepts: "nothing" });
    log(SHARED_ONLY);
    expect(info.map((line) => JSON.parse(line))).toEqual([
      { event: "webhook.signing_configuration", shared_key: "configured", auth_token: "not_configured", require_shared_key: false, public_host: "not_configured", accepts: "shared_key_only", problems: "" },
    ]);
  });
});

describe("the configuration", () => {
  it("ignores half a shared key and says which half is missing", () => {
    const keyOnly = configuration({ TWILIO_WEBHOOK_SIGNING_KEY_ID: KEY_ID, TWILIO_AUTH_TOKEN: AUTH_TOKEN });
    expect(keyOnly).toMatchObject({ sharedKeyId: "", sharedSecret: "", problems: ["TWILIO_WEBHOOK_SIGNING_KEY_ID_without_TWILIO_WEBHOOK_SIGNING_SECRET"] });
    expect(describeSigningConfiguration(keyOnly).accepts).toBe("auth_token_only");
  });

  it("reads the require flag as false only when empty or false, and fails closed on anything else", () => {
    expect(configuration({}).requireSharedKey).toBe(false);
    expect(configuration({ TWILIO_REQUIRE_SHARED_KEY_SIGNATURE: "false" }).requireSharedKey).toBe(false);
    expect(configuration({ TWILIO_REQUIRE_SHARED_KEY_SIGNATURE: "true" }).requireSharedKey).toBe(true);
    const unclear = configuration({ TWILIO_REQUIRE_SHARED_KEY_SIGNATURE: "yes please" });
    expect(unclear.requireSharedKey).toBe(true);
    expect(unclear.problems).toEqual(["TWILIO_REQUIRE_SHARED_KEY_SIGNATURE_not_true_or_false"]);
  });

  it("describes all three working combinations", () => {
    expect(describeSigningConfiguration(BOTH).accepts).toBe("shared_key_and_auth_token");
    expect(describeSigningConfiguration(SHARED_ONLY).accepts).toBe("shared_key_only");
    expect(describeSigningConfiguration(TOKEN_ONLY).accepts).toBe("auth_token_only");
  });
});

describe("a request whose scheme a tunnel changed", () => {
  const PUBLIC_HOST = "voice.fake-tunnel.test";
  const withPublicHost = configuration({ TWILIO_WEBHOOK_SIGNING_KEY_ID: KEY_ID, TWILIO_WEBHOOK_SIGNING_SECRET: SHARED_SECRET, TWILIO_VOICE_PUBLIC_DOMAIN: PUBLIC_HOST });
  const received = (url: string, signature: string): SignedWebhook => ({
    candidates: [{ url, parameters: FIELDS }],
    signature,
    settingsHeader: settings(KEY_ID, "HMAC_SHA256"),
  });

  it("lists the configured public host, the received URL, and the received URL over https, in that order", () => {
    expect(candidateUrls("http://voice.fake-tunnel.test/twiml?a=1", PUBLIC_HOST)).toEqual([
      { basis: "configured_public_host", url: "https://voice.fake-tunnel.test/twiml?a=1" },
      { basis: "received", url: "http://voice.fake-tunnel.test/twiml?a=1" },
    ]);
    expect(candidateUrls("http://127.0.0.1:8787/twiml", "")).toEqual([
      { basis: "received", url: "http://127.0.0.1:8787/twiml" },
      { basis: "received_https", url: "https://127.0.0.1:8787/twiml" },
    ]);
    expect(candidateUrls("ws://voice.fake-tunnel.test/ws?callSid=x", "")).toContainEqual({ basis: "received_https", url: "wss://voice.fake-tunnel.test/ws?callSid=x" });
    expect(candidateUrls("https://voice.fake-tunnel.test/twiml", "")).toEqual([{ basis: "received", url: "https://voice.fake-tunnel.test/twiml" }]);
  });

  it("accepts a request received over http and signed over https, with or without the configured host", async () => {
    const signature = sign(SHARED_SECRET, "sha256", "https://voice.fake-tunnel.test/twiml", FIELDS);
    expect(await verifyTwilioSignature(SHARED_ONLY, received("http://voice.fake-tunnel.test/twiml", signature))).toMatchObject({ accepted: true, urlBasis: "received_https" });
    expect(await verifyTwilioSignature(withPublicHost, received("http://127.0.0.1:8787/twiml", signature))).toMatchObject({ accepted: true, urlBasis: "configured_public_host" });
  });

  it("refuses a wrong signature on every candidate", async () => {
    for (const url of ["https://voice.fake-tunnel.test/twiml", "http://voice.fake-tunnel.test/twiml", "http://127.0.0.1:8787/twiml"]) {
      const forged = sign("not-the-shared-secret", "sha256", url, FIELDS);
      expect(await verifyTwilioSignature(withPublicHost, received("http://voice.fake-tunnel.test/twiml", forged)), url).toMatchObject({ accepted: false, reason: "signature_mismatch", urlBasis: "none" });
    }
  });

  it("refuses a request signed with the secret for a host that is neither the configured nor the received one", async () => {
    const signature = sign(SHARED_SECRET, "sha256", "https://elsewhere.fake-tunnel.test/twiml", FIELDS);
    expect(await verifyTwilioSignature(withPublicHost, received("http://other.fake-tunnel.test/twiml", signature))).toMatchObject({ accepted: false, reason: "signature_mismatch" });
  });

  it("ignores a configured value that isn't a bare host name", () => {
    const bad = configuration({ TWILIO_VOICE_PUBLIC_DOMAIN: "https://voice.fake-tunnel.test/" });
    expect(bad.publicHost).toBe("");
    expect(bad.problems).toEqual(["TWILIO_VOICE_PUBLIC_DOMAIN_not_a_host_name"]);
  });
});

describe("the Agent Connect SDK's auth token", () => {
  it("gets the configured token, or a fixed placeholder that is no credential when none is set", () => {
    expect(sdkAuthTokenOf(AUTH_TOKEN)).toBe(AUTH_TOKEN);
    expect(sdkAuthTokenOf("")).toBe(SDK_AUTH_TOKEN_PLACEHOLDER);
    expect(SDK_AUTH_TOKEN_PLACEHOLDER.length).toBeGreaterThan(0);
  });
});

describe("the log entry", () => {
  it("names the route, the kind of secret, and the algorithm, and holds no secret, signature, or key id", async () => {
    const signature = sign(SHARED_SECRET, "sha256", URL_SIGNED, FIELDS);
    const result = await verifyTwilioSignature(BOTH, form(signature, settings(KEY_ID, "HMAC_SHA256")));
    const entry = signatureLogEntry("/twiml", result, false);
    expect(entry).toEqual({
      event: "webhook.signature",
      outcome: "accepted",
      route: "/twiml",
      secret: "shared_key",
      algorithm: "HMAC_SHA256",
      reason: "valid",
      url_basis: "received",
      beta_settings_header: false,
    });
    const line = JSON.stringify([entry, describeSigningConfiguration(BOTH)]);
    for (const value of [SHARED_SECRET, AUTH_TOKEN, KEY_ID, signature]) expect(line).not.toContain(value);
  });
});
