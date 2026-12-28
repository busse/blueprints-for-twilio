// Creates the Twilio resources the blueprint needs and saves their ids to
// .env. make setup-twilio and make run-local call this script.
//
//   tsx scripts/setup-twilio.ts --domain <domain>        create the resources
//   tsx scripts/setup-twilio.ts --dry-run                print the plan, send nothing
//   tsx scripts/setup-twilio.ts --update-webhooks <domain>
//                                                        point the webhooks at <domain>
//   tsx scripts/setup-twilio.ts --skip-when-unconfigured exit 0 when section 1 is blank or CI is set
//   tsx scripts/setup-twilio.ts --skip-signing-key       leave out the webhook signing key
//
// Right after the API key, setup creates a webhook signing key: a
// SharedKey, a Setting that signs with it (HMAC_SHA256), and a Rule that
// applies the Setting to every webhook URL under https://<domain>/. Twilio
// then signs the blueprint's webhooks with the key's secret, which setup
// saves to .env and never prints. --update-webhooks moves the Rule to the
// new host. --skip-signing-key is for an account without the feature, and
// Twilio then signs webhooks with the auth token.
//
// The run is idempotent: a resource whose id is already in .env is skipped.
// It's also resumable: each id is written to .env as soon as it exists.
//
// Twilio rejects webhook URLs that are not public HTTPS addresses, so setup
// needs a public host before its first request: --domain, or
// TWILIO_VOICE_PUBLIC_DOMAIN in .env. A --domain value is saved to .env.
// An account that has not accepted the Predictive and Generative AI/ML
// Features Addendum gets HTTP 401 on the first create. Setup reports that
// with the steps to accept it.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  ACCOUNT_VARIABLES,
  MISSING_DOMAIN_MESSAGE,
  PUBLIC_DOMAIN_VARIABLE,
  REALTIME_INTELLIGENCE_VARIABLE,
  RESOURCE_VARIABLES,
  SIGNING_VARIABLES,
  accountSettingsAreBlank,
  publicDomainProblem,
  realtimeIntelligenceRequested,
  resourceNameProblems,
  resourceNamesFor,
  runningInContinuousIntegration,
  secretValues,
  validateAccountSettings,
  type AccountSettings,
} from "./lib/configuration";
import {
  createFileEnvironmentStore,
  parseEnvironment,
  updateEnvironment,
  type EnvironmentStore,
  type EnvironmentValues,
} from "./lib/environment-file";
import { createLogger, type Logger } from "./lib/output";
import { errorMessage, runSteps, stepIsComplete, type SetupStep } from "./lib/steps";
import {
  DEFAULT_POLL_OPTIONS,
  SIGNING_ALGORITHM,
  accountCredentials,
  createApiKey,
  createSharedKey,
  createSigningRule,
  createSigningSetting,
  EVERY_MESSAGE_RULE_WARNING,
  intelligenceRules,
  rulesThatRunOnEveryMessage,
  signingRulePrefixFor,
  updateSigningRulePrefix,
  type BasicCredentials,
  createIntelligenceConfiguration,
  createMemoryStore,
  createOrchestratorConfiguration,
  fetchHttp,
  updateIntelligenceWebhook,
  updateOrchestratorWebhook,
  updatePhoneNumberWebhook,
  webhookUrlsFor,
  type HttpFunction,
  type PollOptions,
} from "./lib/twilio-api";

export type SetupArguments = {
  mode: "create" | "update-webhooks";
  domain: string;
  dryRun: boolean;
  skipWhenUnconfigured: boolean;
  skipSigningKey: boolean;
};

export type ParsedArguments<T> = { ok: true; value: T } | { ok: false; message: string };

export const SETUP_USAGE =
  "Usage: tsx scripts/setup-twilio.ts [--domain <domain>] [--dry-run] [--skip-when-unconfigured] [--skip-signing-key] [--update-webhooks <domain>]";

/** Printed at the start of every setup run, so a first run knows what it needs. */
export const SETUP_PREREQUISITES =
  "Setup needs three things before its first request: section 1 of .env filled in, " +
  "the Predictive and Generative AI/ML Features Addendum accepted in the Twilio Console, " +
  "and a public HTTPS host for the webhook URLs (make setup-twilio DOMAIN=<host>). The README explains each one.";

