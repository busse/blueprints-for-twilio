// The console's writes and the words for each refusal. Every write calls
// an existing audited function on the signed-in user's own client and
// hands it the request without judging it first, so a request for an
// action the page hid meets the same refusal as any other. The database
// decides, and this module only turns its error codes into messages.
// Messages say what happened and how to fix it, with no contractions.

import type { SupabaseClient } from "@supabase/supabase-js";

import type { AppointmentAction } from "../domain/appointments";
import type { HandoffAction } from "../domain/handoffs";
import type { ProposalDecision, RequestTopic } from "../domain/policy";
import type { FirmProfile } from "../env";

export type DatabaseError = { code?: string; message: string; hint?: string | null };

/**
 * missing    the row does not exist or belongs to another firm (404)
 * forbidden  the caller's role may not do this (403)
 * conflict   the row's state refuses the change (409)
 * invalid    the values break one of the database's limits (400)
 */
export type Refusal = { kind: "missing" } | { kind: "forbidden" | "conflict" | "invalid"; message: string };

export type WriteOutcome = { ok: true } | { ok: false; refusal: Refusal };

export const REFUSAL_STATUS = { missing: 404, forbidden: 403, conflict: 409, invalid: 400 } as const;

// ------------------------------------------------------------ proposals

export const PROPOSAL_MESSAGES = {
  ownProposal:
    "You filed this proposal, so you cannot decide it. Another supervisor or an admin of your firm must decide it.",
  forbidden:
    "Your role does not allow deciding proposals. A supervisor or an admin of your firm decides them.",
  closed:
    "This proposal was already decided or has expired, so it cannot be decided again. The history tab shows its outcome.",
  adjusterInactive:
    "The requested adjuster is no longer active in this firm, so the proposal cannot be approved. Decline the proposal instead.",
  changedSince:
    "The inspection was moved after this proposal was filed, so nothing was changed. Decline the proposal, and file a new one if the change is still wanted.",
  slotTaken:
    "The requested adjuster already has an appointment at that time, so the change was not applied. Decline the proposal or ask for another time.",
  passkeyRequired:
    "This firm decides proposals with a passkey, so nothing was decided. Select Approve proposal or Decline proposal and confirm with your passkey.",
} as const;

/**
 * A different time that breaks one of the database's fixed limits is
 * refused with VL014, and the hint names the limit
 * (supabase/migrations/20261216120001_approve_a_different_time.sql).
 */
export const ALTERNATIVE_MESSAGES = {
  not_a_move:
    "A different time can only answer a request to move the inspection, so nothing was decided. Approve or decline the proposal instead.",
  different_length:
    "That time is not one of the open times offered for this inspection, so nothing was decided. Choose a time from the list.",
  not_whole_minute:
    "That time is not one of the open times offered for this inspection, so nothing was decided. Choose a time from the list.",
  same_time: "That is the inspection's current time, so nothing was decided. Choose another time or decline the proposal.",
  too_soon: "That time starts less than 2 hours from now, so nothing was decided. Choose a later time.",
  outside_policy:
    "That time is outside the firm's policy, so nothing was decided. Choose a time from the list, which holds only times within policy.",
  guidance: "That time breaks the firm's active guidance, so nothing was decided. Choose another time.",
  slot_taken: "The adjuster now has another visit at that time, so nothing was decided. Choose another time.",
  daily_limit:
    "The adjuster already has the firm's limit of visits on that day, so nothing was decided. Choose a time on another day.",
  adjuster_inactive:
    "The inspection's adjuster is no longer active in this firm, so no different time can be approved. Decline the proposal instead.",
  unreadable: "Choose one of the open times in the list, then select the button again. Nothing was decided.",
} as const;

const isAlternativeHint = (hint: string | null | undefined): hint is Exclude<keyof typeof ALTERNATIVE_MESSAGES, "unreadable"> =>
  typeof hint === "string" && hint !== "unreadable" && Object.hasOwn(ALTERNATIVE_MESSAGES, hint);

/**
 * proposal_decide refuses a self-decision with 42501 and the hint
 * own_proposal, a decided or expired proposal with VL003, a taken slot with
 * VL002 (23P01 when two writes race), and an approval for an adjuster who
 * is no longer active with P0001, keeping the proposal pending.
 */
