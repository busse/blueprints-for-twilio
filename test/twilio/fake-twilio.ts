// An in-memory stand-in for the Twilio endpoints the setup scripts call.
// It records every request and answers from its own state. Nothing here
// opens a socket.
//
// It checks the Authorization header of every request. The account SID
// with the fake auth token passes, and so does any API key the fake holds
// with its secret. Anything else gets HTTP 401.
//
// It also copies four answers a real account gave on December 10, 2026:
//
//   1. HTTP 401 about terms of service on the Conversation Memory,
//      Conversation Intelligence, and Conversation Orchestrator hosts until
//      the AI/ML addendum is accepted (set `termsAccepted` to false).
//   2. HTTP 400 when a Conversation Intelligence webhook URL is not a public
//      HTTPS address.
//   3. HTTP 400 when a Conversation Configuration display name is over 32
//      characters.
//   4. HTTP 401 when a standard API key made in the Console reads its own
//      record. Whether a key that setup creates can read its own record is
//      unconfirmed, so the fake still lets it.

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { HttpFunction, HttpRequest, HttpResponse } from "../../scripts/twilio/twilio-api";

export const FAKE_ACCOUNT_SID = `AC${"0".repeat(32)}`;
export const FAKE_AUTH_TOKEN = "fake-auth-token-for-tests-only-00";
/** An API key a person created in the Console and put in .env themselves. */
export const BROUGHT_API_KEY_SID = `SK${"0".repeat(32)}`;
export const BROUGHT_API_KEY_SECRET = "fake-brought-key-secret-not-real";
/** A public-looking host for webhook URLs. Nothing resolves it, because no test opens a socket. */
export const FAKE_PUBLIC_DOMAIN = "visitline-tests.trycloudflare.com";

/** The message a real account returned before the AI/ML addendum was accepted. */
export const TERMS_NOT_ACCEPTED_MESSAGE =
  "Terms of service have not been accepted. Please accept the required terms of service before using this endpoint.";

/** The message a real account returned for a Conversation Configuration display name over 32 characters. */
export const DISPLAY_NAME_TOO_LONG_MESSAGE = "Bad request: displayName: size must be between 0 and 32";

/** The message a real account returned when a standard API key read its own record. */
export const KEY_RECORD_REFUSED_MESSAGE = "The provided key does not have the permissions to access this endpoint";

/** Twilio's limit on a Conversation Configuration display name. */
const CONVERSATION_CONFIGURATION_DISPLAY_NAME_LIMIT = 32;

export const FIRMS = ["harbor-ridge", "blue-heron", "quillfen-mutual", "corrowind"] as const;

export const FAKE_PHONE_NUMBERS: Record<string, string> = {
  "harbor-ridge": "+15555550101",
  "blue-heron": "+15555550102",
  "quillfen-mutual": "+15555550103",
  corrowind: "+15555550104",
};

export type RecordedCall = {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
};

export type FakeResponse = { status: number; body: unknown };

