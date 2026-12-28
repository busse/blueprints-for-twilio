// Creates the Twilio resources the app needs and records their ids in .env.
//
//   npx tsx scripts/twilio/setup.ts --domain <host>           create what is missing
//   npx tsx scripts/twilio/setup.ts --dry-run                 print the plan, make no calls
//   npx tsx scripts/twilio/setup.ts --firm harbor-ridge       one firm only
//   npx tsx scripts/twilio/setup.ts --update-webhooks <host>  point webhooks at a host
//   npx tsx scripts/twilio/setup.ts --env-file <path>         use another .env file
//   npx tsx scripts/twilio/setup.ts --allow-auth-token-fallback
//                                     retry a call with the auth token when
//                                     the API key is rejected with 401 or 403
//   npx tsx scripts/twilio/setup.ts --skip-signing-key
//                                     leave out the webhook signing key, for
//                                     an account without the feature
//
// Order: one API key, the webhook signing key (a SharedKey, a Setting that
// signs with it, and a Rule for https://<host>/, see signing.ts), one
// shared Conversation Intelligence configuration (the end-of-conversation
// summary only, unless TWILIO_INTELLIGENCE_REALTIME_SENTIMENT=true in .env
// also asks for sentiment on every message), then for each firm a
// Conversation Memory store and a Conversation Configuration linked to it.
// A step whose id is already in .env is skipped, and each new id is written
// to .env as soon as Twilio returns it, so an interrupted run picks up
// where it stopped. The signing secret goes straight to .env and is masked
// in every line printed. No step buys, releases, or deletes a phone number.
//
// Names: update-webhooks also gives the Conversation Intelligence
// configuration, each Conversation Memory store, and each Conversation
// Configuration the display name and description a fresh setup would give
// it today, and prints what each had before. A name that already matches is
// left alone. display-names.ts cites the Twilio pages for each call.
//
// update-webhooks keeps every rule the Conversation Intelligence
// configuration has and only moves its webhooks. To add or remove the
// real-time rule on a configuration that exists, use intelligence-rules.ts
// (make intelligence-rules).
//
// Voice conversations: setup creates each Conversation Configuration with
// the voice channel's statusTimeouts set to null, so a call's conversation
// closes when the call ends, as Twilio's Conversation lifecycle page
// recommends (see VOICE_STATUS_TIMEOUTS in resource-bodies.ts).
// update-webhooks sets the same value on a configuration that exists and
// prints what it had before. Running it again changes nothing more.
//
// Webhook host: Twilio rejects a webhook URL that is not a public HTTPS
// address, so setup needs a real public host before its first request.
// It comes from --domain, or from TWILIO_VOICE_PUBLIC_DOMAIN in .env, and
// every webhook URL setup sends uses it. A --domain value is written to
// .env before the first request.
//
// Terms: an account that has not accepted the Predictive and Generative
// AI/ML Features Addendum answers the first create with HTTP 401. That is
// reported with the steps to accept it and never treated as a rejected
// credential. See twilio-api.ts.
//
// Credentials: every request uses the API key. When .env has no key, the
// first step creates one with the auth token, and that is the only request
// setup sends with the token. See credentials.ts.

import {
  DEFAULT_POLL_INTERVAL_MILLISECONDS,
  DEFAULT_POLL_MAX_ATTEMPTS,
  type RunDependencies,
  defaultDependencies,
  environmentPathFrom,
  fallbackSettingsFor,
  firmsOf,
  isInvokedDirectly,
  loadEnvironment,
  parseArguments,
  reportProblems,
} from "./cli";
import {
  checkAccountValues,
  checkPhoneNumbers,
  checkProjectName,
  checkPublicDomain,
  checkResourceNameLengths,
  checkSetupDomain,
  checkWebhookValues,
  firmsWithoutPhoneNumber,
  secretValues,
  setupDomainOf,
} from "./configuration";
import {
  ALLOW_AUTH_TOKEN_FALLBACK_FLAG,
  type CredentialName,
  type FallbackSettings,
  apiKeyContext,
  authTokenContext,
  credentialModeOf,
  describeCredentialMode,
  hasApiKey,
} from "./credentials";
import { updateEnvironmentFile, valueOf } from "./env-file";
import {
  ACCOUNT_SID_KEY,
  API_KEY_CREATED_BY_SETUP_KEY,
  API_KEY_SECRET_KEY,
  API_KEY_SID_KEY,
  INTELLIGENCE_CONFIGURATION_KEY,
  MEMORY_STORE_KEY_PREFIX,
  MEMORY_STORE_LIMIT,
  PROJECT_NAME_KEY,
  PUBLIC_DOMAIN_KEY,
  REALTIME_SENTIMENT_KEY,
  RESOURCE_NAME_MAXIMUM_LENGTH,
  SIGNING_ALGORITHM,
  SIGNING_CREATED_BY_SETUP_KEY,
  SIGNING_KEY_ID_KEY,
  SIGNING_RULE_ID_KEY,
  SIGNING_SECRET_KEY,
  SIGNING_SETTING_ID_KEY,
  conversationConfigurationKey,
  memoryStoreKey,
  phoneNumberKey,
  resourceNames,
} from "./firms";
import { changedNameFields, compareNames, nameChangeNote, namesMatch, wantedNameList, wantedNames } from "./display-names";
import { SKIP_SIGNING_KEY_FLAG, SKIP_SIGNING_KEY_NOTE, checkSigningValues, hasSigningKey, withSigningPart } from "./signing";
import { type Output, createOutput } from "./output";
import {
  REALTIME_SENTIMENT_WARNING,
  VOICE_CLOSES_AT_CALL_END,
  buildConversationConfigurationBody,
  buildIntelligenceConfigurationBody,
  describeVoiceStatusTimeouts,
  everyMessageRuleNames,
  memoryStoreDescription,
  mergeConversationConfiguration,
  mergeIntelligenceConfiguration,
  voiceClosesAtCallEnd,
  webhookUrls,
} from "./resource-bodies";
import {
  type ApiContext,
  type CreationResult,
  createApiKey,
  createConversationConfiguration,
  createIntelligenceConfiguration,
  createMemoryStore,
  findConversationConfigurationId,
  findIncomingPhoneNumberSid,
  findMemoryStore,
  getConversationConfiguration,
  getIntelligenceConfiguration,
  isApiError,
  operationResultId,
  pollOperation,
  apiErrorOf,
  updateConversationConfiguration,
  updateIntelligenceConfiguration,
  updateMemoryStoreNames,
  updatePhoneNumberVoiceWebhook,
  buildSigningRuleBody,
  buildSigningSettingBody,
  createSharedKey,
  createWebhookRule,
  createWebhookSetting,
  pollWebhookOperation,
  getWebhookRule,
  type WebhookOperationPolling,
  rulePrefixFor,
  updateWebhookRulePrefix,
} from "./twilio-api";

