// The Anthropic model over an injected fake fetch. Nothing here reaches
// the network: every test passes its own fetch, and the guard below fails
// any test that would fall through to the real one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ANTHROPIC_API_VERSION, createAnthropicModel, DEFAULT_ANTHROPIC_MODEL, parseAnthropicResponse, systemBlocks } from "../../src/agent/anthropic-model";
import type { ModelRequest } from "../../src/agent/model";
import { TOOL_DEFINITIONS } from "../../src/agent/tools";

const API_KEY = "test-key-not-real";

type Captured = { url: string; init: RequestInit };

const fakeFetch = (status: number, body: unknown, captured: Captured[] = []) =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    captured.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

const request: ModelRequest = {
  systemPrompt: "system text",
  messages: [{ role: "user", text: "Please confirm." }],
  tools: [TOOL_DEFINITIONS.confirm_appointment, TOOL_DEFINITIONS.reschedule_appointment],
};

beforeEach(() => {
  vi.stubGlobal("fetch", () => Promise.reject(new Error("the real fetch must not be called in tests")));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the request", () => {
  it("posts to the Messages API with the key, version, tools, and the default model", async () => {
    const captured: Captured[] = [];
    const model = createAnthropicModel({
      apiKey: API_KEY,
      fetch: fakeFetch(200, { model: DEFAULT_ANTHROPIC_MODEL, stop_reason: "end_turn", content: [{ type: "text", text: "Hi" }], usage: { input_tokens: 10, output_tokens: 2 } }, captured),
    });
    await model(request);
    expect(captured).toHaveLength(1);
    const { url, init } = captured[0]!;
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe(API_KEY);
    expect(headers["anthropic-version"]).toBe(ANTHROPIC_API_VERSION);
    expect(headers["content-type"]).toBe("application/json");
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe("claude-haiku-5-5");
    expect(body.system).toBe("system text");
    expect(body.messages).toEqual([{ role: "user", content: "Please confirm." }]);
    expect(body.tool_choice).toEqual({ type: "auto" });
    expect(body.tools[1]).toEqual({
      name: "reschedule_appointment",
      description: TOOL_DEFINITIONS.reschedule_appointment.description,
      input_schema: TOOL_DEFINITIONS.reschedule_appointment.inputSchema,
    });
    expect(body).not.toHaveProperty("temperature");
  });

  it("uses the configured model id", async () => {
    const captured: Captured[] = [];
    const model = createAnthropicModel({
      apiKey: API_KEY,
      model: "claude-sonnet-5-5",
      fetch: fakeFetch(200, { stop_reason: "end_turn", content: [], usage: {} }, captured),
    });
    await model(request);
    expect(JSON.parse(String(captured[0]!.init.body)).model).toBe("claude-sonnet-5-5");
  });

  it("sends tool results as tool_result blocks and replays the provider's content unchanged", async () => {
    const captured: Captured[] = [];
    const providerContent = [
      { type: "thinking", thinking: "", signature: "opaque" },
      { type: "tool_use", id: "toolu_1", name: "confirm_appointment", input: {} },
    ];
    const model = createAnthropicModel({ apiKey: API_KEY, fetch: fakeFetch(200, { stop_reason: "end_turn", content: [], usage: {} }, captured) });
    await model({
      ...request,
      messages: [
        { role: "user", text: "confirm" },
        { role: "assistant", text: "", toolCalls: [{ id: "toolu_1", name: "confirm_appointment", arguments: {} }], providerContent },
        { role: "tool_results", results: [{ toolCallId: "toolu_1", content: "{\"status\":\"confirmed\"}", isError: false }] },
      ],
    });
    const body = JSON.parse(String(captured[0]!.init.body));
    expect(body.messages[1]).toEqual({ role: "assistant", content: providerContent });
    expect(body.messages[2]).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "{\"status\":\"confirmed\"}", is_error: false }],
    });
  });
});

