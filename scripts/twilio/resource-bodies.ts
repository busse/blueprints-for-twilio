// Request bodies for the resources setup creates, and the merge steps that
// update-webhooks applies to a configuration it has read back. These are
// pure functions, so the tests check them without any HTTP at all.

import { isRecord } from "./twilio-api";

/**
 * Operator ids for the Sentiment and Summary operators, two of the language
 * operators Twilio authors. Both ids are published on "Use Twilio-authored
 * language operators"
 * (https://www.twilio.com/docs/conversations/intelligence/use-twilio-authored-language-operators),
 * read December 11, 2026. The reference project in PROVENANCE.md uses the
 * same two ids at its pinned commit.
 */
export const SENTIMENT_OPERATOR_ID = "intelligence_operator_01kcrvw16kfa88qvgrfmr7y151";
export const SUMMARY_OPERATOR_ID = "intelligence_operator_01kcv35pnkeysaf6z6cqtbpegn";

/**
 * Every webhook URL setup and update-webhooks send. Twilio rejects a
 * webhook URL that is not a public HTTPS address, so `domain` must be a
 * real public host. configuration.ts checks it before any request.
 */
export const webhookUrls = (domain: string) => ({
  conversationStatus: `https://${domain}/webhook`,
  intelligence: `https://${domain}/intelligence-webhook`,
  voice: `https://${domain}/twiml`,
  /** The call status callback: completed, busy, failed, or no answer. The path is src/channels/voice/paths.ts's. */
  callStatus: `https://${domain}/twilio/call-events/status`,
});

export const REALTIME_SENTIMENT_RULE_NAME = "Real-time sentiment";
export const SUMMARY_RULE_NAME = "Post-conversation summary";

/** The trigger that runs a rule's operators on every message of a conversation. */
export const EVERY_COMMUNICATION_TRIGGER = "COMMUNICATION";

/** The summary at the end of each conversation. Setup always creates it. */
export const summaryRule = (webhookUrl: string): Record<string, unknown> => ({
  displayName: SUMMARY_RULE_NAME,
  operators: [{ id: SUMMARY_OPERATOR_ID }],
  triggers: [{ on: "CONVERSATION_END" }],
  actions: [{ type: "WEBHOOK", method: "POST", url: webhookUrl }],
});

/**
 * Sentiment on every message. Opt-in only (TWILIO_INTELLIGENCE_REALTIME_SENTIMENT
 * in .env, or make intelligence-rules REALTIME=on), because it costs far
 * more than everything else in a call. See REALTIME_SENTIMENT_WARNING.
 */
export const realtimeSentimentRule = (webhookUrl: string): Record<string, unknown> => ({
  displayName: REALTIME_SENTIMENT_RULE_NAME,
  operators: [{ id: SENTIMENT_OPERATOR_ID }],
  triggers: [{ on: EVERY_COMMUNICATION_TRIGGER }],
  actions: [{ type: "WEBHOOK", method: "POST", url: webhookUrl }],
});

/**
 * Printed whenever a run would create or keep a rule that runs on every
 * message. The figures come from one real account's usage records.
 */
export const REALTIME_SENTIMENT_WARNING =
  "Real-time sentiment is on. Conversation Intelligence then runs a language operator on every message of every conversation, and bills each run by the character. " +
  "On a real account on December 10, 2026, that rule sent 35 webhooks during one 65-second call, " +
  "and at about 9:45pm usage records showed $2.92 for the day, of which Twilio Conversation Intelligence was $2.36 (81%), before real-time sentiment was turned off. " +
  "With only the end-of-conversation summary, an 84-second call cost $0.194. " +
  "Turn it off with make intelligence-rules REALTIME=off.";

/** The description setup gives the shared Conversation Intelligence configuration. */
export const intelligenceConfigurationDescription = (displayName: string): string => `${displayName} shared by every firm`;

/** The description setup gives a Conversation Configuration. */
export const conversationConfigurationDescription = (displayName: string): string => `${displayName} for voice, SMS, and RCS`;

/** Setup gives a Conversation Memory store its display name as its description too. */
export const memoryStoreDescription = (displayName: string): string => displayName;

/**
 * The shared Conversation Intelligence configuration. By default it has one
 * rule, the summary at the end of each conversation. With
 * `realtimeSentiment`, it also runs sentiment on every message.
 */
export const buildIntelligenceConfigurationBody = (
  displayName: string,
  webhookUrl: string,
  options: { realtimeSentiment?: boolean } = {},
): Record<string, unknown> => ({
  displayName,
  description: intelligenceConfigurationDescription(displayName),
  rules: [
    ...(options.realtimeSentiment === true ? [realtimeSentimentRule(webhookUrl)] : []),
    summaryRule(webhookUrl),
  ],
});

