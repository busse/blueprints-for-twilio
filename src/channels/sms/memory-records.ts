// An in-memory ConversationRecords for unit tests and the Workers-runtime
// test, bound to one firm the way the Supabase records are bound to one
// agent session. It follows the same claim rules as inbound_event_claim,
// except that it has no lease: an event left in processing stays there.
//
// Conversations and unmatched handoffs follow channel_conversation_record
// and handoff_record_unmatched. Several firms' records can share one
// conversation registry, so a conversation id one firm recorded is refused
// for another, as the database's unique index refuses it.

import { UNMATCHED_HANDOFF_WINDOW_HOURS } from "../../domain/handoffs";
import type { ReceiptData } from "../../agent/turn";
import type { ChannelConversation, ConversationRecords } from "./records";
import { CONVERSATION_ID_PATTERN, fromStoredState, toStoredState, type StoredState } from "./records";

/** Conversation id to the firm id that recorded it, shared between firms in a test. */
export type ConversationRegistry = Map<string, string>;

export type MemoryUnmatchedHandoff = { phone: string; channel: "sms" | "voice"; summary: string; createdAt: string };

export type MemoryRecords = {
  records: ConversationRecords;
  events: Map<string, { status: "processing" | "completed"; outcome: string | null }>;
  states: Map<string, StoredState & { appointment_id: string | null }>;
  receipts: ReceiptData[];
  /** This firm's conversations, in the order first recorded. */
  conversations: (ChannelConversation & { lastSeenCount: number })[];
  unmatchedHandoffs: MemoryUnmatchedHandoff[];
};

export const createMemoryRecords = (options: {
  firmId: string;
  conversationRegistry?: ConversationRegistry;
  /** Numbers that belong to a policyholder in this firm. */
  policyholderPhones?: readonly string[];
  clock?: () => Date;
}): MemoryRecords => {
  const events: MemoryRecords["events"] = new Map();
  const states: MemoryRecords["states"] = new Map();
  const receipts: ReceiptData[] = [];
  const conversations: MemoryRecords["conversations"] = [];
  const unmatchedHandoffs: MemoryUnmatchedHandoff[] = [];
  const registry: ConversationRegistry = options.conversationRegistry ?? new Map();
  const clock = options.clock ?? (() => new Date());
  return {
    events,
    states,
    receipts,
    conversations,
    unmatchedHandoffs,
    records: {
      claimEvent: async (eventId) => {
        const existing = events.get(eventId);
        if (!existing) {
          events.set(eventId, { status: "processing", outcome: null });
          return "claimed";
        }
        return existing.status === "completed" ? "duplicate" : "in_progress";
      },
      completeEvent: async (eventId, outcome) => {
        const existing = events.get(eventId);
        if (!existing || existing.status !== "processing") throw new Error("inbound event not found");
        events.set(eventId, { status: "completed", outcome });
      },
      loadState: async (senderPhone) => {
        const stored = states.get(senderPhone);
        return stored ? fromStoredState(stored) : null;
      },
      saveState: async (senderPhone, state) => {
        states.set(senderPhone, { ...toStoredState(state), appointment_id: state.appointmentId });
      },
      recordReceipt: async (receipt) => {
        if (receipt.firmId !== options.firmId) throw new Error("the receipt belongs to another firm");
        if (receipt.appointmentId === null && receipt.claimId === null) return "skipped";
        receipts.push(receipt);
        return "recorded";
      },
      recordConversation: async (conversation) => {
        if (!CONVERSATION_ID_PATTERN.test(conversation.conversationId)) throw new Error("the conversation id is malformed");
        const owner = registry.get(conversation.conversationId);
        if (owner !== undefined && owner !== options.firmId) return "another_firm";
        const existing = conversations.find((candidate) => candidate.conversationId === conversation.conversationId);
        if (existing) {
          existing.lastSeenCount += 1;
          return "seen";
        }
        registry.set(conversation.conversationId, options.firmId);
        conversations.push({ ...conversation, lastSeenCount: 0 });
        return "recorded";
      },
      recordUnmatchedHandoff: async (handoff) => {
        if ((options.policyholderPhones ?? []).includes(handoff.phone)) return "known_number";
        const now = clock();
        const windowStart = now.getTime() - UNMATCHED_HANDOFF_WINDOW_HOURS * 60 * 60 * 1000;
        const recent = unmatchedHandoffs.some(
          (existing) => existing.phone === handoff.phone && new Date(existing.createdAt).getTime() > windowStart,
        );
        if (recent) return "recent";
        unmatchedHandoffs.push({ ...handoff, createdAt: now.toISOString() });
        return "recorded";
      },
    },
  };
};
