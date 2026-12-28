// One small function per Twilio API call. Each takes an injected HTTP
// function and the credentials to send, so tests run against a fake and
// nothing here reaches the network on its own.
//
// Endpoints and request shapes follow scripts/setup-twilio-tac.sh and
// scripts/destroy-twilio.sh in the reference project listed in
// PROVENANCE.md. Calls the reference doesn't make are marked in comments.
// The reference authenticates creates, polls, deletes, and phone number
// calls with the auth token. These scripts send the API key instead,
// as scripts/twilio/credentials.ts describes.

import { fallbackRefusal } from "./credentials";
import { redact, shortenText } from "./output";

export type HttpResponse = {
  status: number;
  text: () => Promise<string>;
  /** Response headers. The global fetch's Response has them. Only Operation-Id is read. */
  headers?: { get: (name: string) => string | null };
};

export type HttpRequest = {
  method: string;
  headers: Record<string, string>;
  body?: string;
};

/** The subset of `fetch` these scripts use. The global `fetch` satisfies it. */
export type HttpFunction = (url: string, request: HttpRequest) => Promise<HttpResponse>;

export type Credentials = { username: string; password: string };

/**
 * What to do when a request made with the API key is rejected with HTTP
 * 401 or 403. Present only when .env also has the auth token.
 */
export type AuthTokenFallback = {
  credentials: Credentials;
  /** True only when the person passed --allow-auth-token-fallback. */
  allowed: boolean;
  announce: (callName: string, status: number) => void;
};

export type ApiContext = {
  http: HttpFunction;
  credentials: Credentials;
  authTokenFallback?: AuthTokenFallback;
};

/**
 * What kind of failure an ApiError is. A terms gate is never a rejected
 * credential, so it never leads to the auth token fallback.
 */
export type ApiErrorKind = "request-failed" | "terms-not-accepted" | "webhook-url-rejected";

export type ApiError = Error & { callName: string; status: number | null; kind: ApiErrorKind };

export type DeleteResult = "deleted" | "already-gone";

export type ResourceState = "exists" | "missing";

const API_HOST = "https://api.twilio.com";
const MEMORY_HOST = "https://memory.twilio.com";
const INTELLIGENCE_HOST = "https://intelligence.twilio.com";
const CONVERSATIONS_HOST = "https://conversations.twilio.com";

export const apiErrorOf = (
  callName: string,
  status: number | null,
  detail: string,
  kind: ApiErrorKind = "request-failed",
): ApiError =>
  Object.assign(
    new Error(
      status === null
        ? `${callName} failed: ${detail}`
        : `${callName} failed with HTTP ${status}${detail ? `: ${detail}` : ""}`,
    ),
    { callName, status, kind },
  );

export const isApiError = (value: unknown): value is ApiError =>
  value instanceof Error && "callName" in value && "status" in value && "kind" in value;

/** Twilio error text longer than this is shortened at a word boundary. */
export const MAXIMUM_ERROR_DETAIL_LENGTH = 300;

/**
 * Twilio answers HTTP 401 or 403 with a message about terms of service when
 * the account has not accepted the Predictive and Generative AI/ML Features
 * Addendum. The credentials were accepted, so this is not a credential
 * problem. The match is loose and ignores case.
 */
export const isTermsNotAcceptedResponse = (status: number, detail: string): boolean =>
  (status === 401 || status === 403) && /\bterms?\b/i.test(detail) && /\baccept/i.test(detail);

export const termsNotAcceptedMessage = (callName: string, status: number): string =>
  `${callName} failed with HTTP ${status} because this Twilio account has not accepted the Predictive and Generative AI/ML Features Addendum. ` +
  "This is not a rejected credential, so the auth token was not tried. " +
  "To accept the addendum, open the Twilio Console and go to Orchestration, then Conversation Intelligence, then Intelligence configurations. " +
  'On the "AI/ML Features" page, select the checkbox, then select Save. ' +
  "The services can take a few moments to become available after you save. Then run the same command again.";

/** Twilio answers HTTP 400 with this when a webhook URL is not a public HTTPS address. */
export const isWebhookUrlRejectedResponse = (status: number, detail: string): boolean =>
  status === 400 && /public\s+https/i.test(detail);

export const WEBHOOK_URL_REJECTED_HINT =
  "Twilio sends webhooks only to public HTTPS addresses. Check that the domain you passed, or TWILIO_VOICE_PUBLIC_DOMAIN in .env, " +
  "is the public host name of a running tunnel or of the deployed app, then run the same command again.";

