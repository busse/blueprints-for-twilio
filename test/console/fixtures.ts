// Fixture rows for the console tests, in the shape the database returns.
// Two of the seeded firms, Harbor Ridge Adjusting and Blue Heron Claims,
// with the seed's fictional people, policyholders, and claim numbers, at a
// fixed time: Monday, December 14, 2026, 10:00am in Harbor Ridge's zone.
// Every phone number is in the 555-0100 to 555-0199 range.

import type { MemberRole } from "../../src/domain/roles";
import { zonedInstant } from "../../src/domain/time";
import type { FirmProfile } from "../../src/env";
import type {
  AppointmentRow,
  AuditRow,
  ChannelConversationRow,
  ClaimRow,
  FirmPolicyRow,
  HandoffRow,
  IntelligenceRow,
  MembershipRow,
  PolicyholderRow,
  ProposalRow,
  ReceiptRow,
} from "../../src/console/rows";
import { costReportJson, createFakeClient, type FakeTables } from "./fake-client";

export const NOW = new Date("2026-12-14T15:00:00.000Z");

const HOUR = 3_600_000;

const hoursFromNow = (hours: number): string => new Date(NOW.getTime() + hours * HOUR).toISOString();

/** A deterministic UUID. */
export const uuid = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

const at = (timeZone: string, day: number, time: string): string =>
  zonedInstant({ year: 2026, month: 12, day }, time, timeZone).toISOString();

export type FirmFixture = {
  id: string;
  slug: string;
  name: string;
  timeZone: string;
  users: Record<string, { userId: string; membershipId: string; displayName: string; role: MemberRole }>;
  /** Text that belongs to this firm and must never appear on another firm's page. */
  markers: string[];
};

// ------------------------------------------------------------ Harbor Ridge

const HARBOR_ZONE = "America/New_York";
const harbor = (day: number, time: string) => at(HARBOR_ZONE, day, time);

export const HARBOR: FirmFixture = {
  id: uuid(0x100),
  slug: "harbor-ridge",
  name: "Harbor Ridge Adjusting",
  timeZone: HARBOR_ZONE,
  users: {
    odessa: { userId: uuid(0x1001), membershipId: uuid(0x101), displayName: "Odessa Pembrook", role: "admin" },
    milo: { userId: uuid(0x1002), membershipId: uuid(0x102), displayName: "Milo Fairweather", role: "supervisor" },
    corin: { userId: uuid(0x1003), membershipId: uuid(0x103), displayName: "Corin Ashdown", role: "adjuster" },
    talia: { userId: uuid(0x1004), membershipId: uuid(0x104), displayName: "Talia Brennick", role: "adjuster" },
    emrys: { userId: uuid(0x1005), membershipId: uuid(0x105), displayName: "Emrys Vale", role: "adjuster" },
    wren: { userId: uuid(0x1006), membershipId: uuid(0x106), displayName: "Wren Callowhill", role: "viewer" },
    assistant: {
      userId: uuid(0x1007),
      membershipId: uuid(0x107),
      displayName: "Harbor Ridge scheduling assistant",
      role: "agent",
    },
    basil: { userId: uuid(0x1008), membershipId: uuid(0x108), displayName: "Basil Thornquist", role: "adjuster" },
  },
  markers: [],
};

export const HARBOR_IDS = {
  holders: { p3: uuid(0x113), p4: uuid(0x114), p5: uuid(0x115), p8: uuid(0x118), p9: uuid(0x119), p10: uuid(0x11a) },
  claims: { c3: uuid(0x123), c4: uuid(0x124), c5: uuid(0x125), c8: uuid(0x128), c9: uuid(0x129), c10: uuid(0x12a) },
  appointments: {
    todayConfirmed: uuid(0x131),
    todayScheduled: uuid(0x132),
    todayCancelled: uuid(0x133),
    tomorrowWeekend: uuid(0x134),
    tomorrowEvening: uuid(0x135),
    laterOtherAdjuster: uuid(0x136),
  },
  proposals: {
    weekend: uuid(0x141),
    otherAdjuster: uuid(0x142),
    approvedEvening: uuid(0x143),
    overdueCancel: uuid(0x144),
    inactiveAdjuster: uuid(0x145),
  },
  handoffs: { coverage: uuid(0x151), unknownNumber: uuid(0x152), claimed: uuid(0x153), closed: uuid(0x154) },
  receipts: [uuid(0x161), uuid(0x162), uuid(0x163), uuid(0x164), uuid(0x165)],
  intelligence: uuid(0x171),
};