export type SetupOptions = {
  dryRun: boolean;
  firm: string | null;
  updateWebhooksDomain: string | null;
  /** The public host for webhook URLs. When null, setup reads TWILIO_VOICE_PUBLIC_DOMAIN from .env. */
  domain?: string | null;
  /** Lets a call retry with the auth token after the API key gets 401 or 403. Off by default. */
  allowAuthTokenFallback?: boolean;
  /** Leaves out the webhook signing key, so Twilio keeps signing with the auth token. Off by default. */
  skipSigningKey?: boolean;
};

/**
 * One planned step: what it makes, the id already recorded for it, if any,
 * and the credential its create call would send.
 */
export type PlannedStep = {
  /** The kind of resource, such as "Conversation Memory store". */
  resourceType: string;
  /** The name a create would send. A recorded resource keeps whatever name it has in Twilio. */
  name: string;
  /**
   * What the plan prints. A step to create shows the new name. A recorded
   * step shows its kind and firm only, since its name in Twilio may differ.
   */
  label: string;
  environmentKey: string;
  recordedId: string;
  credential: CredentialName;
  /** False for the API key, whose SID output never prints. */
  showRecordedId: boolean;
};

export const planSetup = (
  values: ReadonlyMap<string, string>,
  firms: readonly string[],
  options: { skipSigningKey?: boolean } = {},
): PlannedStep[] => {
  const projectName = valueOf(values, PROJECT_NAME_KEY);
  const names = resourceNames(projectName);
  const labelFor = (resourceType: string, name: string, recordedId: string, slug: string | null): string => {
    if (recordedId.length === 0) return `${resourceType} ${name}`;
    return slug === null ? resourceType : `${resourceType} for ${slug}`;
  };
  const resourceStep = (
    resourceType: string,
    name: string,
    environmentKey: string,
    slug: string | null,
  ): PlannedStep => {
    const recordedId = valueOf(values, environmentKey);
    return {
      resourceType,
      name,
      label: labelFor(resourceType, name, recordedId, slug),
      environmentKey,
      recordedId,
      credential: "API key",
      showRecordedId: true,
    };
  };
  const apiKeyRecordedId = hasApiKey(values) ? valueOf(values, API_KEY_SID_KEY) : "";
  return [
    {
      resourceType: "API key",
      name: names.apiKey,
      label: labelFor("API key", names.apiKey, apiKeyRecordedId, null),
      environmentKey: API_KEY_SID_KEY,
      recordedId: apiKeyRecordedId,
      credential: "auth token",
      showRecordedId: false,
    },
    ...(options.skipSigningKey === true
      ? []
      : [
          // A key id without its secret stops the run in checkSigningValues.
          resourceStep("Webhook signing key", names.signingKey, SIGNING_KEY_ID_KEY, null),
          resourceStep("Webhook signing setting", names.signingSetting, SIGNING_SETTING_ID_KEY, null),
          resourceStep("Webhook signing rule", names.signingRule, SIGNING_RULE_ID_KEY, null),
        ]),
    resourceStep(
      "Conversation Intelligence configuration",
      names.intelligenceConfiguration,
      INTELLIGENCE_CONFIGURATION_KEY,
      null,
    ),
    ...firms.flatMap((slug) => [
      resourceStep("Conversation Memory store", names.memoryStore(slug), memoryStoreKey(slug), slug),
      resourceStep(
        "Conversation Configuration",
        names.conversationConfiguration(slug),
        conversationConfigurationKey(slug),
        slug,
      ),
    ]),
  ];
};

/** The steps a run would create, which are the ones with no recorded id. */
export const stepsToCreate = (plan: readonly PlannedStep[]): PlannedStep[] =>
  plan.filter((step) => step.recordedId.length === 0);

/**
 * Counts the stores .env already records (for any firm) plus the ones this
 * run would create. Stores made outside these scripts aren't counted.
 */
export const memoryStoreCountAfterSetup = (
  values: ReadonlyMap<string, string>,
  firms: readonly string[],
): number => {
  const recorded = new Set(
    Array.from(values)
      .filter(([key, value]) => key.startsWith(MEMORY_STORE_KEY_PREFIX) && value.trim().length > 0)
      .map(([key]) => key),
  );
  const toCreate = firms.filter((slug) => !recorded.has(memoryStoreKey(slug))).length;
  return recorded.size + toCreate;
};

