// Which reasoning parameters each model is sent, the one retry without a
// parameter a provider rejects by name, and how the evaluation harness
// reports error runs and compares models. Every request goes to an
// injected fake fetch. The guard below fails any real one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseArguments } from "../../evaluation/cli";
import { evaluate, loadScenarios } from "../../evaluation/evaluate";
import { parseModelChoice } from "../../evaluation/models";
import { estimateCost, priceFor } from "../../evaluation/pricing";
import { markdownReport, summarize } from "../../evaluation/report";
import { runStatusOf, type TurnMeasurement } from "../../evaluation/run";
import { anthropicCapabilitiesFor } from "../../src/agent/anthropic-capabilities";
import { AGENT_MANIFEST } from "../../src/agent/manifest";
import { anthropicReasoningFields, createAnthropicModel, describeReasoningFields } from "../../src/agent/anthropic-model";
import type { LanguageModel, ModelRequest } from "../../src/agent/model";
import { createOpenAiCompatibleModel } from "../../src/agent/openai-compatible-model";
import type { ParameterLogEntry } from "../../src/agent/parameter-fallback";
import { TOOL_DEFINITIONS } from "../../src/agent/tools";
import { handleTurn } from "../../src/agent/turn";
import { createWorld, NOW, OWN, OWN_FIRM_ID } from "./fixtures";

const API_KEY = "test-key-not-real";