const HARBOR_UNKNOWN_PHONE = "+12915550142";

// ------------------------------------------------------------ Blue Heron

const HERON_ZONE = "America/Chicago";

export const HERON: FirmFixture = {
  id: uuid(0x200),
  slug: "blue-heron",
  name: "Blue Heron Claims",
  timeZone: HERON_ZONE,
  users: {
    ines: { userId: uuid(0x2001), membershipId: uuid(0x201), displayName: "Ines Marrowby", role: "admin" },
    theo: { userId: uuid(0x2002), membershipId: uuid(0x202), displayName: "Theo Quillane", role: "supervisor" },
    rosalind: { userId: uuid(0x2003), membershipId: uuid(0x203), displayName: "Rosalind Fenwick", role: "adjuster" },
    juno: { userId: uuid(0x2004), membershipId: uuid(0x204), displayName: "Juno Ashcombe", role: "viewer" },
    assistant: {
      userId: uuid(0x2005),
      membershipId: uuid(0x205),
      displayName: "Blue Heron scheduling assistant",
      role: "agent",
    },
  },
  markers: [],
};

const HERON_IDS = {
  holder: uuid(0x211),
  claim: uuid(0x221),
  appointment: uuid(0x231),
  proposal: uuid(0x241),
  handoff: uuid(0x251),
  receipt: uuid(0x261),
  intelligence: uuid(0x271),
};

const HERON_UNKNOWN_PHONE = "+12925550177";
const HERON_SUMMARY = "The caller from the Lakeshore area wanted a Thursday morning visit.";

HARBOR.markers = [
  "Harbor Ridge Adjusting",
  ...Object.values(HARBOR.users).map((user) => user.displayName),
  "Jory Ambleside",
  "Augustin Merriweather",
  "Linnea Corwood",
  "Thaddeus Wolcombe",
  "HR2612003",
  "HR2612005",
  "(291) 555-0142",
  HARBOR_UNKNOWN_PHONE,
  HARBOR_IDS.proposals.weekend,
  HARBOR_IDS.appointments.todayConfirmed,
  HARBOR_IDS.handoffs.coverage,
];

HERON.markers = [
  "Blue Heron Claims",
  ...Object.values(HERON.users).map((user) => user.displayName),
  "Delia Frostwick",
  "BH-26-0101",
  "(292) 555-0177",
  HERON_UNKNOWN_PHONE,
  HERON_SUMMARY,
  HERON_IDS.proposal,
  HERON_IDS.appointment,
  HERON_IDS.handoff,
  "CHb1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1",
];

// ------------------------------------------------------------ rows

const membership = (firm: FirmFixture, key: string, active = true): MembershipRow => {
  const user = firm.users[key]!;
  return { id: user.membershipId, firm_id: firm.id, user_id: user.userId, role: user.role, display_name: user.displayName, active };
};

const policy = (firmId: string): FirmPolicyRow => ({
  firm_id: firmId,
  inspection_deadline_days: 14,
  business_hours_start: "08:00:00",
  business_hours_end: "18:00:00",
  weekends_allowed: false,
  adjuster_change_allowed: false,
  quiet_hours_start: "21:00:00",
  quiet_hours_end: "08:00:00",
  proposal_expiry_minutes: 120,
  expiry_outcome: "decline",
  person_only_topics: ["coverage", "claim_value", "liability", "payment"],
  updated_at: "2026-12-10T14:00:00.000Z",
  reminders_enabled: true,
  reminder_lead_hours: 48,
  reminder_min_lead_hours: 2,
  reminder_max_attempts: 3,
  reminder_retry_minutes: 120,
  reminder_channels: ["voice"],
  adjuster_daily_visits: 6,
});

const user = (firm: FirmFixture, key: string): string => firm.users[key]!.userId;
const member = (firm: FirmFixture, key: string): string => firm.users[key]!.membershipId;

