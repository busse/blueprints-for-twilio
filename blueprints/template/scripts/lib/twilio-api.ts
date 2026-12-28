// One small function per Twilio API call that setup and destroy make.
// Every function takes an HttpFunction, so tests pass a fake and make no
// network calls. Request bodies marked "Fill in" depend on the blueprint.
import { resourceNamesFor } from "./configuration";
import { maskSecrets, shortenText } from "./output";

export type BasicCredentials = { username: string; password: string };

export type HttpRequest = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  url: string;
  credentials: BasicCredentials;
  form?: Readonly<Record<string, string>>;
  json?: unknown;
};

/** `operationId` is the Operation-Id header, which the Webhooks configuration API sends with a 202. */
export type HttpResponse = { status: number; body: unknown; operationId?: string; retryAfter?: string };

export type HttpFunction = (request: HttpRequest) => Promise<HttpResponse>;

/**
 * What kind of failure a TwilioApiError is. A terms gate answers 401 or
 * 403, but the credentials were accepted, so it is never a credential
 * problem.
 */
export type TwilioApiErrorKind = "request-failed" | "terms-not-accepted" | "webhook-url-rejected";

/**
 * Thrown for a response outside 2xx. The message holds the status, Twilio's
 * error code, and Twilio's message, shortened and with anything shaped like
 * a credential masked. The logger masks every line again.
 */
export type TwilioApiError = Error & { status: number; kind: TwilioApiErrorKind };

const API_BASE = "https://api.twilio.com/2010-04-01";
const MEMORY_BASE = "https://memory.twilio.com/v1";
const INTELLIGENCE_BASE = "https://intelligence.twilio.com/v3";
const CONVERSATIONS_BASE = "https://conversations.twilio.com/v2";

/** Sends requests with fetch. The only function here that reaches the network. */
export const fetchHttp: HttpFunction = async (request) => {
  const headers: Record<string, string> = {
    Authorization: `Basic ${Buffer.from(`${request.credentials.username}:${request.credentials.password}`).toString("base64")}`,
    Accept: "application/json",
  };
  let body: string | undefined;
  if (request.form !== undefined) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(request.form).toString();
  } else if (request.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(request.json);
  }
  const response = await fetch(request.url, { method: request.method, headers, body, redirect: "error" });
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text === "" ? null : JSON.parse(text);
  } catch {
    parsed = null;
  }
  const operationId = response.headers.get("Operation-Id");
  const retryAfter = response.headers.get("Retry-After");
  return {
    status: response.status,
    body: parsed,
    ...(operationId === null ? {} : { operationId }),
    ...(retryAfter === null ? {} : { retryAfter }),
  };
};

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const stringField = (value: unknown, field: string): string => {
  const fieldValue = asRecord(value)[field];
  return typeof fieldValue === "string" ? fieldValue : "";
};

/** Twilio's message longer than this is shortened at a word boundary. */
export const MAXIMUM_ERROR_DETAIL_LENGTH = 300;

/** The whole message from a Twilio error body, or "" when it has none. */
const errorDetailOf = (body: unknown): string => {
  const record = asRecord(body);
  const candidates = [record["message"], record["detail"], record["title"], asRecord(record["error"])["detail"]];
  const firstText = candidates.find((candidate) => typeof candidate === "string");
  return typeof firstText === "string" ? firstText : "";
};

/** HTTP 401 or 403 about terms of service that have not been accepted. The match is loose and ignores case. */
export const isTermsNotAcceptedResponse = (status: number, detail: string): boolean =>
  (status === 401 || status === 403) && /\bterms?\b/i.test(detail) && /\baccept/i.test(detail);

export const termsNotAcceptedMessage = (action: string, status: number): string =>
  `${action} failed with HTTP ${status} because this Twilio account has not accepted the Predictive and Generative AI/ML Features Addendum. ` +
  "The credentials were accepted, so changing them does not help. " +
  "To accept the addendum, open the Twilio Console and go to Orchestration, then Conversation Intelligence, then Intelligence configurations. " +
  'On the "AI/ML Features" page, select the checkbox, then select Save. ' +
  "The services can take a few moments to become available after you save. Then run the same command again.";

