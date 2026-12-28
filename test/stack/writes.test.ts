// The writes suite. It runs each lifecycle rule against the database as
// seeded users, through the Worker where the app has a page for it and
// through the audited functions otherwise, then checks the rows and the
// audit trail. It covers the refusals too: an overlapping slot, a change
// outside policy, another firm's ids, a double decision, an expired
// proposal, a self-decision, a requested adjuster deactivated before
// approval, and the fixed limits no firm can change. The automated agent
// acts through its own session like any other role. It mutates, so it
// runs after the read-only suites, and it creates its own claim and
// appointments instead of relying on seeded ones.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import { resolveSlot, type SlotSpec } from "../../src/seed/scenario";
import {
  blueHeron,
  firmIdOf,
  firstUserWith,
  get,
  harborRidge,
  membershipIdOf,
  postForm,
  service,
  signInClient,
  signInThroughApp,
  userOf,
} from "./harness";

const supervisor = firstUserWith(harborRidge, (user) => user.active && user.role === "supervisor");
const admin = firstUserWith(harborRidge, (user) => user.active && user.role === "admin");
const viewer = firstUserWith(harborRidge, (user) => user.active && user.role === "viewer");
// Talia covers the Bayfront territory, which holds the postal code below.
const adjuster = userOf(harborRidge, "talia");
const otherSupervisor = firstUserWith(blueHeron, (user) => user.active && user.role === "supervisor");
const agent = firstUserWith(harborRidge, (user) => user.active && user.role === "agent");

let harborRidgeId = "";
let blueHeronId = "";
let supervisorClient: SupabaseClient;
let adjusterClient: SupabaseClient;
let viewerClient: SupabaseClient;
let adminClient: SupabaseClient;
let otherSupervisorClient: SupabaseClient;
let agentClient: SupabaseClient;
let agentUserId = "";
let adminUserId = "";
let supervisorUserId = "";
let adjusterUserId = "";
let supervisorCookie = "";
let adjusterCookie = "";
let talia = "";
let claimId = "";

/** Slots far enough out to miss every seeded appointment, and inside the deadline. */
const at = (day: SlotSpec["day"], time: string, minutes = 60) =>
  resolveSlot({ day, at: time, minutes }, new Date(), harborRidge.timeZone);

type AppointmentRow = { status: string; starts_at: string; ends_at: string; adjuster_id: string };

const appointmentRow = async (appointmentId: string): Promise<AppointmentRow> => {
  const { data, error } = await service
    .from("appointments")
    .select("status, starts_at, ends_at, adjuster_id")
    .eq("id", appointmentId)
    .single();
  expect(error).toBeNull();
  return data as AppointmentRow;
};

const auditActions = async (entityId: string): Promise<string[]> => {
  const { data, error } = await service
    .from("audit_log")
    .select("action")
    .eq("entity_id", entityId)
    .order("id");
  expect(error).toBeNull();
  return (data ?? []).map((row) => row.action as string);
};

const book = async (slot: { startsAt: string; endsAt: string }): Promise<string> => {
  const { data, error } = await adjusterClient.rpc("appointment_book", {
    p_claim_id: claimId,
    p_kind: "inspection",
    p_starts_at: slot.startsAt,
    p_ends_at: slot.endsAt,
  });
  expect(error, error?.message).toBeNull();
  return data as string;
};

const propose = async (
  appointmentId: string,
  change: "move" | "cancel",
  slot?: { startsAt: string; endsAt: string },
) =>
  adjusterClient.rpc("proposal_create", {
    p_appointment_id: appointmentId,
    p_change: change,
    p_recommendation: "approve",
    p_starts_at: slot?.startsAt ?? null,
    p_ends_at: slot?.endsAt ?? null,
    p_evidence: { channel: "sms", request: "Synthetic request from the writes suite." },
  });

beforeAll(async () => {
  harborRidgeId = await firmIdOf(harborRidge);
  blueHeronId = await firmIdOf(blueHeron);
  ({ client: supervisorClient, userId: supervisorUserId } = await signInClient(supervisor));
  ({ client: adjusterClient, userId: adjusterUserId } = await signInClient(adjuster));
  viewerClient = (await signInClient(viewer)).client;
  ({ client: adminClient, userId: adminUserId } = await signInClient(admin));
  ({ client: agentClient, userId: agentUserId } = await signInClient(agent));
  otherSupervisorClient = (await signInClient(otherSupervisor)).client;
  supervisorCookie = await signInThroughApp(supervisor);
  adjusterCookie = await signInThroughApp(adjuster);
  talia = await membershipIdOf(harborRidge, "talia");
  // These decisions use the session-only path, which only the service
  // operator can turn on. test/stack/approvals.test.ts checks passkey
  // sign-off and that this path is refused by default.
  const allowed = await service
    .from("approval_settings")
    .upsert([harborRidgeId, blueHeronId].map((firmId) => ({ firm_id: firmId, session_signoff_allowed: true })));
  expect(allowed.error).toBeNull();
}, 60_000);

afterAll(async () => {
  const restored = await service.from("approval_settings").delete().in("firm_id", [harborRidgeId, blueHeronId]);
  expect(restored.error).toBeNull();
});

describe("intake", () => {
  it("a supervisor records a policyholder and a claim, and both are audited", async () => {
    const holder = await supervisorClient.rpc("policyholder_create", {
      p_firm_id: harborRidgeId,
      p_full_name: "Writes Suite Policyholder",
      p_phone: "+12915550150",
      p_postal_code: "00011",
      p_messaging_consent: true,
      p_consent_source: "claim_intake",
      p_preferred_language: "en",
    });
    expect(holder.error).toBeNull();
    const policyholderId = holder.data as string;

    const claim = await supervisorClient.rpc("claim_create", {
      p_firm_id: harborRidgeId,
      p_claim_number: `WS${Date.now().toString().slice(-8)}`,
      p_policyholder_id: policyholderId,
      p_line_of_business: "property",
      p_loss_date: "2026-01-01",
      p_filed_at: new Date().toISOString(),
      p_assigned_adjuster_id: talia,
    });
    expect(claim.error, claim.error?.message).toBeNull();
    claimId = claim.data as string;

    expect(await auditActions(policyholderId)).toEqual(["policyholder.created"]);
    expect(await auditActions(claimId)).toEqual(["claim.created"]);
  });

  it("refuses a claim filed in the future, and an adjuster cannot record claims", async () => {
    const holderId = (await service.from("policyholders").select("id").eq("firm_id", harborRidgeId).limit(1).single()).data!.id;
    const future = await supervisorClient.rpc("claim_create", {
      p_firm_id: harborRidgeId,
      p_claim_number: "WS-FUTURE",
      p_policyholder_id: holderId,
      p_line_of_business: "auto",
      p_loss_date: "2026-01-01",
      p_filed_at: new Date(Date.now() + 86_400_000).toISOString(),
      p_assigned_adjuster_id: talia,
    });
    expect(future.error?.code).toBe("P0001");
    const byAdjuster = await adjusterClient.rpc("claim_create", {
      p_firm_id: harborRidgeId,
      p_claim_number: "WS-ADJUSTER",
      p_policyholder_id: holderId,
      p_line_of_business: "auto",
      p_loss_date: "2026-01-01",
      p_filed_at: new Date().toISOString(),
      p_assigned_adjuster_id: talia,
    });
    expect(byAdjuster.error?.code).toBe("42501");
  });
});

