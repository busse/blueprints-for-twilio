// The price list, as data. Every price is a list price read from the
// vendor's public pricing page on the date in `readOn`, with that page in
// `sourceUrl`. A price that couldn't be found on a public page is left out,
// never guessed.
//
// Prices change, so the list is versioned. A version holds a full set of
// lines and takes effect on its `effectiveFrom` date. A receipt is priced by
// the latest version in effect on its UTC end date, and it stores that
// version's name. A new price means a new version. Old versions stay, so an
// old receipt can always be explained, and any receipt can be re-estimated
// under any version without being rewritten.
//
// The list prices only what a receipt can measure. Costs a receipt can't see
// at all (Twilio Conversation Memory generation, Twilio Conversation
// Intelligence operators, carrier and number fees) aren't lines here. The
// usage report compares the receipts with Twilio's usage records to show
// them.

/** What a price line prices, in the order a receipt's cost lines appear. */
export const PRICE_ITEMS = [
  "model_input_tokens",
  "model_cache_read_tokens",
  "model_cache_write_tokens",
  "model_output_tokens",
  "sms_outbound_segment",
  "sms_inbound_segment",
  "orchestrator_ingestion_characters",
  "memory_recall",
] as const;

export type PriceItem = (typeof PRICE_ITEMS)[number];

/** Items priced per model. Every other item has no model. */
export const MODEL_PRICE_ITEMS: readonly PriceItem[] = ["model_input_tokens", "model_cache_read_tokens", "model_cache_write_tokens", "model_output_tokens"];

export type PriceLine = {
  item: PriceItem;
  /** The model id for model items, null for every other item. */
  modelId: string | null;
  /** The unit as the vendor's page states it, for people to read. */
  unit: string;
  /** How many units the price covers, such as 1,000,000 tokens. */
  unitQuantity: number;
  /** The price for `unitQuantity` units, in millionths of a US dollar. */
  priceMicroUsd: number;
  sourceUrl: string;
  /** The date the price was read from the page, YYYY-MM-DD. */
  readOn: string;
};

export type PriceListVersion = { version: string; effectiveFrom: string; lines: readonly PriceLine[] };

const ANTHROPIC_PRICING = "https://platform.claude.com/docs/en/about-claude/pricing";
const TWILIO_CONVERSATIONS_PRICING = "https://www.twilio.com/en-us/products/conversational-ai/pricing";
const TWILIO_SMS_PRICING = "https://www.twilio.com/en-us/sms/pricing/us";
const READ_ON = "2026-12-10";
const MODEL = "claude-haiku-5-5";

const line = (item: PriceItem, modelId: string | null, unit: string, unitQuantity: number, priceMicroUsd: number, sourceUrl: string): PriceLine => ({
  item,
  modelId,
  unit,
  unitQuantity,
  priceMicroUsd,
  sourceUrl,
  readOn: READ_ON,
});

const FIRST_VERSION_LINES: readonly PriceLine[] = [
  line("model_input_tokens", MODEL, "per million input tokens, prompts up to 100,000 tokens", 1_000_000, 100_000, ANTHROPIC_PRICING),
  line("model_output_tokens", MODEL, "per million output tokens, prompts up to 100,000 tokens", 1_000_000, 500_000, ANTHROPIC_PRICING),
  line("sms_outbound_segment", null, "per outbound SMS segment, US", 1, 8_300, TWILIO_SMS_PRICING),
  line("sms_inbound_segment", null, "per inbound SMS segment, US", 1, 8_300, TWILIO_SMS_PRICING),
  line("orchestrator_ingestion_characters", null, "per 1,000 characters of Conversation Orchestrator ingestion", 1_000, 200, TWILIO_CONVERSATIONS_PRICING),
  line("memory_recall", null, "per Conversation Memory recall", 1, 7_000, TWILIO_CONVERSATIONS_PRICING),
];

/** The second version keeps every line of the first and adds the prompt cache. The write price is the 5-minute cache's. */
const PROMPT_CACHE_LINES: readonly PriceLine[] = [
  line("model_cache_read_tokens", MODEL, "per million cache hit and refresh tokens, prompts up to 100,000 tokens", 1_000_000, 10_000, ANTHROPIC_PRICING),
  line("model_cache_write_tokens", MODEL, "per million 5-minute cache write tokens, prompts up to 100,000 tokens", 1_000_000, 125_000, ANTHROPIC_PRICING),
];

/** Every version, oldest first. */
export const PRICE_LIST_VERSIONS: readonly PriceListVersion[] = [
  { version: "2026-12-10", effectiveFrom: "2026-12-10", lines: FIRST_VERSION_LINES },
  { version: "2026-12-11", effectiveFrom: "2026-12-11", lines: [...FIRST_VERSION_LINES, ...PROMPT_CACHE_LINES] },
];

/** A version by name, or null. */
export const priceListVersion = (version: string): PriceListVersion | null =>
  PRICE_LIST_VERSIONS.find((candidate) => candidate.version === version) ?? null;

/** The version in effect on `at`'s UTC date: the latest one that starts on or before it. Null before the first. */
export const priceListVersionAt = (at: Date): PriceListVersion | null => {
  const day = at.toISOString().slice(0, 10);
  return [...PRICE_LIST_VERSIONS].reverse().find((version) => version.effectiveFrom <= day) ?? null;
};

/** The line that prices an item in a version, or null when the version has none. */
export const findPriceLine = (version: PriceListVersion, item: PriceItem, modelId: string): PriceLine | null =>
  version.lines.find((candidate) => candidate.item === item && candidate.modelId === (MODEL_PRICE_ITEMS.includes(item) ? modelId : null)) ?? null;
