// Deletes the Twilio resources that .env records, in the reverse of the
// order setup made them, and clears each id from .env once it's gone. A
// resource Twilio no longer has counts as gone, so a rerun after a partial
// failure picks up where it stopped. Without --yes it prints what it would
// delete and makes no calls. It never deletes or releases a phone number.
//
// Every delete uses the API key, except the API key itself:
//
//   - A key you brought (no TWILIO_API_KEY_CREATED_BY_SETUP=true in .env) is
//     never deleted, and stays in .env.
//   - A key setup created is deleted last, with the auth token. Whether a
//     key can delete itself is unconfirmed, so destroy doesn't try it.
//   - A key setup created, with no auth token in .env, is left in place, and
//     destroy says how to delete it in the Twilio Console.
//
// The webhook signing key goes in three deletes: the Rule (and destroy
// waits for its Operation), then the Setting, then the SharedKey. Only
// the parts TWILIO_WEBHOOK_SIGNING_CREATED_BY_SETUP names are deleted.
//
//   npx tsx scripts/twilio/destroy.ts           print what would be deleted
//   npx tsx scripts/twilio/destroy.ts --yes     delete
//   npx tsx scripts/twilio/destroy.ts --env-file <path> --yes
//   npx tsx scripts/twilio/destroy.ts --yes --allow-auth-token-fallback