export const WEBHOOK_URL_REJECTED_HINT =
  "Twilio sends webhooks only to public HTTPS addresses. Check that DOMAIN, or TWILIO_VOICE_PUBLIC_DOMAIN in .env, " +
  "is the public host name of your tunnel or of the deployed blueprint, then run the same command again.";

export const isTermsNotAcceptedError = (error: unknown): boolean =>
  error instanceof Error && "kind" in error && error.kind === "terms-not-accepted";

const apiError = (action: string, response: HttpResponse): TwilioApiError => {
  const status = response.status;
  const fullDetail = errorDetailOf(response.body);
  if (isTermsNotAcceptedResponse(status, fullDetail)) {
    return Object.assign(new Error(termsNotAcceptedMessage(action, status)), { status, kind: "terms-not-accepted" as const });
  }
  const code = asRecord(response.body)["code"];
  const suffix = typeof code === "number" || typeof code === "string" ? `, Twilio error code ${code}` : "";
  // Mask before shortening, so a cut can never leave part of a secret behind.
  const detail = shortenText(maskSecrets(fullDetail, []), MAXIMUM_ERROR_DETAIL_LENGTH);
  const webhookUrlRejected = status === 400 && /public\s+https/i.test(fullDetail);
  const message = [
    `${action} failed with HTTP ${status}${suffix}.`,
    ...(detail === "" ? [] : [`Twilio says: ${detail}`]),
    ...(webhookUrlRejected ? [WEBHOOK_URL_REJECTED_HINT] : []),
  ].join(" ");
  return Object.assign(new Error(message), {
    status,
    kind: webhookUrlRejected ? ("webhook-url-rejected" as const) : ("request-failed" as const),
  });
};

const succeeded = (response: HttpResponse): boolean => response.status >= 200 && response.status < 300;

const send = async (http: HttpFunction, action: string, request: HttpRequest): Promise<unknown> => {
  const response = await http(request);
  if (!succeeded(response)) throw apiError(action, response);
  return response.body;
};

const requireField = (body: unknown, field: string, action: string): string => {
  const value = stringField(body, field);
  if (value === "") throw new Error(`${action} returned no ${field}.`);
  return value;
};

/** The Twilio account credentials, used to create and delete resources. */
export const accountCredentials = (accountSid: string, authToken: string): BasicCredentials => ({
  username: accountSid,
  password: authToken,
});

// ---------------------------------------------------------------------------
// Asynchronous operations
// ---------------------------------------------------------------------------

export type PollOptions = { maxAttempts: number; intervalMilliseconds: number; sleep: (milliseconds: number) => Promise<void> };

export const DEFAULT_POLL_OPTIONS: PollOptions = {
  maxAttempts: 30,
  intervalMilliseconds: 2000,
  sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
};

/** Only Twilio hosts receive the credentials when a status URL is polled. */
export const isTwilioUrl = (url: string): boolean => {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && /(^|\.)twilio\.com$/.test(parsed.hostname);
  } catch {
    return false;
  }
};

/** Polls a status URL until the operation is COMPLETED, and returns the operation body. */
export const pollOperation = async (
  http: HttpFunction,
  statusUrl: string,
  credentials: BasicCredentials,
  resourceName: string,
  options: PollOptions,
): Promise<unknown> => {
  if (!isTwilioUrl(statusUrl)) throw new Error(`${resourceName} returned a status URL outside twilio.com.`);
  for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
    const operation = await send(http, `Checking ${resourceName}`, { method: "GET", url: statusUrl, credentials });
    const status = stringField(operation, "status");
    if (status === "COMPLETED") return operation;
    if (status === "FAILED") {
      const detail = stringField(asRecord(operation)["error"], "detail");
      throw new Error(`${resourceName} failed${detail === "" ? "" : `: ${detail}`}.`);
    }
    await options.sleep(options.intervalMilliseconds);
  }
  throw new Error(`${resourceName} did not finish within ${options.maxAttempts} checks.`);
};

// ---------------------------------------------------------------------------
// Creation calls
// ---------------------------------------------------------------------------

export type CreatedApiKey = { sid: string; secret: string };

