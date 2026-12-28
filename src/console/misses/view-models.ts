// Pure functions from what misses_read returns to the Misses page's model.
//
// A miss is one of the kinds in src/domain/misses.ts. The receipts are
// grouped into conversations with the rule the Conversations page uses
// (groupConversations in src/domain/outcomes.ts), so each miss links to
// the same conversation there, and a handoff links to its row on the
// Handoffs page. Nothing here reads or shows what anyone said: the rows
// hold names, claim numbers, times, outcomes, and signal counts.

import { isReceiptSignal, MISS_KINDS, type MissKind, type ReceiptSignal } from "../../domain/misses";
import { CONVERSATION_GAP_HOURS, groupConversations, localDay, type ReceiptOutcome } from "../../domain/outcomes";
import type { MemberRole } from "../../domain/roles";
import { formatLocalDate, formatWhen } from "../format";
import { CHANNEL } from "../labels";
import { CONVERSATION_DAYS } from "../view-models";

/**
 * The roles that read the Misses page. misses_read checks the same list in
 * the database and refuses anyone else with 42501, and row-level security
 * gives receipt_signals to the same two roles.
 */
export const MISSES_READ_ROLES: readonly MemberRole[] = ["admin", "supervisor"];

export const canReadMisses = (role: MemberRole): boolean => MISSES_READ_ROLES.includes(role);

/** One receipt as misses_read returns it. */
export type MissReceiptRow = {
  id: string;
  created_at: string;
  channel: "sms" | "voice";
  outcome: ReceiptOutcome;
  policyholder_id: string;
  policyholder_name: string;
  claim_number: string;
  signals: Record<string, number>;
};

/** One handoff with the reason unclear, as misses_read returns it. */
export type MissHandoffRow = {
  id: string;
  created_at: string;
  channel: "sms" | "voice";
  status: "open" | "claimed" | "closed";
  policyholder_id: string;
  policyholder_name: string;
  claim_number: string | null;
};

export type MissesPayload = {
  from: string;
  to: string;
  time_zone: string;
  receipts: MissReceiptRow[];
  handoffs: MissHandoffRow[];
  truncated: boolean;
};

export type MissKindLabel = { label: string; short: string; description: string };

export const MISS_KIND_LABEL: Record<MissKind, MissKindLabel> = {
  unclear_handoff: {
    label: "Handed off as unclear",
    short: "Unclear handoff",
    description: "The request was still unclear after a clarifying question, so the assistant handed the conversation to a person.",
  },
  reply_replaced: {
    label: "Reply replaced",
    short: "Replaced",
    description: "A screen stopped the model's reply, and the person got a fixed reply in its place.",
  },
  unclear_turn: {
    label: "Asked again",
    short: "Asked again",
    description: "The assistant could not tell what the person wanted and asked a clarifying question.",
  },
  code_reading_missed: {
    label: "Sent to the model instead of read in code",
    short: "Model instead of code",
    description:
      "A plain yes, a choice of an offered time, or a request for open times reached the model because the code did not read it.",
  },
  ended_without_action: {
    label: "Ended with nothing done",
    short: "Nothing done",
    description:
      "Nothing was confirmed, moved, proposed, or handed off, and the person never said they were done. A text conversation counts after 24 hours with no new message.",
  },
  turn_too_slow: {
    label: "Turn time limit",
    short: "Turn limit",
    description: "A turn on a call took too long, so the call stopped waiting and handed the caller to a person.",
  },
  call_time_limit: {
    label: "Call length cap",
    short: "Call cap",
    description: "A call reached its length limit and the assistant ended it.",
  },
};

/** The receipt signals that are misses on their own. conversation_closed is not one. */
const SIGNAL_KINDS: Partial<Record<ReceiptSignal, MissKind>> = {
  reply_replaced: "reply_replaced",
  unclear_turn: "unclear_turn",
  code_reading_missed: "code_reading_missed",
  turn_too_slow: "turn_too_slow",
  call_time_limit: "call_time_limit",
};

/** Outcomes that changed nothing. */
const NOTHING_DONE: ReadonlySet<ReceiptOutcome> = new Set(["no_action", "abandoned"]);

