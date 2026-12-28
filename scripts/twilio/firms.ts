// Firm slugs and the .env key names derived from them. Each firm gets its
// own Conversation Memory store, its own Conversation Configuration, and
// its own phone number. One Intelligence Configuration and one API key are
// shared by every firm.

/** The firms that get Twilio resources, in setup order. */
export const FIRM_SLUGS: readonly string[] = [
  "harbor-ridge",
  "blue-heron",
  "quillfen-mutual",
  "corrowind",
];

/** Twilio documents a limit of 15 Conversation Memory stores per account. */
export const MEMORY_STORE_LIMIT = 15;

export const ACCOUNT_SID_KEY = "TWILIO_ACCOUNT_SID";
export const AUTH_TOKEN_KEY = "TWILIO_AUTH_TOKEN";
export const PROJECT_NAME_KEY = "PROJECT_NAME";
export const API_KEY_SID_KEY = "TWILIO_API_KEY";
export const API_KEY_SECRET_KEY = "TWILIO_API_SECRET";
/** Written as `true` only when setup created the key. Destroy deletes only such a key. */
export const API_KEY_CREATED_BY_SETUP_KEY = "TWILIO_API_KEY_CREATED_BY_SETUP";
export const INTELLIGENCE_CONFIGURATION_KEY = "TWILIO_INTELLIGENCE_CONFIGURATION_ID";
export const PUBLIC_DOMAIN_KEY = "TWILIO_VOICE_PUBLIC_DOMAIN";
/**
 * Set to true to have setup create the Conversation Intelligence rule that
 * runs sentiment on every message. Off by default, for its cost.
 */
export const REALTIME_SENTIMENT_KEY = "TWILIO_INTELLIGENCE_REALTIME_SENTIMENT";

/** The shared key Twilio signs this app's webhooks with. The secret is never printed. */
export const SIGNING_KEY_ID_KEY = "TWILIO_WEBHOOK_SIGNING_KEY_ID";
export const SIGNING_SECRET_KEY = "TWILIO_WEBHOOK_SIGNING_SECRET";
/** The Setting that signs with the key, and the Rule that points this app's host at the Setting. */
export const SIGNING_SETTING_ID_KEY = "TWILIO_WEBHOOK_SIGNING_SETTING_ID";
export const SIGNING_RULE_ID_KEY = "TWILIO_WEBHOOK_SIGNING_RULE_ID";
/**
 * Which of the three setup created, as a comma-separated list of key,
 * setting, and rule. Destroy deletes only those.
 */
export const SIGNING_CREATED_BY_SETUP_KEY = "TWILIO_WEBHOOK_SIGNING_CREATED_BY_SETUP";
/**
 * Twilio's page lists HMAC_SHA256 as "Preferred for new integrations" and
 * HMAC_SHA1 as matching the legacy scheme. Setup uses SHA-256. The app
 * accepts either, whichever the request's header names.
 */
export const SIGNING_ALGORITHM = "HMAC_SHA256";

export const PHONE_NUMBER_KEY_PREFIX = "TWILIO_PHONE_NUMBER_";
export const MEMORY_STORE_KEY_PREFIX = "TWILIO_MEMORY_STORE_ID_";
export const CONVERSATION_CONFIGURATION_KEY_PREFIX = "TWILIO_CONVERSATION_CONFIGURATION_ID_";

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const isValidSlug = (slug: string): boolean => SLUG_PATTERN.test(slug);

/** `harbor-ridge` becomes `HARBOR_RIDGE`. */
export const slugToKeySuffix = (slug: string): string => slug.toUpperCase().replace(/-/g, "_");

export const phoneNumberKey = (slug: string): string =>
  `${PHONE_NUMBER_KEY_PREFIX}${slugToKeySuffix(slug)}`;

export const memoryStoreKey = (slug: string): string =>
  `${MEMORY_STORE_KEY_PREFIX}${slugToKeySuffix(slug)}`;

export const conversationConfigurationKey = (slug: string): string =>
  `${CONVERSATION_CONFIGURATION_KEY_PREFIX}${slugToKeySuffix(slug)}`;

/**
 * Twilio refuses a Conversation Configuration display name over 32
 * characters. Whether the other resources share that limit is unknown, so
 * every name these scripts create is held to it.
 */
export const RESOURCE_NAME_MAXIMUM_LENGTH = 32;

/**
 * Resource names are built from the project name and the firm slug only, so
 * a name in the Twilio Console says nothing about what the project does.
 * Names recorded in .env under an older scheme are left as they are.
 */
export const resourceNames = (projectName: string) => ({
  apiKey: `${projectName}-api-key`,
  signingKey: `${projectName}-signing-key`,
  signingSetting: `${projectName}-signing`,
  signingRule: `${projectName}-signing-rule`,
  intelligenceConfiguration: `${projectName}-intelligence`,
  memoryStore: (slug: string) => `${projectName}-${slug}-memory`,
  conversationConfiguration: (slug: string) => `${projectName}-${slug}-orch`,
});

/**
 * The longest project name that keeps every seeded firm's resource names
 * within RESOURCE_NAME_MAXIMUM_LENGTH. The longest name is the memory store
 * for quillfen-mutual: 9 + 1 + 15 + 7 = 32.
 */
export const PROJECT_NAME_MAXIMUM_LENGTH = 9;

/** Lowercase letters, digits, and single hyphens, up to PROJECT_NAME_MAXIMUM_LENGTH characters. */
export const PROJECT_NAME_PATTERN = new RegExp(
  `^[a-z0-9](?:[a-z0-9-]{0,${PROJECT_NAME_MAXIMUM_LENGTH - 2}}[a-z0-9])?$`,
);