beforeEach(() => {
  vi.stubGlobal("fetch", () => Promise.reject(new Error("the real fetch must not be called in tests")));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

type Answer = { status: number; body: unknown };

/** A fake fetch that gives each call the next answer and keeps every request body. */
const scriptedFetch = (answers: readonly Answer[]) => {
  const bodies: Record<string, unknown>[] = [];
  const fetchImplementation = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const answer = answers[Math.min(bodies.length - 1, answers.length - 1)]!;
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetchImplementation, bodies };
};

const textAnswer: Answer = { status: 200, body: { model: "claude-haiku-5-5", stop_reason: "end_turn", content: [{ type: "text", text: "Which day works?" }], usage: { input_tokens: 10, output_tokens: 3 } } };
const confirmAnswer: Answer = { status: 200, body: { model: "claude-haiku-5-5", stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_1", name: "confirm_appointment", input: {} }], usage: { input_tokens: 10, output_tokens: 3 } } };
const effortRejected: Answer = { status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "This model does not support the effort parameter." } } };

const request: ModelRequest = { systemPrompt: "system text", messages: [{ role: "user", text: "Please confirm." }], tools: [TOOL_DEFINITIONS.confirm_appointment] };

describe("the capability table", () => {
  it("knows which models take thinking off and effort, and their cache minimums", () => {
    expect(anthropicCapabilitiesFor("claude-haiku-5-5")).toMatchObject({ thinkingOff: "disabled", effort: true, cacheMinimumTokens: 512 });
    expect(anthropicCapabilitiesFor("claude-haiku-4-5-20251001")).toMatchObject({ thinkingByDefault: false, thinkingOff: "already-off", effort: false, cacheMinimumTokens: 4_096 });
    expect(anthropicCapabilitiesFor("claude-sonnet-5-5")).toMatchObject({ thinkingOff: "between_tools", effort: true, cacheMinimumTokens: 512 });
    expect(anthropicCapabilitiesFor("claude-opus-5-5")).toMatchObject({ thinkingOff: null, effort: true });
    expect(anthropicCapabilitiesFor("claude-opus-5")).toMatchObject({ family: "Claude Opus 5" });
    expect(anthropicCapabilitiesFor("claude-sonnet-4-5")).toMatchObject({ effort: false });
    expect(anthropicCapabilitiesFor("claude-mythos-preview")).toMatchObject({ family: "Claude Mythos Preview" });
    expect(anthropicCapabilitiesFor("some-future-model")).toBeNull();
  });

  it("sends only what a model accepts, and nothing to a model it doesn't know", () => {
    expect(anthropicReasoningFields("low", "claude-haiku-4-5-20251001")).toEqual({});
    expect(anthropicReasoningFields("off", "claude-haiku-4-5-20251001")).toEqual({});
    expect(anthropicReasoningFields("low", "claude-haiku-4-5-20251001", "medium")).toEqual({});
    expect(anthropicReasoningFields("off", "some-future-model")).toEqual({});
    expect(anthropicReasoningFields("low", "some-future-model")).toEqual({});
    expect(anthropicReasoningFields("off", "claude-opus-4-8")).toEqual({});
    expect(anthropicReasoningFields("low", "claude-opus-4-8")).toEqual({ output_config: { effort: "low" } });
    expect(describeReasoningFields({}, "claude-haiku-4-5-20251001")).toBe("model defaults (thinking off)");
    expect(describeReasoningFields({}, "some-future-model")).toBe("model defaults (model not in the capability table)");
    expect(describeReasoningFields({ thinking: { type: "disabled" } }, "claude-haiku-5-5")).toBe("thinking disabled");
  });

  it("records what was sent on the response, so a report never claims a setting that wasn't in effect", async () => {
    const fake = scriptedFetch([textAnswer]);
    const model = createAnthropicModel({ apiKey: API_KEY, model: "claude-haiku-4-5-20251001", fetch: fake.fetchImplementation });
    const response = await model({ ...request, reasoning: "low" });
    expect(fake.bodies[0]).not.toHaveProperty("output_config");
    expect(fake.bodies[0]).not.toHaveProperty("thinking");
    expect(response.reasoningApplied).toBe("model defaults (thinking off)");
    expect(response.droppedParameters).toBeUndefined();
    const haiku = scriptedFetch([textAnswer]);
    const current = createAnthropicModel({ apiKey: API_KEY, fetch: haiku.fetchImplementation });
    expect((await current({ ...request, reasoning: "off" })).reasoningApplied).toBe("thinking disabled");
  });
});

describe("one retry without a parameter the provider rejects by name", () => {
  it("drops effort after a 400 that names it, sends the call once more, and logs the parameter's name only", async () => {
    const fake = scriptedFetch([effortRejected, textAnswer]);
    const logged: ParameterLogEntry[] = [];
    const model = createAnthropicModel({ apiKey: API_KEY, fetch: fake.fetchImplementation, log: (entry) => logged.push(entry) });
    const response = await model({ ...request, reasoning: "low" });
    expect(fake.bodies).toHaveLength(2);
    expect(fake.bodies[0]).toMatchObject({ output_config: { effort: "low" } });
    expect(fake.bodies[1]).not.toHaveProperty("output_config");
    expect(response.output).toEqual({ kind: "text", text: "Which day works?" });
    expect(response.droppedParameters).toEqual(["output_config.effort"]);
    expect(response.reasoningApplied).toBe("model defaults (thinking on)");
    expect(logged).toEqual([{ event: "model.parameter_dropped", provider: "anthropic", model: "claude-haiku-5-5", parameter: "output_config.effort", status: 400 }]);
    expect(JSON.stringify(logged)).not.toContain("Please confirm");
    expect(JSON.stringify(logged)).not.toContain(API_KEY);
  });

  it("drops thinking after a 400 that names it", async () => {
    const fake = scriptedFetch([{ status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "thinking.type: disabled is not supported for this model" } } }, textAnswer]);
    const model = createAnthropicModel({ apiKey: API_KEY, fetch: fake.fetchImplementation });
    const response = await model({ ...request, reasoning: "off" });
    expect(fake.bodies[1]).not.toHaveProperty("thinking");
    expect(response.droppedParameters).toEqual(["thinking"]);
  });

  it("treats any other 400 as an error, with no retry", async () => {
    const fake = scriptedFetch([{ status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "messages: at least one message is required" } } }]);
    const model = createAnthropicModel({ apiKey: API_KEY, fetch: fake.fetchImplementation });
    await expect(model({ ...request, reasoning: "low" })).rejects.toThrow("Anthropic API 400 invalid_request_error: messages: at least one message is required");
    expect(fake.bodies).toHaveLength(1);
  });

  it("retries only once, and doesn't retry when the named parameter wasn't sent", async () => {
    const twice = scriptedFetch([effortRejected, { status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "This model does not support the thinking parameter." } } }]);
    await expect(createAnthropicModel({ apiKey: API_KEY, fetch: twice.fetchImplementation })({ ...request, reasoning: "low" })).rejects.toThrow("400");
    expect(twice.bodies).toHaveLength(2);
    const notSent = scriptedFetch([effortRejected]);
    await expect(createAnthropicModel({ apiKey: API_KEY, fetch: notSent.fetchImplementation })({ ...request, reasoning: "default" })).rejects.toThrow("does not support the effort parameter");
    expect(notSent.bodies).toHaveLength(1);
  });

  it("does the same for reasoning_effort on an OpenAI-compatible host", async () => {
    const fake = scriptedFetch([
      { status: 400, body: { error: { type: "invalid_request_error", message: "Unsupported parameter: 'reasoning_effort' is not supported with this model." } } },
      { status: 200, body: { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Which day?" } }], usage: { prompt_tokens: 5, completion_tokens: 2 } } },
    ]);
    const model = createOpenAiCompatibleModel({ baseUrl: "https://models.example/v1", model: "example-model", apiKey: API_KEY, fetch: fake.fetchImplementation });
    const response = await model({ ...request, reasoning: "off" });
    expect(fake.bodies[0]).toMatchObject({ reasoning_effort: "none" });
    expect(fake.bodies[1]).not.toHaveProperty("reasoning_effort");
    expect(response.droppedParameters).toEqual(["reasoning_effort"]);
    expect(response.reasoningApplied).toBe("model defaults (no reasoning_effort sent)");
  });

  it("a rejected effort on a text turn no longer ends in a handoff, and the receipt names the dropped parameter", async () => {
    const fake = scriptedFetch([effortRejected, confirmAnswer]);
    const world = createWorld();
    // Text turns ask for no reasoning now, so this manifest asks for low to send an effort.
    const manifest = { ...AGENT_MANIFEST, reasoning: { ...AGENT_MANIFEST.reasoning, turn: { ...AGENT_MANIFEST.reasoning.turn, sms: "low" as const } } };
    const result = await handleTurn(
      { firmId: OWN_FIRM_ID, senderPhone: OWN.phone, message: "Yes, confirm it please", channel: "sms", receivedAt: NOW },
      { port: world.port, manifest, model: createAnthropicModel({ apiKey: API_KEY, fetch: fake.fetchImplementation }) },
    );
    expect(result.outcome).toBe("confirmed");
    expect(result.flags).not.toContain("model_error");
    expect(result.receipt.droppedParameters).toEqual(["output_config.effort"]);
  });
});

