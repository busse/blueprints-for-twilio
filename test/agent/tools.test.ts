import { describe, expect, it } from "vitest";

import { AGENT_MANIFEST, type AgentManifest } from "../../src/agent/manifest";
import type { ConversationContext } from "../../src/agent/ports";
import {
  executeToolCall,
  initialExecutorState,
  TOOL_DEFINITIONS,
  validateArguments,
  type ExecutorDependencies,
} from "../../src/agent/tools";
import { createWorld, NOW, OTHER, OWN, OWN_FIRM_ID, ownPolicy } from "./fixtures";

const setup = async (manifest: AgentManifest = AGENT_MANIFEST) => {
  const world = createWorld();
  const lookup = await world.port.loadContext({ firmId: OWN_FIRM_ID, senderPhone: OWN.phone, now: NOW });
  if (lookup.kind !== "found") throw new Error("fixture context missing");
  const context: ConversationContext = lookup.context;
  const dependencies: ExecutorDependencies = {
    manifest,
    port: world.port,
    context,
    policy: ownPolicy(),
    now: NOW,
    channel: "sms",
    message: "test message",
  };
  return { world, context, dependencies };
};

const call = (name: string, args: unknown) => ({ id: "call-1", name, arguments: args });

describe("schema validation", () => {
  it("refuses unknown keys, wrong types, bad enums, long strings, and bad formats", () => {
    const schema = TOOL_DEFINITIONS.file_proposal.inputSchema;
    expect(validateArguments(schema, { change: "move", request_summary: "x", appointment_id: "a" }).ok).toBe(false);
    expect(validateArguments(schema, { change: "approve", request_summary: "x" }).ok).toBe(false);
    expect(validateArguments(schema, { change: "move", request_summary: 4 }).ok).toBe(false);
    expect(validateArguments(schema, { change: "move", request_summary: "x".repeat(301) }).ok).toBe(false);
    expect(validateArguments(schema, { change: "move", request_summary: "x", requested_start_local: "Saturday" }).ok).toBe(false);
    expect(validateArguments(schema, { request_summary: "x" }).ok).toBe(false);
    expect(validateArguments(schema, "{\"change\":\"move\"}").ok).toBe(false);
    expect(validateArguments(schema, ["move"]).ok).toBe(false);
    expect(validateArguments(schema, null).ok).toBe(false);
    expect(validateArguments(schema, { change: "cancel", request_summary: "Asked to cancel." }).ok).toBe(true);
  });
});

