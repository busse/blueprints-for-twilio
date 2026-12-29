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

/** These were in this file before version 0.3.0, so an older import still works. A new copy can leave this line out. */
export { OUTCOMES, isSuccess as savesAppointment, type Outcome } from "./outcomes";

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

/** A meter's running figures between two texts: plain data, so it can be saved as JSON. It holds no message text and no phone number. */
export type RunningFigures = ConversationUsage & Omit<ConversationTiming, "endedAt">;

/** Pass false if your project doesn't use Twilio Conversation Orchestrator. Its characters are then no longer counted. A conversation already open keeps what it has. */
export type MeterOptions = { usesConversationOrchestrator?: boolean };

/** Every figure known, at 0. Or, for a conversation that was already open when metering began, every usage figure unknown. */
export const firstFigures = (input: { modelName: string; startedAt: Date; earlierUsage?: "none" | "unknown" } & MeterOptions): RunningFigures => {
  const usage = input.earlierUsage === "unknown" ? null : 0;
  return {
    modelName: input.modelName,
    startedAt: input.startedAt.toISOString(),
    turns: 0,
    modelMs: 0,
    inputTokens: usage,
    cacheReadTokens: usage,
    cacheWriteTokens: usage,
    outputTokens: usage,
    outboundSegments: usage,
    inboundSegments: usage,
    orchestratorCharacters: input.usesConversationOrchestrator === false ? 0 : usage,
    memoryRecalls: usage,
  };
};

/** A meter that carries on from saved figures. A figure that was unknown stays unknown, whatever is added to it. */
export const restoreMeter = (saved: RunningFigures, { usesConversationOrchestrator = true }: MeterOptions = {}) => {
  const figures = { ...saved };
  const countCharacters = (text: string | null): void => {
    if (usesConversationOrchestrator) figures.orchestratorCharacters = sumKnown(figures.orchestratorCharacters, text === null ? null : characterCount(text));
  };
  return {
    modelCall: (usage: ProviderUsage, milliseconds: number): void => {
      figures.inputTokens = sumKnown(figures.inputTokens, usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0));
      figures.outputTokens = sumKnown(figures.outputTokens, usage.output_tokens);
      figures.cacheReadTokens = sumKnown(figures.cacheReadTokens, usage.cache_read_input_tokens);
      figures.cacheWriteTokens = sumKnown(figures.cacheWriteTokens, usage.cache_creation_input_tokens);
      figures.modelMs += milliseconds;
    },
    /** An inbound text. Pass null when the channel doesn't have the text, and the figures it feeds become unknown. */
    inboundText: (text: string | null): void => {
      figures.turns += 1;
      figures.inboundSegments = sumKnown(figures.inboundSegments, text === null ? null : estimateSegments(text));
      countCharacters(text);
    },
    outboundText: (text: string): void => {
      figures.outboundSegments = sumKnown(figures.outboundSegments, estimateSegments(text));
      countCharacters(text);
    },
    memoryRecall: (): void => {
      figures.memoryRecalls = sumKnown(figures.memoryRecalls, 1);
    },
    /** The running figures, to save until the next text. */
    figures: (): RunningFigures => ({ ...figures }),
    finish: (endedAt: Date): MeteredConversation => {
      const { startedAt, turns, modelMs, ...usage } = figures;
      return { usage, timing: { startedAt, endedAt: endedAt.toISOString(), turns, modelMs } };
    },
  };
};

export type Meter = ReturnType<typeof restoreMeter>;

export const createMeter = (input: { modelName: string; startedAt: Date } & MeterOptions): Meter => restoreMeter(firstFigures(input), input);