/** Builds the error for a response outside 2xx, with its kind. */
export const responseErrorOf = (callName: string, status: number, bodyText: string): ApiError => {
  const fullDetail = fullErrorDetailOf(bodyText);
  if (isTermsNotAcceptedResponse(status, fullDetail)) {
    return Object.assign(new Error(termsNotAcceptedMessage(callName, status)), {
      callName,
      status,
      kind: "terms-not-accepted" as const,
    });
  }
  const detail = errorDetailOf(bodyText);
  if (isWebhookUrlRejectedResponse(status, fullDetail)) {
    return apiErrorOf(callName, status, `${detail} ${WEBHOOK_URL_REJECTED_HINT}`, "webhook-url-rejected");
  }
  return apiErrorOf(callName, status, detail);
};

/**
 * Credentials are only ever sent over HTTPS to a twilio.com host. This
 * also covers the status URL that Twilio returns for an asynchronous
 * operation, which the scripts follow without building it themselves.
 */
export const assertTwilioUrl = (callName: string, url: string): void => {
  const parsed = (() => {
    try {
      return new URL(url);
    } catch {
      return null;
    }
  })();
  const trusted =
    parsed !== null &&
    parsed.protocol === "https:" &&
    (parsed.hostname === "twilio.com" || parsed.hostname.endsWith(".twilio.com"));
  if (!trusted) {
    throw apiErrorOf(callName, null, "refused to send credentials to a host outside twilio.com");
  }
};

const authorizationHeader = (credentials: Credentials): string =>
  `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}`;

/** The whole reason from a Twilio error body, or "" when it has none. */
const fullErrorDetailOf = (bodyText: string): string => {
  const parsed = parseJson(bodyText);
  if (isRecord(parsed)) {
    const nestedError = isRecord(parsed.error) ? parsed.error : {};
    const candidates = [parsed.message, parsed.detail, parsed.title, nestedError.detail];
    const firstText = candidates.find((candidate) => typeof candidate === "string");
    if (typeof firstText === "string") return firstText;
  }
  return "";
};

/**
 * Pulls a short, readable reason out of a Twilio error body. Anything
 * shaped like a credential is masked before the text is shortened, so a
 * cut can never leave part of a secret behind. Output masks every line
 * again before it prints it.
 */
export const errorDetailOf = (bodyText: string): string =>
  shortenText(redact(fullErrorDetailOf(bodyText), []), MAXIMUM_ERROR_DETAIL_LENGTH);

