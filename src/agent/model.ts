// The language model seam. The rest of the conversation core depends only
// on the LanguageModel type, so a different model or provider can be used
// by passing a different function. Nothing here does I/O.

/** A JSON schema subset: an object of string and boolean properties. */
export type PropertySchema =
  | {
      type: "string";
      description: string;
      enum?: readonly string[];
      maxLength?: number;
      pattern?: string;
    }
  | { type: "boolean"; description: string };

export type ObjectSchema = {
  type: "object";
  properties: Record<string, PropertySchema>;
  required: readonly string[];
  additionalProperties: false;
};

export type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: ObjectSchema;
};

/**
 * A tool call as the model produced it. `arguments` is unknown on purpose:
 * it is model output and the executor validates it before anything runs.
 */
export type ToolCall = { id: string; name: string; arguments: unknown };

export type ToolResult = { toolCallId: string; content: string; isError: boolean };

export type ConversationMessage =
  | { role: "user"; text: string }
  | {
      role: "assistant";
      text: string;
      toolCalls: readonly ToolCall[];
      /**
       * The provider's own content blocks, replayed unchanged on the next
       * request (for example, thinking blocks). Opaque to the core.
       */
      providerContent?: unknown;
    }
  | { role: "tool_results"; results: readonly ToolResult[] };

/**
 * How much the model reasons before it answers, in provider-neutral terms.
 * Each LanguageModel maps it to its own parameters:
 *
 * - off: no reasoning step, where the model allows that. A model that
 *   can't turn reasoning off uses its lowest setting instead.
 * - low: the lowest reasoning setting that still reasons.
 * - default: the provider's default. Nothing is sent.
 */
export type Reasoning = "off" | "low" | "default";

/**
 * Callbacks for a streamed call. A model that streams calls onTextDelta
 * with each piece of text as it arrives, and onToolCall with each tool
 * call once its arguments are complete. A model that doesn't stream may
 * ignore them, and the caller reads the whole response as before.
 */
export type ModelStreamEvents = {
  onTextDelta?: (text: string) => void;
  onToolCall?: (toolCall: ToolCall) => void;
};

export type ModelRequest = {
  systemPrompt: string;
  messages: readonly ConversationMessage[];
  tools: readonly ToolDefinition[];
  /**
   * The start of `systemPrompt` that is the same on every turn. A provider
   * that supports prompt caching may cache the tools and this prefix. The
   * rest of the system prompt changes each turn and is never cached.
   */
  fixedSystemPrefix?: string;
  /** The most output tokens this call may use. The provider's default applies when it's left out. */
  maxOutputTokens?: number;
  /** Aborted when the turn stops waiting for this call, such as on a timeout. */
  signal?: AbortSignal;
  /** How much the model reasons. Left out, the model's own default applies. */
  reasoning?: Reasoning;
  /** Present when the caller wants the reply as it's written. */
  stream?: ModelStreamEvents;
};

export type ModelUsage = {
  /** Every input token, prompt cache reads and writes included. */
  inputTokens: number;
  outputTokens: number;
  /** Input tokens read from the prompt cache, when the provider reports it. */
  cacheReadInputTokens?: number;
  /** Input tokens written to the prompt cache, when the provider reports it. */
  cacheWriteInputTokens?: number;
};

export type ModelResponse = {
  /** The model that answered, for the receipt. */
  model: string;
  usage: ModelUsage;
  latencyMs: number;
  /** Milliseconds from the request to the first text delta of a streamed call, when there was one. */
  firstTextMs?: number;
  /** The reasoning parameters the call actually sent, in words, so a report never claims a setting that wasn't in effect. */
  reasoningApplied?: string;
  /** Optional parameters the provider rejected, which the adapter dropped before sending the call once more. */
  droppedParameters?: readonly string[];
  output:
    | { kind: "text"; text: string }
    | {
        kind: "tool_calls";
        text: string;
        toolCalls: readonly ToolCall[];
        providerContent?: unknown;
      }
    /** The model declined, stopped early, or returned something unusable. */
    | { kind: "stopped"; reason: string };
};

export type LanguageModel = (request: ModelRequest) => Promise<ModelResponse>;