export const classifyDecisionError = (error: DatabaseError): Refusal => {
  if (error.code === "P0002") return { kind: "missing" };
  if (error.code === "42501" && error.hint === "own_proposal") {
    return { kind: "forbidden", message: PROPOSAL_MESSAGES.ownProposal };
  }
  if (error.code === "42501" && error.hint === "passkey_required") {
    return { kind: "forbidden", message: PROPOSAL_MESSAGES.passkeyRequired };
  }
  if (error.code === "42501" && isSignoffHint(error.hint)) {
    return { kind: "forbidden", message: SIGNOFF_HINT_MESSAGES[error.hint] };
  }
  if (error.code === "42501") return { kind: "forbidden", message: PROPOSAL_MESSAGES.forbidden };
  if (error.code === "VL003") return { kind: "conflict", message: PROPOSAL_MESSAGES.closed };
  if (error.code === "VL015") return { kind: "conflict", message: PROPOSAL_MESSAGES.changedSince };
  if (error.hint === "adjuster_inactive") return { kind: "conflict", message: ALTERNATIVE_MESSAGES.adjuster_inactive };
  if (error.code === "VL014") {
    return { kind: "conflict", message: isAlternativeHint(error.hint) ? ALTERNATIVE_MESSAGES[error.hint] : ALTERNATIVE_MESSAGES.different_length };
  }
  if (error.code === "VL005") return { kind: "conflict", message: SIGNOFF_MESSAGES.challengeSpent };
  if (error.code === "VL006") return { kind: "conflict", message: SIGNOFF_MESSAGES.counterRollback };
  if (error.code === "VL007") return { kind: "conflict", message: SIGNOFF_MESSAGES.tooManyOpen };
  if (error.code === "55000") return { kind: "conflict", message: SIGNOFF_MESSAGES.notConfigured };
  if (error.code === "VL002" || error.code === "23P01") return { kind: "conflict", message: PROPOSAL_MESSAGES.slotTaken };
  if (/no longer an active adjuster/i.test(error.message)) {
    return { kind: "conflict", message: PROPOSAL_MESSAGES.adjusterInactive };
  }
  return { kind: "conflict", message: `The database refused this decision and changed nothing. It said: ${error.message}.` };
};

export const decideProposal = async (
  database: SupabaseClient,
  proposalId: string,
  decision: ProposalDecision,
): Promise<WriteOutcome> => {
  const { error } = await database.rpc("proposal_decide", { p_proposal_id: proposalId, p_decision: decision });
  return error ? { ok: false, refusal: classifyDecisionError(error) } : { ok: true };
};

// ------------------------------------------------------------ passkey sign-off

export const SIGNOFF_MESSAGES = {
  notConfigured:
    "Passkey sign-off is not set up on this server, so nothing was decided or saved. The service operator must set the passkey verifier key.",
  originMissing:
    "Passkey sign-off is not set up on this server, so nothing was decided or saved. The service operator must set APP_ORIGIN to the app's public address.",
  keyMismatch:
    "Passkey sign-off is set up wrongly on this server, so nothing was decided or saved. Your passkey was fine. The service operator can find the reason in the Worker's log.",
  tooManyOpen:
    "Too many sign-offs were started and not finished, so nothing was started. Wait two minutes and try again.",
  removeForbidden:
    "Only the person who added a passkey or an admin of the firm can remove it, so nothing changed.",
  alreadyRemoved: "That passkey was already removed, so nothing changed.",
  malformed:
    "The passkey response was incomplete, so nothing was decided or saved. Select the button again and follow your device's prompt.",
  notVerified:
    "Your passkey could not be verified, so nothing was decided or saved. Select the button again and use the passkey you registered for Visitline.",
  wrongOrigin:
    "The passkey response came from a different site address, so nothing was decided or saved. Open Visitline at its usual address and try again.",
  notVerifiedUser:
    "Your device did not confirm it was you with a PIN, fingerprint, or face, so nothing was decided or saved. Try again and complete that step.",
  counterRollback:
    "This passkey's signature counter went backwards, which can mean the passkey was copied. Nothing was decided. Register a new passkey and stop using this one.",
  unknownPasskey:
    "That passkey is not registered to you in this firm, so nothing was decided. Add a passkey on the Passkeys page, then try again.",
  challengeSpent:
    "This sign-off expired or was already used, so nothing was decided or saved. Start again from the beginning.",
  duplicatePasskey: "That passkey is already registered, so nothing was saved.",
  textSettingInvalid:
    "Enter a mobile number in international format, such as +15555550123, to turn on approval texts. Nothing was saved.",
} as const;

/** Refusals the passkey functions mark with a hint. */
export const SIGNOFF_HINT_MESSAGES = {
  passkey_missing:
    "You have no passkey registered in this firm, so you cannot approve or decline yet. Add one on the Passkeys page.",
  assertion_invalid: SIGNOFF_MESSAGES.notVerified,
  reauthentication_required:
    "Adding a passkey needs a sign-in from the last 30 minutes, so nothing was saved. Sign out, sign in again, and then add the passkey.",
  attestation_mismatch: SIGNOFF_MESSAGES.keyMismatch,
} as const;