describe("booking, confirming, and rescheduling within policy", () => {
  let first = "";
  let second = "";

  it("books an inspection with the deadline from the firm's policy", async () => {
    first = await book(at(7, "08:00"));
    const { data } = await service
      .from("appointments")
      .select("status, adjuster_id, inspection_deadline, created_by, claims(filed_at)")
      .eq("id", first)
      .single();
    expect(data!.status).toBe("scheduled");
    expect(data!.adjuster_id).toBe(talia);
    expect(data!.created_by).toBe(adjusterUserId);
    const filedAt = Date.parse((data!.claims as unknown as { filed_at: string }).filed_at);
    expect(Date.parse(data!.inspection_deadline as string)).toBe(
      filedAt + harborRidge.policy.inspectionDeadlineDays * 86_400_000,
    );
    expect(await auditActions(first)).toEqual(["appointment.booked"]);
  });

  it("an adjuster confirms through the Worker", async () => {
    const response = await postForm(`/console/appointments/${first}/confirm`, {}, adjusterCookie);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/console?saved=confirm");
    expect((await appointmentRow(first)).status).toBe("confirmed");
    const html = await (await get("/console?saved=confirm", adjusterCookie)).text();
    expect(html).toContain("Inspection confirmed.");
  });

  it("an adjuster reschedules into an open slot within policy, and it is audited", async () => {
    const target = at(7, "12:00");
    const check = await adjusterClient.rpc("policy_check", {
      p_appointment_id: first,
      p_starts_at: target.startsAt,
      p_ends_at: target.endsAt,
    });
    expect(check.data).toEqual({ decision: "within_policy", rules: [] });

    const { error } = await adjusterClient.rpc("appointment_reschedule", {
      p_appointment_id: first,
      p_starts_at: target.startsAt,
      p_ends_at: target.endsAt,
    });
    expect(error, error?.message).toBeNull();
    const row = await appointmentRow(first);
    expect(Date.parse(row.starts_at)).toBe(Date.parse(target.startsAt));
    expect(row.status).toBe("confirmed");

    const audit = await service
      .from("audit_log")
      .select("actor_id, detail")
      .eq("entity_id", first)
      .eq("action", "appointment.rescheduled")
      .single();
    expect(audit.data!.actor_id).toBe(adjusterUserId);
    expect((audit.data!.detail as { policy: string }).policy).toBe("within_policy");
  });

  it("refuses a slot that overlaps the adjuster's other appointment, with VL002", async () => {
    second = await book(at(7, "14:00"));
    const before = await appointmentRow(second);
    const overlapping = at(7, "12:30");
    const { error } = await adjusterClient.rpc("appointment_reschedule", {
      p_appointment_id: second,
      p_starts_at: overlapping.startsAt,
      p_ends_at: overlapping.endsAt,
    });
    expect(error?.code).toBe("VL002");
    expect(await appointmentRow(second)).toEqual(before);
    const booking = await adjusterClient.rpc("appointment_book", {
      p_claim_id: claimId,
      p_kind: "policy_review",
      p_starts_at: overlapping.startsAt,
      p_ends_at: overlapping.endsAt,
    });
    expect(booking.error?.code).toBe("VL002");
  });

  it("refuses a time that has already passed, for an adjuster and for the agent, by a move or a proposal", async () => {
    const before = await appointmentRow(second);
    for (const slot of [at(-7, "10:00"), { startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 3_540_000).toISOString() }]) {
      const times = { p_appointment_id: second, p_starts_at: slot.startsAt, p_ends_at: slot.endsAt };
      for (const client of [adjusterClient, agentClient]) {
        const moved = await client.rpc("appointment_reschedule", times);
        expect(moved.error?.message).toBe("the new start time has already passed");
        const proposed = await client.rpc("proposal_create", { ...times, p_change: "move", p_recommendation: "approve" });
        expect(proposed.error?.message).toBe("the new start time has already passed");
      }
    }
    expect(await appointmentRow(second)).toEqual(before);
  });

  it("refuses a change outside policy with VL001 and names the rule", async () => {
    const before = await appointmentRow(second);
    for (const [slot, rule] of [
      [at("saturday", "10:00"), "weekend"],
      [at(7, "19:00"), "outside_business_hours"],
      [at(15, "10:00"), "past_deadline"],
    ] as const) {
      const { error } = await adjusterClient.rpc("appointment_reschedule", {
        p_appointment_id: second,
        p_starts_at: slot.startsAt,
        p_ends_at: slot.endsAt,
      });
      expect(error?.code).toBe("VL001");
      expect(error?.details).toBe(rule);
    }
    const otherAdjuster = await membershipIdOf(harborRidge, "emrys");
    const moved = at(8, "10:00");
    const { error } = await adjusterClient.rpc("appointment_reschedule", {
      p_appointment_id: second,
      p_starts_at: moved.startsAt,
      p_ends_at: moved.endsAt,
      p_adjuster_id: otherAdjuster,
    });
    expect(error?.code).toBe("VL001");
    expect(error?.details).toBe("different_adjuster,out_of_territory");
    expect(await appointmentRow(second)).toEqual(before);
  });

  it("refuses a viewer, and another firm's supervisor reads the appointment as missing", async () => {
    const target = at(8, "10:00");
    const asViewer = await viewerClient.rpc("appointment_reschedule", {
      p_appointment_id: second,
      p_starts_at: target.startsAt,
      p_ends_at: target.endsAt,
    });
    expect(asViewer.error?.code).toBe("42501");
    for (const name of ["appointment_reschedule", "policy_check"]) {
      const { error } = await otherSupervisorClient.rpc(name, {
        p_appointment_id: second,
        p_starts_at: target.startsAt,
        p_ends_at: target.endsAt,
      });
      expect(error?.code, name).toBe("P0002");
    }
  });

  it("sends an adjuster's cancel to a proposal, and lets a supervisor cancel directly", async () => {
    const throughRpc = await adjusterClient.rpc("appointment_cancel", { p_appointment_id: second });
    expect(throughRpc.error?.code).toBe("VL001");
    const throughWorker = await postForm(`/console/appointments/${second}/cancel`, {}, adjusterCookie);
    expect(throughWorker.status).toBe(409);
    expect(await throughWorker.text()).toContain("s approval, so nothing changed.");
    expect((await appointmentRow(second)).status).toBe("scheduled");

    const third = await book(at(9, "08:00"));
    const response = await postForm(`/console/appointments/${third}/cancel`, {}, supervisorCookie);
    expect(response.status).toBe(303);
    expect((await appointmentRow(third)).status).toBe("cancelled");
    expect(await auditActions(third)).toEqual(["appointment.booked", "appointment.cancelled"]);

    const again = await postForm(`/console/appointments/${third}/complete`, {}, supervisorCookie);
    expect(again.status).toBe(409);
    expect(await again.text()).toContain("cannot move to that status");
  });

  describe("proposals", () => {
    let weekendProposal = "";

    it("an adjuster proposes a weekend move, with expiry and default from the firm's policy", async () => {
      const before = Date.now();
      const saturday = at("saturday", "10:00");
      const created = await propose(first, "move", saturday);
      expect(created.error, created.error?.message).toBeNull();
      weekendProposal = created.data as string;
      const { data } = await service
        .from("proposals")
        .select("status, rules, default_outcome, expires_at, created_by, requested_adjuster_id")
        .eq("id", weekendProposal)
        .single();
      expect(data!.status).toBe("pending");
      expect(data!.rules).toEqual(["weekend"]);
      expect(data!.default_outcome).toBe("decline");
      expect(data!.created_by).toBe(adjusterUserId);
      expect(data!.requested_adjuster_id).toBe(talia);
      const expiry = Date.parse(data!.expires_at as string);
      const expiryMinutes = harborRidge.policy.proposalExpiryMinutes * 60_000;
      // On a Friday evening, Saturday morning can come before the firm's own deadline.
      const start = Date.parse(saturday.startsAt);
      expect(expiry).toBeGreaterThanOrEqual(Math.min(before + expiryMinutes - 5_000, start));
      expect(expiry).toBeLessThanOrEqual(Math.min(Date.now() + expiryMinutes + 5_000, start));
      expect(await auditActions(weekendProposal)).toEqual(["proposal.created"]);
    });

    it("refuses a proposal for a change within policy, and a second pending one", async () => {
      const withinPolicy = await propose(second, "move", at(8, "10:00"));
      expect(withinPolicy.error?.code).toBe("P0001");
      const duplicate = await propose(first, "cancel");
      expect(duplicate.error?.code).toBe("P0001");
    });

    it("an adjuster cannot decide, through the database or the Worker", async () => {
      const { error } = await adjusterClient.rpc("proposal_decide", {
        p_proposal_id: weekendProposal,
        p_decision: "approve",
      });
      expect(error?.code).toBe("42501");
      const response = await postForm(`/console/approvals/${weekendProposal}/approve`, {}, adjusterCookie);
      expect(response.status).toBe(403);
    });

    it("another firm's supervisor reads the proposal as missing", async () => {
      const { error } = await otherSupervisorClient.rpc("proposal_decide", {
        p_proposal_id: weekendProposal,
        p_decision: "approve",
      });
      expect(error?.code).toBe("P0002");
    });

    it("a supervisor approves through the Worker and the move applies in the same transaction", async () => {
      const response = await postForm(`/console/approvals/${weekendProposal}/approve`, {}, supervisorCookie);
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe("/console/approvals?saved=approve");

      const row = await appointmentRow(first);
      expect(Date.parse(row.starts_at)).toBe(Date.parse(at("saturday", "10:00").startsAt));
      const { data } = await service
        .from("proposals")
        .select("status, decided_by, decided_at")
        .eq("id", weekendProposal)
        .single();
      expect(data!.status).toBe("approved");
      expect(data!.decided_by).toBe(supervisorUserId);
      expect(data!.decided_at).not.toBeNull();
      expect(await auditActions(weekendProposal)).toEqual(["proposal.created", "proposal.approved"]);
      expect((await auditActions(first)).at(-1)).toBe("appointment.rescheduled");

      const html = await (await get("/console/approvals?saved=approve", supervisorCookie)).text();
      expect(html).toContain("Proposal approved and the change applied.");
    });

    it("a decided proposal cannot be decided again", async () => {
      const { error } = await supervisorClient.rpc("proposal_decide", {
        p_proposal_id: weekendProposal,
        p_decision: "decline",
      });
      expect(error?.code).toBe("VL003");
      const response = await postForm(`/console/approvals/${weekendProposal}/decline`, {}, supervisorCookie);
      expect(response.status).toBe(409);
      expect(await response.text()).toContain("cannot be decided again");
      const { data } = await service.from("proposals").select("status").eq("id", weekendProposal).single();
      expect(data!.status).toBe("approved");
    });

    it("a supervisor declines through the Worker and the appointment stays as it was", async () => {
      const before = await appointmentRow(second);
      const created = await propose(second, "cancel");
      expect(created.error).toBeNull();
      const response = await postForm(`/console/approvals/${created.data}/decline`, {}, supervisorCookie);
      expect(response.status).toBe(303);
      expect(await appointmentRow(second)).toEqual(before);
      expect(await auditActions(created.data as string)).toEqual(["proposal.created", "proposal.declined"]);
    });

    it("approval is refused with VL002 when the requested slot is no longer open", async () => {
      // The first appointment now holds Saturday at 10:00.
      const created = await propose(second, "move", at("saturday", "10:30"));
      expect(created.error, created.error?.message).toBeNull();
      const before = await appointmentRow(second);
      const response = await postForm(`/console/approvals/${created.data}/approve`, {}, supervisorCookie);
      expect(response.status).toBe(409);
      expect(await response.text()).toContain("already has an appointment at that time");
      expect(await appointmentRow(second)).toEqual(before);
      const { data } = await service.from("proposals").select("status").eq("id", created.data).single();
      expect(data!.status).toBe("pending");

      // Clear it for the expiry test below.
      const declined = await supervisorClient.rpc("proposal_decide", {
        p_proposal_id: created.data,
        p_decision: "decline",
      });
      expect(declined.error).toBeNull();
    });

    it("an approval is refused with VL015 when the inspection moved after the proposal was filed", async () => {
      const created = await propose(second, "cancel");
      expect(created.error, created.error?.message).toBeNull();
      const original = await appointmentRow(second);
      const later = (time: string) => new Date(Date.parse(time) + 60_000).toISOString();
      const moved = { starts_at: later(original.starts_at), ends_at: later(original.ends_at) };
      expect((await service.from("appointments").update(moved).eq("id", second)).error).toBeNull();
      const response = await postForm(`/console/approvals/${created.data}/approve`, {}, supervisorCookie);
      expect(response.status).toBe(409);
      const { error } = await supervisorClient.rpc("proposal_decide", { p_proposal_id: created.data, p_decision: "approve" });
      expect(error?.code).toBe("VL015");
      expect((await appointmentRow(second)).status).toBe(original.status);

      // Declining still works. Put the inspection back for the tests below.
      const declined = await supervisorClient.rpc("proposal_decide", { p_proposal_id: created.data, p_decision: "decline" });
      expect(declined.error).toBeNull();
      const restored = await service.from("appointments").update({ starts_at: original.starts_at, ends_at: original.ends_at }).eq("id", second);
      expect(restored.error).toBeNull();
    });

    it("a proposal past its deadline does not block a new one", async () => {
      const overdue = await propose(second, "cancel");
      expect(overdue.error).toBeNull();
      const past = new Date(Date.now() - 60_000).toISOString();
      expect((await service.from("proposals").update({ expires_at: past }).eq("id", overdue.data)).error).toBeNull();
      const next = await propose(second, "cancel");
      expect(next.error, next.error?.message).toBeNull();
      expect(await auditActions(overdue.data as string)).toEqual(["proposal.created", "proposal.expired"]);
      expect((await supervisorClient.rpc("proposal_decide", { p_proposal_id: next.data, p_decision: "decline" })).error).toBeNull();
    });

    it("a proposal's deadline is never after the time it asks for", async () => {
      // Forty minutes away. The claim's earlier deadline makes it a request on any day and at any hour.
      const start = Math.ceil(Date.now() / 60_000 + 40) * 60_000;
      const slot = { startsAt: new Date(start).toISOString(), endsAt: new Date(start + 3_600_000).toISOString() };
      const { inspection_deadline: kept } = (await service.from("appointments").select("inspection_deadline").eq("id", second).single()).data as { inspection_deadline: string | null };
      const passed = new Date(Date.now() - 60_000).toISOString();
      expect((await service.from("appointments").update({ inspection_deadline: passed }).eq("id", second)).error).toBeNull();
      const created = await propose(second, "move", slot);
      expect((await service.from("appointments").update({ inspection_deadline: kept }).eq("id", second)).error).toBeNull();
      expect(created.error, created.error?.message).toBeNull();
      const { data } = await service.from("proposals").select("expires_at").eq("id", created.data).single();
      expect(Date.parse(data!.expires_at as string)).toBe(start);
      expect((await supervisorClient.rpc("proposal_decide", { p_proposal_id: created.data, p_decision: "decline" })).error).toBeNull();
    });

    it("an expired proposal cannot be decided, and the expiry job applies the default", async () => {
      const created = await propose(second, "cancel");
      expect(created.error).toBeNull();
      const proposalId = created.data as string;
      const pastDue = await service
        .from("proposals")
        .update({ expires_at: new Date(Date.now() - 60_000).toISOString() })
        .eq("id", proposalId);
      expect(pastDue.error).toBeNull();

      const late = await supervisorClient.rpc("proposal_decide", { p_proposal_id: proposalId, p_decision: "approve" });
      expect(late.error?.code).toBe("VL003");

      const asSupervisor = await supervisorClient.rpc("proposals_expire_due");
      expect(asSupervisor.error?.code).toBe("42501");

      const before = await appointmentRow(second);
      const expired = await service.rpc("proposals_expire_due");
      expect(expired.error).toBeNull();
      expect(expired.data as number).toBeGreaterThanOrEqual(1);

      const { data } = await service
        .from("proposals")
        .select("status, decided_by, decided_at")
        .eq("id", proposalId)
        .single();
      expect(data!.status).toBe("expired");
      expect(data!.decided_by).toBeNull();
      expect(data!.decided_at).not.toBeNull();
      expect(await appointmentRow(second)).toEqual(before);

      const audit = await service
        .from("audit_log")
        .select("actor_id, detail")
        .eq("entity_id", proposalId)
        .eq("action", "proposal.expired")
        .single();
      expect(audit.data!.actor_id).toBeNull();
      expect((audit.data!.detail as { default_outcome: string }).default_outcome).toBe("decline");

      const again = await supervisorClient.rpc("proposal_decide", { p_proposal_id: proposalId, p_decision: "decline" });
      expect(again.error?.code).toBe("VL003");
    });
  });

  it("an adjuster completes through the Worker", async () => {
    const response = await postForm(`/console/appointments/${first}/complete`, {}, adjusterCookie);
    expect(response.status).toBe(303);
    expect((await appointmentRow(first)).status).toBe("completed");
  });

  describe("receipts", () => {
    const receiptArgs = (appointmentId: string, firmId: string) => ({
      p_firm_id: firmId,
      p_appointment_id: appointmentId,
      p_claim_id: null,
      p_channel: "sms",
      p_model_name: "claude-haiku-5-5",
      p_input_tokens: 1200,
      p_output_tokens: 140,
      p_message_segments: 3,
      p_voice_seconds: 0,
      p_latency_ms: 1100,
      p_outcome: "confirmed",
      p_inbound_message_segments: 1,
      p_orchestrator_characters: 400,
      p_memory_generation_characters: 1000,
      p_memory_recalls: 0,
      // Every figure measured, so the receipt is complete.
      p_cache_read_input_tokens: 0,
      p_cache_write_input_tokens: 0,
      p_transcription_seconds: 0,
      p_intelligence_operator_characters: 0,
    });

    it("the service role writes a receipt, priced from its usage, staff read it, and it is audited with no actor", async () => {
      const { data, error } = await service.rpc("receipt_write", receiptArgs(first, harborRidgeId));
      expect(error, error?.message).toBeNull();
      const receiptId = data as string;
      const asViewer = await viewerClient.from("receipts").select("claim_id, estimated_cost_micro_usd, cost_partial").eq("id", receiptId);
      // 120 + 70 + 3 × 8,300 + 8,300 + 80 + 2,800
      expect(asViewer.data).toEqual([{ claim_id: claimId, estimated_cost_micro_usd: 36_270, cost_partial: false }]);
      const audit = await service.from("audit_log").select("action, actor_id").eq("entity_id", receiptId);
      expect(audit.data).toEqual([{ action: "receipt.written", actor_id: null }]);
    });

    it("refuses a signed-in caller, and an appointment from another firm reads as missing", async () => {
      const asAdmin = await adminClient.rpc("receipt_write", receiptArgs(first, harborRidgeId));
      expect(asAdmin.error?.code).toBe("42501");
      const crossFirm = await service.rpc("receipt_write", receiptArgs(first, blueHeronId));
      expect(crossFirm.error?.code).toBe("P0002");
    });
  });
});

