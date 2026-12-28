// The variable names the scripts read and write, and the checks that run
// before any request leaves the machine. The names match .env.example.
import type { EnvironmentValues } from "./environment-file";

/** Section 1 of .env. The developer fills these in before setup. */
export const ACCOUNT_VARIABLES = {
  accountSid: "TWILIO_ACCOUNT_SID",
  authToken: "TWILIO_AUTH_TOKEN",
  phoneNumber: "TWILIO_PHONE_NUMBER",
  projectName: "PROJECT_NAME",
} as const;

/** Section 2 of .env. make setup-twilio writes these. */
export const RESOURCE_VARIABLES = {
  apiKey: "TWILIO_API_KEY",
  apiSecret: "TWILIO_API_SECRET",
  memoryStore: "MEMORY_STORE_ID",
  intelligenceConfiguration: "CONVERSATION_INTELLIGENCE_CONFIGURATION_ID",
  orchestratorConfiguration: "TWILIO_CONVERSATION_CONFIGURATION_ID",
} as const;

/**
 * Section 2 of .env, the webhook signing key. make setup-twilio writes these
 * unless it runs with SKIP_SIGNING_KEY=1. The blueprint's server checks
 * webhook signatures with the key id and the secret.
 */
export const SIGNING_VARIABLES = {
  keyId: "TWILIO_WEBHOOK_SIGNING_KEY_ID",
  secret: "TWILIO_WEBHOOK_SIGNING_SECRET",
  settingId: "TWILIO_WEBHOOK_SIGNING_SETTING_ID",
  ruleId: "TWILIO_WEBHOOK_SIGNING_RULE_ID",
} as const;

/** Section 3 of .env. make setup-twilio DOMAIN=<host> and the run targets write this. */
export const PUBLIC_DOMAIN_VARIABLE = "TWILIO_VOICE_PUBLIC_DOMAIN";

/**
 * Section 4 of .env. Set to true to have setup create the Conversation
 * Intelligence rules that run on every message. Off by default, for cost.
 */
export const REALTIME_INTELLIGENCE_VARIABLE = "TWILIO_INTELLIGENCE_REALTIME_SENTIMENT";

/** Only true, 1, or yes turns the real-time rules on. */
export const realtimeIntelligenceRequested = (environment: EnvironmentValues): boolean =>
  ["true", "1", "yes"].includes((environment[REALTIME_INTELLIGENCE_VARIABLE] ?? "").trim().toLowerCase());

/** Variables whose values are never printed. */
export const SECRET_VARIABLES: readonly string[] = [ACCOUNT_VARIABLES.authToken, RESOURCE_VARIABLES.apiSecret, SIGNING_VARIABLES.secret];

export const secretValues = (environment: EnvironmentValues): string[] =>
  SECRET_VARIABLES.map((name) => environment[name] ?? "").filter((value) => value !== "");

export type AccountSettings = {
  accountSid: string;
  authToken: string;
  phoneNumber: string;
  projectName: string;
};

/**
 * Twilio refuses a Conversation Orchestrator configuration display name over
 * 32 characters. Whether the other resources share that limit is unknown, so
 * every name setup creates is held to it.
 */
export const RESOURCE_NAME_MAXIMUM_LENGTH = 32;

/** The names setup gives the resources it creates. */
export const resourceNamesFor = (projectName: string) => ({
  apiKey: `${projectName}-api-key`,
  signingKey: `${projectName}-signing-key`,
  signingSetting: `${projectName}-signing`,
  signingRule: `${projectName}-signing-rule`,
  memoryStore: `${projectName}-memory`,
  intelligenceConfiguration: `${projectName}-intelligence`,
  orchestratorConfiguration: `${projectName}-orch`,
});

/**
 * The longest PROJECT_NAME that keeps every resource name within
 * RESOURCE_NAME_MAXIMUM_LENGTH. The longest suffixes are -intelligence and
 * -signing-rule, at 13 characters, so 19 + 13 = 32.
 */
export const PROJECT_NAME_MAXIMUM_LENGTH = 19;

/** A resource name that a run would send to Twilio. */
export type NewResourceName = { resourceType: string; name: string };

/**
 * Checks every name a run would create against Twilio's display name limit,
 * so an over-long name stops the run before its first request. Resources
 * already saved in .env are not passed in, whatever their names are.
 */
export const resourceNameProblems = (newNames: readonly NewResourceName[]): string[] =>
  newNames
    .filter(({ name }) => name.length > RESOURCE_NAME_MAXIMUM_LENGTH)
    .map(
      ({ resourceType, name }) =>
        `The ${resourceType} name ${name} is ${name.length} characters. Twilio allows ${RESOURCE_NAME_MAXIMUM_LENGTH}. ` +
        `Shorten ${ACCOUNT_VARIABLES.projectName} to ${PROJECT_NAME_MAXIMUM_LENGTH} characters or fewer, then run the target again.`,
    );

type Check = { variable: string; pattern: RegExp; description: string };

