// Creates the custom Twilio Conversation Intelligence language operators the
// supervision loop reads, and adds one rule to the shared Conversation
// Intelligence configuration that runs them when a conversation ends.
//
//   npx tsx scripts/twilio/supervision-operators.ts --dry-run
//   npx tsx scripts/twilio/supervision-operators.ts
//   npx tsx scripts/twilio/supervision-operators.ts --env-file <path>
//   npx tsx scripts/twilio/supervision-operators.ts --allow-auth-token-fallback
//
// The operators come from SUPERVISION_OPERATORS in
// src/supervision/operators.ts, the same list the webhook reads results
// with. Each id is written to .env as soon as Twilio returns it, and an
// operator .env already records is skipped, so a rerun creates nothing
// twice. The rule runs at CONVERSATION_END only. A rule on every message
// cost more than the rest of a call on a real account
// (docs/twilio-setup.md), so this never adds one. Every other rule in the
// configuration is kept. A dry run prints the plan and sends no request.
// Every request uses the API key.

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
import { updateEnvironmentFile, valueOf } from "./env-file";
import { INTELLIGENCE_CONFIGURATION_KEY, PUBLIC_DOMAIN_KEY } from "./firms";
import { createOutput } from "./output";
import { mergeIntelligenceConfiguration, webhookUrls } from "./resource-bodies";
import { createOperator, getIntelligenceConfiguration, isRecord, updateIntelligenceConfiguration } from "./twilio-api";
import { SUPERVISION_OPERATORS, operatorRequestBody, type OperatorKey } from "../../src/supervision/operators";

/** Where each operator's id is recorded in .env. */
export const SUPERVISION_OPERATOR_ENV_KEYS: Readonly<Record<OperatorKey, string>> = {
  third_party: "TWILIO_SUPERVISION_OPERATOR_THIRD_PARTY",
  availability_before_rebooking: "TWILIO_SUPERVISION_OPERATOR_AVAILABILITY",
  follow_through: "TWILIO_SUPERVISION_OPERATOR_FOLLOW_THROUGH",
};

export const SUPERVISION_RULE_NAME = "Supervision review";

/** The rule that runs the supervision operators when a conversation ends. */
export const supervisionRule = (webhookUrl: string, operatorIds: readonly string[]): Record<string, unknown> => ({
  displayName: SUPERVISION_RULE_NAME,
  operators: operatorIds.map((id) => ({ id })),
  triggers: [{ on: "CONVERSATION_END" }],
  actions: [{ type: "WEBHOOK", method: "POST", url: webhookUrl }],
});

/**
 * A configuration read back from Twilio, made writable with every webhook on
 * `webhookUrl`, with the supervision rule set to these operators. A rule
 * already named "Supervision review" is replaced, and every other rule is kept.
 */
export const withSupervisionRule = (
  current: Record<string, unknown>,
  webhookUrl: string,
  operatorIds: readonly string[],
): Record<string, unknown> => {
  const merged = mergeIntelligenceConfiguration(current, webhookUrl);
  const rules = Array.isArray(merged.rules) ? merged.rules.filter(isRecord) : [];
  const others = rules.filter((rule) => rule.displayName !== SUPERVISION_RULE_NAME);
  return { ...merged, rules: [...others, supervisionRule(webhookUrl, operatorIds)] };
};

export type SupervisionOperatorsOptions = { dryRun: boolean; allowAuthTokenFallback?: boolean };

/** Runs the setup and returns the process exit code. */
export const runSupervisionOperators = async (
  options: SupervisionOperatorsOptions,
  dependencies: RunDependencies,
): Promise<number> => {
  const values = loadEnvironment(dependencies, createOutput(dependencies.write, []));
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
  const total = SUPERVISION_OPERATORS.length + 2;
  const recorded = (key: OperatorKey) => valueOf(values, SUPERVISION_OPERATOR_ENV_KEYS[key]);

  if (options.dryRun) {
    output.plain("Plan (dry run, no Twilio API calls). Every call uses the API key:");
    SUPERVISION_OPERATORS.forEach((definition, index) => {
      const id = recorded(definition.key);
      output.step(
        index + 1,
        total,
        id.length > 0
          ? `Operator "${definition.displayName}" is already recorded as ${id}. Skip it`
          : `Create the operator "${definition.displayName}" (JSON output: ${Object.keys(definition.outputSchema.properties).join(", ")}) and record its id as ${SUPERVISION_OPERATOR_ENV_KEYS[definition.key]}`,
      );
    });
    output.step(total - 1, total, `Read Conversation Intelligence configuration ${configurationId}`);
    output.step(
      total,
      total,
      `Set the "${SUPERVISION_RULE_NAME}" rule to run the ${SUPERVISION_OPERATORS.length} operators when a conversation ends, with its webhook at ${webhookUrl}. Keep every other rule`,
    );
    return 0;
  }

  const context = apiKeyContext(dependencies.http, values, fallbackSettingsFor(output, options.allowAuthTokenFallback === true));
  try {
    const ids: string[] = [];
    for (const [index, definition] of SUPERVISION_OPERATORS.entries()) {
      const existing = recorded(definition.key);
      if (existing.length > 0) {
        output.step(index + 1, total, `Operator "${definition.displayName}" is already recorded as ${existing}. Skipping.`);
        ids.push(existing);
        continue;
      }
      output.step(index + 1, total, `Creating the operator "${definition.displayName}"`);
      const id = await createOperator(context, operatorRequestBody(definition));
      updateEnvironmentFile(dependencies.environmentPath, { [SUPERVISION_OPERATOR_ENV_KEYS[definition.key]]: id });
      output.info(`Created operator ${id} and recorded it as ${SUPERVISION_OPERATOR_ENV_KEYS[definition.key]}.`);
      ids.push(id);
    }
    output.step(total - 1, total, `Reading Conversation Intelligence configuration ${configurationId}`);
    const current = await getIntelligenceConfiguration(context, configurationId);
    output.step(total, total, `Setting the "${SUPERVISION_RULE_NAME}" rule and keeping every other rule`);
    await updateIntelligenceConfiguration(context, configurationId, withSupervisionRule(current, webhookUrl, ids));
    output.plain(`The supervision operators run when each conversation ends, and post to ${webhookUrl}.`);
    return 0;
  } catch (failure) {
    output.error(failure instanceof Error ? failure.message : "The run stopped on an unknown error.");
    output.plain("Operators already created are recorded in .env. Fix the problem and run the same command again. It is safe to repeat.");
    return 1;
  }
};

export const main = async (argumentList: readonly string[]): Promise<number> => {
  const parsed = parseArguments(argumentList, ["--dry-run", ALLOW_AUTH_TOKEN_FALLBACK_FLAG], ["--env-file"]);
  const dependencies = defaultDependencies(environmentPathFrom(argumentList));
  if (parsed.problems.length > 0) {
    reportProblems(createOutput(dependencies.write, []), parsed.problems);
    return 1;
  }
  return runSupervisionOperators(
    { dryRun: parsed.flags.has("--dry-run"), allowAuthTokenFallback: parsed.flags.has(ALLOW_AUTH_TOKEN_FALLBACK_FLAG) },
    dependencies,
  );
};

if (isInvokedDirectly(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