export type FakeTwilio = {
  http: HttpFunction;
  calls: RecordedCall[];
  /** Return a response to short-circuit a call, or undefined to let the fake answer. */
  setOverride: (override: (call: RecordedCall) => FakeResponse | undefined) => void;
  /** `canReadOwnRecord` is false for a standard key made in the Console. */
  apiKeys: Map<string, { friendlyName: string; secret: string; canReadOwnRecord: boolean }>;
  memoryStores: Map<string, Record<string, unknown>>;
  intelligenceConfigurations: Map<string, Record<string, unknown>>;
  /** Custom language operators, by id. */
  operators: Map<string, Record<string, unknown>>;
  conversationConfigurations: Map<string, Record<string, unknown>>;
  phoneNumbers: { sid: string; phone_number: string; voice_url: string; voice_method: string; status_callback: string; status_callback_method: string }[];
  /** How many polls return IN_PROGRESS before an operation completes. */
  pollsBeforeCompletion: number;
  /** Adds the brought API key to the fake account, as if made in the Console. */
  addBroughtApiKey: () => void;
  /** False until the account accepts the AI/ML addendum. Defaults to true. */
  termsAccepted: boolean;
  /** Webhooks configuration API state. A SharedKey's secret is kept only to check the fake never returns it again. */
  sharedKeys: Map<string, { friendlyName: string; secret: string }>;
  webhookSettings: Map<string, Record<string, unknown>>;
  webhookRules: Map<string, Record<string, unknown>>;
  ruleBodyShape: RuleBodyShape;
  /**
   * The fake's clock. `wait` advances it, so tests never sleep. A Webhooks
   * Operation stays RUNNING until webhookOperationMilliseconds have passed
   * on this clock. The default, 75 seconds, is what a real account took.
   */
  clockMilliseconds: number;
  wait: (milliseconds: number) => Promise<void>;
  /** Every wait the scripts asked for, in order. */
  waits: number[];
  webhookOperationMilliseconds: number;
  /** The retry-after header on a Rule write. A real account sent "60". null leaves it out. */
  webhookRetryAfter: string | null;
  /** How Webhooks Operations end. FAILED or CANCELLED is answered on every poll. */
  webhookOperationEnds: "COMPLETED" | "FAILED" | "CANCELLED";
};

/** The error code Twilio's pages give for passing 50 of a Webhooks resource. */
export const WEBHOOKS_LIMIT_CODE = 59200;

const TERMS_GATED_HOSTS = new Set(["memory.twilio.com", "intelligence.twilio.com", "conversations.twilio.com"]);

/** Hosts that do not resolve to a public address, as the fake sees them. */
const isPublicHttpsUrl = (url: string): boolean => {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const reserved =
      ["example.com", "example.org", "example.net"].some((domain) => host === domain || host.endsWith(`.${domain}`)) ||
      ["example", "test", "invalid", "localhost"].some((topLevel) => host === topLevel || host.endsWith(`.${topLevel}`)) ||
      /^[0-9.]+$/.test(host);
    return parsed.protocol === "https:" && !reserved;
  } catch {
    return false;
  }
};

const webhookUrlsIn = (body: Record<string, unknown>): string[] => {
  const rules = Array.isArray(body.rules) ? body.rules : [];
  return rules.flatMap((rule: unknown) => {
    const actions = typeof rule === "object" && rule !== null && Array.isArray((rule as { actions?: unknown }).actions)
      ? ((rule as { actions: unknown[] }).actions)
      : [];
    return actions.flatMap((action) => {
      const url = typeof action === "object" && action !== null ? (action as { url?: unknown }).url : undefined;
      return typeof url === "string" ? [url] : [];
    });
  });
};

export type CredentialUsed = "auth token" | "API key" | "none";

/** Which credential a recorded request carried, read from its Authorization header. */
export const credentialUsed = (call: RecordedCall): CredentialUsed => {
  const header = call.headers.Authorization ?? "";
  if (!header.startsWith("Basic ")) return "none";
  const username = Buffer.from(header.slice("Basic ".length), "base64").toString().split(":")[0] ?? "";
  if (username.startsWith("AC")) return "auth token";
  if (username.startsWith("SK")) return "API key";
  return "none";
};

/** True when the request's Authorization header contains the fake auth token. */
export const carriesAuthToken = (call: RecordedCall): boolean => {
  const header = call.headers.Authorization ?? "";
  return Buffer.from(header.replace(/^Basic /, ""), "base64").toString().includes(FAKE_AUTH_TOKEN);
};

const response = (status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse => ({
  status,
  text: async () => (body === undefined ? "" : JSON.stringify(body)),
  headers: { get: (name) => Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1] ?? null },
});

/** The documented id shape: a prefix, then 26 characters. */
const webhooksId = (prefix: string, counter: number): string => `${prefix}${String(counter).padStart(26, "0")}`;

/**
 * How the fake's Rule writes answer. Twilio's page says the 202 body
 * "carries the Operation and, for create and update, the Rule" but shows no
 * example, so the fake can put the Rule in the body or leave it to the
 * Operation's resourceId.
 */
