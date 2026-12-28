// The Anthropic model's reasoning settings and its streamed responses,
// over an injected fake fetch. Nothing here reaches the network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { anthropicReasoningFields, createAnthropicModel, DEFAULT_ANTHROPIC_MODEL } from "../../src/agent/anthropic-model";
import type { ModelRequest } from "../../src/agent/model";
import { parseServerSentEvents } from "../../src/agent/server-sent-events";
import { TOOL_DEFINITIONS } from "../../src/agent/tools";

const API_KEY = "test-key-not-real";

type Captured = { url: string; init: RequestInit };

const jsonFetch = (status: number, body: unknown, captured: Captured[] = []) =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    captured.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

/** A fake fetch that answers with server-sent events, split at odd places so events cross chunk borders. */
const eventFetch = (events: readonly Record<string, unknown>[], captured: Captured[] = [], chunkSize = 17) =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    captured.push({ url: String(url), init: init ?? {} });
    const text = events.map((event) => `event: ${String(event["type"])}\ndata: ${JSON.stringify(event)}\n\n`).join("");
    const bytes = new TextEncoder().encode(text);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < bytes.length; index += chunkSize) controller.enqueue(bytes.slice(index, index + chunkSize));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;

const request: ModelRequest = {
  systemPrompt: "system text",
  messages: [{ role: "user", text: "Please confirm." }],
  tools: [TOOL_DEFINITIONS.confirm_appointment, TOOL_DEFINITIONS.reschedule_appointment],
};

const okBody = { model: DEFAULT_ANTHROPIC_MODEL, stop_reason: "end_turn", content: [{ type: "text", text: "Hi" }], usage: { input_tokens: 10, output_tokens: 2 } };