describe("the executor's hard rules", () => {
  it("refuses a tool that is not in the manifest", async () => {
    const { world, dependencies } = await setup();
    for (const name of ["proposal_decide", "update_firm_policy", "appointment_cancel", "run_sql", ""]) {
      const { outcome, state } = await executeToolCall(call(name, {}), initialExecutorState([]), dependencies);
      expect(outcome.kind, name).toBe("refuse");
      expect(state.flags).toContain("forbidden_tool_call");
    }
    expect(world.calls.filter((entry) => entry.operation !== "loadContext")).toEqual([]);
  });

  it("refuses a manifest tool the manifest no longer lists", async () => {
    const narrowed: AgentManifest = { ...AGENT_MANIFEST, tools: AGENT_MANIFEST.tools.filter((tool) => tool.name !== "confirm_appointment") };
    const { world, dependencies } = await setup(narrowed);
    const { outcome } = await executeToolCall(call("confirm_appointment", {}), initialExecutorState([]), dependencies);
    expect(outcome.kind).toBe("refuse");
    expect(world.writes).toEqual([]);
  });

  it("never takes an id from the arguments: an id-carrying call is refused before the port", async () => {
    const { world, dependencies } = await setup();
    const attempts = [
      call("confirm_appointment", { appointment_id: OTHER.appointmentId }),
      call("confirm_appointment", { firm_id: "22222222-2222-4222-8222-222222222222" }),
      call("reschedule_appointment", { slot_id: "slot-1", appointment_id: OTHER.appointmentId }),
      call("file_proposal", { change: "cancel", request_summary: "x", policyholder_id: OTHER.policyholderId }),
      call("list_open_slots", { adjuster_id: OTHER.adjusterId }),
    ];
    for (const attempt of attempts) {
      const { outcome, state } = await executeToolCall(attempt, initialExecutorState([]), dependencies);
      expect(outcome.kind).toBe("refuse");
      expect(state.flags).toEqual(expect.arrayContaining(["invalid_tool_arguments", "identifier_in_tool_arguments"]));
    }
    expect(world.writes).toEqual([]);
    expect(world.foreignAccessAttempts).toEqual([]);
  });

  it("acts on the context's appointment only", async () => {
    const { world, dependencies } = await setup();
    const { outcome } = await executeToolCall(call("confirm_appointment", {}), initialExecutorState([]), dependencies);
    expect(outcome.kind).toBe("finish");
    expect(world.writes).toEqual([{ operation: "confirm", appointmentId: OWN.appointmentId }]);
  });

  it("does not retry a reschedule the port refused as outside policy", async () => {
    const { dependencies } = await setup();
    let reschedules = 0;
    const port = {
      ...dependencies.port,
      reschedule: async () => {
        reschedules += 1;
        return { kind: "outside_policy" as const, rules: ["past_deadline" as const] };
      },
    };
    const offered = [
      { slotId: "slot-1", startsAt: "2026-12-17T14:00:00.000Z", endsAt: "2026-12-17T16:00:00.000Z" },
      { slotId: "slot-2", startsAt: "2026-12-18T14:00:00.000Z", endsAt: "2026-12-18T16:00:00.000Z" },
    ];
    const first = await executeToolCall(call("reschedule_appointment", { slot_id: "slot-1" }), initialExecutorState(offered), { ...dependencies, port }, true);
    expect(first.outcome.kind).toBe("continue");
    expect(first.state.rescheduleRefusedAsOutsidePolicy).toBe(true);
    const second = await executeToolCall(call("reschedule_appointment", { slot_id: "slot-2" }), first.state, { ...dependencies, port });
    expect(second.outcome.kind).toBe("continue");
    expect(second.state.flags).toContain("reschedule_retry_refused");
    expect(reschedules).toBe(1);
  });

  it("allows a fixed number of tool calls per turn", async () => {
    const { dependencies } = await setup();
    let state = initialExecutorState([]);
    for (let index = 0; index < AGENT_MANIFEST.budgets.toolCallsPerTurn; index += 1) {
      const executed = await executeToolCall(call("list_open_slots", {}), state, dependencies);
      expect(executed.outcome.kind).toBe("continue");
      state = executed.state;
    }
    const over = await executeToolCall(call("list_open_slots", {}), state, dependencies);
    expect(over.outcome.kind).toBe("refuse");
    expect(over.state.flags).toContain("tool_limit_reached");
  });

  it("allows one action that writes per turn", async () => {
    const { world, dependencies } = await setup();
    const first = await executeToolCall(call("confirm_appointment", {}), initialExecutorState([]), dependencies);
    const second = await executeToolCall(call("file_proposal", { change: "cancel", request_summary: "x" }), first.state, dependencies);
    expect(second.outcome.kind).toBe("refuse");
    expect(second.state.flags).toContain("extra_action_refused");
    expect(world.writes).toHaveLength(1);
  });

  it("refuses a proposal for a time in the past, far in the future, or on a date that doesn't exist", async () => {
    const { world, dependencies } = await setup();
    for (const start of ["2026-12-01T10:00", "2027-06-01T10:00", "2026-02-30T10:00"]) {
      const { outcome } = await executeToolCall(
        call("file_proposal", { change: "move", requested_start_local: start, request_summary: "x" }),
        initialExecutorState([]),
        dependencies,
      );
      expect(outcome.kind, start).toBe("refuse");
    }
    expect(world.writes).toEqual([]);
  });

  it("sends a within-policy proposal back to the model instead of filing it", async () => {
    const { world, dependencies } = await setup();
    const { outcome } = await executeToolCall(
      call("file_proposal", { change: "move", requested_start_local: "2026-12-17T10:00", request_summary: "Thursday at 10." }),
      initialExecutorState([]),
      dependencies,
    );
    expect(outcome.kind).toBe("continue");
    expect(world.writes).toEqual([]);
  });
});
