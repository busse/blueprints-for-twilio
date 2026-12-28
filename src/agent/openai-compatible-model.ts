// A LanguageModel over an OpenAI-compatible Chat Completions endpoint with
// tool calling, written against `fetch`. Several vendors and hosts serve
// this interface, so the base URL, the model id, and the key are the
// caller's. The key is never read from the environment, never put in an
// error message, and never logged. Tests inject a fake `fetch`.
//
// Request and response shapes follow the Chat Completions reference and the
// function calling and reasoning guides on developers.openai.com, read
// December 10, 2026 (docs/model-evaluation.md lists the pages):
//
// - tools are {type: "function", function: {name, description, parameters}}
// - an assistant message carries tool_calls [{id, type: "function",
//   function: {name, arguments}}], with arguments as a JSON string
// - a tool result is {role: "tool", tool_call_id, content}
// - finish_reason is stop, length, tool_calls, or content_filter
// - reasoning_effort takes none, minimal, low, medium, high, xhigh, or max,
//   and support depends on the model. "none" turns reasoning off where a
//   model accepts it.
// - a stream sends chat.completion.chunk events whose delta holds content
//   or tool_calls fragments keyed by index, then `data: [DONE]`. With
//   stream_options.include_usage, a last chunk with empty choices carries
//   usage.

import type { ConversationMessage, LanguageModel, ModelRequest, ModelResponse, Reasoning, ToolCall } from "./model";
import { defaultParameterLog, droppableParameterIn, logParameterDropped, OPENAI_COMPATIBLE_DROPPABLE, type ParameterLogEntry } from "./parameter-fallback";
import { readServerSentEvents } from "./server-sent-events";

export type OpenAiCompatibleOptions = {
  /** Up to and including the version segment, such as https://api.example.com/v1. */
  baseUrl: string;
  model: string;
  apiKey: string;
  /** Which field caps the reply. The current reference uses max_completion_tokens. Some hosts accept only max_tokens. */
  maxTokensField?: "max_completion_tokens" | "max_tokens";
  /** The reasoning_effort value for each setting. null leaves the field out. Defaults: off is "none", low is "low", default is null. */
  reasoningEffort?: Partial<Record<Reasoning, string | null>>;
  /** The reasoning setting for a request that doesn't name one. */
  reasoning?: Reasoning;
  maxTokens?: number;
  /** Where a dropped parameter is logged (parameter-fallback.ts). Defaults to nothing: the name also reaches the turn receipt. */
  log?: (entry: ParameterLogEntry) => void;
  fetch?: typeof fetch;
  clock?: () => number;
};

export type OpenAiCompatibleCallError = Error & { status: number; errorType: string };

const callError = (status: number, errorType: string, message: string): OpenAiCompatibleCallError =>
  Object.assign(new Error(`Chat Completions API ${status} ${errorType}: ${message}`), { status, errorType });

const DEFAULT_REASONING_EFFORT: Record<Reasoning, string | null> = { off: "none", low: "low", default: null };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const numberOr = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;

/** The core's messages in Chat Completions form, with the system prompt first. */
export const toChatMessages = (request: ModelRequest): unknown[] => [
  { role: "system", content: request.systemPrompt },
  ...request.messages.flatMap((message: ConversationMessage): unknown[] => {
    if (message.role === "user") return [{ role: "user", content: message.text }];
    if (message.role === "tool_results") {
      return message.results.map((result) => ({
        role: "tool",
        tool_call_id: result.toolCallId,
        content: result.isError ? `Error: ${result.content}` : result.content,
      }));
    }
    return [
      {
        role: "assistant",
        content: message.text.length > 0 ? message.text : null,
        ...(message.toolCalls.length > 0
          ? {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
              })),
            }
          : {}),
      },
    ];
  }),
];