/** Printed at the start of every setup run, so a first run knows what it needs. */
export const SETUP_PREREQUISITES =
  "Setup needs three things before its first request: an API key or the auth token in .env, " +
  "the Predictive and Generative AI/ML Features Addendum accepted in the Twilio Console, " +
  "and a public HTTPS host for the webhook URLs (--domain, or DOMAIN= through make). docs/twilio-setup.md explains each one.";

/** Only true, 1, or yes turns the real-time rule on. Anything else, or nothing, leaves it off. */
export const realtimeSentimentRequested = (values: ReadonlyMap<string, string>): boolean =>
  ["true", "1", "yes"].includes(valueOf(values, REALTIME_SENTIMENT_KEY).trim().toLowerCase());

/** The rules a new Conversation Intelligence configuration gets, in words. */
const intelligenceRulesDescription = (realtimeSentiment: boolean): string =>
  realtimeSentiment
    ? "real-time sentiment on every message, and a summary at the end of each conversation"
    : `a summary at the end of each conversation only. Real-time sentiment on every message is off (${REALTIME_SENTIMENT_KEY} is not true)`;

const printCredentialMode = (output: Output, values: ReadonlyMap<string, string>): void =>
  output.plain(`Credentials: ${describeCredentialMode(credentialModeOf(values))}.`);

const printPlan = (output: Output, plan: readonly PlannedStep[]): void => {
  output.plain("Plan (dry run, no Twilio API calls):");
  plan.forEach((step, index) => {
    const action = (() => {
      if (step.recordedId.length === 0) {
        return `create with the ${step.credential}, then write ${step.environmentKey}`;
      }
      return step.showRecordedId
        ? `skip, ${step.environmentKey} records ${step.recordedId}`
        : `skip, ${step.environmentKey} is set`;
    })();
    output.step(index + 1, plan.length, `${step.label}: ${action}`);
  });
  const toCreate = stepsToCreate(plan);
  output.plain(`${toCreate.length} of ${plan.length} resources would be created.`);
  if (toCreate.length === 0) return;
  output.plain(`Names this run would create (Twilio allows ${RESOURCE_NAME_MAXIMUM_LENGTH} characters):`);
  for (const step of toCreate) {
    output.plain(`  ${step.name} (${step.name.length} characters, ${step.resourceType})`);
  }
};

const printSetupWebhookUrls = (output: Output, domain: string, skipSigningKey: boolean, realtimeSentiment: boolean): void => {
  const urls = webhookUrls(domain);
  output.plain(`Webhook URLs for the resources this run creates, on ${domain}:`);
  output.plain(`  Conversation Intelligence webhooks: ${urls.intelligence}`);
  output.plain(`  Conversation Intelligence rules: ${intelligenceRulesDescription(realtimeSentiment)}`);
  output.plain(`  Conversation Configuration status callbacks: ${urls.conversationStatus}`);
  output.plain(`  Conversation Configurations: ${VOICE_CLOSES_AT_CALL_END}`);
  if (skipSigningKey) {
    output.plain(SKIP_SIGNING_KEY_NOTE);
  } else {
    output.plain(
      `  Webhook signing rule: every webhook URL that starts with ${rulePrefixFor(domain)} is signed with the signing key, using ${SIGNING_ALGORITHM}.`,
    );
  }
};

/** How a run waits for a Webhooks Operation: its own 4 minute budget, with one line before it waits. */
const operationPolling = (state: RunState): WebhookOperationPolling => ({
  wait: state.dependencies.wait,
  onWaiting: (note) => state.output.info(note),
});

/**
 * Creates the SharedKey, the Setting, and the Rule, skipping each one .env
 * records. Each id is saved as soon as Twilio returns it. The secret is
 * masked before anything else is printed, then saved straight to .env.
 */
