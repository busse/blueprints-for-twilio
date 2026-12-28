// What a deploy of the hosted demo needs, and what it hands Wrangler. Pure
// functions only, so the unit tests in test/deploy/ cover every rule. The
// deploy workflow (.github/workflows/deploy.yml) runs deploy.ts, which
// calls these, and docs/deploying.md lists the same names.
//
// Nothing here prints a value. Checks name what's missing or malformed by
// its variable name only.

import { buildScenario, seedPassword } from "../../src/seed/scenario";
import { NUMERIC_LIMITS } from "../../src/channels/voice/demo-line";

type Environment = Readonly<Record<string, string | undefined>>;

/** Repository secrets the workflow reads. Every one is required. */
export const REQUIRED_SECRETS = [
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "SUPABASE_DB_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "PASSKEY_VERIFIER_KEY",
  "TWILIO_API_SECRET",
  "TWILIO_WEBHOOK_SIGNING_SECRET",
] as const;

/** Repository variables the workflow reads. Every one is required. */
export const REQUIRED_VARIABLES = [
  "DEMO_HOSTNAME",
  "DEMO_FIRM",
  "DEMO_PHONE_NUMBER",
  "DEMO_CONVERSATION_CONFIGURATION_ID",
  "SUPABASE_URL",
  "SUPABASE_ANON_KEY",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_API_KEY",
  "TWILIO_WEBHOOK_SIGNING_KEY_ID",
] as const;

/**
 * Optional repository variables, passed to the Worker only when set. An
 * unset limit takes its default in code (src/channels/voice/demo-line.ts).
 */
export const OPTIONAL_VARIABLES = [
  "AGENT_MODEL",
  "DEMO_LINE_CLOSED",
  "TWILIO_REQUIRE_SHARED_KEY_SIGNATURE",
  ...NUMERIC_LIMITS.map((limit) => limit.variable),
] as const;

/** Needed only with AGENT_MODEL=anthropic. */
export const MODEL_SECRET = "ANTHROPIC_API_KEY";

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const E164 = /^\+[1-9]\d{6,14}$/;
const ACCOUNT_SID = /^AC[0-9a-f]{32}$/;
const API_KEY_SID = /^SK[0-9a-f]{32}$/;

const value = (environment: Environment, name: string): string => (environment[name] ?? "").trim();

/** HARBOR_RIDGE for harbor-ridge, the suffix the Worker's per-firm names use. */
export const keySuffixOf = (slug: string): string => slug.toUpperCase().replace(/-/g, "_");

/**
 * The seed firm a slug names, with its agent account's email and the
 * password the published rule would give it, or null. The deploy never
 * uses that password. It's here so the deploy can refuse it.
 */
export const demoFirmOf = (slug: string) => {
  const firm = buildScenario().firms.find((candidate) => candidate.slug === slug);
  const agent = firm?.users.find((user) => user.role === "agent" && user.active);
  return firm && agent
    ? { slug: firm.slug, name: firm.name, agentEmail: agent.email, publishedAgentPassword: seedPassword(firm.slug, agent.key) }
    : null;
};

/** The shortest agent password a deploy accepts. randomAgentPassword makes 43 characters. */
export const MINIMUM_AGENT_PASSWORD_LENGTH = 32;

export type DeployCheck = { missing: string[]; problems: string[] };

/** Every missing or malformed value, by name. A deploy runs only when both lists are empty. */
export const checkDeployEnvironment = (environment: Environment): DeployCheck => {
  const missing: string[] = [...REQUIRED_SECRETS, ...REQUIRED_VARIABLES].filter((name) => value(environment, name) === "");
  const model = value(environment, "AGENT_MODEL") || "scripted";
  if (model === "anthropic" && value(environment, MODEL_SECRET) === "") missing.push(MODEL_SECRET);
  const problems: string[] = [];
  const has = (name: string) => value(environment, name) !== "";
  if (has("DEMO_HOSTNAME") && !HOSTNAME.test(value(environment, "DEMO_HOSTNAME"))) problems.push("DEMO_HOSTNAME is not a lowercase host name");
  if (has("DEMO_FIRM") && demoFirmOf(value(environment, "DEMO_FIRM")) === null) problems.push("DEMO_FIRM is not a seeded firm's slug");
  if (has("DEMO_PHONE_NUMBER") && !E164.test(value(environment, "DEMO_PHONE_NUMBER"))) problems.push("DEMO_PHONE_NUMBER is not in E.164 format");
  if (has("SUPABASE_URL") && !value(environment, "SUPABASE_URL").startsWith("https://")) problems.push("SUPABASE_URL is not an https URL");
  if (has("TWILIO_ACCOUNT_SID") && !ACCOUNT_SID.test(value(environment, "TWILIO_ACCOUNT_SID"))) problems.push("TWILIO_ACCOUNT_SID is not an account SID");
  if (has("TWILIO_API_KEY") && !API_KEY_SID.test(value(environment, "TWILIO_API_KEY"))) problems.push("TWILIO_API_KEY is not an API key SID");
  if (model !== "scripted" && model !== "anthropic") problems.push("AGENT_MODEL is neither scripted nor anthropic");
  for (const limit of NUMERIC_LIMITS) {
    if (has(limit.variable) && !/^\d+$/.test(value(environment, limit.variable))) problems.push(`${limit.variable} is not a whole number`);
  }
  return { missing, problems };
};