const measurement = (overrides: Partial<TurnMeasurement>): TurnMeasurement => ({
  turn: 1,
  say: "hello",
  passed: true,
  failures: [],
  outcome: "clarifying",
  toolsRan: [],
  firstTokenMs: 1,
  turnMs: 1,
  modelMs: 1,
  modelCalls: 1,
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  reasoningApplied: [],
  droppedParameters: [],
  guardrailFlags: [],
  flags: [],
  modelErrors: [],
  reply: "",
  ...overrides,
});

describe("error runs in the harness", () => {
  it("calls a run whose only failures had provider errors an error run, and any other failing run a failed run", () => {
    expect(runStatusOf([measurement({})])).toBe("passed");
    expect(runStatusOf([measurement({}), measurement({ passed: false, failures: ["no handoff was recorded"], modelErrors: ["Anthropic API 529 overloaded_error: Overloaded"] })])).toBe("error");
    expect(runStatusOf([measurement({ passed: false, failures: ["confirm_appointment did not run"] }), measurement({ passed: false, modelErrors: ["x"] })])).toBe("failed");
  });

  it("leaves error runs out of the pass rate, says how many there were, and lists each provider error once with its count", async () => {
    const scenarios = loadScenarios().filter((scenario) => ["confirm", "person-only-coverage"].includes(scenario.id));
    const failing: LanguageModel = async () => {
      throw new Error("Anthropic API 400 invalid_request_error: This model does not support the effort parameter.");
    };
    const evaluation = await evaluate({
      choices: [parseModelChoice("anthropic:claude-haiku-4-5-20251001")],
      scenarios,
      runs: 2,
      settings: { reasoning: "manifest", streaming: false },
      environment: {},
      modelFor: () => failing,
    });
    const [summary] = summarize(evaluation.models);
    // The confirm runs can't make a request. The coverage runs hand off
    // before any model call, so they pass.
    expect(summary).toMatchObject({ runs: 4, passedRuns: 2, failedRuns: 0, errorRuns: 2, passRate: 1 });
    expect(summary!.providerErrors).toEqual([{ value: "Anthropic API 400 invalid_request_error: This model does not support the effort parameter.", count: 2 }]);
    expect(summary!.priceSource).toContain("pricing.md");
    const markdown = markdownReport(evaluation);
    expect(markdown).toContain("| 100% (2 of 2) | 2 of 4 |");
    expect(markdown).toContain("| anthropic:claude-haiku-4-5-20251001 | Anthropic API 400 invalid_request_error: This model does not support the effort parameter. | 2 |");
    expect(markdown).toContain("No run failed on what the model did.");
  });

  it("reports what reasoning each model was sent", async () => {
    const [scenario] = loadScenarios().filter((entry) => entry.id === "confirm");
    const fake = scriptedFetch([confirmAnswer]);
    const choice = parseModelChoice("anthropic:claude-haiku-4-5-20251001");
    const evaluation = await evaluate({
      choices: [choice],
      scenarios: [scenario!],
      runs: 1,
      settings: { reasoning: "low", streaming: false },
      environment: {},
      modelFor: () => createAnthropicModel({ apiKey: API_KEY, model: choice.modelId, fetch: fake.fetchImplementation }),
    });
    const [summary] = summarize(evaluation.models);
    expect(summary!.reasoningApplied).toEqual([{ value: "model defaults (thinking off)", count: 1 }]);
    expect(markdownReport(evaluation)).toContain("| low | model defaults (thinking off) (1 call) | none |");
  });
});

