// The meter for one conversation. The platform blueprint's turn handler
// calls it as the conversation happens: once for each model call with the
// usage the provider reported, once for each text in and out, and once for
// each Twilio Conversation Memory recall. finish() turns it into the usage
// and timing a receipt holds.
//
// Unknown stays unknown. A cache figure is known only when every model call
// in the conversation reported it. One call that didn't makes the whole
// conversation's figure null, so the receipt is partial, where adding the
// calls that did report would quietly count the missing one as 0.

import type { ConversationUsage } from "./costs";

/** Usage as the Anthropic Messages API reports it. input_tokens there leaves out the cache's reads and writes. */
export type ProviderUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
};

export const OUTCOMES = ["confirmed", "rescheduled", "cancelled", "handed_to_person", "no_action"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** A saved appointment is one the assistant kept on the calendar: confirmed, or moved to a time that works. */
export const savesAppointment = (outcome: Outcome): boolean => outcome === "confirmed" || outcome === "rescheduled";

export type ConversationTiming = {
  startedAt: string;
  endedAt: string;
  turns: number;
  /** Time spent waiting on the model, summed over every call. */
  modelMs: number;
};

export type MeteredConversation = { usage: ConversationUsage; timing: ConversationTiming };

// SMS segments, estimated from the text. The encodings come from 3GPP TS
// 23.038, section 6.2.1 (the GSM 7-bit default alphabet) and section
// 6.2.1.1 (its extension table). The segment sizes come from Twilio's
// "What is the SMS character limit?" page,
// https://www.twilio.com/docs/glossary/what-sms-character-limit.
//
// 1. Text made only of the basic set and the extension table is GSM-7. One
//    character outside them makes the whole message UCS-2.
// 2. In GSM-7, a basic character takes one place and an extension
//    character takes two (an escape and the character).
// 3. GSM-7 fits 160 places in one segment, and 153 in each segment of a
//    longer message. An extension character is never split across two.
// 4. In UCS-2, each UTF-16 code unit takes one place, so most emoji take two.
// 5. UCS-2 fits 70 places in one segment, and 67 in each segment of a
//    longer message. A surrogate pair is never split across two.
//
// Twilio's own count can differ, for example when Smart Encoding replaces a
// character before sending.

/** The GSM-7 basic set in code order, without the escape at 0x1B. */
const GSM7_BASIC: ReadonlySet<string> = new Set(
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà",
);

/** The extension table: form feed, ^ { } \ [ ~ ] | and the euro sign. */
const GSM7_EXTENSION: ReadonlySet<string> = new Set("\f^{}\\[~]|€");

const SEGMENT_PLACES = { gsm7: { single: 160, split: 153 }, ucs2: { single: 70, split: 67 } } as const;

/** Fills segments of `size` places in order, moving a character that doesn't fit whole to the next one. */
const segmentsOf = (places: readonly number[], size: number): number => {
  let segments = 1;
  let used = 0;
  for (const place of places) {
    if (used + place > size) {
      segments += 1;
      used = 0;
    }
    used += place;
  }
  return segments;
};

/** SMS segments for a text. 0 for an empty text. */
export const estimateSegments = (text: string): number => {
  if (text.length === 0) return 0;
  const characters = [...text];
  const encoding = characters.every((character) => GSM7_BASIC.has(character) || GSM7_EXTENSION.has(character)) ? "gsm7" : "ucs2";
  const places = characters.map((character) => (encoding === "gsm7" ? (GSM7_EXTENSION.has(character) ? 2 : 1) : character.length));
  const total = places.reduce((sum, place) => sum + place, 0);
  const sizes = SEGMENT_PLACES[encoding];
  return total <= sizes.single ? 1 : segmentsOf(places, sizes.split);
};

/** Characters as Unicode code points, so an emoji counts once. */
export const characterCount = (text: string): number => [...text].length;

const sumKnown = (total: number | null, next: number | null | undefined): number | null =>
  total === null || next === null || next === undefined ? null : total + next;

export const createMeter = (input: { modelName: string; startedAt: Date }) => {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens: number | null = 0;
  let cacheWriteTokens: number | null = 0;
  let outboundSegments = 0;
  let inboundSegments: number | null = 0;
  let orchestratorCharacters: number | null = 0;
  let memoryRecalls = 0;
  let turns = 0;
  let modelMs = 0;
  return {
    modelCall: (usage: ProviderUsage, milliseconds: number): void => {
      inputTokens += usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
      outputTokens += usage.output_tokens;
      cacheReadTokens = sumKnown(cacheReadTokens, usage.cache_read_input_tokens);
      cacheWriteTokens = sumKnown(cacheWriteTokens, usage.cache_creation_input_tokens);
      modelMs += milliseconds;
    },
    /** An inbound text. Pass null when the channel doesn't have the text, and the figures it feeds become unknown. */
    inboundText: (text: string | null): void => {
      turns += 1;
      inboundSegments = sumKnown(inboundSegments, text === null ? null : estimateSegments(text));
      orchestratorCharacters = sumKnown(orchestratorCharacters, text === null ? null : characterCount(text));
    },
    outboundText: (text: string): void => {
      outboundSegments += estimateSegments(text);
      orchestratorCharacters = sumKnown(orchestratorCharacters, characterCount(text));
    },
    memoryRecall: (): void => {
      memoryRecalls += 1;
    },
    finish: (endedAt: Date): MeteredConversation => ({
      usage: { modelName: input.modelName, inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, outboundSegments, inboundSegments, orchestratorCharacters, memoryRecalls },
      timing: { startedAt: input.startedAt.toISOString(), endedAt: endedAt.toISOString(), turns, modelMs },
    }),
  };
};
