// Decides which credential each Twilio API request carries.
//
// Every request authenticates with the API key whenever .env has one. The
// auth token is sent in a request in two cases only:
//
//   1. Setup creates the API key, when .env has no key yet and has a token.
//   2. Destroy deletes an API key that setup created, when a token is
//      present. A key deleting itself is unconfirmed, so destroy doesn't
//      try it. Without a token the key is left in place and the person is
//      told to delete it in the Twilio Console.
//
// When a request made with the API key is rejected with HTTP 401 or 403 and
// a token is present, the scripts stop and explain how to opt in to a retry
// with the token (--allow-auth-token-fallback). They never retry silently.

import { type EnvironmentValues, valueOf } from "./env-file";
import {
  ACCOUNT_SID_KEY,
  API_KEY_CREATED_BY_SETUP_KEY,
  API_KEY_SECRET_KEY,
  API_KEY_SID_KEY,
  AUTH_TOKEN_KEY,
} from "./firms";
import type { ApiContext, Credentials, HttpFunction } from "./twilio-api";

export type CredentialMode = "brought-key" | "created-key" | "token-only";

export const ALLOW_AUTH_TOKEN_FALLBACK_FLAG = "--allow-auth-token-fallback";
export const ALLOW_AUTH_TOKEN_FALLBACK_MAKE_VARIABLE = "ALLOW_AUTH_TOKEN_FALLBACK=1";

export const hasApiKey = (values: EnvironmentValues): boolean =>
  valueOf(values, API_KEY_SID_KEY).length > 0 && valueOf(values, API_KEY_SECRET_KEY).length > 0;

export const hasAuthToken = (values: EnvironmentValues): boolean =>
  valueOf(values, AUTH_TOKEN_KEY).length > 0;

/** Only an explicit `true` counts. An absent or empty flag means the person brought the key. */
export const apiKeyCreatedBySetup = (values: EnvironmentValues): boolean =>
  valueOf(values, API_KEY_CREATED_BY_SETUP_KEY).toLowerCase() === "true";

export const credentialModeOf = (values: EnvironmentValues): CredentialMode => {
  if (!hasApiKey(values)) return "token-only";
  return apiKeyCreatedBySetup(values) ? "created-key" : "brought-key";
};

export const describeCredentialMode = (mode: CredentialMode): string => {
  switch (mode) {
    case "brought-key":
      return "API key from .env";
    case "created-key":
      return "API key created by setup";
    case "token-only":
      return "auth token only until the key exists";
  }
};

export type CredentialName = "API key" | "auth token";

/**
 * Checks the account values every script needs: the Account SID, and either
 * a complete API key or the auth token. Every problem is returned at once.
 */
export const checkCredentialValues = (values: EnvironmentValues): string[] => {
  const problems: string[] = [];
  const keySid = valueOf(values, API_KEY_SID_KEY);
  const keySecret = valueOf(values, API_KEY_SECRET_KEY);
  if (keySid.length > 0 && keySecret.length === 0) {
    problems.push(
      `${API_KEY_SID_KEY} is set but ${API_KEY_SECRET_KEY} is empty. Set both, or clear both and set ${AUTH_TOKEN_KEY} so setup can create a key.`,
    );
  } else if (keySid.length === 0 && keySecret.length > 0) {
    problems.push(
      `${API_KEY_SECRET_KEY} is set but ${API_KEY_SID_KEY} is empty. Set both, or clear both and set ${AUTH_TOKEN_KEY} so setup can create a key.`,
    );
  } else if (keySid.length === 0 && !hasAuthToken(values)) {
    problems.push(
      `No credential is set. Set ${API_KEY_SID_KEY} and ${API_KEY_SECRET_KEY} from an API key you created in the Twilio Console, or set ${AUTH_TOKEN_KEY} so setup can create a key.`,
    );
  }
  return problems;
};

export const accountSidOf = (values: EnvironmentValues): string => valueOf(values, ACCOUNT_SID_KEY);

export const authTokenCredentials = (values: EnvironmentValues): Credentials => ({
  username: valueOf(values, ACCOUNT_SID_KEY),
  password: valueOf(values, AUTH_TOKEN_KEY),
});

export const apiKeyCredentials = (values: EnvironmentValues): Credentials => ({
  username: valueOf(values, API_KEY_SID_KEY),
  password: valueOf(values, API_KEY_SECRET_KEY),
});

export type FallbackSettings = {
  allowed: boolean;
  /** Prints one line naming the call. It must never print a credential. */
  announce: (callName: string, status: number) => void;
};

/**
 * The context for every request that should use the API key. When a token
 * is present, a 401 or 403 is handled by the fallback rules above.
 */
export const apiKeyContext = (
  http: HttpFunction,
  values: EnvironmentValues,
  fallback: FallbackSettings,
): ApiContext => ({
  http,
  credentials: apiKeyCredentials(values),
  ...(hasAuthToken(values)
    ? {
        authTokenFallback: {
          credentials: authTokenCredentials(values),
          allowed: fallback.allowed,
          announce: fallback.announce,
        },
      }
    : {}),
});

/** The context for the two requests that use the auth token on purpose. */
export const authTokenContext = (http: HttpFunction, values: EnvironmentValues): ApiContext => ({
  http,
  credentials: authTokenCredentials(values),
});

export const fallbackAnnouncement = (callName: string, status: number): string =>
  `${callName} was rejected with HTTP ${status} when it used the API key. Retrying this call with the auth token because ${ALLOW_AUTH_TOKEN_FALLBACK_FLAG} is set.`;

export const fallbackRefusal = (status: number): string =>
  `rejected with HTTP ${status} when it used the API key. The scripts do not retry with the auth token on their own. ` +
  `To let this call use the auth token, run again with ${ALLOW_AUTH_TOKEN_FALLBACK_FLAG} (through make, add ${ALLOW_AUTH_TOKEN_FALLBACK_MAKE_VARIABLE}).`;