const createSigningKey = async (
  state: RunState,
  domain: string,
  step: (message: string) => void,
): Promise<void> => {
  const { output, values } = state;
  const names = resourceNames(valueOf(values, PROJECT_NAME_KEY));

  if (hasSigningKey(values)) {
    step(`The webhook signing key is already recorded as ${valueOf(values, SIGNING_KEY_ID_KEY)}. Skipping.`);
  } else {
    step(`Creating the webhook signing key ${names.signingKey}`);
    const created = await createSharedKey(keyContext(state), names.signingKey);
    output.addSecret(created.secret);
    output.info(`Created webhook signing key ${created.id}. Its secret goes to .env only and is never printed.`);
    record(state, {
      [SIGNING_KEY_ID_KEY]: created.id,
      [SIGNING_SECRET_KEY]: created.secret,
      [SIGNING_CREATED_BY_SETUP_KEY]: withSigningPart(values, "key"),
    });
  }

  const settingId = valueOf(values, SIGNING_SETTING_ID_KEY);
  if (settingId.length > 0) {
    step(`The webhook signing setting is already recorded as ${settingId}. Skipping.`);
  } else {
    step(`Creating the webhook signing setting ${names.signingSetting} (${SIGNING_ALGORITHM})`);
    const id = await createWebhookSetting(
      keyContext(state),
      buildSigningSettingBody(names.signingSetting, valueOf(values, SIGNING_KEY_ID_KEY), SIGNING_ALGORITHM),
    );
    output.info(`Created webhook signing setting ${id}.`);
    record(state, { [SIGNING_SETTING_ID_KEY]: id, [SIGNING_CREATED_BY_SETUP_KEY]: withSigningPart(values, "setting") });
  }

  const ruleId = valueOf(values, SIGNING_RULE_ID_KEY);
  if (ruleId.length > 0) {
    step(`The webhook signing rule is already recorded as ${ruleId}. Skipping.`);
    return;
  }
  const prefix = rulePrefixFor(domain);
  step(`Creating the webhook signing rule ${names.signingRule} for ${prefix}`);
  const callName = "Create webhook signing rule";
  const created = await createWebhookRule(
    keyContext(state),
    buildSigningRuleBody(names.signingRule, prefix, valueOf(values, SIGNING_SETTING_ID_KEY)),
  );
  if (created.ruleId !== null) {
    record(state, { [SIGNING_RULE_ID_KEY]: created.ruleId, [SIGNING_CREATED_BY_SETUP_KEY]: withSigningPart(values, "rule") });
  }
  if (created.operationId === null) {
    if (created.ruleId === null) throw apiErrorOf(callName, null, "the response had neither a Rule id nor an Operation id");
    return;
  }
  const outcome = await pollWebhookOperation(keyContext(state), created.operationId, callName, created.retryAfterSeconds, operationPolling(state));
  if (outcome.kind === "still-running") {
    if (created.ruleId === null) {
      throw apiErrorOf(callName, null, "Twilio is still applying the rule and its id is not known yet. Run make setup-twilio again in a few minutes.");
    }
    output.warn(
      `The webhook signing rule ${created.ruleId} was created and recorded in .env, and Twilio is still applying it. ` +
        "Setup carries on. Run make twilio-status in a few minutes to check it.",
    );
    return;
  }
  if (created.ruleId === null) {
    const resourceId = typeof outcome.body.resourceId === "string" && outcome.body.resourceId.length > 0 ? outcome.body.resourceId : null;
    if (resourceId === null) throw apiErrorOf(callName, null, "the operation finished without a Rule id");
    record(state, { [SIGNING_RULE_ID_KEY]: resourceId, [SIGNING_CREATED_BY_SETUP_KEY]: withSigningPart(values, "rule") });
  }
  output.info(`Twilio finished the rule. Webhooks to ${prefix} are signed with the signing key.`);
};

type RunState = {
  values: Map<string, string>;
  output: Output;
  dependencies: RunDependencies;
  fallback: FallbackSettings;
};

/** "A", "A and B", or "A, B, and C". */
const joinedKeys = (keys: readonly string[]): string =>
  keys.length <= 2 ? keys.join(" and ") : `${keys.slice(0, -1).join(", ")}, and ${keys.at(-1) ?? ""}`;

const record = (state: RunState, updates: Record<string, string>): void => {
  updateEnvironmentFile(state.dependencies.environmentPath, updates);
  for (const [key, value] of Object.entries(updates)) state.values.set(key, value);
  state.output.info(`Saved ${joinedKeys(Object.keys(updates))} to .env.`);
};

/** Every request after the key exists goes through here. */
const keyContext = (state: RunState): ApiContext => {
  if (!hasApiKey(state.values)) {
    throw new Error("No API key is set, so the request was not sent. Run make setup-twilio first.");
  }
  return apiKeyContext(state.dependencies.http, state.values, state.fallback);
};

const settleCreation = async (
  state: RunState,
  creation: CreationResult,
  callName: string,
  resolveId: (operation: Record<string, unknown>) => Promise<string | null> | string | null,
): Promise<string> => {
  if (creation.kind === "resource") return creation.id;
  state.output.info("Twilio accepted the request. Waiting for the operation to finish.");
  const operation = await pollOperation(keyContext(state), creation.statusUrl, {
    callName,
    maxAttempts: state.dependencies.pollMaxAttempts ?? DEFAULT_POLL_MAX_ATTEMPTS,
    intervalMilliseconds:
      state.dependencies.pollIntervalMilliseconds ?? DEFAULT_POLL_INTERVAL_MILLISECONDS,
    wait: state.dependencies.wait,
  });
  const id = await resolveId(operation);
  if (id === null) throw apiErrorOf(callName, null, "the operation finished without an id");
  return id;
};