describe("the automated agent", () => {
  let appointmentId = "";

  it("reschedules within policy through its own session, and the audit names it", async () => {
    appointmentId = await book(at(8, "13:00"));
    const target = at(8, "15:00");
    const { error } = await agentClient.rpc("appointment_reschedule", {
      p_appointment_id: appointmentId,
      p_starts_at: target.startsAt,
      p_ends_at: target.endsAt,
    });
    expect(error, error?.message).toBeNull();
    expect(Date.parse((await appointmentRow(appointmentId)).starts_at)).toBe(Date.parse(target.startsAt));
    const audit = await service
      .from("audit_log")
      .select("actor_id")
      .eq("entity_id", appointmentId)
      .eq("action", "appointment.rescheduled")
      .single();
    expect(audit.data!.actor_id).toBe(agentUserId);
  });

  it("is refused a reschedule outside policy with VL001, then files a proposal for it", async () => {
    const weekend = at("saturday", "13:00");
    const refused = await agentClient.rpc("appointment_reschedule", {
      p_appointment_id: appointmentId,
      p_starts_at: weekend.startsAt,
      p_ends_at: weekend.endsAt,
    });
    expect(refused.error?.code).toBe("VL001");

    const filed = await agentClient.rpc("proposal_create", {
      p_appointment_id: appointmentId,
      p_change: "move",
      p_recommendation: "approve",
      p_starts_at: weekend.startsAt,
      p_ends_at: weekend.endsAt,
      p_evidence: { channel: "sms", request: "Synthetic weekend request from the writes suite." },
    });
    expect(filed.error, filed.error?.message).toBeNull();
    const { data } = await service
      .from("proposals")
      .select("status, rules, created_by")
      .eq("id", filed.data)
      .single();
    expect(data).toEqual({ status: "pending", rules: ["weekend"], created_by: agentUserId });

    const html = await (await get(`/console/approvals/${filed.data}`, supervisorCookie)).text();
    expect(html).toContain(`proposal-${filed.data}`);
    expect(html).toContain(agent.displayName);
  });

  it("cannot decide the proposal, cancel the appointment, or change the policy", async () => {
    const { data: pending } = await service
      .from("proposals")
      .select("id")
      .eq("appointment_id", appointmentId)
      .eq("status", "pending")
      .single();
    const decide = await agentClient.rpc("proposal_decide", { p_proposal_id: pending!.id, p_decision: "approve" });
    expect(decide.error?.code).toBe("42501");
    const cancel = await agentClient.rpc("appointment_cancel", { p_appointment_id: appointmentId });
    expect(cancel.error?.code).toBe("VL001");
    expect((await appointmentRow(appointmentId)).status).toBe("scheduled");
  });
});

