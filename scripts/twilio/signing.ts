// The webhook signing key: which parts .env records, which of them setup
// created, and the checks run before any request. Setup, status, and
// destroy share these rules.
//
// Two credentials go in opposite directions. The API key proves who we
// are when these scripts and the app call Twilio. The signing key proves
// to the app that a webhook came from Twilio. Setup creates three things
// for the second one: a SharedKey (the secret), a Setting that signs with
// it, and a Rule that points every webhook URL under https://<host>/ at
// the Setting.

import { type EnvironmentValues, valueOf } from "./env-file";
import {
  SIGNING_CREATED_BY_SETUP_KEY,
  SIGNING_KEY_ID_KEY,
  SIGNING_RULE_ID_KEY,
  SIGNING_SECRET_KEY,
  SIGNING_SETTING_ID_KEY,
} from "./firms";

export const SKIP_SIGNING_KEY_FLAG = "--skip-signing-key";
export const SKIP_SIGNING_KEY_MAKE_VARIABLE = "SKIP_SIGNING_KEY=1";

export type SigningPart = "key" | "setting" | "rule";

const SIGNING_PARTS: readonly SigningPart[] = ["key", "setting", "rule"];

/** The parts setup created, read from TWILIO_WEBHOOK_SIGNING_CREATED_BY_SETUP. Unknown words are ignored. */
export const signingPartsCreatedBySetup = (values: EnvironmentValues): Set<SigningPart> =>
  new Set(
    valueOf(values, SIGNING_CREATED_BY_SETUP_KEY)
      .split(",")
      .map((part) => part.trim().toLowerCase())
      .filter((part): part is SigningPart => (SIGNING_PARTS as readonly string[]).includes(part)),
  );

/** The flag's value with the parts in a fixed order. */
export const signingPartsValue = (parts: ReadonlySet<SigningPart>): string =>
  SIGNING_PARTS.filter((part) => parts.has(part)).join(",");

export const withSigningPart = (values: EnvironmentValues, part: SigningPart): string =>
  signingPartsValue(new Set([...signingPartsCreatedBySetup(values), part]));

export const hasSigningKey = (values: EnvironmentValues): boolean =>
  valueOf(values, SIGNING_KEY_ID_KEY).length > 0 && valueOf(values, SIGNING_SECRET_KEY).length > 0;

/**
 * Half a signing key can't be completed: Twilio returns the secret only
 * when the key is created. Both cases stop the run before any request.
 */
export const checkSigningValues = (values: EnvironmentValues): string[] => {
  const keyId = valueOf(values, SIGNING_KEY_ID_KEY);
  const secret = valueOf(values, SIGNING_SECRET_KEY);
  if (keyId.length > 0 && secret.length === 0) {
    return [
      `${SIGNING_KEY_ID_KEY} is set but ${SIGNING_SECRET_KEY} is empty. Twilio returns a signing key's secret only when the key is created, so it cannot be read back. ` +
        `Delete that key in Twilio (make destroy-twilio YES=1 deletes it if setup created it), clear ${SIGNING_KEY_ID_KEY}, ${SIGNING_SETTING_ID_KEY}, and ${SIGNING_RULE_ID_KEY}, then run setup again.`,
    ];
  }
  if (keyId.length === 0 && secret.length > 0) {
    return [`${SIGNING_SECRET_KEY} is set but ${SIGNING_KEY_ID_KEY} is empty. Set both, or clear both so setup creates a new key.`];
  }
  if (keyId.length === 0 && valueOf(values, SIGNING_SETTING_ID_KEY).length > 0) {
    return [`${SIGNING_SETTING_ID_KEY} is set but no signing key is recorded. Clear ${SIGNING_SETTING_ID_KEY} and ${SIGNING_RULE_ID_KEY} so setup creates all three again.`];
  }
  return [];
};

/** Printed when --skip-signing-key is set. */
export const SKIP_SIGNING_KEY_NOTE =
  `Skipping the webhook signing key (${SKIP_SIGNING_KEY_FLAG}). Twilio signs webhooks with the account auth token, ` +
  "so the app needs TWILIO_AUTH_TOKEN to check them.";
