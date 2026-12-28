// The public database switch. A hosted demo publishes its people's
// sign-ins on purpose, so anyone can reach its database API with a staff
// session and the public anon key. Two things change when the database is
// public:
//
// 1. The agent accounts (assistant@<firm>.example) get random passwords.
//    The published rule (seed-<firm>-<user>) is right for people's demo
//    sign-ins, which the /demo page lists. For an agent account it would let
//    anyone sign in as the assistant and call its audited functions
//    directly, around the voice line's limits. Every seed and every reset
//    sets each agent's password again: to the value the Worker holds for
//    that firm when one is given, and to a fresh random one otherwise, so
//    a password nobody holds is replaced on every run.
// 2. Each firm-scoped table holds at most PUBLIC_DATABASE_ROW_CAP rows per
//    firm (firm_row_cap in the database), so a stranger can't fill the
//    database between resets.
//
// The switch is PUBLIC_DATABASE. "true" turns it on and "false" turns it
// off. Unset, it follows DEMO_LINE, so the hosted demo is public without a
// setting and a local checkout keeps the published rule. Any other value
// turns it on, so a typo never publishes an agent's password.
//
// Nothing here prints or logs a password.

import { seedPassword, type ScenarioPlan } from "./scenario";

export const PUBLIC_DATABASE_VARIABLE = "PUBLIC_DATABASE";

/** Rows each firm may hold in each firm-scoped table while the database is public. */
export const PUBLIC_DATABASE_ROW_CAP = 2000;

type Settings = Readonly<Record<string, unknown>>;

const setting = (settings: Settings, name: string): string => {
  const value = settings[name];
  return typeof value === "string" ? value.trim().toLowerCase() : "";
};

/** Whether the seed treats the database as public. Pure, so every case is tested. */
export const isPublicDatabase = (settings: Settings): boolean => {
  const explicit = setting(settings, PUBLIC_DATABASE_VARIABLE);
  if (explicit === "false") return false;
  if (explicit !== "") return true;
  return setting(settings, "DEMO_LINE") === "true";
};

/** 32 random bytes as base64url, 43 characters. Works in Node and in Workers. */
export const randomAgentPassword = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/** The email of each firm's agent accounts, with the password the published rule gives it. */
export const agentAccountsOf = (plan: ScenarioPlan): { slug: string; email: string; publishedPassword: string }[] =>
  plan.firms.flatMap((firm) =>
    firm.users
      .filter((user) => user.role === "agent")
      .map((user) => ({ slug: firm.slug, email: user.email, publishedPassword: seedPassword(firm.slug, user.key) })),
  );

/**
 * Each agent account's password for one seed run on a public database.
 * A known password is used when it's given and isn't the published rule.
 * Every other agent gets a fresh random password.
 */
export const publicAgentPasswords = (
  plan: ScenarioPlan,
  known: Readonly<Record<string, string>>,
): Map<string, string> =>
  new Map(
    agentAccountsOf(plan).map((account) => {
      const given = known[account.email];
      const usable = typeof given === "string" && given.length >= 16 && given !== account.publishedPassword;
      return [account.email, usable ? given : randomAgentPassword()];
    }),
  );

/** The plan with each agent's password replaced. People keep the published rule. */
export const withAgentPasswords = (plan: ScenarioPlan, passwords: ReadonlyMap<string, string>): ScenarioPlan => ({
  firms: plan.firms.map((firm) => ({
    ...firm,
    users: firm.users.map((user) => {
      const password = user.role === "agent" ? passwords.get(user.email) : undefined;
      return password ? { ...user, password } : user;
    }),
  })),
});

export const AGENT_EMAIL_BINDING_PREFIX = "AGENT_ACCOUNT_EMAIL_";
export const AGENT_PASSWORD_BINDING_PREFIX = "AGENT_ACCOUNT_PASSWORD_";

/**
 * The agent credentials a Worker holds, by email: every
 * AGENT_ACCOUNT_EMAIL_<FIRM> with a matching AGENT_ACCOUNT_PASSWORD_<FIRM>.
 * The reset keeps these accounts on the password the Worker signs in with.
 */
export const agentPasswordsFromBindings = (bindings: Settings): Record<string, string> =>
  Object.fromEntries(
    Object.entries(bindings).flatMap(([name, email]) => {
      if (!name.startsWith(AGENT_EMAIL_BINDING_PREFIX) || typeof email !== "string" || email === "") return [];
      const password = bindings[`${AGENT_PASSWORD_BINDING_PREFIX}${name.slice(AGENT_EMAIL_BINDING_PREFIX.length)}`];
      return typeof password === "string" && password !== "" ? [[email, password]] : [];
    }),
  );