const isSignoffHint = (hint: string | null | undefined): hint is keyof typeof SIGNOFF_HINT_MESSAGES =>
  typeof hint === "string" && Object.hasOwn(SIGNOFF_HINT_MESSAGES, hint);

export type SignoffProblemLike =
  | { kind: "not_configured"; problem: "verifier_key_missing" | "app_origin_missing" }
  | { kind: "malformed" }
  | { kind: "verification"; reason: string }
  | { kind: "unknown_passkey" }
  | { kind: "database"; error: DatabaseError };

/** The refusal for removing a passkey. */
export const classifyRemovalProblem = (problem: SignoffProblemLike): Refusal => {
  if (problem.kind !== "database") return classifySignoffProblem(problem);
  if (problem.error.code === "P0002") return { kind: "missing" };
  if (problem.error.code === "42501") return { kind: "forbidden", message: SIGNOFF_MESSAGES.removeForbidden };
  if (problem.error.code === "VL003") return { kind: "conflict", message: SIGNOFF_MESSAGES.alreadyRemoved };
  return { kind: "conflict", message: `The database refused this and changed nothing. It said: ${problem.error.message}.` };
};

/** The refusal for a passkey step that stopped. Database errors read like any decision's. */
export const classifySignoffProblem = (problem: SignoffProblemLike): Refusal => {
  switch (problem.kind) {
    case "not_configured":
      return {
        kind: "conflict",
        message: problem.problem === "app_origin_missing" ? SIGNOFF_MESSAGES.originMissing : SIGNOFF_MESSAGES.notConfigured,
      };
    case "malformed":
      return { kind: "invalid", message: SIGNOFF_MESSAGES.malformed };
    case "unknown_passkey":
      return { kind: "forbidden", message: SIGNOFF_MESSAGES.unknownPasskey };
    case "verification":
      if (problem.reason === "wrong_origin" || problem.reason === "wrong_relying_party" || problem.reason === "cross_origin") {
        return { kind: "forbidden", message: SIGNOFF_MESSAGES.wrongOrigin };
      }
      if (problem.reason === "user_not_verified") return { kind: "forbidden", message: SIGNOFF_MESSAGES.notVerifiedUser };
      if (problem.reason === "counter_rollback") return { kind: "conflict", message: SIGNOFF_MESSAGES.counterRollback };
      if (problem.reason === "malformed") return { kind: "invalid", message: SIGNOFF_MESSAGES.malformed };
      return { kind: "forbidden", message: SIGNOFF_MESSAGES.notVerified };
    case "database":
      if (problem.error.code === "23505") return { kind: "conflict", message: SIGNOFF_MESSAGES.duplicatePasskey };
      if (problem.error.code === "23514" && /approval_text_settings/.test(problem.error.message)) {
        return { kind: "invalid", message: SIGNOFF_MESSAGES.textSettingInvalid };
      }
      if (problem.error.code === "23514") {
        return { kind: "invalid", message: `The database refused this and saved nothing. It said: ${problem.error.message}.` };
      }
      return classifyDecisionError(problem.error);
  }
};

// ------------------------------------------------------------ handoffs

export const HANDOFF_MESSAGES = {
  forbidden:
    "Your role does not allow following up on handoffs. An admin, a supervisor, or an adjuster of your firm claims and closes them.",
  alreadyTaken: "This handoff was already claimed or closed, so nothing changed. The list shows its current status.",
  alreadyClosed: "This handoff is already closed, so nothing changed.",
} as const;

export const classifyHandoffError = (error: DatabaseError, action: HandoffAction): Refusal => {
  if (error.code === "P0002") return { kind: "missing" };
  if (error.code === "42501") return { kind: "forbidden", message: HANDOFF_MESSAGES.forbidden };
  if (error.code === "VL003") {
    return {
      kind: "conflict",
      message: action === "claim" ? HANDOFF_MESSAGES.alreadyTaken : HANDOFF_MESSAGES.alreadyClosed,
    };
  }
  return { kind: "conflict", message: `The database refused this change and changed nothing. It said: ${error.message}.` };
};

export const runHandoffAction = async (
  database: SupabaseClient,
  handoffId: string,
  action: HandoffAction,
): Promise<WriteOutcome> => {
  const { error } = await database.rpc(action === "claim" ? "handoff_claim" : "handoff_close", {
    p_handoff_id: handoffId,
  });
  return error ? { ok: false, refusal: classifyHandoffError(error, action) } : { ok: true };
};

