// Computes X-Twilio-Signature values with node:crypto, independently of the
// twilio package, so the Worker's validation is checked against a second
// implementation.

import { createHash, createHmac } from "node:crypto";

const signUrlAndParameters = (authToken: string, data: string): string =>
  createHmac("sha1", authToken).update(data, "utf8").digest("base64");

/** Signs a JSON webhook the way Twilio does: bodySHA256 goes in the query and only the URL is signed. */
export const buildSignedJsonWebhook = (baseUrl: string, authToken: string, rawBody: string) => {
  const bodyHash = createHash("sha256").update(rawBody, "utf8").digest("hex");
  const url = `${baseUrl}?bodySHA256=${bodyHash}`;
  return { url, signature: signUrlAndParameters(authToken, url) };
};

/** Signs a form-encoded webhook: the URL followed by each sorted key and its value. */
export const signFormWebhook = (url: string, authToken: string, parameters: Record<string, string>): string => {
  const data = Object.keys(parameters)
    .sort()
    .reduce((accumulated, key) => accumulated + key + parameters[key], url);
  return signUrlAndParameters(authToken, data);
};
