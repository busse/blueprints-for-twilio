// Pre-flight checks. Each check returns every problem it finds, so a
// person sees all missing values at once instead of one per run. The
// credential rules live in credentials.ts.

import { type EnvironmentValues, valueOf } from "./env-file";
import {
  ACCOUNT_SID_KEY,
  API_KEY_SECRET_KEY,
  API_KEY_SID_KEY,
  AUTH_TOKEN_KEY,
  PROJECT_NAME_KEY,
  PROJECT_NAME_MAXIMUM_LENGTH,
  PROJECT_NAME_PATTERN,
  PUBLIC_DOMAIN_KEY,
  RESOURCE_NAME_MAXIMUM_LENGTH,
  SIGNING_SECRET_KEY,
  conversationConfigurationKey,
  phoneNumberKey,
} from "./firms";
import { checkCredentialValues } from "./credentials";

const ACCOUNT_SID_PATTERN = /^AC[0-9a-fA-F]{32}$/;
const PHONE_NUMBER_PATTERN = /^\+[1-9][0-9]{6,14}$/;
const DOMAIN_PATTERN = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/;
const IPV4_PATTERN = /^[0-9]{1,3}(?:\.[0-9]{1,3}){3}$/;

/** Domains set aside for documentation and testing. They never resolve to a public host. */
const RESERVED_DOMAINS: readonly string[] = ["example.com", "example.org", "example.net"];
const RESERVED_TOP_LEVEL_DOMAINS: readonly string[] = ["example", "test", "invalid", "localhost"];

const SECTION_ONE = "Set it in section 1 of .env.";

export const checkAccountValues = (values: EnvironmentValues): string[] => {
  const problems: string[] = [];
  const accountSid = valueOf(values, ACCOUNT_SID_KEY);
  if (accountSid.length === 0) problems.push(`${ACCOUNT_SID_KEY} is empty. ${SECTION_ONE}`);
  else if (!ACCOUNT_SID_PATTERN.test(accountSid)) {
    problems.push(`${ACCOUNT_SID_KEY} should be AC followed by 32 hexadecimal characters.`);
  }
  return [...problems, ...checkCredentialValues(values)];
};

export const checkProjectName = (values: EnvironmentValues): string[] => {
  const projectName = valueOf(values, PROJECT_NAME_KEY);
  if (projectName.length === 0) return [`${PROJECT_NAME_KEY} is empty. ${SECTION_ONE}`];
  if (!PROJECT_NAME_PATTERN.test(projectName)) {
    return [
      `${PROJECT_NAME_KEY} should be 1 to ${PROJECT_NAME_MAXIMUM_LENGTH} lowercase letters, digits, or hyphens, starting and ending with a letter or digit.`,
    ];
  }
  return [];
};

/** A resource name that a run would send to Twilio. */
export type NewResourceName = { resourceType: string; name: string };

/**
 * Checks every name a run would create against Twilio's display name limit,
 * so an over-long name stops the run before its first request. Resources
 * already recorded in .env are not passed in, whatever their names are.
 */
export const checkResourceNameLengths = (newNames: readonly NewResourceName[]): string[] =>
  newNames
    .filter(({ name }) => name.length > RESOURCE_NAME_MAXIMUM_LENGTH)
    .map(
      ({ resourceType, name }) =>
        `The ${resourceType} name ${name} is ${name.length} characters. Twilio allows ${RESOURCE_NAME_MAXIMUM_LENGTH}. ` +
        `Shorten ${PROJECT_NAME_KEY} to ${PROJECT_NAME_MAXIMUM_LENGTH} characters or fewer, then run setup again.`,
    );

/**
 * Phone numbers are optional. An empty value means the firm has no number
 * yet. A value that is set must be in E.164 format.
 */
export const checkPhoneNumbers = (values: EnvironmentValues, firms: readonly string[]): string[] =>
  firms.flatMap((slug) => {
    const key = phoneNumberKey(slug);
    const phoneNumber = valueOf(values, key);
    if (phoneNumber.length === 0 || PHONE_NUMBER_PATTERN.test(phoneNumber)) return [];
    return [
      `${key} should be in E.164 format, such as +15555550100, or empty if the firm has no number yet.`,
    ];
  });