// ------------------------------------------------------------ appointments

export const APPOINTMENT_MESSAGES = {
  forbidden: "Your role does not allow this change to an inspection. Ask a supervisor or an admin of your firm.",
  needsApproval:
    "This change needs a supervisor's approval, so nothing changed.",
  illegal: "This inspection cannot move to that status from its current one, so nothing changed.",
} as const;

const APPOINTMENT_FUNCTION: Readonly<Record<AppointmentAction, string>> = {
  confirm: "appointment_confirm",
  complete: "appointment_complete",
  cancel: "appointment_cancel",
};

export const classifyAppointmentError = (error: DatabaseError): Refusal => {
  if (error.code === "P0002") return { kind: "missing" };
  if (error.code === "42501") return { kind: "forbidden", message: APPOINTMENT_MESSAGES.forbidden };
  if (error.code === "VL001") return { kind: "conflict", message: APPOINTMENT_MESSAGES.needsApproval };
  if (/illegal status transition/i.test(error.message)) return { kind: "conflict", message: APPOINTMENT_MESSAGES.illegal };
  return { kind: "conflict", message: `The database refused this change and changed nothing. It said: ${error.message}.` };
};

export const runAppointmentAction = async (
  database: SupabaseClient,
  appointmentId: string,
  action: AppointmentAction,
): Promise<WriteOutcome> => {
  const { error } = await database.rpc(APPOINTMENT_FUNCTION[action], { p_appointment_id: appointmentId });
  return error ? { ok: false, refusal: classifyAppointmentError(error) } : { ok: true };
};

// ------------------------------------------------------------ firm policy

export const POLICY_MESSAGES = {
  forbidden: "Your role does not allow changing the firm's settings. An admin of your firm can change them.",
  lockedTopics:
    "Coverage, claim value, liability, and payment questions always go to a person. No firm setting can change that, so nothing was saved.",
  expiryNeverApproves:
    "A proposal that nobody decides in time is always declined. No firm setting can change that, so nothing was saved.",
  businessHours: "Business hours must end after they start. Choose a closing time later than the opening time.",
  quietHours: "Quiet hours must start and end at different times. Choose two different times.",
  deadlineDays: "The inspection deadline must be between 1 and 90 days. Enter a number in that range.",
  expiryMinutes: "The time to decide a proposal must be between 5 and 2,880 minutes. Enter a number in that range.",
  fixedLimit: "A fixed limit on the firm's settings refused this change, so nothing was saved.",
  missing: "This firm has no settings row yet, so there is nothing to change. Ask the service operator to create one.",
} as const;

/** Which CHECK on firm_policies refused the row, by the constraint name in the message. */
const CONSTRAINT_MESSAGES: readonly (readonly [RegExp, string])[] = [
  [/firm_policies_person_only_locked/, POLICY_MESSAGES.lockedTopics],
  [/firm_policies_expiry_never_approves/, POLICY_MESSAGES.expiryNeverApproves],
  [/firm_policies_business_hours/, POLICY_MESSAGES.businessHours],
  [/firm_policies_quiet_hours/, POLICY_MESSAGES.quietHours],
  [/inspection_deadline_days/, POLICY_MESSAGES.deadlineDays],
  [/proposal_expiry_minutes/, POLICY_MESSAGES.expiryMinutes],
];

/**
 * firm_policy_update refuses a caller without policies.update with 42501.
 * The CHECK constraints on firm_policies refuse a fixed limit or a value out
 * of range with 23514 and name themselves in the message.
 */
export const classifyPolicyError = (error: DatabaseError): Refusal => {
  if (error.code === "42501") return { kind: "forbidden", message: POLICY_MESSAGES.forbidden };
  if (error.code === "P0002") return { kind: "conflict", message: POLICY_MESSAGES.missing };
  if (error.code === "23514") {
    const named = CONSTRAINT_MESSAGES.find(([pattern]) => pattern.test(error.message));
    return { kind: "invalid", message: named ? named[1] : POLICY_MESSAGES.fixedLimit };
  }
  return { kind: "invalid", message: `The database refused these settings and saved nothing. It said: ${error.message}.` };
};

/** The values firm_policy_update takes, as the form sent them. */
export type PolicyUpdate = {
  inspectionDeadlineDays: number;
  businessHoursStart: string;
  businessHoursEnd: string;
  weekendsAllowed: boolean;
  adjusterChangeAllowed: boolean;
  quietHoursStart: string;
  quietHoursEnd: string;
  proposalExpiryMinutes: number;
  expiryOutcome: ProposalDecision;
  personOnlyTopics: RequestTopic[];
};

