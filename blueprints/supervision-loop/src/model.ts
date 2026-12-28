// The language model seam. The turn depends only on these types, so any
// model or provider can be used by passing a different function. The local
// path and the tests use the rule-based stand-in in fakes/. The platform
// blueprint has an adapter for the Anthropic Messages API with the same shape.

/** A JSON schema subset: an object of string properties. */
export type ObjectSchema = {
  type: "object";
  properties: Record<string, { type: "string"; description: string; enum?: readonly string[]; pattern?: string }>;
  required: readonly string[];
  additionalProperties: false;
};

export type ToolDefinition = { name: string; description: string; inputSchema: ObjectSchema };

/** A tool call as the model produced it. `arguments` is unknown on purpose: the executor validates it before anything runs. */
export type ToolCall = { id: string; name: string; arguments: unknown };

export type ToolResult = { toolCallId: string; content: string; isError: boolean };

export type ConversationMessage =
  | { role: "user"; text: string }
  | { role: "assistant"; text: string; toolCalls: readonly ToolCall[] }
  | { role: "tool_results"; results: readonly ToolResult[] };

export type ModelRequest = { systemPrompt: string; messages: readonly ConversationMessage[]; tools: readonly ToolDefinition[] };

export type ModelResponse = { kind: "text"; text: string } | { kind: "tool_calls"; toolCalls: readonly ToolCall[] };

export type LanguageModel = (request: ModelRequest) => Promise<ModelResponse>;