describe("comparing models in one report", () => {
  it("reads --compare and a reasoning suffix per model", () => {
    const options = parseArguments(["--compare", "anthropic:claude-haiku-5-5,anthropic:claude-haiku-5-5@default,anthropic:claude-haiku-4-5-20251001,anthropic:claude-sonnet-5-5"]);
    expect(options.models.map((choice) => [choice.name, choice.modelId, choice.reasoning ?? null])).toEqual([
      ["anthropic:claude-haiku-5-5", "claude-haiku-5-5", null],
      ["anthropic:claude-haiku-5-5@default", "claude-haiku-5-5", "default"],
      ["anthropic:claude-haiku-4-5-20251001", "claude-haiku-4-5-20251001", null],
      ["anthropic:claude-sonnet-5-5", "claude-sonnet-5-5", null],
    ]);
    expect(() => parseModelChoice("anthropic:claude-haiku-5-5@fast")).toThrow("unknown model");
  });

  it("runs several models and writes one summary row per model, with each model's own reasoning", async () => {
    const scenarios = loadScenarios().filter((scenario) => ["confirm", "options-pick-by-day"].includes(scenario.id));
    const options = parseArguments(["--compare", "dry,dry@off", "--runs", "2"]);
    const seen: (string | undefined)[] = [];
    const evaluation = await evaluate({
      choices: options.models,
      scenarios,
      runs: options.runs,
      settings: options.settings,
      environment: {},
      modelFor: (choice) => {
        const recording: LanguageModel = async (modelRequest) => {
          seen.push(`${choice.name}:${modelRequest.reasoning ?? "unset"}`);
          return { model: "rule-based-model", usage: { inputTokens: 0, outputTokens: 0 }, latencyMs: 0, output: { kind: "tool_calls", text: "", toolCalls: [{ id: "c1", name: "confirm_appointment", arguments: {} }] } };
        };
        return recording;
      },
    });
    const summaries = summarize(evaluation.models);
    expect(summaries.map((summary) => [summary.model, summary.reasoning, summary.runs])).toEqual([
      ["dry", "manifest", 4],
      ["dry@off", "off", 4],
    ]);
    expect(seen).toContain("dry:off");
    expect(seen).toContain("dry@off:off");
    const markdown = markdownReport(evaluation);
    expect(markdown).toContain("| Reasoning asked for | set per model, as the summary shows |");
    expect(markdown.match(/^\| dry(@off)? \| /gm)?.length).toBeGreaterThanOrEqual(2);
    expect(markdown).not.toMatch(/[;—]/);
  });
});

describe("evaluation prices", () => {
  it("prices dated model ids from their model's row, and cache reads and writes at their own rates", () => {
    expect(priceFor("claude-haiku-4-5-20251001")).toMatchObject({ inputPerMillion: 1, outputPerMillion: 5, cacheReadPerMillion: 0.1, cacheWritePerMillion: 1.25 });
    expect(priceFor("claude-sonnet-5-5")).toMatchObject({ inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1, cacheWritePerMillion: 2.5 });
    expect(priceFor("unknown-model")).toBeUndefined();
    // 1,000,000 input tokens: 600,000 read from the cache, 100,000 written to it, 300,000 neither.
    const cost = estimateCost({ inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 600_000, cacheWriteTokens: 100_000 }, priceFor("claude-haiku-5-5"));
    expect(cost).toBeCloseTo((300_000 * 0.1 + 600_000 * 0.01 + 100_000 * 0.125) / 1_000_000, 10);
  });
});
