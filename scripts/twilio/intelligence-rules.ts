// Adds or removes the Conversation Intelligence rule that runs sentiment on
// every message, on the configuration .env records. Every other rule, such
// as the summary at the end of each conversation, is kept as it is.
//
//   npx tsx scripts/twilio/intelligence-rules.ts --realtime-sentiment off
//   npx tsx scripts/twilio/intelligence-rules.ts --realtime-sentiment on
//   npx tsx scripts/twilio/intelligence-rules.ts --realtime-sentiment off --dry-run
//   npx tsx scripts/twilio/intelligence-rules.ts ... --env-file <path>
//   npx tsx scripts/twilio/intelligence-rules.ts ... --allow-auth-token-fallback
//
// A run reads the configuration, and writes it back only when the rule has
// to be added or removed. "off" removes every rule whose trigger runs on
// each message, whatever its name. "on" adds the real-time sentiment rule
// when the configuration has no such rule. The webhooks of every rule are
// written on TWILIO_VOICE_PUBLIC_DOMAIN, as update-webhooks writes them.
// A dry run prints the plan and sends no request. Every request uses the
// API key.

import {
  type RunDependencies,
  defaultDependencies,
  environmentPathFrom,
  fallbackSettingsFor,
  isInvokedDirectly,
  loadEnvironment,
  parseArguments,
  reportProblems,
} from "./cli";
import { checkAccountValues, checkPublicDomain, secretValues } from "./configuration";
import { ALLOW_AUTH_TOKEN_FALLBACK_FLAG, apiKeyContext, hasApiKey } from "./credentials";
import { valueOf } from "./env-file";
import { INTELLIGENCE_CONFIGURATION_KEY, PUBLIC_DOMAIN_KEY } from "./firms";
import { createOutput } from "./output";
import {
  REALTIME_SENTIMENT_RULE_NAME,
  REALTIME_SENTIMENT_WARNING,
  everyMessageRuleNames,
  webhookUrls,
  withRealtimeSentimentRule,
  withoutEveryMessageRules,
} from "./resource-bodies";
import { getIntelligenceConfiguration, updateIntelligenceConfiguration } from "./twilio-api";

export const REALTIME_SENTIMENT_OPTION = "--realtime-sentiment";

export type IntelligenceRulesOptions = {
  realtimeSentiment: "on" | "off";
  dryRun: boolean;
  allowAuthTokenFallback?: boolean;
};

const ruleCount = (configuration: Record<string, unknown>): number =>
  Array.isArray(configuration.rules) ? configuration.rules.length : 0;

/** Runs the change and returns the process exit code. */
export const runIntelligenceRules = async (
  options: IntelligenceRulesOptions,
  dependencies: RunDependencies,
): Promise<number> => {
  const bootstrapOutput = createOutput(dependencies.write, []);
  const values = loadEnvironment(dependencies, bootstrapOutput);
  if (values === null) return 1;
  const output = createOutput(dependencies.write, secretValues(values));

  const configurationId = valueOf(values, INTELLIGENCE_CONFIGURATION_KEY);
  const domain = valueOf(values, PUBLIC_DOMAIN_KEY).trim().toLowerCase();
  const problems = [
    ...checkAccountValues(values),
    ...(hasApiKey(values) ? [] : ["No API key is set. Run make setup-twilio first, or set an API key you created in the Twilio Console."]),
    ...(configurationId.length === 0 ? [`${INTELLIGENCE_CONFIGURATION_KEY} is empty. Run make setup-twilio first.`] : []),
    ...(domain.length === 0
      ? [`${PUBLIC_DOMAIN_KEY} is empty. Run make update-webhooks DOMAIN=<host> first, so the rule's webhook has a public host.`]
      : checkPublicDomain(domain)),
  ];
  if (problems.length > 0) {
    reportProblems(output, problems);
    return 1;
  }

  const webhookUrl = webhookUrls(domain).intelligence;
  const adding = options.realtimeSentiment === "on";
  if (adding) output.warn(REALTIME_SENTIMENT_WARNING);

  if (options.dryRun) {
    output.plain("Plan (dry run, no Twilio API calls). Every call uses the API key:");
    output.step(1, 2, `Read Conversation Intelligence configuration ${configurationId}`);
    output.step(
      2,
      2,
      adding
        ? `Add the "${REALTIME_SENTIMENT_RULE_NAME}" rule, which runs on every message, with its webhook at ${webhookUrl}, unless a rule already runs on every message. Keep every other rule, and write the configuration back only if it changed`
        : `Remove every rule that runs on every message, and keep every other rule, such as the end-of-conversation summary. Write the configuration back only if it changed`,
    );
    return 0;
  }

  const context = apiKeyContext(dependencies.http, values, fallbackSettingsFor(output, options.allowAuthTokenFallback === true));
  try {
    output.step(1, 2, `Reading Conversation Intelligence configuration ${configurationId}`);
    const current = await getIntelligenceConfiguration(context, configurationId);
    const before = everyMessageRuleNames(current);
    output.info(
      before.length === 0
        ? `It has ${ruleCount(current)} rules, none of which runs on every message.`
        : `It has ${ruleCount(current)} rules. These run on every message: ${before.join(", ")}.`,
    );
    if (adding ? before.length > 0 : before.length === 0) {
      output.step(2, 2, adding ? "A rule already runs on every message. Nothing to change." : "No rule runs on every message. Nothing to change.");
      return 0;
    }
    const next = adding ? withRealtimeSentimentRule(current, webhookUrl) : withoutEveryMessageRules(current, webhookUrl);
    output.step(
      2,
      2,
      adding
        ? `Adding the "${REALTIME_SENTIMENT_RULE_NAME}" rule and keeping the other ${ruleCount(current)}`
        : `Removing ${before.join(", ")} and keeping the other ${ruleCount(next)}`,
    );
    await updateIntelligenceConfiguration(context, configurationId, next);
    output.plain(
      adding
        ? "Real-time sentiment is on. Run make intelligence-rules REALTIME=off to turn it off."
        : "Real-time sentiment is off. Conversation Intelligence now runs only the rules that wait for the end of a conversation.",
    );
    return 0;
  } catch (failure) {
    output.error(failure instanceof Error ? failure.message : "The run stopped on an unknown error.");
    output.plain("Nothing else was changed. Fix the problem and run the same command again. It is safe to repeat.");
    return 1;
  }
};

export const main = async (argumentList: readonly string[]): Promise<number> => {
  const parsed = parseArguments(argumentList, ["--dry-run", ALLOW_AUTH_TOKEN_FALLBACK_FLAG], [REALTIME_SENTIMENT_OPTION, "--env-file"]);
  const dependencies = defaultDependencies(environmentPathFrom(argumentList));
  const choice = parsed.options.get(REALTIME_SENTIMENT_OPTION);
  const problems = [
    ...parsed.problems,
    ...(choice === "on" || choice === "off" ? [] : [`Pass ${REALTIME_SENTIMENT_OPTION} on or ${REALTIME_SENTIMENT_OPTION} off (through make, REALTIME=on or REALTIME=off).`]),
  ];
  if (problems.length > 0) {
    reportProblems(createOutput(dependencies.write, []), problems);
    return 1;
  }
  return runIntelligenceRules(
    {
      realtimeSentiment: choice === "on" ? "on" : "off",
      dryRun: parsed.flags.has("--dry-run"),
      allowAuthTokenFallback: parsed.flags.has(ALLOW_AUTH_TOKEN_FALLBACK_FLAG),
    },
    dependencies,
  );
};

if (isInvokedDirectly(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