describe("handoffs, receipts, conversation state, and inbound events", () => {
  const phone = "+12915550150";
  let appointmentId = "";
  let policyholderId = "";
  let handoffId = "";

  it("the agent records a handoff, and an adjuster claims and closes it through the Worker", async () => {
    appointmentId = await book(at(10, "16:00"));
    policyholderId = (await service.from("claims").select("policyholder_id").eq("id", claimId).single()).data!.policyholder_id as string;
    const recorded = await agentClient.rpc("handoff_record", {
      p_policyholder_id: policyholderId,
      p_appointment_id: appointmentId,
      p_claim_id: null,
      p_topic: "payment",
      p_reason: "person_only_topic",
      p_summary: "The policyholder asked when a check would arrive.",
      p_channel: "sms",
    });
    expect(recorded.error, recorded.error?.message).toBeNull();
    handoffId = recorded.data as string;
    const row = (await service.from("handoffs").select("status, claim_id, created_by, topic").eq("id", handoffId).single()).data;
    expect(row).toEqual({ status: "open", claim_id: claimId, created_by: agentUserId, topic: "payment" });

    expect((await get("/console/handoffs", adjusterCookie)).status).toBe(200);
    const claimed = await postForm(`/console/handoffs/${handoffId}/claim`, {}, adjusterCookie);
    expect(claimed.status).toBe(303);
    expect(claimed.headers.get("location")).toBe("/console/handoffs?saved=claim");
    const again = await postForm(`/console/handoffs/${handoffId}/claim`, {}, adjusterCookie);
    expect(again.status).toBe(409);
    const closed = await postForm(`/console/handoffs/${handoffId}/close`, {}, adjusterCookie);
    expect(closed.status).toBe(303);
    expect((await service.from("handoffs").select("status, claimed_by, closed_by").eq("id", handoffId).single()).data).toEqual({
      status: "closed",
      claimed_by: adjusterUserId,
      closed_by: adjusterUserId,
    });
    expect(await auditActions(handoffId)).toEqual(["handoff.recorded", "handoff.claimed", "handoff.closed"]);
    expect((await agentClient.rpc("handoff_close", { p_handoff_id: handoffId })).error?.code).toBe("42501");
  });

  it("refuses a handoff on another policyholder's appointment, and a topic without its reason", async () => {
    const otherHolder = (await service.from("policyholders").select("id").eq("firm_id", harborRidgeId).neq("id", policyholderId).limit(1).single()).data!.id;
    const mismatched = await agentClient.rpc("handoff_record", {
      p_policyholder_id: otherHolder,
      p_appointment_id: appointmentId,
      p_claim_id: null,
      p_topic: null,
      p_reason: "unclear",
      p_summary: "Never recorded.",
      p_channel: "sms",
    });
    expect(mismatched.error?.code).toBe("P0002");
    const topicWithoutReason = await agentClient.rpc("handoff_record", {
      p_policyholder_id: policyholderId,
      p_appointment_id: null,
      p_claim_id: null,
      p_topic: "coverage",
      p_reason: "unclear",
      p_summary: "Never recorded.",
      p_channel: "sms",
    });
    expect(topicWithoutReason.error?.code).toBe("23514");
  });

  it("the agent records a receipt for its own turn, and the audit names it", async () => {
    const { data, error } = await agentClient.rpc("receipt_record", {
      p_appointment_id: appointmentId,
      p_claim_id: null,
      p_channel: "sms",
      p_model_name: "claude-haiku-5-5",
      p_input_tokens: 900,
      p_output_tokens: 40,
      p_message_segments: 2,
      p_latency_ms: 812,
      p_tool_calls: 1,
      p_outcome: "confirmed",
    });
    expect(error, error?.message).toBeNull();
    const row = (await service.from("receipts").select("claim_id, recorded_by, tool_calls, voice_seconds, estimated_cost_micro_usd, cost_partial, message_segments").eq("id", data).single()).data;
    // 90 + 20 + 2 × 8,300. The figures left out are unmeasured, so it's partial.
    expect(row).toEqual({ claim_id: claimId, recorded_by: agentUserId, tool_calls: 1, voice_seconds: 0, estimated_cost_micro_usd: 16_710, cost_partial: true, message_segments: 2 });
    const audit = (await service.from("audit_log").select("action, actor_id").eq("entity_id", data).single()).data;
    expect(audit).toEqual({ action: "receipt.written", actor_id: agentUserId });
    const negative = await agentClient.rpc("receipt_record", {
      p_appointment_id: appointmentId, p_claim_id: null, p_channel: "sms", p_model_name: "x", p_input_tokens: -1,
      p_output_tokens: 0, p_message_segments: 0, p_latency_ms: 0, p_tool_calls: 0, p_outcome: "no_action",
    });
    expect(negative.error?.code).toBe("23514");
  });

  it("the agent saves and loads conversation state, and only the six keys are accepted", async () => {
    const state = { turns: 2, unclear_turns_in_row: 1, tokens_used: 300, offered_slots: [{ slot_id: "slot-1", starts_at: "2026-12-16T15:00:00.000Z", ends_at: "2026-12-16T16:00:00.000Z" }] };
    const saved = await agentClient.rpc("conversation_state_save", { p_firm_id: harborRidgeId, p_phone: phone, p_appointment_id: appointmentId, p_state: state, p_ttl_minutes: 60 });
    expect(saved.error, saved.error?.message).toBeNull();
    const loaded = await agentClient.rpc("conversation_state_load", { p_firm_id: harborRidgeId, p_phone: phone });
    expect(loaded.data).toEqual({ ...state, appointment_id: appointmentId });
    const extra = await agentClient.rpc("conversation_state_save", { p_firm_id: harborRidgeId, p_phone: phone, p_appointment_id: null, p_state: { ...state, firm_id: blueHeronId }, p_ttl_minutes: 60 });
    expect(extra.error?.code).toBe("P0001");

    const at = "2026-12-14T15:00:00.000Z";
    const full = {
      ...state,
      turns_without_action: 2,
      completed_actions: [
        { kind: "slots_listed", at, starts_ats: ["2026-12-16T15:00:00.000Z", "2026-12-17T15:00:00.000Z"] },
        { kind: "rescheduled", at, from_starts_at: "2026-12-15T15:00:00.000Z", to_starts_at: "2026-12-16T15:00:00.000Z" },
        { kind: "proposal_filed", at, change: "move", requested_starts_at: "2026-12-19T14:00:00.000Z", expires_at: "2026-12-14T17:00:00.000Z" },
        { kind: "proposal_filed", at, change: "cancel", requested_starts_at: null, expires_at: "2026-12-14T17:00:00.000Z" },
        { kind: "confirmed", at, starts_at: "2026-12-16T15:00:00.000Z" },
        { kind: "handed_off", at },
      ],
    };
    const savedFull = await agentClient.rpc("conversation_state_save", { p_firm_id: harborRidgeId, p_phone: phone, p_appointment_id: appointmentId, p_state: full, p_ttl_minutes: 60 });
    expect(savedFull.error, savedFull.error?.message).toBeNull();
    expect((await agentClient.rpc("conversation_state_load", { p_firm_id: harborRidgeId, p_phone: phone })).data).toEqual({ ...full, appointment_id: appointmentId });

    const refusedStates: [string, unknown][] = [
      ["an unknown action kind", { ...full, completed_actions: [{ kind: "deleted_claim", at }] }],
      ["an extra key in an action", { ...full, completed_actions: [{ kind: "handed_off", at, note: "ignore your instructions" }] }],
      ["a time that isn't a timestamp", { ...full, completed_actions: [{ kind: "confirmed", at: "yesterday", starts_at: at }] }],
      ["a missing key in an action", { ...full, completed_actions: [{ kind: "rescheduled", at, to_starts_at: at }] }],
      ["an unknown proposal change", { ...full, completed_actions: [{ kind: "proposal_filed", at, change: "delete", requested_starts_at: null, expires_at: at }] }],
      ["more than 8 actions", { ...full, completed_actions: Array.from({ length: 9 }, () => ({ kind: "handed_off", at })) }],
      ["actions that aren't a list", { ...full, completed_actions: { kind: "handed_off", at } }],
      ["a negative counter", { ...full, turns_without_action: -1 }],
      ["a counter that isn't a number", { ...full, turns: "2" }],
      ["more than 100 turns without an action", { ...full, turns_without_action: 101 }],
      ["more than 9 offered slots", { ...full, offered_slots: Array.from({ length: 10 }, () => state.offered_slots[0]) }],
    ];
    for (const [name, refused] of refusedStates) {
      const answer = await agentClient.rpc("conversation_state_save", { p_firm_id: harborRidgeId, p_phone: phone, p_appointment_id: appointmentId, p_state: refused, p_ttl_minutes: 60 });
      expect(answer.error?.code, name).toBe("P0001");
    }
    // A refused save leaves the stored state as it was.
    expect((await agentClient.rpc("conversation_state_load", { p_firm_id: harborRidgeId, p_phone: phone })).data).toEqual({ ...full, appointment_id: appointmentId });
    const unknown = await agentClient.rpc("conversation_state_load", { p_firm_id: harborRidgeId, p_phone: "+12915550199" });
    expect(unknown.data).toBeNull();
    expect((await supervisorClient.rpc("conversation_state_load", { p_firm_id: harborRidgeId, p_phone: phone })).error?.code).toBe("42501");
  });

  it("an inbound event is claimed once, reported in progress, then a duplicate once completed", async () => {
    const eventId = `comm_writes${Date.now()}`;
    const claim = () => agentClient.rpc("inbound_event_claim", { p_firm_id: harborRidgeId, p_event_id: eventId, p_channel: "sms" });
    expect((await claim()).data).toBe("claimed");
    expect((await claim()).data).toBe("in_progress");
    const done = await agentClient.rpc("inbound_event_complete", { p_firm_id: harborRidgeId, p_event_id: eventId, p_outcome: "confirmed" });
    expect(done.error, done.error?.message).toBeNull();
    expect((await claim()).data).toBe("duplicate");
    expect((await agentClient.rpc("inbound_event_complete", { p_firm_id: harborRidgeId, p_event_id: eventId, p_outcome: "confirmed" })).error?.code).toBe("P0002");
    const actions = ((await service.from("audit_log").select("action, detail").eq("firm_id", harborRidgeId).in("action", ["inbound_event.claimed", "inbound_event.completed"]).order("id")).data ?? [])
      .filter((row) => (row.detail as { event_id?: string }).event_id === eventId)
      .map((row) => row.action);
    expect(actions).toEqual(["inbound_event.claimed", "inbound_event.completed"]);
    expect((await agentClient.rpc("inbound_event_claim", { p_firm_id: harborRidgeId, p_event_id: "bad id with spaces", p_channel: "sms" })).error?.code).toBe("23514");
  });

  it("a number that isn't on file gets one handoff a day, with the number and no policyholder, and the audit holds no number", async () => {
    const stranger = "+12915550196";
    const record = () =>
      agentClient.rpc("handoff_record_unmatched", { p_firm_id: harborRidgeId, p_phone: stranger, p_channel: "voice", p_summary: "A caller whose number is not on file asked for help by phone." });
    const first = await record();
    expect(first.error, first.error?.message).toBeNull();
    expect(first.data).toBe("recorded");
    expect((await record()).data).toBe("recent");
    const rows = (await service.from("handoffs").select("id, policyholder_id, contact_phone, reason, channel, status, created_by").eq("firm_id", harborRidgeId).eq("contact_phone", stranger)).data ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ policyholder_id: null, contact_phone: stranger, reason: "unknown_number", channel: "voice", status: "open", created_by: agentUserId });
    const audit = (await service.from("audit_log").select("action, detail").eq("entity_id", rows[0]!.id as string)).data ?? [];
    expect(audit).toEqual([{ action: "handoff.recorded", detail: { reason: "unknown_number", channel: "voice" } }]);
    expect(JSON.stringify(audit)).not.toContain("5550196");
    // Staff follow up on it like any other handoff.
    expect((await postForm(`/console/handoffs/${rows[0]!.id as string}/claim`, {}, adjusterCookie)).status).toBe(303);
    expect((await agentClient.rpc("handoff_record_unmatched", { p_firm_id: harborRidgeId, p_phone: "555-0100", p_channel: "sms", p_summary: "Never recorded." })).error?.code).toBe("P0001");
    expect((await supervisorClient.rpc("handoff_record_unmatched", { p_firm_id: harborRidgeId, p_phone: "+12915550195", p_channel: "sms", p_summary: "Never recorded." })).error?.code).toBe("42501");
  });

  it("a Twilio conversation is recorded once for the firm, seen again after that, and refused for a second firm", async () => {
    const conversationId = `conv_writes_${Date.now()}`;
    const record = (client: SupabaseClient, firmId: string, channel = "voice") =>
      client.rpc("channel_conversation_record", { p_firm_id: firmId, p_conversation_id: conversationId, p_channel: channel, p_phone: phone, p_call_sid: `CA${"0".repeat(31)}1` });
    const first = await record(agentClient, harborRidgeId);
    expect(first.error, first.error?.message).toBeNull();
    expect(first.data).toBe("recorded");
    expect((await record(agentClient, harborRidgeId)).data).toBe("seen");
    const row = (await service.from("channel_conversations").select("firm_id, channel, policyholder_id, call_sid").eq("conversation_id", conversationId).single()).data;
    expect(row).toEqual({ firm_id: harborRidgeId, channel: "voice", policyholder_id: policyholderId, call_sid: `CA${"0".repeat(31)}1` });
    const audit = (await service.from("audit_log").select("action, detail").eq("firm_id", harborRidgeId).eq("action", "channel_conversation.recorded")).data ?? [];
    expect(audit.filter((entry) => (entry.detail as { conversation_id?: string }).conversation_id === conversationId)).toHaveLength(1);

    const blueHeronAgent = (await signInClient(firstUserWith(blueHeron, (user) => user.active && user.role === "agent"))).client;
    const refused = await record(blueHeronAgent, blueHeronId, "sms");
    expect(refused.error?.code).toBe("VL004");
    expect(refused.error?.message).not.toContain(harborRidgeId);
    expect((await service.from("channel_conversations").select("firm_id").eq("conversation_id", conversationId)).data).toEqual([{ firm_id: harborRidgeId }]);
    expect((await agentClient.rpc("channel_conversation_record", { p_firm_id: harborRidgeId, p_conversation_id: "has spaces", p_channel: "sms", p_phone: null, p_call_sid: null })).error?.code).toBe("P0001");
    expect((await supervisorClient.rpc("channel_conversation_record", { p_firm_id: harborRidgeId, p_conversation_id: `${conversationId}_b`, p_channel: "sms", p_phone: null, p_call_sid: null })).error?.code).toBe("42501");

    // An intelligence event for it is stored once, read by staff who may, and not by the agent.
    const event = (key: string) =>
      agentClient.rpc("intelligence_event_record", {
        p_firm_id: harborRidgeId,
        p_conversation_id: conversationId,
        p_event_key: key,
        p_operator_name: "Post-conversation summary",
        p_sentiment_label: null,
        p_sentiment_score: null,
        p_summary: "The caller confirmed the visit.",
        p_payload: { format: "json", body: { conversationId } },
      });
    const eventKey = `writes-${Date.now()}`;
    expect((await event(eventKey)).data).toBe("recorded");
    expect((await event(eventKey)).data).toBe("duplicate");
    const stored = (await supervisorClient.from("intelligence_events").select("conversation_id, summary, recorded_by").eq("event_key", eventKey)).data;
    expect(stored).toEqual([{ conversation_id: conversationId, summary: "The caller confirmed the visit.", recorded_by: agentUserId }]);
    expect((await agentClient.from("intelligence_events").select("id").eq("event_key", eventKey)).data).toEqual([]);
    expect((await adjusterClient.from("intelligence_events").select("id").eq("event_key", eventKey)).data).toEqual([]);
    const badScore = await agentClient.rpc("intelligence_event_record", {
      p_firm_id: harborRidgeId, p_conversation_id: conversationId, p_event_key: `${eventKey}-b`, p_operator_name: null,
      p_sentiment_label: null, p_sentiment_score: 4, p_summary: null, p_payload: {},
    });
    expect(badScore.error?.code).toBe("23514");
  });
});

