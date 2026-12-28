// The OpenAI-compatible Chat Completions model over an injected fake
// fetch. Nothing here reaches the network: every test passes its own
// fetch, and the guard below fails any test that would reach the real one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ModelRequest } from "../../src/agent/model";
import { createOpenAiCompatibleModel, parseChatResponse, toChatRequest } from "../../src/agent/openai-compatible-model";
import { TOOL_DEFINITIONS } from "../../src/agent/tools";

const API_KEY = "test-key-not-real";
const BASE_URL = "https://models.example/v1";

type Captured = { url: string; init: RequestInit };

const jsonFetch = (status: number, body: unknown, captured: Captured[] = []) =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    captured.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

const chunkFetch = (chunks: readonly unknown[], captured: Captured[] = []) =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    captured.push({ url: String(url), init: init ?? {} });
    const text = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
    const bytes = new TextEncoder().encode(text);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < bytes.length; index += 23) controller.enqueue(bytes.slice(index, index + 23));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;

const request: ModelRequest = {
  systemPrompt: "system text",
  messages: [{ role: "user", text: "Please confirm." }],
  tools: [TOOL_DEFINITIONS.confirm_appointment, TOOL_DEFINITIONS.reschedule_appointment],
  maxOutputTokens: 600,
};

const textBody = (text: string, finishReason = "stop") => ({
  model: "example-model",
  choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: finishReason }],
  usage: { prompt_tokens: 120, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 64 } },
});

const options = { baseUrl: BASE_URL, model: "example-model", apiKey: API_KEY };

beforeEach(() => {
  vi.stubGlobal("fetch", () => Promise.reject(new Error("the real fetch must not be called in tests")));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the request", () => {
  it("posts to chat/completions with a bearer key, the system prompt first, and function tools", async () => {
    const captured: Captured[] = [];
    const model = createOpenAiCompatibleModel({ ...options, baseUrl: `${BASE_URL}/`, fetch: jsonFetch(200, textBody("Hi"), captured) });
    await model(request);
    const { url, init } = captured[0]!;
    expect(url).toBe("https://models.example/v1/chat/completions");
    expect((init.headers as Record<string, string>)["authorization"]).toBe(`Bearer ${API_KEY}`);
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe("example-model");
    expect(body.messages).toEqual([
      { role: "system", content: "system text" },
      { role: "user", content: "Please confirm." },
    ]);
    expect(body.tools[1]).toEqual({
      type: "function",
      function: { name: "reschedule_appointment", description: TOOL_DEFINITIONS.reschedule_appointment.description, parameters: TOOL_DEFINITIONS.reschedule_appointment.inputSchema },
    });
    expect(body.tool_choice).toBe("auto");
    expect(body.max_completion_tokens).toBe(600);
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(body).not.toHaveProperty("stream");
  });

  it("replays tool calls with string arguments and sends tool results with their ids", () => {
    const body = toChatRequest(
      {
        ...request,
        messages: [
          { role: "user", text: "move it" },
          { role: "assistant", text: "", toolCalls: [{ id: "call_1", name: "list_open_slots", arguments: { part_of_day: "any" } }] },
          { role: "tool_results", results: [{ toolCallId: "call_1", content: "{\"slots\":[]}", isError: false }] },
          { role: "assistant", text: "Which day?", toolCalls: [] },
        ],
      },
      options,
    );
    expect(body["messages"]).toEqual([
      { role: "system", content: "system text" },
      { role: "user", content: "move it" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "list_open_slots", arguments: "{\"part_of_day\":\"any\"}" } }] },
      { role: "tool", tool_call_id: "call_1", content: "{\"slots\":[]}" },
      { role: "assistant", content: "Which day?" },
    ]);
  });

  it("maps reasoning to reasoning_effort, with values a host can override, and leaves tools out when there are none", () => {
    expect(toChatRequest({ ...request, reasoning: "off" }, options)["reasoning_effort"]).toBe("none");
    expect(toChatRequest({ ...request, reasoning: "low" }, options)["reasoning_effort"]).toBe("low");
    expect(toChatRequest({ ...request, reasoning: "default" }, options)).not.toHaveProperty("reasoning_effort");
    expect(toChatRequest({ ...request, reasoning: "off" }, { ...options, reasoningEffort: { off: "minimal" } })["reasoning_effort"]).toBe("minimal");
    expect(toChatRequest({ ...request, reasoning: "off" }, { ...options, reasoningEffort: { off: null } })).not.toHaveProperty("reasoning_effort");
    const noTools = toChatRequest({ ...request, tools: [] }, { ...options, maxTokensField: "max_tokens" });
    expect(noTools).not.toHaveProperty("tools");
    expect(noTools).not.toHaveProperty("tool_choice");
    expect(noTools["max_tokens"]).toBe(600);
  });
});

