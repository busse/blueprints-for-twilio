// A fake HttpFunction for the setup and destroy tests. It answers from a
// route table, records every request, and never touches the network. All
// ids and credentials here are obviously fake.
import type { HttpFunction, HttpRequest, HttpResponse } from "../../scripts/lib/twilio-api";

export const FAKE_ACCOUNT_SID = `AC${"0".repeat(32)}`;
export const FAKE_AUTH_TOKEN = "fake-auth-token-for-unit-tests";
export const FAKE_API_KEY_SID = `SK${"0".repeat(32)}`;
export const FAKE_API_SECRET = "fake-api-secret-for-unit-tests";
export const FAKE_PHONE_NUMBER = "+15555550100";
/** A public-looking host for webhook URLs. Nothing resolves it, because no test opens a socket. */
export const FAKE_PUBLIC_DOMAIN = "example-tunnel.ngrok.app";

/** The message a real account returned before it accepted the AI/ML Features Addendum. */
export const TERMS_NOT_ACCEPTED_MESSAGE =
  "Terms of service have not been accepted. Please accept the required terms of service before using this endpoint.";

/** Section 1 filled in, the resource ids empty, and the public host recorded. */
export const FILLED_SECTION_ONE = [
  `TWILIO_ACCOUNT_SID=${FAKE_ACCOUNT_SID}`,
  `TWILIO_AUTH_TOKEN=${FAKE_AUTH_TOKEN}`,
  `TWILIO_PHONE_NUMBER=${FAKE_PHONE_NUMBER}`,
  "PROJECT_NAME=example-lantern",
  "TAC_ANALYTICS_DISABLED=true",
  "TWILIO_API_KEY=",
  "TWILIO_API_SECRET=",
  "MEMORY_STORE_ID=",
  "CONVERSATION_INTELLIGENCE_CONFIGURATION_ID=",
  "TWILIO_CONVERSATION_CONFIGURATION_ID=",
  "TWILIO_WEBHOOK_SIGNING_KEY_ID=",
  "TWILIO_WEBHOOK_SIGNING_SECRET=",
  "TWILIO_WEBHOOK_SIGNING_SETTING_ID=",
  "TWILIO_WEBHOOK_SIGNING_RULE_ID=",
  `TWILIO_VOICE_PUBLIC_DOMAIN=${FAKE_PUBLIC_DOMAIN}`,
  "",
].join("\n");

/** Fake Webhooks configuration API values, in the documented id shapes. */
export const FAKE_SIGNING_KEY_ID = `webhooks_sharedkey_${"0".repeat(26)}`;
export const FAKE_SIGNING_SECRET = "fake-signing-secret-for-unit-tests";
export const FAKE_SIGNING_SETTING_ID = `webhooks_setting_${"0".repeat(26)}`;
export const FAKE_SIGNING_RULE_ID = `webhooks_rule_${"0".repeat(26)}`;
export const FAKE_OPERATION_ID = `webhooks_operation_${"0".repeat(26)}`;

/**
 * The SharedKey, Setting, and Rule endpoints. The secret is in the create
 * response only. Rule writes answer 202 with an Operation-Id, and the
 * Operation completes on the first check.
 */
export const signingRoutes = (
  options: { ruleInBody?: boolean; operationStatus?: "COMPLETED" | "RUNNING" | "FAILED"; rulePrefix?: string } = {},
): Route[] => [
  route("POST", /webhooks\.twilio\.com\/v1\/Webhooks\/SharedKeys$/, {
    status: 201,
    body: { id: FAKE_SIGNING_KEY_ID, friendlyName: "example-lantern-signing-key", secret: FAKE_SIGNING_SECRET },
  }),
  route("POST", /webhooks\.twilio\.com\/v1\/Webhooks\/Settings$/, { status: 201, body: { id: FAKE_SIGNING_SETTING_ID, type: "CUSTOMER" } }),
  route("POST", /webhooks\.twilio\.com\/v1\/Webhooks\/Rules$/, {
    status: 202,
    operationId: FAKE_OPERATION_ID,
    body: {
      operation: { id: FAKE_OPERATION_ID, status: "PENDING" },
      ...(options.ruleInBody === false ? {} : { rule: { id: FAKE_SIGNING_RULE_ID } }),
    },
  }),
  route("GET", /webhooks\.twilio\.com\/v1\/Webhooks\/Rules\/[^/]+$/, {
    status: 200,
    body: { id: FAKE_SIGNING_RULE_ID, matchType: "PREFIX_MATCH", prefix: options.rulePrefix ?? `https://${FAKE_PUBLIC_DOMAIN}/` },
  }),
  route("PATCH", /webhooks\.twilio\.com\/v1\/Webhooks\/Rules\/[^/]+$/, {
    status: 202,
    operationId: FAKE_OPERATION_ID,
    // A real account sent retry-after: 60 on Rule writes.
    retryAfter: "60",
    body: { operation: { id: FAKE_OPERATION_ID, status: "PENDING" } },
  }),
  route("DELETE", /webhooks\.twilio\.com\/v1\/Webhooks\/Rules\/[^/]+$/, {
    status: 202,
    operationId: FAKE_OPERATION_ID,
    body: { operation: { id: FAKE_OPERATION_ID, status: "PENDING" } },
  }),
  route("GET", /webhooks\.twilio\.com\/v1\/Webhooks\/Operations\/[^/]+$/, {
    status: 200,
    body: { id: FAKE_OPERATION_ID, status: options.operationStatus ?? "COMPLETED", resourceId: FAKE_SIGNING_RULE_ID },
  }),
];

