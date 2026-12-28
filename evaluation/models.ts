// The models the harness can run, by name on the command line:
//
//   dry                         the rule-based scripted model, no network
//   anthropic:<model id>        the Anthropic Messages API
//   openai-compatible:<model id> any Chat Completions endpoint with tool calling
//
// Any of them can end in @manifest, @off, @low, or @default to set that
// model's reasoning, so `--model anthropic:claude-haiku-5-5 --model
// anthropic:claude-haiku-5-5@default` compares two settings in one report.
//
// Keys and base URLs come from environment variables named in
// .env.example. The harness refuses to build a provider whose key is
// missing, and never prints a key.

import { createAnthropicModel } from "../src/agent/anthropic-model";
import type { LanguageModel } from "../src/agent/model";
import { createOpenAiCompatibleModel } from "../src/agent/openai-compatible-model";
import { createRuleBasedModel, RULE_BASED_MODEL_NAME } from "../src/agent/rule-based-model";
import type { RunSettings } from "./run";

export const ENVIRONMENT = {
  anthropicKey: "EVALUATION_ANTHROPIC_API_KEY",
  openAiCompatibleKey: "EVALUATION_OPENAI_COMPATIBLE_API_KEY",
  openAiCompatibleBaseUrl: "EVALUATION_OPENAI_COMPATIBLE_BASE_URL",
  /** Optional. Set to max_tokens for a host that doesn't accept max_completion_tokens. */
  openAiCompatibleMaxTokensField: "EVALUATION_OPENAI_COMPATIBLE_MAX_TOKENS_FIELD",
} as const;

export type ModelChoice = {
  /** As given on the command line. */
  name: string;
  provider: "dry" | "anthropic" | "openai-compatible";
  modelId: string;
  /** True when the harness can run it with no network. */
  offline: boolean;
  /** Reasoning for this model alone, from a suffix such as @default. Otherwise the run's setting applies. */
  reasoning?: RunSettings["reasoning"];
};

const REASONING_SUFFIX = /@(manifest|off|low|default)$/;

/**
 * Reads a --model value. A suffix such as @default or @off sets the
 * reasoning for that model alone, so one command can compare settings.
 * Throws with what's accepted.
 */
export const parseModelChoice = (name: string): ModelChoice => {
  const suffix = REASONING_SUFFIX.exec(name);
  const reasoning = suffix?.[1] as RunSettings["reasoning"] | undefined;
  const base = suffix ? name.slice(0, suffix.index) : name;
  const withReasoning = reasoning ? { reasoning } : {};
  if (base === "dry") return { name, provider: "dry", modelId: RULE_BASED_MODEL_NAME, offline: true, ...withReasoning };
  const match = /^(anthropic|openai-compatible):([^@\s]+)$/.exec(base);
  if (!match || !match[1] || !match[2]) {
    throw new Error(`unknown model ${name}. Use dry, anthropic:<model id>, or openai-compatible:<model id>, optionally followed by @manifest, @off, @low, or @default.`);
  }
  return { name, provider: match[1] as "anthropic" | "openai-compatible", modelId: match[2], offline: false, ...withReasoning };
};

/** The environment variables a choice needs. */
export const requiredEnvironment = (choice: ModelChoice): string[] => {
  if (choice.provider === "anthropic") return [ENVIRONMENT.anthropicKey];
  if (choice.provider === "openai-compatible") return [ENVIRONMENT.openAiCompatibleKey, ENVIRONMENT.openAiCompatibleBaseUrl];
  return [];
};

/**
 * Builds the model for a choice. The model is shared by the turn and the
 * topic classifier, as in the app. Throws, naming the missing variables
 * and never their values, when the environment lacks what it needs.
 */
export const buildModel = (choice: ModelChoice, environment: Readonly<Record<string, string | undefined>>, fetchImplementation?: typeof fetch): LanguageModel => {
  const missing = requiredEnvironment(choice).filter((variable) => !environment[variable]);
  if (missing.length > 0) {
    throw new Error(`${choice.name} needs ${missing.join(" and ")} in the environment. Nothing was sent.`);
  }
  switch (choice.provider) {
    case "dry":
      return createRuleBasedModel();
    case "anthropic":
      return createAnthropicModel({
        apiKey: environment[ENVIRONMENT.anthropicKey] ?? "",
        model: choice.modelId,
        ...(fetchImplementation ? { fetch: fetchImplementation } : {}),
      });
    case "openai-compatible": {
      const field = environment[ENVIRONMENT.openAiCompatibleMaxTokensField];
      return createOpenAiCompatibleModel({
        apiKey: environment[ENVIRONMENT.openAiCompatibleKey] ?? "",
        baseUrl: environment[ENVIRONMENT.openAiCompatibleBaseUrl] ?? "",
        model: choice.modelId,
        ...(field === "max_tokens" ? { maxTokensField: "max_tokens" as const } : {}),
        ...(fetchImplementation ? { fetch: fetchImplementation } : {}),
      });
    }
  }
};