/**
 * The voice channel's timeouts. Null closes a voice conversation as soon as
 * the call's transcription stream ends. Twilio's Conversation lifecycle page
 * (https://www.twilio.com/docs/conversations/orchestrator/concepts/lifecycle,
 * read December 11, 2026) calls this "Close immediately when the call ends
 * (recommended)". The earlier value, `{ inactive: 5, closed: 30 }`, is the
 * page's "callback window" option: the conversation closed 30 minutes after
 * the last communication, so an end-of-conversation rule ran only then, and
 * a call back within the window joined the same conversation.
 *
 * Text channels keep their own timeouts. The configuration groups by
 * participant addresses and channel type, so a voice conversation never
 * holds a text message, and a text conversation never holds a call.
 */
export const VOICE_STATUS_TIMEOUTS = null;

/** The voice channel's setting, in words, for the scripts' output. */
export const VOICE_CLOSES_AT_CALL_END = "voice conversations close when the call ends (VOICE statusTimeouts null)";

/**
 * How a configuration read back from Twilio closes voice conversations, in
 * words. `channelSettings.VOICE.statusTimeouts` null means at the end of the
 * call. A missing value leaves it to Twilio's default.
 */
export const describeVoiceStatusTimeouts = (configuration: Record<string, unknown>): string => {
  const channels = isRecord(configuration.channelSettings) ? configuration.channelSettings : {};
  const voice = isRecord(channels.VOICE) ? channels.VOICE : null;
  if (voice === null || !("statusTimeouts" in voice)) return "voice timeouts not set, so Twilio's default applies";
  const timeouts = voice.statusTimeouts;
  if (timeouts === null) return "voice conversations close when the call ends";
  if (!isRecord(timeouts)) return "voice timeouts in a shape these scripts don't read";
  const minutes = (value: unknown): string => (typeof value === "number" ? `${value} minutes` : "an unset time");
  return `voice conversations go inactive ${minutes(timeouts.inactive)} and close ${minutes(timeouts.closed)} after the last communication`;
};

/** Whether a configuration read back from Twilio closes voice conversations when the call ends. */
export const voiceClosesAtCallEnd = (configuration: Record<string, unknown>): boolean => {
  const channels = isRecord(configuration.channelSettings) ? configuration.channelSettings : {};
  return isRecord(channels.VOICE) && "statusTimeouts" in channels.VOICE && channels.VOICE.statusTimeouts === null;
};

/**
 * A firm without a phone number gets the same channel settings with empty
 * capture rules, so nothing reaches it until update-webhooks adds its
 * number. The reference always had a number, so whether Twilio accepts an
 * empty capture rule list is not yet confirmed.
 *
 * The status callback points at the real public host from the start, in
 * the same shape update-webhooks writes. Whether Twilio checks this URL
 * the way it checks Conversation Intelligence webhook URLs is unconfirmed,
 * so setup never sends a placeholder here either.
 */
export const buildConversationConfigurationBody = (options: {
  displayName: string;
  memoryStoreId: string;
  intelligenceConfigurationId: string;
  phoneNumber: string | null;
  statusCallbackUrl: string;
}): Record<string, unknown> => {
  const phone = options.phoneNumber;
  const bothWays = phone === null ? [] : [{ from: "*", to: phone }, { from: phone, to: "*" }];
  return {
    displayName: options.displayName,
    description: conversationConfigurationDescription(options.displayName),
    conversationGroupingType: "GROUP_BY_PARTICIPANT_ADDRESSES_AND_CHANNEL_TYPE",
    memoryStoreId: options.memoryStoreId,
    intelligenceConfigurationIds: [options.intelligenceConfigurationId],
    statusCallbacks: [{ url: options.statusCallbackUrl, method: "POST" }],
    channelSettings: {
      VOICE: {
        statusTimeouts: VOICE_STATUS_TIMEOUTS,
        captureRules:
          phone === null ? [] : [{ from: "*", to: phone, metadata: { callType: "PSTN" } }],
      },
      SMS: { statusTimeouts: { inactive: 2, closed: 3 }, captureRules: bothWays },
      RCS: { statusTimeouts: { inactive: 10, closed: 15 }, captureRules: bothWays },
    },
  };
};

const CONVERSATION_CONFIGURATION_READ_ONLY_FIELDS = [
  "id",
  "createdAt",
  "updatedAt",
  "version",
  "conversationsV1Bridge",
];

const recordsIn = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];

const withoutFields = (
  record: Record<string, unknown>,
  fields: readonly string[],
): Record<string, unknown> =>
  Object.fromEntries(Object.entries(record).filter(([key]) => !fields.includes(key)));

/**
 * Sets the status callback, sets the voice channel to close a conversation
 * when the call ends (VOICE_STATUS_TIMEOUTS), and, when the firm has a
 * number, makes sure it is in the capture rules for each channel. Every
 * other setting is kept as read, the text channels' timeouts included, and
 * the read-only fields are removed so the result can be sent with PUT.
 */