/** Creates an API key for the Agent Connect SDK to use at runtime. */
export const createApiKey = async (
  http: HttpFunction,
  credentials: BasicCredentials,
  accountSid: string,
  projectName: string,
): Promise<CreatedApiKey> => {
  const action = "Creating the API key";
  const body = await send(http, action, {
    method: "POST",
    url: `${API_BASE}/Accounts/${encodeURIComponent(accountSid)}/Keys.json`,
    credentials,
    form: { FriendlyName: resourceNamesFor(projectName).apiKey },
  });
  return { sid: requireField(body, "sid", action), secret: requireField(body, "secret", action) };
};

/** Creates a Twilio Conversation Memory store. Creation is asynchronous. */
export const createMemoryStore = async (
  http: HttpFunction,
  credentials: BasicCredentials,
  projectName: string,
  pollOptions: PollOptions,
): Promise<string> => {
  const action = "Creating the Conversation Memory store";
  const body = await send(http, action, {
    method: "POST",
    url: `${MEMORY_BASE}/ControlPlane/Stores`,
    credentials,
    // Fill in: describe the store for this blueprint.
    json: { displayName: resourceNamesFor(projectName).memoryStore, description: `Memory store for ${projectName}` },
  });
  const statusUrl = stringField(body, "statusUrl");
  if (statusUrl === "") return requireField(body, "id", action);
  const operation = await pollOperation(http, statusUrl, credentials, "The Conversation Memory store", pollOptions);
  return requireField(asRecord(operation)["result"], "id", action);
};

/** The trigger that runs a rule's operators on every message of a conversation. */
export const EVERY_MESSAGE_TRIGGER = "COMMUNICATION";

/**
 * Printed when setup would create a rule that runs on every message. The
 * figures come from one real account's usage records.
 */
export const EVERY_MESSAGE_RULE_WARNING =
  "Real-time Conversation Intelligence is on. A rule that runs on every message runs its language operators on each one, and Twilio bills each run by the character. " +
  "On a real account on December 10, 2026, at about 9:45pm, usage records showed $2.92 for the day, of which Twilio Conversation Intelligence was $2.36 (81%), before real-time sentiment was turned off. " +
  "With only a summary at the end of the conversation, an 84-second call cost $0.194.";

/** The display names of the rules that run on every message. */
export const rulesThatRunOnEveryMessage = (rules: readonly unknown[]): string[] =>
  rules
    .filter((rule) => {
      const triggers = asRecord(rule)["triggers"];
      return Array.isArray(triggers) && triggers.some((trigger) => stringField(trigger, "on") === EVERY_MESSAGE_TRIGGER);
    })
    .map((rule) => stringField(rule, "displayName") || "(unnamed rule)");

/**
 * Fill in: the Conversation Intelligence rules this blueprint needs at the
 * end of a conversation. Each rule names its operators, its triggers, and a
 * WEBHOOK action whose url is `webhookUrl`. Twilio rejects a webhook URL
 * that is not a public HTTPS address, so setup passes the real public host
 * here, never a placeholder. make run-local points each webhook at the
 * tunnel's address again.
 */
export const endOfConversationRules = (webhookUrl: string): unknown[] => {
  // An example rule, for when the blueprint has an operator to run:
  // { displayName: "Summary", operators: [{ id: "<operator id>" }],
  //   triggers: [{ on: "CONVERSATION_END" }],
  //   actions: [{ type: "WEBHOOK", method: "POST", url: webhookUrl }] }
  return [];
};

/**
 * Fill in, only if the blueprint needs it: rules that run on every message,
 * with triggers: [{ on: "COMMUNICATION" }]. They cost far more than a rule
 * at the end of a conversation (see EVERY_MESSAGE_RULE_WARNING), so setup
 * creates them only when .env sets TWILIO_INTELLIGENCE_REALTIME_SENTIMENT=true.
 */
export const realtimeRules = (webhookUrl: string): unknown[] => {
  return [];
};

/** The rules setup creates: the end-of-conversation ones, and the real-time ones only when asked. */
export const intelligenceRules = (webhookUrl: string, options: { realtime?: boolean } = {}): unknown[] => [
  ...(options.realtime === true ? realtimeRules(webhookUrl) : []),
  ...endOfConversationRules(webhookUrl),
];

