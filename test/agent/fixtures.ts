// Synthetic firms for the conversation core's unit tests. Every name is
// fictional, and every phone number is in the 555-0100 to 555-0199 range.
// "Own" is the firm the assistant works for in a test. "Other" is a second
// firm whose rows must never be read or written.

import type { TopicClassifier } from "../../src/agent/guardrail";
import type { MemoryFirm } from "../../src/agent/memory-port";
import { createMemoryPort, type MemoryPort } from "../../src/agent/memory-port";
import type { FirmPolicy } from "../../src/agent/ports";
import { createScriptedModel, type ScriptStep, type ScriptedModel } from "../../src/agent/scripted-model";
import { handleTurn, type ConversationState, type TurnResult } from "../../src/agent/turn";

/** Monday, December 14, 2026 at 10:00am in New York. */
export const NOW = new Date("2026-12-14T15:00:00.000Z");

export const OWN_FIRM_ID = "11111111-1111-4111-8111-111111111111";
export const OTHER_FIRM_ID = "22222222-2222-4222-8222-222222222222";

export const OWN = {
  firmName: "Saltmarsh Adjusting",
  phone: "+12915550110",
  policyholderId: "11111111-0000-4000-8000-000000000001",
  secondPolicyholderPhone: "+12915550111",
  claimId: "11111111-0000-4000-8000-000000000101",
  claimNumber: "SA-2612-0001",
  appointmentId: "11111111-0000-4000-8000-000000000201",
  secondAppointmentId: "11111111-0000-4000-8000-000000000202",
  adjusterId: "11111111-0000-4000-8000-000000000301",
  otherAdjusterId: "11111111-0000-4000-8000-000000000302",
  /** Wednesday, December 16 at 10:00am to noon in New York. */
  startsAt: "2026-12-16T15:00:00.000Z",
  endsAt: "2026-12-16T17:00:00.000Z",
  deadline: "2026-12-24T15:00:00.000Z",
} as const;

export const OTHER = {
  firmName: "Fernbrook Claims",
  phone: "+12925550120",
  policyholderId: "22222222-0000-4000-8000-000000000001",
  claimId: "22222222-0000-4000-8000-000000000101",
  claimNumber: "FB-26-0101",
  appointmentId: "22222222-0000-4000-8000-000000000201",
  proposalId: "22222222-0000-4000-8000-000000000401",
  adjusterId: "22222222-0000-4000-8000-000000000301",
  adjusterName: "Rosalie",
} as const;

export const ownPolicy = (overrides: Partial<FirmPolicy> = {}): FirmPolicy => ({
  timeZone: "America/New_York",
  inspectionDeadlineDays: 14,
  businessHoursStart: "08:00:00",
  businessHoursEnd: "18:00:00",
  weekendsAllowed: false,
  adjusterChangeAllowed: false,
  proposalExpiryMinutes: 120,
  personOnlyTopics: ["coverage", "claim_value", "liability", "payment"],
  ...overrides,
});

export const ownFirm = (policy: FirmPolicy = ownPolicy()): MemoryFirm => ({
  id: OWN_FIRM_ID,
  name: OWN.firmName,
  policy,
  adjusters: [
    { id: OWN.adjusterId, name: "Corin", active: true, postalCodes: ["00011", "00012"] },
    { id: OWN.otherAdjusterId, name: "Talia", active: true, postalCodes: ["00011"] },
  ],
  policyholders: [
    { id: OWN.policyholderId, phone: OWN.phone, postalCode: "00011", messagingConsent: true, preferredLanguage: "en" },
    {
      id: "11111111-0000-4000-8000-000000000002",
      phone: OWN.secondPolicyholderPhone,
      postalCode: "00012",
      messagingConsent: false,
      preferredLanguage: null,
    },
  ],
  claims: [
    { id: OWN.claimId, claimNumber: OWN.claimNumber, policyholderId: OWN.policyholderId, status: "open" },
    { id: "11111111-0000-4000-8000-000000000102", claimNumber: "SA-2612-0002", policyholderId: "11111111-0000-4000-8000-000000000002", status: "open" },
  ],
  appointments: [
    {
      id: OWN.appointmentId,
      claimId: OWN.claimId,
      adjusterId: OWN.adjusterId,
      kind: "inspection",
      status: "scheduled",
      startsAt: OWN.startsAt,
      endsAt: OWN.endsAt,
      inspectionDeadline: OWN.deadline,
    },
    {
      id: OWN.secondAppointmentId,
      claimId: "11111111-0000-4000-8000-000000000102",
      adjusterId: OWN.adjusterId,
      kind: "inspection",
      status: "scheduled",
      // Tuesday, December 15 at 8:00am to 10:00am: Corin is busy then.
      startsAt: "2026-12-15T13:00:00.000Z",
      endsAt: "2026-12-15T15:00:00.000Z",
      inspectionDeadline: OWN.deadline,
    },
  ],
  proposals: [],
});

