// Twilio signature checks for the voice channel, through the shared
// verifier in ../webhook-signature.ts, which picks the shared key or the
// auth token from the request's headers.
//
// Voice webhooks (the incoming call, the Conversation Relay action
// callback, and the call status callback) are form posts. Twilio signs the
// full URL followed by each form field, sorted by name.
//
// Twilio documents that Conversation Relay sends X-Twilio-Signature on the
// WebSocket handshake and that it's checked with the auth token and the
// request URL (docs/voice-channel.md cites the page). It doesn't say how a
// query string is treated, or whether a shared key ever signs the upgrade.
// The Agent Connect SDK's own server (TACServer) signs wss://host/path with
// the query parameters as the parameters. A plain GET webhook would be
// signed over the full URL with no parameters. The socket check accepts
// either form, with whichever secret the headers name. A real account has
// to confirm which one Twilio sends.

import { verifyTwilioSignature, type SignatureVerdict, type WebhookSigningConfiguration } from "../webhook-signature";

/** Reads a form body into fields. Repeated names keep the last value. */
export const readFormFields = (rawBody: string): Record<string, string> => {
  const fields: Record<string, string> = {};
  new URLSearchParams(rawBody).forEach((value, key) => {
    fields[key] = value;
  });
  return fields;
};

export type SignatureInput = {
  url: string;
  signature: string | null;
  settingsHeader: string | null;
  signing: WebhookSigningConfiguration;
};

export const verifyFormWebhook = (input: SignatureInput & { fields: Record<string, string> }): Promise<SignatureVerdict> =>
  verifyTwilioSignature(input.signing, {
    candidates: [{ url: input.url, parameters: input.fields }],
    signature: input.signature,
    settingsHeader: input.settingsHeader,
  });

/**
 * The socket URL as received: ws for an http request and wss for https,
 * with the host, the path, and the query. The shared check also tries it
 * as wss and on the configured public host (candidateUrls), since a tunnel
 * can hand the Worker http for an upgrade Twilio signed as wss.
 */
const socketUrlOf = (requestUrl: string): URL => {
  const url = new URL(requestUrl);
  const scheme = url.protocol === "http:" ? "ws" : "wss";
  return new URL(`${scheme}://${url.host}${url.pathname}${url.search}`);
};

export const verifySocketUpgrade = (input: SignatureInput): Promise<SignatureVerdict> => {
  const url = socketUrlOf(input.url);
  const parameters: Record<string, string> = {};
  url.searchParams.forEach((value, key) => {
    parameters[key] = value;
  });
  return verifyTwilioSignature(input.signing, {
    candidates: [
      { url: `${url.origin}${url.pathname}`, parameters },
      { url: url.toString(), parameters: {} },
    ],
    signature: input.signature,
    settingsHeader: input.settingsHeader,
  });
};
