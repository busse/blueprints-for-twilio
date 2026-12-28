// The seed plan. It is the single source of truth for the seed engine
// (src/seed/runner.ts) and for the exact counts the stack suites assert.
// It is pure and deterministic: no I/O and no clock. Times are offsets
// that the engine resolves against seed time in each firm's time zone, so
// the data never goes stale and slots land on the intended local days and
// hours.
//
// Everything here is synthetic. Firm and person names are fictional, every
// email address uses the reserved .example top-level domain, which cannot
// deliver mail, and every phone number is in the 555-0100 to 555-0199
// range reserved for fiction.
//
// Nothing points at a real place. Each firm's numbers use an area code of
// the N9X form (291 to 294, one per firm), which the North American
// Numbering Plan holds back from assignment for future expansion. Postal
// codes keep the five-digit format the database requires, and each starts
// with 000 and then the firm's number (00011 for the first firm's first
// code, 00041 for the fourth firm's). The lowest ZIP Code in use is 00501,
// so no code here belongs to a real neighborhood.

import type { AppointmentKind, AppointmentStatus } from "../domain/appointments";
import type { FirmKind, LineOfBusiness } from "../domain/firms";
import type { HandoffReason, HandoffStatus } from "../domain/handoffs";
import type { SignalCounts } from "../domain/misses";
import type { PolicyRule, ProposalDecision, RequestTopic } from "../domain/policy";
import type { ProposalStatus } from "../domain/proposals";
import type { MemberRole } from "../domain/roles";
import {
  addBusinessDays,
  localDateTime,
  nextWeekday,
  zonedInstant,
  type LocalDate,
} from "../domain/time";

// ------------------------------------------------------------ plan types

export type SeedUser = {
  key: string;
  displayName: string;
  role: MemberRole;
  active: boolean;
  /** Required for adjusters, who belong to one office. */
  officeKey?: string;
  email: string;
  password: string;
};

export type SeedOffice = { key: string; name: string };

export type SeedTerritory = {
  name: string;
  officeKey: string;
  postalCodes: string[];
  adjusterKeys: string[];
};

export type SeedPolicy = {
  inspectionDeadlineDays: number;
  businessHoursStart: string;
  businessHoursEnd: string;
  weekendsAllowed: boolean;
  adjusterChangeAllowed: boolean;
  quietHoursStart: string;
  quietHoursEnd: string;
  proposalExpiryMinutes: number;
};

export type SeedPolicyholder = {
  key: string;
  fullName: string;
  phone: string;
  postalCode: string;
  messagingConsent: boolean;
  consentSource: "claim_intake" | "sms_reply" | "phone_call";
  preferredLanguage: string | null;
};

/**
 * Consent to automated contact on one channel, recorded by a supervisor
 * with contact_consent_record, and optionally an opt-out recorded after it
 * with contact_opt_out_record.
 */
export type SeedContact = {
  policyholderKey: string;
  channel: "voice" | "sms";
  source: "claim_intake" | "phone_call" | "sms_reply";
  optedOut?: boolean;
};

export type SeedClaim = {
  key: string;
  claimNumber: string;
  policyholderKey: string;
  lineOfBusiness: LineOfBusiness;
  /** Whole days before seed time. The loss is on or before the filing. */
  lossDaysAgo: number;
  filedDaysAgo: number;
  adjusterKey: string;
};

/**
 * A slot in the firm's time zone. `day` counts weekdays from the seed
 * date (negative is in the past), or names the first Saturday after it.
 */
export type SlotSpec = { day: number | "saturday"; at: string; minutes: number };

export type SeedDecision = { by: string; decision: ProposalDecision };

export type SeedStep =
  | { action: "confirm"; by: string }
  | { action: "complete"; by: string }
  | { action: "cancel"; by: string }
  | { action: "reschedule"; by: string; slot: SlotSpec; adjusterKey?: string }
  | {
      action: "propose";
      by: string;
      change: "move";
      slot: SlotSpec;
      adjusterKey?: string;
      recommendation: ProposalDecision;
      /** The rules the database is expected to report for this request. */
      expectedRules: PolicyRule[];
      request: string;
      decision?: SeedDecision;
    }
  | {
      action: "propose";
      by: string;
      change: "cancel";
      recommendation: ProposalDecision;
      expectedRules: PolicyRule[];
      request: string;
      decision?: SeedDecision;
    };

export type SeedAppointment = {
  claimKey: string;
  kind: AppointmentKind;
  slot: SlotSpec;
  bookedBy: string;
  /** Defaults to the claim's assigned adjuster. */
  adjusterKey?: string;
  contractor?: { name: string; phone: string };
  steps: SeedStep[];
};

/**
 * A receipt the service role records through receipt_write, which prices
 * it. Every figure is synthetic, chosen to look like a real turn. A null
 * usage figure is one the channel didn't measure, so the receipt's cost is
 * marked partial.
 */
export type SeedReceipt = {
  /** Index into the firm's appointments, or null for a claim-only exchange. */
  appointmentIndex: number | null;
  claimKey: string;
  channel: "sms" | "voice";
  modelName: string;
  inputTokens: number;
  outputTokens: number;
  /** Outbound SMS segments. */
  messageSegments: number;
  inboundSegments: number | null;
  voiceSeconds: number;
  orchestratorCharacters: number | null;
  memoryGenerationCharacters: number | null;
  memoryRecalls: number | null;
  /** Input tokens read from or written to the prompt cache, part of inputTokens. Null when not measured. */
  cacheReadInputTokens: number | null;
  cacheWriteInputTokens: number | null;
  /** Seconds of real-time transcription: the call's length on a call, 0 on a text message. */
  transcriptionSeconds: number;
  /** Always null: no channel can measure Conversation Intelligence operator characters per receipt. */
  intelligenceOperatorCharacters: null;
  latencyMs: number;
  toolCalls: number;
  /** Timing, as a channel records it. Null where the channel doesn't measure it. */
  modelCalls: number;
  classifierMs: number | null;
  modelMs: number | null;
  toolMs: number | null;
  firstTokenMs: number | null;
  outcome: "confirmed" | "rescheduled" | "proposal_created" | "handed_to_person" | "no_action";
};

/**
 * Signals for one seeded receipt, by its index in the firm's receipts. The
 * seed adds a signal only when the receipt has no row for it yet.
 */
export type SeedReceiptSignals = { receiptIndex: number; signals: SignalCounts };

/**
 * The same few misses in every firm, on its own receipts: the first text
 * turn that did nothing asked again, the first confirmation by text went
 * to the model where the code reads a plain yes, the first proposal by
 * text had its reply replaced, and the first call either passed its turn
 * time limit (when it handed off) or asked again.
 */
export const receiptSignalsOf = (receipts: readonly SeedReceipt[]): SeedReceiptSignals[] => {
  const firstIndex = (match: (receipt: SeedReceipt) => boolean): number => receipts.findIndex(match);
  const voice = firstIndex((receipt) => receipt.channel === "voice");
  const chosen: SeedReceiptSignals[] = [
    { receiptIndex: firstIndex((receipt) => receipt.channel === "sms" && receipt.outcome === "no_action"), signals: { unclear_turn: 1 } },
    { receiptIndex: firstIndex((receipt) => receipt.channel === "sms" && receipt.outcome === "confirmed"), signals: { code_reading_missed: 1 } },
    { receiptIndex: firstIndex((receipt) => receipt.channel === "sms" && receipt.outcome === "proposal_created"), signals: { reply_replaced: 1 } },
    {
      receiptIndex: voice,
      signals: receipts[voice]?.outcome === "handed_to_person" ? { turn_too_slow: 1, unclear_turn: 2 } : { unclear_turn: 1 },
    },
  ];
  return chosen.filter((seeded) => seeded.receiptIndex >= 0);
};

export type FirmExpectations = {
  offices: number;
  memberships: number;
  territories: number;
  territoryAdjusters: number;
  policyholders: number;
  claims: number;
  appointments: number;
  appointmentsByStatus: Record<AppointmentStatus, number>;
  proposals: number;
  proposalsByStatus: Record<ProposalStatus, number>;
  receipts: number;
  /** Rows in receipt_signals, one per seeded receipt and signal name. */
  receiptSignals: number;
  firmPolicies: number;
  handoffs: number;
  handoffsByStatus: Record<HandoffStatus, number>;
  conversationStates: number;
  inboundEvents: number;
  channelConversations: number;
  intelligenceEvents: number;
  /** Weekly contractor availability rows, written by the service role. */
  contractorAvailability: number;
  /** One row per policyholder and channel with a consent or an opt-out. */
  contactConsents: number;
  /** Supervision flags the agent records, open and waiting for a ruling. */
  supervisionFlags: number;
  /** One row per audited call, plus one more for each approved proposal. */
  auditRows: number;
};

/**
 * A handoff the firm's agent records, optionally claimed and then closed by
 * a person. Claims are named by key, and the appointment is the claim's
 * first one in the plan.
 */
export type SeedHandoff = {
  claimKey: string;
  topic: RequestTopic | null;
  reason: HandoffReason;
  summary: string;
  channel: "sms" | "voice";
  claimedBy?: string;
  closedBy?: string;
};