/** The values firm_reminder_settings_update takes, as the form sent them. */
export type ReminderSettingsUpdate = {
  enabled: boolean;
  leadHours: number;
  minLeadHours: number;
  maxAttempts: number;
  retryMinutes: number;
  channels: ("voice" | "sms")[];
};

export const REMINDER_SETTING_MESSAGES = {
  leads: "Reminders must start more hours before the visit than the minimum lead. Enter a larger lead time or a smaller minimum.",
  leadHours: "The lead time must be between 2 and 168 hours. Enter a number in that range.",
  minLeadHours: "The minimum lead must be between 1 and 48 hours. Enter a number in that range.",
  attempts: "Attempts must be between 1 and 5. Enter a number in that range.",
  retry: "The spacing between attempts must be between 30 and 1,440 minutes. Enter a number in that range.",
  channels: "Choose at least one channel for reminders.",
} as const;

const REMINDER_CONSTRAINTS: readonly (readonly [RegExp, string])[] = [
  [/firm_policies_reminder_leads/, REMINDER_SETTING_MESSAGES.leads],
  [/reminder_lead_hours/, REMINDER_SETTING_MESSAGES.leadHours],
  [/reminder_min_lead_hours/, REMINDER_SETTING_MESSAGES.minLeadHours],
  [/reminder_max_attempts/, REMINDER_SETTING_MESSAGES.attempts],
  [/reminder_retry_minutes/, REMINDER_SETTING_MESSAGES.retry],
  [/reminder_channels/, REMINDER_SETTING_MESSAGES.channels],
];

/** firm_reminder_settings_update refuses like firm_policy_update, and its CHECKs name themselves. */
export const classifyReminderSettingsError = (error: DatabaseError): Refusal => {
  if (error.code === "23514") {
    const named = REMINDER_CONSTRAINTS.find(([pattern]) => pattern.test(error.message));
    if (named) return { kind: "invalid", message: named[1] };
  }
  return classifyPolicyError(error);
};

export const updateReminderSettings = async (
  database: SupabaseClient,
  profile: FirmProfile,
  update: ReminderSettingsUpdate,
): Promise<WriteOutcome> => {
  const { error } = await database.rpc("firm_reminder_settings_update", {
    p_firm_id: profile.firm.id,
    p_enabled: update.enabled,
    p_lead_hours: update.leadHours,
    p_min_lead_hours: update.minLeadHours,
    p_max_attempts: update.maxAttempts,
    p_retry_minutes: update.retryMinutes,
    p_channels: update.channels,
  });
  return error ? { ok: false, refusal: classifyReminderSettingsError(error) } : { ok: true };
};

export const DAILY_VISITS_MESSAGES = {
  forbidden: "Your role does not allow changing the visits per adjuster per day. An admin of your firm changes it.",
  range: "Choose from 1 to 12 visits per adjuster per day. Nothing was saved.",
} as const;

/** Sets the visits per adjuster per day through firm_daily_visits_update. The database checks the role and the range. */
export const updateDailyVisits = async (database: SupabaseClient, profile: FirmProfile, visits: number): Promise<WriteOutcome> => {
  const { error } = await database.rpc("firm_daily_visits_update", { p_firm_id: profile.firm.id, p_visits: visits });
  if (!error) return { ok: true };
  if (error.code === "42501") return { ok: false, refusal: { kind: "forbidden", message: DAILY_VISITS_MESSAGES.forbidden } };
  if (error.code === "22023" || error.code === "23514") return { ok: false, refusal: { kind: "invalid", message: DAILY_VISITS_MESSAGES.range } };
  return { ok: false, refusal: classifyPolicyError(error) };
};

export const updateFirmPolicy = async (
  database: SupabaseClient,
  profile: FirmProfile,
  update: PolicyUpdate,
): Promise<WriteOutcome> => {
  const { error } = await database.rpc("firm_policy_update", {
    p_firm_id: profile.firm.id,
    p_inspection_deadline_days: update.inspectionDeadlineDays,
    p_business_hours_start: update.businessHoursStart,
    p_business_hours_end: update.businessHoursEnd,
    p_weekends_allowed: update.weekendsAllowed,
    p_adjuster_change_allowed: update.adjusterChangeAllowed,
    p_quiet_hours_start: update.quietHoursStart,
    p_quiet_hours_end: update.quietHoursEnd,
    p_proposal_expiry_minutes: update.proposalExpiryMinutes,
    p_expiry_outcome: update.expiryOutcome,
    p_person_only_topics: update.personOnlyTopics,
  });
  return error ? { ok: false, refusal: classifyPolicyError(error) } : { ok: true };
};