/** Parses the command line. Unknown flags are an error. */
export const parseSetupArguments = (argumentList: readonly string[]): ParsedArguments<SetupArguments> => {
  const parsed: SetupArguments = { mode: "create", domain: "", dryRun: false, skipWhenUnconfigured: false, skipSigningKey: false };
  const domainFlags: string[] = [];
  for (let index = 0; index < argumentList.length; index += 1) {
    const argument = argumentList[index] ?? "";
    if (argument === "--dry-run") parsed.dryRun = true;
    else if (argument === "--skip-when-unconfigured") parsed.skipWhenUnconfigured = true;
    else if (argument === "--skip-signing-key") parsed.skipSigningKey = true;
    else if (argument === "--update-webhooks" || argument === "--domain") {
      const domain = argumentList[index + 1] ?? "";
      if (domain === "" || domain.startsWith("--")) {
        return { ok: false, message: `${argument} needs a public host name, such as the host of your ngrok tunnel.` };
      }
      const problem = publicDomainProblem(domain);
      if (problem !== null) return { ok: false, message: problem };
      if (argument === "--update-webhooks") parsed.mode = "update-webhooks";
      parsed.domain = domain.trim().toLowerCase();
      domainFlags.push(argument);
      index += 1;
    } else return { ok: false, message: `Unknown argument: ${argument}` };
  }
  if (domainFlags.length > 1) {
    return { ok: false, message: "Pass the host once. Use --update-webhooks <domain> to update webhooks, or --domain <domain> for setup." };
  }
  return { ok: true, value: parsed };
};

export type SetupDependencies = {
  store: EnvironmentStore;
  http: HttpFunction;
  write: (line: string) => void;
  processEnvironment: Readonly<Record<string, string | undefined>>;
  pollOptions: PollOptions;
};

/** The three steps that make the webhook signing key, after the API key. */
const signingSteps = (
  credentials: BasicCredentials,
  names: ReturnType<typeof resourceNamesFor>,
  http: HttpFunction,
  pollOptions: PollOptions,
  domain: string,
): SetupStep[] => [
  {
    name: "Create the webhook signing key",
    resourceType: "webhook signing key",
    resourceName: names.signingKey,
    savedVariables: [SIGNING_VARIABLES.keyId, SIGNING_VARIABLES.secret],
    printableVariable: SIGNING_VARIABLES.keyId,
    create: async () => {
      const key = await createSharedKey(http, credentials, names.signingKey);
      return { [SIGNING_VARIABLES.keyId]: key.id, [SIGNING_VARIABLES.secret]: key.secret };
    },
  },
  {
    name: "Create the webhook signing setting",
    resourceType: "webhook signing setting",
    resourceName: names.signingSetting,
    savedVariables: [SIGNING_VARIABLES.settingId],
    printableVariable: SIGNING_VARIABLES.settingId,
    create: async (environment) => ({
      [SIGNING_VARIABLES.settingId]: await createSigningSetting(http, credentials, names.signingSetting, environment[SIGNING_VARIABLES.keyId] ?? ""),
    }),
  },
  {
    name: `Create the webhook signing rule for ${signingRulePrefixFor(domain)}`,
    resourceType: "webhook signing rule",
    resourceName: names.signingRule,
    savedVariables: [SIGNING_VARIABLES.ruleId],
    printableVariable: SIGNING_VARIABLES.ruleId,
    create: async (environment) => ({
      [SIGNING_VARIABLES.ruleId]: await createSigningRule(
        http,
        credentials,
        names.signingRule,
        domain,
        environment[SIGNING_VARIABLES.settingId] ?? "",
        pollOptions,
      ),
    }),
  },
];

/**
 * The creation steps: the API key, the webhook signing key unless
 * `skipSigningKey`, then the steps in the order the reference project runs
 * them. Every webhook URL they send is on `domain`, a public host that
 * publicDomainProblem has already checked.
 */
export const buildSetupSteps = (
  settings: AccountSettings,
  http: HttpFunction,
  pollOptions: PollOptions,
  domain: string,
  options: { skipSigningKey?: boolean; realtimeIntelligence?: boolean } = {},
): SetupStep[] => {
  const credentials = accountCredentials(settings.accountSid, settings.authToken);
  const urls = webhookUrlsFor(domain);
  const names = resourceNamesFor(settings.projectName);
  const [apiKeyStep, ...resourceSteps] = buildResourceSteps(settings, http, pollOptions, credentials, urls, names, options.realtimeIntelligence === true);
  return [
    ...(apiKeyStep === undefined ? [] : [apiKeyStep]),
    ...(options.skipSigningKey === true ? [] : signingSteps(credentials, names, http, pollOptions, domain)),
    ...resourceSteps,
  ];
};