/** Creates a Twilio Conversation Intelligence configuration whose webhooks use `webhookUrl`. */
export const createIntelligenceConfiguration = async (
  http: HttpFunction,
  credentials: BasicCredentials,
  projectName: string,
  webhookUrl: string,
  options: { realtime?: boolean } = {},
): Promise<string> => {
  const action = "Creating the Conversation Intelligence configuration";
  const body = await send(http, action, {
    method: "POST",
    url: `${INTELLIGENCE_BASE}/ControlPlane/Configurations`,
    credentials,
    json: {
      displayName: resourceNamesFor(projectName).intelligenceConfiguration,
      description: `Conversation Intelligence for ${projectName}`,
      rules: intelligenceRules(webhookUrl, options),
    },
  });
  return requireField(body, "id", action);
};

export type OrchestratorLinks = {
  memoryStoreId: string;
  intelligenceConfigurationId: string;
  phoneNumber: string;
  /** A URL on the real public host. Whether Twilio checks it the way it checks intelligence webhooks is unconfirmed. */
  statusCallbackUrl: string;
};

/** Lists Conversation Orchestrator configurations and returns the id of the one with this display name. */
export const findOrchestratorConfiguration = async (
  http: HttpFunction,
  credentials: BasicCredentials,
  displayName: string,
): Promise<string> => {
  const body = await send(http, "Listing Conversation Orchestrator configurations", {
    method: "GET",
    url: `${CONVERSATIONS_BASE}/ControlPlane/Configurations`,
    credentials,
  });
  const configurations = asRecord(body)["configurations"];
  const match = (Array.isArray(configurations) ? configurations : []).find(
    (configuration) => stringField(configuration, "displayName") === displayName,
  );
  const identifier = stringField(match, "id");
  if (identifier === "") throw new Error(`No Conversation Orchestrator configuration is named ${displayName}.`);
  return identifier;
};

/** Creates a Twilio Conversation Orchestrator configuration that links the memory store and the intelligence configuration. */
export const createOrchestratorConfiguration = async (
  http: HttpFunction,
  credentials: BasicCredentials,
  projectName: string,
  links: OrchestratorLinks,
  pollOptions: PollOptions,
): Promise<string> => {
  const action = "Creating the Conversation Orchestrator configuration";
  // The lookup after polling matches this same name.
  const displayName = resourceNamesFor(projectName).orchestratorConfiguration;
  const body = await send(http, action, {
    method: "POST",
    url: `${CONVERSATIONS_BASE}/ControlPlane/Configurations`,
    credentials,
    json: {
      displayName,
      description: `Conversation Orchestrator configuration for ${projectName}`,
      memoryStoreId: links.memoryStoreId,
      intelligenceConfigurationIds: [links.intelligenceConfigurationId],
      statusCallbacks: [{ url: links.statusCallbackUrl, method: "POST" }],
      // Fill in: the grouping type and the channels this blueprint captures.
      // Each channel's capture rules name the phone number.
      conversationGroupingType: "GROUP_BY_PARTICIPANT_ADDRESSES_AND_CHANNEL_TYPE",
      channelSettings: {
        // A call's conversation closes when the call ends, as Twilio
        // recommends for voice. See VOICE_STATUS_TIMEOUTS.
        VOICE: { statusTimeouts: VOICE_STATUS_TIMEOUTS, captureRules: [{ from: "*", to: links.phoneNumber }] },
      },
    },
  });
  const statusUrl = stringField(body, "statusUrl");
  if (statusUrl === "") return requireField(body, "id", action);
  await pollOperation(http, statusUrl, credentials, "The Conversation Orchestrator configuration", pollOptions);
  return findOrchestratorConfiguration(http, credentials, displayName);
};

// ---------------------------------------------------------------------------
// Webhook updates
// ---------------------------------------------------------------------------

/** Fill in: the paths the blueprint's server answers on. */
export const WEBHOOK_PATHS = {
  voice: "/twiml",
  conversationStatus: "/webhook",
  intelligence: "/ci-webhook",
} as const;

/** Every webhook URL on a public host. */
export const webhookUrlsFor = (domain: string) => ({
  voice: `https://${domain}${WEBHOOK_PATHS.voice}`,
  conversationStatus: `https://${domain}${WEBHOOK_PATHS.conversationStatus}`,
  intelligence: `https://${domain}${WEBHOOK_PATHS.intelligence}`,
});

const ORCHESTRATOR_READ_ONLY_FIELDS = ["id", "createdAt", "updatedAt", "version", "conversationsV1Bridge"];
const INTELLIGENCE_READ_ONLY_FIELDS = ["id", "accountId", "dateCreated", "dateUpdated", "version"];