describe("the response", () => {
  it("reads tool_use blocks, usage, the model, and latency", async () => {
    let tick = 1000;
    const model = createAnthropicModel({
      apiKey: API_KEY,
      clock: () => (tick += 250),
      fetch: fakeFetch(200, {
        model: "claude-haiku-5-5",
        stop_reason: "tool_use",
        content: [
          { type: "text", text: "Let me confirm that." },
          { type: "tool_use", id: "toolu_9", name: "confirm_appointment", input: {} },
        ],
        usage: { input_tokens: 812, output_tokens: 44 },
      }),
    });
    const response = await model(request);
    expect(response.model).toBe("claude-haiku-5-5");
    expect(response.usage).toEqual({ inputTokens: 812, outputTokens: 44 });
    expect(response.latencyMs).toBe(250);
    expect(response.output.kind).toBe("tool_calls");
    if (response.output.kind === "tool_calls") {
      expect(response.output.toolCalls).toEqual([{ id: "toolu_9", name: "confirm_appointment", arguments: {} }]);
      expect(response.output.text).toBe("Let me confirm that.");
    }
  });

  it("reads text", async () => {
    const model = createAnthropicModel({
      apiKey: API_KEY,
      fetch: fakeFetch(200, { stop_reason: "end_turn", content: [{ type: "thinking", thinking: "" }, { type: "text", text: "Which day?" }], usage: { input_tokens: 1, output_tokens: 1 } }),
    });
    expect((await model(request)).output).toEqual({ kind: "text", text: "Which day?" });
  });

  it.each([
    ["refusal", { stop_reason: "refusal", content: [], usage: {} }],
    ["max_tokens", { stop_reason: "max_tokens", content: [{ type: "tool_use", id: "t", name: "confirm_appointment", input: {} }], usage: {} }],
    ["unreadable response", { nothing: true }],
    ["malformed tool call", { stop_reason: "tool_use", content: [{ type: "tool_use", input: {} }], usage: {} }],
  ])("reports %s as a stop", async (reason, body) => {
    const model = createAnthropicModel({ apiKey: API_KEY, fetch: fakeFetch(200, body) });
    expect((await model(request)).output).toEqual({ kind: "stopped", reason });
  });

  it("throws on an error status without putting the key in the message", async () => {
    const model = createAnthropicModel({
      apiKey: API_KEY,
      fetch: fakeFetch(429, { type: "error", error: { type: "rate_limit_error", message: "Too many requests" } }),
    });
    const error = await model(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Anthropic API 429 rate_limit_error: Too many requests");
    expect((error as Error).message).not.toContain(API_KEY);
    expect(JSON.stringify(error)).not.toContain(API_KEY);
  });

  it("requires a key", () => {
    expect(() => createAnthropicModel({ apiKey: "" })).toThrow("an Anthropic API key is required");
  });
});

describe("prompt caching, output length, and timeouts", () => {
  const okBody = { model: DEFAULT_ANTHROPIC_MODEL, stop_reason: "end_turn", content: [{ type: "text", text: "Hi" }], usage: { input_tokens: 10, output_tokens: 2 } };

  it("marks the fixed prefix of the system prompt for caching and leaves the per-turn records outside it", async () => {
    const captured: Captured[] = [];
    const model = createAnthropicModel({ apiKey: API_KEY, fetch: fakeFetch(200, okBody, captured) });
    await model({ ...request, systemPrompt: "fixed instructions\n\n<conversation_record>today</conversation_record>", fixedSystemPrefix: "fixed instructions" });
    const body = JSON.parse(String(captured[0]!.init.body));
    expect(body.system).toEqual([
      { type: "text", text: "fixed instructions", cache_control: { type: "ephemeral" } },
      { type: "text", text: "<conversation_record>today</conversation_record>" },
    ]);
    expect(systemBlocks({ ...request, fixedSystemPrefix: "not a prefix" })).toBe("system text");
  });

  it("caps max_tokens at the request's limit, and passes the abort signal to fetch", async () => {
    const captured: Captured[] = [];
    const model = createAnthropicModel({ apiKey: API_KEY, maxTokens: 1024, fetch: fakeFetch(200, okBody, captured) });
    const controller = new AbortController();
    await model({ ...request, maxOutputTokens: 600, signal: controller.signal });
    expect(JSON.parse(String(captured[0]!.init.body)).max_tokens).toBe(600);
    expect(captured[0]!.init.signal).toBe(controller.signal);
    await model(request);
    expect(JSON.parse(String(captured[1]!.init.body)).max_tokens).toBe(1024);
  });

  it("counts cache reads and writes as input tokens, and reports each for the receipt", () => {
    const parsed = parseAnthropicResponse(
      { ...okBody, usage: { input_tokens: 40, cache_read_input_tokens: 900, cache_creation_input_tokens: 0, output_tokens: 5 } },
      DEFAULT_ANTHROPIC_MODEL,
      12,
    );
    expect(parsed.usage).toEqual({ inputTokens: 940, outputTokens: 5, cacheReadInputTokens: 900, cacheWriteInputTokens: 0 });
  });
});