const buildResourceSteps = (
  settings: AccountSettings,
  http: HttpFunction,
  pollOptions: PollOptions,
  credentials: BasicCredentials,
  urls: ReturnType<typeof webhookUrlsFor>,
  names: ReturnType<typeof resourceNamesFor>,
  realtimeIntelligence: boolean,
): SetupStep[] => {
  return [
    {
      name: "Create the API key",
      resourceType: "API key",
      resourceName: names.apiKey,
      savedVariables: [RESOURCE_VARIABLES.apiKey, RESOURCE_VARIABLES.apiSecret],
      create: async () => {
        const apiKey = await createApiKey(http, credentials, settings.accountSid, settings.projectName);
        return { [RESOURCE_VARIABLES.apiKey]: apiKey.sid, [RESOURCE_VARIABLES.apiSecret]: apiKey.secret };
      },
    },
    {
      name: "Create the Conversation Memory store",
      resourceType: "Conversation Memory store",
      resourceName: names.memoryStore,
      savedVariables: [RESOURCE_VARIABLES.memoryStore],
      printableVariable: RESOURCE_VARIABLES.memoryStore,
      create: async () => ({
        [RESOURCE_VARIABLES.memoryStore]: await createMemoryStore(http, credentials, settings.projectName, pollOptions),
      }),
    },
    {
      name: "Create the Conversation Intelligence configuration",
      resourceType: "Conversation Intelligence configuration",
      resourceName: names.intelligenceConfiguration,
      savedVariables: [RESOURCE_VARIABLES.intelligenceConfiguration],
      printableVariable: RESOURCE_VARIABLES.intelligenceConfiguration,
      create: async () => ({
        [RESOURCE_VARIABLES.intelligenceConfiguration]: await createIntelligenceConfiguration(
          http,
          credentials,
          settings.projectName,
          urls.intelligence,
          { realtime: realtimeIntelligence },
        ),
      }),
    },
    {
      name: "Create the Conversation Orchestrator configuration",
      resourceType: "Conversation Orchestrator configuration",
      resourceName: names.orchestratorConfiguration,
      savedVariables: [RESOURCE_VARIABLES.orchestratorConfiguration],
      printableVariable: RESOURCE_VARIABLES.orchestratorConfiguration,
      create: async (environment) => ({
        [RESOURCE_VARIABLES.orchestratorConfiguration]: await createOrchestratorConfiguration(
          http,
          credentials,
          settings.projectName,
          {
            memoryStoreId: environment[RESOURCE_VARIABLES.memoryStore] ?? "",
            intelligenceConfigurationId: environment[RESOURCE_VARIABLES.intelligenceConfiguration] ?? "",
            phoneNumber: settings.phoneNumber,
            statusCallbackUrl: urls.conversationStatus,
          },
          pollOptions,
        ),
      }),
    },
  ];
};

/** Section 1 as it stands, so names can be checked even when another value is wrong. */
const settingsForNames = (environment: EnvironmentValues): AccountSettings => ({
  accountSid: environment[ACCOUNT_VARIABLES.accountSid] ?? "",
  authToken: environment[ACCOUNT_VARIABLES.authToken] ?? "",
  phoneNumber: environment[ACCOUNT_VARIABLES.phoneNumber] ?? "",
  projectName: environment[ACCOUNT_VARIABLES.projectName] ?? "",
});

const missingVariables = (environment: EnvironmentValues, variables: readonly string[]): string[] =>
  variables.filter((variable) => (environment[variable] ?? "") === "");

/**
 * Moves the signing rule and says what happened. A move Twilio is still
 * applying after 4 minutes is a warning: the other webhooks don't depend on it.
 */
const moveSigningRule = async (
  dependencies: SetupDependencies,
  credentials: BasicCredentials,
  ruleId: string,
  domain: string,
  logger: Logger,
): Promise<void> => {
  const prefix = signingRulePrefixFor(domain);
  const result = await updateSigningRulePrefix(dependencies.http, credentials, ruleId, domain, {
    sleep: dependencies.pollOptions.sleep,
    onWaiting: (note) => logger.info(note),
  });
  if (result === "already-there") logger.info(`The webhook signing rule already points at ${prefix}. Skipping.`);
  if (result === "missing") logger.warn(`The webhook signing rule ${ruleId} is not in Twilio. Clear ${SIGNING_VARIABLES.ruleId} in .env and run make setup-twilio to create it again.`);
  if (result === "still-propagating") {
    logger.warn(`Twilio accepted the move of the webhook signing rule to ${prefix} and is still applying it. The other webhooks don't depend on it, so the update carries on. Check the rule in the Twilio Console in a few minutes.`);
  }
};