/** Fresh rows for both firms. The fake's functions change them, so each test builds its own. */
export const buildTables = (): FakeTables => {
  const h = HARBOR_IDS;
  const holders: PolicyholderRow[] = [
    { id: h.holders.p3, firm_id: HARBOR.id, full_name: "Augustin Merriweather" },
    { id: h.holders.p4, firm_id: HARBOR.id, full_name: "Linnea Corwood" },
    { id: h.holders.p5, firm_id: HARBOR.id, full_name: "Thaddeus Wolcombe" },
    { id: h.holders.p8, firm_id: HARBOR.id, full_name: "Marisol Pennick" },
    { id: h.holders.p9, firm_id: HARBOR.id, full_name: "Cyrus Lambeth" },
    { id: h.holders.p10, firm_id: HARBOR.id, full_name: "Ottilie Grange" },
    { id: HERON_IDS.holder, firm_id: HERON.id, full_name: "Delia Frostwick" },
  ];
  const claim = (id: string, number: string, holder: string, firmId = HARBOR.id): ClaimRow => ({
    id,
    firm_id: firmId,
    claim_number: number,
    policyholder_id: holder,
    line_of_business: "property",
    filed_at: "2026-12-11T15:00:00.000Z",
  });
  const claims: ClaimRow[] = [
    claim(h.claims.c3, "HR2612003", h.holders.p3),
    claim(h.claims.c4, "HR2612004", h.holders.p4),
    claim(h.claims.c5, "HR2612005", h.holders.p5),
    claim(h.claims.c8, "HR2612008", h.holders.p8),
    claim(h.claims.c9, "HR2612009", h.holders.p9),
    claim(h.claims.c10, "HR2612010", h.holders.p10),
    claim(HERON_IDS.claim, "BH-26-0101", HERON_IDS.holder, HERON.id),
  ];
  const appointment = (
    id: string,
    claimId: string,
    adjuster: string,
    status: AppointmentRow["status"],
    startsAt: string,
    endsAt: string,
    firmId = HARBOR.id,
  ): AppointmentRow => ({
    id,
    firm_id: firmId,
    claim_id: claimId,
    adjuster_id: adjuster,
    kind: "inspection",
    status,
    starts_at: startsAt,
    ends_at: endsAt,
    inspection_deadline: "2026-12-25T15:00:00.000Z",
    contractor_name: null,
  });
  const appointments: AppointmentRow[] = [
    {
      ...appointment(h.appointments.todayConfirmed, h.claims.c3, member(HARBOR, "corin"), "confirmed", harbor(14, "09:00"), harbor(14, "10:00")),
      contractor_name: "Saltmarsh Roofing",
    },
    appointment(h.appointments.todayScheduled, h.claims.c4, member(HARBOR, "talia"), "scheduled", harbor(14, "13:00"), harbor(14, "14:00")),
    appointment(h.appointments.todayCancelled, h.claims.c9, member(HARBOR, "emrys"), "cancelled", harbor(14, "11:00"), harbor(14, "12:00")),
    appointment(h.appointments.tomorrowWeekend, h.claims.c5, member(HARBOR, "corin"), "scheduled", harbor(15, "14:00"), harbor(15, "15:00")),
    appointment(h.appointments.tomorrowEvening, h.claims.c10, member(HARBOR, "corin"), "scheduled", harbor(15, "09:00"), harbor(15, "10:00")),
    appointment(h.appointments.laterOtherAdjuster, h.claims.c8, member(HARBOR, "talia"), "scheduled", harbor(17, "14:00"), harbor(17, "15:00")),
    appointment(HERON_IDS.appointment, HERON_IDS.claim, member(HERON, "rosalind"), "scheduled", at(HERON_ZONE, 14, "13:00"), at(HERON_ZONE, 14, "14:00"), HERON.id),
  ];
  const proposal = (overrides: Partial<ProposalRow> & Pick<ProposalRow, "id" | "appointment_id">): ProposalRow => ({
    firm_id: HARBOR.id,
    change: "move",
    requested_starts_at: null,
    requested_ends_at: null,
    requested_adjuster_id: null,
    rules: ["weekend"],
    evidence: {},
    recommendation: "approve",
    status: "pending",
    expires_at: hoursFromNow(2),
    default_outcome: "decline",
    decided_by: null,
    decided_at: null,
    created_by: user(HARBOR, "assistant"),
    created_at: hoursFromNow(-1),
    original_starts_at: null,
    original_ends_at: null,
    original_adjuster_id: null,
    decided_with: null,
    decided_credential_label: null,
    decided_credential_created_at: null,
    approved_starts_at: null,
    approved_ends_at: null,
    approved_adjuster_id: null,
    ...overrides,
  });
  const proposals: ProposalRow[] = [
    proposal({
      id: h.proposals.weekend,
      appointment_id: h.appointments.tomorrowWeekend,
      requested_starts_at: harbor(19, "09:00"),
      requested_ends_at: harbor(19, "10:00"),
      requested_adjuster_id: member(HARBOR, "corin"),
      rules: ["weekend"],
      evidence: {
        source: "automated assistant",
        channel: "sms",
        request: "Weekdays no longer work. Could the adjuster come Saturday morning?",
        requested_day: "Saturday",
        attachments: { count: 0 },
      },
      expires_at: hoursFromNow(2),
    }),
    proposal({
      id: h.proposals.otherAdjuster,
      appointment_id: h.appointments.laterOtherAdjuster,
      requested_starts_at: harbor(17, "14:00"),
      requested_ends_at: harbor(17, "15:00"),
      requested_adjuster_id: member(HARBOR, "emrys"),
      rules: ["different_adjuster", "out_of_territory"],
      recommendation: "decline",
      evidence: { channel: "sms", request: "Asked whether a different adjuster could take the visit." },
      created_by: user(HARBOR, "talia"),
      expires_at: hoursFromNow(1),
    }),
    proposal({
      id: h.proposals.approvedEvening,
      appointment_id: h.appointments.tomorrowEvening,
      requested_starts_at: harbor(15, "18:30"),
      requested_ends_at: harbor(15, "20:00"),
      requested_adjuster_id: member(HARBOR, "corin"),
      rules: ["outside_business_hours"],
      status: "approved",
      decided_by: user(HARBOR, "milo"),
      decided_at: hoursFromNow(-20),
      created_at: hoursFromNow(-22),
      expires_at: hoursFromNow(-20),
    }),
    proposal({
      id: h.proposals.overdueCancel,
      appointment_id: h.appointments.todayScheduled,
      change: "cancel",
      rules: ["cancellation"],
      recommendation: "decline",
      expires_at: hoursFromNow(-1),
      created_at: hoursFromNow(-3),
    }),
    proposal({
      id: h.proposals.inactiveAdjuster,
      appointment_id: h.appointments.todayConfirmed,
      requested_starts_at: harbor(16, "09:00"),
      requested_ends_at: harbor(16, "10:00"),
      requested_adjuster_id: member(HARBOR, "basil"),
      rules: ["different_adjuster"],
      expires_at: hoursFromNow(3),
    }),
    proposal({
      id: HERON_IDS.proposal,
      firm_id: HERON.id,
      appointment_id: HERON_IDS.appointment,
      requested_starts_at: at(HERON_ZONE, 19, "09:00"),
      requested_ends_at: at(HERON_ZONE, 19, "10:00"),
      requested_adjuster_id: member(HERON, "rosalind"),
      created_by: user(HERON, "assistant"),
    }),
  ];
  const handoff = (overrides: Partial<HandoffRow> & Pick<HandoffRow, "id">): HandoffRow => ({
    firm_id: HARBOR.id,
    policyholder_id: h.holders.p5,
    contact_phone: null,
    appointment_id: null,
    claim_id: h.claims.c5,
    topic: null,
    reason: "asked_for_person",
    summary: "Asked to speak with someone about the visit.",
    channel: "sms",
    status: "open",
    created_at: hoursFromNow(-1),
    claimed_by: null,
    claimed_at: null,
    closed_by: null,
    closed_at: null,
    ...overrides,
  });
  const handoffs: HandoffRow[] = [
    handoff({
      id: h.handoffs.coverage,
      topic: "coverage",
      reason: "person_only_topic",
      summary: "Asked whether the policy covers the whole roof.",
    }),
    handoff({
      id: h.handoffs.unknownNumber,
      policyholder_id: null,
      contact_phone: HARBOR_UNKNOWN_PHONE,
      claim_id: null,
      reason: "unknown_number",
      channel: "voice",
      summary: "A caller whose number is not on file asked for help. The assistant told them a person would follow up.",
      created_at: hoursFromNow(-2),
    }),
    handoff({
      id: h.handoffs.claimed,
      policyholder_id: h.holders.p3,
      claim_id: h.claims.c3,
      status: "claimed",
      claimed_by: user(HARBOR, "corin"),
      claimed_at: hoursFromNow(-0.5),
      created_at: hoursFromNow(-4),
    }),
    handoff({
      id: h.handoffs.closed,
      policyholder_id: h.holders.p4,
      claim_id: h.claims.c4,
      reason: "unclear",
      status: "closed",
      claimed_by: user(HARBOR, "milo"),
      claimed_at: hoursFromNow(-26),
      closed_by: user(HARBOR, "milo"),
      closed_at: hoursFromNow(-25),
      created_at: hoursFromNow(-27),
    }),
    handoff({
      id: HERON_IDS.handoff,
      firm_id: HERON.id,
      policyholder_id: null,
      contact_phone: HERON_UNKNOWN_PHONE,
      claim_id: null,
      reason: "unknown_number",
    }),
  ];
  const receipt = (overrides: Partial<ReceiptRow> & Pick<ReceiptRow, "id">): ReceiptRow => ({
    firm_id: HARBOR.id,
    appointment_id: null,
    claim_id: null,
    channel: "sms",
    model_name: "claude-haiku-5-5",
    input_tokens: 2140,
    output_tokens: 96,
    tool_calls: 0,
    latency_ms: 1180,
    voice_seconds: 0,
    model_calls: null,
    classifier_ms: null,
    model_ms: null,
    tool_ms: null,
    first_token_ms: null,
    outcome: "no_action",
    estimated_cost_micro_usd: 16_900,
    cost_partial: false,
    created_at: hoursFromNow(-24),
    ...overrides,
  });
  const receipts: ReceiptRow[] = [
    receipt({ id: h.receipts[0]!, appointment_id: h.appointments.todayConfirmed, claim_id: h.claims.c3, created_at: hoursFromNow(-25) }),
    receipt({
      id: h.receipts[1]!,
      appointment_id: h.appointments.todayConfirmed,
      claim_id: h.claims.c3,
      outcome: "confirmed",
      tool_calls: 1,
      model_calls: 2,
      model_ms: 1320,
      tool_ms: 85,
      classifier_ms: 410,
      created_at: hoursFromNow(-24.9),
    }),
    receipt({
      id: h.receipts[2]!,
      appointment_id: h.appointments.todayScheduled,
      claim_id: h.claims.c4,
      outcome: "rescheduled",
      tool_calls: 2,
      cost_partial: true,
      created_at: hoursFromNow(-48),
    }),
    receipt({
      id: h.receipts[3]!,
      claim_id: h.claims.c5,
      channel: "voice",
      outcome: "handed_to_person",
      voice_seconds: 161,
      tool_calls: 1,
      estimated_cost_micro_usd: 160_000,
      created_at: hoursFromNow(-30),
    }),
    receipt({
      id: h.receipts[4]!,
      appointment_id: h.appointments.tomorrowWeekend,
      claim_id: null,
      outcome: "proposal_created",
      tool_calls: 1,
      created_at: hoursFromNow(-1),
    }),
    receipt({ id: HERON_IDS.receipt, firm_id: HERON.id, claim_id: HERON_IDS.claim, outcome: "confirmed" }),
  ];
  const audit: AuditRow[] = [
    {
      id: 1,
      firm_id: HARBOR.id,
      actor_id: user(HARBOR, "assistant"),
      action: "appointment.confirmed",
      entity_type: "appointment",
      entity_id: h.appointments.todayConfirmed,
      detail: { from: "scheduled", to: "confirmed" },
      created_at: hoursFromNow(-24.9),
    },
    {
      id: 2,
      firm_id: HARBOR.id,
      actor_id: user(HARBOR, "assistant"),
      action: "appointment.rescheduled",
      entity_type: "appointment",
      entity_id: h.appointments.todayScheduled,
      detail: { policy: "within_policy" },
      created_at: hoursFromNow(-48),
    },
    {
      id: 3,
      firm_id: HERON.id,
      actor_id: user(HERON, "assistant"),
      action: "appointment.confirmed",
      entity_type: "appointment",
      entity_id: HERON_IDS.appointment,
      detail: {},
      created_at: hoursFromNow(-2),
    },
  ];
  const records: ChannelConversationRow[] = [
    {
      firm_id: HARBOR.id,
      conversation_id: "CHa0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
      channel: "sms",
      policyholder_id: h.holders.p3,
      first_seen_at: hoursFromNow(-25),
      last_seen_at: hoursFromNow(-24.9),
    },
    {
      firm_id: HERON.id,
      conversation_id: "CHb1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1",
      channel: "sms",
      policyholder_id: HERON_IDS.holder,
      first_seen_at: hoursFromNow(-5),
      last_seen_at: hoursFromNow(-5),
    },
  ];
  const intelligence: IntelligenceRow[] = [
    {
      id: h.intelligence,
      firm_id: HARBOR.id,
      conversation_id: "CHa0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
      operator_name: "Task completed",
      sentiment_label: "positive",
      sentiment_score: 0.62,
      summary: "The policyholder confirmed the morning visit.",
      received_at: hoursFromNow(-24),
    },
    {
      id: HERON_IDS.intelligence,
      firm_id: HERON.id,
      conversation_id: "CHb1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1",
      operator_name: "Task completed",
      sentiment_label: "neutral",
      sentiment_score: null,
      summary: HERON_SUMMARY,
      received_at: hoursFromNow(-4),
    },
  ];
  return {
    memberships: [
      ...["odessa", "milo", "corin", "talia", "emrys", "wren", "assistant"].map((key) => membership(HARBOR, key)),
      membership(HARBOR, "basil", false),
      ...["ines", "theo", "rosalind", "juno", "assistant"].map((key) => membership(HERON, key)),
    ],
    policyholders: holders,
    claims,
    appointments,
    proposals,
    handoffs,
    receipts,
    audit_log: audit,
    channel_conversations: records,
    intelligence_events: intelligence,
    firm_policies: [policy(HARBOR.id), policy(HERON.id)],
  };
};

