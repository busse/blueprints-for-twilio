// A LanguageModel over the Anthropic Messages API with tool use, written
// against `fetch` so it runs in Workers and Node.js without an SDK. The
// API key is passed in by the caller. It is never read from the
// environment, never put in an error message, and never logged. Tests
// inject a fake `fetch`. Nothing here calls the network at import time.

import type {
  ConversationMessage,
  LanguageModel,
  ModelRequest,
  ModelResponse,
  Reasoning,
  ToolCall,
} from "./model";
import { anthropicCapabilitiesFor } from "./anthropic-capabilities";
import { ANTHROPIC_DROPPABLE, defaultParameterLog, droppableParameterIn, logParameterDropped, type ParameterLogEntry } from "./parameter-fallback";
import { readServerSentEvents } from "./server-sent-events";

export const DEFAULT_ANTHROPIC_MODEL = "claude-haiku-5-5";
export const ANTHROPIC_API_VERSION = "2026-10-21";
const DEFAULT_BASE_URL = "https://api.anthropic.com";

export type AnthropicModelOptions = {
  apiKey: string;
  model?: string;
  maxTokens?: number;
  /** `output_config.effort`. Left out of the request when not set. It wins over the effort a reasoning setting implies. */
  effort?: "low" | "medium" | "high";
  /** The reasoning setting for a request that doesn't name one. Left out, the model's default applies. */
  reasoning?: Reasoning;
  /** Where a dropped parameter is logged (parameter-fallback.ts). Defaults to nothing: the name also reaches the turn receipt. */
  log?: (entry: ParameterLogEntry) => void;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Milliseconds, for latency. Defaults to Date.now. */
  clock?: () => number;
};

/** A failed call. The message never carries the key or request headers. */
export type AnthropicCallError = Error & { status: number; errorType: string };

const callError = (status: number, errorType: string, message: string): AnthropicCallError =>
  Object.assign(new Error(`Anthropic API ${status} ${errorType}: ${message}`), { status, errorType });

type ContentBlock = Record<string, unknown> & { type: string };

const toApiMessages = (messages: readonly ConversationMessage[]): unknown[] =>
  messages.map((message) => {
    if (message.role === "user") return { role: "user", content: message.text };
    if (message.role === "tool_results") {
      return {
        role: "user",
        content: message.results.map((result) => ({
          type: "tool_result",
          tool_use_id: result.toolCallId,
          content: result.content,
          is_error: result.isError,
        })),
      };
    }
    // Replay the provider's own blocks unchanged when we have them, so
    // thinking blocks stay valid. Otherwise rebuild text and tool_use blocks.
    if (Array.isArray(message.providerContent)) {
      return { role: "assistant", content: message.providerContent };
    }
    const content: unknown[] = [];
    if (message.text) content.push({ type: "text", text: message.text });
    for (const call of message.toolCalls) {
      content.push({ type: "tool_use", id: call.id, name: call.name, input: call.arguments });
    }
    return { role: "assistant", content };
  });

type SystemBlock = { type: "text"; text: string; cache_control?: { type: "ephemeral" } };

/**
 * The system prompt as text blocks. When the request names a fixed prefix,
 * that prefix is its own block with a cache breakpoint, so the tools and
 * the fixed instructions can be read from the prompt cache. The per-turn
 * records follow in a second block with no breakpoint. A prefix below the
 * model's minimum cacheable length isn't cached, and the request still
 * succeeds.
 */
export const systemBlocks = (request: ModelRequest): string | SystemBlock[] => {
  const prefix = request.fixedSystemPrefix;
  if (!prefix || !request.systemPrompt.startsWith(prefix)) return request.systemPrompt;
  const rest = request.systemPrompt.slice(prefix.length).trim();
  const blocks: SystemBlock[] = [{ type: "text", text: prefix, cache_control: { type: "ephemeral" } }];
  if (rest) blocks.push({ type: "text", text: rest });
  return blocks;
};

type ReasoningFields = { thinking?: { type: "disabled" | "between_tools" }; output_config?: { effort: "low" | "medium" | "high" } };