const createResources = async (
  state: RunState,
  firms: readonly string[],
  domain: string,
  skipSigningKey: boolean,
): Promise<void> => {
  const { output, values } = state;
  const urls = webhookUrls(domain);
  const names = resourceNames(valueOf(values, PROJECT_NAME_KEY));
  const accountSid = valueOf(values, ACCOUNT_SID_KEY);
  const total = 2 + (skipSigningKey ? 0 : 3) + firms.length * 2;
  let current = 0;

  current += 1;
  if (hasApiKey(values)) {
    output.step(
      current,
      total,
      `The API key is already set in .env (${describeCredentialMode(credentialModeOf(values))}). Skipping.`,
    );
  } else {
    output.step(current, total, `Creating the API key ${names.apiKey} with the auth token`);
    const apiKey = await createApiKey(authTokenContext(state.dependencies.http, values), accountSid, names.apiKey);
    output.addSecret(apiKey.secret);
    output.addSecret(apiKey.sid);
    output.info(`Created API key ${names.apiKey}. Every later request uses it.`);
    record(state, {
      [API_KEY_SID_KEY]: apiKey.sid,
      [API_KEY_SECRET_KEY]: apiKey.secret,
      [API_KEY_CREATED_BY_SETUP_KEY]: "true",
    });
  }

  const skipIfRecorded = (key: string, label: string): boolean => {
    const recordedId = valueOf(values, key);
    if (recordedId.length === 0) return false;
    output.step(current, total, `${label} is already recorded as ${recordedId}. Skipping.`);
    return true;
  };

  if (skipSigningKey) {
    output.info(SKIP_SIGNING_KEY_NOTE);
  } else {
    await createSigningKey(state, domain, (message) => {
      current += 1;
      output.step(current, total, message);
    });
  }

  current += 1;
  if (!skipIfRecorded(INTELLIGENCE_CONFIGURATION_KEY, "The Conversation Intelligence configuration")) {
    const realtimeSentiment = realtimeSentimentRequested(values);
    output.step(current, total, `Creating the Conversation Intelligence configuration ${names.intelligenceConfiguration}`);
    const id = await createIntelligenceConfiguration(
      keyContext(state),
      buildIntelligenceConfigurationBody(names.intelligenceConfiguration, urls.intelligence, { realtimeSentiment }),
    );
    output.info(`Created Conversation Intelligence configuration ${id} with ${intelligenceRulesDescription(realtimeSentiment)}.`);
    record(state, { [INTELLIGENCE_CONFIGURATION_KEY]: id });
  }

  for (const slug of firms) {
    current += 1;
    const storeKey = memoryStoreKey(slug);
    if (!skipIfRecorded(storeKey, `The Conversation Memory store for ${slug}`)) {
      const displayName = names.memoryStore(slug);
      output.step(current, total, `Creating the Conversation Memory store ${displayName}`);
      const callName = `Create Conversation Memory store ${displayName}`;
      const creation = await createMemoryStore(keyContext(state), displayName, memoryStoreDescription(displayName));
      const id = await settleCreation(state, creation, callName, operationResultId);
      output.info(`Created Conversation Memory store ${id}.`);
      record(state, { [storeKey]: id });
    }

    current += 1;
    const configurationKey = conversationConfigurationKey(slug);
    if (!skipIfRecorded(configurationKey, `The Conversation Configuration for ${slug}`)) {
      const displayName = names.conversationConfiguration(slug);
      output.step(current, total, `Creating the Conversation Configuration ${displayName}`);
      const callName = `Create Conversation Configuration ${displayName}`;
      const creation = await createConversationConfiguration(
        keyContext(state),
        buildConversationConfigurationBody({
          displayName,
          memoryStoreId: valueOf(values, storeKey),
          intelligenceConfigurationId: valueOf(values, INTELLIGENCE_CONFIGURATION_KEY),
          phoneNumber: phoneNumberOf(values, slug),
          statusCallbackUrl: urls.conversationStatus,
        }),
      );
      const id = await settleCreation(state, creation, callName, () =>
        findConversationConfigurationId(keyContext(state), displayName),
      );
      output.info(`Created Conversation Configuration ${id}, where ${VOICE_CLOSES_AT_CALL_END}.`);
      if (phoneNumberOf(values, slug) === null) {
        output.info(`${slug} has no phone number, so this configuration has no capture rules yet.`);
      }
      record(state, { [configurationKey]: id });
    }
  }
};

/** The Rule update-webhooks moves, or "" when none is recorded or the signing key is skipped. */
const ruleIdToUpdate = (values: ReadonlyMap<string, string>, skipSigningKey: boolean): string =>
  skipSigningKey ? "" : valueOf(values, SIGNING_RULE_ID_KEY);

/**
 * Moves the signing Rule to the host. A Rule that already points there is
 * left alone. The other steps don't depend on the Rule, so an Operation
 * still running when the wait runs out is a warning, and the run carries on.
 */
const moveSigningRule = async (state: RunState, context: ApiContext, ruleId: string, domain: string): Promise<void> => {
  const { output } = state;
  const prefix = rulePrefixFor(domain);
  const rule = await getWebhookRule(context, ruleId);
  if (rule === null) {
    output.warn(`The webhook signing rule ${ruleId} is not in Twilio, so webhooks are signed with the auth token. Clear ${SIGNING_RULE_ID_KEY} in .env and run make setup-twilio to create it again.`);
    return;
  }
  if (rule.prefix === prefix) {
    output.info(`The webhook signing rule already points at ${prefix}. Skipping.`);
    return;
  }
  const callName = "Update webhook signing rule";
  const updated = await updateWebhookRulePrefix(context, ruleId, prefix);
  if (updated.operationId === null) return;
  const outcome = await pollWebhookOperation(context, updated.operationId, callName, updated.retryAfterSeconds, operationPolling(state));
  if (outcome.kind === "still-running") {
    output.warn(
      `Twilio accepted the move of the webhook signing rule to ${prefix} and is still applying it. ` +
        "The other webhooks don't depend on it, so the update carries on. Run make twilio-status in a few minutes to check the rule's prefix.",
    );
  }
};

/** Printed when PROJECT_NAME can't say what a resource should be named. */
export const NAMES_LEFT_AS_THEY_ARE =
  `${PROJECT_NAME_KEY} is not a name setup accepts, so display names and descriptions are left as they are.`;

/**
 * Renames a firm's Conversation Memory store when its name or description
 * differs from what setup would give it today. A store that already matches
 * gets no request. Returns false when Twilio refused the change. The
 * webhooks don't depend on a store's name, so a refusal is a warning and the
 * update carries on.
 */
