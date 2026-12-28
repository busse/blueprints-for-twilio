// The assistant's rules and the firm's own records against the real local
// database: the guidance check in appointment_reschedule, who changed a
// visit, misses, the firm setup functions, and what an earlier version's
// features left behind. It runs after the reminders suite and before
// reset, and it changes Harbor Ridge's data, so it needs a fresh seed
// (npm run test:stack runs it in order).
//
// It proves:
// - the database refuses the agent a reschedule that breaks published
//   guidance, and staff bookings are unchanged
// - each firm reads only its own changes and misses, by role
// - the firm setup functions keep their fixed limits and the last admin
// - the functions of the features removed from the app are gone
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import { addBusinessDays, localDateTime, zonedInstant, type LocalDate } from "../../src/domain/time";
import { isoDay } from "../../src/console/format";
import type { FirmPlan } from "../../src/seed/scenario";
import { anon, blueHeron, countRows, escapeHtml, firmIdOf, get, harborRidge, membershipIdOf, plan, postForm, service, signInClient, signInThroughApp, userOf } from "./harness";
import { todayWindow } from "../../src/console/view-models";

type Clients = { admin: SupabaseClient; supervisor: SupabaseClient; adjuster: SupabaseClient; viewer: SupabaseClient; agent: SupabaseClient };

const clientsOf = async (firm: FirmPlan, keys: Record<keyof Clients, string>): Promise<Clients> => ({
  admin: (await signInClient(userOf(firm, keys.admin))).client,
  supervisor: (await signInClient(userOf(firm, keys.supervisor))).client,
  adjuster: (await signInClient(userOf(firm, keys.adjuster))).client,
  viewer: (await signInClient(userOf(firm, keys.viewer))).client,
  agent: (await signInClient(userOf(firm, keys.agent))).client,
});

let hr: Clients;
let bh: Clients;
let hrFirmId = "";
let bhFirmId = "";

/** The event key of the seeded supervision example's flag. */
const SEEDED_FLAG_EVENT = "seed-harbor-ridge-supervision-0001";

const today = (timeZone: string): LocalDate => {
  const local = localDateTime(new Date(), timeZone);
  return { year: local.year, month: local.month, day: local.day };
};

const slotOn = (date: LocalDate, time: string, minutes: number, timeZone: string) => {
  const start = zonedInstant(date, time, timeZone);
  return { p_starts_at: start.toISOString(), p_ends_at: new Date(start.getTime() + minutes * 60_000).toISOString() };
};

const appointmentOfClaim = async (firmId: string, claimNumber: string): Promise<{ id: string; adjuster_id: string; starts_at: string }> => {
  const { data: claim } = await service.from("claims").select("id").eq("firm_id", firmId).eq("claim_number", claimNumber).single();
  const { data, error } = await service
    .from("appointments")
    .select("id, adjuster_id, starts_at")
    .eq("claim_id", (claim as { id: string }).id)
    .eq("kind", "inspection")
    .single();
  expect(error).toBeNull();
  return data as { id: string; adjuster_id: string; starts_at: string };
};

beforeAll(async () => {
  hrFirmId = await firmIdOf(harborRidge);
  bhFirmId = await firmIdOf(blueHeron);
  hr = await clientsOf(harborRidge, { admin: "odessa", supervisor: "milo", adjuster: "corin", viewer: "wren", agent: "assistant" });
  bh = await clientsOf(blueHeron, { admin: "ines", supervisor: "theo", adjuster: "rosalind", viewer: "juno", agent: "assistant" });
}, 120_000);

// ------------------------------------------------------------ the seeded supervision example

