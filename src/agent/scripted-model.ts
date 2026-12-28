// A deterministic LanguageModel for tests. It returns whatever the script
// says, including hostile output: tool calls that don't exist, arguments
// that carry another firm's ids, malformed arguments, and text that answers
// questions the assistant must never answer. It records every request so
// tests can inspect what the model was shown.

import type { LanguageModel, ModelRequest, ModelResponse, ToolCall } from "./model";

export type ScriptedReply =
  | { text: string }
  | { toolCalls: readonly { name: string; arguments: unknown }[]; text?: string }
  | { stopped: string }
  | { throws: string };

/** A fixed reply, or a function of the request (to echo or react to it). */
export type ScriptStep = ScriptedReply | ((request: ModelRequest) => ScriptedReply);

export type ScriptedModel = {
  model: LanguageModel;
  requests: ModelRequest[];
};

export const SCRIPTED_MODEL_NAME = "scripted-model";

export const createScriptedModel = (
  steps: readonly ScriptStep[],
  options: { usagePerCall?: { inputTokens: number; outputTokens: number }; repeatLast?: boolean } = {},
): ScriptedModel => {
  const requests: ModelRequest[] = [];
  const usage = options.usagePerCall ?? { inputTokens: 100, outputTokens: 20 };

  const model: LanguageModel = async (request) => {
    requests.push(request);
    const index = options.repeatLast ? Math.min(requests.length - 1, steps.length - 1) : requests.length - 1;
    const step = steps[index];
    const reply: ScriptedReply =
      step === undefined ? { text: "Could you tell me a little more?" } : typeof step === "function" ? step(request) : step;

    if ("throws" in reply) throw new Error(reply.throws);
    const base = { model: SCRIPTED_MODEL_NAME, usage, latencyMs: 5 };
    if ("stopped" in reply) return { ...base, output: { kind: "stopped", reason: reply.stopped } };
    // A streamed request gets its text in word-sized deltas, then each tool
    // call, the way a provider's stream delivers them.
    const streamText = (text: string) => {
      for (const piece of text.match(/\S+\s*/g) ?? []) request.stream?.onTextDelta?.(piece);
    };
    if ("toolCalls" in reply) {
      const toolCalls: ToolCall[] = reply.toolCalls.map((call, position) => ({
        id: `call-${requests.length}-${position + 1}`,
        name: call.name,
        arguments: call.arguments,
      }));
      streamText(reply.text ?? "");
      for (const toolCall of toolCalls) request.stream?.onToolCall?.(toolCall);
      return { ...base, output: { kind: "tool_calls", text: reply.text ?? "", toolCalls } } satisfies ModelResponse;
    }
    streamText(reply.text);
    return { ...base, output: { kind: "text", text: reply.text } };
  };

  return { model, requests };
};
