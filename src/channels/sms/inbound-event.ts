// Reads a Twilio Conversation Orchestrator webhook body into the one shape
// the SMS channel acts on: a COMMUNICATION_CREATED event authored on SMS.
// The field names come from the Agent Connect SDK's ConversationWebhookPayload
// type. They haven't been checked against a payload captured from a real
// account.
//
// Which fields the sender controls: only `data.content.text`. The author
// address is the sender's number as the carrier reports it. The event id,
// the conversation id, the recipients, and any configuration id are set by
// Twilio, and the whole body is covered by the request signature.

export type InboundSmsEvent = {
  /** Twilio's id for the communication, used for idempotency. */
  eventId: string;
  conversationId: string;
  /** The Conversation Configuration id, when the payload carries one. */
  configurationId: string | null;
  /** The sender's number in E.164 form. */
  senderAddress: string;
  /** Every SMS recipient address. For an inbound message this is the firm's number. */
  recipientAddresses: readonly string[];
  text: string;
  /** When the message was created, as Twilio reports it. Null when the payload has no readable time. */
  createdAt: string | null;
};

export type InboundReading =
  | { kind: "sms"; event: InboundSmsEvent }
  /** Not something this channel answers. Acknowledged with no work. */
  | { kind: "ignored"; reason: "not_a_message" | "not_sms" | "empty_message" }
  /** Malformed. Refused with no work. */
  | { kind: "invalid"; reason: string };

/** The shape inbound_events.event_id accepts. */
export const EVENT_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
export const E164_PATTERN = /^\+[1-9][0-9]{7,14}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringField = (record: Record<string, unknown>, key: string): string | null =>
  typeof record[key] === "string" ? (record[key] as string) : null;

export const readInboundSmsEvent = (payload: unknown): InboundReading => {
  if (!isRecord(payload)) return { kind: "invalid", reason: "the body is not a JSON object" };
  if (payload["eventType"] !== "COMMUNICATION_CREATED") return { kind: "ignored", reason: "not_a_message" };
  const data = payload["data"];
  if (!isRecord(data)) return { kind: "invalid", reason: "data is missing" };
  const author = data["author"];
  if (!isRecord(author) || author["channel"] !== "SMS") return { kind: "ignored", reason: "not_sms" };

  const eventId = stringField(data, "id");
  if (eventId === null || !EVENT_ID_PATTERN.test(eventId)) return { kind: "invalid", reason: "data.id is missing or malformed" };
  const conversationId = stringField(data, "conversationId");
  if (conversationId === null || conversationId.length === 0 || conversationId.length > 128) {
    return { kind: "invalid", reason: "data.conversationId is missing" };
  }
  const senderAddress = stringField(author, "address");
  if (senderAddress === null || !E164_PATTERN.test(senderAddress)) {
    return { kind: "invalid", reason: "data.author.address is not an E.164 number" };
  }
  const recipients = Array.isArray(data["recipients"]) ? data["recipients"] : [];
  const recipientAddresses = recipients
    .filter((recipient): recipient is Record<string, unknown> => isRecord(recipient) && recipient["channel"] === "SMS")
    .map((recipient) => stringField(recipient, "address"))
    .filter((address): address is string => address !== null);
  const configurationId = stringField(data, "configurationId");
  const content = data["content"];
  const text = isRecord(content) ? (stringField(content, "text") ?? "") : "";
  if (text.trim().length === 0) return { kind: "ignored", reason: "empty_message" };

  const createdAt = stringField(data, "createdAt");

  return {
    kind: "sms",
    event: {
      eventId,
      conversationId,
      configurationId: configurationId && configurationId.length > 0 ? configurationId : null,
      senderAddress,
      recipientAddresses,
      text,
      createdAt: createdAt !== null && Number.isFinite(Date.parse(createdAt)) ? createdAt : null,
    },
  };
};