import {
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
import { checkAccountValues, secretValues } from "./configuration";
import {
  ALLOW_AUTH_TOKEN_FALLBACK_FLAG,
  type CredentialName,
  apiKeyContext,
  authTokenContext,
  credentialModeOf,
  describeCredentialMode,
  hasApiKey,
  hasAuthToken,
} from "./credentials";
import { updateEnvironmentFile, valueOf } from "./env-file";
import {
  ACCOUNT_SID_KEY,
  API_KEY_CREATED_BY_SETUP_KEY,
  API_KEY_SECRET_KEY,
  API_KEY_SID_KEY,
  AUTH_TOKEN_KEY,
  CONVERSATION_CONFIGURATION_KEY_PREFIX,
  INTELLIGENCE_CONFIGURATION_KEY,
  MEMORY_STORE_KEY_PREFIX,
  PROJECT_NAME_KEY,
  SIGNING_CREATED_BY_SETUP_KEY,
  SIGNING_KEY_ID_KEY,
  SIGNING_RULE_ID_KEY,
  SIGNING_SECRET_KEY,
  SIGNING_SETTING_ID_KEY,
  memoryStoreKey,
  resourceNames,
} from "./firms";
import { type Output, createOutput } from "./output";
import {
  type ApiContext,
  type DeleteResult,
  deleteApiKey,
  deleteConversationConfiguration,
  deleteIntelligenceConfiguration,
  deleteMemoryStore,
  deleteSharedKey,
  deleteWebhookRule,
  deleteWebhookSetting,
  pollWebhookOperation,
  type WebhookOperationPolling,
  apiErrorOf,
} from "./twilio-api";
import { type SigningPart, signingPartsCreatedBySetup, signingPartsValue } from "./signing";

export type DestroyOptions = {
  yes: boolean;
  /** Lets a delete retry with the auth token after the API key gets 401 or 403. Off by default. */
  allowAuthTokenFallback?: boolean;
};

type Deletion = {
  label: string;
  environmentKey: string;
  id: string;
  /** Other keys to clear with this one, such as the API key secret. */
  alsoClear: string[];
  /** Keys to rewrite once this one is gone, such as the signing parts setup created. */
  alsoSet?: Record<string, string>;
  credential: CredentialName;
  remove: (context: ApiContext) => Promise<DeleteResult>;
};

/** How destroy waits for a Webhooks Operation, such as a Rule delete. */
export type OperationPolling = WebhookOperationPolling;

/**
 * What happens to the API key in .env:
 *   none            no key is set
 *   kept            the person brought it, so it's never deleted
 *   delete          setup created it and the auth token is set, so it's deleted last
 *   left-no-token   setup created it, but there's no auth token to delete it with
 */
export type ApiKeyDisposition = "none" | "kept" | "delete" | "left-no-token";

export type DestroyPlan = {
  deletions: Deletion[];
  apiKeyDisposition: ApiKeyDisposition;
  apiKeyName: string;
  /** Signing parts .env records that setup didn't create, so destroy leaves them. */
  signingKept: string[];
};

export const apiKeyDispositionOf = (values: ReadonlyMap<string, string>): ApiKeyDisposition => {
  const mode = credentialModeOf(values);
  if (mode === "token-only") return "none";
  if (mode === "brought-key") return "kept";
  return hasAuthToken(values) ? "delete" : "left-no-token";
};

/**
 * Firms are visited in reverse, and within each firm the Conversation
 * Configuration goes before the Conversation Memory store it points at.
 * Recorded keys for firms outside the known list are included too, so
 * nothing .env records is left behind. The webhook signing parts setup
 * created come after the Conversation Intelligence configuration, and the
 * API key, when destroy may delete it, always comes last.
 */
export const planDestroy = (
  values: ReadonlyMap<string, string>,
  firms: readonly string[],
  polling: OperationPolling = { wait: async () => undefined },
): DestroyPlan => {
  const accountSid = valueOf(values, ACCOUNT_SID_KEY);
  const knownSuffixes = new Set(firms.map((slug) => memoryStoreKey(slug).slice(MEMORY_STORE_KEY_PREFIX.length)));
  const otherSuffixes = Array.from(values.keys())
    .flatMap((key) =>
      key.startsWith(MEMORY_STORE_KEY_PREFIX)
        ? [key.slice(MEMORY_STORE_KEY_PREFIX.length)]
        : key.startsWith(CONVERSATION_CONFIGURATION_KEY_PREFIX)
          ? [key.slice(CONVERSATION_CONFIGURATION_KEY_PREFIX.length)]
          : [],
    )
    .filter((suffix, index, all) => !knownSuffixes.has(suffix) && all.indexOf(suffix) === index);
  const suffixesInSetupOrder = [
    ...firms.map((slug) => memoryStoreKey(slug).slice(MEMORY_STORE_KEY_PREFIX.length)),
    ...otherSuffixes,
  ];

  const perFirm = [...suffixesInSetupOrder].reverse().flatMap((suffix): Deletion[] => {
    const configurationKey = `${CONVERSATION_CONFIGURATION_KEY_PREFIX}${suffix}`;
    const storeKey = `${MEMORY_STORE_KEY_PREFIX}${suffix}`;
    const configurationId = valueOf(values, configurationKey);
    const storeId = valueOf(values, storeKey);
    return [
      {
        label: `Conversation Configuration ${configurationId}`,
        environmentKey: configurationKey,
        id: configurationId,
        alsoClear: [],
        credential: "API key",
        remove: (context) => deleteConversationConfiguration(context, configurationId),
      },
      {
        label: `Conversation Memory store ${storeId}`,
        environmentKey: storeKey,
        id: storeId,
        alsoClear: [],
        credential: "API key",
        remove: (context) => deleteMemoryStore(context, storeId),
      },
    ];
  });

  const intelligenceId = valueOf(values, INTELLIGENCE_CONFIGURATION_KEY);
  const apiKeySid = valueOf(values, API_KEY_SID_KEY);
  const apiKeyName = resourceNames(valueOf(values, PROJECT_NAME_KEY)).apiKey;
  const apiKeyDisposition = apiKeyDispositionOf(values);
  const intelligence: Deletion = {
    label: `Conversation Intelligence configuration ${intelligenceId}`,
    environmentKey: INTELLIGENCE_CONFIGURATION_KEY,
    id: intelligenceId,
    alsoClear: [],
    credential: "API key",
    remove: (context) => deleteIntelligenceConfiguration(context, intelligenceId),
  };
  const signing = planSigningDeletions(values, polling);
  const apiKey: Deletion[] =
    apiKeyDisposition === "delete"
      ? [
          {
            label: `API key ${apiKeyName}`,
            environmentKey: API_KEY_SID_KEY,
            id: apiKeySid,
            alsoClear: [API_KEY_SECRET_KEY, API_KEY_CREATED_BY_SETUP_KEY],
            credential: "auth token",
            remove: (context) => deleteApiKey(context, accountSid, apiKeySid),
          },
        ]
      : [];
  return {
    deletions: [...perFirm, intelligence, ...signing.deletions, ...apiKey].filter((deletion) => deletion.id.length > 0),
    apiKeyDisposition,
    apiKeyName,
    signingKept: signing.kept,
  };
};

/**
 * The signing Rule, then the Setting, then the SharedKey: Twilio refuses to
 * delete a Setting a Rule still references, or a key a Setting still
 * references (409). Only the parts TWILIO_WEBHOOK_SIGNING_CREATED_BY_SETUP
 * names are deleted. After each one the flag is rewritten without it.
 */
const planSigningDeletions = (
  values: ReadonlyMap<string, string>,
  polling: OperationPolling,
): { deletions: Deletion[]; kept: string[] } => {
  const created = signingPartsCreatedBySetup(values);
  const remaining = new Set(created);
  const ruleId = valueOf(values, SIGNING_RULE_ID_KEY);
  const settingId = valueOf(values, SIGNING_SETTING_ID_KEY);
  const keyId = valueOf(values, SIGNING_KEY_ID_KEY);
  const deletions: Deletion[] = [];
  const kept: string[] = [];
  const add = (part: SigningPart, id: string, deletion: Omit<Deletion, "alsoSet" | "id" | "credential">): void => {
    if (id.length === 0) return;
    if (!created.has(part)) {
      kept.push(`${deletion.label.charAt(0).toLowerCase()}${deletion.label.slice(1)}`);
      return;
    }
    remaining.delete(part);
    deletions.push({ ...deletion, id, credential: "API key", alsoSet: { [SIGNING_CREATED_BY_SETUP_KEY]: signingPartsValue(remaining) } });
  };
  add("rule", ruleId, {
    label: `Webhook signing rule ${ruleId}`,
    environmentKey: SIGNING_RULE_ID_KEY,
    alsoClear: [],
    remove: async (context) => {
      const deleted = await deleteWebhookRule(context, ruleId);
      // The Setting can be deleted only once the Rule is gone.
      if (deleted.operationId !== null) {
        const callName = "Delete webhook signing rule";
        const outcome = await pollWebhookOperation(context, deleted.operationId, callName, deleted.retryAfterSeconds, polling);
        if (outcome.kind === "still-running") {
          // Twilio refuses to delete the Setting while the Rule is there, so stop here.
          throw apiErrorOf(callName, null, "Twilio accepted the delete and is still applying it. Run make destroy-twilio YES=1 again in a few minutes.");
        }
      }
      return deleted.result;
    },
  });
  add("setting", settingId, {
    label: `Webhook signing setting ${settingId}`,
    environmentKey: SIGNING_SETTING_ID_KEY,
    alsoClear: [],
    remove: (context) => deleteWebhookSetting(context, settingId),
  });
  add("key", keyId, {
    label: `Webhook signing key ${keyId}`,
    environmentKey: SIGNING_KEY_ID_KEY,
    alsoClear: [SIGNING_SECRET_KEY],
    remove: (context) => deleteSharedKey(context, keyId),
  });
  return { deletions, kept };
};

/** Destroy sends every delete but the key's own with the API key, so it needs one. */
const checkDestroyCredentials = (values: ReadonlyMap<string, string>, plan: DestroyPlan): string[] =>
  plan.deletions.some((deletion) => deletion.credential === "API key") && !hasApiKey(values)
    ? [
        `${API_KEY_SID_KEY} and ${API_KEY_SECRET_KEY} are empty. Destroy deletes resources with an API key and uses the auth token only to delete a key setup created. Set an API key you created in the Twilio Console.`,
      ]
    : [];

const reportApiKeyDisposition = (output: Output, plan: DestroyPlan): void => {
  if (plan.apiKeyDisposition === "kept") {
    output.plain("The API key in .env was not created by setup, so destroy leaves it in place.");
  }
  if (plan.apiKeyDisposition === "left-no-token") {
    output.warn(
      `The API key ${plan.apiKeyName} was created by setup, but ${AUTH_TOKEN_KEY} is empty, so destroy did not delete it. ` +
        `Delete it in the Twilio Console, then clear ${API_KEY_SID_KEY}, ${API_KEY_SECRET_KEY}, and ${API_KEY_CREATED_BY_SETUP_KEY} in .env. ` +
        `Or set ${AUTH_TOKEN_KEY} and run make destroy-twilio YES=1 again to delete it here.`,
    );
  }
  for (const label of plan.signingKept) {
    output.plain(`The ${label} in .env was not created by setup, so destroy leaves it in place.`);
  }
};

export const runDestroy = async (
  options: DestroyOptions,
  dependencies: RunDependencies,
): Promise<number> => {
  const values = loadEnvironment(dependencies, createOutput(dependencies.write, []));
  if (values === null) return 1;
  const output = createOutput(dependencies.write, secretValues(values));

  const plan = planDestroy(values, firmsOf(dependencies), {
    wait: dependencies.wait,
    onWaiting: (note) => output.info(note),
  });
  const { deletions } = plan;
  const leftoverExitCode = plan.apiKeyDisposition === "left-no-token" ? 1 : 0;
  if (deletions.length === 0) {
    output.plain("Nothing to delete. No Twilio resource ids are recorded in .env.");
    reportApiKeyDisposition(output, plan);
    return leftoverExitCode;
  }

  output.plain(`Credentials: ${describeCredentialMode(credentialModeOf(values))}.`);
  if (!options.yes) {
    output.plain("These Twilio resources would be deleted, in this order:");
    deletions.forEach((deletion, index) =>
      output.step(index + 1, deletions.length, `${deletion.label} (${deletion.credential})`),
    );
    output.plain("Phone numbers are never deleted or released.");
    reportApiKeyDisposition(output, plan);
    output.error("Nothing was deleted. Run again with --yes (make destroy-twilio YES=1) to delete them.");
    return 1;
  }

  const problems = [...checkAccountValues(values), ...checkDestroyCredentials(values, plan)];
  if (problems.length > 0) {
    reportProblems(output, problems);
    return 1;
  }

  const fallback = fallbackSettingsFor(output, options.allowAuthTokenFallback === true);
  const contextFor = (credential: CredentialName): ApiContext =>
    credential === "auth token"
      ? authTokenContext(dependencies.http, values)
      : apiKeyContext(dependencies.http, values, fallback);

  for (const [index, deletion] of deletions.entries()) {
    output.step(index + 1, deletions.length, `Deleting ${deletion.label} with the ${deletion.credential}`);
    try {
      const result = await deletion.remove(contextFor(deletion.credential));
      if (result === "already-gone") output.info("Twilio has no such resource. Treating it as deleted.");
      const keys = [deletion.environmentKey, ...deletion.alsoClear];
      updateEnvironmentFile(dependencies.environmentPath, {
        ...Object.fromEntries(keys.map((key) => [key, ""])),
        ...(deletion.alsoSet ?? {}),
      });
      output.info(`Cleared ${keys.join(" and ")} in .env.`);
    } catch (failure) {
      output.error(failure instanceof Error ? failure.message : "The deletion stopped on an unknown error.");
      output.plain(
        "Resources not yet deleted are still recorded in .env. Fix the problem and run make destroy-twilio YES=1 again.",
      );
      return 1;
    }
  }
  reportApiKeyDisposition(output, plan);
  output.plain(
    plan.apiKeyDisposition === "left-no-token"
      ? "Every other Twilio resource recorded in .env is deleted. Phone numbers were left as they were."
      : "Every Twilio resource recorded in .env that setup created is deleted. Phone numbers were left as they were.",
  );
  return leftoverExitCode;
};

export const main = async (argumentList: readonly string[]): Promise<number> => {
  const parsed = parseArguments(argumentList, ["--yes", ALLOW_AUTH_TOKEN_FALLBACK_FLAG], ["--env-file"]);
  const dependencies = defaultDependencies(environmentPathFrom(argumentList));
  if (parsed.problems.length > 0) {
    reportProblems(createOutput(dependencies.write, []), parsed.problems);
    return 1;
  }
  return runDestroy(
    {
      yes: parsed.flags.has("--yes"),
      allowAuthTokenFallback: parsed.flags.has(ALLOW_AUTH_TOKEN_FALLBACK_FLAG),
    },
    dependencies,
  );
};

if (isInvokedDirectly(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