const withoutFields = (value: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(Object.entries(value).filter(([key]) => !fields.includes(key)));

/**
 * Closes a voice conversation as soon as the call's transcription stream
 * ends. Twilio's Conversation lifecycle page
 * (https://www.twilio.com/docs/conversations/orchestrator/concepts/lifecycle,
 * read December 11, 2026) calls `"statusTimeouts": null` on the voice channel
 * "Close immediately when the call ends (recommended)". A timeout such as
 * `{ inactive: 5, closed: 30 }` is its "callback window" option instead: the
 * end-of-conversation summary then waits until the window closes, and a call
 * back within it joins the same conversation.
 */
export const VOICE_STATUS_TIMEOUTS = null;

/** The configuration with its voice channel set to close at the end of the call. Every other setting is kept. */
export const withVoiceClosedAtCallEnd = (configuration: Record<string, unknown>): Record<string, unknown> => {
  const channelSettings = asRecord(configuration["channelSettings"]);
  return {
    ...configuration,
    channelSettings: { ...channelSettings, VOICE: { ...asRecord(channelSettings["VOICE"]), statusTimeouts: VOICE_STATUS_TIMEOUTS } },
  };
};

/** The orchestrator configuration with new status callbacks, voice conversations that close when the call ends, and no read-only fields. */
export const orchestratorWithStatusCallback = (configuration: unknown, domain: string): Record<string, unknown> =>
  withVoiceClosedAtCallEnd({
    ...withoutFields(asRecord(configuration), ORCHESTRATOR_READ_ONLY_FIELDS),
    statusCallbacks: [{ url: `https://${domain}${WEBHOOK_PATHS.conversationStatus}`, method: "POST" }],
  });

/**
 * The intelligence configuration with every WEBHOOK action pointed at the
 * domain. Every rule is kept, whatever its trigger.
 */
export const intelligenceWithWebhook = (configuration: unknown, domain: string): Record<string, unknown> => {
  const rules = asRecord(configuration)["rules"];
  return {
    ...withoutFields(asRecord(configuration), INTELLIGENCE_READ_ONLY_FIELDS),
    rules: (Array.isArray(rules) ? rules : []).map((rule) => {
      const { id: _ruleIdentifier, context: _ruleContext, ...writableRule } = asRecord(rule);
      const actions = writableRule["actions"];
      return {
        ...writableRule,
        actions: (Array.isArray(actions) ? actions : []).map((action) =>
          stringField(action, "type") === "WEBHOOK"
            ? { ...asRecord(action), url: `https://${domain}${WEBHOOK_PATHS.intelligence}` }
            : action,
        ),
      };
    }),
  };
};

/** Reads the orchestrator configuration, sets its status callback and the voice channel's timeouts, and writes it back. */
export const updateOrchestratorWebhook = async (
  http: HttpFunction,
  credentials: BasicCredentials,
  configurationId: string,
  domain: string,
): Promise<void> => {
  const url = `${CONVERSATIONS_BASE}/ControlPlane/Configurations/${encodeURIComponent(configurationId)}`;
  const current = await send(http, "Reading the Conversation Orchestrator configuration", { method: "GET", url, credentials });
  await send(http, "Updating the Conversation Orchestrator status callback and voice timeouts", {
    method: "PUT",
    url,
    credentials,
    json: orchestratorWithStatusCallback(current, domain),
  });
};

/** Reads the intelligence configuration, points its webhooks at the domain, and writes it back. */
export const updateIntelligenceWebhook = async (
  http: HttpFunction,
  credentials: BasicCredentials,
  configurationId: string,
  domain: string,
): Promise<void> => {
  const url = `${INTELLIGENCE_BASE}/ControlPlane/Configurations/${encodeURIComponent(configurationId)}`;
  const current = await send(http, "Reading the Conversation Intelligence configuration", { method: "GET", url, credentials });
  await send(http, "Updating the Conversation Intelligence webhook", {
    method: "PUT",
    url,
    credentials,
    json: intelligenceWithWebhook(current, domain),
  });
};

/** Finds the phone number's sid and points its voice webhook at the domain. */
export const updatePhoneNumberWebhook = async (
  http: HttpFunction,
  credentials: BasicCredentials,
  accountSid: string,
  phoneNumber: string,
  domain: string,
): Promise<string> => {
  const accountPath = `${API_BASE}/Accounts/${encodeURIComponent(accountSid)}`;
  const lookup = await send(http, "Looking up the phone number", {
    method: "GET",
    url: `${accountPath}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(phoneNumber)}`,
    credentials,
  });
  const numbers = asRecord(lookup)["incoming_phone_numbers"];
  const phoneNumberSid = stringField(Array.isArray(numbers) ? numbers[0] : undefined, "sid");
  if (phoneNumberSid === "") throw new Error("The phone number in TWILIO_PHONE_NUMBER is not on this account.");
  await send(http, "Updating the phone number's voice webhook", {
    method: "POST",
    url: `${accountPath}/IncomingPhoneNumbers/${encodeURIComponent(phoneNumberSid)}.json`,
    credentials,
    // Fill in: add SmsUrl and other webhooks if the blueprint answers them.
    form: { VoiceUrl: `https://${domain}${WEBHOOK_PATHS.voice}`, VoiceMethod: "POST" },
  });
  return phoneNumberSid;
};

// ---------------------------------------------------------------------------
// Deletion calls
// ---------------------------------------------------------------------------

export type DeletionResult = "deleted" | "already-gone";

const deleteResource = async (
  http: HttpFunction,
  credentials: BasicCredentials,
  url: string,
  resourceName: string,
): Promise<DeletionResult> => {
  const response = await http({ method: "DELETE", url, credentials });
  if (succeeded(response)) return "deleted";
  if (response.status === 404) return "already-gone";
  throw apiError(`Deleting the ${resourceName}`, response);
};

export const deleteOrchestratorConfiguration = (http: HttpFunction, credentials: BasicCredentials, configurationId: string) =>
  deleteResource(http, credentials, `${CONVERSATIONS_BASE}/ControlPlane/Configurations/${encodeURIComponent(configurationId)}`, "Conversation Orchestrator configuration");

export const deleteIntelligenceConfiguration = (http: HttpFunction, credentials: BasicCredentials, configurationId: string) =>
  deleteResource(http, credentials, `${INTELLIGENCE_BASE}/ControlPlane/Configurations/${encodeURIComponent(configurationId)}`, "Conversation Intelligence configuration");

export const deleteMemoryStore = (http: HttpFunction, credentials: BasicCredentials, storeId: string) =>
  deleteResource(http, credentials, `${MEMORY_BASE}/ControlPlane/Stores/${encodeURIComponent(storeId)}`, "Conversation Memory store");

export const deleteApiKey = (http: HttpFunction, credentials: BasicCredentials, accountSid: string, apiKeySid: string) =>
  deleteResource(http, credentials, `${API_BASE}/Accounts/${encodeURIComponent(accountSid)}/Keys/${encodeURIComponent(apiKeySid)}.json`, "API key");

// ---------------------------------------------------------------------------
// Webhook signing key (the Webhooks configuration API)
// ---------------------------------------------------------------------------
// A SharedKey holds the secret Twilio signs webhooks with. A Setting signs
// with it, and a Rule applies the Setting to every webhook URL under the
// blueprint's host. Twilio's pages say "A Setting on its own changes
// nothing" without a Rule. Paths and bodies follow
// https://www.twilio.com/docs/usage/webhooks/webhook-shared-keys,
// webhook-settings, webhook-rules, and webhook-operations.

const WEBHOOKS_BASE = "https://webhooks.twilio.com/v1/Webhooks";

/** Twilio lists HMAC_SHA256 as "Preferred for new integrations". A Setting's algorithm can't change later. */
export const SIGNING_ALGORITHM = "HMAC_SHA256";

export type CreatedSharedKey = { id: string; secret: string };

/** The secret is in this response only. The caller saves it to .env, and the logger masks it. */
export const createSharedKey = async (http: HttpFunction, credentials: BasicCredentials, friendlyName: string): Promise<CreatedSharedKey> => {
  const action = "Creating the webhook signing key";
  const body = await send(http, action, { method: "POST", url: `${WEBHOOKS_BASE}/SharedKeys`, credentials, json: { friendlyName } });
  return { id: requireField(body, "id", action), secret: requireField(body, "secret", action) };
};

/** A Setting that signs with the key and adds no authentication of its own. */
export const createSigningSetting = async (
  http: HttpFunction,
  credentials: BasicCredentials,
  friendlyName: string,
  sharedKeyId: string,
): Promise<string> => {
  const action = "Creating the webhook signing setting";
  const body = await send(http, action, {
    method: "POST",
    url: `${WEBHOOKS_BASE}/Settings`,
    credentials,
    json: {
      friendlyName,
      auth: { source: "INLINE", value: { scheme: "NONE" } },
      signature: { type: "SHARED_KEY", sharedKeyId, algorithm: SIGNING_ALGORITHM },
    },
  });
  return requireField(body, "id", action);
};

/** The prefix a Rule matches for the blueprint's host. Twilio requires the scheme and a trailing slash. */
export const signingRulePrefixFor = (domain: string): string => `https://${domain}/`;

/**
 * How long to wait for a Webhooks Operation. A real account took about 75
 * seconds to finish a Rule change and sent retry-after: 60, and Twilio's
 * pages give 30 to 90 seconds for a change to take effect. So the first
 * wait is Retry-After (at most 90 seconds), then 5 seconds at a time, for
 * up to 4 minutes in all.
 */
export const WEBHOOK_OPERATION_BUDGET_MILLISECONDS = 4 * 60 * 1000;
export const WEBHOOK_OPERATION_INTERVAL_MILLISECONDS = 5000;
const WEBHOOK_OPERATION_FIRST_WAIT_CAP_MILLISECONDS = 90 * 1000;

export const WEBHOOK_OPERATION_WAITING_NOTE =
  "Waiting for Twilio to finish the webhook signing rule change. Twilio's docs say a change takes 30 to 90 seconds to take effect, so this can take a minute or two.";

export type WebhookPolling = {
  sleep: (milliseconds: number) => Promise<void>;
  /** Printed once, before the first wait. */
  onWaiting?: (note: string) => void;
};

/** COMPLETED, or still PENDING or RUNNING when the 4 minutes ran out. FAILED and CANCELLED throw. */
export type WebhookOperationOutcome = { kind: "completed"; operation: unknown } | { kind: "still-running" };

export const pollWebhookOperation = async (
  http: HttpFunction,
  credentials: BasicCredentials,
  operationId: string,
  resourceName: string,
  retryAfter: string | undefined,
  polling: WebhookPolling,
): Promise<WebhookOperationOutcome> => {
  const retryAfterSeconds = retryAfter !== undefined && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) : null;
  let nextWait = retryAfterSeconds === null ? WEBHOOK_OPERATION_INTERVAL_MILLISECONDS : Math.min(retryAfterSeconds * 1000, WEBHOOK_OPERATION_FIRST_WAIT_CAP_MILLISECONDS);
  let waited = 0;
  polling.onWaiting?.(WEBHOOK_OPERATION_WAITING_NOTE);
  for (;;) {
    const wait = Math.min(nextWait, Math.max(0, WEBHOOK_OPERATION_BUDGET_MILLISECONDS - waited));
    if (wait > 0) await polling.sleep(wait);
    waited += wait;
    const operation = await send(http, `Checking ${resourceName}`, {
      method: "GET",
      url: `${WEBHOOKS_BASE}/Operations/${encodeURIComponent(operationId)}`,
      credentials,
    });
    const status = stringField(operation, "status");
    if (status === "COMPLETED") return { kind: "completed", operation };
    if (status === "FAILED" || status === "CANCELLED") throw new Error(`${resourceName} ended as ${status}.`);
    if (waited >= WEBHOOK_OPERATION_BUDGET_MILLISECONDS) return { kind: "still-running" };
    nextWait = WEBHOOK_OPERATION_INTERVAL_MILLISECONDS;
  }
};