/** The firms whose phone number key is empty. */
export const firmsWithoutPhoneNumber = (
  values: EnvironmentValues,
  firms: readonly string[],
): string[] => firms.filter((slug) => valueOf(values, phoneNumberKey(slug)).length === 0);

/** A half-set key is reported by checkCredentialValues, so only a fully empty key is reported here. */
export const checkWebhookValues = (values: EnvironmentValues, firms: readonly string[]): string[] => [
  ...(valueOf(values, API_KEY_SID_KEY).length === 0 && valueOf(values, API_KEY_SECRET_KEY).length === 0
    ? [API_KEY_SID_KEY, API_KEY_SECRET_KEY].map(
        (key) => `${key} is empty. Run make setup-twilio first, or set an API key you created in the Twilio Console.`,
      )
    : []),
  ...firms
    .map(conversationConfigurationKey)
    .filter((key) => valueOf(values, key).length === 0)
    .map((key) => `${key} is empty. Run make setup-twilio first.`),
];

export const PUBLIC_HOST_HINT =
  "To get one, start a tunnel to the local server, such as ngrok or Cloudflare Tunnel, and use its host name, or use the host where the app is deployed.";

export const MISSING_DOMAIN_PROBLEM =
  "No public host name is set for the webhook URLs. Twilio rejects webhook URLs that are not public HTTPS addresses, " +
  `so setup needs one before it sends any request. Pass --domain <host> (through make, add DOMAIN=<host>), or set ${PUBLIC_DOMAIN_KEY} in .env. ` +
  PUBLIC_HOST_HINT;

const isReservedDomain = (host: string): boolean =>
  RESERVED_DOMAINS.some((reserved) => host === reserved || host.endsWith(`.${reserved}`)) ||
  RESERVED_TOP_LEVEL_DOMAINS.some((topLevel) => host === topLevel || host.endsWith(`.${topLevel}`));

/**
 * Checks that a domain can go in a webhook URL Twilio accepts: a bare host
 * name with no scheme, port, or path that is not this machine, not an IP
 * address, and not a reserved example or test name.
 */
export const checkPublicDomain = (domain: string): string[] => {
  const host = domain.trim().toLowerCase();
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(host) || host.includes("/")) {
    return [`The domain "${domain}" should be a host name only, with no https:// and no path.`];
  }
  if (host.includes("[") || host.split(":").length > 2 || IPV4_PATTERN.test(host.split(":")[0] ?? "")) {
    return [`The domain "${domain}" is an IP address. Twilio needs a public host name in webhook URLs. ${PUBLIC_HOST_HINT}`];
  }
  if (host.includes(":")) {
    return [`The domain "${domain}" should be a host name only, with no port.`];
  }
  if (host === "localhost" || host.endsWith(".localhost")) {
    return [`The domain "${domain}" points at this machine, which Twilio cannot reach. ${PUBLIC_HOST_HINT}`];
  }
  if (isReservedDomain(host)) {
    return [
      `The domain "${domain}" is a reserved example or test name that does not resolve to a public host, so Twilio rejects webhook URLs that use it. ${PUBLIC_HOST_HINT}`,
    ];
  }
  return DOMAIN_PATTERN.test(host) ? [] : [`"${domain}" is not a valid host name. ${PUBLIC_HOST_HINT}`];
};

/**
 * The host setup puts in webhook URLs: --domain when it is given, and
 * otherwise the host .env records. Empty when neither is set.
 */
export const setupDomainOf = (values: EnvironmentValues, domainOption: string | null): string =>
  (domainOption ?? valueOf(values, PUBLIC_DOMAIN_KEY)).trim().toLowerCase();

/** Setup always needs a public host, because Twilio checks the webhook URLs it sends. */
export const checkSetupDomain = (domain: string): string[] =>
  domain.length === 0 ? [MISSING_DOMAIN_PROBLEM] : checkPublicDomain(domain);

/**
 * Every value that must be masked in output. The key SID isn't a secret on
 * its own, but output never prints it, and masking it is a second guard.
 */
export const secretValues = (values: EnvironmentValues): string[] =>
  [
    valueOf(values, AUTH_TOKEN_KEY),
    valueOf(values, API_KEY_SECRET_KEY),
    valueOf(values, API_KEY_SID_KEY),
    valueOf(values, SIGNING_SECRET_KEY),
  ].filter((value) => value.length > 0);