const updateWebhooks = async (
  settings: AccountSettings,
  environment: EnvironmentValues,
  domain: string,
  dependencies: SetupDependencies,
  logger: Logger,
  dryRun: boolean,
  skipSigningKey: boolean,
): Promise<number> => {
  const required = [
    RESOURCE_VARIABLES.apiKey,
    RESOURCE_VARIABLES.apiSecret,
    RESOURCE_VARIABLES.intelligenceConfiguration,
    RESOURCE_VARIABLES.orchestratorConfiguration,
  ];
  const missing = missingVariables(environment, required);
  if (missing.length > 0) {
    logger.error(`${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} empty in .env. Run make setup-twilio first.`);
    return 1;
  }
  // The signing rule matches the host by prefix, so it moves with the host.
  // Until it does, webhooks to the new host are signed with the auth token.
  const ruleId = skipSigningKey ? "" : (environment[SIGNING_VARIABLES.ruleId] ?? "");
  const updates = [
    ...(ruleId === "" ? [] : ["Point the webhook signing rule at the domain"]),
    "Point the Conversation Orchestrator status callback at the domain, and close voice conversations when the call ends",
    "Point the Conversation Intelligence webhooks at the domain",
    "Point the phone number's voice webhook at the domain",
  ];
  if (skipSigningKey) logger.info("Skipping the webhook signing rule (--skip-signing-key). Twilio signs these webhooks with the auth token.");
  else if (ruleId === "") logger.info("No webhook signing rule is saved in .env, so Twilio signs these webhooks with the auth token.");
  if (dryRun) {
    updates.forEach((update, index) => logger.step(`${index + 1}/${updates.length} ${update}: would run for ${domain}.`));
    return 0;
  }
  const apiKeyCredentials = {
    username: environment[RESOURCE_VARIABLES.apiKey] ?? "",
    password: environment[RESOURCE_VARIABLES.apiSecret] ?? "",
  };
  const account = accountCredentials(settings.accountSid, settings.authToken);
  const actions: ReadonlyArray<() => Promise<unknown>> = [
    ...(ruleId === "" ? [] : [() => moveSigningRule(dependencies, account, ruleId, domain, logger)]),
    () => updateOrchestratorWebhook(dependencies.http, apiKeyCredentials, environment[RESOURCE_VARIABLES.orchestratorConfiguration] ?? "", domain),
    () => updateIntelligenceWebhook(dependencies.http, apiKeyCredentials, environment[RESOURCE_VARIABLES.intelligenceConfiguration] ?? "", domain),
    () => updatePhoneNumberWebhook(dependencies.http, account, settings.accountSid, settings.phoneNumber, domain),
  ];
  for (const [index, action] of actions.entries()) {
    const label = `${index + 1}/${actions.length} ${updates[index] ?? ""}`;
    try {
      await action();
      logger.info(`${label}: done.`);
    } catch (error) {
      logger.error(`${label} failed. ${errorMessage(error)}`);
      return 1;
    }
  }
  updateEnvironment(dependencies.store, { [PUBLIC_DOMAIN_VARIABLE]: domain });
  logger.info(`Saved ${PUBLIC_DOMAIN_VARIABLE}=${domain} to .env.`);
  return 0;
};

