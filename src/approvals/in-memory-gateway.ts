// An ApprovalGateway that keeps interactions in a Map, for tests and local
// development. It delivers nothing and starts no timers. A request moves
// to SENT (INFORM) or WAITING_INPUT (COLLECT and AUTHORIZE) as soon as it
// is accepted, and expiry is applied whenever a caller passes a time past
// the deadline.

import type { ApprovalGateway } from "./gateway";
import {
  applyResponse,
  cancelInteraction,
  createInteraction,
  markSent,
  markWaitingInput,
  refreshExpiry,
  toStatus,
  type Interaction,
} from "./lifecycle";
import { TTL_SECONDS_DEFAULT, type IntentAccepted, type IntentRequest, type Result } from "./types";

/** The spec's default idempotency window for `message_id`. */
export const IDEMPOTENCY_WINDOW_SECONDS = 3600;

export type InMemoryGatewayOptions = {
  /** Returns a new interaction id for each accepted request. Defaults to UUIDv7. */
  readonly createInteractionId?: (now: Date) => string;
};

export type InMemoryGateway = ApprovalGateway & {
  /** Every interaction, request included, for inspection in tests. */
  readonly listInteractions: () => readonly Interaction[];
};

/** Builds a UUIDv7 from a time and 10 random bytes (RFC 9562). */
export const uuidVersion7 = (now: Date, randomBytes: Uint8Array): string => {
  if (randomBytes.length < 10) throw new RangeError("uuidVersion7 needs 10 random bytes");
  const bytes = new Uint8Array(16);
  let milliseconds = now.getTime();
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = milliseconds % 256;
    milliseconds = Math.floor(milliseconds / 256);
  }
  bytes.set(randomBytes.subarray(0, 10), 6);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const randomUuidVersion7 = (now: Date): string =>
  uuidVersion7(now, crypto.getRandomValues(new Uint8Array(10)));

const notFound = (interactionId: string): Result<never> => ({
  ok: false,
  error: { code: "ERR.INVALID_REQUEST", message: `No interaction ${interactionId}` },
});

export const createInMemoryGateway = (options: InMemoryGatewayOptions = {}): InMemoryGateway => {
  const createInteractionId = options.createInteractionId ?? randomUuidVersion7;
  const interactions = new Map<string, Interaction>();
  const seenMessages = new Map<string, { interactionId: string; seenAt: number }>();

  const accepted = (interaction: Interaction, duplicate: boolean): IntentAccepted => ({
    interaction_id: interaction.interaction_id,
    state: interaction.state,
    created_at: interaction.created_at,
    ttl_sec: interaction.request.ttl_sec ?? TTL_SECONDS_DEFAULT,
    ...(duplicate ? { duplicate: true } : {}),
  });

  const lookUp = (interactionId: string, now: Date): Interaction | undefined => {
    const stored = interactions.get(interactionId);
    if (stored === undefined) return undefined;
    const refreshed = refreshExpiry(stored, now);
    if (refreshed !== stored) interactions.set(interactionId, refreshed);
    return refreshed;
  };

  const accept = async (request: IntentRequest, now: Date): Promise<Result<IntentAccepted>> => {
    const seen = seenMessages.get(request.message_id);
    if (seen !== undefined && now.getTime() - seen.seenAt < IDEMPOTENCY_WINDOW_SECONDS * 1000) {
      const original = lookUp(seen.interactionId, now);
      if (original !== undefined) return { ok: true, value: accepted(original, true) };
    }

    const created = createInteraction(request, request.interaction_id ?? createInteractionId(now), now);
    if (!created.ok) return created;
    if (interactions.has(created.value.interaction_id)) {
      return {
        ok: false,
        error: { code: "ERR.CONFLICT", message: "interaction_id is already in use" },
      };
    }
    const sent = markSent(created.value, now);
    if (!sent.ok) return sent;
    const current = request.type === "INFORM" ? sent : markWaitingInput(sent.value, now);
    if (!current.ok) return current;

    interactions.set(current.value.interaction_id, current.value);
    seenMessages.set(request.message_id, {
      interactionId: current.value.interaction_id,
      seenAt: now.getTime(),
    });
    return { ok: true, value: accepted(current.value, false) };
  };

  return {
    sendInform: (request, now) => accept(request, now),
    sendCollect: (request, now) => accept(request, now),
    requestAuthorization: (request, now) => accept(request, now),

    getStatus: async (interactionId, now) => {
      const interaction = lookUp(interactionId, now);
      return interaction === undefined
        ? notFound(interactionId)
        : { ok: true, value: toStatus(interaction) };
    },

    cancel: async (interactionId, now) => {
      const interaction = lookUp(interactionId, now);
      if (interaction === undefined) return notFound(interactionId);
      const cancelled = cancelInteraction(interaction, now);
      if (!cancelled.ok) return cancelled;
      interactions.set(interactionId, cancelled.value);
      return {
        ok: true,
        value: { success: true, message: "Interaction cancelled", state: "CANCELLED" },
      };
    },

    recordResponse: async (answer, now) => {
      const interaction = lookUp(answer.interaction_id, now);
      if (interaction === undefined) return notFound(answer.interaction_id);
      const answered = applyResponse(interaction, answer, now);
      if (!answered.ok) return answered;
      interactions.set(answer.interaction_id, answered.value);
      return { ok: true, value: toStatus(answered.value) };
    },

    listInteractions: () => Array.from(interactions.values()),
  };
};