export const mergeConversationConfiguration = (
  current: Record<string, unknown>,
  options: { statusCallbackUrl: string; phoneNumber: string | null },
): Record<string, unknown> => {
  const phone = options.phoneNumber;
  const withoutReadOnly = withoutFields(current, CONVERSATION_CONFIGURATION_READ_ONLY_FIELDS);
  const statusCallbacks = [{ url: options.statusCallbackUrl, method: "POST" }];

  const channelSettings: Record<string, unknown> = isRecord(current.channelSettings)
    ? { ...current.channelSettings }
    : {};
  const currentVoice = isRecord(channelSettings.VOICE) ? channelSettings.VOICE : {};
  channelSettings.VOICE = { ...currentVoice, statusTimeouts: VOICE_STATUS_TIMEOUTS };
  if (phone === null) return { ...withoutReadOnly, statusCallbacks, channelSettings };

  const channelWith = (channel: string, extraRules: (rules: Record<string, unknown>[]) => Record<string, unknown>[]) => {
    const existing = isRecord(channelSettings[channel]) ? channelSettings[channel] : {};
    const rules = recordsIn(existing.captureRules);
    channelSettings[channel] = { ...existing, captureRules: [...rules, ...extraRules(rules)] };
  };

  for (const channel of ["SMS", "RCS"]) {
    channelWith(channel, (rules) => {
      const inbound = rules.some((rule) => rule.from === "*" && rule.to === phone);
      const outbound = rules.some((rule) => rule.to === "*" && rule.from === phone);
      return [
        ...(inbound ? [] : [{ from: "*", to: phone, metadata: {} }]),
        ...(outbound ? [] : [{ from: phone, to: "*", metadata: {} }]),
      ];
    });
  }

  const voiceSettings = isRecord(channelSettings.VOICE) ? channelSettings.VOICE : {};
  const voiceHasNumber = recordsIn(voiceSettings.captureRules).some((rule) => rule.to === phone);
  if (!voiceHasNumber) {
    channelWith("VOICE", () => [{ from: "*", to: phone, metadata: { callType: "PSTN" } }]);
  }

  return { ...withoutReadOnly, statusCallbacks, channelSettings };
};

const INTELLIGENCE_READ_ONLY_FIELDS = ["id", "accountId", "dateCreated", "dateUpdated", "version"];

/**
 * Points every webhook action at the new URL and removes the read-only
 * fields at the top level and inside each rule, as the reference does.
 */
export const mergeIntelligenceConfiguration = (
  current: Record<string, unknown>,
  webhookUrl: string,
): Record<string, unknown> => {
  const rules = recordsIn(current.rules).map((rule) => ({
    ...withoutFields(rule, ["id", "context"]),
    ...(Array.isArray(rule.actions)
      ? {
          actions: rule.actions.map((action: unknown) =>
            isRecord(action) && action.type === "WEBHOOK" ? { ...action, url: webhookUrl } : action,
          ),
        }
      : {}),
    ...(Array.isArray(rule.operators)
      ? {
          operators: rule.operators.map((operator: unknown) =>
            isRecord(operator) ? withoutFields(operator, ["parameters", "version"]) : operator,
          ),
        }
      : {}),
    ...(Array.isArray(rule.triggers)
      ? {
          triggers: rule.triggers.map((trigger: unknown) =>
            isRecord(trigger) ? withoutFields(trigger, ["parameters"]) : trigger,
          ),
        }
      : {}),
  }));
  return {
    ...withoutFields(current, INTELLIGENCE_READ_ONLY_FIELDS),
    ...(Array.isArray(current.rules) ? { rules } : {}),
  };
};

/** Whether a rule runs its operators on every message, whatever its name. */
export const runsOnEveryMessage = (rule: Record<string, unknown>): boolean =>
  recordsIn(rule.triggers).some((trigger) => trigger.on === EVERY_COMMUNICATION_TRIGGER);

/** The display names of a configuration's rules that run on every message. */
export const everyMessageRuleNames = (configuration: Record<string, unknown>): string[] =>
  recordsIn(configuration.rules)
    .filter(runsOnEveryMessage)
    .map((rule) => (typeof rule.displayName === "string" ? rule.displayName : "(unnamed rule)"));

/**
 * A configuration read back from Twilio, made writable with its webhooks on
 * `webhookUrl`, with the real-time sentiment rule added when it has no rule
 * that runs on every message. Every other rule is kept.
 */
export const withRealtimeSentimentRule = (
  current: Record<string, unknown>,
  webhookUrl: string,
): Record<string, unknown> => {
  const merged = mergeIntelligenceConfiguration(current, webhookUrl);
  const rules = recordsIn(merged.rules);
  if (rules.some(runsOnEveryMessage)) return merged;
  return { ...merged, rules: [realtimeSentimentRule(webhookUrl), ...rules] };
};

/**
 * A configuration read back from Twilio, made writable with its webhooks on
 * `webhookUrl`, without any rule that runs on every message. Every other
 * rule, such as the end-of-conversation summary, is kept.
 */
export const withoutEveryMessageRules = (
  current: Record<string, unknown>,
  webhookUrl: string,
): Record<string, unknown> => {
  const merged = mergeIntelligenceConfiguration(current, webhookUrl);
  return { ...merged, rules: recordsIn(merged.rules).filter((rule) => !runsOnEveryMessage(rule)) };
};