export const profileOf = (firm: FirmFixture, key: string): FirmProfile => {
  const user = firm.users[key]!;
  return {
    userId: user.userId,
    email: `${key}@${firm.slug}.example`,
    firm: { id: firm.id, slug: firm.slug, name: firm.name, timeZone: firm.timeZone },
    membership: { id: user.membershipId, role: user.role, displayName: user.displayName },
  };
};

export const COST_REPORT = costReportJson({
  conversations: 4,
  receipts: 5,
  totalCostMicroUsd: 228_500,
  partialReceipts: 1,
  byOutcome: {
    confirmed: { receipts: 1, cost_micro_usd: 16_900 },
    rescheduled: { receipts: 1, cost_micro_usd: 16_900 },
    proposal_created: { receipts: 1, cost_micro_usd: 16_900 },
    handed_to_person: { receipts: 1, cost_micro_usd: 160_000 },
    no_action: { receipts: 1, cost_micro_usd: 17_800 },
  },
  savingConversations: 2,
  savingCostMicroUsd: 51_600,
  savingPartialReceipts: 1,
  savedInspections: 2,
  costPerConversationMicroUsd: 57_125,
  costPerSavedInspectionMicroUsd: 25_800,
  fullyLoadedCostPerSavedInspectionMicroUsd: 114_250,
});

