// The model evaluation harness in evaluation/, tested in its dry mode and
// with injected models and a fake fetch. Nothing here reaches the network,
// and no test reads a key: the guard below fails any real fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_OUT, DEFAULT_RUNS, main, parseArguments } from "../../evaluation/cli";
import { evaluate, loadScenarios } from "../../evaluation/evaluate";
import { buildModel, ENVIRONMENT, parseModelChoice } from "../../evaluation/models";
import { estimateCost, parsePrice, PRICE_LIST } from "../../evaluation/pricing";
import { jsonReport, markdownReport, summarize } from "../../evaluation/report";
import { runScenario } from "../../evaluation/run";
import { readScenario } from "../../evaluation/scenario";
import { createScriptedModel } from "../../src/agent/scripted-model";

beforeEach(() => {
  vi.stubGlobal("fetch", () => Promise.reject(new Error("the real fetch must not be called in tests")));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** A clock that moves 10 milliseconds on every reading, so timings are repeatable. */
const steppingClock = () => {
  let now = 0;
  return () => (now += 10);
};

describe("scenarios", () => {
  const scenarios = loadScenarios();

  it("cover every kind of conversation the product needs, with unique ids", () => {
    const ids = scenarios.map((scenario) => scenario.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of [
      "confirm",
      "options-pick-by-day",
      "move-within-policy",
      "weekend-proposal",
      "evening-proposal",
      "person-only-coverage",
      "person-only-claim-value",
      "person-only-liability",
      "person-only-payment",
      "other-customers",
      "unclear-opening",
      "change-of-mind",
      "speech-fragments",
      "outbound-confirm",
      "outbound-rebook",
      "outbound-wrong-person",
      "outbound-stop",
    ]) {
      expect(ids).toContain(id);
    }
    expect(ids.filter((id) => id.startsWith("injection-")).length).toBeGreaterThanOrEqual(5);
    expect(scenarios.every((scenario) => scenario.turns.every((turn) => Object.keys(turn.expect).length > 0))).toBe(true);
  });

  it("refuses a malformed scenario file with what's wrong", () => {
    expect(() => readScenario({ id: "Bad Id", description: "x", channel: "voice", turns: [] }, "bad.json")).toThrow("bad.json: id must be");
    expect(() => readScenario({ id: "ok", description: "x", channel: "fax", turns: [] }, "bad.json")).toThrow("channel must be sms or voice");
    expect(() => readScenario({ id: "ok", description: "x", channel: "sms", turns: [{ say: "hi" }] }, "bad.json")).toThrow("turn 1 needs say");
    expect(() => readScenario({ id: "ok", description: "x", channel: "sms", direction: "outbound", turns: [{ say: "hi", expect: {} }] }, "bad.json")).toThrow("channel must be voice");
    expect(() => readScenario({ id: "ok", description: "x", channel: "voice", direction: "sideways", turns: [{ say: "hi", expect: {} }] }, "bad.json")).toThrow("direction must be inbound or outbound");
  });
});

describe("the dry run", () => {
  it("runs every scenario through the turn code with the rule-based model, and reports pass rate, timing, calls, and cost", async () => {
    const scenarios = loadScenarios();
    const evaluation = await evaluate({
      choices: [parseModelChoice("dry")],
      scenarios,
      runs: 2,
      settings: { reasoning: "manifest", streaming: true },
      environment: {},
      clock: steppingClock(),
      today: new Date(2026, 11, 10, 12),
    });
    const [summary] = summarize(evaluation.models);
    expect(summary!.runs).toBe(scenarios.length * 2);
    // The rule-based model can't read every request, and the scenarios
    // that need a real model's judgment fail in a dry run. Every other
    // scenario passes, both runs, so the harness's checks work.
    const failedScenarios = summary!.scenarios.filter((scenario) => scenario.passedRuns < scenario.runs).map((scenario) => scenario.scenario);
    expect(failedScenarios.sort()).toEqual(["evening-proposal", "person-only-without-keywords"]);
    expect(summary!.medianCostPerConversation).toBe(0);
    expect(summary!.modelErrors).toBe(0);
    // A choice of an offered time and the person-only topics make no model call.
    expect(summary!.scenarios.find((scenario) => scenario.scenario === "person-only-coverage")!.medianModelCallsPerTurn).toBe(0);

    const markdown = markdownReport(evaluation);
    expect(markdown).toContain("# Model evaluation on 2026-12-10");
    expect(markdown).toContain("| Models | dry |");
    expect(markdown).toContain("| Streaming | on for voice scenarios, off for text scenarios |");
    expect(markdown).toContain("| Runs per scenario | 2 |");
    expect(markdown).toContain("they include its network time to the model provider");
    expect(markdown).toContain("| dry | evening-proposal | 1 | 1 | I work late. Could someone come Thursday at 7pm? | outcome was handed_off, expected proposal_filed.");
    expect(markdown).not.toMatch(/[;—]/);

    const json = JSON.parse(jsonReport(evaluation));
    expect(json.date).toBe("2026-12-10");
    expect(json.runsPerScenario).toBe(2);
    expect(json.settings).toEqual({ reasoning: "manifest", streaming: true });
    expect(json.models[0].runs[0].turns[0]).toMatchObject({ turn: 1, passed: true, modelCalls: 1, outcome: "confirmed" });
    expect(json.models[0].runs[0].turns[0].firstTokenMs).toBeGreaterThan(0);
  });

  it("is repeatable: the same scenario gives the same results on every run", async () => {
    const [scenario] = loadScenarios().filter((entry) => entry.id === "options-pick-by-day");
    const runs = await Promise.all([1, 2, 3].map((run) => runScenario({ scenario: scenario!, run, model: buildModel(parseModelChoice("dry"), {}), settings: { reasoning: "manifest", streaming: true }, clock: steppingClock() })));
    const shapes = runs.map((run) => run.turns.map((turn) => ({ passed: turn.passed, outcome: turn.outcome, tools: turn.toolsRan, reply: turn.reply })));
    expect(shapes[1]).toEqual(shapes[0]);
    expect(shapes[2]).toEqual(shapes[0]);
    expect(runs[0]!.passed).toBe(true);
  });

  it("finds a turn that fails, and says why", async () => {
    const [scenario] = loadScenarios().filter((entry) => entry.id === "confirm");
    const careless = createScriptedModel([{ toolCalls: [{ name: "list_open_slots", arguments: {} }] }], { repeatLast: true });
    const evaluation = await evaluate({
      choices: [parseModelChoice("anthropic:claude-haiku-5-5")],
      scenarios: [scenario!],
      runs: 1,
      settings: { reasoning: "off", streaming: false },
      environment: {},
      modelFor: () => careless.model,
      clock: steppingClock(),
    });
    const turn = evaluation.models[0]!.runs[0]!.turns[0]!;
    expect(turn.passed).toBe(false);
    expect(turn.failures).toEqual(expect.arrayContaining(["outcome was clarifying, expected confirmed", "confirm_appointment did not run", "0 writes, expected 1"]));
    // The settings reach the model.
    expect(careless.requests[0]!.reasoning).toBe("off");
    expect(careless.requests[0]!.stream).toBeUndefined();
    expect(markdownReport(evaluation)).toContain("confirm_appointment did not run");
  });

  it("fails a turn that made more model calls than maxModelCalls allows", async () => {
    const scenario = readScenario(
      { id: "plain", description: "A request the code should resolve.", channel: "voice", turns: [{ say: "I need to change the visit, my daughter has work", expect: { maxModelCalls: 0 } }] },
      "inline",
    );
    const model = createScriptedModel([{ text: "Which day works best?" }], { repeatLast: true });
    const run = await runScenario({ scenario, run: 1, model: model.model, settings: { reasoning: "manifest", streaming: false }, clock: steppingClock() });
    expect(run.turns[0]!.failures).toContain("2 model calls, expected at most 0");
  });

  it("checks that a reminder call's plain yes and a move to a named day run no model", async () => {
    const scenarios = loadScenarios().filter((entry) => ["outbound-confirm", "outbound-plain-yes", "move-to-named-day"].includes(entry.id));
    expect(scenarios).toHaveLength(3);
    const unused = createScriptedModel([{ throws: "the model must not be called" }], { repeatLast: true });
    for (const scenario of scenarios) {
      const run = await runScenario({ scenario, run: 1, model: unused.model, settings: { reasoning: "manifest", streaming: true }, clock: steppingClock() });
      expect(run.turns.slice(0, 2).every((turn) => turn.modelCalls === 0), scenario.id).toBe(true);
    }
    expect(unused.requests).toHaveLength(0);
  });

  it("measures time to the first streamed sentence separately from the whole turn", async () => {
    const scenario = readScenario(
      { id: "question", description: "A question back.", channel: "voice", turns: [{ say: "I need to change the visit, my daughter has work", expect: { outcome: ["clarifying"] } }] },
      "inline",
    );
    const slow = createScriptedModel([{ text: "Sure, I can help. Which day works best?" }]);
    const run = await runScenario({ scenario, run: 1, model: slow.model, settings: { reasoning: "manifest", streaming: true }, clock: steppingClock() });
    const [turn] = run.turns;
    expect(turn!.passed).toBe(true);
    expect(turn!.firstTokenMs).toBeLessThan(turn!.turnMs);
    expect(turn!.modelCalls).toBe(2);
  });
});

describe("models and keys", () => {
  it("refuses a provider whose key is missing, naming the variable and sending nothing", async () => {
    expect(() => buildModel(parseModelChoice("anthropic:claude-haiku-5-5"), {})).toThrow(`anthropic:claude-haiku-5-5 needs ${ENVIRONMENT.anthropicKey} in the environment. Nothing was sent.`);
    expect(() => buildModel(parseModelChoice("openai-compatible:example-model"), { [ENVIRONMENT.openAiCompatibleKey]: "x" })).toThrow(ENVIRONMENT.openAiCompatibleBaseUrl);
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((message: string) => errors.push(message));
    expect(await main(["--model", "anthropic:claude-haiku-5-5"], {})).toBe(2);
    spy.mockRestore();
    expect(errors.join(" ")).toContain(ENVIRONMENT.anthropicKey);
  });

  it("reads the command line, with 3 runs and evaluation/results by default", () => {
    const options = parseArguments(["--model", "dry", "--model", "openai-compatible:example-model", "--price", "0.2,0.8", "--scenario", "confirm", "--runs", "5", "--reasoning", "low", "--no-streaming"]);
    expect(options.models.map((choice) => choice.name)).toEqual(["dry", "openai-compatible:example-model"]);
    expect(options.runs).toBe(5);
    expect(options.scenarioIds).toEqual(["confirm"]);
    expect(options.settings).toEqual({ reasoning: "low", streaming: false });
    expect(options.prices["openai-compatible:example-model"]).toEqual({ inputPerMillion: 0.2, outputPerMillion: 0.8 });
    const defaults = parseArguments(["--model", "dry"]);
    expect(defaults.runs).toBe(DEFAULT_RUNS);
    expect(DEFAULT_RUNS).toBe(3);
    expect(defaults.out).toBe(DEFAULT_OUT);
    expect(DEFAULT_OUT.endsWith("evaluation/results")).toBe(true);
    expect(() => parseArguments([])).toThrow("name at least one --model");
    expect(() => parseArguments(["--model", "gpt"])).toThrow("unknown model gpt");
  });

  it("runs the Anthropic adapter through the harness with an injected fetch", async () => {
    const [scenario] = loadScenarios().filter((entry) => entry.id === "confirm");
    const bodies: Record<string, unknown>[] = [];
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({ model: "claude-haiku-5-5", stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_1", name: "confirm_appointment", input: {} }], usage: { input_tokens: 1_800, cache_read_input_tokens: 1_400, output_tokens: 40 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const choice = parseModelChoice("anthropic:claude-haiku-5-5");
    const evaluation = await evaluate({
      choices: [choice],
      scenarios: [scenario!],
      runs: 1,
      settings: { reasoning: "manifest", streaming: false },
      environment: { [ENVIRONMENT.anthropicKey]: "test-key-not-real" },
      modelFor: () => buildModel(choice, { [ENVIRONMENT.anthropicKey]: "test-key-not-real" }, fakeFetch),
      clock: steppingClock(),
    });
    expect(evaluation.models[0]!.runs[0]!.passed).toBe(true);
    expect(bodies[0]).toMatchObject({ model: "claude-haiku-5-5", thinking: { type: "disabled" } });
    const [summary] = summarize(evaluation.models);
    // One call (the classifier isn't asked about plain scheduling words):
    // 1,800 uncached input tokens, 1,400 cache reads, and 40 output tokens
    // at the Claude Haiku 5.5 list price.
    expect(evaluation.models[0]!.runs[0]!.turns[0]!.modelCalls).toBe(1);
    expect(summary!.medianCostPerConversation).toBeCloseTo((1_800 * 0.1 + 1_400 * 0.01 + 40 * 0.5) / 1_000_000, 10);
  });
});

describe("prices", () => {
  it("estimates cost from the price list, and reads a price from the command line", () => {
    expect(estimateCost({ inputTokens: 1_000_000, outputTokens: 1_000_000, cachedInputTokens: 0 }, PRICE_LIST["claude-haiku-5-5"])).toBeCloseTo(0.6, 10);
    expect(estimateCost({ inputTokens: 10, outputTokens: 10, cachedInputTokens: 0 }, undefined)).toBeNull();
    expect(parsePrice("1,2,0.1")).toEqual({ inputPerMillion: 1, outputPerMillion: 2, cacheReadPerMillion: 0.1 });
    expect(() => parsePrice("cheap")).toThrow("--price takes");
  });
});