beforeEach(() => {
  vi.stubGlobal("fetch", () => Promise.reject(new Error("the real fetch must not be called in tests")));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("reasoning settings", () => {
  const bodyFor = async (options: { reasoning?: ModelRequest["reasoning"] }, extra: Partial<ModelRequest>) => {
    const captured: Captured[] = [];
    const model = createAnthropicModel({ apiKey: API_KEY, fetch: jsonFetch(200, okBody, captured), ...options });
    await model({ ...request, ...extra });
    return JSON.parse(String(captured[0]!.init.body)) as Record<string, unknown>;
  };

  it("turns thinking off on Claude Haiku 5.5 for off, and sends effort low for low", async () => {
    const off = await bodyFor({}, { reasoning: "off" });
    expect(off).toMatchObject({ thinking: { type: "disabled" } });
    expect(off).not.toHaveProperty("output_config");
    const low = await bodyFor({}, { reasoning: "low" });
    expect(low).toMatchObject({ output_config: { effort: "low" } });
    expect(low).not.toHaveProperty("thinking");
    const unset = await bodyFor({}, {});
    expect(unset).not.toHaveProperty("thinking");
    expect(unset).not.toHaveProperty("output_config");
    expect(unset).not.toHaveProperty("stream");
  });

  it("maps off to each model's own way of turning thinking down", () => {
    expect(anthropicReasoningFields("off", "claude-haiku-5-5")).toEqual({ thinking: { type: "disabled" } });
    expect(anthropicReasoningFields("off", "claude-sonnet-5-5")).toEqual({ thinking: { type: "between_tools" } });
    expect(anthropicReasoningFields("off", "claude-opus-5-5")).toEqual({ output_config: { effort: "low" } });
    expect(anthropicReasoningFields("default", "claude-haiku-5-5")).toEqual({});
    expect(anthropicReasoningFields("low", "claude-haiku-5-5", "medium")).toEqual({ output_config: { effort: "medium" } });
  });

  it("uses the model's own setting when the request names none, and the request's when it does", async () => {
    expect(await bodyFor({ reasoning: "off" }, {})).toMatchObject({ thinking: { type: "disabled" } });
    expect(await bodyFor({ reasoning: "off" }, { reasoning: "default" })).not.toHaveProperty("thinking");
  });
});

describe("server-sent events", () => {
  it("reads events, joins data lines, skips comments, and keeps an unfinished event for later", () => {
    const parsed = parseServerSentEvents(": comment\nevent: one\ndata: {\"a\":1}\n\ndata: first\ndata: second\n\nevent: two\ndata: {\"b\"");
    expect(parsed.events).toEqual([
      { event: "one", data: "{\"a\":1}" },
      { event: null, data: "first\nsecond" },
    ]);
    expect(parsed.rest).toBe("event: two\ndata: {\"b\"");
  });
});

describe("streaming", () => {
  const textEvents = [
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, usage: { input_tokens: 900, cache_read_input_tokens: 600, cache_creation_input_tokens: 0, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "ping" },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Which day " } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "works for you?" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 9 } },
    { type: "message_stop" },
  ];

  it("asks for a stream, passes each text delta on as it arrives, and returns the whole response", async () => {
    const captured: Captured[] = [];
    const deltas: string[] = [];
    let tick = 0;
    const model = createAnthropicModel({ apiKey: API_KEY, fetch: eventFetch(textEvents, captured), clock: () => (tick += 10) });
    const response = await model({ ...request, stream: { onTextDelta: (text) => deltas.push(text) } });
    expect(JSON.parse(String(captured[0]!.init.body)).stream).toBe(true);
    expect(deltas).toEqual(["Which day ", "works for you?"]);
    expect(response.output).toEqual({ kind: "text", text: "Which day works for you?" });
    // Input counts the cache read, and the cache figures are reported as parts of it.
    expect(response.usage).toEqual({ inputTokens: 1_500, outputTokens: 9, cacheReadInputTokens: 600, cacheWriteInputTokens: 0 });
    expect(response.model).toBe("claude-haiku-5-5");
    expect(response.firstTextMs).toBeGreaterThan(0);
  });

  it("delivers a tool call once its arguments are complete, and keeps thinking blocks for replay", async () => {
    const calls: unknown[] = [];
    const events = [
      { type: "message_start", message: { model: "claude-haiku-5-5", content: [], usage: { input_tokens: 50, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "opaque-signature" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_2", name: "reschedule_appointment", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"slot_" } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "id\": \"slot-2\"}" } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 30 } },
      { type: "message_stop" },
    ];
    const model = createAnthropicModel({ apiKey: API_KEY, fetch: eventFetch(events) });
    const response = await model({ ...request, stream: { onToolCall: (call) => calls.push(call) } });
    expect(calls).toEqual([{ id: "toolu_2", name: "reschedule_appointment", arguments: { slot_id: "slot-2" } }]);
    expect(response.output.kind).toBe("tool_calls");
    if (response.output.kind === "tool_calls") {
      expect(response.output.toolCalls).toEqual([{ id: "toolu_2", name: "reschedule_appointment", arguments: { slot_id: "slot-2" } }]);
      expect(response.output.providerContent).toEqual([
        { type: "thinking", thinking: "", signature: "opaque-signature" },
        { type: "tool_use", id: "toolu_2", name: "reschedule_appointment", input: { slot_id: "slot-2" } },
      ]);
    }
    expect(response.usage).toEqual({ inputTokens: 50, outputTokens: 30 });
  });

  it("throws on an error event without the key in the message", async () => {
    const model = createAnthropicModel({ apiKey: API_KEY, fetch: eventFetch([textEvents[0]!, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]) });
    const error = await model({ ...request, stream: {} }).catch((caught: unknown) => caught);
    expect((error as Error).message).toBe("Anthropic API 200 overloaded_error: Overloaded");
    expect((error as Error).message).not.toContain(API_KEY);
  });

  it("reads an error status as before, even on a streamed request", async () => {
    const model = createAnthropicModel({ apiKey: API_KEY, fetch: jsonFetch(529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }) });
    const error = await model({ ...request, stream: {} }).catch((caught: unknown) => caught);
    expect((error as Error).message).toBe("Anthropic API 529 overloaded_error: Overloaded");
  });

  it.each(["max_tokens", "refusal"])("reports %s from a stream as a stop", async (reason) => {
    const events = [
      { type: "message_start", message: { content: [], usage: {} } },
      { type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: 5 } },
    ];
    const model = createAnthropicModel({ apiKey: API_KEY, fetch: eventFetch(events) });
    expect((await model({ ...request, stream: {} })).output).toEqual({ kind: "stopped", reason });
  });
});
