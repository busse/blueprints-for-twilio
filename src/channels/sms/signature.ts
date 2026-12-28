// Signature validation for Twilio Conversation Orchestrator webhooks.
// Conversation Orchestrator posts JSON and signs the URL, which carries a
// bodySHA256 query parameter. The shared verifier in ../webhook-signature.ts
// checks both: the HMAC of the URL against X-Twilio-Signature, with the
// shared key or the auth token, and the SHA-256 of the raw body against
// bodySHA256.
//
// The URL checked is request.url as the Worker sees it. On Cloudflare that
// is the public URL Twilio called. Whether a proxy in front of the Worker
// could change it is one of the things a real account still has to confirm.

import { verifyTwilioSignature, type SignatureVerdict, type WebhookSigningConfiguration } from "../webhook-signature";

export const verifyConversationWebhook = (input: {
  url: string;
  rawBody: string;
  signature: string | null;
  settingsHeader: string | null;
  signing: WebhookSigningConfiguration;
}): Promise<SignatureVerdict> =>
  verifyTwilioSignature(input.signing, {
    candidates: [{ url: input.url, parameters: {} }],
    signature: input.signature,
    settingsHeader: input.settingsHeader,
    rawBody: input.rawBody,
    bodyHashUrl: input.url,
  });
