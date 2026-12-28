// Stored Conversation Intelligence payloads, as intelligence_events keeps
// them ({ format, body }), for the operator character reader and its SQL
// twin. The first case has the shape a real end-of-conversation summary
// webhook showed on December 11, 2026, with fictional ids and text. The
// custom operator case is the scrubbed copy of the first real delivery of
// custom operator results (test/fixtures/intelligence/).

import { storedCustomOperatorPayload } from "./fixtures/intelligence/custom-operators";

const summaryResult = (inputCharacters: unknown, outputCharacters: unknown) => ({
  id: "intelligence_operatorresult_example0001",
  result: { text: "The policyholder confirmed the inspection." },
  metadata: { system: { latencyMs: 995, resolvedModel: "example-model", inputTruncated: false, inputCharacters, outputCharacters } },
  operator: { id: "intelligence_operator_01kcv35pnkeysaf6z6cqtbpegn", version: 6, parameters: {}, displayName: "Summary" },
  outputFormat: "TEXT",
  executionDetails: { trigger: { on: "CONVERSATION_END" }, channels: ["VOICE"] },
});

const stored = (body: unknown) => ({ format: "json", body });

/** One custom operator result from the real delivery. */
const customResult = () => storedCustomOperatorPayload().body.operatorResults[0];

/** [name, stored payload] pairs. operatorCharactersOf gives the expected answer for each. */
export const OPERATOR_PAYLOAD_CASES: readonly (readonly [string, Record<string, unknown>])[] = [
  ["one summary, as Twilio sends it", stored({ conversationId: "conv_conversation_example0001", operatorResults: [summaryResult(1_603, 239)] })],
  ["two results add up", stored({ operatorResults: [summaryResult(2_682, 344), summaryResult(1_603, 239)] })],
  ["results under data", stored({ data: { operatorResults: [summaryResult(10, 5)] } })],
  ["zero characters", stored({ operatorResults: [summaryResult(0, 0)] })],
  ["a seeded event", stored({ seeded: true })],
  ["no results", stored({ operatorResults: [] })],
  ["a missing output count", stored({ operatorResults: [summaryResult(100, undefined)] })],
  ["a count as text", stored({ operatorResults: [summaryResult("100", 5)] })],
  ["a fractional count", stored({ operatorResults: [summaryResult(10.5, 5)] })],
  ["a negative count", stored({ operatorResults: [summaryResult(-1, 5)] })],
  ["one good result and one without counts", stored({ operatorResults: [summaryResult(100, 5), { id: "intelligence_operatorresult_example0002" }] })],
  ["a result that isn't an object", stored({ operatorResults: ["text"] })],
  ["a payload too large to store", { format: "json", omitted: "too_large", body_bytes: 40_000 }],
  ["a form body", { format: "form", body: { ConversationSid: "conv_conversation_example0002" } }],
  ["three custom results, as Twilio sent them", storedCustomOperatorPayload()],
  ["a Twilio-authored and a custom result", stored({ operatorResults: [summaryResult(1_603, 239), customResult()] })],
  ["a custom result with no operator id", stored({ operatorResults: [{ ...customResult(), operator: { displayName: "Unnamed" } }] })],
];
