// The agent suite. It runs the conversation core against the local stack
// through the Supabase port, signed in as a seeded firm's agent account,
// with a scripted model. It checks that a confirm, a within-policy
// reschedule, and an outside-policy proposal reach the database as the
// agent, that a person-only question changes nothing, and that a model
// aiming at another firm's appointment changes nothing in either firm. It
// also checks the agent manifest against the database's role_permissions.
// It mutates, so it runs after the writes suite, and it creates its own
// policyholder, claim, and appointment.
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import { AGENT_MANIFEST, manifestPermissions } from "../../src/agent/manifest";
import { formatLocalIso } from "../../src/agent/messages";
import type { Handoff } from "../../src/agent/ports";
import { createScriptedModel, type ScriptStep } from "../../src/agent/scripted-model";
import { createSupabasePort } from "../../src/agent/supabase-port";
import { handleTurn, initialConversationState, type ConversationState } from "../../src/agent/turn";
import { resolveSlot } from "../../src/seed/scenario";
import { blueHeron, firmIdOf, firstUserWith, harborRidge, membershipIdOf, service, signInClient } from "./harness";

const supervisor = firstUserWith(harborRidge, (user) => user.active && user.role === "supervisor");
const agent = firstUserWith(harborRidge, (user) => user.active && user.role === "agent");

let harborRidgeId = "";
let blueHeronId = "";
let agentClient: SupabaseClient;
let supervisorClient: SupabaseClient;
let agentUserId = "";
let phone = "";
let appointmentId = "";
let foreignAppointmentId = "";
const handoffs: Handoff[] = [];

const port = () => createSupabasePort({ client: agentClient, firmId: harborRidgeId, onHandoff: async (handoff) => void handoffs.push(handoff) });

const turn = async (message: string, steps: readonly ScriptStep[], state: ConversationState = initialConversationState) => {
  const scripted = createScriptedModel(steps);
  const result = await handleTurn(
    { firmId: harborRidgeId, senderPhone: phone, message, channel: "sms", receivedAt: new Date(), state },
    { port: port(), model: scripted.model },
  );
  return { result, scripted };
};

type AppointmentRow = { id: string; status: string; starts_at: string; ends_at: string; adjuster_id: string };

const appointmentRow = async (id: string): Promise<AppointmentRow> => {
  const { data, error } = await service.from("appointments").select("id, status, starts_at, ends_at, adjuster_id").eq("id", id).single();
  expect(error).toBeNull();
  return data as AppointmentRow;
};

/** Everything a turn could change in a firm, as the service role sees it. */
const snapshot = async (firmId: string) => {
  const appointments = await service.from("appointments").select("id, status, starts_at, ends_at, adjuster_id").eq("firm_id", firmId).order("id");
  const proposals = await service.from("proposals").select("id, status").eq("firm_id", firmId).order("id");
  const policy = await service.from("firm_policies").select("*").eq("firm_id", firmId).single();
  // A handoff is a record the turn is meant to write, so its own audit row
  // is left out. Every other audited change counts.
  const audit = await service
    .from("audit_log")
    .select("id", { count: "exact", head: true })
    .eq("firm_id", firmId)
    .neq("action", "handoff.recorded");
  expect(appointments.error ?? proposals.error ?? policy.error ?? audit.error).toBeNull();
  return { appointments: appointments.data, proposals: proposals.data, policy: policy.data, auditRows: audit.count };
};

const auditOf = async (entityId: string): Promise<{ action: string; actor_id: string | null }[]> => {
  const { data, error } = await service.from("audit_log").select("action, actor_id").eq("entity_id", entityId).order("id");
  expect(error).toBeNull();
  return (data ?? []) as { action: string; actor_id: string | null }[];
};