export type RuleBodyShape = "rule-in-body" | "operation-only";

const padded = (prefix: string, counter: number, length: number): string =>
  `${prefix}${String(counter).padStart(length - prefix.length, "0")}`;

export const createFakeTwilio = (): FakeTwilio => {
  let counter = 0;
  let override: (call: RecordedCall) => FakeResponse | undefined = () => undefined;
  const operations = new Map<string, { polls: number; finish: () => Record<string, unknown> }>();

  const fake: FakeTwilio = {
    calls: [],
    setOverride: (next) => {
      override = next;
    },
    apiKeys: new Map(),
    memoryStores: new Map(),
    intelligenceConfigurations: new Map(),
    operators: new Map(),
    conversationConfigurations: new Map(),
    phoneNumbers: Object.values(FAKE_PHONE_NUMBERS).map((phoneNumber, index) => ({
      sid: padded("PN", index + 1, 34),
      phone_number: phoneNumber,
      voice_url: "https://old.example.com/voice",
      voice_method: "POST",
      status_callback: "",
      status_callback_method: "POST",
    })),
    pollsBeforeCompletion: 1,
    termsAccepted: true,
    sharedKeys: new Map(),
    webhookSettings: new Map(),
    webhookRules: new Map(),
    ruleBodyShape: "rule-in-body",
    clockMilliseconds: 0,
    waits: [],
    wait: async (milliseconds) => {
      fake.waits.push(milliseconds);
      fake.clockMilliseconds += milliseconds;
    },
    webhookOperationMilliseconds: 75_000,
    webhookRetryAfter: "60",
    webhookOperationEnds: "COMPLETED",
    addBroughtApiKey: () => {
      fake.apiKeys.set(BROUGHT_API_KEY_SID, {
        friendlyName: "brought-in-console",
        secret: BROUGHT_API_KEY_SECRET,
        canReadOwnRecord: false,
      });
    },
    http: async (url: string, request: HttpRequest) => {
      const call: RecordedCall = {
        method: request.method,
        url,
        headers: request.headers,
        body: request.body,
      };
      fake.calls.push(call);
      const overridden = override(call);
      if (overridden !== undefined) return response(overridden.status, overridden.body);
      if (!authorized(call)) return response(401, { message: "Authenticate", status: 401 });
      if (!fake.termsAccepted && TERMS_GATED_HOSTS.has(new URL(url).hostname)) {
        return response(401, { message: TERMS_NOT_ACCEPTED_MESSAGE, status: 401 });
      }
      return route(call);
    },
  };

  const decodedCredentials = (call: RecordedCall): { username: string; password: string } | null => {
    const header = call.headers.Authorization ?? "";
    if (!header.startsWith("Basic ")) return null;
    const decoded = Buffer.from(header.slice("Basic ".length), "base64").toString();
    const separator = decoded.indexOf(":");
    return { username: decoded.slice(0, separator), password: decoded.slice(separator + 1) };
  };

  const requestUsername = (call: RecordedCall): string => decodedCredentials(call)?.username ?? "";

  const authorized = (call: RecordedCall): boolean => {
    const credentials = decodedCredentials(call);
    if (credentials === null) return false;
    const { username, password } = credentials;
    if (username === FAKE_ACCOUNT_SID) return password === FAKE_AUTH_TOKEN;
    return fake.apiKeys.get(username)?.secret === password;
  };

  const startOperation = (host: string, finish: () => Record<string, unknown>): string => {
    counter += 1;
    const statusUrl = `${host}/v1/ControlPlane/Operations/${padded("op_fake", counter, 20)}`;
    operations.set(statusUrl, { polls: 0, finish });
    return statusUrl;
  };

  const jsonBody = (call: RecordedCall): Record<string, unknown> =>
    JSON.parse(call.body ?? "{}") as Record<string, unknown>;

  const route = (call: RecordedCall): HttpResponse => {
    const { method, url } = call;
    const parsed = new URL(url);
    const path = parsed.pathname;
    const accountPrefix = `/2010-04-01/Accounts/${FAKE_ACCOUNT_SID}`;

    const operation = operations.get(url);
    if (operation !== undefined && method === "GET") {
      operation.polls += 1;
      if (operation.polls <= fake.pollsBeforeCompletion) return response(200, { status: "IN_PROGRESS" });
      return response(200, { status: "COMPLETED", ...operation.finish() });
    }

    if (parsed.hostname === "api.twilio.com") {
      if (method === "POST" && path === `${accountPrefix}/Keys.json`) {
        counter += 1;
        const sid = padded("SK", counter, 34);
        const secret = padded("FAKEsecret", counter, 32);
        const friendlyName = new URLSearchParams(call.body ?? "").get("FriendlyName") ?? "";
        fake.apiKeys.set(sid, { friendlyName, secret, canReadOwnRecord: true });
        return response(201, { sid, secret, friendly_name: friendlyName });
      }
      const keyMatch = new RegExp(`^${accountPrefix}/Keys/([^/]+)\\.json$`).exec(path);
      if (keyMatch?.[1] !== undefined) {
        const sid = keyMatch[1];
        const key = fake.apiKeys.get(sid);
        if (method === "GET" && requestUsername(call) === sid && key?.canReadOwnRecord === false) {
          return response(401, { message: KEY_RECORD_REFUSED_MESSAGE, status: 401 });
        }
        if (key === undefined) return response(404, { message: "not found", status: 404 });
        if (method === "DELETE") {
          fake.apiKeys.delete(sid);
          return response(204, undefined);
        }
        return response(200, { sid });
      }
      if (method === "GET" && path === `${accountPrefix}/IncomingPhoneNumbers.json`) {
        const wanted = parsed.searchParams.get("PhoneNumber");
        return response(200, {
          incoming_phone_numbers: fake.phoneNumbers.filter((number) => number.phone_number === wanted),
        });
      }
      const numberMatch = new RegExp(`^${accountPrefix}/IncomingPhoneNumbers/([^/]+)\\.json$`).exec(path);
      if (method === "POST" && numberMatch?.[1] !== undefined) {
        const number = fake.phoneNumbers.find((candidate) => candidate.sid === numberMatch[1]);
        if (number === undefined) return response(404, { message: "not found" });
        const form = new URLSearchParams(call.body ?? "");
        number.voice_url = form.get("VoiceUrl") ?? number.voice_url;
        number.voice_method = form.get("VoiceMethod") ?? number.voice_method;
        number.status_callback = form.get("StatusCallback") ?? number.status_callback;
        number.status_callback_method = form.get("StatusCallbackMethod") ?? number.status_callback_method;
        return response(200, number);
      }
    }

    if (parsed.hostname === "memory.twilio.com") {
      if (method === "POST" && path === "/v1/ControlPlane/Stores") {
        const body = jsonBody(call);
        const statusUrl = startOperation("https://memory.twilio.com", () => {
          counter += 1;
          const id = padded("mem_store_fake", counter, 30);
          fake.memoryStores.set(id, body);
          return { result: { id } };
        });
        return response(202, { statusUrl });
      }
      const storeMatch = /^\/v1\/ControlPlane\/Stores\/([^/]+)$/.exec(path);
      if (storeMatch?.[1] !== undefined) {
        const id = storeMatch[1];
        if (!fake.memoryStores.has(id)) return response(404, { detail: "not found" });
        if (method === "DELETE") {
          fake.memoryStores.delete(id);
          return response(204, undefined);
        }
        // "Update a Memory Store": only the fields sent change, and Twilio
        // answers 202 with a statusUrl. Read December 11, 2026 at
        // https://www.twilio.com/docs/api/memory/v1/store/patch-store.
        if (method === "PATCH") {
          const body = jsonBody(call);
          const displayName = body.displayName;
          if (Object.keys(body).length === 0 || (displayName !== undefined && (typeof displayName !== "string" || !/^[a-zA-Z0-9-]{1,64}$/.test(displayName)))) {
            return response(400, { detail: "Bad request: displayName", status: 400 });
          }
          const statusUrl = startOperation("https://memory.twilio.com", () => {
            fake.memoryStores.set(id, { ...fake.memoryStores.get(id), ...body });
            return { result: { id } };
          });
          return response(202, { message: "Memory Store update request accepted.", statusUrl });
        }
        return response(200, { id, ...fake.memoryStores.get(id) });
      }
    }

    if (parsed.hostname === "intelligence.twilio.com") {
      // Create Operator, with the checks its documentation names: a
      // displayName of 1 to 128 characters, a prompt, an outputFormat of
      // TEXT, JSON, or CLASSIFICATION, and for JSON an outputSchema whose
      // root is an object with properties.
      if (method === "POST" && path === "/v3/ControlPlane/Operators") {
        const body = jsonBody(call);
        const displayName = typeof body.displayName === "string" ? body.displayName : "";
        const schema = body.outputSchema as Record<string, unknown> | undefined;
        const valid =
          displayName.length >= 1 &&
          displayName.length <= 128 &&
          typeof body.prompt === "string" &&
          ["TEXT", "JSON", "CLASSIFICATION"].includes(String(body.outputFormat)) &&
          (body.outputFormat !== "JSON" || (schema?.type === "object" && typeof schema.properties === "object"));
        if (!valid) return response(400, { code: 20001, message: "Invalid operator", httpStatusCode: 400, userError: true });
        counter += 1;
        const id = `intelligence_operator_0${String(counter).padStart(25, "0")}`;
        fake.operators.set(id, body);
        return response(201, { id, version: 1, author: "SELF", ...body });
      }
      const operatorMatch = /^\/v3\/ControlPlane\/Operators\/([^/]+)$/.exec(path);
      if (operatorMatch?.[1] !== undefined) {
        const stored = fake.operators.get(operatorMatch[1]);
        if (stored === undefined) return response(404, { detail: "not found" });
        return response(200, { id: operatorMatch[1], version: 1, author: "SELF", ...stored });
      }
      if (method === "POST" && path === "/v3/ControlPlane/Configurations") {
        const rejectedUrl = webhookUrlsIn(jsonBody(call)).find((webhookUrl) => !isPublicHttpsUrl(webhookUrl));
        if (rejectedUrl !== undefined) {
          return response(400, {
            message: `Action url validation failed: url '${rejectedUrl}' must be a public HTTPS URI`,
            status: 400,
          });
        }
        counter += 1;
        const id = padded("intelligence_configuration_fake", counter, 40);
        fake.intelligenceConfigurations.set(id, jsonBody(call));
        return response(201, { id, ...jsonBody(call) });
      }
      const match = /^\/v3\/ControlPlane\/Configurations\/([^/]+)$/.exec(path);
      if (match?.[1] !== undefined) {
        const id = match[1];
        const stored = fake.intelligenceConfigurations.get(id);
        if (stored === undefined) return response(404, { detail: "not found" });
        if (method === "DELETE") {
          fake.intelligenceConfigurations.delete(id);
          return response(204, undefined);
        }
        if (method === "PUT") {
          fake.intelligenceConfigurations.set(id, jsonBody(call));
          return response(200, { id, ...jsonBody(call) });
        }
        return response(200, { id, accountId: FAKE_ACCOUNT_SID, version: 3, ...stored });
      }
    }

    if (parsed.hostname === "conversations.twilio.com") {
      if (path === "/v2/ControlPlane/Configurations") {
        if (method === "POST") {
          const body = jsonBody(call);
          const displayName = typeof body.displayName === "string" ? body.displayName : "";
          if (displayName.length > CONVERSATION_CONFIGURATION_DISPLAY_NAME_LIMIT) {
            return response(400, { message: DISPLAY_NAME_TOO_LONG_MESSAGE, status: 400 });
          }
          const statusUrl = startOperation("https://conversations.twilio.com", () => {
            counter += 1;
            const id = padded("conv_configuration_fake", counter, 40);
            fake.conversationConfigurations.set(id, body);
            return {};
          });
          return response(202, { statusUrl });
        }
        return response(200, {
          configurations: Array.from(fake.conversationConfigurations, ([id, body]) => ({ id, ...body })),
        });
      }
      const match = /^\/v2\/ControlPlane\/Configurations\/([^/]+)$/.exec(path);
      if (match?.[1] !== undefined) {
        const id = match[1];
        const stored = fake.conversationConfigurations.get(id);
        if (stored === undefined) return response(404, { detail: "not found" });
        if (method === "DELETE") {
          fake.conversationConfigurations.delete(id);
          return response(204, undefined);
        }
        if (method === "PUT") {
          fake.conversationConfigurations.set(id, jsonBody(call));
          return response(200, { id, ...jsonBody(call) });
        }
        return response(200, {
          id,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          version: 1,
          conversationsV1Bridge: false,
          ...stored,
        });
      }
    }

    if (parsed.hostname === "webhooks.twilio.com") return routeWebhooks(call, path);

    return response(500, { message: `The fake has no route for ${method} ${url}` });
  };

  // The Webhooks configuration API, as Twilio's pages under
  // /docs/usage/webhooks/ describe it: JSON bodies, ids of a prefix and 26
  // characters, the secret only in the create response, 409 when a resource
  // is still referenced, at most 50 of each, and 202 with an Operation for
  // every Rule write.
  const webhookOperations = new Map<string, { startedAt: number; applied: boolean; resourceId: string; apply: () => void }>();

  const startWebhookOperation = (resourceId: string, apply: () => void): string => {
    counter += 1;
    const id = webhooksId("webhooks_operation_", counter);
    webhookOperations.set(id, { startedAt: fake.clockMilliseconds, applied: false, resourceId, apply });
    return id;
  };

  /** The operation object a real account returned, December 10, 2026. */
  const operationObject = (id: string, status: string, resourceId: string | undefined) => ({
    id,
    status,
    statusUrl: `https://webhooks.twilio.com/v1/Webhooks/Operations/${id}`,
    resourceId,
    createdAt: "2026-12-10T00:54:58Z",
    completedAt: status === "COMPLETED" ? "2026-12-10T00:56:13Z" : null,
    error: status === "FAILED" ? { detail: "failed in the fake" } : null,
    retentionPeriod: "P7D",
  });

  const limitReached = (map: Map<string, unknown>): HttpResponse | null =>
    map.size >= 50 ? response(400, { code: WEBHOOKS_LIMIT_CODE, message: "Resource limit reached", status: 400 }) : null;

  const operationAnswer = (operationId: string, rule: Record<string, unknown> | null): HttpResponse => {
    const operation = operationObject(operationId, "RUNNING", webhookOperations.get(operationId)?.resourceId);
    const body = fake.ruleBodyShape === "rule-in-body" && rule !== null ? { operation, rule } : { operation };
    // Lowercase header names, as a real account sent them.
    return response(202, body, {
      "operation-id": operationId,
      location: `https://webhooks.twilio.com/v1/Webhooks/Operations/${operationId}`,
      ...(fake.webhookRetryAfter === null ? {} : { "retry-after": fake.webhookRetryAfter }),
    });
  };

  const isValidPrefix = (prefix: unknown): boolean =>
    typeof prefix === "string" && /^https?:\/\/[^/?#@]+\/([^?#]*)$/.test(prefix) && prefix.endsWith("/");

  const routeWebhooks = (call: RecordedCall, path: string): HttpResponse => {
    const { method } = call;
    if (path === "/v1/Webhooks/SharedKeys" && method === "POST") {
      const full = limitReached(fake.sharedKeys);
      if (full !== null) return full;
      counter += 1;
      const id = webhooksId("webhooks_sharedkey_", counter);
      const secret = `fake-shared-signing-secret-${String(counter).padStart(6, "0")}`;
      const friendlyName = String(jsonBody(call).friendlyName ?? "");
      fake.sharedKeys.set(id, { friendlyName, secret });
      return response(201, { id, friendlyName, secret, createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z" });
    }
    const keyMatch = /^\/v1\/Webhooks\/SharedKeys\/([^/]+)$/.exec(path);
    if (keyMatch?.[1] !== undefined) {
      const id = keyMatch[1];
      const key = fake.sharedKeys.get(id);
      if (key === undefined) return response(404, { message: "not found", status: 404 });
      if (method === "DELETE") {
        const referenced = [...fake.webhookSettings.values()].some(
          (setting) => (setting.signature as { sharedKeyId?: unknown } | undefined)?.sharedKeyId === id,
        );
        if (referenced) return response(409, { message: "A Setting still references this SharedKey", status: 409 });
        fake.sharedKeys.delete(id);
        return response(204, undefined);
      }
      return response(200, { id, friendlyName: key.friendlyName });
    }

    if (path === "/v1/Webhooks/Settings" && method === "POST") {
      const full = limitReached(fake.webhookSettings);
      if (full !== null) return full;
      const body = jsonBody(call);
      const signature = (body.signature ?? {}) as { type?: unknown; sharedKeyId?: unknown; algorithm?: unknown };
      const auth = (body.auth ?? null) as { source?: unknown } | null;
      if (auth === null || (auth.source !== "INLINE" && auth.source !== "REFERENCE")) {
        return response(400, { message: "auth is required", status: 400 });
      }
      if (signature.type === "SHARED_KEY") {
        if (typeof signature.sharedKeyId !== "string" || !fake.sharedKeys.has(signature.sharedKeyId)) {
          return response(400, { message: "sharedKeyId does not exist", status: 400 });
        }
        if (signature.algorithm !== "HMAC_SHA1" && signature.algorithm !== "HMAC_SHA256") {
          return response(400, { message: "algorithm must be HMAC_SHA1 or HMAC_SHA256", status: 400 });
        }
      }
      counter += 1;
      const id = webhooksId("webhooks_setting_", counter);
      fake.webhookSettings.set(id, body);
      return response(201, { id, type: "CUSTOMER", ...body });
    }
    const settingMatch = /^\/v1\/Webhooks\/Settings\/([^/]+)$/.exec(path);
    if (settingMatch?.[1] !== undefined) {
      const id = settingMatch[1];
      const setting = fake.webhookSettings.get(id);
      if (setting === undefined) return response(404, { message: "not found", status: 404 });
      if (method === "DELETE") {
        const referenced = [...fake.webhookRules.values()].some((rule) =>
          ((rule.settings ?? []) as { settingId?: unknown }[]).some((entry) => entry.settingId === id),
        );
        if (referenced) return response(409, { message: "A Rule still references this Setting", status: 409 });
        fake.webhookSettings.delete(id);
        return response(204, undefined);
      }
      return response(200, { id, type: "CUSTOMER", ...setting });
    }

    if (path === "/v1/Webhooks/Rules" && method === "POST") {
      const full = limitReached(fake.webhookRules);
      if (full !== null) return full;
      const body = jsonBody(call);
      const settings = (Array.isArray(body.settings) ? body.settings : []) as { settingId?: unknown; percentage?: unknown }[];
      if (body.matchType !== "PREFIX_MATCH" || !isValidPrefix(body.prefix)) {
        return response(400, { message: "prefix must be a full http or https URL ending with /", status: 400 });
      }
      if ([...fake.webhookRules.values()].some((rule) => rule.prefix === body.prefix)) {
        return response(409, { message: "A Rule with this prefix already exists", status: 409 });
      }
      const total = settings.reduce((sum, entry) => sum + (typeof entry.percentage === "number" ? entry.percentage : 0), 0);
      if (settings.length === 0 || total !== 100 || settings.some((entry) => typeof entry.settingId !== "string" || !fake.webhookSettings.has(entry.settingId))) {
        return response(400, { message: "settings must reference existing Settings and sum to 100", status: 400 });
      }
      counter += 1;
      const id = webhooksId("webhooks_rule_", counter);
      const rule = { id, ...body };
      const operationId = startWebhookOperation(id, () => fake.webhookRules.set(id, rule));
      return operationAnswer(operationId, rule);
    }
    const ruleMatch = /^\/v1\/Webhooks\/Rules\/([^/]+)$/.exec(path);
    if (ruleMatch?.[1] !== undefined) {
      const id = ruleMatch[1];
      const rule = fake.webhookRules.get(id);
      if (rule === undefined) return response(404, { message: "not found", status: 404 });
      if (method === "DELETE") return operationAnswer(startWebhookOperation(id, () => fake.webhookRules.delete(id)), null);
      if (method === "PATCH") {
        const body = jsonBody(call);
        if (body.matchType !== "PREFIX_MATCH" || !isValidPrefix(body.prefix)) {
          return response(400, { message: "prefix must be a full http or https URL ending with /", status: 400 });
        }
        const updated = { ...rule, ...body };
        return operationAnswer(startWebhookOperation(id, () => fake.webhookRules.set(id, updated)), updated);
      }
      return response(200, rule);
    }

    const operationMatch = /^\/v1\/Webhooks\/Operations\/([^/]+)$/.exec(path);
    if (operationMatch?.[1] !== undefined && method === "GET") {
      const operation = webhookOperations.get(operationMatch[1]);
      if (operation === undefined) return response(404, { message: "not found", status: 404 });
      if (fake.webhookOperationEnds !== "COMPLETED") return response(200, operationObject(operationMatch[1], fake.webhookOperationEnds, operation.resourceId));
      if (fake.clockMilliseconds - operation.startedAt < fake.webhookOperationMilliseconds) {
        return response(200, operationObject(operationMatch[1], "RUNNING", operation.resourceId));
      }
      if (!operation.applied) {
        operation.applied = true;
        operation.apply();
      }
      return response(200, operationObject(operationMatch[1], "COMPLETED", operation.resourceId));
    }

    return response(500, { message: `The fake has no route for ${method} ${call.url}` });
  };

  return fake;
};

/** A filled-in .env in a new temporary directory, built from the repo's .env.example. */
export const createTemporaryEnvironment = (overrides: Record<string, string> = {}): string => {
  const directory = mkdtempSync(join(tmpdir(), "twilio-setup-test-"));
  const path = join(directory, ".env");
  const example = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".env.example"),
    "utf8",
  );
  const filled: Record<string, string> = {
    TWILIO_ACCOUNT_SID: FAKE_ACCOUNT_SID,
    TWILIO_AUTH_TOKEN: FAKE_AUTH_TOKEN,
    TWILIO_PHONE_NUMBER_HARBOR_RIDGE: FAKE_PHONE_NUMBERS["harbor-ridge"] ?? "",
    TWILIO_PHONE_NUMBER_BLUE_HERON: FAKE_PHONE_NUMBERS["blue-heron"] ?? "",
    TWILIO_PHONE_NUMBER_QUILLFEN_MUTUAL: FAKE_PHONE_NUMBERS["quillfen-mutual"] ?? "",
    TWILIO_PHONE_NUMBER_CORROWIND: FAKE_PHONE_NUMBERS.corrowind ?? "",
    TWILIO_VOICE_PUBLIC_DOMAIN: FAKE_PUBLIC_DOMAIN,
    ...overrides,
  };
  const text = example
    .split("\n")
    .map((line) => {
      const key = /^([A-Z_][A-Z0-9_]*)=/.exec(line)?.[1];
      return key !== undefined && key in filled ? `${key}=${filled[key]}` : line;
    })
    .join("\n");
  writeFileSync(path, text, { mode: 0o600 });
  return path;
};

/** A short label for each call, such as "POST memory.twilio.com/v1/ControlPlane/Stores". */
export const describeCall = (call: RecordedCall): string => {
  const parsed = new URL(call.url);
  return `${call.method} ${parsed.hostname}${parsed.pathname}`;
};

export const isCreateCall = (call: RecordedCall): boolean =>
  call.method === "POST" &&
  /\/(Keys\.json|Stores|Configurations|SharedKeys|Settings|Rules)$/.test(new URL(call.url).pathname);
