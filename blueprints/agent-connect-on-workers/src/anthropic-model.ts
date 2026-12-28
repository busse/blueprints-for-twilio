// The AssistantModel over the Anthropic Messages API, written against fetch
// so it runs in Workers with no SDK. Text in, text out: this blueprint's
// assistant uses no tools. The API key is passed in, never logged, and never
// put in an error message.

import type { AssistantModel } from "./assistant";

export const DEFAULT_ANTHROPIC_MODEL = "claude-haiku-5-5";
export const ANTHROPIC_API_VERSION = "2026-10-21";

export type AnthropicModelOptions = {
  apiKey: string;
  model?: string;
  /** Short spoken replies need few tokens. */
  maxTokens?: number;
};

export const createAnthropicModel = (options: AnthropicModelOptions): AssistantModel => {
  if (options.apiKey === "") throw new Error("An Anthropic API key is required.");
  const model = options.model ?? DEFAULT_ANTHROPIC_MODEL;
  return async ({ systemPrompt, turns }) => {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": options.apiKey, "anthropic-version": ANTHROPIC_API_VERSION },
      body: JSON.stringify({
        model,
        max_tokens: options.maxTokens ?? 300,
        system: systemPrompt,
        messages: turns.map((turn) => ({ role: turn.role === "caller" ? "user" : "assistant", content: turn.text })),
      }),
      // A caller is waiting. A slow answer is dropped for the fallback.
      signal: AbortSignal.timeout(8_000),
    });
    const body = (await response.json().catch(() => null)) as { content?: { type?: string; text?: string }[]; error?: { type?: string } } | null;
    if (!response.ok) throw new Error(`The Anthropic API answered ${response.status} ${body?.error?.type ?? "unknown_error"}.`);
    return (body?.content ?? [])
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join(" ")
      .trim();
  };
};