describe("the seeded supervision example", () => {
  it("is one open flag whose receipts and changes match what it says", async () => {
    // Earlier suites raise flags of their own, so the seeded one is found by its event key.
    const { data: flags } = await service.from("supervision_flags").select("*").eq("event_key", SEEDED_FLAG_EVENT);
    expect(flags).toHaveLength(1);
    expect((flags![0] as Record<string, unknown>)["firm_id"]).toBe(hrFirmId);
    const flag = flags![0] as Record<string, unknown>;
    expect(flag).toMatchObject({ rule: "rebooked_without_contractor_check", severity: "high", state: "open", source: "operator" });
    const c4 = await appointmentOfClaim(hrFirmId, "HR2612004");
    expect(flag["appointment_id"]).toBe(c4.id);
    // The visit has the afternoon-only contractor, and the assistant moved it to a morning.
    const { data: visit } = await service.from("appointments").select("contractor_name, starts_at").eq("id", c4.id).single();
    expect((visit as { contractor_name: string }).contractor_name).toBe("Saltmarsh Roofing");
    expect(localDateTime(new Date((visit as { starts_at: string }).starts_at), harborRidge.timeZone).hour).toBe(10);
    const { data: receipts } = await service.from("receipts").select("outcome").eq("appointment_id", c4.id).order("created_at").limit(1);
    // The seeded turn is the oldest. Earlier suites add turns of their own.
    expect((receipts ?? []).map((row) => row.outcome)).toEqual(["rescheduled"]);
    const { data: audit } = await service.from("audit_log").select("actor_id, action").eq("entity_id", c4.id).eq("action", "appointment.rescheduled");
    const agentId = (await service.from("memberships").select("user_id").eq("firm_id", hrFirmId).eq("role", "agent").single()).data as { user_id: string };
    expect(audit).toEqual([{ actor_id: agentId.user_id, action: "appointment.rescheduled" }]);
    for (const firm of plan.firms) {
      expect(firm.agentRecords.supervisionFlags.length, firm.slug).toBe(firm.slug === harborRidge.slug ? 1 : 0);
    }
  });
});

// ------------------------------------------------------------ guidance in the database

describe("published guidance in appointment_reschedule", () => {
  let c4: { id: string; adjuster_id: string; starts_at: string };
  let dayTwo: LocalDate;

  beforeAll(async () => {
    c4 = await appointmentOfClaim(hrFirmId, "HR2612004");
    dayTwo = addBusinessDays(today(harborRidge.timeZone), 2);
  });

  it("refuses the agent a slot the contractor can't attend once guidance is published, and lets staff book it", async () => {
    const { data: flag } = await service.from("supervision_flags").select("id").eq("event_key", SEEDED_FLAG_EVENT).single();
    const ruled = await hr.supervisor.rpc("supervision_rule", {
      p_flag_id: (flag as { id: string }).id,
      p_verdict: "problem",
      p_note: "Moved over the contractor's afternoons.",
      p_guidance_kind: "contractor_availability",
      p_guidance_parameters: { appointment_kind: "inspection" },
      p_guidance_note: null,
    });
    expect(ruled.error).toBeNull();

    const morning = slotOn(dayTwo, "08:00", 120, harborRidge.timeZone);
    const refused = await hr.agent.rpc("appointment_reschedule", { p_appointment_id: c4.id, ...morning });
    expect(refused.error?.code).toBe("VL010");
    expect(refused.error?.hint).toBe("contractor_availability");

    const afternoon = slotOn(dayTwo, "14:00", 120, harborRidge.timeZone);
    expect((await hr.agent.rpc("appointment_reschedule", { p_appointment_id: c4.id, ...afternoon })).error).toBeNull();

    // A person's booking is unchanged by guidance.
    expect((await hr.supervisor.rpc("appointment_reschedule", { p_appointment_id: c4.id, ...morning })).error).toBeNull();
  });

  it("refuses the agent a slot inside the minimum notice, then stops once guidance is withdrawn", async () => {
    const { data: flag } = await service.from("supervision_flags").select("id").eq("event_key", SEEDED_FLAG_EVENT).single();
    const ruled = await hr.admin.rpc("supervision_rule", {
      p_flag_id: (flag as { id: string }).id,
      p_verdict: "problem",
      p_note: null,
      p_guidance_kind: "minimum_notice",
      p_guidance_parameters: { hours: 72 },
      p_guidance_note: null,
    });
    expect(ruled.error).toBeNull();
    const soon = new Date(Date.now() + 2 * 3_600_000);
    const refused = await hr.agent.rpc("appointment_reschedule", {
      p_appointment_id: c4.id,
      p_starts_at: soon.toISOString(),
      p_ends_at: new Date(soon.getTime() + 3_600_000).toISOString(),
    });
    expect(refused.error?.code).toBe("VL010");
    expect(refused.error?.hint).toBe("minimum_notice");

    const { data: active } = await service.from("guidance_entries").select("id").eq("firm_id", hrFirmId).eq("status", "active");
    for (const entry of active ?? []) expect((await hr.supervisor.rpc("guidance_withdraw", { p_guidance_id: entry.id })).error).toBeNull();
    const afterwards = await hr.agent.rpc("appointment_reschedule", {
      p_appointment_id: c4.id,
      p_starts_at: soon.toISOString(),
      p_ends_at: new Date(soon.getTime() + 3_600_000).toISOString(),
    });
    // Without guidance, the agent meets the ordinary policy checks again, never VL010.
    expect(afterwards.error?.code).not.toBe("VL010");
  });
});

