// The first delivery of custom Conversation Intelligence operator results
// from a real account, on December 11, 2026, as intelligence_events stored
// it ({ format, body }). Every id, the account, the conversation, the
// call, and the participants' profiles were replaced with zeros before it
// was checked in, and no phone number or text from the call is in it. One
// webhook carried all three supervision operators' results.
//
// The scrubbed ids are all the same, so withDistinctIds gives each result
// and each operator its own fictional id, as a real delivery has.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type Result = { id: string; operator: { id: string; displayName: string }; result: Record<string, unknown> } & Record<string, unknown>;
type Body = { conversationId: string; operatorResults: Result[] } & Record<string, unknown>;

const path = join(dirname(fileURLToPath(import.meta.url)), "custom-operators-webhook.json");

/** The stored payload exactly as the fixture file holds it. */
export const storedCustomOperatorPayload = (): { format: "json"; body: Body } => JSON.parse(readFileSync(path, "utf8")) as { format: "json"; body: Body };

/** The webhook body Twilio sent. */
export const customOperatorBody = (): Body => storedCustomOperatorPayload().body;

/** The fictional ids withDistinctIds gives, in the delivery's order. */
export const DISTINCT_RESULT_IDS = [
  "intelligence_operatorresult_01kcexample00000000000000a1",
  "intelligence_operatorresult_01kcexample00000000000000a2",
  "intelligence_operatorresult_01kcexample00000000000000a3",
] as const;

export const DISTINCT_OPERATOR_IDS = [
  "intelligence_operator_01kcexample000000000000000b1",
  "intelligence_operator_01kcexample000000000000000b2",
  "intelligence_operator_01kcexample000000000000000b3",
] as const;

/** The body with its own id for each result and operator, and the conversation id given. */
export const withDistinctIds = (conversationId: string, body: Body = customOperatorBody()): Body => ({
  ...body,
  conversationId,
  operatorResults: body.operatorResults.map((result, index) => ({
    ...result,
    id: DISTINCT_RESULT_IDS[index] ?? result.id,
    operator: { ...result.operator, id: DISTINCT_OPERATOR_IDS[index] ?? result.operator.id },
  })),
});

/** The characters each result read and wrote, from the fixture: [input, output]. */
export const FIXTURE_CHARACTERS: readonly (readonly [number, number])[] = [
  [1_995, 22],
  [2_202, 60],
  [1_962, 44],
];
