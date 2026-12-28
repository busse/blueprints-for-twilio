// Lists the Twilio resources that .env records and checks whether each one
// still exists. It only reads. It never creates, changes, or deletes.
// Every check uses the API key. Until .env has a key, status makes no
// calls, because the auth token is kept for creating the key.
//
// For the webhook signing key it checks the SharedKey, the Setting, and the
// Rule, and whether the Rule's prefix matches TWILIO_VOICE_PUBLIC_DOMAIN.
// It says whether .env holds the secret and never prints it.
//
// For the Conversation Intelligence configuration, each Conversation Memory
// store, and each Conversation Configuration it prints the display name
// Twilio holds and whether it, and the description, match what a fresh
// setup would create today (see display-names.ts).
//
// For each Conversation Configuration it also says how voice conversations
// close: when the call ends (statusTimeouts null, what setup and
// update-webhooks set), or after a timeout, with the command that changes it.
//
// A standard API key made in the Twilio Console cannot read its own record.
// When the key came from .env and that read is refused with 401 or 403,
// status prints one neutral line instead of an error, as long as another
// check went through with the same key.
//
//   npx tsx scripts/twilio/status.ts
//   npx tsx scripts/twilio/status.ts --env-file <path>
//   npx tsx scripts/twilio/status.ts --allow-auth-token-fallback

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
  apiKeyContext,
  apiKeyCredentials,
  credentialModeOf,
  describeCredentialMode,
} from "./credentials";
import { valueOf } from "./env-file";
import {
  ACCOUNT_SID_KEY,
  API_KEY_SID_KEY,
  INTELLIGENCE_CONFIGURATION_KEY,
  PUBLIC_DOMAIN_KEY,
  SIGNING_KEY_ID_KEY,
  SIGNING_RULE_ID_KEY,
  SIGNING_SECRET_KEY,
  SIGNING_SETTING_ID_KEY,
  conversationConfigurationKey,
  memoryStoreKey,
  phoneNumberKey,
} from "./firms";
import { compareNames, nameOnlyNote, nameStatusNote, type NameFields, wantedNames } from "./display-names";
import { createOutput } from "./output";
import { describeVoiceStatusTimeouts, voiceClosesAtCallEnd } from "./resource-bodies";
import {
  type ApiContext,
  type ResourceState,
  findIncomingPhoneNumberSid,
  getApiKeyState,
  isApiError,
  findConversationConfiguration,
  findIntelligenceConfiguration,
  findMemoryStore,
  getSharedKeyState,
  getWebhookRule,
  getWebhookSettingState,
  rulePrefixFor,
} from "./twilio-api";

type StatusCheck = {
  /** True only for the read of the API key's own record. */
  isApiKeyRecord: boolean;
  label: string;
  environmentKey: string;
  recordedValue: string;
  /** What output shows for the recorded value. The API key SID is never shown. */
  displayValue: string;
  /** A state, or a state with a short note printed after it. */
  check: (context: ApiContext) => Promise<ResourceState | { state: ResourceState; note: string }>;
};

export type StatusOptions = {
  /** Lets a check retry with the auth token after the API key gets 401 or 403. Off by default. */
  allowAuthTokenFallback: boolean;
};

export type StatusLine = { label: string; environmentKey: string; state: string };

type CheckOutcome =
  | { item: StatusCheck; kind: "not-recorded" }
  | { item: StatusCheck; kind: "checked"; state: ResourceState; note: string }
  | { item: StatusCheck; kind: "own-record-refused" | "failed"; reason: string };

/** Printed after "API key: set in .env," when a key from .env is refused a read of its own record. */
export const OWN_RECORD_NOTE =
  "not read. A standard API key cannot read its own record, and the other checks passing with it shows the key works.";

/** A 401 or 403 on the key's own record that is not the AI/ML addendum gate. */
const isOwnRecordRefusal = (failure: unknown): boolean =>
  isApiError(failure) && failure.kind === "request-failed" && (failure.status === 401 || failure.status === 403);

/** The name note for a resource read back from Twilio. */
const nameNote = (resource: Record<string, unknown>, wanted: NameFields | null): string =>
  wanted === null ? nameOnlyNote(resource) : nameStatusNote(compareNames(resource, wanted));

const capitalized = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