const renameMemoryStore = async (
  state: RunState,
  context: ApiContext,
  slug: string,
  storeId: string,
  wanted: { displayName: string; description: string },
): Promise<boolean> => {
  const { output } = state;
  const subject = `${slug}: Conversation Memory store ${storeId}`;
  const store = await findMemoryStore(context, storeId);
  if (store === null) {
    output.warn(`${subject} is not in Twilio, so it was not renamed. Clear ${memoryStoreKey(slug)} in .env and run make setup-twilio to create it again.`);
    return true;
  }
  const comparison = compareNames(store, wanted);
  if (namesMatch(comparison)) {
    output.info(nameChangeNote(subject, comparison));
    return true;
  }
  const callName = "Update Conversation Memory store";
  try {
    const statusUrl = await updateMemoryStoreNames(context, storeId, changedNameFields(comparison));
    if (statusUrl !== null) {
      await pollOperation(context, statusUrl, {
        callName,
        maxAttempts: state.dependencies.pollMaxAttempts ?? DEFAULT_POLL_MAX_ATTEMPTS,
        intervalMilliseconds: state.dependencies.pollIntervalMilliseconds ?? DEFAULT_POLL_INTERVAL_MILLISECONDS,
        wait: state.dependencies.wait,
      });
    }
  } catch (failure) {
    if (isApiError(failure) && failure.kind === "terms-not-accepted") throw failure;
    const reason = failure instanceof Error ? failure.message : "unknown error";
    output.warn(
      `${subject} keeps the name ${comparison.current.displayName ?? "(no name)"}, because Twilio did not accept the new name ${comparison.wanted.displayName}. ${reason} ` +
        "Its webhooks don't depend on its name, so the update carries on. Rename it in the Twilio Console, or fix the cause and run the update again.",
    );
    return false;
  }
  output.info(nameChangeNote(subject, comparison));
  return true;
};

/** Returns how many resources kept a name Twilio did not let the run change. */
const updateWebhooks = async (
  state: RunState,
  firms: readonly string[],
  domain: string,
  skipSigningKey: boolean,
): Promise<number> => {
  const { output, values } = state;
  const urls = webhookUrls(domain);
  const accountSid = valueOf(values, ACCOUNT_SID_KEY);
  const context = keyContext(state);
  const total = webhookStepCount(values, firms, skipSigningKey);
  const wanted = wantedNames(values);
  let current = 0;
  let namesNotChanged = 0;
  if (wanted === null) output.warn(NAMES_LEFT_AS_THEY_ARE);

  const ruleId = ruleIdToUpdate(values, skipSigningKey);
  if (skipSigningKey) {
    output.info(SKIP_SIGNING_KEY_NOTE);
  } else if (ruleId.length === 0) {
    output.info("No webhook signing rule is recorded, so Twilio signs these webhooks with the auth token. Run make setup-twilio to create one.");
  } else {
    // The Rule matches by URL prefix, so it has to move with the host or
    // webhooks to the new host fall back to the auth token.
    current += 1;
    output.step(current, total, `Pointing webhook signing rule ${ruleId} at ${rulePrefixFor(domain)}`);
    await moveSigningRule(state, context, ruleId, domain);
  }

  current += 1;
  const intelligenceId = valueOf(values, INTELLIGENCE_CONFIGURATION_KEY);
  if (intelligenceId.length === 0) {
    output.step(current, total, "No Conversation Intelligence configuration is recorded. Skipping.");
  } else {
    output.step(current, total, `Pointing Conversation Intelligence ${intelligenceId} at ${urls.intelligence}`);
    const currentConfiguration = await getIntelligenceConfiguration(context, intelligenceId);
    const everyMessage = everyMessageRuleNames(currentConfiguration);
    if (everyMessage.length > 0) {
      output.warn(`The configuration keeps its ${everyMessage.length === 1 ? "rule" : "rules"} that run on every message: ${everyMessage.join(", ")}. ${REALTIME_SENTIMENT_WARNING}`);
    }
    const merged = mergeIntelligenceConfiguration(currentConfiguration, urls.intelligence);
    if (wanted === null) {
      await updateIntelligenceConfiguration(context, intelligenceId, merged);
    } else {
      const comparison = compareNames(currentConfiguration, wanted.intelligenceConfiguration);
      await updateIntelligenceConfiguration(context, intelligenceId, { ...merged, ...wanted.intelligenceConfiguration });
      output.info(nameChangeNote(`Conversation Intelligence configuration ${intelligenceId}`, comparison));
    }
  }

  for (const slug of firms) {
    const configurationId = valueOf(values, conversationConfigurationKey(slug));
    const phoneNumber = phoneNumberOf(values, slug);
    const storeId = valueOf(values, memoryStoreKey(slug));

    current += 1;
    output.step(current, total, `Pointing Conversation Configuration ${configurationId} (${slug}) at ${urls.conversationStatus}`);
    // The firm's store is named in the same step, since the configuration links to it.
    if (wanted !== null && storeId.length > 0) {
      const renamed = await renameMemoryStore(state, context, slug, storeId, wanted.memoryStore(slug));
      if (!renamed) namesNotChanged += 1;
    }
    const currentConfiguration = await getConversationConfiguration(context, configurationId);
    output.info(voiceLifecycleNote(slug, currentConfiguration));
    const merged = mergeConversationConfiguration(currentConfiguration, {
      statusCallbackUrl: urls.conversationStatus,
      phoneNumber,
    });
    const wantedConfigurationNames = wanted?.conversationConfiguration(slug) ?? null;
    await updateConversationConfiguration(
      context,
      configurationId,
      wantedConfigurationNames === null ? merged : { ...merged, ...wantedConfigurationNames },
    );
    if (wantedConfigurationNames !== null) {
      output.info(nameChangeNote(`${slug}: Conversation Configuration ${configurationId}`, compareNames(currentConfiguration, wantedConfigurationNames)));
    }

    if (phoneNumber === null) {
      output.info(`${slug} has no phone number. Its capture rules and voice webhook are left as they are.`);
      continue;
    }
    current += 1;
    output.step(current, total, `Binding ${phoneNumber} (${slug}) and pointing its voice webhook at ${urls.voice} and its call status callback at ${urls.callStatus}`);
    const phoneNumberSid = await findIncomingPhoneNumberSid(context, accountSid, phoneNumber);
    if (phoneNumberSid === null) {
      throw apiErrorOf(
        "Look up incoming phone number",
        null,
        `${phoneNumber} is not a number in this account. These scripts never buy numbers, so add it in the Twilio Console and run again.`,
      );
    }
    await updatePhoneNumberVoiceWebhook(context, accountSid, phoneNumberSid, urls.voice, urls.callStatus);
  }

  record(state, { [PUBLIC_DOMAIN_KEY]: domain });
  return namesNotChanged;
};