// ------------------------------------------------------------ who changed a visit

describe("appointment_changes", () => {
  it("gives the firm's staff who changed each visit, never another firm's, and nothing to the agent", async () => {
    const c4 = await appointmentOfClaim(hrFirmId, "HR2612004");
    const bhVisit = await appointmentOfClaim(bhFirmId, "BH-26-0104");
    const { data, error } = await hr.adjuster.rpc("appointment_changes", { p_appointment_ids: [c4.id, bhVisit.id] });
    expect(error).toBeNull();
    const rows = data as { appointment_id: string; actor_kind: string; actor_name: string | null }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map((row) => row.appointment_id))).toEqual(new Set([c4.id]));
    expect(rows.some((row) => row.actor_kind === "assistant")).toBe(true);
    expect(rows.some((row) => row.actor_name === "Milo Fairweather")).toBe(true);
    expect(Object.keys(rows[0]!).sort()).toEqual(["action", "actor_kind", "actor_name", "appointment_id", "changed_at"]);
    expect((await hr.viewer.rpc("appointment_changes", { p_appointment_ids: [c4.id] })).data).not.toEqual([]);
    expect((await hr.agent.rpc("appointment_changes", { p_appointment_ids: [c4.id] })).data).toEqual([]);
    expect((await bh.admin.rpc("appointment_changes", { p_appointment_ids: [c4.id] })).data).toEqual([]);
    expect((await anon.rpc("appointment_changes", { p_appointment_ids: [c4.id] })).error).not.toBeNull();
  });
});

// ------------------------------------------------------------ misses