/**
 * A handoff for a number that isn't a policyholder's, recorded with
 * handoff_record_unmatched. The number is fictional and belongs to no
 * policyholder in the firm.
 */
export type SeedUnmatchedHandoff = { phone: string; channel: "sms" | "voice"; summary: string };

/** A Twilio conversation the firm's channel handled, with a fictional id. */
export type SeedChannelConversation = {
  conversationId: string;
  channel: "sms" | "voice";
  policyholderKey: string;
};

/** A Conversation Intelligence result for one of the firm's conversations. */
export type SeedIntelligenceEvent = {
  conversationId: string;
  eventKey: string;
  operatorName: string;
  sentimentLabel: "positive" | "negative" | "neutral" | "mixed" | null;
  sentimentScore: number | null;
  summary: string | null;
};

/**
 * A supervision flag the firm's agent records from an operator result,
 * through supervision_flag_record, for one of the firm's seeded
 * conversations. The seeded receipts and changes for that policyholder
 * show what the flag says happened.
 */
export type SeedSupervisionFlag = {
  conversationId: string;
  eventKey: string;
  rule: "rebooked_without_contractor_check";
  operatorName: string;
  operatorResult: Record<string, string | boolean>;
  severity: "low" | "medium" | "high";
};

/**
 * The one coherent supervision example: a policyholder whose inspection
 * has a contractor, which the assistant moved to a time the contractor
 * can't attend. The firm's agent records one conversation for them by
 * text and one flag on it.
 */
export type SeedSupervisionExample = { policyholderKey: string };

/** Conversation state the agent carries for one policyholder. */
export type SeedConversationState = { policyholderKey: string; turns: number; unclearTurnsInRow: number };

/** What the firm's agent records under its own session, after the lifecycle. */
export type SeedAgentRecords = {
  handoffs: SeedHandoff[];
  unmatchedHandoffs: SeedUnmatchedHandoff[];
  channelConversations: SeedChannelConversation[];
  intelligenceEvents: SeedIntelligenceEvent[];
  conversationStates: SeedConversationState[];
  /** Ids of inbound events the agent claimed and completed. */
  inboundEvents: string[];
  supervisionFlags: SeedSupervisionFlag[];
};

/**
 * A contractor's weekly windows in the firm's time zone, keyed by the
 * contractor's number on the firm's appointments. Weekday 1 is Monday.
 */
export type SeedContractorAvailability = {
  contractorPhone: string;
  windows: { weekday: number; startsAt: string; endsAt: string }[];
};

/** The same window on each of the given weekdays. */
const weekly = (weekdays: readonly number[], startsAt: string, endsAt: string): SeedContractorAvailability["windows"] =>
  weekdays.map((weekday) => ({ weekday, startsAt, endsAt }));

export type FirmPlan = {
  slug: string;
  name: string;
  kind: FirmKind;
  timeZone: string;
  offices: SeedOffice[];
  users: SeedUser[];
  territories: SeedTerritory[];
  policy: SeedPolicy;
  policyholders: SeedPolicyholder[];
  claims: SeedClaim[];
  appointments: SeedAppointment[];
  receipts: SeedReceipt[];
  /** Signal names and counts stored beside some of the receipts, so the Misses page has something to show. */
  receiptSignals: SeedReceiptSignals[];
  /** When the contractors on the firm's appointments can attend. */
  contractorAvailability: SeedContractorAvailability[];
  agentRecords: SeedAgentRecords;
  /** Consent and opt-outs for outbound reminders. */
  contacts: SeedContact[];
  /** The firm's seeded supervision flag, when it has one. */
  supervisionExample?: SeedSupervisionExample;
  expected: FirmExpectations;
};

export type ScenarioPlan = { firms: FirmPlan[] };

// ------------------------------------------------------------ credentials

/** Seed credentials follow one rule so the stack suites can derive them. */
export const seedEmail = (firmSlug: string, userKey: string): string =>
  `${userKey}@${firmSlug}.example`;

export const seedPassword = (firmSlug: string, userKey: string): string =>
  `seed-${firmSlug}-${userKey}`;

// ------------------------------------------------------------ resolving times

const DAY_MS = 86_400_000;

/** The firm-local calendar date of the seed. */
export const seedLocalDate = (seedInstant: Date, timeZone: string): LocalDate => {
  const local = localDateTime(seedInstant, timeZone);
  return { year: local.year, month: local.month, day: local.day };
};

/** Resolves a slot against seed time, as ISO start and end times. */
export const resolveSlot = (
  slot: SlotSpec,
  seedInstant: Date,
  timeZone: string,
): { startsAt: string; endsAt: string } => {
  const today = seedLocalDate(seedInstant, timeZone);
  const date = slot.day === "saturday" ? nextWeekday(today, 6) : addBusinessDays(today, slot.day);
  const start = zonedInstant(date, slot.at, timeZone);
  return {
    startsAt: start.toISOString(),
    endsAt: new Date(start.getTime() + slot.minutes * 60_000).toISOString(),
  };
};

export const resolveFiledAt = (claim: SeedClaim, seedInstant: Date): string =>
  new Date(seedInstant.getTime() - claim.filedDaysAgo * DAY_MS).toISOString();