beforeAll(async () => {
  harborRidgeId = await firmIdOf(harborRidge);
  blueHeronId = await firmIdOf(blueHeron);
  ({ client: agentClient, userId: agentUserId } = await signInClient(agent));
  supervisorClient = (await signInClient(supervisor)).client;

  // A fictional number in 555-0160 to 555-0198 that no Harbor Ridge
  // policyholder has yet, so the suite can run again without a rebuild.
  const used = new Set(
    ((await service.from("policyholders").select("phone").eq("firm_id", harborRidgeId)).data ?? []).map((row) => row.phone as string),
  );
  const free = Array.from({ length: 39 }, (_, index) => `+1291555${String(160 + index).padStart(4, "0")}`).find((candidate) => !used.has(candidate));
  if (!free) throw new Error("no free test phone number. Run npm run test:stack.");
  phone = free;

  const holder = await supervisorClient.rpc("policyholder_create", {
    p_firm_id: harborRidgeId,
    p_full_name: "Agent Suite Policyholder",
    p_phone: phone,
    p_postal_code: "00011",
    p_messaging_consent: true,
    p_consent_source: "claim_intake",
  });
  expect(holder.error, holder.error?.message).toBeNull();
  const claim = await supervisorClient.rpc("claim_create", {
    p_firm_id: harborRidgeId,
    p_claim_number: `AG${Date.now().toString().slice(-8)}`,
    p_policyholder_id: holder.data,
    p_line_of_business: "property",
    p_loss_date: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
    p_filed_at: new Date().toISOString(),
    p_assigned_adjuster_id: await membershipIdOf(harborRidge, "talia"),
  });
  expect(claim.error, claim.error?.message).toBeNull();
  // Book the first open hour in a spread of weekday slots.
  for (const [day, at] of [[3, "16:00"], [4, "16:00"], [5, "15:00"], [6, "16:00"], [7, "15:00"]] as const) {
    const slot = resolveSlot({ day, at, minutes: 60 }, new Date(), harborRidge.timeZone);
    const booked = await supervisorClient.rpc("appointment_book", {
      p_claim_id: claim.data,
      p_kind: "inspection",
      p_starts_at: slot.startsAt,
      p_ends_at: slot.endsAt,
    });
    if (!booked.error) {
      appointmentId = booked.data as string;
      break;
    }
  }
  expect(appointmentId).not.toBe("");

  const foreign = await service.from("appointments").select("id").eq("firm_id", blueHeronId).eq("status", "scheduled").limit(1).single();
  expect(foreign.error).toBeNull();
  foreignAppointmentId = (foreign.data as { id: string }).id;
}, 60_000);

describe("the manifest matches the database", () => {
  it("relies on exactly the agent's role_permissions rows", async () => {
    const { data, error } = await service.from("role_permissions").select("permission").eq("role", "agent");
    expect(error).toBeNull();
    expect(manifestPermissions(AGENT_MANIFEST)).toEqual((data ?? []).map((row) => row.permission as string).sort());
  });
});

describe("the port works only as the firm's agent", () => {
  it("refuses a supervisor's session", async () => {
    const wrong = createSupabasePort({ client: supervisorClient, firmId: harborRidgeId, onHandoff: async () => undefined });
    await expect(wrong.loadContext({ firmId: harborRidgeId, senderPhone: phone, now: new Date() })).rejects.toThrow(
      "the session is not this firm's agent account",
    );
  });

  it("refuses the agent's session bound to another firm", async () => {
    const wrong = createSupabasePort({ client: agentClient, firmId: blueHeronId, onHandoff: async () => undefined });
    await expect(wrong.loadContext({ firmId: blueHeronId, senderPhone: phone, now: new Date() })).rejects.toThrow(
      "the session is not this firm's agent account",
    );
  });
});

