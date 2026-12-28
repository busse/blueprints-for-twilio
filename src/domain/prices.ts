// The price list, as data. This is the pure TypeScript twin of the
// price_list_versions and price_lines rows that the schema migration
// inserts (supabase/migrations/20261210120001_schema.sql). The unit tests
// check this list on its own, and the costs stack suite checks that the
// database holds exactly the same lines.
//
// Every price is a list price read from the vendor's public pricing page on
// the date in `readOn`, with that page in `sourceUrl`. A price that could
// not be found on a public page is left out, never guessed. A usage figure
// with no price line makes the receipt's cost partial (see costs.ts).
//
// Prices change, so the list is versioned. A version holds a full set of
// lines and takes effect on its `effectiveFrom` date, which every one of its
// lines repeats. A receipt is priced by the latest version in effect when it
// was recorded, and it stores that version's name.

/**
 * The items a receipt prices, in the order of its cost lines. The SQL twin
 * is the list receipt_cost walks.
 */
export const RECEIPT_PRICE_ITEMS = [
  "model_input_tokens",
  "model_cache_read_tokens",
  "model_cache_write_tokens",
  "model_output_tokens",
  "sms_outbound_segment",
  "sms_inbound_segment",
  "voice_inbound_local_minute",
  "conversation_relay_minute",
  "voice_transcription_minute",
  "orchestrator_ingestion_characters",
  "memory_generation_characters",
  "memory_recall",
  "intelligence_operator_characters",
] as const;

export type ReceiptPriceItem = (typeof RECEIPT_PRICE_ITEMS)[number];

/**
 * Everything a price line can price. The SQL twin is the price_item enum,
 * which lists them in the same order. The last two, custom Conversation
 * Intelligence language operators, are priced only after a conversation
 * ends, from the webhook that carries their characters
 * (src/domain/operator-characters.ts), so no receipt holds them.
 */
export const PRICE_ITEMS = [
  ...RECEIPT_PRICE_ITEMS,
  "intelligence_custom_operator_input_characters",
  "intelligence_custom_operator_output_characters",
] as const;

export type PriceItem = (typeof PRICE_ITEMS)[number];

/** Items priced per model. Every other item has no model. */
export const MODEL_PRICE_ITEMS: readonly PriceItem[] = [
  "model_input_tokens",
  "model_cache_read_tokens",
  "model_cache_write_tokens",
  "model_output_tokens",
];

export type PriceLine = {
  item: PriceItem;
  /** The model id for model items, null for every other item. */
  modelId: string | null;
  /** The unit as the vendor's page states it, for people to read. */
  unit: string;
  /** How many of the usage figure's units the price covers, such as 1,000,000 tokens. */
  unitQuantity: number;
  /** The price for `unitQuantity` units, in millionths of a US dollar. */
  priceMicroUsd: number;
  sourceUrl: string;
  /** The date the price was read from the page, `YYYY-MM-DD`. */
  readOn: string;
  /** The date this line starts pricing receipts, `YYYY-MM-DD`. Equal to its version's. */
  effectiveFrom: string;
};

export type PriceListVersion = {
  /** The version's name. Receipts store it. */
  version: string;
  effectiveFrom: string;
  lines: readonly PriceLine[];
};

const ANTHROPIC_PRICING = "https://platform.claude.com/docs/en/about-claude/pricing";
const TWILIO_CONVERSATIONS_PRICING = "https://www.twilio.com/en-us/products/conversational-ai/pricing";
const TWILIO_SMS_PRICING = "https://www.twilio.com/en-us/sms/pricing/us";
const TWILIO_VOICE_PRICING = "https://www.twilio.com/en-us/voice/pricing/us";

const READ_ON = "2026-12-10";

/** The date the third version's custom operator prices were read. */
const THIRD_VERSION_READ_ON = "2026-12-11";

type LineSpec = {
  item: PriceItem;
  modelId: string | null;
  unit: string;
  unitQuantity: number;
  priceMicroUsd: number;
  sourceUrl: string;
};

const spec = (
  item: PriceItem,
  modelId: string | null,
  unit: string,
  unitQuantity: number,
  priceMicroUsd: number,
  sourceUrl: string,
): LineSpec => ({ item, modelId, unit, unitQuantity, priceMicroUsd, sourceUrl });

type DatedLineSpec = LineSpec & { readOn?: string };

const versionOf = (version: string, specs: readonly DatedLineSpec[]): PriceListVersion => ({
  version,
  effectiveFrom: version,
  lines: specs.map(({ readOn, ...line }) => ({ ...line, readOn: readOn ?? READ_ON, effectiveFrom: version })),
});

/** The lines of the first version. The second version repeats them unchanged. */
const FIRST_VERSION_LINES: readonly LineSpec[] = [
  spec("model_input_tokens", "claude-haiku-5-5", "per million input tokens, prompts up to 100,000 tokens", 1_000_000, 100_000, ANTHROPIC_PRICING),
  spec("model_output_tokens", "claude-haiku-5-5", "per million output tokens, prompts up to 100,000 tokens", 1_000_000, 500_000, ANTHROPIC_PRICING),
  spec("sms_outbound_segment", null, "per outbound SMS segment, US", 1, 8_300, TWILIO_SMS_PRICING),
  spec("sms_inbound_segment", null, "per inbound SMS segment, US", 1, 8_300, TWILIO_SMS_PRICING),
  spec("voice_inbound_local_minute", null, "per minute to receive a call on a local US number", 1, 8_500, TWILIO_VOICE_PRICING),
  spec("conversation_relay_minute", null, "per Conversation Relay minute", 1, 70_000, TWILIO_CONVERSATIONS_PRICING),
  spec("orchestrator_ingestion_characters", null, "per 1,000 characters of Conversation Orchestrator ingestion", 1_000, 200, TWILIO_CONVERSATIONS_PRICING),
  spec("memory_generation_characters", null, "per 1,000 characters of Conversation Memory generation, input plus output", 1_000, 2_800, TWILIO_CONVERSATIONS_PRICING),
  spec("memory_recall", null, "per Conversation Memory recall", 1, 7_000, TWILIO_CONVERSATIONS_PRICING),
];