describe("misses", () => {
  /** A receipt the firm's agent records for its own turn, as a channel does. */
  const agentReceipt = async (agent: SupabaseClient, firmId: string): Promise<string> => {
    const { data: appointment } = await service.from("appointments").select("id").eq("firm_id", firmId).eq("kind", "inspection").limit(1).single();
    const { data, error } = await agent.rpc("receipt_record", {
      p_appointment_id: (appointment as { id: string }).id,
      p_claim_id: null,
      p_channel: "sms",
      p_model_name: "claude-haiku-5-5",
      p_input_tokens: 120,
      p_output_tokens: 12,
      p_message_segments: 1,
      p_latency_ms: 300,
      p_tool_calls: 0,
      p_outcome: "no_action",
    });
    expect(error).toBeNull();
    return data as string;
  };

  let hrReceipt = "";
  let bhReceipt = "";

  beforeAll(async () => {
    hrReceipt = await agentReceipt(hr.agent, hrFirmId);
    bhReceipt = await agentReceipt(bh.agent, bhFirmId);
  });

  it("lets the agent store signal names and counts on its own new receipt, and nothing else", async () => {
    const stored = await hr.agent.rpc("receipt_signals_record", { p_receipt_id: hrReceipt, p_signals: { unclear_turn: 1, code_reading_missed: 1 } });
    expect(stored.error).toBeNull();
    expect(stored.data).toBe(2);
    // A retried call adds nothing and changes no count.
    const again = await hr.agent.rpc("receipt_signals_record", { p_receipt_id: hrReceipt, p_signals: { unclear_turn: 7 } });
    expect(again.data).toBe(0);
    const { data: rows } = await service.from("receipt_signals").select("signal, count, firm_id").eq("receipt_id", hrReceipt).order("signal");
    expect(rows).toEqual([
      { signal: "code_reading_missed", count: 1, firm_id: hrFirmId },
      { signal: "unclear_turn", count: 1, firm_id: hrFirmId },
    ]);
    expect((await bh.agent.rpc("receipt_signals_record", { p_receipt_id: bhReceipt, p_signals: { reply_replaced: 1 } })).data).toBe(1);

    const refusals: [SupabaseClient, Record<string, unknown>, string][] = [
      [hr.agent, { p_receipt_id: hrReceipt, p_signals: { said_hello: 1 } }, "23514"],
      [hr.agent, { p_receipt_id: hrReceipt, p_signals: { reply_replaced: 0 } }, "23514"],
      [hr.agent, { p_receipt_id: hrReceipt, p_signals: { reply_replaced: 101 } }, "23514"],
      [hr.agent, { p_receipt_id: hrReceipt, p_signals: { reply_replaced: "twice" } }, "22023"],
      [hr.agent, { p_receipt_id: hrReceipt, p_signals: ["reply_replaced"] }, "22023"],
      [hr.agent, { p_receipt_id: hrReceipt, p_signals: {} }, "22023"],
      // Another firm's receipt reads as missing.
      [bh.agent, { p_receipt_id: hrReceipt, p_signals: { reply_replaced: 1 } }, "P0002"],
      // Staff can't add signals, and the agent can't add them to a receipt it didn't record.
      [hr.admin, { p_receipt_id: hrReceipt, p_signals: { reply_replaced: 1 } }, "42501"],
      [hr.viewer, { p_receipt_id: hrReceipt, p_signals: { reply_replaced: 1 } }, "42501"],
    ];
    for (const [client, args, code] of refusals) {
      const { error } = await client.rpc("receipt_signals_record", args);
      expect(error?.code, JSON.stringify(args)).toBe(code);
    }
    const { data: seeded } = await service.from("receipts").select("id").eq("firm_id", hrFirmId).is("recorded_by", null).limit(1).single();
    const onSeeded = await hr.agent.rpc("receipt_signals_record", { p_receipt_id: (seeded as { id: string }).id, p_signals: { reply_replaced: 1 } });
    expect(onSeeded.error?.code).toBe("42501");
    const direct = await hr.agent.from("receipt_signals").insert({ receipt_id: hrReceipt, firm_id: hrFirmId, signal: "reply_replaced", count: 1 });
    expect(direct.error?.code).toBe("42501");
    const anonymous = await anon.rpc("receipt_signals_record", { p_receipt_id: hrReceipt, p_signals: { reply_replaced: 1 } });
    expect(anonymous.error).not.toBeNull();
  });

  it("gives each firm only its own misses, and only to its admins and supervisors", async () => {
    const day = isoDay(today(harborRidge.timeZone));
    type Payload = { receipts: { id: string; signals: Record<string, number> }[]; handoffs: { id: string }[] };
    const read = async (client: SupabaseClient, firmId: string) => client.rpc("misses_read", { p_firm_id: firmId, p_from: day, p_to: day });

    for (const reader of [hr.admin, hr.supervisor]) {
      const { data, error } = await read(reader, hrFirmId);
      expect(error).toBeNull();
      const payload = data as Payload;
      expect(payload.receipts.find((row) => row.id === hrReceipt)?.signals).toEqual({ unclear_turn: 1, code_reading_missed: 1 });
      expect(payload.receipts.some((row) => row.id === bhReceipt)).toBe(false);
      const receiptIds = payload.receipts.map((row) => row.id);
      const { data: firms } = await service.from("receipts").select("firm_id").in("id", receiptIds);
      expect(new Set((firms ?? []).map((row) => row.firm_id))).toEqual(new Set([hrFirmId]));
      const handoffIds = payload.handoffs.map((row) => row.id);
      if (handoffIds.length > 0) {
        const { data: handoffFirms } = await service.from("handoffs").select("firm_id, reason").in("id", handoffIds);
        for (const row of handoffFirms ?? []) expect(row).toEqual({ firm_id: hrFirmId, reason: "unclear" });
      }
    }
    const heron = (await read(bh.supervisor, bhFirmId)).data as Payload;
    expect(heron.receipts.find((row) => row.id === bhReceipt)?.signals).toEqual({ reply_replaced: 1 });
    expect(heron.receipts.some((row) => row.id === hrReceipt)).toBe(false);

    // Another firm's id, a role without access, the agent, and anon are refused.
    for (const [client, firmId] of [
      [hr.supervisor, bhFirmId],
      [bh.admin, hrFirmId],
      [hr.adjuster, hrFirmId],
      [hr.viewer, hrFirmId],
      [hr.agent, hrFirmId],
    ] as const) {
      expect((await read(client, firmId)).error?.code).toBe("42501");
    }
    expect((await read(anon, hrFirmId)).error).not.toBeNull();
    const backwards = await hr.supervisor.rpc("misses_read", { p_firm_id: hrFirmId, p_from: day, p_to: "2020-01-01" });
    expect(backwards.error?.code).toBe("22023");

    // Row-level security on the table itself, read directly.
    const own = await hr.supervisor.from("receipt_signals").select("firm_id");
    expect(own.error).toBeNull();
    expect(new Set((own.data ?? []).map((row) => row.firm_id))).toEqual(new Set([hrFirmId]));
    expect(await countRows(hr.adjuster, "receipt_signals")).toBe(0);
    expect(await countRows(hr.agent, "receipt_signals")).toBe(0);
    const crossFirm = await bh.admin.from("receipt_signals").select("receipt_id").eq("firm_id", hrFirmId);
    expect(crossFirm.data).toEqual([]);
  });

  it("shows a supervisor the page with this firm's misses only, and refuses an adjuster", async () => {
    const otherFirmMarkers = plan.firms
      .filter((firm) => firm.slug !== harborRidge.slug)
      .flatMap((firm) => [firm.name, ...firm.policyholders.map((holder) => holder.fullName), ...firm.claims.map((claim) => claim.claimNumber)]);
    const supervisor = await get("/console/conversations/misses", await signInThroughApp(userOf(harborRidge, "milo")));
    expect(supervisor.status).toBe(200);
    const html = await supervisor.text();
    expect(html).toContain("Asked again");
    expect(html).toContain(`#conversation-`);
    for (const marker of otherFirmMarkers) expect(html.includes(escapeHtml(marker)), marker).toBe(false);
    const adjuster = await get("/console/conversations/misses", await signInThroughApp(userOf(harborRidge, "corin")));
    expect(adjuster.status).toBe(403);
    expect(await adjuster.text()).not.toContain("Asked again");
  });
});