const statusChecks = (values: ReadonlyMap<string, string>, firms: readonly string[]): StatusCheck[] => {
  const accountSid = valueOf(values, ACCOUNT_SID_KEY);
  const wanted = wantedNames(values);
  return [
    {
      isApiKeyRecord: true,
      label: "API key",
      environmentKey: API_KEY_SID_KEY,
      recordedValue: valueOf(values, API_KEY_SID_KEY),
      displayValue: "set in .env,",
      check: (context) => getApiKeyState(context, accountSid, valueOf(values, API_KEY_SID_KEY)),
    },
    {
      isApiKeyRecord: false,
      label: "Webhook signing key",
      environmentKey: SIGNING_KEY_ID_KEY,
      recordedValue: valueOf(values, SIGNING_KEY_ID_KEY),
      // The id only. The secret is never shown, only whether .env has it.
      displayValue: valueOf(values, SIGNING_KEY_ID_KEY),
      check: async (context) => ({
        state: await getSharedKeyState(context, valueOf(values, SIGNING_KEY_ID_KEY)),
        note: valueOf(values, SIGNING_SECRET_KEY).length > 0 ? "secret set in .env" : `${SIGNING_SECRET_KEY} is empty`,
      }),
    },
    {
      isApiKeyRecord: false,
      label: "Webhook signing setting",
      environmentKey: SIGNING_SETTING_ID_KEY,
      recordedValue: valueOf(values, SIGNING_SETTING_ID_KEY),
      displayValue: valueOf(values, SIGNING_SETTING_ID_KEY),
      check: (context) => getWebhookSettingState(context, valueOf(values, SIGNING_SETTING_ID_KEY)),
    },
    {
      isApiKeyRecord: false,
      label: "Webhook signing rule",
      environmentKey: SIGNING_RULE_ID_KEY,
      recordedValue: valueOf(values, SIGNING_RULE_ID_KEY),
      displayValue: valueOf(values, SIGNING_RULE_ID_KEY),
      check: async (context) => {
        const rule = await getWebhookRule(context, valueOf(values, SIGNING_RULE_ID_KEY));
        if (rule === null) return "missing";
        const prefix = typeof rule.prefix === "string" ? rule.prefix : "";
        const domain = valueOf(values, PUBLIC_DOMAIN_KEY);
        const expected = domain.length > 0 ? rulePrefixFor(domain) : "";
        if (prefix.length === 0) return { state: "exists", note: "its prefix was not in the response" };
        return {
          state: "exists",
          note:
            prefix === expected
              ? `prefix ${prefix}`
              : `prefix ${prefix} does not match ${PUBLIC_DOMAIN_KEY}. Run make update-webhooks DOMAIN=<host>`,
        };
      },
    },
    {
      isApiKeyRecord: false,
      label: "Conversation Intelligence configuration",
      environmentKey: INTELLIGENCE_CONFIGURATION_KEY,
      recordedValue: valueOf(values, INTELLIGENCE_CONFIGURATION_KEY),
      displayValue: valueOf(values, INTELLIGENCE_CONFIGURATION_KEY),
      check: async (context) => {
        const configuration = await findIntelligenceConfiguration(context, valueOf(values, INTELLIGENCE_CONFIGURATION_KEY));
        if (configuration === null) return "missing";
        return { state: "exists", note: nameNote(configuration, wanted?.intelligenceConfiguration ?? null) };
      },
    },
    ...firms.flatMap((slug): StatusCheck[] => [
      {
        isApiKeyRecord: false,
        label: `Conversation Memory store (${slug})`,
        environmentKey: memoryStoreKey(slug),
        recordedValue: valueOf(values, memoryStoreKey(slug)),
        displayValue: valueOf(values, memoryStoreKey(slug)),
        check: async (context) => {
          const store = await findMemoryStore(context, valueOf(values, memoryStoreKey(slug)));
          if (store === null) return "missing";
          return { state: "exists", note: nameNote(store, wanted?.memoryStore(slug) ?? null) };
        },
      },
      {
        isApiKeyRecord: false,
        label: `Conversation Configuration (${slug})`,
        environmentKey: conversationConfigurationKey(slug),
        recordedValue: valueOf(values, conversationConfigurationKey(slug)),
        displayValue: valueOf(values, conversationConfigurationKey(slug)),
        check: async (context) => {
          const configuration = await findConversationConfiguration(context, valueOf(values, conversationConfigurationKey(slug)));
          if (configuration === null) return "missing";
          const voiceNote = voiceClosesAtCallEnd(configuration)
            ? describeVoiceStatusTimeouts(configuration)
            : `${describeVoiceStatusTimeouts(configuration)}. Run make update-webhooks DOMAIN=<host> to close them when the call ends`;
          return {
            state: "exists",
            note: `${voiceNote}. ${capitalized(nameNote(configuration, wanted?.conversationConfiguration(slug) ?? null))}`,
          };
        },
      },
      {
        isApiKeyRecord: false,
        label: `Phone number (${slug})`,
        environmentKey: phoneNumberKey(slug),
        recordedValue: valueOf(values, phoneNumberKey(slug)),
        displayValue: valueOf(values, phoneNumberKey(slug)),
        check: async (context) =>
          (await findIncomingPhoneNumberSid(context, accountSid, valueOf(values, phoneNumberKey(slug)))) ===
          null
            ? "missing"
            : "exists",
      },
    ]),
  ];
};

