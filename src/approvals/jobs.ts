// The approvals job, which the Worker's scheduled handler runs every
// minute (src/worker.ts, wrangler.toml). It runs on the job plane with a
// client the caller builds, never on a user's session.
//
// 1. Expire: proposals_expire_due marks every pending proposal past its
//    deadline as expired. Its default can only be decline, so the
//    inspection stays as booked.
// 2. Text: each approval text the database prepared when a proposal was
//    filed (approval_texts, one per person who turned texts on) is built
//    as an A2H AUTHORIZE request and its body goes to the text sender.
//
// Before each send the job claims the text, moving it from `prepared` to
// `sending` with the time in one update that only one run can win, so
// overlapping runs never send it twice. Right before the sender gets the
// text, the job marks that the send started. A text a run left in
// `sending` is swept on the cron (sends_sweep_stuck, src/reminders/
// stuck-sends.ts): one whose send never started goes back to `prepared`,
// and one whose send may have started is closed as failed, so it's never
// sent twice. Each text is its own A2H AUTHORIZE message, under the UUIDv7
// message id the database stored for it. Then it checks again that the
// proposal still waits, and that the recipient still has texts on, has the
// same number, and is still an active member whose role decides
// proposals. Anything else marks the text skipped with a reason code. A
// failed send stores the sender's error code, never its message. With no
// sender or no public origin configured, texts stay prepared and the run
// says how many it held.

import type { SupabaseClient } from "@supabase/supabase-js";

import { approvalRequestFor, type ProposalForA2h } from "./a2h-proposal";
import { uuidV7 } from "./types";

/** One outbound text. `to` is E.164. */
export type TextMessage = { to: string; body: string };

/**
 * The seam for sending a text. Tests pass a fake. No real sender is wired.
 * A failure carries a short code such as `invalid_number`, never the
 * provider's message, since that may echo the number or the text.
 */
export type TextSender = (message: TextMessage) => Promise<{ ok: true } | { ok: false; code: string }>;

/**
 * The cron in wrangler.toml that runs this job. The Worker's scheduled
 * handler runs the reset job for any other cron.
 */
export const APPROVAL_JOBS_CRON = "* * * * *";

/**
 * The text sender the Worker uses. None is wired: the project isn't
 * registered for carrier messaging, so texts stay prepared in the
 * database and nothing reaches a phone. Tests pass a fake to
 * runApprovalJobs.
 */
export const approvalTextSenderOf = (_environment: unknown): TextSender | null => null;

/** How many prepared texts one run takes on. */
export const TEXT_BATCH_LIMIT = 50;

/** Why a text was skipped or failed. Stored in approval_texts.detail. */
export const TEXT_REASONS = {
  proposalClosed: "proposal_closed",
  tooLate: "deadline_too_close",
  textsOff: "texts_off",
  numberChanged: "number_changed",
  notADecider: "not_a_decider",
  sendFailed: "send_failed",
  senderThrew: "sender_threw",
} as const;

const REASON_CODE = /^[a-z_]{1,40}$/;

export type ApprovalJobOutcome = {
  expired: number;
  texts: { sent: number; failed: number; skipped: number; held: number };
};

export type ApprovalJobOptions = {
  /** A client that may call proposals_expire_due and read approval_texts: the service role. */
  database: SupabaseClient;
  sender: TextSender | null;
  /** The app's public origin, for the link in each text. */
  appOrigin: string | null;
  now: Date;
  /** A new id for an A2H message whose row has none stored. A UUIDv7 by default. */
  newMessageId?: () => string;
  log?: (line: string) => void;
};

type TextRow = { id: string; firm_id: string; proposal_id: string; user_id: string; phone: string; a2h_message_id?: string | null };
type ProposalRow = ProposalForA2h & { status: string };
type FirmRow = { id: string; name: string; time_zone: string };

const must = <Value>(result: { data: Value | null; error: { message: string } | null }, what: string): Value => {
  if (result.error) throw new Error(`${what}: ${result.error.message}`);
  return result.data as Value;
};

/** Moves one text from prepared to sending. True only for the run that wins it. */
const claim = async (database: SupabaseClient, id: string): Promise<boolean> => {
  const rows = must(
    await database
      .from("approval_texts")
      .update({ status: "sending", claimed_at: new Date().toISOString() })
      .eq("id", id)
      .eq("status", "prepared")
      .select("id"),
    "approval_texts claim",
  ) as { id: string }[];
  return rows.length === 1;
};

/** Records that the sender is about to get the text. */
const markSendStarted = async (database: SupabaseClient, id: string, now: Date): Promise<void> => {
  const { error } = await database.from("approval_texts").update({ send_started_at: now.toISOString() }).eq("id", id).eq("status", "sending");
  if (error) throw new Error(`approval_texts send start: ${error.message}`);
};

const settle = async (
  database: SupabaseClient,
  id: string,
  status: "sent" | "failed" | "skipped",
  reason: string | null,
  now: Date,
): Promise<void> => {
  const { error } = await database
    .from("approval_texts")
    .update({
      status,
      detail: reason === null ? null : REASON_CODE.test(reason) ? reason : TEXT_REASONS.sendFailed,
      sent_at: status === "sent" ? now.toISOString() : null,
    })
    .eq("id", id)
    .eq("status", "sending");
  if (error) throw new Error(`approval_texts update: ${error.message}`);
};