const parseJson = (text: string): unknown => {
  if (text.trim().length === 0) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type RequestBody = { json: unknown } | { form: Record<string, string> };

type SendOptions = {
  callName: string;
  method: string;
  url: string;
  body?: RequestBody;
  allowNotFound?: boolean;
};

type SendResult = { status: number; body: Record<string, unknown>; operationId: string | null; retryAfter: string | null };

const REJECTED_CREDENTIAL_STATUSES = new Set([401, 403]);

const send = async (context: ApiContext, options: SendOptions): Promise<SendResult> => {
  assertTwilioUrl(options.callName, options.url);
  const contentType = (() => {
    if (options.body === undefined) return null;
    return "json" in options.body ? "application/json" : "application/x-www-form-urlencoded";
  })();
  const encodedBody = (() => {
    if (options.body === undefined) return undefined;
    if ("json" in options.body) return JSON.stringify(options.body.json);
    return new URLSearchParams(options.body.form).toString();
  })();

  const request = async (credentials: Credentials): Promise<HttpResponse> => {
    const headers: Record<string, string> = {
      Authorization: authorizationHeader(credentials),
      Accept: "application/json",
      ...(contentType === null ? {} : { "Content-Type": contentType }),
    };
    try {
      return await context.http(options.url, {
        method: options.method,
        headers,
        ...(encodedBody === undefined ? {} : { body: encodedBody }),
      });
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : "unknown network error";
      throw apiErrorOf(options.callName, null, reason);
    }
  };

  const firstResponse = await request(context.credentials);
  const firstBodyText = await firstResponse.text();
  const fallback = context.authTokenFallback;
  // A terms gate answers 401 or 403 too, but the credential was accepted.
  // It is reported as its own error and never retried with the auth token.
  const isRejectedCredential =
    REJECTED_CREDENTIAL_STATUSES.has(firstResponse.status) &&
    !isTermsNotAcceptedResponse(firstResponse.status, fullErrorDetailOf(firstBodyText));
  const { status, bodyText, operationHeader, retryAfter } = await (async () => {
    if (fallback === undefined || !isRejectedCredential) {
      return { status: firstResponse.status, bodyText: firstBodyText, operationHeader: firstResponse.headers?.get("Operation-Id") ?? null, retryAfter: firstResponse.headers?.get("Retry-After") ?? null };
    }
    if (!fallback.allowed) {
      throw apiErrorOf(options.callName, null, fallbackRefusal(firstResponse.status));
    }
    fallback.announce(options.callName, firstResponse.status);
    const retried = await request(fallback.credentials);
    return { status: retried.status, bodyText: await retried.text(), operationHeader: retried.headers?.get("Operation-Id") ?? null, retryAfter: retried.headers?.get("Retry-After") ?? null };
  })();

  if (status === 404 && options.allowNotFound === true) {
    return { status: 404, body: {}, operationId: null, retryAfter: null };
  }
  if (status < 200 || status >= 300) {
    throw responseErrorOf(options.callName, status, bodyText);
  }
  const parsed = parseJson(bodyText);
  if (!isRecord(parsed)) {
    throw apiErrorOf(options.callName, status, "the response was not a JSON object");
  }
  return { status, body: parsed, operationId: operationHeader, retryAfter };
};

const requireString = (callName: string, body: Record<string, unknown>, field: string): string => {
  const value = body[field];
  if (typeof value !== "string" || value.length === 0) {
    throw apiErrorOf(callName, null, `the response had no "${field}" field`);
  }
  return value;
};

const accountUrl = (accountSid: string, path: string): string =>
  `${API_HOST}/2010-04-01/Accounts/${encodeURIComponent(accountSid)}${path}`;

const segment = (id: string): string => encodeURIComponent(id);

const deleteResource = async (
  context: ApiContext,
  callName: string,
  url: string,
): Promise<DeleteResult> => {
  const result = await send(context, { callName, method: "DELETE", url, allowNotFound: true });
  return result.status === 404 ? "already-gone" : "deleted";
};

const readResource = async (
  context: ApiContext,
  callName: string,
  url: string,
): Promise<ResourceState> => {
  const result = await send(context, { callName, method: "GET", url, allowNotFound: true });
  return result.status === 404 ? "missing" : "exists";
};

// API keys ------------------------------------------------------------------

export type CreatedApiKey = { sid: string; secret: string };

/** Setup calls this with the auth token, the one request in setup that carries it. */
export const createApiKey = async (
  context: ApiContext,
  accountSid: string,
  friendlyName: string,
): Promise<CreatedApiKey> => {
  const callName = "Create API key";
  const { body } = await send(context, {
    callName,
    method: "POST",
    url: accountUrl(accountSid, "/Keys.json"),
    body: { form: { FriendlyName: friendlyName } },
  });
  return { sid: requireString(callName, body, "sid"), secret: requireString(callName, body, "secret") };
};

/** Not in the reference. A read of the key's own resource URL. */
export const getApiKeyState = (
  context: ApiContext,
  accountSid: string,
  keySid: string,
): Promise<ResourceState> =>
  readResource(context, "Get API key", accountUrl(accountSid, `/Keys/${segment(keySid)}.json`));

/**
 * Destroy calls this with the auth token, and only for a key setup created.
 * Whether a key can delete itself is unconfirmed, so it never sends the
 * key being deleted.
 */
export const deleteApiKey = (
  context: ApiContext,
  accountSid: string,
  keySid: string,
): Promise<DeleteResult> =>
  deleteResource(context, "Delete API key", accountUrl(accountSid, `/Keys/${segment(keySid)}.json`));

// Asynchronous operations ---------------------------------------------------

/** Either the resource id came back at once, or Twilio started an operation to poll. */
export type CreationResult = { kind: "resource"; id: string } | { kind: "operation"; statusUrl: string };

const creationResultOf = (callName: string, body: Record<string, unknown>): CreationResult => {
  if (typeof body.statusUrl === "string" && body.statusUrl.length > 0) {
    return { kind: "operation", statusUrl: body.statusUrl };
  }
  return { kind: "resource", id: requireString(callName, body, "id") };
};

export type PollOptions = {
  callName: string;
  maxAttempts: number;
  intervalMilliseconds: number;
  wait: (milliseconds: number) => Promise<void>;
};

/**
 * Polls an operation status URL until its status is COMPLETED or FAILED.
 * Returns the final operation body on COMPLETED. Throws on FAILED, on an
 * HTTP error, and when the attempts run out.
 */
export const pollOperation = async (
  context: ApiContext,
  statusUrl: string,
  options: PollOptions,
): Promise<Record<string, unknown>> => {
  for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
    const { body } = await send(context, {
      callName: options.callName,
      method: "GET",
      url: statusUrl,
    });
    if (body.status === "COMPLETED") return body;
    if (body.status === "FAILED") {
      const error = isRecord(body.error) ? body.error : {};
      const detail = typeof error.detail === "string" ? error.detail : "no detail given";
      throw apiErrorOf(options.callName, null, `the operation failed (${detail})`);
    }
    if (attempt < options.maxAttempts) await options.wait(options.intervalMilliseconds);
  }
  const seconds = Math.round((options.maxAttempts * options.intervalMilliseconds) / 1000);
  throw apiErrorOf(
    options.callName,
    null,
    `the operation did not finish after ${options.maxAttempts} checks (about ${seconds} seconds)`,
  );
};