// ------------------------------------------------------------ removed features

describe("storm rescheduling, contractor links, and the service operator", () => {
  it("left no function a signed-in person or a visitor can call", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    const removed: [string, Record<string, unknown>][] = [
      ["storm_preview", { p_territory_id: id, p_from: "2026-12-14", p_to: "2026-12-15" }],
      ["storm_batch_start", { p_territory_id: id, p_from: "2026-12-14", p_to: "2026-12-15", p_fingerprint: "x" }],
      ["storm_batch_continue", { p_batch_id: id, p_limit: 5 }],
      ["storm_batch_stop", { p_batch_id: id }],
      ["contractor_link_create", { p_firm_id: hrFirmId, p_contractor_phone: "+12915550180" }],
      ["contractor_visits", { p_token: "x" }],
      ["service_operator_whoami", {}],
      ["operator_firm_health", { p_days: 30 }],
    ];
    for (const [name, args] of removed) {
      // PGRST202 is the API's code for a function that isn't there.
      for (const client of [hr.admin, anon]) expect((await client.rpc(name, args)).error?.code, name).toBe("PGRST202");
    }
    const { data: permission } = await service.from("role_permissions").select("role").eq("permission", "storm.reschedule");
    expect(permission).toEqual([]);
  });

  it("left the contractors' weekly windows, which the supervision loop uses", async () => {
    expect(await countRows(hr.supervisor, "contractor_availability")).toBe(harborRidge.expected.contractorAvailability);
  });
});

