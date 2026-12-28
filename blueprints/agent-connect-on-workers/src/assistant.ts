// The assistant: a small fact sheet for a fictional bike repair shop, one
// model interface, and a rule-based stand-in so the blueprint runs with no
// model key. The SMS path and the voice path both call answerCaller, so a
// text message and a phone call get the same answers.
//
// The fact sheet is in memory. There is no database. A message the caller
// leaves is part of the conversation that Twilio Conversation Orchestrator
// records, and the end-of-conversation summary from Twilio Conversation
// Intelligence carries it. The blueprint stores nothing itself.

import { createAnthropicModel } from "./anthropic-model";

export const FACT_SHEET = {
  companyName: "Bramblewick Bike Repair",
  hours: "Tuesday to Saturday, 9 AM to 6 PM. We're closed on Sunday and Monday.",
  address: "214 Larkspur Lane, Riverton",
  servicesOffered: ["tune-ups", "flat tire repair", "brake adjustment", "wheel truing", "chain replacement"],
  servicesNotOffered: ["e-bike motor repair", "custom painting"],
} as const;

export type ConversationTurn = { role: "caller" | "assistant"; text: string };

/** The one model interface. It takes the instructions and the turns so far, and returns the reply text. */
export type AssistantModel = (request: { systemPrompt: string; turns: readonly ConversationTurn[] }) => Promise<string>;

export const systemPrompt = (): string =>
  [
    `You answer the phone and text messages for ${FACT_SHEET.companyName}, a bike repair shop.`,
    "Answer only from these facts. If a question isn't covered, say so and offer to take a message.",
    `Opening hours: ${FACT_SHEET.hours}`,
    `Address: ${FACT_SHEET.address}`,
    `Services we offer: ${FACT_SHEET.servicesOffered.join(", ")}.`,
    `Services we don't offer: ${FACT_SHEET.servicesNotOffered.join(", ")}.`,
    "When a caller wants to leave a message, ask for the message and their name, then thank them.",
    "Reply in one to three short sentences of plain text that read well aloud. No lists, symbols, or links.",
  ].join("\n");

export const MESSAGE_PROMPT = "I can take a message for the team. What would you like to pass on, and what's your name?";
export const MESSAGE_NOTED = "Thanks, I've noted your message for the team. Is there anything else I can help with?";
export const WHAT_I_CAN_DO =
  "I can tell you our opening hours, our address, or whether we offer a repair, and I can take a message. What would you like?";
export const GOODBYE = `Thanks for contacting ${FACT_SHEET.companyName}. Goodbye.`;

/** The first words of a call. Conversation Relay speaks them before the caller says anything. */
export const GREETING = `Hello, this is the automated assistant for ${FACT_SHEET.companyName}. How can I help?`;

const mentions = (text: string, words: readonly string[]): boolean => words.some((word) => text.includes(word));

/** The service the caller named, if any, by its first word ("brake", "flat", "e-bike"). */
const namedService = (text: string): { name: string; offered: boolean } | null => {
  const offered = FACT_SHEET.servicesOffered.find((service) => text.includes(service.split(/[ -]/)[0] ?? service));
  const notOffered = FACT_SHEET.servicesNotOffered.find((service) => text.includes(service.split(" ")[0] ?? service));
  if (notOffered) return { name: notOffered, offered: false };
  return offered ? { name: offered, offered: true } : null;
};

/** A deterministic stand-in for a model. It reads only the caller's latest words and the turn before. */
export const ruleBasedModel: AssistantModel = async ({ turns }) => {
  const latest = (turns.at(-1)?.text ?? "").toLowerCase();
  const previousReply = turns.at(-2)?.text ?? "";
  if (previousReply === MESSAGE_PROMPT || /^message\b.{3,}/.test(latest)) return MESSAGE_NOTED;
  if (mentions(latest, ["message", "call me back", "call back"])) return MESSAGE_PROMPT;
  if (mentions(latest, ["hour", "open", "close", "when are you"])) return `We're open ${FACT_SHEET.hours}`;
  if (mentions(latest, ["address", "where", "located", "find you"])) return `We're at ${FACT_SHEET.address}.`;
  const service = namedService(latest);
  if (service?.offered) return `Yes, we do ${service.name}. You can bring your bike in during opening hours.`;
  if (service) return `Sorry, we don't do ${service.name}. I can take a message if you'd like someone to call you back.`;
  return WHAT_I_CAN_DO;
};

/** True when the caller is done. The call ends after the goodbye. */
export const callerIsDone = (text: string): boolean => /\b(bye|goodbye|that's all|that is all|nothing else|no thanks)\b/i.test(text);

/**
 * Picks the model from the Worker's bindings. ASSISTANT_MODEL=anthropic needs
 * ANTHROPIC_API_KEY. Anything else, including an empty value, is the stand-in.
 */
export const selectModel = (bindings: Readonly<Record<string, unknown>>): AssistantModel => {
  if (bindings["ASSISTANT_MODEL"] !== "anthropic") return ruleBasedModel;
  const apiKey = bindings["ANTHROPIC_API_KEY"];
  if (typeof apiKey !== "string" || apiKey === "") throw new Error("ASSISTANT_MODEL is anthropic, but ANTHROPIC_API_KEY is not set");
  const model = bindings["ANTHROPIC_MODEL"];
  return createAnthropicModel({ apiKey, ...(typeof model === "string" && model !== "" ? { model } : {}) });
};

/** Runs one turn. A failed model call gets a plain fallback, so the caller always hears something. */
export const answerCaller = async (model: AssistantModel, turns: readonly ConversationTurn[]): Promise<string> => {
  try {
    const reply = (await model({ systemPrompt: systemPrompt(), turns })).trim();
    return reply === "" ? WHAT_I_CAN_DO : reply;
  } catch {
    return `Sorry, I cannot answer that right now. ${MESSAGE_PROMPT}`;
  }
};