/** How far a handoff can be from its conversation's receipts and still belong to it. */
const HANDOFF_WINDOW_MS = 10 * 60_000;

/** One miss, or several of one kind on one receipt. */
export type MissEvent = {
  kind: MissKind;
  count: number;
  /** The firm-local day, YYYY-MM-DD. */
  day: string;
  at: string;
  channel: "sms" | "voice";
  policyholderName: string;
  claimNumber: string | null;
  /** The first receipt of the conversation, the Conversations page's key. Null for a handoff no receipt matches. */
  conversationKey: string | null;
  /** When the conversation's first receipt was written. */
  conversationStartedAt: string | null;
  handoff: { id: string; status: MissHandoffRow["status"] } | null;
};

type Conversation = { key: string; receipts: MissReceiptRow[] };

const conversationsOf = (receipts: readonly MissReceiptRow[]): Conversation[] =>
  groupConversations(
    receipts.map((receipt) => ({ ...receipt, firmId: "firm", policyholderId: receipt.policyholder_id, channel: receipt.channel, createdAt: receipt.created_at })),
  ).map((group) => ({ key: group[0]!.id, receipts: group }));

/** Every miss in the payload, whatever its day. The model keeps the ones in the range. */
export const missEvents = (payload: MissesPayload, now: Date): MissEvent[] => {
  const zone = payload.time_zone;
  const conversations = conversationsOf(payload.receipts);
  const events: MissEvent[] = [];
  for (const conversation of conversations) {
    const first = conversation.receipts[0]!;
    const last = conversation.receipts[conversation.receipts.length - 1]!;
    const base = {
      channel: first.channel,
      policyholderName: first.policyholder_name,
      claimNumber: first.claim_number,
      conversationKey: conversation.key,
      conversationStartedAt: first.created_at,
      handoff: null,
    };
    for (const receipt of conversation.receipts) {
      for (const [name, count] of Object.entries(receipt.signals)) {
        const kind = isReceiptSignal(name) ? SIGNAL_KINDS[name] : undefined;
        if (!kind || !Number.isInteger(count) || count <= 0) continue;
        events.push({ ...base, kind, count, day: localDay(receipt.created_at, zone), at: receipt.created_at });
      }
    }
    const nothingDone = conversation.receipts.every((receipt) => NOTHING_DONE.has(receipt.outcome));
    const closed = conversation.receipts.some((receipt) => (receipt.signals["conversation_closed"] ?? 0) > 0);
    const ended = first.channel === "voice" || now.getTime() - Date.parse(last.created_at) > CONVERSATION_GAP_HOURS * 3_600_000;
    if (nothingDone && !closed && ended) {
      events.push({ ...base, kind: "ended_without_action", count: 1, day: localDay(last.created_at, zone), at: last.created_at });
    }
  }
  for (const handoff of payload.handoffs) {
    const at = Date.parse(handoff.created_at);
    const conversation = conversations.find((candidate) => {
      const first = candidate.receipts[0]!;
      const last = candidate.receipts[candidate.receipts.length - 1]!;
      return (
        first.policyholder_id === handoff.policyholder_id &&
        first.channel === handoff.channel &&
        at >= Date.parse(first.created_at) - HANDOFF_WINDOW_MS &&
        at <= Date.parse(last.created_at) + HANDOFF_WINDOW_MS
      );
    });
    events.push({
      kind: "unclear_handoff",
      count: 1,
      day: localDay(handoff.created_at, zone),
      at: handoff.created_at,
      channel: handoff.channel,
      policyholderName: handoff.policyholder_name,
      claimNumber: handoff.claim_number,
      conversationKey: conversation?.key ?? null,
      conversationStartedAt: conversation?.receipts[0]!.created_at ?? null,
      handoff: { id: handoff.id, status: handoff.status },
    });
  }
  return events;
};

export type KindTotal = { kind: MissKind; label: string; description: string; count: number; conversations: number };

export type DayRow = { day: string; label: string; counts: Record<MissKind, number>; total: number };