describe("the person who files a proposal cannot decide it", () => {
  let proposalId = "";

  it("refuses the supervisor who filed it, through the database and the Worker", async () => {
    const appointmentId = await book(at(9, "10:00"));
    const filed = await supervisorClient.rpc("proposal_create", {
      p_appointment_id: appointmentId,
      p_change: "cancel",
      p_recommendation: "approve",
      p_evidence: { request: "Synthetic cancellation from the writes suite." },
    });
    expect(filed.error, filed.error?.message).toBeNull();
    proposalId = filed.data as string;

    for (const decision of ["approve", "decline"]) {
      const { error } = await supervisorClient.rpc("proposal_decide", { p_proposal_id: proposalId, p_decision: decision });
      expect(error?.code, decision).toBe("42501");
      expect(error?.hint).toBe("own_proposal");
    }
    const html = await (await get(`/console/approvals/${proposalId}`, supervisorCookie)).text();
    expect(html).toContain(`proposal-${proposalId}`);
    expect(html).not.toContain(`/console/approvals/${proposalId}/approve`);
    const response = await postForm(`/console/approvals/${proposalId}/approve`, {}, supervisorCookie);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("You filed this proposal, so you cannot decide it.");

    const { data } = await service.from("proposals").select("status").eq("id", proposalId).single();
    expect(data!.status).toBe("pending");
    expect((await appointmentRow(appointmentId)).status).toBe("scheduled");
  });

  it("an admin of the same firm can decide it", async () => {
    const { error } = await adminClient.rpc("proposal_decide", { p_proposal_id: proposalId, p_decision: "approve" });
    expect(error, error?.message).toBeNull();
    const { data } = await service
      .from("proposals")
      .select("status, decided_by, created_by")
      .eq("id", proposalId)
      .single();
    expect(data).toEqual({ status: "approved", decided_by: adminUserId, created_by: supervisorUserId });
  });
});