/**
 * The lines the second version adds. The transcription price is per minute
 * and the receipt counts seconds, so its unit quantity is 60 seconds. The
 * cache write price is for the 5-minute cache, the one the model adapter's
 * cache breakpoint uses.
 */
const SECOND_VERSION_ADDED_LINES: readonly LineSpec[] = [
  spec("model_cache_read_tokens", "claude-haiku-5-5", "per million cache hit and refresh tokens, prompts up to 100,000 tokens", 1_000_000, 10_000, ANTHROPIC_PRICING),
  spec("model_cache_write_tokens", "claude-haiku-5-5", "per million 5-minute cache write tokens, prompts up to 100,000 tokens", 1_000_000, 125_000, ANTHROPIC_PRICING),
  spec("voice_transcription_minute", null, "per minute of real-time (streaming) Conversation Intelligence transcription, counted by the second", 60, 27_000, TWILIO_VOICE_PRICING),
  spec("intelligence_operator_characters", null, "per 1,000 characters of Twilio-authored Conversation Intelligence language operators, input plus output", 1_000, 5_000, TWILIO_CONVERSATIONS_PRICING),
];

/**
 * The lines the third version adds: Twilio's prices for custom Conversation
 * Intelligence language operators, which differ from Twilio-authored ones
 * and charge input and output characters separately. Read December 11,
 * 2026 on Twilio's Conversational AI pricing page
 * (https://www.twilio.com/en-us/products/conversational-ai/pricing), which
 * lists "Custom Language Operators - input" at $0.002 per 1,000 characters
 * and "Custom Language Operators - output" at $0.018 per 1,000 characters.
 * A result doesn't say which kind of operator produced it. How the app
 * decides is in src/domain/operator-characters.ts.
 */
const THIRD_VERSION_ADDED_LINES: readonly DatedLineSpec[] = [
  {
    ...spec("intelligence_custom_operator_input_characters", null, "per 1,000 input characters of custom Conversation Intelligence language operators", 1_000, 2_000, TWILIO_CONVERSATIONS_PRICING),
    readOn: THIRD_VERSION_READ_ON,
  },
  {
    ...spec("intelligence_custom_operator_output_characters", null, "per 1,000 output characters of custom Conversation Intelligence language operators", 1_000, 18_000, TWILIO_CONVERSATIONS_PRICING),
    readOn: THIRD_VERSION_READ_ON,
  },
];

/**
 * Every version, oldest first. The Anthropic page lists Claude Haiku 5.5 at
 * two prices: one for prompts up to 100,000 tokens and a higher one above.
 * The manifest caps a turn at 12,000 tokens, so no request the agent makes
 * reaches the higher price, and only the lower one is listed.
 *
 * Version 2026-12-10 is the first list. Version 2026-12-11 keeps every one
 * of its lines and adds the prompt cache, real-time transcription, and
 * Conversation Intelligence language operators, which a real account's
 * usage records showed the first list left out. Both were read on
 * December 10, 2026. Receipts the first version priced keep it.
 *
 * Version 2026-12-12 keeps every line of 2026-12-11 and adds separate input
 * and output prices for custom language operators, read December 11, 2026,
 * after the first custom operators ran on a real account. Its
 * Twilio-authored line prices Twilio-authored operators only. Earlier
 * versions have no custom operator price, so a custom operator's characters
 * received before December 12 count as unpriced, never at the
 * Twilio-authored rate.
 */
export const PRICE_LIST_VERSIONS: readonly PriceListVersion[] = [
  versionOf("2026-12-10", FIRST_VERSION_LINES),
  versionOf("2026-12-11", [...FIRST_VERSION_LINES, ...SECOND_VERSION_ADDED_LINES]),
  versionOf("2026-12-12", [...FIRST_VERSION_LINES, ...SECOND_VERSION_ADDED_LINES, ...THIRD_VERSION_ADDED_LINES]),
];

/** The newest version's name. */
export const CURRENT_PRICE_LIST_VERSION = "2026-12-12";

/** A version by name, or null. */
export const priceListVersion = (version: string): PriceListVersion | null =>
  PRICE_LIST_VERSIONS.find((candidate) => candidate.version === version) ?? null;

/**
 * The version that prices a receipt recorded at `at`: the one with the
 * latest effective date on or before the receipt's UTC date. Null before
 * the first version. The SQL twin is price_list_version_at.
 */
export const priceListVersionAt = (at: Date, versions: readonly PriceListVersion[] = PRICE_LIST_VERSIONS): PriceListVersion | null => {
  const day = at.toISOString().slice(0, 10);
  return (
    [...versions]
      .filter((version) => version.effectiveFrom <= day)
      .sort((left, right) => (left.effectiveFrom < right.effectiveFrom ? 1 : left.effectiveFrom > right.effectiveFrom ? -1 : 0))[0] ?? null
  );
};

/** The line that prices an item in a version, or null when the version has none. */
export const findPriceLine = (version: PriceListVersion, item: PriceItem, modelId: string | null): PriceLine | null =>
  version.lines.find(
    (candidate) => candidate.item === item && (MODEL_PRICE_ITEMS.includes(item) ? candidate.modelId === modelId : candidate.modelId === null),
  ) ?? null;
