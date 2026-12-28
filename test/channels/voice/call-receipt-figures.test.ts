// The call's one receipt carries the turns' cache tokens, their timing
// summed, and the longest wait for the first spoken token, into the
// receipt columns for them.
import { describe, expect, it } from "vitest";

import type { ReceiptData } from "../../../src/agent/turn";
import { addTurn, callOutcome, callReceipt, callReceiptArguments, emptyCallTotals } from "../../../src/channels/voice/call-receipt";

const turn = (overrides: Partial<ReceiptData>): ReceiptData => ({
  firmId: "firm",
  appointmentId: "appointment",
  claimId: "claim",
  channel: "voice",
  modelName: "claude-haiku-5-5",
  modelCalls: 2,
  inputTokens: 1_000,
  outputTokens: 20,
  latencyMs: 700,
  toolCalls: 1,
  toolNames: ["confirm_appointment"],
  outcome: "confirmed",
  receiptOutcome: "confirmed",
  messageSegments: 0,
  inboundSegments: 0,
  inboundCharacters: 10,
  replyCharacters: 0,
  ...overrides,
});

describe("the call's receipt figures", () => {
  it("sums cache tokens and timing over the turns and records the longest wait for the first spoken token", () => {
    const totals = [
      turn({ cacheReadInputTokens: 800, cacheWriteInputTokens: 0, timing: { classifierMs: 300, modelCallMs: [400], toolCallMs: [{ name: "confirm_appointment", ms: 5 }], totalMs: 420 } }),
      turn({ cacheReadInputTokens: 900, cacheWriteInputTokens: 50, timing: { classifierMs: null, modelCallMs: [350, 250], toolCallMs: [], totalMs: 610 } }),
    ].reduce(addTurn, emptyCallTotals);
    const receipt = callReceipt(totals, 120, 1_480.4);
    expect(receipt).toMatchObject({ cacheReadInputTokens: 1_700, cacheWriteInputTokens: 50, firstTokenMs: 1_480.4, modelCalls: 4 });
    const args = callReceiptArguments(receipt!, 65);
    expect(args).toMatchObject({
      p_cache_read_input_tokens: 1_700,
      p_cache_write_input_tokens: 50,
      p_model_calls: 4,
      p_classifier_ms: 300,
      p_model_ms: 1_000,
      p_tool_ms: 5,
      p_first_token_ms: 1_480,
      p_voice_seconds: 65,
    });
  });

  it("leaves cache tokens unknown once a turn's model didn't report them, and the first token time empty with no spoken token", () => {
    const totals = [turn({ cacheReadInputTokens: 800, cacheWriteInputTokens: 0 }), turn({})].reduce(addTurn, emptyCallTotals);
    const args = callReceiptArguments(callReceipt(totals, 0)!, 10);
    expect(args.p_cache_read_input_tokens).toBeNull();
    expect(args.p_cache_write_input_tokens).toBeNull();
    expect(args.p_first_token_ms).toBeNull();
    expect(args.p_classifier_ms).toBeNull();
  });

  it("leaves cache tokens unknown once a turn's own figure is not measured, whatever the turns around it reported", () => {
    const totals = [
      turn({ cacheReadInputTokens: 800, cacheWriteInputTokens: 0 }),
      turn({ cacheReadInputTokens: null, cacheWriteInputTokens: null }),
      turn({ cacheReadInputTokens: 900, cacheWriteInputTokens: 10 }),
    ].reduce(addTurn, emptyCallTotals);
    expect(totals.cacheReadInputTokens).toBeNull();
    expect(totals.cacheWriteInputTokens).toBeNull();
    const args = callReceiptArguments(callReceipt(totals, 0)!, 10);
    expect(args.p_cache_read_input_tokens).toBeNull();
    expect(args.p_cache_write_input_tokens).toBeNull();
  });

  it("records abandoned for a call that ended early having changed nothing, and keeps any other outcome", () => {
    const quiet = [turn({ outcome: "no_action", receiptOutcome: "no_action" })].reduce(addTurn, emptyCallTotals);
    expect(callReceiptArguments(callReceipt(quiet, 0, null, "abandoned")!, 10).p_outcome).toBe("abandoned");
    expect(callReceiptArguments(callReceipt(quiet, 0, null, "silence")!, 10).p_outcome).toBe("no_action");
    expect(callReceiptArguments(callReceipt(quiet, 0, null, null)!, 10).p_outcome).toBe("no_action");
    const confirmed = [turn({})].reduce(addTurn, emptyCallTotals);
    expect(callReceiptArguments(callReceipt(confirmed, 0, null, "abandoned")!, 10).p_outcome).toBe("confirmed");
    for (const outcome of ["confirmed", "rescheduled", "proposal_created", "handed_to_person"] as const) {
      expect(callOutcome(outcome, "abandoned")).toBe(outcome);
    }
  });
});
