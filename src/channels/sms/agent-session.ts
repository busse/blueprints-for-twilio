// The firm's agent session. The SMS path never uses the service role. It
// signs in to Supabase as the routed firm's own agent account, with the
// public anon key and that account's credentials, so row-level security
// and the audited functions see the agent as the caller.
//
// Credentials come from two values per firm in the Worker's environment:
//
//   AGENT_ACCOUNT_EMAIL_<FIRM>     the agent account's email, not a secret
//   AGENT_ACCOUNT_PASSWORD_<FIRM>  the agent account's password, a secret
//
// Locally, `npm run seed` writes them to .dev.vars from the seed plan. In a
// deployment they'd be Worker secrets. They're never logged, and errors
// from this module never include them.
//
// Why a password and not a stored refresh token: Supabase rotates refresh
// tokens on use, so one stored token would stop working after the first
// isolate refreshed it, and every other isolate would be locked out. The
// tradeoff is that a password lives in the Worker's secrets. Anyone who
// reads it can act as that firm's agent, which can do only what the agent
// role allows, in that one firm. See docs/sms-channel.md.
//
// Each isolate signs in once per firm and reuses the session until a minute
// before its access token expires.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { toOne } from "../../db";
import type { FirmRoute } from "./routing";

export const AGENT_EMAIL_KEY_PREFIX = "AGENT_ACCOUNT_EMAIL_";
export const AGENT_PASSWORD_KEY_PREFIX = "AGENT_ACCOUNT_PASSWORD_";

export type AgentSession = {
  client: SupabaseClient;
  /** The firm id, read from the agent's own membership in the database. */
  firmId: string;
  userId: string;
};

export type AgentCredentials = { email: string; password: string };

/** The routed firm's agent credentials, or null when either value is missing. */
export const agentCredentialsFor = (
  bindings: Readonly<Record<string, unknown>>,
  route: FirmRoute,
): AgentCredentials | null => {
  const email = bindings[`${AGENT_EMAIL_KEY_PREFIX}${route.keySuffix}`];
  const password = bindings[`${AGENT_PASSWORD_KEY_PREFIX}${route.keySuffix}`];
  if (typeof email !== "string" || typeof password !== "string" || email.length === 0 || password.length === 0) {
    return null;
  }
  return { email, password };
};

const clientOptions = { auth: { persistSession: false, autoRefreshToken: false } };

const EXPIRY_MARGIN_MS = 60_000;

type CachedSession = { session: AgentSession; expiresAtMs: number };

export type AgentSessionCache = {
  sessionFor: (route: FirmRoute, credentials: AgentCredentials) => Promise<AgentSession>;
};

/**
 * Signs in as the firm's agent and checks, in the database, that the
 * account holds exactly one active membership, that it's the agent role,
 * and that it belongs to the routed firm's slug. Any mismatch throws, so a
 * wrong credential pairing can't act for another firm.
 */
export const signInAgent = async (input: {
  supabaseUrl: string;
  anonKey: string;
  route: FirmRoute;
  credentials: AgentCredentials;
}): Promise<{ session: AgentSession; expiresAtMs: number }> => {
  const client = createClient(input.supabaseUrl, input.anonKey, clientOptions);
  const { data, error } = await client.auth.signInWithPassword(input.credentials);
  if (error || !data.session || !data.user) throw new Error("the agent account could not sign in");
  const memberships = await client
    .from("memberships")
    .select("role, firm_id, active, firms(slug)")
    .eq("user_id", data.user.id)
    .eq("active", true);
  if (memberships.error) throw new Error("the agent's membership could not be read");
  const rows = (memberships.data ?? []) as unknown as {
    role: string;
    firm_id: string;
    firms: { slug: string } | { slug: string }[] | null;
  }[];
  const row = rows[0];
  if (rows.length !== 1 || !row || row.role !== "agent" || toOne(row.firms)?.slug !== input.route.slug) {
    throw new Error("the account is not the routed firm's agent");
  }
  return {
    session: { client, firmId: row.firm_id, userId: data.user.id },
    expiresAtMs: (data.session.expires_at ?? 0) * 1000,
  };
};

export const createAgentSessionCache = (options: {
  supabaseUrl: string;
  anonKey: string;
  now?: () => number;
}): AgentSessionCache => {
  const now = options.now ?? Date.now;
  const sessions = new Map<string, Promise<CachedSession>>();
  return {
    sessionFor: async (route, credentials) => {
      const cached = sessions.get(route.slug);
      if (cached) {
        try {
          const entry = await cached;
          if (entry.expiresAtMs - EXPIRY_MARGIN_MS > now()) return entry.session;
        } catch {
          // A failed sign-in isn't cached. Try again below.
        }
      }
      const pending = signInAgent({ supabaseUrl: options.supabaseUrl, anonKey: options.anonKey, route, credentials });
      sessions.set(route.slug, pending);
      pending.catch(() => sessions.delete(route.slug));
      return (await pending).session;
    },
  };
};