/** The Operation's id: the Operation-Id header, or the operation in the body. */
const operationIdOf = (response: HttpResponse): string =>
  response.operationId ?? stringField(asRecord(response.body)["operation"], "id");

/**
 * Creates the Rule. Twilio answers 202, and its page says the body "carries
 * the Operation and, for create and update, the Rule" without an example,
 * so the id is read from the body's rule when it's there, and otherwise
 * from the finished Operation's resourceId.
 */
export const createSigningRule = async (
  http: HttpFunction,
  credentials: BasicCredentials,
  friendlyName: string,
  domain: string,
  settingId: string,
  polling: WebhookPolling,
): Promise<string> => {
  const action = "Creating the webhook signing rule";
  const response = await http({
    method: "POST",
    url: `${WEBHOOKS_BASE}/Rules`,
    credentials,
    json: { friendlyName, matchType: "PREFIX_MATCH", prefix: signingRulePrefixFor(domain), settings: [{ settingId, percentage: 100 }] },
  });
  if (!succeeded(response)) throw apiError(action, response);
  const ruleId = stringField(asRecord(response.body)["rule"], "id");
  if (ruleId !== "") return ruleId;
  const operationId = operationIdOf(response);
  if (operationId === "") throw new Error(`${action} returned neither a Rule id nor an Operation id.`);
  const outcome = await pollWebhookOperation(http, credentials, operationId, "The webhook signing rule", response.retryAfter, polling);
  if (outcome.kind === "still-running") {
    throw new Error(`${action}: Twilio is still applying the rule, and its id is not known yet. Run make setup-twilio again in a few minutes.`);
  }
  return requireField(outcome.operation, "resourceId", action);
};