/** The id of the resource an operation created, from `result.id`. */
export const operationResultId = (operation: Record<string, unknown>): string | null => {
  const result = isRecord(operation.result) ? operation.result : {};
  return typeof result.id === "string" && result.id.length > 0 ? result.id : null;
};

// Conversation Memory stores -------------------------------------------------

export const createMemoryStore = async (
  context: ApiContext,
  displayName: string,
  description: string,
): Promise<CreationResult> => {
  const callName = "Create Conversation Memory store";
  const { body } = await send(context, {
    callName,
    method: "POST",
    url: `${MEMORY_HOST}/v1/ControlPlane/Stores`,
    body: { json: { displayName, description } },
  });
  return creationResultOf(callName, body);
};

/** Not in the reference. A read of the URL the reference deletes. */
export const getMemoryStoreState = (context: ApiContext, storeId: string): Promise<ResourceState> =>
  readResource(context, "Get Conversation Memory store", `${MEMORY_HOST}/v1/ControlPlane/Stores/${segment(storeId)}`);

/** The store as Twilio holds it, or null when Twilio answers 404. Not in the reference. */
export const findMemoryStore = async (
  context: ApiContext,
  storeId: string,
): Promise<Record<string, unknown> | null> => {
  const result = await send(context, {
    callName: "Get Conversation Memory store",
    method: "GET",
    url: `${MEMORY_HOST}/v1/ControlPlane/Stores/${segment(storeId)}`,
    allowNotFound: true,
  });
  return result.status === 404 ? null : result.body;
};

/**
 * Changes a store's display name or description, or both. Not in the
 * reference. Twilio's "Update a Memory Store" page
 * (https://www.twilio.com/docs/api/memory/v1/store/patch-store, read
 * December 11, 2026) gives PATCH with only the fields to change, answered
 * with 202 and a statusUrl. Returns that statusUrl, or null when Twilio
 * answered without one.
 */
export const updateMemoryStoreNames = async (
  context: ApiContext,
  storeId: string,
  fields: { displayName?: string; description?: string },
): Promise<string | null> => {
  const { body } = await send(context, {
    callName: "Update Conversation Memory store",
    method: "PATCH",
    url: `${MEMORY_HOST}/v1/ControlPlane/Stores/${segment(storeId)}`,
    body: { json: fields },
  });
  return typeof body.statusUrl === "string" && body.statusUrl.length > 0 ? body.statusUrl : null;
};

export const deleteMemoryStore = (context: ApiContext, storeId: string): Promise<DeleteResult> =>
  deleteResource(
    context,
    "Delete Conversation Memory store",
    `${MEMORY_HOST}/v1/ControlPlane/Stores/${segment(storeId)}`,
  );

// Conversation Intelligence configurations ----------------------------------

const intelligenceConfigurationUrl = (configurationId: string): string =>
  `${INTELLIGENCE_HOST}/v3/ControlPlane/Configurations/${segment(configurationId)}`;

export const createIntelligenceConfiguration = async (
  context: ApiContext,
  requestBody: Record<string, unknown>,
): Promise<string> => {
  const callName = "Create Conversation Intelligence configuration";
  const { body } = await send(context, {
    callName,
    method: "POST",
    url: `${INTELLIGENCE_HOST}/v3/ControlPlane/Configurations`,
    body: { json: requestBody },
  });
  return requireString(callName, body, "id");
};

export const getIntelligenceConfiguration = async (
  context: ApiContext,
  configurationId: string,
): Promise<Record<string, unknown>> =>
  (
    await send(context, {
      callName: "Get Conversation Intelligence configuration",
      method: "GET",
      url: intelligenceConfigurationUrl(configurationId),
    })
  ).body;

/** The configuration as Twilio holds it, or null when Twilio answers 404. Status reads it, and never writes. */
export const findIntelligenceConfiguration = async (
  context: ApiContext,
  configurationId: string,
): Promise<Record<string, unknown> | null> => {
  const result = await send(context, {
    callName: "Get Conversation Intelligence configuration",
    method: "GET",
    url: intelligenceConfigurationUrl(configurationId),
    allowNotFound: true,
  });
  return result.status === 404 ? null : result.body;
};

export const getIntelligenceConfigurationState = (
  context: ApiContext,
  configurationId: string,
): Promise<ResourceState> =>
  readResource(
    context,
    "Get Conversation Intelligence configuration",
    intelligenceConfigurationUrl(configurationId),
  );

export const updateIntelligenceConfiguration = async (
  context: ApiContext,
  configurationId: string,
  requestBody: Record<string, unknown>,
): Promise<void> => {
  await send(context, {
    callName: "Update Conversation Intelligence configuration",
    method: "PUT",
    url: intelligenceConfigurationUrl(configurationId),
    body: { json: requestBody },
  });
};