/**
 * What update-webhooks says about one firm's voice conversations before it
 * writes the configuration back. Twilio applies a configuration change to
 * new conversations only, so a conversation already open keeps its timeouts.
 */
export const voiceLifecycleNote = (slug: string, currentConfiguration: Record<string, unknown>): string =>
  voiceClosesAtCallEnd(currentConfiguration)
    ? `${slug}: voice conversations already close when the call ends. Kept.`
    : `${slug}: ${describeVoiceStatusTimeouts(currentConfiguration)} until now. ` +
      `From this update, ${VOICE_CLOSES_AT_CALL_END}. A conversation already open keeps the setting it started with.`;

const webhookStepCount = (values: ReadonlyMap<string, string>, firms: readonly string[], skipSigningKey: boolean): number =>
  (ruleIdToUpdate(values, skipSigningKey).length > 0 ? 1 : 0) +
  1 +
  firms.length +
  firms.filter((slug) => phoneNumberOf(values, slug) !== null).length;

const printWebhookPlan = (
  output: Output,
  values: ReadonlyMap<string, string>,
  firms: readonly string[],
  domain: string,
  skipSigningKey: boolean,
): void => {
  const urls = webhookUrls(domain);
  output.plain("Plan (dry run, no Twilio API calls). Every call uses the API key:");
  const total = webhookStepCount(values, firms, skipSigningKey);
  const wanted = wantedNames(values);
  let current = 0;
  const ruleId = ruleIdToUpdate(values, skipSigningKey);
  if (skipSigningKey) output.plain(SKIP_SIGNING_KEY_NOTE);
  if (wanted === null) output.plain(NAMES_LEFT_AS_THEY_ARE);
  const namePart = (displayName: string | undefined): string =>
    displayName === undefined ? "" : `, and the name ${displayName} with setup's description`;
  if (ruleId.length > 0) {
    current += 1;
    output.step(current, total, `Webhook signing rule ${ruleId}: prefix ${rulePrefixFor(domain)}, unless it already has it (API key)`);
  }
  current += 1;
  output.step(current, total, `Conversation Intelligence webhooks: ${urls.intelligence}${namePart(wanted?.intelligenceConfiguration.displayName)} (API key)`);
  for (const slug of firms) {
    current += 1;
    output.step(current, total, `Conversation Configuration for ${slug}: status callback ${urls.conversationStatus}, ${VOICE_CLOSES_AT_CALL_END}${namePart(wanted?.conversationConfiguration(slug).displayName)} (API key)`);
    if (wanted !== null && valueOf(values, memoryStoreKey(slug)).length > 0) {
      output.plain(`  Conversation Memory store for ${slug}: the name ${wanted.memoryStore(slug).displayName} with setup's description, sent only if either differs (API key)`);
    }
    const phoneNumber = phoneNumberOf(values, slug);
    if (phoneNumber !== null) {
      current += 1;
      output.step(current, total, `Phone number ${phoneNumber} for ${slug}: capture rules, voice webhook ${urls.voice}, and call status callback ${urls.callStatus} (API key)`);
    }
  }
};

/** The firm's number, or null when its key is empty. */
const phoneNumberOf = (values: ReadonlyMap<string, string>, slug: string): string | null => {
  const phoneNumber = valueOf(values, phoneNumberKey(slug));
  return phoneNumber.length > 0 ? phoneNumber : null;
};

const reportFirmsWithoutNumber = (
  output: Output,
  values: ReadonlyMap<string, string>,
  firms: readonly string[],
): void => {
  const missing = firmsWithoutPhoneNumber(values, firms);
  if (missing.length === 0) return;
  output.warn(
    `${missing.length} of ${firms.length} firms have no phone number: ${missing.join(", ")}. ` +
      "Their Conversation Configurations get no capture rules, so no call or message reaches them. " +
      "To add one later, set its number in .env and run make update-webhooks DOMAIN=<host>.",
  );
};

const selectFirms = (
  allFirms: readonly string[],
  firm: string | null,
): { firms: readonly string[]; problems: string[] } => {
  if (firm === null) return { firms: allFirms, problems: [] };
  return allFirms.includes(firm)
    ? { firms: [firm], problems: [] }
    : { firms: [], problems: [`Unknown firm "${firm}". Known firms: ${allFirms.join(", ")}.`] };
};