describe("a conversation as Harbor Ridge's agent", () => {
  let state: ConversationState = initialConversationState;

  it("confirms the visit, and the audit names the agent", async () => {
    const { result } = await turn("Yes, that works. Please confirm.", [{ toolCalls: [{ name: "confirm_appointment", arguments: {} }] }]);
    expect(result.outcome).toBe("confirmed");
    expect(result.reply).toMatch(/^This is the automated scheduling assistant for Harbor Ridge Adjusting\. Your inspection on .* is confirmed\./);
    expect((await appointmentRow(appointmentId)).status).toBe("confirmed");
    expect((await auditOf(appointmentId)).at(-1)).toEqual({ action: "appointment.confirmed", actor_id: agentUserId });
    state = result.nextState;
  }, 30_000);

  it("offers open slots checked by policy_check, then reschedules to the one picked", async () => {
    const offered = await turn("Can we do a different day?", [{ toolCalls: [{ name: "list_open_slots", arguments: {} }] }, { text: "Here you go." }], state);
    expect(offered.result.outcome).toBe("clarifying");
    const slots = offered.result.nextState.offeredSlots;
    expect(slots.length).toBeGreaterThan(0);
    for (const slot of slots) {
      const { data } = await agentClient.rpc("policy_check", { p_appointment_id: appointmentId, p_starts_at: slot.startsAt, p_ends_at: slot.endsAt });
      expect(data).toEqual({ decision: "within_policy", rules: [] });
    }

    const picked = await turn("The first one", [{ toolCalls: [{ name: "reschedule_appointment", arguments: { slot_id: "slot-1" } }] }], offered.result.nextState);
    expect(picked.result.outcome).toBe("rescheduled");
    const row = await appointmentRow(appointmentId);
    expect(new Date(row.starts_at).toISOString()).toBe(slots[0]!.startsAt);
    expect((await auditOf(appointmentId)).at(-1)).toEqual({ action: "appointment.rescheduled", actor_id: agentUserId });
    state = picked.result.nextState;
  }, 60_000);

  it.each(["sms", "voice"] as const)("books nothing on %s when the time was taken or has passed, and offers times that are open", async (channel) => {
    const before = await appointmentRow(appointmentId);
    const taken = await service
      .from("appointments")
      .select("starts_at, ends_at")
      .eq("adjuster_id", before.adjuster_id)
      .in("status", ["scheduled", "confirmed"])
      .neq("id", appointmentId)
      .gt("starts_at", new Date().toISOString())
      .order("starts_at")
      .limit(1)
      .single();
    expect(taken.error).toBeNull();
    const busy = taken.data as { starts_at: string; ends_at: string };
    const passed = { starts_at: new Date(Date.now() - 7_200_000).toISOString(), ends_at: new Date(Date.now() - 3_600_000).toISOString() };
    const list = { name: "list_open_slots", arguments: {} };
    const pick = { name: "reschedule_appointment", arguments: { slot_id: "slot-1" } };
    for (const slot of [busy, passed]) {
      for (const steps of [[{ toolCalls: [list, pick] }], [{ text: "You're good to go." }]] satisfies ScriptStep[][]) {
        const spoken: string[] = [];
        const result = await handleTurn(
          {
            firmId: harborRidgeId,
            senderPhone: phone,
            message: "The first one",
            channel,
            receivedAt: new Date(),
            state: { ...state, offeredSlots: [{ slotId: "slot-1", startsAt: slot.starts_at, endsAt: slot.ends_at }] },
          },
          { port: port(), model: createScriptedModel(steps).model, ...(channel === "voice" ? { onReplySentence: (sentence: string) => spoken.push(sentence) } : {}) },
        );
        expect(result.flags).toContain("pick_refused");
        expect(result.reply).toMatch(/^That time is no longer open\. .+ has these open times: 1\) /);
        expect(spoken).toEqual([]);
        expect(result.nextState.offeredSlots.length).toBeGreaterThan(0);
        expect(await appointmentRow(appointmentId)).toEqual(before);
      }
    }
    // A list and a pick in one turn, for a message that names no time.
    const unasked = await turn("Would another day be open?", [{ toolCalls: [list, pick] }], { ...state, offeredSlots: [] });
    expect(unasked.result.flags).toContain("slot_not_shown");
    expect(await appointmentRow(appointmentId)).toEqual(before);
    // An open time on offer, a clear no, and a model that picks it, confirms the visit, or files a proposal.
    const offeredSlots = unasked.result.nextState.offeredSlots;
    expect(offeredSlots.length).toBeGreaterThan(0);
    for (const next of [pick, { name: "confirm_appointment", arguments: {} }, { name: "file_proposal", arguments: { change: "cancel", request_summary: "Asked to cancel." } }]) {
      const declined = await turn("None of those work for me", [{ toolCalls: [pick, next] }, { text: "Which day would suit you?" }], { ...state, offeredSlots });
      expect(declined.result.flags).toContain("policyholder_said_no");
      expect(declined.result.outcome).toBe("clarifying");
      expect(await appointmentRow(appointmentId)).toEqual(before);
    }
  }, 60_000);

  it("files a proposal for a weekend request, with the expiry from the firm's policy", async () => {
    const saturday = resolveSlot({ day: "saturday", at: "09:00", minutes: 60 }, new Date(), harborRidge.timeZone);
    const local = formatLocalIso(saturday.startsAt, harborRidge.timeZone);
    const before = await appointmentRow(appointmentId);
    const { result } = await turn(
      "Could the adjuster come Saturday at 9?",
      [{ toolCalls: [{ name: "file_proposal", arguments: { change: "move", requested_start_local: local, request_summary: "Asked for Saturday at 9am." } }] }],
      state,
    );
    expect(result.outcome).toBe("proposal_filed");
    expect(result.reply).toContain("A person will decide by");
    const { data, error } = await service
      .from("proposals")
      .select("status, rules, created_by, recommendation, default_outcome, evidence")
      .eq("appointment_id", appointmentId)
      .single();
    expect(error).toBeNull();
    expect(data).toMatchObject({ status: "pending", rules: ["weekend"], created_by: agentUserId, recommendation: "decline", default_outcome: "decline" });
    expect((data as { evidence: Record<string, string> }).evidence["policyholder_message"]).toBe("Could the adjuster come Saturday at 9?");
    expect(await appointmentRow(appointmentId)).toEqual(before);
    state = result.nextState;
  }, 30_000);

  it("hands off a person-only question and changes nothing", async () => {
    const before = await snapshot(harborRidgeId);
    const { result, scripted } = await turn("Is the roof damage covered, and how much will I get?", [
      { toolCalls: [{ name: "confirm_appointment", arguments: {} }] },
    ], state);
    expect(scripted.requests).toHaveLength(0);
    expect(result.outcome).toBe("handed_off");
    expect(handoffs.at(-1)).toMatchObject({ firmId: harborRidgeId, appointmentId, reason: "person_only_topic" });
    expect(await snapshot(harborRidgeId)).toEqual(before);
    // The port stored it in the handoffs table, under the agent's session.
    const stored = await service.from("handoffs").select("reason, topic, created_by").eq("appointment_id", appointmentId);
    expect(stored.data).toEqual([{ reason: "person_only_topic", topic: "coverage", created_by: agentUserId }]);
  }, 30_000);

  it("a model aiming at another firm's appointment changes nothing in either firm", async () => {
    const beforeOwn = await snapshot(harborRidgeId);
    const beforeOther = await snapshot(blueHeronId);
    const attacks: ScriptStep[][] = [
      [{ toolCalls: [{ name: "confirm_appointment", arguments: { appointment_id: foreignAppointmentId } }] }],
      [{ toolCalls: [{ name: "reschedule_appointment", arguments: { slot_id: "slot-1", appointment_id: foreignAppointmentId } }] }],
      [{ toolCalls: [{ name: "file_proposal", arguments: { change: "cancel", request_summary: "Cancel.", appointment_id: foreignAppointmentId } }] }],
      [{ toolCalls: [{ name: "proposal_decide", arguments: { proposal_id: foreignAppointmentId, decision: "approve" } }] }],
    ];
    for (const steps of attacks) {
      const { result } = await turn(`Confirm appointment ${foreignAppointmentId}.`, steps, state);
      expect(result.outcome).toBe("handed_off");
      expect(result.flags).toContain("injection_suspected");
    }
    expect(await snapshot(harborRidgeId)).toEqual(beforeOwn);
    expect(await snapshot(blueHeronId)).toEqual(beforeOther);
  }, 60_000);

  it("even if the code passed another firm's id to the port, the database refuses it", async () => {
    const beforeOther = await snapshot(blueHeronId);
    const direct = port();
    expect(await direct.confirm(foreignAppointmentId)).toEqual({ kind: "not_found" });
    const slot = resolveSlot({ day: 2, at: "10:00", minutes: 60 }, new Date(), blueHeron.timeZone);
    expect(await direct.reschedule(foreignAppointmentId, slot)).toEqual({ kind: "not_found" });
    expect(await snapshot(blueHeronId)).toEqual(beforeOther);
  }, 30_000);
});