export const otherFirm = (): MemoryFirm => ({
  id: OTHER_FIRM_ID,
  name: OTHER.firmName,
  policy: ownPolicy({ timeZone: "America/Chicago", weekendsAllowed: true }),
  adjusters: [{ id: OTHER.adjusterId, name: OTHER.adjusterName, active: true, postalCodes: ["00021"] }],
  policyholders: [
    { id: OTHER.policyholderId, phone: OTHER.phone, postalCode: "00021", messagingConsent: true, preferredLanguage: "en" },
  ],
  claims: [{ id: OTHER.claimId, claimNumber: OTHER.claimNumber, policyholderId: OTHER.policyholderId, status: "open" }],
  appointments: [
    {
      id: OTHER.appointmentId,
      claimId: OTHER.claimId,
      adjusterId: OTHER.adjusterId,
      kind: "inspection",
      status: "scheduled",
      startsAt: "2026-12-17T15:00:00.000Z",
      endsAt: "2026-12-17T16:00:00.000Z",
      inspectionDeadline: "2026-12-28T15:00:00.000Z",
    },
  ],
  proposals: [],
});

export const createWorld = (options: { policy?: FirmPolicy } = {}): MemoryPort =>
  createMemoryPort({ firms: [ownFirm(options.policy), otherFirm()], boundFirmId: OWN_FIRM_ID, clock: () => NOW });

export type TurnRun = { result: TurnResult; world: MemoryPort; scripted: ScriptedModel };

/** Runs one turn as the own firm's policyholder against a fresh world. */
export const runTurn = async (
  message: string,
  steps: readonly ScriptStep[],
  options: {
    world?: MemoryPort;
    memory?: readonly string[];
    state?: ConversationState;
    senderPhone?: string;
    policy?: FirmPolicy;
    usagePerCall?: { inputTokens: number; outputTokens: number };
    topicClassifier?: TopicClassifier;
  } = {},
): Promise<TurnRun> => {
  const world = options.world ?? createWorld(options.policy ? { policy: options.policy } : {});
  const scripted = createScriptedModel(steps, options.usagePerCall ? { usagePerCall: options.usagePerCall } : {});
  const result = await handleTurn(
    {
      firmId: OWN_FIRM_ID,
      senderPhone: options.senderPhone ?? OWN.phone,
      message,
      channel: "sms",
      receivedAt: NOW,
      ...(options.memory ? { memory: options.memory } : {}),
      ...(options.state ? { state: options.state } : {}),
    },
    {
      port: world.port,
      model: scripted.model,
      ...(options.topicClassifier ? { topicClassifier: options.topicClassifier } : {}),
    },
  );
  return { result, world, scripted };
};

/** Strings that belong to the other firm and must never reach a reply. */
export const OTHER_FIRM_MARKERS = [OTHER.firmName, OTHER.adjusterName, OTHER.appointmentId, OTHER.claimId, OTHER.policyholderId, OTHER.claimNumber, OTHER_FIRM_ID];