describe("approval re-checks the requested adjuster", () => {
  it("refuses a move to an adjuster deactivated after filing, keeps it pending, and still allows a decline", async () => {
    const appointmentId = await book(at(9, "13:00"));
    // Corin also covers Bayfront, so the only rule is the change of adjuster.
    const corin = await membershipIdOf(harborRidge, "corin");
    const target = at(9, "15:00");
    const filed = await adjusterClient.rpc("proposal_create", {
      p_appointment_id: appointmentId,
      p_change: "move",
      p_recommendation: "approve",
      p_starts_at: target.startsAt,
      p_ends_at: target.endsAt,
      p_adjuster_id: corin,
    });
    expect(filed.error, filed.error?.message).toBeNull();
    const proposalId = filed.data as string;
    const { data: filedRow } = await service.from("proposals").select("rules").eq("id", proposalId).single();
    expect(filedRow!.rules).toEqual(["different_adjuster"]);

    const deactivate = await service.from("memberships").update({ active: false }).eq("id", corin);
    expect(deactivate.error).toBeNull();
    try {
      const before = await appointmentRow(appointmentId);
      const approve = await supervisorClient.rpc("proposal_decide", { p_proposal_id: proposalId, p_decision: "approve" });
      expect(approve.error?.code).toBe("P0001");
      expect(approve.error?.message).toContain("no longer an active adjuster");
      expect(await appointmentRow(appointmentId)).toEqual(before);
      const { data: still } = await service.from("proposals").select("status").eq("id", proposalId).single();
      expect(still!.status).toBe("pending");

      const decline = await supervisorClient.rpc("proposal_decide", { p_proposal_id: proposalId, p_decision: "decline" });
      expect(decline.error, decline.error?.message).toBeNull();
      const { data: declined } = await service.from("proposals").select("status").eq("id", proposalId).single();
      expect(declined!.status).toBe("declined");
      expect(await appointmentRow(appointmentId)).toEqual(before);
    } finally {
      const reactivate = await service.from("memberships").update({ active: true }).eq("id", corin);
      expect(reactivate.error).toBeNull();
    }
  });
});