export type MissEntry = {
  id: string;
  policyholderName: string;
  claimNumber: string | null;
  channel: string;
  when: string;
  count: number;
  conversationHref: string | null;
  handoffHref: string | null;
};

export type KindSection = { kind: MissKind; label: string; description: string; entries: MissEntry[] };

export type MissesModel = {
  from: string;
  to: string;
  fromLabel: string;
  toLabel: string;
  total: number;
  totals: KindTotal[];
  days: DayRow[];
  sections: KindSection[];
  truncated: boolean;
};

const zeroCounts = (): Record<MissKind, number> =>
  Object.fromEntries(MISS_KINDS.map((kind) => [kind, 0])) as Record<MissKind, number>;

const dayLabel = (day: string): string => {
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
  return formatLocalDate({ year, month, day: date });
};

/** The conversation's place on the Conversations page, while that page still lists it. */
const conversationHref = (event: MissEvent, now: Date): string | null =>
  event.conversationKey !== null &&
  event.conversationStartedAt !== null &&
  Date.parse(event.conversationStartedAt) >= now.getTime() - CONVERSATION_DAYS * 86_400_000
    ? `/console/conversations#conversation-${event.conversationKey}`
    : null;

const handoffHref = (event: MissEvent): string | null =>
  event.handoff ? `/console/handoffs?status=${event.handoff.status}#handoff-${event.handoff.id}` : null;

/** The page's model: counts by kind and by day in the range, and the conversations behind each count. */
export const buildMisses = (payload: MissesPayload, now: Date): MissesModel => {
  const zone = payload.time_zone;
  const events = missEvents(payload, now).filter((event) => event.day >= payload.from && event.day <= payload.to);

  const totals = MISS_KINDS.map((kind): KindTotal => {
    const ofKind = events.filter((event) => event.kind === kind);
    const groups = new Set(ofKind.map((event) => event.conversationKey ?? `handoff-${event.handoff?.id ?? ""}`));
    return { kind, ...MISS_KIND_LABEL[kind], count: ofKind.reduce((sum, event) => sum + event.count, 0), conversations: groups.size };
  });

  const byDay = new Map<string, Record<MissKind, number>>();
  for (const event of events) {
    const counts = byDay.get(event.day) ?? zeroCounts();
    counts[event.kind] += event.count;
    byDay.set(event.day, counts);
  }
  const days = [...byDay.entries()]
    .sort(([left], [right]) => right.localeCompare(left))
    .map(([day, counts]): DayRow => ({ day, label: dayLabel(day), counts, total: MISS_KINDS.reduce((sum, kind) => sum + counts[kind], 0) }));

  const sections = MISS_KINDS.flatMap((kind): KindSection[] => {
    const grouped = new Map<string, MissEvent[]>();
    for (const event of events.filter((candidate) => candidate.kind === kind)) {
      const key = event.handoff ? `handoff-${event.handoff.id}` : `conversation-${event.conversationKey ?? ""}`;
      grouped.set(key, [...(grouped.get(key) ?? []), event]);
    }
    if (grouped.size === 0) return [];
    const entries = [...grouped.entries()]
      .map(([id, group]): MissEntry & { latest: string } => {
        const latest = group.reduce((newest, event) => (event.at > newest.at ? event : newest), group[0]!);
        return {
          id,
          latest: latest.at,
          policyholderName: latest.policyholderName,
          claimNumber: latest.claimNumber,
          channel: CHANNEL[latest.channel],
          when: formatWhen(latest.at, zone),
          count: group.reduce((sum, event) => sum + event.count, 0),
          conversationHref: conversationHref(latest, now),
          handoffHref: handoffHref(latest),
        };
      })
      .sort((left, right) => right.latest.localeCompare(left.latest))
      .map(({ latest: _latest, ...entry }) => entry);
    return [{ kind, ...MISS_KIND_LABEL[kind], entries }];
  });

  return {
    from: payload.from,
    to: payload.to,
    fromLabel: dayLabel(payload.from),
    toLabel: dayLabel(payload.to),
    total: totals.reduce((sum, total) => sum + total.count, 0),
    totals,
    days,
    sections,
    truncated: payload.truncated,
  };
};