/** What happened to the Rule on a host change. */
export type RuleMove = "already-there" | "moved" | "still-propagating" | "missing";

/**
 * Moves the Rule to a new host. It reads the Rule first and sends nothing
 * when the prefix is already right. An Operation still running after 4
 * minutes is reported as still-propagating, since the other webhooks don't
 * depend on it.
 */
export const updateSigningRulePrefix = async (
  http: HttpFunction,
  credentials: BasicCredentials,
  ruleId: string,
  domain: string,
  polling: WebhookPolling,
): Promise<RuleMove> => {
  const action = "Updating the webhook signing rule";
  const url = `${WEBHOOKS_BASE}/Rules/${encodeURIComponent(ruleId)}`;
  const current = await http({ method: "GET", url, credentials });
  if (current.status === 404) return "missing";
  if (!succeeded(current)) throw apiError("Reading the webhook signing rule", current);
  const prefix = signingRulePrefixFor(domain);
  if (stringField(current.body, "prefix") === prefix) return "already-there";
  const response = await http({ method: "PATCH", url, credentials, json: { matchType: "PREFIX_MATCH", prefix } });
  if (!succeeded(response)) throw apiError(action, response);
  const operationId = operationIdOf(response);
  if (operationId === "") return "moved";
  const outcome = await pollWebhookOperation(http, credentials, operationId, "The webhook signing rule update", response.retryAfter, polling);
  return outcome.kind === "completed" ? "moved" : "still-propagating";
};