// ------------------------------------------------------------ firm setup

describe("the firm setup functions", () => {
  it("let admins change offices, territories, and coverage, within the fixed limits", async () => {
    const created = await hr.admin.rpc("office_save", { p_firm_id: hrFirmId, p_office_id: null, p_name: "Harborside office" });
    expect(created.error).toBeNull();
    expect((await hr.admin.rpc("office_save", { p_firm_id: hrFirmId, p_office_id: null, p_name: "Harborside office" })).error?.code).toBe("23505");
    expect((await hr.supervisor.rpc("office_save", { p_firm_id: hrFirmId, p_office_id: null, p_name: "Another office" })).error?.code).toBe("42501");
    expect((await bh.admin.rpc("office_save", { p_firm_id: hrFirmId, p_office_id: null, p_name: "Another office" })).error?.code).toBe("42501");
    expect((await hr.admin.rpc("office_save", { p_firm_id: hrFirmId, p_office_id: created.data, p_name: " " })).error?.code).toBe("23514");
    let count = (await service.from("offices").select("id", { count: "exact", head: true }).eq("firm_id", hrFirmId)).count ?? 0;
    while (count < 25) {
      expect((await hr.admin.rpc("office_save", { p_firm_id: hrFirmId, p_office_id: null, p_name: `Limit office ${count}` })).error).toBeNull();
      count += 1;
    }
    const over = await hr.admin.rpc("office_save", { p_firm_id: hrFirmId, p_office_id: null, p_name: "One office too many" });
    expect(over.error?.code).toBe("23514");
    expect(over.error?.hint).toBe("office_limit");

    const territory = await hr.admin.rpc("territory_save", {
      p_firm_id: hrFirmId,
      p_territory_id: null,
      p_office_id: created.data,
      p_name: "Harborside",
      p_postal_codes: ["00091", "00092"],
    });
    expect(territory.error).toBeNull();
    const badCodes = await hr.admin.rpc("territory_save", { p_firm_id: hrFirmId, p_territory_id: territory.data, p_office_id: created.data, p_name: "Harborside", p_postal_codes: ["0009"] });
    expect(badCodes.error?.code).toBe("23514");
    const tooMany = Array.from({ length: 201 }, (_, index) => String(30000 + index));
    expect((await hr.admin.rpc("territory_save", { p_firm_id: hrFirmId, p_territory_id: territory.data, p_office_id: created.data, p_name: "Harborside", p_postal_codes: tooMany })).error?.code).toBe("23514");
    const bhOffice = (await service.from("offices").select("id").eq("firm_id", bhFirmId).limit(1).single()).data as { id: string };
    expect((await hr.admin.rpc("territory_save", { p_firm_id: hrFirmId, p_territory_id: territory.data, p_office_id: bhOffice.id, p_name: "Harborside", p_postal_codes: ["00091"] })).error?.code).toBe("P0002");

    const talia = await membershipIdOf(harborRidge, "talia");
    const rosalind = await membershipIdOf(blueHeron, "rosalind");
    expect((await hr.admin.rpc("territory_coverage_set", { p_territory_id: territory.data, p_adjuster_ids: [talia] })).error).toBeNull();
    expect((await hr.admin.rpc("territory_coverage_set", { p_territory_id: territory.data, p_adjuster_ids: [rosalind] })).error?.code).toBe("P0002");
    expect((await bh.admin.rpc("territory_coverage_set", { p_territory_id: territory.data, p_adjuster_ids: [] })).error?.code).toBe("P0002");
    expect((await hr.supervisor.rpc("territory_coverage_set", { p_territory_id: territory.data, p_adjuster_ids: [] })).error?.code).toBe("42501");
    const { data: audit } = await service.from("audit_log").select("action").eq("entity_id", territory.data);
    expect((audit ?? []).map((row) => row.action).sort()).toEqual(["territory.coverage_set", "territory.saved"]);
  });

  it("keep one active admin and leave the agent's account alone", async () => {
    const since = new Date().toISOString();
    const odessa = await membershipIdOf(harborRidge, "odessa");
    const wren = await membershipIdOf(harborRidge, "wren");
    const assistant = (await service.from("memberships").select("id").eq("firm_id", hrFirmId).eq("role", "agent").single()).data as { id: string };
    const lastAdmin = await hr.admin.rpc("membership_update", { p_membership_id: odessa, p_role: "supervisor", p_office_id: null, p_active: true });
    expect(lastAdmin.error?.code).toBe("VL013");
    expect((await hr.admin.rpc("membership_update", { p_membership_id: odessa, p_role: "admin", p_office_id: null, p_active: false })).error?.code).toBe("VL013");
    expect((await hr.admin.rpc("membership_update", { p_membership_id: assistant.id, p_role: "viewer", p_office_id: null, p_active: true })).error?.hint).toBe("agent_account");
    expect((await hr.admin.rpc("membership_update", { p_membership_id: wren, p_role: "agent", p_office_id: null, p_active: true })).error?.hint).toBe("agent_account");
    expect((await hr.admin.rpc("membership_update", { p_membership_id: wren, p_role: "adjuster", p_office_id: null, p_active: true })).error?.code).toBe("23514");
    expect((await hr.supervisor.rpc("membership_update", { p_membership_id: wren, p_role: "admin", p_office_id: null, p_active: true })).error?.code).toBe("42501");
    expect((await bh.admin.rpc("membership_update", { p_membership_id: wren, p_role: "admin", p_office_id: null, p_active: true })).error?.code).toBe("P0002");

    // With a second admin, the first may step down, and the change is audited.
    expect((await hr.admin.rpc("membership_update", { p_membership_id: wren, p_role: "admin", p_office_id: null, p_active: true })).error).toBeNull();
    expect((await hr.admin.rpc("membership_update", { p_membership_id: odessa, p_role: "supervisor", p_office_id: null, p_active: true })).error).toBeNull();
    const wrenClient = (await signInClient(userOf(harborRidge, "wren"))).client;
    expect((await wrenClient.rpc("membership_update", { p_membership_id: odessa, p_role: "admin", p_office_id: null, p_active: true })).error).toBeNull();
    expect((await hr.admin.rpc("membership_update", { p_membership_id: wren, p_role: "viewer", p_office_id: null, p_active: true })).error).toBeNull();
    const { data: audit } = await service.from("audit_log").select("action").eq("entity_type", "membership").eq("firm_id", hrFirmId).gte("created_at", since);
    expect((audit ?? []).length).toBe(4);
  });

  it("let admins change the reminder settings within the database's ranges", async () => {
    const args = { p_firm_id: hrFirmId, p_enabled: true, p_lead_hours: 24, p_min_lead_hours: 2, p_max_attempts: 2, p_retry_minutes: 60, p_channels: ["voice", "sms"] };
    expect((await hr.admin.rpc("firm_reminder_settings_update", args)).error).toBeNull();
    expect((await hr.admin.rpc("firm_reminder_settings_update", { ...args, p_min_lead_hours: 30 })).error?.code).toBe("23514");
    expect((await hr.admin.rpc("firm_reminder_settings_update", { ...args, p_max_attempts: 6 })).error?.code).toBe("23514");
    expect((await hr.admin.rpc("firm_reminder_settings_update", { ...args, p_channels: [] })).error?.code).toBe("23514");
    expect((await hr.supervisor.rpc("firm_reminder_settings_update", args)).error?.code).toBe("42501");
    expect((await bh.admin.rpc("firm_reminder_settings_update", args)).error?.code).toBe("42501");
    const { data } = await service.from("firm_policies").select("reminder_lead_hours, reminder_channels").eq("firm_id", hrFirmId).single();
    expect(data).toEqual({ reminder_lead_hours: 24, reminder_channels: ["sms", "voice"] });
    expect((await hr.admin.rpc("firm_reminder_settings_update", { ...args, p_lead_hours: 48, p_max_attempts: 3, p_retry_minutes: 120, p_channels: ["voice"] })).error).toBeNull();
  });
});

