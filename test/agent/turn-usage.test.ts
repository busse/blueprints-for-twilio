// A turn's cache figures are known only when every model call reported
// them. One call that didn't makes the turn's figure null (not measured),
// and the receipt arguments carry the null, so the database marks the
// receipt partial.
import { describe, expect, it } from "vitest";

import type { TopicClassifier } from "../../src/agent/guardrail";
import type { LanguageModel } from "../../src/agent/model";
import { createScriptedModel } from "../../src/agent/scripted-model";
import { handleTurn, sumUsage } from "../../src/agent/turn";
import { receiptRecordArguments } from "../../src/channels/sms/records";
import { createWorld, NOW, OWN, OWN_FIRM_ID } from "./fixtures";

describe("summing a turn's model usage", () => {
  it("adds the cache figures when every call reported them", () => {
    expect(
      sumUsage([
        { inputTokens: 1_000, outputTokens: 20, cacheReadInputTokens: 800, cacheWriteInputTokens: 0 },
        { inputTokens: 1_200, outputTokens: 30, cacheReadInputTokens: 900, cacheWriteInputTokens: 100 },
      ]),
    ).toEqual({ inputTokens: 2_200, outputTokens: 50, cacheReadInputTokens: 1_700, cacheWriteInputTokens: 100 });
  });

  it("makes a figure unknown when any call with input tokens didn't report it, in either order", () => {
    const reported = { inputTokens: 1_000, outputTokens: 20, cacheReadInputTokens: 800, cacheWriteInputTokens: 0 };
    const silent = { inputTokens: 500, outputTokens: 10 };
    expect(sumUsage([reported, silent])).toEqual({ inputTokens: 1_500, outputTokens: 30, cacheReadInputTokens: null, cacheWriteInputTokens: null });
    expect(sumUsage([silent, reported])).toEqual({ inputTokens: 1_500, outputTokens: 30, cacheReadInputTokens: null, cacheWriteInputTokens: null });
  });

  it("keeps each figure separately", () => {
    expect(
      sumUsage([
        { inputTokens: 1_000, outputTokens: 20, cacheReadInputTokens: 800 },
        { inputTokens: 1_000, outputTokens: 20, cacheReadInputTokens: 100, cacheWriteInputTokens: 50 },
      ]),
    ).toEqual({ inputTokens: 2_000, outputTokens: 40, cacheReadInputTokens: 900, cacheWriteInputTokens: null });
  });

  it("counts a call with no input tokens as nothing cached", () => {
    expect(sumUsage([{ inputTokens: 0, outputTokens: 0 }, { inputTokens: 100, outputTokens: 5, cacheReadInputTokens: 60, cacheWriteInputTokens: 0 }])).toEqual({
      inputTokens: 100,
      outputTokens: 5,
      cacheReadInputTokens: 60,
      cacheWriteInputTokens: 0,
    });
    expect(sumUsage([])).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 });
  });
});

describe("a turn's receipt", () => {
  const reportedUsage = { inputTokens: 1_000, outputTokens: 20, cacheReadInputTokens: 700, cacheWriteInputTokens: 0 };
  const silentUsage = { inputTokens: 300, outputTokens: 2 };

  // Two model calls: the topic classifier and the main model, each with its
  // cache report switched on or off.
  const runWith = async (classifierReports: boolean, modelReports: boolean) => {
    const world = createWorld();
    const scripted = createScriptedModel([{ toolCalls: [{ name: "confirm_appointment", arguments: {} }] }]);
    const model: LanguageModel = async (request) => ({ ...(await scripted.model(request)), usage: modelReports ? reportedUsage : { ...silentUsage, inputTokens: 1_000 } });
    const topicClassifier: TopicClassifier = async () => ({
      answer: "no",
      usage: classifierReports ? { inputTokens: 300, outputTokens: 2, cacheReadInputTokens: 200, cacheWriteInputTokens: 0 } : silentUsage,
      latencyMs: 5,
    });
    return handleTurn(
      { firmId: OWN_FIRM_ID, senderPhone: OWN.phone, message: "That works for my family, see you then.", channel: "sms", receivedAt: NOW },
      { port: world.port, model, topicClassifier },
    );
  };

  it("records the summed cache figures when every model call reported them", async () => {
    const result = await runWith(true, true);
    expect(result.receipt).toMatchObject({ inputTokens: 1_300, cacheReadInputTokens: 900, cacheWriteInputTokens: 0 });
    expect(receiptRecordArguments(result.receipt)).toMatchObject({ p_cache_read_input_tokens: 900, p_cache_write_input_tokens: 0 });
  });

  it("records the cache figures as not measured when the classifier didn't report them", async () => {
    const result = await runWith(false, true);
    expect(result.receipt).toMatchObject({ inputTokens: 1_300, cacheReadInputTokens: null, cacheWriteInputTokens: null });
    expect(receiptRecordArguments(result.receipt)).toMatchObject({ p_cache_read_input_tokens: null, p_cache_write_input_tokens: null });
  });

  it("records the cache figures as not measured when the main model didn't report them", async () => {
    const result = await runWith(true, false);
    expect(result.receipt).toMatchObject({ cacheReadInputTokens: null, cacheWriteInputTokens: null });
    expect(receiptRecordArguments(result.receipt)).toMatchObject({ p_cache_read_input_tokens: null, p_cache_write_input_tokens: null });
  });
});
