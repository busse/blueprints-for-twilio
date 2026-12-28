// List prices per million tokens, for the evaluation report's cost
// estimate only. The app doesn't read this table: receipts are priced by
// the database's price list. Keep the two apart. A model that isn't here
// needs its prices on the command line (--price), or the report shows its
// cost as unknown.
//
// Source for every Anthropic row: the pricing page,
// https://platform.claude.com/docs/en/about-claude/pricing.md, read
// December 10, 2026. Claude Haiku 5.5 is at its rate for prompts of
// 100,000 tokens or fewer. A cache write is priced at the 5-minute rate,
// which is what the app's cache breakpoint asks for.

export type Price = {
  inputPerMillion: number;
  outputPerMillion: number;
  /** A cache hit. Defaults to the input rate when left out. */
  cacheReadPerMillion?: number;
  /** A 5-minute cache write. Defaults to the input rate when left out. */
  cacheWritePerMillion?: number;
  /** Where the figures came from, and when. */
  source?: string;
};

const PRICING_PAGE = "platform.claude.com/docs/en/about-claude/pricing.md, read December 10, 2026";

/** For evaluation only. */
export const PRICE_LIST: Readonly<Record<string, Price>> = {
  "claude-haiku-5-5": { inputPerMillion: 0.1, outputPerMillion: 0.5, cacheReadPerMillion: 0.01, cacheWritePerMillion: 0.125, source: PRICING_PAGE },
  "claude-haiku-4-5": { inputPerMillion: 1, outputPerMillion: 5, cacheReadPerMillion: 0.1, cacheWritePerMillion: 1.25, source: PRICING_PAGE },
  "claude-sonnet-5-5": { inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1, cacheWritePerMillion: 2.5, source: PRICING_PAGE },
  "claude-sonnet-4-6": { inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75, source: PRICING_PAGE },
  "claude-opus-5-5": { inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2, cacheWritePerMillion: 5, source: PRICING_PAGE },
  // The dry run's rule-based model costs nothing.
  "rule-based-model": { inputPerMillion: 0, outputPerMillion: 0, source: "no provider" },
};

/** The price for a model id. A dated snapshot id (claude-haiku-4-5-20251001) uses its model's row. */
export const priceFor = (modelId: string): Price | undefined => PRICE_LIST[modelId] ?? PRICE_LIST[modelId.replace(/-\d{8}$/, "")];

export type TokenCounts = { inputTokens: number; outputTokens: number; cachedInputTokens: number; cacheWriteTokens?: number };

/**
 * Estimated cost in US dollars, or null when there's no price for the
 * model. inputTokens counts every input token, cache reads and writes
 * included, so those are taken out and priced at their own rates.
 */
export const estimateCost = (tokens: TokenCounts, price: Price | undefined): number | null => {
  if (!price) return null;
  const cached = Math.min(tokens.cachedInputTokens, tokens.inputTokens);
  const written = Math.min(tokens.cacheWriteTokens ?? 0, tokens.inputTokens - cached);
  const uncached = tokens.inputTokens - cached - written;
  const readRate = price.cacheReadPerMillion ?? price.inputPerMillion;
  const writeRate = price.cacheWritePerMillion ?? price.inputPerMillion;
  return (uncached * price.inputPerMillion + cached * readRate + written * writeRate + tokens.outputTokens * price.outputPerMillion) / 1_000_000;
};

/** Reads "--price 0.1,0.5", "0.1,0.5,0.01", or "0.1,0.5,0.01,0.125" (input, output, cache read, cache write, per million tokens). */
export const parsePrice = (text: string): Price => {
  const parts = text.split(",").map((part) => Number(part.trim()));
  if (parts.length < 2 || parts.length > 4 || parts.some((part) => !Number.isFinite(part) || part < 0)) {
    throw new Error("--price takes input,output[,cache-read[,cache-write]] dollars per million tokens, such as 0.1,0.5");
  }
  const [inputPerMillion = 0, outputPerMillion = 0, cacheReadPerMillion, cacheWritePerMillion] = parts;
  return {
    inputPerMillion,
    outputPerMillion,
    ...(cacheReadPerMillion !== undefined ? { cacheReadPerMillion } : {}),
    ...(cacheWritePerMillion !== undefined ? { cacheWritePerMillion } : {}),
  };
};
