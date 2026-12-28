// Signs test webhooks the way Twilio documents it, with node:crypto and
// independently of the code under test: the URL, then each parameter name
// and value sorted by name, as a base64 HMAC. A string signer is an auth
// token (HMAC-SHA1, no settings header). A shared key signer adds
// X-Twilio-Webhooks-Signature-Settings. Every value is fictional.

import { createHmac } from "node:crypto";

import { FAKE_AUTH_TOKEN, type Signer } from "../sms/firms";

export const signData = (data: string, signer: Signer = FAKE_AUTH_TOKEN): string => {
  if (typeof signer === "string") return createHmac("sha1", signer).update(data, "utf8").digest("base64");
  return createHmac(signer.algorithm === "HMAC_SHA256" ? "sha256" : "sha1", signer.secret).update(data, "utf8").digest("base64");
};

/** The extra headers a signer sends: the settings header for a shared key, nothing for the auth token. */
export const signerHeaders = (signer: Signer = FAKE_AUTH_TOKEN): Record<string, string> =>
  typeof signer === "string" ? {} : { "x-twilio-webhooks-signature-settings": `key=${signer.keyId},algorithm=${signer.algorithm}` };