/**
 * The request fields for a reasoning setting on a model, limited to what
 * the model accepts (anthropic-capabilities.ts). "default" sends nothing.
 * "low" sends effort low where the model takes effort. "off" turns thinking
 * off where the model allows it, sends nothing where thinking is already
 * off by default, and sends effort low where thinking can't be turned off.
 * An effort set on the model's options wins over the one "low" implies. A
 * model the table doesn't know gets neither field.
 */
export const anthropicReasoningFields = (reasoning: Reasoning | undefined, model: string, effort?: "low" | "medium" | "high"): ReasoningFields => {
  const capabilities = anthropicCapabilitiesFor(model);
  if (!capabilities) return {};
  const withEffort = (fallback: "low" | "medium" | "high" | null): ReasoningFields => {
    const chosen = effort ?? fallback;
    return chosen && capabilities.effort ? { output_config: { effort: chosen } } : {};
  };
  if (reasoning === "off") {
    if (capabilities.thinkingOff === null) return withEffort("low");
    if (capabilities.thinkingOff === "already-off") return withEffort(null);
    return { thinking: { type: capabilities.thinkingOff }, ...withEffort(null) };
  }
  if (reasoning === "low") return withEffort("low");
  return withEffort(null);
};

/** Says in words what a request's reasoning fields ask for, for reports and logs. */
export const describeReasoningFields = (fields: { thinking?: { type: string }; output_config?: { effort: string } }, model: string): string => {
  const capabilities = anthropicCapabilitiesFor(model);
  const parts = [
    ...(fields.thinking ? [`thinking ${fields.thinking.type}`] : []),
    ...(fields.output_config ? [`effort ${fields.output_config.effort}`] : []),
  ];
  if (parts.length > 0) return parts.join(", ");
  if (!capabilities) return "model defaults (model not in the capability table)";
  return capabilities.thinkingByDefault ? "model defaults (thinking on)" : "model defaults (thinking off)";
};

const toApiRequest = (request: ModelRequest, options: AnthropicModelOptions, model: string) => ({
  model,
  max_tokens: Math.min(options.maxTokens ?? 1024, request.maxOutputTokens ?? Number.POSITIVE_INFINITY),
  system: systemBlocks(request),
  messages: toApiMessages(request.messages),
  tools: request.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  })),
  tool_choice: { type: "auto" },
  ...anthropicReasoningFields(request.reasoning ?? options.reasoning, model, options.effort),
  ...(request.stream ? { stream: true } : {}),
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const numberOr = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;

/** Reads a Messages API response body into a ModelResponse. */
export const parseAnthropicResponse = (
  body: unknown,
  requestedModel: string,
  latencyMs: number,
): ModelResponse => {
  const usageBody = isRecord(body) && isRecord(body["usage"]) ? body["usage"] : {};
  // Cache reads and writes are input too, so inputTokens counts them. The
  // two cache figures, when the response reports them, let the receipt
  // price them at the cache rates.
  const usage = {
    inputTokens:
      numberOr(usageBody["input_tokens"], 0) +
      numberOr(usageBody["cache_read_input_tokens"], 0) +
      numberOr(usageBody["cache_creation_input_tokens"], 0),
    outputTokens: numberOr(usageBody["output_tokens"], 0),
    ...(typeof usageBody["cache_read_input_tokens"] === "number" ? { cacheReadInputTokens: numberOr(usageBody["cache_read_input_tokens"], 0) } : {}),
    ...(typeof usageBody["cache_creation_input_tokens"] === "number" ? { cacheWriteInputTokens: numberOr(usageBody["cache_creation_input_tokens"], 0) } : {}),
  };
  const model = isRecord(body) && typeof body["model"] === "string" ? body["model"] : requestedModel;
  const base = { model, usage, latencyMs };
  if (!isRecord(body) || !Array.isArray(body["content"])) {
    return { ...base, output: { kind: "stopped", reason: "unreadable response" } };
  }
  const stopReason = typeof body["stop_reason"] === "string" ? body["stop_reason"] : "unknown";
  if (stopReason === "refusal") return { ...base, output: { kind: "stopped", reason: "refusal" } };
  if (stopReason === "max_tokens") return { ...base, output: { kind: "stopped", reason: "max_tokens" } };

  const blocks = body["content"].filter((block): block is ContentBlock => isRecord(block) && typeof block["type"] === "string");
  const text = blocks
    .filter((block) => block.type === "text" && typeof block["text"] === "string")
    .map((block) => block["text"] as string)
    .join("\n")
    .trim();
  const toolCalls: ToolCall[] = blocks
    .filter((block) => block.type === "tool_use")
    .map((block) => ({
      id: typeof block["id"] === "string" ? block["id"] : "",
      name: typeof block["name"] === "string" ? block["name"] : "",
      arguments: block["input"],
    }));

  if (stopReason === "tool_use" || toolCalls.length > 0) {
    if (toolCalls.some((call) => !call.id || !call.name)) {
      return { ...base, output: { kind: "stopped", reason: "malformed tool call" } };
    }
    return { ...base, output: { kind: "tool_calls", text, toolCalls, providerContent: body["content"] } };
  }
  if (stopReason !== "end_turn" && stopReason !== "stop_sequence") {
    return { ...base, output: { kind: "stopped", reason: stopReason } };
  }
  return { ...base, output: { kind: "text", text } };
};