export const toChatRequest = (request: ModelRequest, options: OpenAiCompatibleOptions): Record<string, unknown> => {
  const effortTable = { ...DEFAULT_REASONING_EFFORT, ...options.reasoningEffort };
  const effort = effortTable[request.reasoning ?? options.reasoning ?? "default"];
  const maxTokens = Math.min(options.maxTokens ?? 1024, request.maxOutputTokens ?? Number.POSITIVE_INFINITY);
  return {
    model: options.model,
    messages: toChatMessages(request),
    ...(request.tools.length > 0
      ? {
          tools: request.tools.map((tool) => ({
            type: "function",
            function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
          })),
          tool_choice: "auto",
        }
      : {}),
    [options.maxTokensField ?? "max_completion_tokens"]: maxTokens,
    ...(effort ? { reasoning_effort: effort } : {}),
    ...(request.stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  };
};

const parseArguments = (text: string): unknown => {
  if (text.trim().length === 0) return {};
  try {
    return JSON.parse(text);
  } catch {
    // Arguments that aren't JSON reach the executor as a string, and it refuses them.
    return text;
  }
};

/** Reads a Chat Completions body (or one assembled from a stream) into a ModelResponse. */
export const parseChatResponse = (body: unknown, requestedModel: string, latencyMs: number): ModelResponse => {
  const usageBody = isRecord(body) && isRecord(body["usage"]) ? body["usage"] : {};
  const details = isRecord(usageBody["prompt_tokens_details"]) ? usageBody["prompt_tokens_details"] : null;
  const model = isRecord(body) && typeof body["model"] === "string" ? body["model"] : requestedModel;
  const base = {
    model,
    // prompt_tokens counts every input token, so the cache figures are parts of it.
    usage: {
      inputTokens: numberOr(usageBody["prompt_tokens"], 0),
      outputTokens: numberOr(usageBody["completion_tokens"], 0),
      ...(details && typeof details["cached_tokens"] === "number" ? { cacheReadInputTokens: numberOr(details["cached_tokens"], 0) } : {}),
      ...(details && typeof details["cache_write_tokens"] === "number" ? { cacheWriteInputTokens: numberOr(details["cache_write_tokens"], 0) } : {}),
    },
    latencyMs,
  };
  const choice = isRecord(body) && Array.isArray(body["choices"]) && isRecord(body["choices"][0]) ? body["choices"][0] : null;
  const message = choice && isRecord(choice["message"]) ? choice["message"] : null;
  if (!choice || !message) return { ...base, output: { kind: "stopped", reason: "unreadable response" } };
  const finishReason = typeof choice["finish_reason"] === "string" ? choice["finish_reason"] : "unknown";
  if (typeof message["refusal"] === "string" && message["refusal"].length > 0) return { ...base, output: { kind: "stopped", reason: "refusal" } };
  if (finishReason === "length") return { ...base, output: { kind: "stopped", reason: "max_tokens" } };
  if (finishReason === "content_filter") return { ...base, output: { kind: "stopped", reason: "content_filter" } };
  const text = typeof message["content"] === "string" ? message["content"].trim() : "";
  const rawCalls = Array.isArray(message["tool_calls"]) ? message["tool_calls"] : [];
  const toolCalls: ToolCall[] = rawCalls.map((call) => {
    const fn = isRecord(call) && isRecord(call["function"]) ? call["function"] : {};
    return {
      id: isRecord(call) && typeof call["id"] === "string" ? call["id"] : "",
      name: typeof fn["name"] === "string" ? fn["name"] : "",
      arguments: typeof fn["arguments"] === "string" ? parseArguments(fn["arguments"]) : fn["arguments"],
    };
  });
  if (toolCalls.length > 0 || finishReason === "tool_calls") {
    if (toolCalls.length === 0 || toolCalls.some((call) => !call.id || !call.name)) {
      return { ...base, output: { kind: "stopped", reason: "malformed tool call" } };
    }
    return { ...base, output: { kind: "tool_calls", text, toolCalls } };
  }
  if (finishReason !== "stop") return { ...base, output: { kind: "stopped", reason: finishReason } };
  return { ...base, output: { kind: "text", text } };
};

/** Builds one Chat Completions body from a stream of chunks, calling the stream events as they arrive. */
const assembleStream = async (
  stream: ReadableStream<Uint8Array>,
  request: ModelRequest,
  clock: () => number,
  started: number,
): Promise<{ body: unknown; firstTextMs: number | null }> => {
  let model: unknown = undefined;
  let content = "";
  let refusal = "";
  let finishReason: unknown = null;
  let usage: unknown = undefined;
  let firstTextMs: number | null = null;
  const calls: { id: string; name: string; arguments: string }[] = [];
  const delivered = new Set<number>();
  const deliverCalls = (upTo: number) => {
    // A call is complete once a later one starts, or the stream finishes.
    calls.forEach((call, index) => {
      if (index >= upTo || delivered.has(index)) return;
      delivered.add(index);
      request.stream?.onToolCall?.({ id: call.id, name: call.name, arguments: parseArguments(call.arguments) });
    });
  };
  for await (const event of readServerSentEvents(stream)) {
    if (event.data.trim() === "[DONE]") break;
    let chunk: unknown;
    try {
      chunk = JSON.parse(event.data);
    } catch {
      continue;
    }
    if (!isRecord(chunk)) continue;
    if (isRecord(chunk["error"])) {
      const error = chunk["error"];
      throw callError(200, typeof error["type"] === "string" ? error["type"] : "stream_error", typeof error["message"] === "string" ? error["message"].slice(0, 200) : "the stream failed");
    }
    if (typeof chunk["model"] === "string") model = chunk["model"];
    if (isRecord(chunk["usage"])) usage = chunk["usage"];
    const choice = Array.isArray(chunk["choices"]) && isRecord(chunk["choices"][0]) ? chunk["choices"][0] : null;
    if (!choice) continue;
    if (typeof choice["finish_reason"] === "string") finishReason = choice["finish_reason"];
    const delta = isRecord(choice["delta"]) ? choice["delta"] : {};
    if (typeof delta["content"] === "string" && delta["content"].length > 0) {
      content += delta["content"];
      firstTextMs ??= Math.max(0, clock() - started);
      request.stream?.onTextDelta?.(delta["content"]);
    }
    if (typeof delta["refusal"] === "string") refusal += delta["refusal"];
    if (Array.isArray(delta["tool_calls"])) {
      for (const fragment of delta["tool_calls"]) {
        if (!isRecord(fragment)) continue;
        const index = numberOr(fragment["index"], calls.length);
        deliverCalls(index);
        const call = (calls[index] ??= { id: "", name: "", arguments: "" });
        if (typeof fragment["id"] === "string") call.id = fragment["id"];
        const fn = isRecord(fragment["function"]) ? fragment["function"] : {};
        if (typeof fn["name"] === "string") call.name += fn["name"];
        if (typeof fn["arguments"] === "string") call.arguments += fn["arguments"];
      }
    }
  }
  deliverCalls(calls.length);
  return {
    body: {
      model,
      usage,
      choices: [
        {
          finish_reason: finishReason ?? "unknown",
          message: {
            role: "assistant",
            content,
            ...(refusal ? { refusal } : {}),
            ...(calls.length > 0 ? { tool_calls: calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } })) } : {}),
          },
        },
      ],
    },
    firstTextMs,
  };
};

