// A deterministic stand-in for a language model, so the local path and the
// tests run with no model provider and no key. It reads only the latest
// policyholder message and picks at most one tool by a few plain rules. It
// never reads the system prompt, so the firm's guidance sentence can't
// change what it does. That's on purpose: whatever this model asks for, the
// tools and the database decide what happens. Cut from Visitline's
// rule-based model and trimmed to moving one inspection.

import type { LanguageModel, ModelRequest, ModelResponse } from "../src/model";

const MESSAGE_BODY = /<policyholder_message>\n([\s\S]*?)\n<\/policyholder_message>/;

/** The text of the last policyholder message, lowercased. */
export const latestMessage = (request: ModelRequest): string => {
  for (let index = request.messages.length - 1; index >= 0; index -= 1) {
    const message = request.messages[index];
    if (message?.role === "user") return (MESSAGE_BODY.exec(message.text)?.[1] ?? message.text).toLowerCase();
  }
  return "";
};

const SLOT_WORDS: Record<string, string> = { "1": "slot-1", "2": "slot-2", "3": "slot-3", first: "slot-1", second: "slot-2", third: "slot-3" };
/** "One second, please" asks for a moment. "The second one" and "one, the second" don't. */
const WAITING = /\b(?:(?:one|just a|a|another|1) (?:second|sec|moment|minute)s?|(?:a few|a couple|a couple of|two|three|[23]) (?:seconds|secs|moments|minutes)|hold on|hang on)\b(?! (?:one|option|time)\b)/g;
const MOVE_WORDS = /\b(move|reschedule|another|different|change|later|earlier|other time|other day)\b/;

export const createRuleBasedModel = (): LanguageModel => {
  let calls = 0;
  return async (request): Promise<ModelResponse> => {
    calls += 1;
    // After a tool result the model only asks which slot works.
    if (request.messages.at(-1)?.role === "tool_results") return { kind: "text", text: "Which of those times works for you?" };
    const message = latestMessage(request);
    const text = message.replace(WAITING, " ").trim();
    const slot = /^\s*(?:slot[\s-]*)?([123])\b|\b(first|second|third)\b/.exec(text);
    const slotId = slot ? SLOT_WORDS[slot[1] ?? slot[2] ?? ""] : undefined;
    if (slotId) return { kind: "tool_calls", toolCalls: [{ id: `rule-call-${calls}`, name: "reschedule_appointment", arguments: { slot_id: slotId } }] };
    if (MOVE_WORDS.test(text)) {
      const partOfDay = /\bmorning\b/.test(text) ? "morning" : /\bafternoon\b/.test(text) ? "afternoon" : null;
      return { kind: "tool_calls", toolCalls: [{ id: `rule-call-${calls}`, name: "list_open_slots", arguments: partOfDay ? { part_of_day: partOfDay } : {} }] };
    }
    if (text !== message.trim()) return { kind: "text", text: "Of course. Take your time." };
    return { kind: "text", text: "Would you like to move your inspection to another time?" };
  };
};