describe("the response", () => {
  it("reads text, usage, and cached input", async () => {
    const model = createOpenAiCompatibleModel({ ...options, fetch: jsonFetch(200, textBody("Which day works?")) });
    const response = await model(request);
    expect(response.output).toEqual({ kind: "text", text: "Which day works?" });
    expect(response.usage).toEqual({ inputTokens: 120, outputTokens: 8, cacheReadInputTokens: 64 });
  });

  it("reads tool calls and parses their arguments", () => {
    const parsed = parseChatResponse(
      {
        choices: [
          {
            finish_reason: "tool_calls",
            message: { role: "assistant", content: null, tool_calls: [{ id: "call_9", type: "function", function: { name: "reschedule_appointment", arguments: "{\"slot_id\":\"slot-2\"}" } }] },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      },
      "example-model",
      12,
    );
    expect(parsed.output).toEqual({ kind: "tool_calls", text: "", toolCalls: [{ id: "call_9", name: "reschedule_appointment", arguments: { slot_id: "slot-2" } }] });
  });

  it.each([
    ["max_tokens", textBody("cut off", "length")],
    ["content_filter", textBody("", "content_filter")],
    ["refusal", { choices: [{ finish_reason: "stop", message: { role: "assistant", content: null, refusal: "I can't help with that." } }] }],
    ["unreadable response", { nothing: true }],
    ["malformed tool call", { choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ type: "function", function: { arguments: "{}" } }] } }] }],
  ])("reports %s as a stop", (reason, body) => {
    expect(parseChatResponse(body, "example-model", 1).output).toEqual({ kind: "stopped", reason });
  });

  it("throws on an error status without putting the key in the message", async () => {
    const model = createOpenAiCompatibleModel({ ...options, fetch: jsonFetch(401, { error: { type: "invalid_request_error", message: "Bad key" } }) });
    const error = await model(request).catch((caught: unknown) => caught);
    expect((error as Error).message).toBe("Chat Completions API 401 invalid_request_error: Bad key");
    expect(JSON.stringify(error)).not.toContain(API_KEY);
    expect((error as Error).message).not.toContain(API_KEY);
  });

  it("requires a key, a base URL, and a model", () => {
    expect(() => createOpenAiCompatibleModel({ ...options, apiKey: "" })).toThrow("an API key is required");
    expect(() => createOpenAiCompatibleModel({ ...options, baseUrl: "" })).toThrow("a base URL is required");
    expect(() => createOpenAiCompatibleModel({ ...options, model: "" })).toThrow("a model id is required");
  });
});

describe("streaming", () => {
  it("asks for a stream with usage, passes text deltas on, and returns the whole response", async () => {
    const captured: Captured[] = [];
    const deltas: string[] = [];
    const chunks = [
      { object: "chat.completion.chunk", model: "example-model", choices: [{ index: 0, delta: { role: "assistant", content: "" } }] },
      { object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "Which day " } }] },
      { object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "works?" }, finish_reason: "stop" }] },
      { object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 200, completion_tokens: 4 } },
    ];
    const model = createOpenAiCompatibleModel({ ...options, fetch: chunkFetch(chunks, captured) });
    const response = await model({ ...request, stream: { onTextDelta: (text) => deltas.push(text) } });
    const body = JSON.parse(String(captured[0]!.init.body));
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(deltas).toEqual(["Which day ", "works?"]);
    expect(response.output).toEqual({ kind: "text", text: "Which day works?" });
    expect(response.usage).toEqual({ inputTokens: 200, outputTokens: 4 });
    expect(response.firstTextMs).toBeGreaterThanOrEqual(0);
  });

  it("joins tool call fragments by index, and delivers each call once it's complete", async () => {
    const calls: unknown[] = [];
    const chunks = [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "list_open_slots", arguments: "" } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{\"part_of" } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "_day\":\"any\"}" } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call_2", type: "function", function: { name: "confirm_appointment", arguments: "{}" } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ];
    const model = createOpenAiCompatibleModel({ ...options, fetch: chunkFetch(chunks) });
    const response = await model({ ...request, stream: { onToolCall: (call) => calls.push(call) } });
    expect(calls).toEqual([
      { id: "call_1", name: "list_open_slots", arguments: { part_of_day: "any" } },
      { id: "call_2", name: "confirm_appointment", arguments: {} },
    ]);
    expect(response.output.kind).toBe("tool_calls");
  });
});