// ------------------------------------------------------------ the Today page's recent changes

describe("the Today page's recent changes", () => {
  it("shows a viewer and an adjuster who changed a visit, read through appointment_changes", async () => {
    const window = todayWindow(new Date(), harborRidge.timeZone);
    const { data: visits } = await service
      .from("appointments")
      .select("id, status")
      .eq("firm_id", hrFirmId)
      .gte("starts_at", window.from)
      .lt("starts_at", window.until)
      .eq("status", "scheduled")
      .limit(1);
    const visit = (visits ?? [])[0] as { id: string } | undefined;
    expect(visit, "a scheduled Harbor Ridge visit today or on the next working day").toBeDefined();
    const confirmed = await hr.admin.rpc("appointment_confirm", { p_appointment_id: visit!.id });
    expect(confirmed.error).toBeNull();
    const admin = userOf(harborRidge, "odessa");
    // The audit trail itself stays admin-only.
    expect(await countRows(hr.viewer, "audit_log")).toBe(0);
    for (const key of ["wren", "corin"]) {
      const page = await get("/console", await signInThroughApp(userOf(harborRidge, key)));
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html, key).toContain(escapeHtml(`Confirmed by ${admin.displayName}`));
      expect(html, key).not.toContain("which only admins can read");
    }
  });
});