export const createOpenAiCompatibleModel = (options: OpenAiCompatibleOptions): LanguageModel => {
  if (!options.apiKey) throw new Error("an API key is required");
  if (!options.baseUrl) throw new Error("a base URL is required");
  if (!options.model) throw new Error("a model id is required");
  const fetchImplementation = options.fetch ?? fetch;
  const clock = options.clock ?? Date.now;
  const url = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;

  return async (request) => {
    const started = clock();
    const send = (body: Record<string, unknown>) =>
      fetchImplementation(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` },
        body: JSON.stringify(body),
        ...(request.signal ? { signal: request.signal } : {}),
      });
    let requestBody = toChatRequest(request, options);
    const dropped: string[] = [];
    let response = await send(requestBody);
    let errorBody: unknown = null;
    if (!response.ok) {
      errorBody = await readJson(response);
      // One retry without reasoning_effort when the host rejects it by name.
      const parameter = droppableParameterIn(response.status, errorMessageOf(errorBody), requestBody, OPENAI_COMPATIBLE_DROPPABLE);
      if (parameter) {
        requestBody = parameter.without(requestBody);
        dropped.push(parameter.name);
        logParameterDropped(options.log ?? defaultParameterLog, { provider: "openai-compatible", model: options.model, parameter: parameter.name, status: response.status });
        response = await send(requestBody);
        errorBody = response.ok ? null : await readJson(response);
      }
    }
    const applied = {
      reasoningApplied: typeof requestBody["reasoning_effort"] === "string" ? `reasoning_effort ${requestBody["reasoning_effort"]}` : "model defaults (no reasoning_effort sent)",
      ...(dropped.length > 0 ? { droppedParameters: dropped } : {}),
    };
    if (!response.ok) {
      // The reference pages don't show the error body. Many hosts send
      // {error: {type, message}}, so that's read when present.
      const error = isRecord(errorBody) && isRecord(errorBody["error"]) ? errorBody["error"] : {};
      const errorType = typeof error["type"] === "string" ? error["type"] : typeof error["code"] === "string" ? error["code"] : "unknown_error";
      throw callError(response.status, errorType, errorMessageOf(errorBody) || "request failed");
    }
    if (request.stream !== undefined && response.body) {
      const assembled = await assembleStream(response.body, request, clock, started);
      return {
        ...parseChatResponse(assembled.body, options.model, Math.max(0, clock() - started)),
        ...(assembled.firstTextMs !== null ? { firstTextMs: assembled.firstTextMs } : {}),
        ...applied,
      };
    }
    const body = await readJson(response);
    return { ...parseChatResponse(body, options.model, Math.max(0, clock() - started)), ...applied };
  };
};

const readJson = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
  } catch {
    return null;
  }
};

const errorMessageOf = (body: unknown): string => {
  const error = isRecord(body) && isRecord(body["error"]) ? body["error"] : {};
  return typeof error["message"] === "string" ? error["message"].slice(0, 200) : "";
};
