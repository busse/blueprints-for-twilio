// The signals a turn and a call store beside their receipt for the Misses
// page (src/domain/misses.ts): which turns raise them, how a call sums
// them, and how the channel writes them. Only names and counts, never what
// anyone said.
import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import type { ReceiptData } from "../../src/agent/turn";
import { addSlowTurn, addTurn, callReceipt, emptyCallTotals } from "../../src/channels/voice/call-receipt";
import { recordReceiptSignals } from "../../src/channels/sms/records";
import { addSignals, MAX_SIGNAL_COUNT, RECEIPT_SIGNALS, signalsOfFlags } from "../../src/domain/misses";
import { runTurn } from "./fixtures";

describe("a turn's signals", () => {
  it("marks a turn that asked again because it could not tell what was wanted", async () => {
    const { result } = await runTurn("hmm", [{ text: "Would you like to confirm your inspection or move it?" }]);
    expect(result.flags).toContain("unclear_turn");
    expect(result.receipt.signals).toEqual({ unclear_turn: 1 });
  });

  it("marks a request for open times that the code did not read and the model did", async () => {
    const { result } = await runTurn("Is Thursday morning open instead?", [
      { toolCalls: [{ name: "list_open_slots", arguments: { earliest_date: "2026-12-17", part_of_day: "morning" } }] },
    ]);
    expect(result.flags).toContain("code_reading_missed");
    expect(result.receipt.signals).toMatchObject({ code_reading_missed: 1 });
  });

  it("leaves a request the code read alone", async () => {
    const { result, scripted } = await runTurn("Can I move it to Tuesday?", [{ text: "unused" }]);
    expect(scripted.requests).toHaveLength(0);
    expect(result.flags).not.toContain("code_reading_missed");
  });

  it("does not mark a confirmation the code had no question to read", async () => {
    const { result } = await runTurn("Yes, that time works. Please confirm.", [{ toolCalls: [{ name: "confirm_appointment", arguments: {} }] }]);
    expect(result.flags).toEqual([]);
    expect(result.receipt).not.toHaveProperty("signals");
  });

  it("marks a reply a screen replaced", async () => {
    const { result } = await runTurn("I have a question about the visit", [{ text: "word ".repeat(100) }]);
    expect(result.receipt.signals).toMatchObject({ reply_replaced: 1 });
  });

  it("stores only the flags the Misses page needs", () => {
    expect(signalsOfFlags(["guardrail_triggered", "reply_replaced", "conversation_closed", "model_timeout"])).toEqual({
      reply_replaced: 1,
      conversation_closed: 1,
    });
  });

  it("adds counts and holds each at the column's limit", () => {
    expect(addSignals({ unclear_turn: 99, reply_replaced: 1 }, { unclear_turn: 5 })).toEqual({ unclear_turn: MAX_SIGNAL_COUNT, reply_replaced: 1 });
    expect(RECEIPT_SIGNALS).toHaveLength(6);
  });
});

const turn = (overrides: Partial<ReceiptData>): ReceiptData => ({
  firmId: "firm",
  appointmentId: "appointment",
  claimId: "claim",
  channel: "voice",
  modelName: "claude-haiku-5-5",
  modelCalls: 1,
  inputTokens: 100,
  outputTokens: 10,
  latencyMs: 100,
  toolCalls: 0,
  toolNames: [],
  outcome: "clarifying",
  receiptOutcome: "no_action",
  messageSegments: 0,
  inboundSegments: 0,
  inboundCharacters: 5,
  replyCharacters: 0,
  ...overrides,
});

describe("a call's signals", () => {
  it("sums the turns' signals with its slow turns and its length cap", () => {
    const totals = addSlowTurn(
      [turn({ signals: { unclear_turn: 1 } }), turn({}), turn({ signals: { unclear_turn: 1, reply_replaced: 1 } })].reduce(addTurn, emptyCallTotals),
    );
    expect(callReceipt(totals, 0, null, "time_limit")?.signals).toEqual({
      reply_replaced: 1,
      unclear_turn: 2,
      turn_too_slow: 1,
      call_time_limit: 1,
    });
    expect(callReceipt(totals, 0, null, "nothing_else")?.signals).not.toHaveProperty("call_time_limit");
  });

  it("has no signals when no turn raised one", () => {
    const totals = [turn({}), turn({})].reduce(addTurn, emptyCallTotals);
    expect(callReceipt(totals, 0, null, "nothing_else")).not.toHaveProperty("signals");
  });

  it("restores totals stored before signals existed", () => {
    const { signals: _signals, ...stored } = emptyCallTotals;
    expect(callReceipt(addTurn(stored, turn({})), 0, null, "time_limit")?.signals).toEqual({ call_time_limit: 1 });
  });
});

describe("writing a receipt's signals", () => {
  const clientAnswering = (error: { code: string } | null) => {
    const calls: { name: string; args: unknown }[] = [];
    const client = {
      rpc: (name: string, args: unknown) => {
        calls.push({ name, args });
        return Promise.resolve({ data: 1, error });
      },
    } as unknown as SupabaseClient;
    return { client, calls };
  };

  it("calls receipt_signals_record with the receipt id and the counts, and nothing for a receipt without any", async () => {
    const { client, calls } = clientAnswering(null);
    const lines: string[] = [];
    expect(await recordReceiptSignals(client, "receipt-1", { unclear_turn: 1 }, (line) => lines.push(line))).toBe("recorded");
    expect(await recordReceiptSignals(client, "receipt-2", undefined, (line) => lines.push(line))).toBe("none");
    expect(await recordReceiptSignals(client, "receipt-3", {}, (line) => lines.push(line))).toBe("none");
    expect(calls).toEqual([{ name: "receipt_signals_record", args: { p_receipt_id: "receipt-1", p_signals: { unclear_turn: 1 } } }]);
    expect(lines).toEqual([]);
  });

  it("never throws, and logs only the database's code", async () => {
    const { client } = clientAnswering({ code: "42501" });
    const lines: string[] = [];
    expect(await recordReceiptSignals(client, "receipt-1", { reply_replaced: 1 }, (line) => lines.push(line))).toBe("failed");
    expect(await recordReceiptSignals(client, null, { reply_replaced: 1 }, (line) => lines.push(line))).toBe("failed");
    expect(lines).toEqual([
      JSON.stringify({ event: "receipt_signals.failed", error: "42501" }),
      JSON.stringify({ event: "receipt_signals.failed", error: "receipt_record returned no receipt id" }),
    ]);
  });
});