/** Two summaries measured after their conversations ended: 3,026 and 1,842 characters at $0.005 per 1,000. */
export const OPERATOR_COST = {
  events: 2,
  measured_events: 2,
  unmeasured_events: 0,
  unpriced_events: 0,
  measured_conversations: 2,
  characters: 4_868,
  cost_micro_usd: 24_340,
};

/**
 * Fixture rows with session sign-off turned on for both firms, the setting
 * only the service operator can change. Tests of the session-only path use
 * these. With buildTables() alone, the firms use passkey sign-off.
 */
export const sessionTables = (): FakeTables => ({
  ...buildTables(),
  approval_settings: [HARBOR.id, HERON.id].map((firmId) => ({
    firm_id: firmId,
    session_signoff_allowed: true,
    updated_at: NOW.toISOString(),
  })),
});

/** A fake client signed in as one member of one firm, over fresh fixture rows. */
export const fakeFor = (
  firm: FirmFixture,
  key: string,
  tables: FakeTables = buildTables(),
  extra: { verifierKey?: string; signedInSecondsAgo?: number; functions?: Parameters<typeof createFakeClient>[0]["functions"] } = {},
) => {
  const profile = profileOf(firm, key);
  const fake = createFakeClient({
    tables,
    scope: { firmId: firm.id, userId: profile.userId, role: profile.membership.role },
    now: NOW,
    costReport: COST_REPORT,
    operatorCost: OPERATOR_COST,
    ...extra,
  });
  return { ...fake, profile };
};