/** Deletes the Rule and waits for it, since Twilio refuses to delete a Setting a Rule still uses. */
export const deleteSigningRule = async (
  http: HttpFunction,
  credentials: BasicCredentials,
  ruleId: string,
  polling: WebhookPolling,
): Promise<DeletionResult> => {
  const response = await http({ method: "DELETE", url: `${WEBHOOKS_BASE}/Rules/${encodeURIComponent(ruleId)}`, credentials });
  if (response.status === 404) return "already-gone";
  if (!succeeded(response)) throw apiError("Deleting the webhook signing rule", response);
  const operationId = operationIdOf(response);
  if (operationId !== "") {
    const outcome = await pollWebhookOperation(http, credentials, operationId, "The webhook signing rule deletion", response.retryAfter, polling);
    // Twilio refuses to delete the setting while the rule is there.
    if (outcome.kind === "still-running") throw new Error("Twilio accepted the rule deletion and is still applying it. Run make destroy-twilio again in a few minutes.");
  }
  return "deleted";
};

export const deleteSigningSetting = (http: HttpFunction, credentials: BasicCredentials, settingId: string) =>
  deleteResource(http, credentials, `${WEBHOOKS_BASE}/Settings/${encodeURIComponent(settingId)}`, "webhook signing setting");

export const deleteSharedKey = (http: HttpFunction, credentials: BasicCredentials, sharedKeyId: string) =>
  deleteResource(http, credentials, `${WEBHOOKS_BASE}/SharedKeys/${encodeURIComponent(sharedKeyId)}`, "webhook signing key");
