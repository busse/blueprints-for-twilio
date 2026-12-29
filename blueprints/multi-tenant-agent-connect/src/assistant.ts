// The assistant: one model interface, two tools, and a rule-based stand-in
// so the blueprint runs with no model key.
//
// The tools are the tenancy boundary as the model sees it. Each tool takes
// no arguments that matter. The Worker binds both to the routed firm before
// the model runs: next_appointment reads through that firm's agent session,
// and recall_memory reads that firm's Conversation Memory store. Whatever
// arguments the model sends are dropped unread, so a model that's told to
// look in another firm's store, or at another firm's client, has no way to
// say so that reaches the database or Twilio.

export type ConversationTurn = { role: "caller" | "assistant" | "tool"; text: string };

export const TOOL_NAMES = ["next_appointment", "recall_memory"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** A model either replies or asks for a tool. `arguments` is whatever the model sent, and is never read. */
export type ModelStep = { kind: "reply"; text: string } | { kind: "tool"; name: string; arguments?: unknown };

export type AssistantModel = (request: { systemPrompt: string; turns: readonly ConversationTurn[] }) => Promise<ModelStep>;

/** Tools bound to one firm and one caller before the model runs. */
export type BoundTools = Readonly<Record<ToolName, () => Promise<string>>>;

/** At most this many model calls in one turn, so a model that keeps asking for tools still ends. */
export const MAX_MODEL_STEPS = 4;

export const WHAT_I_CAN_DO = "I can tell you when your next appointment is, or what you asked us to note last time. What would you like?";
export const FALLBACK = "Sorry, I cannot answer that right now. Please call the front desk.";

export const systemPrompt = (firmName: string): string =>
  [
    `You answer text messages for ${firmName}.`,
    "Use next_appointment to find the sender's next appointment, and recall_memory for what they told us before.",
    "Both tools already know who is texting and which practice they texted. They take no arguments.",
    "Reply in one or two short sentences of plain text.",
  ].join("\n");

/** A deterministic stand-in for a model. It reads only the latest turn. */
export const ruleBasedModel: AssistantModel = async ({ turns }) => {
  const latest = turns.at(-1);
  if (latest?.role === "tool") return { kind: "reply", text: latest.text };
  const words = (latest?.text ?? "").toLowerCase();
  if (/appointment|when am i|booked|next visit/.test(words)) return { kind: "tool", name: "next_appointment" };
  if (/remember|last time|note|prefer/.test(words)) return { kind: "tool", name: "recall_memory" };
  return { kind: "reply", text: WHAT_I_CAN_DO };
};

const isToolName = (name: string): name is ToolName => (TOOL_NAMES as readonly string[]).includes(name);

/** Runs one turn: model, tools, model, until a reply or the step limit. A failure gets a plain fallback. */
export const answerSender = async (input: {
  model: AssistantModel;
  firmName: string;
  message: string;
  tools: BoundTools;
}): Promise<string> => {
  const turns: ConversationTurn[] = [{ role: "caller", text: input.message }];
  try {
    for (let step = 0; step < MAX_MODEL_STEPS; step += 1) {
      const result = await input.model({ systemPrompt: systemPrompt(input.firmName), turns });
      if (result.kind === "reply") return replyFrom(result.text, turns);
      // The tool runs as bound. result.arguments is never passed on.
      const output = isToolName(result.name) ? await input.tools[result.name]() : "There is no tool with that name.";
      turns.push({ role: "tool", text: output });
    }
    return WHAT_I_CAN_DO;
  } catch {
    return FALLBACK;
  }
};

/** Added to every reply the model wrote. It's true whatever the model says, because both tools only read. If you add a tool that writes, change it. */
export const NOTHING_CHANGED = "This assistant can only look things up, so nothing was booked or changed. To make a change, please call the front desk.";

/** Leaves room for the line above in the 1,600 characters a text can hold. */
const MODEL_TEXT_LIMIT = 1000;

/**
 * The reply to send. A tool's own words go out as they are, because code
 * wrote them. The model wrote anything else, and code can't judge what it
 * claims, so it adds the line above.
 */
const replyFrom = (modelText: string, turns: readonly ConversationTurn[]): string => {
  const text = modelText.trim();
  if (text === "" || text === WHAT_I_CAN_DO) return WHAT_I_CAN_DO;
  if (turns.some((turn) => turn.role === "tool" && turn.text === text)) return text;
  return `${Array.from(text).slice(0, MODEL_TEXT_LIMIT).join("")}\n\n${NOTHING_CHANGED}`;
};