/** Runs setup or a webhook update and returns the process exit code. */
export const runSetup = async (
  options: SetupOptions,
  dependencies: RunDependencies,
): Promise<number> => {
  const bootstrapOutput = createOutput(dependencies.write, []);
  const values = loadEnvironment(dependencies, bootstrapOutput);
  if (values === null) return 1;
  const output = createOutput(dependencies.write, secretValues(values));

  const selection = selectFirms(firmsOf(dependencies), options.firm);
  const domain = options.updateWebhooksDomain;
  const domainOption = options.domain ?? null;
  const setupDomain = setupDomainOf(values, domainOption);
  const skipSigningKey = options.skipSigningKey === true;
  if (domain === null) output.plain(SETUP_PREREQUISITES);
  const problems = [
    ...selection.problems,
    ...checkAccountValues(values),
    ...(domain === null
      ? [
          ...checkProjectName(values),
          ...(skipSigningKey ? [] : checkSigningValues(values)),
          ...checkResourceNameLengths(stepsToCreate(planSetup(values, selection.firms, { skipSigningKey }))),
          ...checkPhoneNumbers(values, selection.firms),
          ...checkSetupDomain(setupDomain),
        ]
      : [
          ...(domainOption === null
            ? []
            : ["Pass the host to --update-webhooks only. --domain is for setup runs."]),
          ...checkPublicDomain(domain),
          ...checkWebhookValues(values, selection.firms),
          ...checkResourceNameLengths(wantedNameList(values, selection.firms)),
          ...checkPhoneNumbers(values, selection.firms),
        ]),
  ];

  if (domain === null) {
    const storeCount = memoryStoreCountAfterSetup(values, selection.firms);
    if (storeCount > MEMORY_STORE_LIMIT) {
      problems.push(
        `This run would leave ${storeCount} Conversation Memory stores recorded in .env. Twilio allows ${MEMORY_STORE_LIMIT} per account.`,
      );
    }
  }

  if (problems.length > 0) {
    reportProblems(output, problems);
    return 1;
  }

  printCredentialMode(output, values);
  const realtimeSentiment = realtimeSentimentRequested(values);
  if (domain === null && realtimeSentiment && valueOf(values, INTELLIGENCE_CONFIGURATION_KEY).length === 0) {
    output.warn(REALTIME_SENTIMENT_WARNING);
  }

  if (options.dryRun) {
    if (domain === null) {
      printPlan(output, planSetup(values, selection.firms, { skipSigningKey }));
      printSetupWebhookUrls(output, setupDomain, skipSigningKey, realtimeSentiment);
    } else {
      printWebhookPlan(output, values, selection.firms, domain, options.skipSigningKey === true);
    }
    reportFirmsWithoutNumber(output, values, selection.firms);
    return 0;
  }

  const state: RunState = {
    values,
    output,
    dependencies,
    fallback: fallbackSettingsFor(output, options.allowAuthTokenFallback === true),
  };
  try {
    if (domain === null) {
      output.plain(`Setting up Twilio resources for ${selection.firms.length} firms. Webhook URLs use ${setupDomain}.`);
      if (setupDomain !== valueOf(values, PUBLIC_DOMAIN_KEY).toLowerCase()) {
        record(state, { [PUBLIC_DOMAIN_KEY]: setupDomain });
      }
      await createResources(state, selection.firms, setupDomain, skipSigningKey);
      output.plain("Twilio setup is complete. Run make twilio-status to check each resource.");
    } else {
      output.plain(`Updating Twilio webhooks for ${domain}.`);
      const namesNotChanged = await updateWebhooks(state, selection.firms, domain, options.skipSigningKey === true);
      output.plain("Webhooks are updated.");
      if (namesNotChanged > 0) {
        output.error(
          `${namesNotChanged} ${namesNotChanged === 1 ? "resource keeps a name" : "resources keep names"} Twilio did not let this run change. The warnings above say which. ` +
            "Fix the cause and run the update again. It is safe to repeat.",
        );
        reportFirmsWithoutNumber(output, values, selection.firms);
        return 1;
      }
    }
    reportFirmsWithoutNumber(output, values, selection.firms);
    return 0;
  } catch (failure) {
    output.error(failure instanceof Error ? failure.message : "The run stopped on an unknown error.");
    // The terms message already says what to do and to run the same command again.
    if (isApiError(failure) && failure.kind === "terms-not-accepted") return 1;
    output.plain(
      domain === null
        ? "Ids created before the failure are saved in .env. Fix the problem and run make setup-twilio again to continue."
        : "Fix the problem and run the webhook update again. It is safe to repeat.",
    );
    return 1;
  }
};

export const main = async (argumentList: readonly string[]): Promise<number> => {
  const parsed = parseArguments(
    argumentList,
    ["--dry-run", ALLOW_AUTH_TOKEN_FALLBACK_FLAG, SKIP_SIGNING_KEY_FLAG],
    ["--firm", "--update-webhooks", "--domain", "--env-file"],
  );
  const dependencies = defaultDependencies(environmentPathFrom(argumentList));
  if (parsed.problems.length > 0) {
    reportProblems(createOutput(dependencies.write, []), parsed.problems);
    return 1;
  }
  return runSetup(
    {
      dryRun: parsed.flags.has("--dry-run"),
      firm: parsed.options.get("--firm") ?? null,
      updateWebhooksDomain: parsed.options.get("--update-webhooks") ?? null,
      domain: parsed.options.get("--domain") ?? null,
      allowAuthTokenFallback: parsed.flags.has(ALLOW_AUTH_TOKEN_FALLBACK_FLAG),
      skipSigningKey: parsed.flags.has(SKIP_SIGNING_KEY_FLAG),
    },
    dependencies,
  );
};

if (isInvokedDirectly(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