/** The message a real account returned for a Conversation Orchestrator configuration display name over 32 characters. */
export const DISPLAY_NAME_TOO_LONG_MESSAGE = "Bad request: displayName: size must be between 0 and 32";

/**
 * Refuses a Conversation Orchestrator configuration create whose display
 * name is over 32 characters, as a real account does. successfulSetupRoutes
 * puts it first.
 */
export const displayNameTooLongRoute: Route = (request) => {
  const displayName = (request.json as { displayName?: unknown } | undefined)?.displayName;
  return request.method === "POST" &&
    /conversations\.twilio\.com\/v2\/ControlPlane\/Configurations$/.test(request.url) &&
    typeof displayName === "string" &&
    displayName.length > 32
    ? { status: 400, body: { message: DISPLAY_NAME_TOO_LONG_MESSAGE, status: 400 } }
    : undefined;
};

/**
 * Answers every Conversation Memory, Conversation Intelligence, and
 * Conversation Orchestrator request with HTTP 401 about terms of service,
 * as an account that has not accepted the AI/ML Features Addendum does.
 */
export const termsNotAcceptedRoute =
  (status = 401): Route =>
  (request) =>
    /^https:\/\/(memory|intelligence|conversations)\.twilio\.com\//.test(request.url)
      ? { status, body: { message: TERMS_NOT_ACCEPTED_MESSAGE, status } }
      : undefined;

export type Route = (request: HttpRequest) => HttpResponse | undefined;

export type FakeHttp = { http: HttpFunction; requests: HttpRequest[] };

/** Answers each request with the first route that returns a response, or 599 when none does. */
export const createFakeHttp = (routes: readonly Route[]): FakeHttp => {
  const requests: HttpRequest[] = [];
  const http: HttpFunction = async (request) => {
    requests.push(request);
    for (const route of routes) {
      const response = route(request);
      if (response !== undefined) return response;
    }
    return { status: 599, body: { message: "no fake route" } };
  };
  return { http, requests };
};

export const route =
  (method: HttpRequest["method"], urlPattern: RegExp, response: HttpResponse): Route =>
  (request) =>
    request.method === method && urlPattern.test(request.url) ? response : undefined;

/** Routes for a full, successful setup. Memory and orchestrator creation are asynchronous. */
export const successfulSetupRoutes = (): Route[] => [
  displayNameTooLongRoute,
  route("POST", /\/Keys\.json$/, { status: 201, body: { sid: FAKE_API_KEY_SID, secret: FAKE_API_SECRET } }),
  ...signingRoutes(),
  route("POST", /memory\.twilio\.com\/v1\/ControlPlane\/Stores$/, {
    status: 202,
    body: { statusUrl: "https://memory.twilio.com/v1/ControlPlane/Operations/fake-memory-operation" },
  }),
  route("GET", /Operations\/fake-memory-operation$/, {
    status: 200,
    body: { status: "COMPLETED", result: { id: "mem_store_fake0001" } },
  }),
  route("POST", /intelligence\.twilio\.com\/v3\/ControlPlane\/Configurations$/, {
    status: 201,
    body: { id: "intelligence_configuration_fake0001" },
  }),
  route("POST", /conversations\.twilio\.com\/v2\/ControlPlane\/Configurations$/, {
    status: 202,
    body: { statusUrl: "https://conversations.twilio.com/v2/ControlPlane/Operations/fake-orchestrator-operation" },
  }),
  route("GET", /Operations\/fake-orchestrator-operation$/, { status: 200, body: { status: "COMPLETED" } }),
  route("GET", /conversations\.twilio\.com\/v2\/ControlPlane\/Configurations$/, {
    status: 200,
    body: {
      configurations: [
        { id: "conv_configuration_other", displayName: "someone-else-orchestration" },
        { id: "conv_configuration_fake0001", displayName: "example-lantern-orch" },
      ],
    },
  }),
];

export const noWait = { maxAttempts: 3, intervalMilliseconds: 0, sleep: async () => undefined };

export const collectLines = (): { write: (line: string) => void; lines: string[] } => {
  const lines: string[] = [];
  return { write: (line) => lines.push(line), lines };
};