export const createAnthropicModel = (options: AnthropicModelOptions): LanguageModel => {
  if (!options.apiKey) throw new Error("an Anthropic API key is required");
  const model = options.model ?? DEFAULT_ANTHROPIC_MODEL;
  const fetchImplementation = options.fetch ?? fetch;
  const clock = options.clock ?? Date.now;
  const url = `${options.baseUrl ?? DEFAULT_BASE_URL}/v1/messages`;

  return async (request) => {
    const started = clock();
    const send = (body: Record<string, unknown>) =>
      fetchImplementation(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": options.apiKey,
          "anthropic-version": ANTHROPIC_API_VERSION,
        },
        body: JSON.stringify(body),
        ...(request.signal ? { signal: request.signal } : {}),
      });
    let requestBody: Record<string, unknown> = toApiRequest(request, options, model);
    const dropped: string[] = [];
    let response = await send(requestBody);
    let errorBody: unknown = null;
    if (!response.ok) {
      errorBody = await readJson(response);
      // One retry without an optional parameter the model rejected by name.
      const parameter = droppableParameterIn(response.status, errorMessageOf(errorBody), requestBody, ANTHROPIC_DROPPABLE);
      if (parameter) {
        requestBody = parameter.without(requestBody);
        dropped.push(parameter.name);
        logParameterDropped(options.log ?? defaultParameterLog, { provider: "anthropic", model, parameter: parameter.name, status: response.status });
        response = await send(requestBody);
        errorBody = response.ok ? null : await readJson(response);
      }
    }
    const applied = {
      reasoningApplied: describeReasoningFields(requestBody as { thinking?: { type: string }; output_config?: { effort: string } }, model),
      ...(dropped.length > 0 ? { droppedParameters: dropped } : {}),
    };
    if (!response.ok) {
      const error = isRecord(errorBody) && isRecord(errorBody["error"]) ? errorBody["error"] : {};
      const errorType = typeof error["type"] === "string" ? error["type"] : "unknown_error";
      throw callError(response.status, errorType, errorMessageOf(errorBody) || "request failed");
    }
    if (request.stream !== undefined && response.body) {
      const assembled = await assembleStream(response.body, request, clock, started);
      return {
        ...parseAnthropicResponse(assembled.body, model, Math.max(0, clock() - started)),
        ...(assembled.firstTextMs !== null ? { firstTextMs: assembled.firstTextMs } : {}),
        ...applied,
      };
    }
    const body = await readJson(response);
    return { ...parseAnthropicResponse(body, model, Math.max(0, clock() - started)), ...applied };
  };
};

const readJson = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
  } catch {
    return null;
  }
};

/** The provider's error message, cut to 200 characters, or "". */
const errorMessageOf = (body: unknown): string => {
  const error = isRecord(body) && isRecord(body["error"]) ? body["error"] : {};
  return typeof error["message"] === "string" ? error["message"].slice(0, 200) : "";
};