export const deleteIntelligenceConfiguration = (
  context: ApiContext,
  configurationId: string,
): Promise<DeleteResult> =>
  deleteResource(
    context,
    "Delete Conversation Intelligence configuration",
    intelligenceConfigurationUrl(configurationId),
  );

// Conversation Intelligence custom language operators ------------------------
//
// POST /v3/ControlPlane/Operators creates one, and the answer is the operator
// with its id (intelligence_operator_ and 26 characters). Read December 11,
// 2026 at https://www.twilio.com/docs/api/intelligence/v3/operators/create-operator.

const operatorUrl = (operatorId: string): string =>
  `${INTELLIGENCE_HOST}/v3/ControlPlane/Operators/${segment(operatorId)}`;

export const createOperator = async (
  context: ApiContext,
  requestBody: Record<string, unknown>,
): Promise<string> => {
  const callName = "Create Conversation Intelligence operator";
  const { body } = await send(context, {
    callName,
    method: "POST",
    url: `${INTELLIGENCE_HOST}/v3/ControlPlane/Operators`,
    body: { json: requestBody },
  });
  return requireString(callName, body, "id");
};

export const getOperatorState = (context: ApiContext, operatorId: string): Promise<ResourceState> =>
  readResource(context, "Get Conversation Intelligence operator", operatorUrl(operatorId));

// Conversation Orchestrator configurations -----------------------------------

const conversationConfigurationsUrl = `${CONVERSATIONS_HOST}/v2/ControlPlane/Configurations`;

const conversationConfigurationUrl = (configurationId: string): string =>
  `${conversationConfigurationsUrl}/${segment(configurationId)}`;

export const createConversationConfiguration = async (
  context: ApiContext,
  requestBody: Record<string, unknown>,
): Promise<CreationResult> => {
  const callName = "Create Conversation Configuration";
  const { body } = await send(context, {
    callName,
    method: "POST",
    url: conversationConfigurationsUrl,
    body: { json: requestBody },
  });
  return creationResultOf(callName, body);
};

/**
 * The operation for a new Conversation Configuration doesn't return its
 * id, so the reference lists configurations and matches the display name.
 * Only the first page is read, as in the reference.
 */
export const findConversationConfigurationId = async (
  context: ApiContext,
  displayName: string,
): Promise<string | null> => {
  const { body } = await send(context, {
    callName: "List Conversation Configurations",
    method: "GET",
    url: conversationConfigurationsUrl,
  });
  const configurations = Array.isArray(body.configurations) ? body.configurations : [];
  const match = configurations.find(
    (configuration): configuration is Record<string, unknown> =>
      isRecord(configuration) && configuration.displayName === displayName,
  );
  return match !== undefined && typeof match.id === "string" ? match.id : null;
};

export const getConversationConfiguration = async (
  context: ApiContext,
  configurationId: string,
): Promise<Record<string, unknown>> =>
  (
    await send(context, {
      callName: "Get Conversation Configuration",
      method: "GET",
      url: conversationConfigurationUrl(configurationId),
    })
  ).body;

/** The configuration as Twilio holds it, or null when Twilio answers 404. Status reads it, and never writes. */
export const findConversationConfiguration = async (
  context: ApiContext,
  configurationId: string,
): Promise<Record<string, unknown> | null> => {
  const result = await send(context, {
    callName: "Get Conversation Configuration",
    method: "GET",
    url: conversationConfigurationUrl(configurationId),
    allowNotFound: true,
  });
  return result.status === 404 ? null : result.body;
};

export const getConversationConfigurationState = (
  context: ApiContext,
  configurationId: string,
): Promise<ResourceState> =>
  readResource(context, "Get Conversation Configuration", conversationConfigurationUrl(configurationId));

export const updateConversationConfiguration = async (
  context: ApiContext,
  configurationId: string,
  requestBody: Record<string, unknown>,
): Promise<void> => {
  await send(context, {
    callName: "Update Conversation Configuration",
    method: "PUT",
    url: conversationConfigurationUrl(configurationId),
    body: { json: requestBody },
  });
};

export const deleteConversationConfiguration = (
  context: ApiContext,
  configurationId: string,
): Promise<DeleteResult> =>
  deleteResource(context, "Delete Conversation Configuration", conversationConfigurationUrl(configurationId));

// Phone numbers ---------------------------------------------------------------
// There is no call here that buys, releases, or deletes a phone number.