const ACCOUNT_CHECKS: readonly Check[] = [
  { variable: ACCOUNT_VARIABLES.accountSid, pattern: /^AC[0-9a-f]{32}$/, description: "AC followed by 32 hex characters" },
  { variable: ACCOUNT_VARIABLES.authToken, pattern: /^\S{16,}$/, description: "the auth token from the Twilio Console" },
  { variable: ACCOUNT_VARIABLES.phoneNumber, pattern: /^\+[1-9][0-9]{6,14}$/, description: "a phone number in E.164 format, such as +15555550100" },
  {
    variable: ACCOUNT_VARIABLES.projectName,
    pattern: new RegExp(`^[A-Za-z0-9-]{1,${PROJECT_NAME_MAXIMUM_LENGTH}}$`),
    description: `letters, numbers, and hyphens, up to ${PROJECT_NAME_MAXIMUM_LENGTH} characters`,
  },
];

export type ValidationResult =
  | { ok: true; settings: AccountSettings }
  | { ok: false; problems: string[] };

/** Checks section 1 of .env. Messages name the variable and never its value. */
export const validateAccountSettings = (environment: EnvironmentValues): ValidationResult => {
  const problems = ACCOUNT_CHECKS.flatMap(({ variable, pattern, description }) => {
    const value = environment[variable] ?? "";
    if (value === "") return [`${variable} is empty in .env. Fill in section 1 of .env.`];
    if (!pattern.test(value)) return [`${variable} in .env does not look right. Expected ${description}.`];
    return [];
  });
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    settings: {
      accountSid: environment[ACCOUNT_VARIABLES.accountSid] ?? "",
      authToken: environment[ACCOUNT_VARIABLES.authToken] ?? "",
      phoneNumber: environment[ACCOUNT_VARIABLES.phoneNumber] ?? "",
      projectName: environment[ACCOUNT_VARIABLES.projectName] ?? "",
    },
  };
};

/** True when none of the Twilio credentials in section 1 are filled in. */
export const accountSettingsAreBlank = (environment: EnvironmentValues): boolean =>
  [ACCOUNT_VARIABLES.accountSid, ACCOUNT_VARIABLES.authToken, ACCOUNT_VARIABLES.phoneNumber].every(
    (variable) => (environment[variable] ?? "") === "",
  );

const HOST_NAME_PATTERN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const IPV4_PATTERN = /^[0-9]{1,3}(\.[0-9]{1,3}){3}$/;

/** Names set aside for documentation and testing. They never resolve to a public host. */
const RESERVED_DOMAINS: readonly string[] = ["example.com", "example.org", "example.net"];
const RESERVED_TOP_LEVEL_DOMAINS: readonly string[] = ["example", "test", "invalid", "localhost"];

export const PUBLIC_HOST_HINT =
  "To get one, run ngrok http 3000 and use the host name on its Forwarding line, or use the host where the blueprint is deployed.";

export const MISSING_DOMAIN_MESSAGE =
  "No public host name is set for the webhook URLs. Twilio rejects webhook URLs that are not public HTTPS addresses, " +
  `so setup needs one before it sends any request. Run make setup-twilio DOMAIN=<host>, or set ${PUBLIC_DOMAIN_VARIABLE} in .env. ` +
  PUBLIC_HOST_HINT;

const isReserved = (host: string): boolean =>
  RESERVED_DOMAINS.some((reserved) => host === reserved || host.endsWith(`.${reserved}`)) ||
  RESERVED_TOP_LEVEL_DOMAINS.some((topLevel) => host === topLevel || host.endsWith(`.${topLevel}`));

/**
 * Why a domain can't go in a webhook URL that Twilio accepts, or null when
 * it can. It must be a bare host name with no scheme, port, or path, and
 * not this machine, an IP address, or a reserved example or test name.
 */
export const publicDomainProblem = (domain: string): string | null => {
  const host = domain.trim().toLowerCase();
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(host) || host.includes("/")) {
    return `The domain "${domain}" must be a host name only, with no https:// and no path.`;
  }
  if (host.includes("[") || host.split(":").length > 2 || IPV4_PATTERN.test(host.split(":")[0] ?? "")) {
    return `The domain "${domain}" is an IP address. Twilio needs a public host name in webhook URLs. ${PUBLIC_HOST_HINT}`;
  }
  if (host.includes(":")) return `The domain "${domain}" must be a host name only, with no port.`;
  if (host === "localhost" || host.endsWith(".localhost")) {
    return `The domain "${domain}" points at this machine, which Twilio cannot reach. ${PUBLIC_HOST_HINT}`;
  }
  if (isReserved(host)) {
    return `The domain "${domain}" is a reserved example or test name that does not resolve to a public host, so Twilio rejects webhook URLs that use it. ${PUBLIC_HOST_HINT}`;
  }
  return HOST_NAME_PATTERN.test(host) ? null : `"${domain}" is not a valid host name. ${PUBLIC_HOST_HINT}`;
};

/** The scripts refuse to run when CI is set, so a pipeline never touches a Twilio account. */
export const runningInContinuousIntegration = (processEnvironment: Readonly<Record<string, string | undefined>>): boolean =>
  (processEnvironment["CI"] ?? "") !== "" && processEnvironment["CI"] !== "false";