/**
 * Builds the same body a non-streamed call returns from the stream's
 * events, so one parser reads both. Text deltas go to onTextDelta as they
 * arrive. A tool call goes to onToolCall when its block closes and its
 * arguments are complete. Thinking blocks keep their text and signature,
 * so they can be replayed unchanged.
 */
const assembleStream = async (
  stream: ReadableStream<Uint8Array>,
  request: ModelRequest,
  clock: () => number,
  started: number,
): Promise<{ body: unknown; firstTextMs: number | null }> => {
  let message: Record<string, unknown> = {};
  const blocks: ContentBlock[] = [];
  const partialJson = new Map<number, string>();
  let usage: Record<string, unknown> = {};
  let stopReason: unknown = null;
  let firstTextMs: number | null = null;
  for await (const event of readServerSentEvents(stream)) {
    let data: unknown;
    try {
      data = JSON.parse(event.data);
    } catch {
      continue;
    }
    if (!isRecord(data)) continue;
    switch (data["type"]) {
      case "message_start": {
        message = isRecord(data["message"]) ? data["message"] : {};
        usage = isRecord(message["usage"]) ? { ...message["usage"] } : {};
        break;
      }
      case "content_block_start": {
        const index = numberOr(data["index"], blocks.length);
        const block = isRecord(data["content_block"]) && typeof data["content_block"]["type"] === "string" ? (data["content_block"] as ContentBlock) : { type: "unknown" };
        blocks[index] = { ...block };
        break;
      }
      case "content_block_delta": {
        const index = numberOr(data["index"], -1);
        const block = blocks[index];
        const delta = isRecord(data["delta"]) ? data["delta"] : {};
        if (!block) break;
        if (delta["type"] === "text_delta" && typeof delta["text"] === "string") {
          block["text"] = `${typeof block["text"] === "string" ? block["text"] : ""}${delta["text"]}`;
          if (delta["text"].length > 0) {
            firstTextMs ??= Math.max(0, clock() - started);
            request.stream?.onTextDelta?.(delta["text"]);
          }
        } else if (delta["type"] === "input_json_delta" && typeof delta["partial_json"] === "string") {
          partialJson.set(index, `${partialJson.get(index) ?? ""}${delta["partial_json"]}`);
        } else if (delta["type"] === "thinking_delta" && typeof delta["thinking"] === "string") {
          block["thinking"] = `${typeof block["thinking"] === "string" ? block["thinking"] : ""}${delta["thinking"]}`;
        } else if (delta["type"] === "signature_delta" && typeof delta["signature"] === "string") {
          block["signature"] = delta["signature"];
        }
        break;
      }
      case "content_block_stop": {
        const index = numberOr(data["index"], -1);
        const block = blocks[index];
        if (!block || block.type !== "tool_use") break;
        const json = partialJson.get(index) ?? "";
        try {
          block["input"] = json.trim().length > 0 ? JSON.parse(json) : (block["input"] ?? {});
        } catch {
          // Arguments that aren't JSON reach the executor as a string, and it refuses them.
          block["input"] = json;
        }
        if (typeof block["id"] === "string" && typeof block["name"] === "string") {
          request.stream?.onToolCall?.({ id: block["id"], name: block["name"], arguments: block["input"] });
        }
        break;
      }
      case "message_delta": {
        const delta = isRecord(data["delta"]) ? data["delta"] : {};
        if ("stop_reason" in delta) stopReason = delta["stop_reason"];
        if (isRecord(data["usage"])) usage = { ...usage, ...data["usage"] };
        break;
      }
      case "error": {
        const error = isRecord(data["error"]) ? data["error"] : {};
        const errorType = typeof error["type"] === "string" ? error["type"] : "stream_error";
        const errorMessage = typeof error["message"] === "string" ? error["message"].slice(0, 200) : "the stream failed";
        throw callError(200, errorType, errorMessage);
      }
      default:
        break;
    }
  }
  return {
    body: { ...message, content: blocks.filter((block) => block !== undefined), stop_reason: stopReason ?? "unknown", usage },
    firstTextMs,
  };
};