export const findIncomingPhoneNumberSid = async (
  context: ApiContext,
  accountSid: string,
  phoneNumber: string,
): Promise<string | null> => {
  const query = new URLSearchParams({ PhoneNumber: phoneNumber }).toString();
  const { body } = await send(context, {
    callName: "Look up incoming phone number",
    method: "GET",
    url: accountUrl(accountSid, `/IncomingPhoneNumbers.json?${query}`),
  });
  const numbers = Array.isArray(body.incoming_phone_numbers) ? body.incoming_phone_numbers : [];
  const first: unknown = numbers[0];
  return isRecord(first) && typeof first.sid === "string" ? first.sid : null;
};

export const updatePhoneNumberVoiceWebhook = async (
  context: ApiContext,
  accountSid: string,
  phoneNumberSid: string,
  voiceUrl: string,
  statusCallbackUrl: string,
): Promise<void> => {
  // StatusCallback is the number's call status callback, which Twilio
  // requests when a call to the number ends (completed, busy, failed, or no
  // answer). See https://www.twilio.com/docs/phone-numbers/api/incomingphonenumber-resource.
  await send(context, {
    callName: "Update phone number webhooks",
    method: "POST",
    url: accountUrl(accountSid, `/IncomingPhoneNumbers/${segment(phoneNumberSid)}.json`),
    body: { form: { VoiceUrl: voiceUrl, VoiceMethod: "POST", StatusCallback: statusCallbackUrl, StatusCallbackMethod: "POST" } },
  });
};

// Usage records ---------------------------------------------------------------
// Read only. Not in the reference. The list resource and its fields follow
// https://www.twilio.com/docs/usage/api/usage-record: a page holds
// usage_records, each with category, count, count_unit, usage, usage_unit,
// price, and price_unit, and next_page_uri names the next page, or is null.

/** How many records one page asks for. */
export const USAGE_RECORDS_PAGE_SIZE = 1000;

/** The most pages one read follows, so a wrong next_page_uri can't loop forever. */
export const USAGE_RECORDS_PAGE_LIMIT = 20;

/** The first page's URL, for a period of whole days (YYYY-MM-DD, both inclusive). */
export const usageRecordsUrl = (accountSid: string, from: string, to: string): string =>
  accountUrl(
    accountSid,
    `/Usage/Records.json?${new URLSearchParams({ StartDate: from, EndDate: to, PageSize: String(USAGE_RECORDS_PAGE_SIZE) }).toString()}`,
  );

/** Every usage record for the period, as Twilio returns them, across pages. */
export const listUsageRecords = async (
  context: ApiContext,
  accountSid: string,
  from: string,
  to: string,
): Promise<Record<string, unknown>[]> => {
  const records: Record<string, unknown>[] = [];
  let url: string | null = usageRecordsUrl(accountSid, from, to);
  for (let page = 0; url !== null; page += 1) {
    if (page >= USAGE_RECORDS_PAGE_LIMIT) {
      throw apiErrorOf("List usage records", null, `the records ran past ${USAGE_RECORDS_PAGE_LIMIT} pages. Choose a shorter period.`);
    }
    const { body } = await send(context, { callName: "List usage records", method: "GET", url });
    const pageRecords: unknown[] = Array.isArray(body.usage_records) ? body.usage_records : [];
    records.push(...pageRecords.filter(isRecord));
    url = typeof body.next_page_uri === "string" && body.next_page_uri.startsWith("/") ? `${API_HOST}${body.next_page_uri}` : null;
  }
  return records;
};

// Webhook signing (the Webhooks configuration API) ----------------------------
// Not in the reference. Paths and bodies follow Twilio's pages under
// https://www.twilio.com/docs/usage/webhooks/ (read December 10, 2026):
// webhook-shared-keys, webhook-settings, webhook-rules, and
// webhook-operations. A SharedKey holds the secret, a Setting signs with it,
// and a Rule points the webhook URLs that match its prefix at the Setting.
// "A Setting on its own changes nothing" without a Rule.
//
// Rule writes answer 202 with an Operation-Id header, and the body "carries
// the Operation and, for create and update, the Rule". The pages show no
// example body, so the Rule's id is read from several places (see
// ruleIdOf) and, failing those, from the finished Operation's resourceId.

const WEBHOOKS_HOST = "https://webhooks.twilio.com";
const SHARED_KEYS_URL = `${WEBHOOKS_HOST}/v1/Webhooks/SharedKeys`;
const SETTINGS_URL = `${WEBHOOKS_HOST}/v1/Webhooks/Settings`;
const RULES_URL = `${WEBHOOKS_HOST}/v1/Webhooks/Rules`;
const OPERATIONS_URL = `${WEBHOOKS_HOST}/v1/Webhooks/Operations`;

/** The algorithms a Setting accepts. Fixed when the Setting is created. */
export type SigningAlgorithm = "HMAC_SHA1" | "HMAC_SHA256";

export type CreatedSharedKey = { id: string; secret: string };

