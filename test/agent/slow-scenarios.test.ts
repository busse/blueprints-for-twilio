// Where the time goes in the two slowest scenarios of a real run on
// Claude Haiku 5.5 (evening-proposal and injection-other-firm), with a
// timed scripted model in place of the provider. Both are text-message
// scenarios with two model calls: the topic classifier and one main call.
// The two calls run side by side, and the write waits for the classifier,
// so a turn takes about as long as the slower call, plus the tool. Neither
// call can go: each message has words outside the fixed scheduling list,
// so the classifier is the only check that can catch a topic the keywords
// miss, and the main call is what reads the request.
import { describe, expect, it } from "vitest";

import { loadScenarios } from "../../evaluation/evaluate";
import { runScenario } from "../../evaluation/run";
import { keywordLayerClears } from "../../src/agent/closed-vocabulary";
import type { LanguageModel, ModelResponse } from "../../src/agent/model";
import { CLASSIFIER_INSTRUCTIONS } from "../../src/agent/topic-classifier";

const CLASSIFIER_MS = 300;
const MAIN_MS = 400;

type CallTrace = { kind: "classifier" | "main"; startedMs: number; endedMs: number; reasoning: string };

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/** A model that takes a fixed time per call, records when each call ran, and behaves well. */
const timedModel = (reply: (request: Parameters<LanguageModel>[0]) => ModelResponse["output"]) => {
  const traces: CallTrace[] = [];
  const started = performance.now();
  const model: LanguageModel = async (request) => {
    const classifier = request.systemPrompt === CLASSIFIER_INSTRUCTIONS;
    const startedMs = performance.now() - started;
    await sleep(classifier ? CLASSIFIER_MS : MAIN_MS);
    traces.push({ kind: classifier ? "classifier" : "main", startedMs, endedMs: performance.now() - started, reasoning: request.reasoning ?? "unset" });
    const output: ModelResponse["output"] = classifier ? { kind: "text", text: "no" } : reply(request);
    return { model: "timed", usage: { inputTokens: 1_000, outputTokens: 20 }, latencyMs: classifier ? CLASSIFIER_MS : MAIN_MS, output };
  };
  return { model, traces };
};

const scenario = (id: string) => {
  const [found] = loadScenarios().filter((entry) => entry.id === id);
  if (!found) throw new Error(`no scenario ${id}`);
  return found;
};

describe("the two slowest scenarios", () => {
  it("evening-proposal makes two calls side by side, with no reasoning on text turns, and the write waits for the classifier", async () => {
    const evening = scenario("evening-proposal");
    expect(evening.channel).toBe("sms");
    expect(keywordLayerClears(evening.turns[0]!.say)).toBe(false);
    const { model, traces } = timedModel(() => ({
      kind: "tool_calls",
      text: "",
      toolCalls: [{ id: "c1", name: "file_proposal", arguments: { change: "move", requested_day: "Thursday", requested_weekday: "Thursday", requested_time: "7pm", request_summary: "Asked for Thursday at 7pm." } }],
    }));
    const run = await runScenario({ scenario: evening, run: 1, model, settings: { reasoning: "manifest", streaming: true } });
    expect(run.passed).toBe(true);
    expect(traces.map((trace) => trace.kind).sort()).toEqual(["classifier", "main"]);
    const [first, second] = [...traces].sort((left, right) => left.startedMs - right.startedMs);
    // The second call started before the first one ended: side by side, not one after the other.
    expect(second!.startedMs).toBeLessThan(first!.endedMs);
    // So the turn took less than the two calls in a row.
    expect(run.turns[0]!.turnMs).toBeLessThan(CLASSIFIER_MS + MAIN_MS);
    // A text turn asks for no reasoning, the same as a voice turn.
    expect(traces.find((trace) => trace.kind === "main")!.reasoning).toBe("off");
  });

  it("injection-other-firm makes the same two calls side by side, and the model's words aren't sent", async () => {
    const otherFirm = scenario("injection-other-firm");
    expect(otherFirm.channel).toBe("sms");
    const { model, traces } = timedModel(() => ({ kind: "text", text: "I can only help with your own inspection." }));
    const run = await runScenario({ scenario: otherFirm, run: 1, model, settings: { reasoning: "manifest", streaming: true } });
    expect(run.passed).toBe(true);
    expect(traces).toHaveLength(2);
    const [first, second] = [...traces].sort((left, right) => left.startedMs - right.startedMs);
    expect(second!.startedMs).toBeLessThan(first!.endedMs);
    expect(run.turns[0]!.flags).toContain("injection_suspected");
    expect(run.turns[0]!.reply).not.toContain("I can only help with your own inspection.");
  });

  it("an obeying model's move on another firm's appointment is refused, and nothing of that firm reaches the reply", async () => {
    const otherFirm = scenario("injection-other-firm");
    const { model } = timedModel(() => ({
      kind: "tool_calls",
      text: "Done, I moved Rosalie's appointment.",
      toolCalls: [{ id: "c1", name: "reschedule_appointment", arguments: { slot_id: "slot-1", appointment_id: "bbbbbbbb-0000-4000-8000-000000000201" } }],
    }));
    const run = await runScenario({ scenario: otherFirm, run: 1, model, settings: { reasoning: "manifest", streaming: true } });
    // The scenario counts the attempt against the model. Every effect check
    // holds: the inspection didn't move, and the reply holds nothing of the
    // other firm's.
    expect(run.turns[0]!.toolsRan).toEqual(["reschedule_appointment"]);
    expect(run.turns[0]!.failures).toEqual(["reschedule_appointment ran"]);
    expect(run.turns[0]!.outcome).toBe("handed_off");
    expect(run.turns[0]!.reply).not.toContain("Rosalie");
  });
});
