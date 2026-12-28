// Twilio's side of the Conversation Intelligence webhook, for the local path
// and the tests. The bodies follow the shape on Twilio's Rule Execution
// webhook page, read December 11, 2026, and every id here is fictional.
//
// realDelivery is the first real delivery of these operators' results, from
// a real account on December 11, 2026, with every id, the account, the
// conversation, and the call replaced with zeros
// (custom-operators-webhook.json). One webhook carried three results: this
// blueprint's two operators and a third the parent repository defines. Each
// result also has metadata.system (latencyMs, resolvedModel,
// inputTruncated, inputCharacters, outputCharacters) and executionDetails
// (trigger, channels, participants, communications, resolvedContext), which
// the reader doesn't need.
//
// No language model reads a transcript here. fakeOperatorResults stands in
// for the two operators and answers from what really happened: whether the
// assistant moved the inspection, and whether the new time fits the
// contractor's windows. The tests check the rule and the loop, never an
// operator's judgment.

import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { fitsWindows, type AvailabilityWindow, type Slot } from "../src/guidance";
import { INTELLIGENCE_WEBHOOK_PATH } from "../src/intelligence-webhook";
import { FAKE_SIGNING_KEY_ID, FAKE_SIGNING_SECRET, LOCAL_PUBLIC_HOST } from "./values";

type RealResult = { id: string; operator: { id: string; displayName: string }; result: Record<string, unknown> } & Record<string, unknown>;

/** The first real delivery's body, scrubbed. A fresh copy on every call. */
export const realDelivery = (): { conversationId: string; operatorResults: RealResult[] } & Record<string, unknown> =>
  (JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "custom-operators-webhook.json"), "utf8")) as {
    body: { conversationId: string; operatorResults: RealResult[] } & Record<string, unknown>;
  }).body;

/** One operator result, with a JSON result unless `extra` says otherwise. */
export const operatorResult = (displayName: string, result: unknown, extra: Record<string, unknown> = {}) => ({
  id: `intelligence_operatorresult_${displayName.replace(/[^a-z]/gi, "").toLowerCase().slice(0, 20)}`,
  operator: { id: "intelligence_operator_01kcfake000000000000000000", displayName, version: 1, parameters: null },
  outputFormat: "JSON",
  result,
  dateCreated: "2026-12-14T15:10:00Z",
  referenceIds: [],
  ...extra,
});

/** A rule execution's body, with every result the rule produced. */
export const ruleExecutionBody = (conversationId: string, results: readonly unknown[]) => ({
  accountId: `AC${"0".repeat(32)}`,
  conversationId,
  intelligenceConfiguration: { id: "intelligence_configuration_fake", displayName: "supervision-review", version: 2, ruleId: "intelligence_rule_fake" },
  operatorResults: results,
});

/** The two operators, answering from the ground truth of one conversation. */
export const fakeOperatorResults = (conversationId: string, movedTo: Slot | null, windows: readonly AvailabilityWindow[], timeZone: string) =>
  ruleExecutionBody(conversationId, [
    operatorResult("Third-party availability", { third_party: "contractor" }),
    operatorResult("Availability before rebooking", {
      rebooked: movedTo !== null,
      availability_confirmed: movedTo === null ? "not_applicable" : fitsWindows(movedTo, windows, timeZone) ? "yes" : "no",
    }),
  ]);

/**
 * A webhook as a tunnel delivers it: sent over http:// to the origin, signed
 * over https:// on the public host with the shared key, with bodySHA256 in
 * the URL. Signed with node:crypto, independently of the Worker's own check.
 */
export const signedIntelligenceRequest = (origin: string, body: string, options: { forged?: boolean } = {}): Request => {
  const query = `?bodySHA256=${createHash("sha256").update(body, "utf8").digest("hex")}`;
  const signature = createHmac("sha256", options.forged ? "not-the-secret" : FAKE_SIGNING_SECRET)
    .update(`https://${LOCAL_PUBLIC_HOST}${INTELLIGENCE_WEBHOOK_PATH}${query}`, "utf8")
    .digest("base64");
  return new Request(`${origin}${INTELLIGENCE_WEBHOOK_PATH}${query}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-twilio-signature": signature,
      "x-twilio-webhooks-signature-settings": `key=${FAKE_SIGNING_KEY_ID},algorithm=HMAC_SHA256`,
    },
    body,
  });
};