/** The Worker's plain variables for the hosted demo. None is a secret. */
export const workerVariables = (environment: Environment): Record<string, string> => {
  const firm = demoFirmOf(value(environment, "DEMO_FIRM"));
  if (!firm) throw new Error("DEMO_FIRM is not a seeded firm's slug");
  const suffix = keySuffixOf(firm.slug);
  const host = value(environment, "DEMO_HOSTNAME");
  const variables: Record<string, string> = {
    SUPABASE_URL: value(environment, "SUPABASE_URL"),
    SUPABASE_ANON_KEY: value(environment, "SUPABASE_ANON_KEY"),
    APP_BUILD_ID: (value(environment, "GITHUB_SHA") || "deploy").slice(0, 12),
    APP_ORIGIN: `https://${host}`,
    TAC_ANALYTICS_DISABLED: "true",
    AGENT_MODEL: value(environment, "AGENT_MODEL") || "scripted",
    // The hosted Worker is always the public demo line. Turning the
    // limits off takes a code change, never a variable.
    DEMO_LINE: "true",
    TWILIO_ACCOUNT_SID: value(environment, "TWILIO_ACCOUNT_SID"),
    TWILIO_API_KEY: value(environment, "TWILIO_API_KEY"),
    TWILIO_WEBHOOK_SIGNING_KEY_ID: value(environment, "TWILIO_WEBHOOK_SIGNING_KEY_ID"),
    TWILIO_VOICE_PUBLIC_DOMAIN: host,
    [`TWILIO_PHONE_NUMBER_${suffix}`]: value(environment, "DEMO_PHONE_NUMBER"),
    [`TWILIO_CONVERSATION_CONFIGURATION_ID_${suffix}`]: value(environment, "DEMO_CONVERSATION_CONFIGURATION_ID"),
    [`AGENT_ACCOUNT_EMAIL_${suffix}`]: firm.agentEmail,
  };
  for (const name of OPTIONAL_VARIABLES) {
    if (name === "AGENT_MODEL") continue;
    if (value(environment, name) !== "") variables[name] = value(environment, name);
  }
  return variables;
};

/**
 * The Worker's secrets, for `wrangler deploy --secrets-file`. The agent
 * account's password is the random one this deploy generated
 * (deploy.ts), which the hosted seed then sets on the account. A password
 * that's short or follows the published rule is refused.
 */
export const workerSecrets = (environment: Environment, agentPassword: string): Record<string, string> => {
  const firm = demoFirmOf(value(environment, "DEMO_FIRM"));
  if (!firm) throw new Error("DEMO_FIRM is not a seeded firm's slug");
  if (agentPassword.length < MINIMUM_AGENT_PASSWORD_LENGTH || agentPassword === firm.publishedAgentPassword) {
    throw new Error("the agent password is not a random one, so nothing was deployed");
  }
  const secrets: Record<string, string> = {
    SUPABASE_SERVICE_ROLE_KEY: value(environment, "SUPABASE_SERVICE_ROLE_KEY"),
    PASSKEY_VERIFIER_KEY: value(environment, "PASSKEY_VERIFIER_KEY"),
    TWILIO_API_SECRET: value(environment, "TWILIO_API_SECRET"),
    TWILIO_WEBHOOK_SIGNING_SECRET: value(environment, "TWILIO_WEBHOOK_SIGNING_SECRET"),
    [`AGENT_ACCOUNT_PASSWORD_${keySuffixOf(firm.slug)}`]: agentPassword,
  };
  if ((value(environment, "AGENT_MODEL") || "scripted") === "anthropic") secrets[MODEL_SECRET] = value(environment, MODEL_SECRET);
  for (const [name, secret] of Object.entries(secrets)) if (secret === "") throw new Error(`${name} is empty`);
  return secrets;
};

/** The arguments to `wrangler`, with variables only. Secrets go in the file at secretsPath. */
export const wranglerDeployArguments = (environment: Environment, secretsPath: string): string[] => [
  "deploy",
  "--domain",
  value(environment, "DEMO_HOSTNAME"),
  "--secrets-file",
  secretsPath,
  "--message",
  `hosted demo ${(value(environment, "GITHUB_SHA") || "manual").slice(0, 12)}`,
  ...Object.entries(workerVariables(environment)).flatMap(([name, variable]) => ["--var", `${name}:${variable}`]),
];

/**
 * What's wrong with the hosted project's auth settings, as GET
 * /auth/v1/settings returns them to the anon key. Sign-ups must be off, so
 * nobody can make an account of their own, and anonymous sign-ins must be
 * off, so nobody gets a session without a seeded account. Anything that
 * isn't the expected shape counts as wrong, so the check fails closed.
 */
export const authSettingsProblems = (settings: unknown): string[] => {
  if (typeof settings !== "object" || settings === null) return ["the auth settings could not be read"];
  const record = settings as { disable_signup?: unknown; external?: { anonymous_users?: unknown } };
  const problems: string[] = [];
  if (record.disable_signup !== true) problems.push("the Supabase project allows sign-ups. Turn off \"Allow new users to sign up\" in its auth settings.");
  if (record.external?.anonymous_users !== false) problems.push("the Supabase project allows anonymous sign-ins. Turn them off in its auth settings.");
  return problems;
};