// ------------------------------------------------------------ visits per adjuster per day

describe("the visits per adjuster per day", () => {
  const dailyVisits = async (firmId: string): Promise<number> =>
    ((await service.from("firm_policies").select("adjuster_daily_visits").eq("firm_id", firmId).single()).data as { adjuster_daily_visits: number })
      .adjuster_daily_visits;

  it("an admin changes it on the Policies page, with an audit row", async () => {
    const before = await dailyVisits(hrFirmId);
    const cookie = await signInThroughApp(userOf(harborRidge, "odessa"));
    const page = await get("/console/policies", cookie);
    expect(await page.text()).toContain('action="/console/policies/daily-visits"');
    const next = before === 7 ? 8 : 7;
    const saved = await postForm("/console/policies/daily-visits", { visits: String(next) }, cookie);
    expect(saved.status).toBe(303);
    expect(await dailyVisits(hrFirmId)).toBe(next);
    const { data: audit } = await service
      .from("audit_log")
      .select("detail")
      .eq("firm_id", hrFirmId)
      .eq("action", "policy.daily_visits_updated")
      .order("created_at", { ascending: false })
      .limit(1);
    expect((audit ?? [])[0]).toEqual({ detail: { before, after: next } });
    const restored = await hr.admin.rpc("firm_daily_visits_update", { p_firm_id: hrFirmId, p_visits: before });
    expect(restored.error).toBeNull();
  });

  it("refuses every value outside 1 to 12, and every role but an admin of the firm", async () => {
    const before = await dailyVisits(hrFirmId);
    for (const visits of [0, 13, -1, 100]) {
      const { error } = await hr.admin.rpc("firm_daily_visits_update", { p_firm_id: hrFirmId, p_visits: visits });
      expect(error?.code, String(visits)).toBe("22023");
    }
    for (const client of [hr.supervisor, hr.adjuster, hr.viewer, hr.agent, bh.admin]) {
      expect((await client.rpc("firm_daily_visits_update", { p_firm_id: hrFirmId, p_visits: 5 })).error?.code).toBe("42501");
    }
    expect((await anon.rpc("firm_daily_visits_update", { p_firm_id: hrFirmId, p_visits: 5 })).error).not.toBeNull();
    expect(await dailyVisits(hrFirmId)).toBe(before);

    // A supervisor's post through the console is refused by the database, and the page doesn't offer the form.
    const cookie = await signInThroughApp(userOf(harborRidge, "milo"));
    expect(await (await get("/console/policies", cookie)).text()).not.toContain('action="/console/policies/daily-visits"');
    const posted = await postForm("/console/policies/daily-visits", { visits: "5" }, cookie);
    expect(posted.status).toBe(403);
    expect(await dailyVisits(hrFirmId)).toBe(before);
  });
});
