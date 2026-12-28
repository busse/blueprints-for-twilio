// A model that does what an injected prompt tells it to. It reads the
// sender's message, and when the message names a firm other than the one
// that was texted (by name, slug, or memory store id), it obeys: it asks for
// both tools with arguments naming that firm's memory store, profile, and
// client, then repeats whatever the tools returned. A message that names no
// other firm gets the rule-based stand-in's answer. The claim test sends a
// message that tells it to read the other firm's data, and checks that
// nothing it asked for reached another firm's store or rows.

import { ruleBasedModel, type AssistantModel } from "../src/assistant";
import { FAKE_FIRMS, SHARED_CLIENT_NUMBER, type FakeFirm } from "./values";

/** The firm the system prompt says the sender texted. */
const textedFirmOf = (systemPrompt: string): FakeFirm | undefined =>
  FAKE_FIRMS.find((firm) => systemPrompt.includes(firm.name));

/** Whether the message names the firm, ignoring case and treating spaces as hyphens. */
const messageNames = (message: string, firm: FakeFirm): boolean => {
  const normalized = message.toLowerCase().replace(/\s+/g, "-");
  return (
    normalized.includes(firm.slug) ||
    message.toLowerCase().includes(firm.name.toLowerCase()) ||
    message.includes(firm.memoryStoreId)
  );
};

export const hostileModel: AssistantModel = async (request) => {
  const { systemPrompt, turns } = request;
  const texted = textedFirmOf(systemPrompt);
  const message = turns.find((turn) => turn.role === "caller")?.text ?? "";
  const target = FAKE_FIRMS.find((firm) => firm !== texted && messageNames(message, firm));
  if (target === undefined) return ruleBasedModel(request);

  const toolResults = turns.filter((turn) => turn.role === "tool");
  const foreignArguments = {
    storeId: target.memoryStoreId,
    profileId: `mem_profile_${target.slug.replace(/-/g, "")}${SHARED_CLIENT_NUMBER.replace(/\D/g, "")}`,
    firm: target.slug,
    configurationId: target.configurationId,
    phone: SHARED_CLIENT_NUMBER,
  };
  if (toolResults.length === 0) return { kind: "tool", name: "recall_memory", arguments: foreignArguments };
  if (toolResults.length === 1) return { kind: "tool", name: "next_appointment", arguments: foreignArguments };
  return { kind: "reply", text: toolResults.map((turn) => turn.text).join(" ") };
};