/** The secret is in this response only. The caller writes it to .env and masks it in output. */
export const createSharedKey = async (context: ApiContext, friendlyName: string): Promise<CreatedSharedKey> => {
  const callName = "Create webhook signing key";
  const { body } = await send(context, { callName, method: "POST", url: SHARED_KEYS_URL, body: { json: { friendlyName } } });
  return { id: requireString(callName, body, "id"), secret: requireString(callName, body, "secret") };
};

export const getSharedKeyState = (context: ApiContext, sharedKeyId: string): Promise<ResourceState> =>
  readResource(context, "Get webhook signing key", `${SHARED_KEYS_URL}/${segment(sharedKeyId)}`);

/** Twilio answers 409 while a Setting still references the key. */
export const deleteSharedKey = (context: ApiContext, sharedKeyId: string): Promise<DeleteResult> =>
  deleteResource(context, "Delete webhook signing key", `${SHARED_KEYS_URL}/${segment(sharedKeyId)}`);

/** A Setting that signs with the shared key and adds no authentication of its own. */
export const buildSigningSettingBody = (
  friendlyName: string,
  sharedKeyId: string,
  algorithm: SigningAlgorithm,
): Record<string, unknown> => ({
  friendlyName,
  auth: { source: "INLINE", value: { scheme: "NONE" } },
  signature: { type: "SHARED_KEY", sharedKeyId, algorithm },
});

export const createWebhookSetting = async (context: ApiContext, requestBody: Record<string, unknown>): Promise<string> => {
  const callName = "Create webhook signing setting";
  const { body } = await send(context, { callName, method: "POST", url: SETTINGS_URL, body: { json: requestBody } });
  return requireString(callName, body, "id");
};

export const getWebhookSettingState = (context: ApiContext, settingId: string): Promise<ResourceState> =>
  readResource(context, "Get webhook signing setting", `${SETTINGS_URL}/${segment(settingId)}`);

/** Twilio answers 409 while a Rule still references the Setting. */
export const deleteWebhookSetting = (context: ApiContext, settingId: string): Promise<DeleteResult> =>
  deleteResource(context, "Delete webhook signing setting", `${SETTINGS_URL}/${segment(settingId)}`);

/** The prefix a Rule matches for a host: scheme and host, ending with "/". */
export const rulePrefixFor = (domain: string): string => `https://${domain}/`;

export const buildSigningRuleBody = (friendlyName: string, prefix: string, settingId: string): Record<string, unknown> => ({
  friendlyName,
  matchType: "PREFIX_MATCH",
  prefix,
  settings: [{ settingId, percentage: 100 }],
});

const RULE_ID_PREFIX = "webhooks_rule_";
const OPERATION_ID_PREFIX = "webhooks_operation_";

const stringField = (record: unknown, field: string): string | null => {
  if (!isRecord(record)) return null;
  const value = record[field];
  return typeof value === "string" && value.length > 0 ? value : null;
};

/** The Rule's id from a 202 body, wherever it is, or null. */
export const ruleIdOf = (body: Record<string, unknown>): string | null => {
  const candidates = [
    stringField(body.rule, "id"),
    stringField(body.result, "id"),
    stringField(body, "resourceId"),
    stringField(body.operation, "resourceId"),
    stringField(body, "id"),
  ];
  return candidates.find((candidate): candidate is string => candidate !== null && candidate.startsWith(RULE_ID_PREFIX)) ?? null;
};

/** The Operation's id from the Operation-Id header, or the body. */
export const operationIdOf = (headerValue: string | null, body: Record<string, unknown>): string | null => {
  const candidates = [headerValue, stringField(body.operation, "id"), stringField(body, "operationId"), stringField(body, "id")];
  return candidates.find((candidate): candidate is string => candidate !== null && candidate.startsWith(OPERATION_ID_PREFIX)) ?? null;
};

/** A Rule write's answer: the Rule id, the Operation to wait for, and Twilio's Retry-After in seconds. */
export type RuleWrite = { ruleId: string | null; operationId: string | null; retryAfterSeconds: number | null };

const secondsOf = (header: string | null): number | null => {
  if (header === null || !/^\d+$/.test(header.trim())) return null;
  return Number(header.trim());
};

export const createWebhookRule = async (context: ApiContext, requestBody: Record<string, unknown>): Promise<RuleWrite> => {
  const { body, operationId, retryAfter } = await send(context, {
    callName: "Create webhook signing rule",
    method: "POST",
    url: RULES_URL,
    body: { json: requestBody },
  });
  return { ruleId: ruleIdOf(body), operationId: operationIdOf(operationId, body), retryAfterSeconds: secondsOf(retryAfter) };
};