/** Returns the exit code. It is 1 only when a check could not be completed. */
export const runStatus = async (
  dependencies: RunDependencies,
  options: StatusOptions = { allowAuthTokenFallback: false },
): Promise<number> => {
  const values = loadEnvironment(dependencies, createOutput(dependencies.write, []));
  if (values === null) return 1;
  const output = createOutput(dependencies.write, secretValues(values));
  const problems = checkAccountValues(values);
  if (problems.length > 0) {
    reportProblems(output, problems);
    return 1;
  }

  const mode = credentialModeOf(values);
  output.plain(`Credentials: ${describeCredentialMode(mode)}.`);
  const checks = statusChecks(values, firmsOf(dependencies));

  if (mode === "token-only") {
    output.plain(
      "No API key is set, so status makes no Twilio calls. The auth token is used only to create the key. Run make setup-twilio, or set an API key you created in the Twilio Console.",
    );
    output.plain("Twilio resources recorded in .env (not checked):");
    for (const item of checks) {
      output.plain(
        item.recordedValue.length === 0
          ? `  ${item.label}: not recorded (${item.environmentKey} is empty)`
          : `  ${item.label}: ${item.displayValue} recorded, not checked`,
      );
    }
    return 0;
  }

  const context = apiKeyContext(
    dependencies.http,
    values,
    fallbackSettingsFor(output, options.allowAuthTokenFallback),
  );
  // A key the person brought reads its own record without the auth token
  // fallback, so a refused read never suggests the token.
  const broughtKeyRecordContext: ApiContext = { http: dependencies.http, credentials: apiKeyCredentials(values) };
  const contextFor = (item: StatusCheck): ApiContext =>
    item.isApiKeyRecord && mode === "brought-key" ? broughtKeyRecordContext : context;

  const outcomes: CheckOutcome[] = [];
  for (const item of checks) {
    if (item.recordedValue.length === 0) {
      outcomes.push({ item, kind: "not-recorded" });
      continue;
    }
    try {
      const checked = await item.check(contextFor(item));
      outcomes.push(
        typeof checked === "string"
          ? { item, kind: "checked", state: checked, note: "" }
          : { item, kind: "checked", state: checked.state, note: checked.note },
      );
    } catch (failure) {
      const reason = failure instanceof Error ? failure.message : "unknown error";
      const ownRecordRefused = item.isApiKeyRecord && mode === "brought-key" && isOwnRecordRefusal(failure);
      outcomes.push({ item, kind: ownRecordRefused ? "own-record-refused" : "failed", reason });
    }
  }
  const anotherCheckWentThrough = outcomes.some(
    (outcome) => !outcome.item.isApiKeyRecord && outcome.kind === "checked",
  );

  let failures = 0;
  output.plain("Twilio resources recorded in .env (read only). Every check uses the API key:");
  for (const outcome of outcomes) {
    const { item } = outcome;
    if (outcome.kind === "not-recorded") {
      output.plain(`  ${item.label}: not recorded (${item.environmentKey} is empty)`);
    } else if (outcome.kind === "checked") {
      const description = outcome.state === "exists" ? "exists" : "not found in Twilio";
      output.plain(`  ${item.label}: ${item.displayValue} ${description}${outcome.note.length > 0 ? `, ${outcome.note}` : ""}`);
    } else if (outcome.kind === "own-record-refused" && anotherCheckWentThrough) {
      output.plain(`  ${item.label}: ${item.displayValue} ${OWN_RECORD_NOTE}`);
    } else {
      failures += 1;
      output.plain(`  ${item.label}: ${item.displayValue} could not be checked. ${outcome.reason}`);
    }
  }
  return failures > 0 ? 1 : 0;
};

export const main = async (argumentList: readonly string[]): Promise<number> => {
  const parsed = parseArguments(argumentList, [ALLOW_AUTH_TOKEN_FALLBACK_FLAG], ["--env-file"]);
  const dependencies = defaultDependencies(environmentPathFrom(argumentList));
  if (parsed.problems.length > 0) {
    reportProblems(createOutput(dependencies.write, []), parsed.problems);
    return 1;
  }
  return runStatus(dependencies, {
    allowAuthTokenFallback: parsed.flags.has(ALLOW_AUTH_TOKEN_FALLBACK_FLAG),
  });
};

if (isInvokedDirectly(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