/** Why the recipient should no longer get this text, or null when they still should. */
const recipientProblem = async (database: SupabaseClient, text: TextRow): Promise<string | null> => {
  const settings = must(
    await database
      .from("approval_text_settings")
      .select("phone, texts_enabled")
      .eq("firm_id", text.firm_id)
      .eq("user_id", text.user_id),
    "approval_text_settings",
  ) as { phone: string | null; texts_enabled: boolean }[];
  const setting = settings[0];
  if (!setting || !setting.texts_enabled) return TEXT_REASONS.textsOff;
  if (setting.phone !== text.phone) return TEXT_REASONS.numberChanged;
  const memberships = must(
    await database.from("memberships").select("role").eq("firm_id", text.firm_id).eq("user_id", text.user_id).eq("active", true),
    "memberships",
  ) as { role: string }[];
  if (memberships.length === 0) return TEXT_REASONS.notADecider;
  const grants = must(
    await database
      .from("role_permissions")
      .select("role")
      .in("role", memberships.map((membership) => membership.role))
      .eq("permission", "proposals.decide"),
    "role_permissions",
  ) as { role: string }[];
  return grants.length > 0 ? null : TEXT_REASONS.notADecider;
};

export const deliverApprovalTexts = async (options: ApprovalJobOptions): Promise<ApprovalJobOutcome["texts"]> => {
  const { database, now } = options;
  const counts = { sent: 0, failed: 0, skipped: 0, held: 0 };
  const texts = must(
    await database
      .from("approval_texts")
      .select("id, firm_id, proposal_id, user_id, phone, a2h_message_id")
      .eq("status", "prepared")
      .order("created_at", { ascending: true })
      .limit(TEXT_BATCH_LIMIT),
    "approval_texts",
  ) as TextRow[];
  if (texts.length === 0) return counts;
  if (!options.sender || !options.appOrigin) {
    counts.held = texts.length;
    options.log?.(`approvals: held ${counts.held} prepared texts because ${options.sender ? "APP_ORIGIN is not set" : "no text sender is configured"}`);
    return counts;
  }
  const sender = options.sender;
  const appOrigin = options.appOrigin;

  const proposals = must(
    await database
      .from("proposals")
      .select("id, firm_id, change, requested_starts_at, rules, evidence, recommendation, expires_at, default_outcome, status")
      .in("id", [...new Set(texts.map((text) => text.proposal_id))]),
    "proposals",
  ) as ProposalRow[];
  const firms = must(
    await database.from("firms").select("id, name, time_zone").in("id", [...new Set(texts.map((text) => text.firm_id))]),
    "firms",
  ) as FirmRow[];
  const proposalById = new Map(proposals.map((proposal) => [proposal.id, proposal]));
  const firmById = new Map(firms.map((firm) => [firm.id, firm]));

  for (const text of texts) {
    if (!(await claim(database, text.id))) continue;
    const skip = async (reason: string) => {
      await settle(database, text.id, "skipped", reason, now);
      counts.skipped += 1;
    };
    const proposal = proposalById.get(text.proposal_id);
    const firm = firmById.get(text.firm_id);
    if (!proposal || !firm || proposal.status !== "pending" || Date.parse(proposal.expires_at) <= now.getTime()) {
      await skip(TEXT_REASONS.proposalClosed);
      continue;
    }
    const problem = await recipientProblem(database, text);
    if (problem) {
      await skip(problem);
      continue;
    }
    const request = approvalRequestFor({
      proposal,
      firm: { id: firm.id, name: firm.name, timeZone: firm.time_zone },
      recipient: { userId: text.user_id, phone: text.phone },
      appOrigin,
      messageId: text.a2h_message_id ?? options.newMessageId?.() ?? uuidV7(),
      now,
    });
    if (!request.ok) {
      await skip(TEXT_REASONS.tooLate);
      continue;
    }
    // From here a text may reach a phone, so a run that stops now leaves
    // it to be closed as failed by the sweep, never sent again.
    await markSendStarted(database, text.id, now);
    let outcome: { ok: true } | { ok: false; code: string };
    try {
      outcome = await sender({ to: text.phone, body: request.value.render.body });
    } catch {
      outcome = { ok: false, code: TEXT_REASONS.senderThrew };
    }
    await settle(database, text.id, outcome.ok ? "sent" : "failed", outcome.ok ? null : outcome.code, now);
    if (outcome.ok) counts.sent += 1;
    else counts.failed += 1;
  }
  return counts;
};

/** Expires due proposals, then delivers prepared approval texts. */
export const runApprovalJobs = async (options: ApprovalJobOptions): Promise<ApprovalJobOutcome> => {
  const expired = must(await options.database.rpc("proposals_expire_due"), "proposals_expire_due") as number;
  const texts = await deliverApprovalTexts(options);
  options.log?.(
    `approvals: expired ${expired}, texts sent ${texts.sent}, failed ${texts.failed}, skipped ${texts.skipped}, held ${texts.held}`,
  );
  return { expired, texts };
};