/** The loss date as a `YYYY-MM-DD` value in the firm's time zone. */
export const resolveLossDate = (claim: SeedClaim, seedInstant: Date, timeZone: string): string => {
  const local = seedLocalDate(new Date(seedInstant.getTime() - claim.lossDaysAgo * DAY_MS), timeZone);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${local.year}-${pad(local.month)}-${pad(local.day)}`;
};

// ------------------------------------------------------------ helpers for specs

const slot = (day: SlotSpec["day"], at: string, minutes = 120): SlotSpec => ({ day, at, minutes });

/**
 * How long after seed time a seeded pending proposal's deadline falls. The
 * firm's own expiry (two hours in Harbor Ridge) would empty the Approvals
 * page a few hours after a reset, so the seed moves each pending proposal's
 * deadline a day or more out, and never past the time it asks for. Proposals filed after the seed take the
 * firm's own expiry.
 */
export const SEEDED_PROPOSAL_DEADLINE_HOURS = 26;

/** The model the seeded receipts name, the agent's default. */
const SEED_MODEL = "claude-haiku-5-5";

type TurnFigures = {
  inputTokens: number;
  outputTokens: number;
  messageSegments: number;
  /** Characters in and out, for Conversation Orchestrator ingestion. */
  characters: number;
  /** Null leaves Conversation Memory generation unmeasured, as the SMS channel does. */
  memoryCharacters: number | null;
  latencyMs: number;
  toolCalls: number;
};

/** The fixed part of the prompt that the model reads from its cache on a seeded text message turn. */
const SEED_CACHED_PROMPT_TOKENS = 1_500;

/**
 * A text message turn: one inbound segment, no recall, no voice. A turn
 * long enough to include the cached prompt reads it from the cache. The
 * timing splits the latency between the classifier and the model.
 */
const smsTurn = (
  appointmentIndex: number | null,
  claimKey: string,
  outcome: SeedReceipt["outcome"],
  figures: TurnFigures,
): SeedReceipt => ({
  appointmentIndex,
  claimKey,
  channel: "sms",
  modelName: SEED_MODEL,
  inputTokens: figures.inputTokens,
  outputTokens: figures.outputTokens,
  messageSegments: figures.messageSegments,
  inboundSegments: 1,
  voiceSeconds: 0,
  orchestratorCharacters: figures.characters,
  memoryGenerationCharacters: figures.memoryCharacters,
  memoryRecalls: 0,
  cacheReadInputTokens: figures.inputTokens >= 2 * SEED_CACHED_PROMPT_TOKENS ? SEED_CACHED_PROMPT_TOKENS : 0,
  cacheWriteInputTokens: 0,
  transcriptionSeconds: 0,
  intelligenceOperatorCharacters: null,
  latencyMs: figures.latencyMs,
  toolCalls: figures.toolCalls,
  modelCalls: figures.toolCalls + 2,
  classifierMs: 320,
  modelMs: figures.latencyMs,
  toolMs: figures.toolCalls * 45,
  firstTokenMs: null,
  outcome,
});

/**
 * A phone call: no SMS segments, one recall at the start of the call, and
 * transcription for the length of the call. The voice channel doesn't
 * total the prompt cache or the classifier over a call, so those are null.
 */
const voiceCall = (
  appointmentIndex: number | null,
  claimKey: string,
  outcome: SeedReceipt["outcome"],
  figures: Omit<TurnFigures, "messageSegments"> & { voiceSeconds: number },
): SeedReceipt => ({
  appointmentIndex,
  claimKey,
  channel: "voice",
  modelName: SEED_MODEL,
  inputTokens: figures.inputTokens,
  outputTokens: figures.outputTokens,
  messageSegments: 0,
  inboundSegments: 0,
  voiceSeconds: figures.voiceSeconds,
  orchestratorCharacters: figures.characters,
  memoryGenerationCharacters: figures.memoryCharacters,
  memoryRecalls: 1,
  cacheReadInputTokens: null,
  cacheWriteInputTokens: null,
  transcriptionSeconds: figures.voiceSeconds,
  intelligenceOperatorCharacters: null,
  latencyMs: figures.latencyMs,
  toolCalls: figures.toolCalls,
  modelCalls: figures.toolCalls + 3,
  classifierMs: null,
  modelMs: null,
  toolMs: null,
  firstTokenMs: 840,
  outcome,
});

/** A fictional phone number. The suffix must be 00 to 99. */
const phone = (areaCode: string, suffix: number): string =>
  `+1${areaCode}55501${String(suffix).padStart(2, "0")}`;

type UserSpec = Omit<SeedUser, "email" | "password">;

/** The key of each firm's demonstration persona, in policyholders and claims. */
export const DEMONSTRATION_KEY = "demo";

/**
 * Each firm's demonstration persona has a plain fictional name, because a
 * reminder call asks for the policyholder by name and says it aloud. What
 * makes a policyholder the persona is its seed key (DEMONSTRATION_KEY),
 * which is never spoken. The seed prints the persona for each firm, and the
 * demo page names it.
 *
 * Until December 2026 the names started with "Demo caller", and that label
 * was spoken on a real reminder call. The migration
 * 20261218090001_plain_demonstration_persona_names.sql renames the old rows
 * in an existing database, and .local-overrides.json may still use an old
 * name for one release (scripts/local-overrides.ts).
 */
export const FORMER_DEMONSTRATION_NAMES: Readonly<Record<string, string>> = {
  "Demo caller Avery Lindqvist": "Avery Lindqvist",
  "Demo caller Robin Castellane": "Robin Castellane",
  "Demo caller Morgan Ashbury": "Morgan Ashbury",
  "Demo caller Jordan Pellwright": "Jordan Pellwright",
};

type FirmSpec = Omit<FirmPlan, "users" | "expected" | "agentRecords" | "contacts" | "receiptSignals"> & { users: UserSpec[] };

// ------------------------------------------------------------ firm specs

const HARBOR_RIDGE: FirmSpec = {
  slug: "harbor-ridge",
  name: "Harbor Ridge Adjusting",
  kind: "adjusting_firm",
  timeZone: "America/New_York",
  offices: [
    { key: "bayfront", name: "Bayfront office" },
    { key: "eastside", name: "Eastside office" },
  ],
  users: [
    { key: "odessa", displayName: "Odessa Pembrook", role: "admin", active: true },
    { key: "milo", displayName: "Milo Fairweather", role: "supervisor", active: true },
    { key: "corin", displayName: "Corin Ashdown", role: "adjuster", active: true, officeKey: "bayfront" },
    { key: "talia", displayName: "Talia Brennick", role: "adjuster", active: true, officeKey: "bayfront" },
    { key: "emrys", displayName: "Emrys Vale", role: "adjuster", active: true, officeKey: "eastside" },
    { key: "wren", displayName: "Wren Callowhill", role: "viewer", active: true },
    { key: "assistant", displayName: "Harbor Ridge scheduling assistant", role: "agent", active: true },
    { key: "basil", displayName: "Basil Thornquist", role: "adjuster", active: false, officeKey: "eastside" },
  ],
  territories: [
    { name: "Bayfront", officeKey: "bayfront", postalCodes: ["00011", "00012", "00013"], adjusterKeys: ["corin", "talia"] },
    { name: "Eastside", officeKey: "eastside", postalCodes: ["00014", "00015", "00016"], adjusterKeys: ["emrys"] },
    { name: "Inland", officeKey: "eastside", postalCodes: ["00017", "00018"], adjusterKeys: ["emrys"] },
  ],
  policy: {
    inspectionDeadlineDays: 14,
    businessHoursStart: "08:00",
    businessHoursEnd: "18:00",
    weekendsAllowed: false,
    adjusterChangeAllowed: false,
    quietHoursStart: "21:00",
    quietHoursEnd: "08:00",
    proposalExpiryMinutes: 120,
  },
  policyholders: [
    { key: "p1", fullName: "Jory Ambleside", phone: phone("291", 0), postalCode: "00011", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: "en" },
    { key: "p2", fullName: "Saffron Kettlewell", phone: phone("291", 1), postalCode: "00012", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: null },
    { key: "p3", fullName: "Augustin Merriweather", phone: phone("291", 2), postalCode: "00013", messagingConsent: true, consentSource: "sms_reply", preferredLanguage: "en" },
    { key: "p4", fullName: "Linnea Corwood", phone: phone("291", 3), postalCode: "00011", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: "es" },
    { key: "p5", fullName: "Thaddeus Wolcombe", phone: phone("291", 4), postalCode: "00012", messagingConsent: true, consentSource: "phone_call", preferredLanguage: null },
    { key: "p6", fullName: "Pernilla Oakes", phone: phone("291", 5), postalCode: "00014", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: "en" },
    { key: "p7", fullName: "Ezra Halloway", phone: phone("291", 6), postalCode: "00015", messagingConsent: false, consentSource: "claim_intake", preferredLanguage: null },
    { key: "p8", fullName: "Marisol Pennick", phone: phone("291", 7), postalCode: "00013", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: "es" },
    { key: "p9", fullName: "Cyrus Lambeth", phone: phone("291", 8), postalCode: "00017", messagingConsent: true, consentSource: "sms_reply", preferredLanguage: null },
    { key: "p10", fullName: "Ottilie Grange", phone: phone("291", 9), postalCode: "00011", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: "en" },
    { key: DEMONSTRATION_KEY, fullName: "Avery Lindqvist", phone: phone("291", 10), postalCode: "00011", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: "en" },
  ],
  claims: [
    { key: "c1", claimNumber: "HR2612001", policyholderKey: "p1", lineOfBusiness: "property", lossDaysAgo: 14, filedDaysAgo: 12, adjusterKey: "corin" },
    { key: "c2", claimNumber: "HR2612002", policyholderKey: "p2", lineOfBusiness: "property", lossDaysAgo: 11, filedDaysAgo: 10, adjusterKey: "talia" },
    { key: "c3", claimNumber: "HR2612003", policyholderKey: "p3", lineOfBusiness: "property", lossDaysAgo: 4, filedDaysAgo: 3, adjusterKey: "corin" },
    { key: "c4", claimNumber: "HR2612004", policyholderKey: "p4", lineOfBusiness: "property", lossDaysAgo: 3, filedDaysAgo: 2, adjusterKey: "talia" },
    { key: "c5", claimNumber: "HR2612005", policyholderKey: "p5", lineOfBusiness: "property", lossDaysAgo: 3, filedDaysAgo: 3, adjusterKey: "corin" },
    { key: "c6", claimNumber: "HR2612006", policyholderKey: "p6", lineOfBusiness: "property", lossDaysAgo: 5, filedDaysAgo: 4, adjusterKey: "emrys" },
    { key: "c7", claimNumber: "HR2612007", policyholderKey: "p7", lineOfBusiness: "auto", lossDaysAgo: 2, filedDaysAgo: 2, adjusterKey: "emrys" },
    { key: "c8", claimNumber: "HR2612008", policyholderKey: "p8", lineOfBusiness: "property", lossDaysAgo: 2, filedDaysAgo: 1, adjusterKey: "talia" },
    { key: "c9", claimNumber: "HR2612009", policyholderKey: "p9", lineOfBusiness: "auto", lossDaysAgo: 1, filedDaysAgo: 1, adjusterKey: "emrys" },
    { key: "c10", claimNumber: "HR2612010", policyholderKey: "p10", lineOfBusiness: "property", lossDaysAgo: 3, filedDaysAgo: 2, adjusterKey: "corin" },
    { key: DEMONSTRATION_KEY, claimNumber: "HR2612011", policyholderKey: DEMONSTRATION_KEY, lineOfBusiness: "property", lossDaysAgo: 2, filedDaysAgo: 1, adjusterKey: "talia" },
  ],
  appointments: [
    { claimKey: "c1", kind: "inspection", slot: slot(-3, "10:00"), bookedBy: "milo", steps: [{ action: "complete", by: "corin" }] },
    { claimKey: "c2", kind: "inspection", slot: slot(-2, "13:00"), bookedBy: "talia", steps: [{ action: "confirm", by: "talia" }, { action: "complete", by: "talia" }] },
    {
      claimKey: "c3",
      kind: "inspection",
      slot: slot(1, "09:00"),
      bookedBy: "milo",
      contractor: { name: "Saltmarsh Roofing", phone: phone("291", 80) },
      steps: [{ action: "confirm", by: "assistant" }],
    },
    // The supervision example: Saltmarsh Roofing works afternoons only, and the assistant moved this visit to a morning.
    {
      claimKey: "c4",
      kind: "inspection",
      slot: slot(1, "13:00"),
      bookedBy: "talia",
      contractor: { name: "Saltmarsh Roofing", phone: phone("291", 80) },
      steps: [{ action: "reschedule", by: "assistant", slot: slot(2, "10:00") }],
    },
    {
      claimKey: "c5",
      kind: "inspection",
      slot: slot(2, "14:00"),
      bookedBy: "corin",
      steps: [
        {
          action: "propose",
          by: "assistant",
          change: "move",
          slot: slot("saturday", "09:00"),
          recommendation: "approve",
          expectedRules: ["weekend"],
          request: "Weekdays no longer work. Could the adjuster come Saturday morning?",
        },
      ],
    },
    { claimKey: "c6", kind: "inspection", slot: slot(2, "10:00"), bookedBy: "emrys", steps: [{ action: "confirm", by: "emrys" }] },
    { claimKey: "c7", kind: "inspection", slot: slot(3, "10:00"), bookedBy: "emrys", steps: [{ action: "cancel", by: "milo" }] },
    {
      claimKey: "c8",
      kind: "inspection",
      slot: slot(3, "14:00"),
      bookedBy: "talia",
      steps: [
        {
          action: "propose",
          by: "talia",
          change: "move",
          slot: slot(3, "14:00"),
          adjusterKey: "emrys",
          recommendation: "decline",
          expectedRules: ["different_adjuster", "out_of_territory"],
          request: "Asked whether a different adjuster could take the visit.",
        },
      ],
    },
    { claimKey: "c9", kind: "inspection", slot: slot(1, "11:00", 60), bookedBy: "emrys", steps: [{ action: "confirm", by: "emrys" }] },
    {
      claimKey: "c10",
      kind: "inspection",
      slot: slot(4, "09:00"),
      bookedBy: "corin",
      steps: [
        {
          action: "propose",
          by: "assistant",
          change: "move",
          slot: slot(4, "18:30", 90),
          recommendation: "approve",
          expectedRules: ["outside_business_hours"],
          request: "Works until six. Could the visit be in the evening the same day?",
          decision: { by: "milo", decision: "approve" },
        },
      ],
    },
    { claimKey: "c3", kind: "policy_review", slot: slot(5, "15:00", 60), bookedBy: "milo", steps: [] },
    // The demonstration persona's inspection: future, no proposal, and an adjuster with open times all week.
    // It has a roofing contractor whose afternoons are its only open time, so the supervision loop can be shown live.
    {
      claimKey: DEMONSTRATION_KEY,
      kind: "inspection",
      slot: slot(3, "10:00"),
      bookedBy: "milo",
      contractor: { name: "Saltmarsh Roofing", phone: phone("291", 80) },
      steps: [],
    },
  ],
  receipts: [
    smsTurn(2, "c3", "no_action", { inputTokens: 2140, outputTokens: 96, messageSegments: 1, characters: 214, memoryCharacters: 640, latencyMs: 1180, toolCalls: 0 }),
    smsTurn(2, "c3", "confirmed", { inputTokens: 2480, outputTokens: 118, messageSegments: 1, characters: 151, memoryCharacters: 520, latencyMs: 1320, toolCalls: 1 }),
    smsTurn(3, "c4", "rescheduled", { inputTokens: 4310, outputTokens: 212, messageSegments: 2, characters: 296, memoryCharacters: 910, latencyMs: 1610, toolCalls: 2 }),
    smsTurn(4, "c5", "proposal_created", { inputTokens: 3920, outputTokens: 240, messageSegments: 2, characters: 338, memoryCharacters: null, latencyMs: 1480, toolCalls: 1 }),
    voiceCall(null, "c5", "handed_to_person", { inputTokens: 5400, outputTokens: 610, voiceSeconds: 161, characters: 1870, memoryCharacters: 2240, latencyMs: 580, toolCalls: 1 }),
    smsTurn(9, "c10", "proposal_created", { inputTokens: 3770, outputTokens: 226, messageSegments: 2, characters: 352, memoryCharacters: null, latencyMs: 1440, toolCalls: 1 }),
  ],
  contractorAvailability: [{ contractorPhone: phone("291", 80), windows: weekly([1, 2, 3, 4, 5], "13:00", "17:00") }],
  supervisionExample: { policyholderKey: "p4" },
};

const BLUE_HERON: FirmSpec = {
  slug: "blue-heron",
  name: "Blue Heron Claims",
  kind: "adjusting_firm",
  timeZone: "America/Chicago",
  offices: [{ key: "lakeshore", name: "Lakeshore office" }],
  users: [
    { key: "ines", displayName: "Ines Marrowby", role: "admin", active: true },
    { key: "theo", displayName: "Theo Quillane", role: "supervisor", active: true },
    { key: "rosalind", displayName: "Rosalind Fenwick", role: "adjuster", active: true, officeKey: "lakeshore" },
    { key: "oskar", displayName: "Oskar Tamsin", role: "adjuster", active: true, officeKey: "lakeshore" },
    { key: "juno", displayName: "Juno Ashcombe", role: "viewer", active: true },
    { key: "assistant", displayName: "Blue Heron scheduling assistant", role: "agent", active: true },
    { key: "percy", displayName: "Percy Lindqvale", role: "viewer", active: false },
  ],
  territories: [
    { name: "North shore", officeKey: "lakeshore", postalCodes: ["00021", "00022", "00023"], adjusterKeys: ["rosalind"] },
    { name: "Lakeview", officeKey: "lakeshore", postalCodes: ["00024", "00025", "00026"], adjusterKeys: ["oskar"] },
    { name: "Riverside", officeKey: "lakeshore", postalCodes: ["00027", "00028"], adjusterKeys: ["rosalind", "oskar"] },
  ],
  policy: {
    inspectionDeadlineDays: 10,
    businessHoursStart: "07:30",
    businessHoursEnd: "17:00",
    weekendsAllowed: true,
    adjusterChangeAllowed: false,
    quietHoursStart: "20:00",
    quietHoursEnd: "08:00",
    proposalExpiryMinutes: 60,
  },
  policyholders: [
    { key: "p1", fullName: "Delia Frostwick", phone: phone("292", 20), postalCode: "00021", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: "en" },
    { key: "p2", fullName: "Rowan Achterberg", phone: phone("292", 21), postalCode: "00025", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: null },
    { key: "p3", fullName: "Henrietta Vos", phone: phone("292", 22), postalCode: "00022", messagingConsent: true, consentSource: "sms_reply", preferredLanguage: "en" },
    { key: "p4", fullName: "Anselm Kirkby", phone: phone("292", 23), postalCode: "00027", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: null },
    { key: "p5", fullName: "Philippa Strand", phone: phone("292", 24), postalCode: "00023", messagingConsent: true, consentSource: "phone_call", preferredLanguage: "en" },
    { key: "p6", fullName: "Matthias Oduya", phone: phone("292", 25), postalCode: "00026", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: null },
    { key: "p7", fullName: "Clementine Royce", phone: phone("292", 26), postalCode: "00021", messagingConsent: false, consentSource: "sms_reply", preferredLanguage: "en" },
    { key: "p8", fullName: "Valentin Moreau", phone: phone("292", 27), postalCode: "00024", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: "es" },
    { key: "p9", fullName: "Ingrid Halvorsen", phone: phone("292", 28), postalCode: "00028", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: null },
    { key: "p10", fullName: "Bartholomew Nkemelu", phone: phone("292", 29), postalCode: "00025", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: "en" },
    { key: DEMONSTRATION_KEY, fullName: "Robin Castellane", phone: phone("292", 30), postalCode: "00025", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: "en" },
  ],
  claims: [
    { key: "c1", claimNumber: "BH-26-0101", policyholderKey: "p1", lineOfBusiness: "property", lossDaysAgo: 12, filedDaysAgo: 9, adjusterKey: "rosalind" },
    { key: "c2", claimNumber: "BH-26-0102", policyholderKey: "p2", lineOfBusiness: "auto", lossDaysAgo: 7, filedDaysAgo: 6, adjusterKey: "oskar" },
    { key: "c3", claimNumber: "BH-26-0103", policyholderKey: "p3", lineOfBusiness: "property", lossDaysAgo: 3, filedDaysAgo: 2, adjusterKey: "rosalind" },
    { key: "c4", claimNumber: "BH-26-0104", policyholderKey: "p4", lineOfBusiness: "property", lossDaysAgo: 2, filedDaysAgo: 2, adjusterKey: "oskar" },
    { key: "c5", claimNumber: "BH-26-0105", policyholderKey: "p5", lineOfBusiness: "property", lossDaysAgo: 5, filedDaysAgo: 4, adjusterKey: "rosalind" },
    { key: "c6", claimNumber: "BH-26-0106", policyholderKey: "p6", lineOfBusiness: "auto", lossDaysAgo: 2, filedDaysAgo: 1, adjusterKey: "oskar" },
    { key: "c7", claimNumber: "BH-26-0107", policyholderKey: "p7", lineOfBusiness: "property", lossDaysAgo: 3, filedDaysAgo: 3, adjusterKey: "rosalind" },
    { key: "c8", claimNumber: "BH-26-0108", policyholderKey: "p8", lineOfBusiness: "property", lossDaysAgo: 2, filedDaysAgo: 1, adjusterKey: "oskar" },
    { key: "c9", claimNumber: "BH-26-0109", policyholderKey: "p9", lineOfBusiness: "property", lossDaysAgo: 1, filedDaysAgo: 1, adjusterKey: "rosalind" },
    { key: "c10", claimNumber: "BH-26-0110", policyholderKey: "p10", lineOfBusiness: "auto", lossDaysAgo: 2, filedDaysAgo: 2, adjusterKey: "oskar" },
    { key: DEMONSTRATION_KEY, claimNumber: "BH-26-0111", policyholderKey: DEMONSTRATION_KEY, lineOfBusiness: "property", lossDaysAgo: 2, filedDaysAgo: 1, adjusterKey: "oskar" },
  ],
  appointments: [
    { claimKey: "c1", kind: "inspection", slot: slot(-4, "09:00"), bookedBy: "theo", steps: [{ action: "complete", by: "rosalind" }] },
    { claimKey: "c2", kind: "inspection", slot: slot(-1, "14:00", 60), bookedBy: "oskar", steps: [{ action: "confirm", by: "oskar" }, { action: "complete", by: "oskar" }] },
    { claimKey: "c3", kind: "inspection", slot: slot(1, "08:00"), bookedBy: "theo", steps: [{ action: "confirm", by: "assistant" }] },
    { claimKey: "c4", kind: "inspection", slot: slot(1, "10:00"), bookedBy: "oskar", steps: [{ action: "reschedule", by: "assistant", slot: slot("saturday", "10:00") }] },
    {
      claimKey: "c5",
      kind: "inspection",
      slot: slot(2, "13:00"),
      bookedBy: "rosalind",
      steps: [
        {
          action: "propose",
          by: "assistant",
          change: "move",
          slot: slot(12, "13:00"),
          recommendation: "decline",
          expectedRules: ["past_deadline"],
          request: "Away for two weeks and asked to wait until after the trip.",
        },
      ],
    },
    { claimKey: "c6", kind: "inspection", slot: slot(2, "15:00", 60), bookedBy: "oskar", steps: [] },
    { claimKey: "c7", kind: "inspection", slot: slot(3, "09:00"), bookedBy: "rosalind", steps: [{ action: "cancel", by: "theo" }] },
    {
      claimKey: "c8",
      kind: "inspection",
      slot: slot(3, "11:00"),
      bookedBy: "oskar",
      steps: [
        {
          action: "propose",
          by: "oskar",
          change: "cancel",
          recommendation: "approve",
          expectedRules: ["cancellation"],
          request: "The damage was repaired by the landlord and no visit is needed.",
          decision: { by: "theo", decision: "approve" },
        },
      ],
    },
    {
      claimKey: "c9",
      kind: "inspection",
      slot: slot(4, "09:00"),
      bookedBy: "rosalind",
      contractor: { name: "Prairie Line Restoration", phone: phone("292", 81) },
      steps: [],
    },
    { claimKey: "c10", kind: "inspection", slot: slot(4, "13:00", 60), bookedBy: "oskar", steps: [{ action: "confirm", by: "oskar" }] },
    { claimKey: "c3", kind: "policy_review", slot: slot(5, "10:00", 60), bookedBy: "theo", steps: [] },
    // The demonstration persona's inspection: future, no proposal, and an adjuster with open times all week.
    { claimKey: DEMONSTRATION_KEY, kind: "inspection", slot: slot(3, "13:00", 60), bookedBy: "theo", steps: [] },
  ],
  receipts: [
    smsTurn(2, "c3", "confirmed", { inputTokens: 2390, outputTokens: 104, messageSegments: 1, characters: 139, memoryCharacters: 480, latencyMs: 1250, toolCalls: 1 }),
    smsTurn(3, "c4", "no_action", { inputTokens: 2870, outputTokens: 188, messageSegments: 2, characters: 287, memoryCharacters: 700, latencyMs: 1390, toolCalls: 1 }),
    smsTurn(3, "c4", "rescheduled", { inputTokens: 4120, outputTokens: 205, messageSegments: 2, characters: 264, memoryCharacters: 860, latencyMs: 1540, toolCalls: 1 }),
    smsTurn(4, "c5", "proposal_created", { inputTokens: 3650, outputTokens: 231, messageSegments: 2, characters: 341, memoryCharacters: null, latencyMs: 1390, toolCalls: 1 }),
    smsTurn(5, "c6", "no_action", { inputTokens: 1980, outputTokens: 72, messageSegments: 1, characters: 166, memoryCharacters: null, latencyMs: 980, toolCalls: 0 }),
  ],
  contractorAvailability: [{ contractorPhone: phone("292", 81), windows: weekly([1, 2, 3, 4, 5], "08:00", "12:00") }],
};

const QUILLFEN_MUTUAL: FirmSpec = {
  slug: "quillfen-mutual",
  name: "Quillfen Mutual claims office",
  kind: "carrier_claims_office",
  timeZone: "America/New_York",
  offices: [
    { key: "millrace", name: "Millrace office" },
    { key: "foothills", name: "Foothills office" },
  ],
  users: [
    { key: "hollis", displayName: "Hollis Wexford", role: "admin", active: true },
    { key: "margery", displayName: "Margery Quell", role: "supervisor", active: true },
    { key: "desmond", displayName: "Desmond Arbury", role: "adjuster", active: true, officeKey: "millrace" },
    { key: "lucinda", displayName: "Lucinda Farrow", role: "adjuster", active: true, officeKey: "millrace" },
    { key: "ambrose", displayName: "Ambrose Kettering", role: "adjuster", active: true, officeKey: "foothills" },
    { key: "sabine", displayName: "Sabine Orrell", role: "viewer", active: true },
    { key: "assistant", displayName: "Quillfen Mutual scheduling assistant", role: "agent", active: true },
    { key: "gideon", displayName: "Gideon Pask", role: "supervisor", active: false },
  ],
  territories: [
    { name: "Millrace north", officeKey: "millrace", postalCodes: ["00031", "00032", "00033"], adjusterKeys: ["desmond", "lucinda"] },
    { name: "Millrace south", officeKey: "millrace", postalCodes: ["00034", "00035"], adjusterKeys: ["lucinda"] },
    { name: "Foothills", officeKey: "foothills", postalCodes: ["00036", "00037"], adjusterKeys: ["ambrose"] },
  ],
  policy: {
    inspectionDeadlineDays: 21,
    businessHoursStart: "09:00",
    businessHoursEnd: "17:00",
    weekendsAllowed: false,
    adjusterChangeAllowed: true,
    quietHoursStart: "21:00",
    quietHoursEnd: "09:00",
    proposalExpiryMinutes: 240,
  },
  policyholders: [
    { key: "p1", fullName: "Evander Thorne", phone: phone("293", 40), postalCode: "00031", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: "en" },
    { key: "p2", fullName: "Rosamund Achebe", phone: phone("293", 41), postalCode: "00034", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: null },
    { key: "p3", fullName: "Tobias Wainwright", phone: phone("293", 42), postalCode: "00032", messagingConsent: true, consentSource: "phone_call", preferredLanguage: "en" },
    { key: "p4", fullName: "Genevieve Lusk", phone: phone("293", 43), postalCode: "00033", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: null },
    { key: "p5", fullName: "Lazarus Penhallow", phone: phone("293", 44), postalCode: "00031", messagingConsent: true, consentSource: "sms_reply", preferredLanguage: "en" },
    { key: "p6", fullName: "Odalys Ferrante", phone: phone("293", 45), postalCode: "00036", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: "es" },
    { key: "p7", fullName: "Cornelius Abernathy", phone: phone("293", 46), postalCode: "00037", messagingConsent: false, consentSource: "claim_intake", preferredLanguage: null },
    { key: "p8", fullName: "Wilhelmina Starke", phone: phone("293", 47), postalCode: "00035", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: "en" },
    { key: "p9", fullName: "Benedikt Laramie", phone: phone("293", 48), postalCode: "00032", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: null },
    { key: "p10", fullName: "Seraphina Doyle", phone: phone("293", 49), postalCode: "00034", messagingConsent: true, consentSource: "sms_reply", preferredLanguage: "en" },
    { key: DEMONSTRATION_KEY, fullName: "Morgan Ashbury", phone: phone("293", 50), postalCode: "00034", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: "en" },
  ],
  claims: [
    { key: "c1", claimNumber: "QMC-2612-0001", policyholderKey: "p1", lineOfBusiness: "property", lossDaysAgo: 16, filedDaysAgo: 14, adjusterKey: "desmond" },
    { key: "c2", claimNumber: "QMC-2612-0002", policyholderKey: "p2", lineOfBusiness: "property", lossDaysAgo: 9, filedDaysAgo: 8, adjusterKey: "lucinda" },
    { key: "c3", claimNumber: "QMC-2612-0003", policyholderKey: "p3", lineOfBusiness: "property", lossDaysAgo: 4, filedDaysAgo: 4, adjusterKey: "desmond" },
    { key: "c4", claimNumber: "QMC-2612-0004", policyholderKey: "p4", lineOfBusiness: "property", lossDaysAgo: 3, filedDaysAgo: 2, adjusterKey: "lucinda" },
    { key: "c5", claimNumber: "QMC-2612-0005", policyholderKey: "p5", lineOfBusiness: "property", lossDaysAgo: 5, filedDaysAgo: 3, adjusterKey: "desmond" },
    { key: "c6", claimNumber: "QMC-2612-0006", policyholderKey: "p6", lineOfBusiness: "property", lossDaysAgo: 2, filedDaysAgo: 2, adjusterKey: "ambrose" },
    { key: "c7", claimNumber: "QMC-2612-0007", policyholderKey: "p7", lineOfBusiness: "auto", lossDaysAgo: 3, filedDaysAgo: 1, adjusterKey: "ambrose" },
    { key: "c8", claimNumber: "QMC-2612-0008", policyholderKey: "p8", lineOfBusiness: "property", lossDaysAgo: 2, filedDaysAgo: 2, adjusterKey: "lucinda" },
    { key: "c9", claimNumber: "QMC-2612-0009", policyholderKey: "p9", lineOfBusiness: "auto", lossDaysAgo: 1, filedDaysAgo: 1, adjusterKey: "desmond" },
    { key: "c10", claimNumber: "QMC-2612-0010", policyholderKey: "p10", lineOfBusiness: "property", lossDaysAgo: 2, filedDaysAgo: 1, adjusterKey: "lucinda" },
    { key: DEMONSTRATION_KEY, claimNumber: "QMC-2612-0011", policyholderKey: DEMONSTRATION_KEY, lineOfBusiness: "property", lossDaysAgo: 2, filedDaysAgo: 1, adjusterKey: "lucinda" },
  ],
  appointments: [
    { claimKey: "c1", kind: "inspection", slot: slot(-5, "10:00"), bookedBy: "margery", steps: [{ action: "complete", by: "desmond" }] },
    { claimKey: "c2", kind: "inspection", slot: slot(-2, "11:00"), bookedBy: "lucinda", steps: [{ action: "confirm", by: "lucinda" }, { action: "complete", by: "lucinda" }] },
    { claimKey: "c3", kind: "inspection", slot: slot(1, "09:00"), bookedBy: "margery", steps: [{ action: "confirm", by: "desmond" }] },
    {
      claimKey: "c4",
      kind: "inspection",
      slot: slot(1, "14:00"),
      bookedBy: "lucinda",
      steps: [{ action: "reschedule", by: "assistant", slot: slot(3, "14:00"), adjusterKey: "desmond" }],
    },
    {
      claimKey: "c5",
      kind: "inspection",
      slot: slot(2, "10:00"),
      bookedBy: "desmond",
      steps: [
        {
          action: "propose",
          by: "desmond",
          change: "move",
          slot: slot(2, "10:00"),
          adjusterKey: "ambrose",
          recommendation: "decline",
          expectedRules: ["out_of_territory"],
          request: "Asked for the adjuster who handled a neighbor's claim.",
        },
      ],
    },
    { claimKey: "c6", kind: "inspection", slot: slot(2, "14:00"), bookedBy: "ambrose", steps: [] },
    { claimKey: "c7", kind: "inspection", slot: slot(3, "10:00"), bookedBy: "ambrose", steps: [{ action: "cancel", by: "margery" }] },
    {
      claimKey: "c8",
      kind: "inspection",
      slot: slot(4, "10:00"),
      bookedBy: "lucinda",
      steps: [
        {
          action: "propose",
          by: "assistant",
          change: "move",
          slot: slot(4, "08:00", 60),
          recommendation: "approve",
          expectedRules: ["outside_business_hours"],
          request: "Leaves for work at nine and asked for an early visit.",
          decision: { by: "margery", decision: "decline" },
        },
      ],
    },
    { claimKey: "c9", kind: "inspection", slot: slot(5, "11:00", 60), bookedBy: "desmond", steps: [{ action: "confirm", by: "desmond" }] },
    {
      claimKey: "c10",
      kind: "inspection",
      slot: slot(5, "13:00"),
      bookedBy: "lucinda",
      contractor: { name: "Red Clay Builders", phone: phone("293", 82) },
      steps: [
        {
          action: "propose",
          by: "assistant",
          change: "move",
          slot: slot("saturday", "10:00"),
          recommendation: "approve",
          expectedRules: ["weekend"],
          request: "The contractor can only meet the adjuster on Saturday.",
        },
      ],
    },
    { claimKey: "c6", kind: "policy_review", slot: slot(6, "10:00", 60), bookedBy: "margery", steps: [] },
    // The demonstration persona's inspection: future, no proposal, and an adjuster with open times all week.
    { claimKey: DEMONSTRATION_KEY, kind: "inspection", slot: slot(3, "10:00"), bookedBy: "margery", steps: [] },
  ],
  receipts: [
    smsTurn(2, "c3", "confirmed", { inputTokens: 2510, outputTokens: 121, messageSegments: 1, characters: 158, memoryCharacters: 530, latencyMs: 1180, toolCalls: 1 }),
    smsTurn(3, "c4", "rescheduled", { inputTokens: 4460, outputTokens: 219, messageSegments: 2, characters: 302, memoryCharacters: null, latencyMs: 1720, toolCalls: 2 }),
    voiceCall(4, "c5", "proposal_created", { inputTokens: 4200, outputTokens: 540, voiceSeconds: 118, characters: 1420, memoryCharacters: 1760, latencyMs: 610, toolCalls: 1 }),
    smsTurn(null, "c7", "handed_to_person", { inputTokens: 640, outputTokens: 2, messageSegments: 1, characters: 233, memoryCharacters: 390, latencyMs: 420, toolCalls: 0 }),
    smsTurn(7, "c8", "proposal_created", { inputTokens: 3810, outputTokens: 236, messageSegments: 2, characters: 347, memoryCharacters: 980, latencyMs: 1460, toolCalls: 1 }),
    smsTurn(9, "c10", "proposal_created", { inputTokens: 3690, outputTokens: 229, messageSegments: 2, characters: 333, memoryCharacters: null, latencyMs: 1330, toolCalls: 1 }),
  ],
  contractorAvailability: [{ contractorPhone: phone("293", 82), windows: weekly([2, 4], "09:00", "15:00") }],
};

const CORROWIND: FirmSpec = {
  slug: "corrowind",
  name: "Corrowind Independent Agents",
  kind: "adjusting_firm",
  timeZone: "America/New_York",
  offices: [{ key: "peninsula", name: "Peninsula office" }],
  users: [
    { key: "imogen", displayName: "Imogen Saltash", role: "admin", active: true },
    { key: "barnaby", displayName: "Barnaby Crewe", role: "supervisor", active: true },
    { key: "nell", displayName: "Nell Pomeroy", role: "adjuster", active: true, officeKey: "peninsula" },
    { key: "caspian", displayName: "Caspian Rook", role: "adjuster", active: true, officeKey: "peninsula" },
    { key: "delphine", displayName: "Delphine Ward", role: "viewer", active: true },
    { key: "assistant", displayName: "Corrowind scheduling assistant", role: "agent", active: true },
    { key: "felix", displayName: "Felix Hartigan", role: "adjuster", active: false, officeKey: "peninsula" },
  ],
  territories: [
    { name: "Peninsula", officeKey: "peninsula", postalCodes: ["00041", "00042", "00043"], adjusterKeys: ["nell", "caspian"] },
    { name: "Harborside", officeKey: "peninsula", postalCodes: ["00044", "00045"], adjusterKeys: ["caspian"] },
    { name: "Marsh", officeKey: "peninsula", postalCodes: ["00046", "00047"], adjusterKeys: ["nell"] },
  ],
  policy: {
    inspectionDeadlineDays: 7,
    businessHoursStart: "08:00",
    businessHoursEnd: "16:00",
    weekendsAllowed: true,
    adjusterChangeAllowed: true,
    quietHoursStart: "20:00",
    quietHoursEnd: "09:00",
    proposalExpiryMinutes: 30,
  },
  policyholders: [
    { key: "p1", fullName: "Marguerite Ellsworth", phone: phone("294", 60), postalCode: "00041", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: "en" },
    { key: "p2", fullName: "Quentin Abernethy", phone: phone("294", 61), postalCode: "00045", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: null },
    { key: "p3", fullName: "Isadora Venn", phone: phone("294", 62), postalCode: "00046", messagingConsent: true, consentSource: "sms_reply", preferredLanguage: "en" },
    { key: "p4", fullName: "Lucan Holloway", phone: phone("294", 63), postalCode: "00042", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: null },
    { key: "p5", fullName: "Theodora Quince", phone: phone("294", 64), postalCode: "00047", messagingConsent: true, consentSource: "phone_call", preferredLanguage: "es" },
    { key: "p6", fullName: "Rafferty Doone", phone: phone("294", 65), postalCode: "00044", messagingConsent: false, consentSource: "claim_intake", preferredLanguage: null },
    { key: "p7", fullName: "Beatrix Lowell", phone: phone("294", 66), postalCode: "00043", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: "en" },
    { key: "p8", fullName: "Silas Pembury", phone: phone("294", 67), postalCode: "00041", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: null },
    { key: "p9", fullName: "Cordelia Marsh", phone: phone("294", 68), postalCode: "00046", messagingConsent: true, consentSource: "sms_reply", preferredLanguage: "en" },
    { key: "p10", fullName: "Alaric Fenn", phone: phone("294", 69), postalCode: "00045", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: null },
    { key: DEMONSTRATION_KEY, fullName: "Jordan Pellwright", phone: phone("294", 70), postalCode: "00044", messagingConsent: true, consentSource: "claim_intake", preferredLanguage: "en" },
  ],
  claims: [
    { key: "c1", claimNumber: "CW26120001", policyholderKey: "p1", lineOfBusiness: "property", lossDaysAgo: 6, filedDaysAgo: 5, adjusterKey: "nell" },
    { key: "c2", claimNumber: "CW26120002", policyholderKey: "p2", lineOfBusiness: "auto", lossDaysAgo: 4, filedDaysAgo: 4, adjusterKey: "caspian" },
    { key: "c3", claimNumber: "CW26120003", policyholderKey: "p3", lineOfBusiness: "property", lossDaysAgo: 2, filedDaysAgo: 1, adjusterKey: "nell" },
    { key: "c4", claimNumber: "CW26120004", policyholderKey: "p4", lineOfBusiness: "property", lossDaysAgo: 1, filedDaysAgo: 1, adjusterKey: "caspian" },
    { key: "c5", claimNumber: "CW26120005", policyholderKey: "p5", lineOfBusiness: "property", lossDaysAgo: 2, filedDaysAgo: 1, adjusterKey: "nell" },
    { key: "c6", claimNumber: "CW26120006", policyholderKey: "p6", lineOfBusiness: "auto", lossDaysAgo: 1, filedDaysAgo: 1, adjusterKey: "caspian" },
    { key: "c7", claimNumber: "CW26120007", policyholderKey: "p7", lineOfBusiness: "property", lossDaysAgo: 3, filedDaysAgo: 1, adjusterKey: "nell" },
    { key: "c8", claimNumber: "CW26120008", policyholderKey: "p8", lineOfBusiness: "property", lossDaysAgo: 1, filedDaysAgo: 1, adjusterKey: "caspian" },
    { key: "c9", claimNumber: "CW26120009", policyholderKey: "p9", lineOfBusiness: "property", lossDaysAgo: 2, filedDaysAgo: 1, adjusterKey: "nell" },
    { key: "c10", claimNumber: "CW26120010", policyholderKey: "p10", lineOfBusiness: "auto", lossDaysAgo: 1, filedDaysAgo: 1, adjusterKey: "caspian" },
    { key: DEMONSTRATION_KEY, claimNumber: "CW26120011", policyholderKey: DEMONSTRATION_KEY, lineOfBusiness: "property", lossDaysAgo: 2, filedDaysAgo: 1, adjusterKey: "caspian" },
  ],
  appointments: [
    { claimKey: "c1", kind: "inspection", slot: slot(-2, "09:00"), bookedBy: "barnaby", steps: [{ action: "complete", by: "nell" }] },
    { claimKey: "c2", kind: "inspection", slot: slot(-1, "13:00", 60), bookedBy: "caspian", steps: [{ action: "confirm", by: "caspian" }, { action: "complete", by: "caspian" }] },
    { claimKey: "c3", kind: "inspection", slot: slot(1, "08:00"), bookedBy: "nell", steps: [{ action: "confirm", by: "nell" }] },
    { claimKey: "c4", kind: "inspection", slot: slot(1, "10:00"), bookedBy: "caspian", steps: [{ action: "reschedule", by: "assistant", slot: slot(2, "10:00") }] },
    {
      claimKey: "c5",
      kind: "inspection",
      slot: slot(1, "13:00"),
      bookedBy: "nell",
      steps: [
        {
          action: "propose",
          by: "assistant",
          change: "move",
          slot: slot(1, "16:30", 60),
          recommendation: "decline",
          expectedRules: ["outside_business_hours"],
          request: "Asked for a visit after school pickup.",
        },
      ],
    },
    { claimKey: "c6", kind: "inspection", slot: slot(2, "13:00"), bookedBy: "caspian", steps: [{ action: "cancel", by: "barnaby" }] },
    {
      claimKey: "c7",
      kind: "inspection",
      slot: slot(2, "08:00"),
      bookedBy: "nell",
      contractor: { name: "Brackish Bay Siding", phone: phone("294", 83) },
      steps: [
        {
          action: "propose",
          by: "nell",
          change: "move",
          slot: slot(8, "13:00"),
          recommendation: "approve",
          expectedRules: ["past_deadline"],
          request: "The contractor cannot reach the house until next week.",
          decision: { by: "barnaby", decision: "approve" },
        },
      ],
    },
    { claimKey: "c8", kind: "inspection", slot: slot(3, "09:00"), bookedBy: "caspian", steps: [] },
    { claimKey: "c9", kind: "inspection", slot: slot(3, "11:00"), bookedBy: "nell", steps: [{ action: "confirm", by: "assistant" }] },
    { claimKey: "c10", kind: "inspection", slot: slot(3, "13:30", 60), bookedBy: "caspian", steps: [] },
    // The demonstration persona's inspection: future, no proposal, and an adjuster with open times all week.
    { claimKey: DEMONSTRATION_KEY, kind: "inspection", slot: slot(2, "14:00", 60), bookedBy: "barnaby", steps: [] },
  ],
  receipts: [
    smsTurn(2, "c3", "confirmed", { inputTokens: 2350, outputTokens: 99, messageSegments: 1, characters: 144, memoryCharacters: 470, latencyMs: 1100, toolCalls: 1 }),
    voiceCall(3, "c4", "rescheduled", { inputTokens: 3900, outputTokens: 480, voiceSeconds: 97, characters: 1180, memoryCharacters: 1490, latencyMs: 640, toolCalls: 2 }),
    smsTurn(4, "c5", "proposal_created", { inputTokens: 3580, outputTokens: 222, messageSegments: 2, characters: 329, memoryCharacters: null, latencyMs: 1290, toolCalls: 1 }),
    smsTurn(8, "c9", "no_action", { inputTokens: 2060, outputTokens: 90, messageSegments: 1, characters: 198, memoryCharacters: 560, latencyMs: 1040, toolCalls: 0 }),
    smsTurn(8, "c9", "confirmed", { inputTokens: 2420, outputTokens: 112, messageSegments: 1, characters: 147, memoryCharacters: 500, latencyMs: 1210, toolCalls: 1 }),
  ],
  contractorAvailability: [{ contractorPhone: phone("294", 83), windows: weekly([1, 2, 3, 4, 5, 6], "10:00", "14:00") }],
};

const FIRM_SPECS: FirmSpec[] = [HARBOR_RIDGE, BLUE_HERON, QUILLFEN_MUTUAL, CORROWIND];

// ------------------------------------------------------------ expectations

const emptyAppointmentCounts = (): Record<AppointmentStatus, number> => ({
  scheduled: 0,
  confirmed: 0,
  completed: 0,
  cancelled: 0,
});

const emptyProposalCounts = (): Record<ProposalStatus, number> => ({
  pending: 0,
  approved: 0,
  declined: 0,
  expired: 0,
});

/** The status an appointment ends at after its steps. */
export const finalStatusOf = (appointment: SeedAppointment): AppointmentStatus =>
  appointment.steps.reduce<AppointmentStatus>((status, step) => {
    if (step.action === "confirm") return "confirmed";
    if (step.action === "complete") return "completed";
    if (step.action === "cancel") return "cancelled";
    if (step.action === "propose" && step.change === "cancel" && step.decision?.decision === "approve") {
      return "cancelled";
    }
    return status;
  }, "scheduled");

/** Audit rows one step writes. An approval also records the change it applies. */
const auditRowsOf = (step: SeedStep): number => {
  if (step.action !== "propose") return 1;
  if (!step.decision) return 1;
  return step.decision.decision === "approve" ? 3 : 2;
};

const expectationsOf = (spec: FirmSpec): FirmExpectations => {
  const records = agentRecordsOf(spec);
  const handoffsByStatus: Record<HandoffStatus, number> = { open: 0, claimed: 0, closed: 0 };
  let handoffAuditRows = 0;
  for (const handoff of records.handoffs) {
    handoffsByStatus[finalHandoffStatusOf(handoff)] += 1;
    handoffAuditRows += 1 + (handoff.claimedBy ? 1 : 0) + (handoff.closedBy ? 1 : 0);
  }
  // Unmatched handoffs stay open, with one audit row each.
  handoffsByStatus.open += records.unmatchedHandoffs.length;
  handoffAuditRows += records.unmatchedHandoffs.length;
  const appointmentsByStatus = emptyAppointmentCounts();
  const proposalsByStatus = emptyProposalCounts();
  let stepAuditRows = 0;
  for (const appointment of spec.appointments) {
    appointmentsByStatus[finalStatusOf(appointment)] += 1;
    for (const step of appointment.steps) {
      stepAuditRows += auditRowsOf(step);
      if (step.action === "propose") {
        const decision = step.decision?.decision;
        proposalsByStatus[
          decision === "approve" ? "approved" : decision === "decline" ? "declined" : "pending"
        ] += 1;
      }
    }
  }
  const proposals = Object.values(proposalsByStatus).reduce((total, count) => total + count, 0);
  const contacts = contactsOf(spec);
  return {
    offices: spec.offices.length,
    memberships: spec.users.length,
    territories: spec.territories.length,
    territoryAdjusters: spec.territories.reduce((total, territory) => total + territory.adjusterKeys.length, 0),
    policyholders: spec.policyholders.length,
    claims: spec.claims.length,
    appointments: spec.appointments.length,
    appointmentsByStatus,
    proposals,
    proposalsByStatus,
    receipts: spec.receipts.length,
    receiptSignals: receiptSignalsOf(spec.receipts).reduce((total, seeded) => total + Object.keys(seeded.signals).length, 0),
    firmPolicies: 1,
    handoffs: records.handoffs.length + records.unmatchedHandoffs.length,
    handoffsByStatus,
    conversationStates: records.conversationStates.length,
    inboundEvents: records.inboundEvents.length,
    channelConversations: records.channelConversations.length,
    intelligenceEvents: records.intelligenceEvents.length,
    contractorAvailability: spec.contractorAvailability.reduce((total, contractor) => total + contractor.windows.length, 0),
    contactConsents: contacts.length,
    supervisionFlags: records.supervisionFlags.length,
    auditRows:
      spec.policyholders.length +
      spec.claims.length +
      spec.appointments.length +
      stepAuditRows +
      spec.receipts.length +
      handoffAuditRows +
      records.conversationStates.length +
      // A claim and a completion for each inbound event.
      records.inboundEvents.length * 2 +
      // One row when each conversation is first recorded, and one per stored intelligence event.
      records.channelConversations.length +
      records.intelligenceEvents.length +
      // One row per consent, and one per opt-out recorded after it.
      contacts.length +
      contacts.filter((contact) => contact.optedOut).length +
      // One row per recorded supervision flag.
      records.supervisionFlags.length,
  };
};

/** The status a seeded handoff ends at. */
export const finalHandoffStatusOf = (handoff: SeedHandoff): HandoffStatus =>
  handoff.closedBy ? "closed" : handoff.claimedBy ? "claimed" : "open";

const firstActive = (spec: FirmSpec, role: MemberRole): string => {
  const user = spec.users.find((candidate) => candidate.active && candidate.role === role);
  if (!user) throw new Error(`${spec.slug}: the plan has no active ${role}`);
  return user.key;
};

/**
 * The same three handoffs, one conversation state, and one processed event
 * in every firm, on the firm's fourth to sixth claims. One handoff stays
 * open, one is claimed by a supervisor, and one is closed by an adjuster.
 * Every firm also has one open handoff for a number that isn't on file (in
 * the firm's first area code, with suffix 90 plus the firm's position), one
 * Twilio conversation its SMS channel handled, and one Conversation
 * Intelligence summary for that conversation.
 */
const agentRecordsOf = (spec: FirmSpec): SeedAgentRecords => {
  const claimAt = (index: number): SeedClaim => {
    const claim = spec.claims[index];
    if (!claim) throw new Error(`${spec.slug}: the plan needs at least ${index + 1} claims`);
    return claim;
  };
  const supervisor = firstActive(spec, "supervisor");
  const adjuster = firstActive(spec, "adjuster");
  const areaCode = spec.policyholders[0]?.phone.slice(2, 5) ?? "555";
  const unknownNumber = phone(areaCode, 90 + FIRM_SPECS.indexOf(spec));
  if (spec.policyholders.some((holder) => holder.phone === unknownNumber)) {
    throw new Error(`${spec.slug}: the unknown number belongs to a policyholder`);
  }
  const conversationId = `conv_seed_${spec.slug.replace(/-/g, "_")}_0001`;
  const example = spec.supervisionExample;
  const exampleConversationId = `conv_seed_${spec.slug.replace(/-/g, "_")}_0002`;
  return {
    handoffs: [
      { claimKey: claimAt(3).key, topic: "coverage", reason: "person_only_topic", summary: "The policyholder asked whether the fence repair is covered.", channel: "sms" },
      { claimKey: claimAt(4).key, topic: null, reason: "asked_for_person", summary: "The policyholder asked to talk to a person about the visit.", channel: "sms", claimedBy: supervisor },
      { claimKey: claimAt(5).key, topic: null, reason: "unclear", summary: "The request was still unclear after a clarifying question.", channel: "sms", claimedBy: adjuster, closedBy: adjuster },
    ],
    unmatchedHandoffs: [
      { phone: unknownNumber, channel: "voice", summary: "A caller whose number is not on file asked for help by phone." },
    ],
    channelConversations: [
      { conversationId, channel: "sms", policyholderKey: claimAt(3).policyholderKey },
      ...(example ? [{ conversationId: exampleConversationId, channel: "sms" as const, policyholderKey: example.policyholderKey }] : []),
    ],
    intelligenceEvents: [
      {
        conversationId,
        eventKey: `seed-${spec.slug}-intelligence-0001`,
        operatorName: "Post-conversation summary",
        sentimentLabel: "neutral",
        sentimentScore: 0.1,
        // No apostrophe: the page escapes it, and the routes suite looks for this text.
        summary: `The policyholder asked the ${spec.name} assistant about the inspection and was passed to a person.`,
      },
    ],
    conversationStates: [{ policyholderKey: claimAt(3).policyholderKey, turns: 1, unclearTurnsInRow: 1 }],
    inboundEvents: [`seed-${spec.slug}-0001`],
    supervisionFlags: example
      ? [
          {
            conversationId: exampleConversationId,
            eventKey: `seed-${spec.slug}-supervision-0001`,
            rule: "rebooked_without_contractor_check",
            operatorName: "Availability before rebooking",
            operatorResult: { rebooked: true, availability_confirmed: "no", third_party: "contractor" },
            severity: "high",
          },
        ]
      : [],
  };
};

/**
 * The same consent in every firm. The demonstration persona agreed to
 * reminder calls, so a person can try one. The first policyholder agreed
 * to calls and texts, the second to texts only, and the third agreed to
 * calls and then opted out. Everyone else has no consent on record, so the
 * scheduler's reminders for them are skipped with no_consent.
 */
const contactsOf = (spec: FirmSpec): SeedContact[] => {
  const keyAt = (index: number): string => {
    const holder = spec.policyholders[index];
    if (!holder) throw new Error(`${spec.slug}: the plan needs at least ${index + 1} policyholders`);
    return holder.key;
  };
  return [
    { policyholderKey: DEMONSTRATION_KEY, channel: "voice", source: "claim_intake" },
    { policyholderKey: keyAt(0), channel: "voice", source: "phone_call" },
    { policyholderKey: keyAt(0), channel: "sms", source: "claim_intake" },
    { policyholderKey: keyAt(1), channel: "sms", source: "sms_reply" },
    { policyholderKey: keyAt(2), channel: "voice", source: "claim_intake", optedOut: true },
  ];
};

const planFirm = (spec: FirmSpec): FirmPlan => ({
  ...spec,
  users: spec.users.map((user) => ({
    ...user,
    email: seedEmail(spec.slug, user.key),
    password: seedPassword(spec.slug, user.key),
  })),
  agentRecords: agentRecordsOf(spec),
  contacts: contactsOf(spec),
  receiptSignals: receiptSignalsOf(spec.receipts),
  expected: expectationsOf(spec),
});

export const buildScenario = (): ScenarioPlan => ({ firms: FIRM_SPECS.map(planFirm) });

/** A firm's demonstration persona: the policyholder, the claim, and the adjuster's display name. */
export const demonstrationPersonaOf = (
  firm: FirmPlan,
): { policyholder: SeedPolicyholder; claim: SeedClaim; adjusterName: string; appointmentIndex: number } => {
  const policyholder = firm.policyholders.find((candidate) => candidate.key === DEMONSTRATION_KEY);
  const claim = firm.claims.find((candidate) => candidate.key === DEMONSTRATION_KEY);
  const appointmentIndex = firm.appointments.findIndex((appointment) => appointment.claimKey === DEMONSTRATION_KEY);
  const adjuster = firm.users.find((user) => user.key === claim?.adjusterKey);
  if (!policyholder || !claim || appointmentIndex < 0 || !adjuster) throw new Error(`${firm.slug}: the plan has no demonstration persona`);
  return { policyholder, claim, adjusterName: adjuster.displayName, appointmentIndex };
};

/** Postal codes covered by each adjuster key, across all territories. */
export const coverageOf = (firm: FirmPlan): Map<string, string[]> => {
  const coverage = new Map<string, string[]>();
  for (const territory of firm.territories) {
    for (const adjusterKey of territory.adjusterKeys) {
      coverage.set(adjusterKey, [...(coverage.get(adjusterKey) ?? []), ...territory.postalCodes]);
    }
  }
  return coverage;
};