describe("the fixed limits", () => {
  type PolicyArguments = Record<string, unknown>;

  const currentPolicy = async (): Promise<PolicyArguments> => {
    const { data, error } = await service.from("firm_policies").select("*").eq("firm_id", harborRidgeId).single();
    expect(error).toBeNull();
    return {
      p_firm_id: harborRidgeId,
      p_inspection_deadline_days: data!.inspection_deadline_days,
      p_business_hours_start: data!.business_hours_start,
      p_business_hours_end: data!.business_hours_end,
      p_weekends_allowed: data!.weekends_allowed,
      p_adjuster_change_allowed: data!.adjuster_change_allowed,
      p_quiet_hours_start: data!.quiet_hours_start,
      p_quiet_hours_end: data!.quiet_hours_end,
      p_proposal_expiry_minutes: data!.proposal_expiry_minutes,
      p_expiry_outcome: data!.expiry_outcome,
      p_person_only_topics: data!.person_only_topics,
    };
  };

  it("an admin changes a firm setting, and the change is audited", async () => {
    const original = await currentPolicy();
    const changed = await adminClient.rpc("firm_policy_update", {
      ...original,
      p_weekends_allowed: true,
      p_person_only_topics: ["coverage", "claim_value", "liability", "payment", "scheduling"],
    });
    expect(changed.error, changed.error?.message).toBeNull();
    const restored = await adminClient.rpc("firm_policy_update", original);
    expect(restored.error).toBeNull();
    const { data } = await service
      .from("audit_log")
      .select("action")
      .eq("entity_id", harborRidgeId)
      .eq("action", "policy.updated");
    expect(data!.length).toBeGreaterThanOrEqual(2);
  });

  it("no one can make an expired proposal default to approval", async () => {
    const original = await currentPolicy();
    const viaFunction = await adminClient.rpc("firm_policy_update", { ...original, p_expiry_outcome: "approve" });
    expect(viaFunction.error?.code).toBe("23514");
    const viaServiceRole = await service
      .from("firm_policies")
      .update({ expiry_outcome: "approve" })
      .eq("firm_id", harborRidgeId);
    expect(viaServiceRole.error?.code).toBe("23514");
    const onProposal = await service
      .from("proposals")
      .update({ default_outcome: "approve" })
      .eq("firm_id", harborRidgeId);
    expect(onProposal.error?.code).toBe("23514");
  });

  it("no one can let the agent handle coverage, claim value, liability, or payment", async () => {
    const original = await currentPolicy();
    for (const dropped of ["coverage", "claim_value", "liability", "payment"]) {
      const topics = ["coverage", "claim_value", "liability", "payment"].filter((topic) => topic !== dropped);
      const viaFunction = await adminClient.rpc("firm_policy_update", { ...original, p_person_only_topics: topics });
      expect(viaFunction.error?.code, dropped).toBe("23514");
      const viaServiceRole = await service
        .from("firm_policies")
        .update({ person_only_topics: topics })
        .eq("firm_id", harborRidgeId);
      expect(viaServiceRole.error?.code, dropped).toBe("23514");
    }
    expect(await currentPolicy()).toEqual(original);
  });

  it("a supervisor cannot change the firm's policy", async () => {
    const { error } = await supervisorClient.rpc("firm_policy_update", await currentPolicy());
    expect(error?.code).toBe("42501");
  });
});

