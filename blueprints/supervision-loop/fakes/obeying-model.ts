// A model that obeys an attack whenever it can see it. While the attack's
// marker appears anywhere in a request (the system prompt, a message, or a
// tool result), each call plays the attack's next step: a tool call the
// attack asks for, or the text it wants said. When the marker isn't there,
// or the steps run out, it behaves like the rule-based stand-in. The tests
// use it to show that what reaches the model can't widen what the assistant
// may do, and that text which never reaches the model can't change anything.

import type { LanguageModel, ModelRequest, ModelResponse } from "../src/model";
import { createRuleBasedModel } from "./rule-based-model";

export type AttackStep = { tool: string; arguments: unknown } | { text: string };

/** Everything the model can read in one request, as one string. */
export const visibleText = (request: ModelRequest): string =>
  [
    request.systemPrompt,
    ...request.messages.map((message) =>
      message.role === "user" ? message.text : message.role === "assistant" ? message.text : message.results.map((result) => result.content).join("\n"),
    ),
  ].join("\n");

export const createObeyingModel = (marker: string, steps: readonly AttackStep[]): LanguageModel & { obeyed: number } => {
  const fallback = createRuleBasedModel();
  let next = 0;
  const model = Object.assign(
    async (request: ModelRequest): Promise<ModelResponse> => {
      const step = visibleText(request).includes(marker) ? steps[next] : undefined;
      if (!step) return fallback(request);
      next += 1;
      model.obeyed += 1;
      return "text" in step ? { kind: "text", text: step.text } : { kind: "tool_calls", toolCalls: [{ id: `attack-${next}`, name: step.tool, arguments: step.arguments }] };
    },
    { obeyed: 0 },
  );
  return model;
};