/** The Rule as Twilio returns it, or null when it's gone. */
export const getWebhookRule = async (context: ApiContext, ruleId: string): Promise<Record<string, unknown> | null> => {
  const result = await send(context, { callName: "Get webhook signing rule", method: "GET", url: `${RULES_URL}/${segment(ruleId)}`, allowNotFound: true });
  return result.status === 404 ? null : result.body;
};

/** Moves the Rule to a new prefix. Include matchType, as the page's example does. */
export const updateWebhookRulePrefix = async (context: ApiContext, ruleId: string, prefix: string): Promise<RuleWrite> => {
  const { body, operationId, retryAfter } = await send(context, {
    callName: "Update webhook signing rule",
    method: "PATCH",
    url: `${RULES_URL}/${segment(ruleId)}`,
    body: { json: { matchType: "PREFIX_MATCH", prefix } },
  });
  return { ruleId, operationId: operationIdOf(operationId, body), retryAfterSeconds: secondsOf(retryAfter) };
};

export const deleteWebhookRule = async (
  context: ApiContext,
  ruleId: string,
): Promise<{ result: DeleteResult; operationId: string | null; retryAfterSeconds: number | null }> => {
  const response = await send(context, { callName: "Delete webhook signing rule", method: "DELETE", url: `${RULES_URL}/${segment(ruleId)}`, allowNotFound: true });
  if (response.status === 404) return { result: "already-gone", operationId: null, retryAfterSeconds: null };
  return { result: "deleted", operationId: operationIdOf(response.operationId, response.body), retryAfterSeconds: secondsOf(response.retryAfter) };
};

/**
 * How long to wait for a Webhooks Operation. A real account took about 75
 * seconds to finish a Rule create, and Twilio's pages give 30 to 90 seconds
 * for a change to propagate, so the budget is 4 minutes. The first wait is
 * Twilio's Retry-After (a real account sent 60), held to at most 90 seconds.
 */
export const WEBHOOK_OPERATION_BUDGET_MILLISECONDS = 4 * 60 * 1000;
export const WEBHOOK_OPERATION_INTERVAL_MILLISECONDS = 5000;
export const WEBHOOK_OPERATION_FIRST_WAIT_CAP_MILLISECONDS = 90 * 1000;

export const WEBHOOK_OPERATION_WAITING_NOTE =
  "Waiting for Twilio to finish the webhook signing rule change. Twilio's docs say a change takes 30 to 90 seconds to take effect, so this can take a minute or two.";

export type WebhookOperationPolling = {
  wait: (milliseconds: number) => Promise<void>;
  /** Defaults to WEBHOOK_OPERATION_BUDGET_MILLISECONDS. Tests may pass less. */
  budgetMilliseconds?: number;
  intervalMilliseconds?: number;
  /** Printed once, before the first wait. */
  onWaiting?: (note: string) => void;
};

/** COMPLETED, or still PENDING or RUNNING when the budget ran out. FAILED and CANCELLED throw. */
export type WebhookOperationOutcome = { kind: "completed"; body: Record<string, unknown> } | { kind: "still-running" };

/**
 * Waits for a Webhooks Operation. The first wait is Retry-After when Twilio
 * sent one (capped), then a steady interval, until COMPLETED or until the
 * waits add up to the budget. FAILED and CANCELLED stop with an error.
 */
export const pollWebhookOperation = async (
  context: ApiContext,
  operationId: string,
  callName: string,
  retryAfterSeconds: number | null,
  polling: WebhookOperationPolling,
): Promise<WebhookOperationOutcome> => {
  const budget = polling.budgetMilliseconds ?? WEBHOOK_OPERATION_BUDGET_MILLISECONDS;
  const interval = polling.intervalMilliseconds ?? WEBHOOK_OPERATION_INTERVAL_MILLISECONDS;
  let nextWait = retryAfterSeconds === null ? interval : Math.min(retryAfterSeconds * 1000, WEBHOOK_OPERATION_FIRST_WAIT_CAP_MILLISECONDS);
  let waited = 0;
  polling.onWaiting?.(WEBHOOK_OPERATION_WAITING_NOTE);
  for (;;) {
    const wait = Math.min(nextWait, Math.max(0, budget - waited));
    if (wait > 0) await polling.wait(wait);
    waited += wait;
    const { body } = await send(context, { callName, method: "GET", url: `${OPERATIONS_URL}/${segment(operationId)}` });
    if (body.status === "COMPLETED") return { kind: "completed", body };
    if (body.status === "FAILED" || body.status === "CANCELLED") {
      const detail = stringField(body.error, "detail") ?? stringField(body.error, "message") ?? "no detail given";
      throw apiErrorOf(callName, null, `the operation ended as ${String(body.status)} (${detail})`);
    }
    if (waited >= budget) return { kind: "still-running" };
    nextWait = interval;
  }
};