/** Runs setup and returns the exit code. Sends no request until every check passes. */
export const runSetup = async (argumentList: readonly string[], dependencies: SetupDependencies): Promise<number> => {
  const { store, write, processEnvironment } = dependencies;
  const logger = createLogger(write, () => secretValues(parseEnvironment(store.read())));

  const parsed = parseSetupArguments(argumentList);
  if (!parsed.ok) {
    logger.error(parsed.message);
    logger.error(SETUP_USAGE);
    return 2;
  }
  const options = parsed.value;

  if (runningInContinuousIntegration(processEnvironment)) {
    if (options.skipWhenUnconfigured) {
      logger.info("CI is set, so Twilio setup is skipped. It never runs in CI.");
      return 0;
    }
    logger.error("This target needs a Twilio account and does not run in CI. Run it on your own machine.");
    return 1;
  }

  const text = store.read();
  if (text === "") {
    logger.error(".env does not exist. Run make setup-environment first.");
    return 1;
  }
  const environment = parseEnvironment(text);

  if (options.skipWhenUnconfigured && accountSettingsAreBlank(environment)) {
    logger.info(`Twilio setup is skipped because section 1 of .env is empty. Fill in ${Object.values(ACCOUNT_VARIABLES).join(", ")}, then run make setup-twilio.`);
    return 0;
  }

  if (options.mode === "create") logger.info(SETUP_PREREQUISITES);

  // --domain wins over the host .env records. Setup always needs one.
  const setupDomain = (options.domain === "" ? (environment[PUBLIC_DOMAIN_VARIABLE] ?? "") : options.domain)
    .trim()
    .toLowerCase();
  const domainProblems =
    options.mode === "update-webhooks"
      ? []
      : setupDomain === ""
        ? [MISSING_DOMAIN_MESSAGE]
        : [publicDomainProblem(setupDomain)].filter((problem): problem is string => problem !== null);

  const validation = validateAccountSettings(environment);
  // Every name this run would create must fit Twilio's limit. A step that is
  // already done is skipped, whatever its name.
  const nameProblems =
    options.mode === "update-webhooks"
      ? []
      : resourceNameProblems(
          buildSetupSteps(
            settingsForNames(environment),
            dependencies.http,
            dependencies.pollOptions,
            setupDomain,
            { skipSigningKey: options.skipSigningKey },
          )
            .filter((step) => !stepIsComplete(step, environment))
            .map((step) => ({ resourceType: step.resourceType, name: step.resourceName })),
        );
  const problems = [...(validation.ok ? [] : validation.problems), ...domainProblems, ...nameProblems];
  if (!validation.ok || problems.length > 0) {
    problems.forEach((problem) => logger.error(problem));
    logger.error("No request was sent. Fix the values above, then run the target again.");
    return 1;
  }

  if (options.mode === "update-webhooks") {
    return updateWebhooks(validation.settings, environment, options.domain, dependencies, logger, options.dryRun, options.skipSigningKey);
  }

  logger.info(`Setting up Twilio resources for ${validation.settings.projectName}${options.dryRun ? " (dry run, no requests)" : ""}.`);
  const urls = webhookUrlsFor(setupDomain);
  logger.info(`Webhook URLs ${options.dryRun ? "it would send" : "it sends"}, on ${setupDomain}:`);
  logger.info(`  Conversation Intelligence webhooks: ${urls.intelligence}`);
  const realtimeIntelligence = realtimeIntelligenceRequested(environment);
  const everyMessageRules = rulesThatRunOnEveryMessage(intelligenceRules(urls.intelligence, { realtime: realtimeIntelligence }));
  logger.info(
    realtimeIntelligence
      ? `  Conversation Intelligence rules: ${REALTIME_INTELLIGENCE_VARIABLE} is true, so rules that run on every message are included (${everyMessageRules.length}).`
      : `  Conversation Intelligence rules: none that run on every message. Set ${REALTIME_INTELLIGENCE_VARIABLE}=true in .env to include them.`,
  );
  if (everyMessageRules.length > 0) logger.warn(EVERY_MESSAGE_RULE_WARNING);
  logger.info(`  Conversation Orchestrator status callback: ${urls.conversationStatus}`);
  logger.info(
    options.skipSigningKey
      ? "  Webhook signing key: skipped (--skip-signing-key), so Twilio signs webhooks with the auth token."
      : `  Webhook signing rule: every webhook URL under ${signingRulePrefixFor(setupDomain)} is signed with the signing key, using ${SIGNING_ALGORITHM}.`,
  );
  if (!options.dryRun && setupDomain !== (environment[PUBLIC_DOMAIN_VARIABLE] ?? "").toLowerCase()) {
    updateEnvironment(store, { [PUBLIC_DOMAIN_VARIABLE]: setupDomain });
    logger.info(`Saved ${PUBLIC_DOMAIN_VARIABLE}=${setupDomain} to .env.`);
  }
  const steps = buildSetupSteps(validation.settings, dependencies.http, dependencies.pollOptions, setupDomain, {
    skipSigningKey: options.skipSigningKey,
    realtimeIntelligence,
  });
  const exitCode = await runSteps(steps, {
    store,
    logger,
    dryRun: options.dryRun,
  });
  if (exitCode === 0 && !options.dryRun) logger.info("Twilio setup is complete. Next, run make run-local.");
  return exitCode;
};

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  process.exitCode = await runSetup(process.argv.slice(2), {
    store: createFileEnvironmentStore(resolve(process.cwd(), ".env")),
    http: fetchHttp,
    write: (line) => console.log(line),
    processEnvironment: process.env,
    pollOptions: DEFAULT_POLL_OPTIONS,
  });
}