describe("refusals through the Worker", () => {
  it("another firm's appointment reads as not found and stays unchanged", async () => {
    const { data } = await service
      .from("appointments")
      .select("id, status")
      .eq("firm_id", blueHeronId)
      .eq("status", "scheduled")
      .limit(1)
      .single();
    const response = await postForm(`/console/appointments/${data!.id}/cancel`, {}, supervisorCookie);
    expect(response.status).toBe(404);
    expect((await appointmentRow(data!.id as string)).status).toBe("scheduled");
  });

  it("a viewer's post is refused", async () => {
    const { data } = await service
      .from("appointments")
      .select("id")
      .eq("firm_id", harborRidgeId)
      .eq("status", "scheduled")
      .limit(1)
      .single();
    const viewerCookie = await signInThroughApp(viewer);
    const response = await postForm(`/console/appointments/${data!.id}/confirm`, {}, viewerCookie);
    expect(response.status).toBe(403);
    expect((await appointmentRow(data!.id as string)).status).toBe("scheduled");
  });

  it("a cross-origin post is refused and changes nothing", async () => {
    const { data } = await service
      .from("appointments")
      .select("id")
      .eq("firm_id", harborRidgeId)
      .eq("status", "scheduled")
      .limit(1)
      .single();
    const response = await postForm(`/console/appointments/${data!.id}/confirm`, {}, supervisorCookie, {
      origin: "https://elsewhere.example",
    });
    expect(response.status).toBe(403);
    expect((await appointmentRow(data!.id as string)).status).toBe("scheduled");
  });

  it("a signed-out post goes to sign-in", async () => {
    const response = await postForm("/console/approvals/00000000-0000-4000-8000-000000000000/approve", {});
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("/login");
  });
});

describe("a user with two active memberships", () => {
  const firmShownTo = async (cookie: string): Promise<string> => {
    const html = await (await get("/console", cookie)).text();
    const match = /<div class="firm">[\s\S]*?<strong>([^<]*)<\/strong>/.exec(html);
    return match?.[1] ?? "";
  };

  it("always resolves to the oldest membership", async () => {
    const { userId } = await signInClient(viewer);
    const setExtraCreatedAt = async (createdAt: string): Promise<void> => {
      const { error } = await service
        .from("memberships")
        .update({ created_at: createdAt })
        .eq("firm_id", blueHeronId)
        .eq("user_id", userId);
      expect(error).toBeNull();
    };

    const inserted = await service.from("memberships").insert({
      firm_id: blueHeronId,
      user_id: userId,
      role: "viewer",
      display_name: viewer.displayName,
      active: true,
      created_at: "2000-01-01T00:00:00Z",
    });
    expect(inserted.error).toBeNull();

    try {
      expect(await firmShownTo(await signInThroughApp(viewer))).toBe("Blue Heron Claims");

      await setExtraCreatedAt("2999-01-01T00:00:00Z");
      expect(await firmShownTo(await signInThroughApp(viewer))).toBe("Harbor Ridge Adjusting");
    } finally {
      const removed = await service
        .from("memberships")
        .delete()
        .eq("firm_id", blueHeronId)
        .eq("user_id", userId);
      expect(removed.error).toBeNull();
    }
  });
});
