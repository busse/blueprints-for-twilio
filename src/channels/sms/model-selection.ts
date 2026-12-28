// Picks the language model and the topic classifier from configuration.
//
//   AGENT_MODEL=scripted   the rule-based model in src/agent/rule-based-model.ts.
//                          No provider, no key. For local runs and tests.
//   AGENT_MODEL=anthropic  the Anthropic Messages API, with ANTHROPIC_API_KEY
//                          (a secret) and ANTHROPIC_MODEL (optional, default
//                          claude-haiku-5-5).
//
// Any other value, or anthropic without a key, is a configuration error and
// the channel refuses to run. The classifier always uses the same provider
// as the main model, with its own small output limit.

import { createAnthropicModel, DEFAULT_ANTHROPIC_MODEL } from "../../agent/anthropic-model";
import type { TopicClassifier } from "../../agent/guardrail";
import { AGENT_MANIFEST } from "../../agent/manifest";
import type { LanguageModel } from "../../agent/model";
import { createRuleBasedModel } from "../../agent/rule-based-model";
import { createModelTopicClassifier } from "../../agent/topic-classifier";

export type SelectedModels = { model: LanguageModel; topicClassifier: TopicClassifier; provider: "scripted" | "anthropic" };

export const MODEL_PROVIDERS = ["scripted", "anthropic"] as const;

export const selectModels = (
  bindings: Readonly<Record<string, unknown>>,
  options: { fetch?: typeof fetch } = {},
): SelectedModels => {
  const provider = bindings["AGENT_MODEL"];
  if (provider === "scripted") {
    const model = createRuleBasedModel();
    return { model, topicClassifier: createModelTopicClassifier({ model }), provider };
  }
  if (provider === "anthropic") {
    const apiKey = bindings["ANTHROPIC_API_KEY"];
    if (typeof apiKey !== "string" || apiKey.length === 0) {
      throw new Error("AGENT_MODEL is anthropic, but ANTHROPIC_API_KEY is not set");
    }
    const configured = bindings["ANTHROPIC_MODEL"];
    const modelId = typeof configured === "string" && configured.length > 0 ? configured : DEFAULT_ANTHROPIC_MODEL;
    const fetchOption = options.fetch ? { fetch: options.fetch } : {};
    return {
      model: createAnthropicModel({ apiKey, model: modelId, ...fetchOption }),
      topicClassifier: createModelTopicClassifier({
        model: createAnthropicModel({ apiKey, model: modelId, maxTokens: AGENT_MANIFEST.budgets.classifierOutputTokens, ...fetchOption }),
      }),
      provider,
    };
  }
  throw new Error(`AGENT_MODEL must be one of ${MODEL_PROVIDERS.join(", ")}`);
};
