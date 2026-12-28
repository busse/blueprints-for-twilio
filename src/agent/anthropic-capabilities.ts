// Which reasoning parameters each Claude model accepts, so the Anthropic
// model sends only what a model can honor. From the thinking, effort, and
// prompt caching pages under platform.claude.com/docs, read December 10,
// 2026:
//
// - https://platform.claude.com/docs/en/build-with-claude/thinking.md
// - https://platform.claude.com/docs/en/build-with-claude/effort.md
// - https://platform.claude.com/docs/en/build-with-claude/prompt-caching.md
//
// A model that isn't in the table gets neither `thinking` nor
// `output_config`, so an unknown model is never sent a parameter it may
// reject. The request then runs at the model's own defaults, and the
// response says so.

export type Effort = "low" | "medium" | "high";

export type AnthropicCapabilities = {
  /** The row's name, for reports. */
  family: string;
  /** Whether thinking runs when the request leaves `thinking` out. */
  thinkingByDefault: boolean;
  /**
   * How to turn thinking off: the `thinking` type to send, "already-off"
   * when the model doesn't think unless asked, or null when it can't be
   * turned off.
   */
  thinkingOff: "disabled" | "between_tools" | "already-off" | null;
  /** Whether the model accepts `output_config.effort`. */
  effort: boolean;
  /** The shortest prefix the prompt cache stores, in tokens. */
  cacheMinimumTokens: number;
};

type Row = AnthropicCapabilities & { pattern: RegExp };

// Order matters: the first pattern that matches a model id wins.
const TABLE: readonly Row[] = [
  { pattern: /^claude-mythos-preview/, family: "Claude Mythos Preview", thinkingByDefault: true, thinkingOff: null, effort: true, cacheMinimumTokens: 2_048 },
  { pattern: /^claude-(fable|mythos)-/, family: "Claude Fable and Mythos 5 and later", thinkingByDefault: true, thinkingOff: null, effort: true, cacheMinimumTokens: 512 },
  { pattern: /^claude-opus-5-5/, family: "Claude Opus 5.5", thinkingByDefault: true, thinkingOff: null, effort: true, cacheMinimumTokens: 512 },
  { pattern: /^claude-sonnet-5-5/, family: "Claude Sonnet 5.5", thinkingByDefault: true, thinkingOff: "between_tools", effort: true, cacheMinimumTokens: 512 },
  { pattern: /^claude-haiku-5-5/, family: "Claude Haiku 5.5", thinkingByDefault: true, thinkingOff: "disabled", effort: true, cacheMinimumTokens: 512 },
  { pattern: /^claude-opus-5(?![-.]\d)/, family: "Claude Opus 5", thinkingByDefault: true, thinkingOff: "disabled", effort: true, cacheMinimumTokens: 512 },
  { pattern: /^claude-sonnet-5(?![-.]\d)/, family: "Claude Sonnet 5", thinkingByDefault: true, thinkingOff: "disabled", effort: true, cacheMinimumTokens: 1_024 },
  { pattern: /^claude-opus-4-8/, family: "Claude Opus 4.8", thinkingByDefault: false, thinkingOff: "already-off", effort: true, cacheMinimumTokens: 1_024 },
  { pattern: /^claude-opus-4-7/, family: "Claude Opus 4.7", thinkingByDefault: false, thinkingOff: "already-off", effort: true, cacheMinimumTokens: 2_048 },
  { pattern: /^claude-opus-4-6/, family: "Claude Opus 4.6", thinkingByDefault: false, thinkingOff: "already-off", effort: true, cacheMinimumTokens: 4_096 },
  { pattern: /^claude-sonnet-4-6/, family: "Claude Sonnet 4.6", thinkingByDefault: false, thinkingOff: "already-off", effort: true, cacheMinimumTokens: 1_024 },
  { pattern: /^claude-opus-4-5/, family: "Claude Opus 4.5", thinkingByDefault: false, thinkingOff: "already-off", effort: true, cacheMinimumTokens: 4_096 },
  { pattern: /^claude-sonnet-4-5/, family: "Claude Sonnet 4.5", thinkingByDefault: false, thinkingOff: "already-off", effort: false, cacheMinimumTokens: 1_024 },
  { pattern: /^claude-haiku-4-5/, family: "Claude Haiku 4.5", thinkingByDefault: false, thinkingOff: "already-off", effort: false, cacheMinimumTokens: 4_096 },
];

/** The row for a model id, or null for a model the table doesn't know. */
export const anthropicCapabilitiesFor = (model: string): AnthropicCapabilities | null => {
  const row = TABLE.find((entry) => entry.pattern.test(model));
  if (!row) return null;
  const { pattern: _pattern, ...capabilities } = row;
  return capabilities;
};
