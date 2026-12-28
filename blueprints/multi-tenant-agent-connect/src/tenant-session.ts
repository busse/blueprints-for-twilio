// The routed firm's database session. The Worker never uses the service
// role. It signs in to Supabase as the routed firm's own agent account, with
// the public anon key and that account's password, so row-level security
// sees the agent as the caller and returns that firm's rows only.
//
// Credentials come from two values per firm in the Worker's environment:
//
//   AGENT_ACCOUNT_EMAIL_<FIRM>     the agent account's email, not a secret
//   AGENT_ACCOUNT_PASSWORD_<FIRM>  the agent account's password, a secret
//
// Why a password and not a stored refresh token: Supabase rotates refresh
// tokens on use, so one stored token stops working after the first isolate
// refreshes it, and every other isolate is locked out. The tradeoff is a
// password in the Worker's secrets. Whoever reads it can act as that firm's
// agent, which can only read, and only in that one firm.
//
// Each isolate signs in once per firm and reuses the session until a minute
// before its access token expires. Nothing here logs a credential.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import type { TenantRoute } from "./tenants";

export const AGENT_EMAIL_KEY_PREFIX = "AGENT_ACCOUNT_EMAIL_";
export const AGENT_PASSWORD_KEY_PREFIX = "AGENT_ACCOUNT_PASSWORD_";

export type NextAppointment = { clientName: string; service: string; startsAt: string };

/** What the assistant may ask the database. Bound to one firm by the session it was built on. */
export type TenantRecords = {
  firmName: string;
  /** The firm's IANA time zone, such as America/Chicago. */
  timeZone: string;
  nextAppointment: (callerPhone: string) => Promise<NextAppointment | null>;
};

type Credentials = { email: string; password: string };

const credentialsFor = (bindings: Readonly<Record<string, unknown>>, route: TenantRoute): Credentials | null => {
  const email = bindings[`${AGENT_EMAIL_KEY_PREFIX}${route.keySuffix}`];
  const password = bindings[`${AGENT_PASSWORD_KEY_PREFIX}${route.keySuffix}`];
  if (typeof email !== "string" || typeof password !== "string" || email === "" || password === "") return null;
  return { email, password };
};

const one = <Row>(value: Row | Row[] | null): Row | null => (Array.isArray(value) ? (value[0] ?? null) : value);

const recordsOn = (client: SupabaseClient, firm: { name: string; time_zone: string }): TenantRecords => ({
  firmName: firm.name,
  timeZone: firm.time_zone,
  nextAppointment: async (callerPhone) => {
    // Row-level security scopes both tables to the agent's firm. A client
    // with this number in another firm reads as no client at all.
    const { data, error } = await client
      .from("appointments")
      .select("service, starts_at, clients!inner(name, phone)")
      .eq("clients.phone", callerPhone)
      .gte("starts_at", new Date().toISOString())
      .order("starts_at")
      .limit(1);
    if (error) throw new Error("the appointment could not be read");
    const row = (data ?? [])[0] as { service: string; starts_at: string; clients: { name: string } | { name: string }[] | null } | undefined;
    if (!row) return null;
    return { clientName: one(row.clients)?.name ?? "", service: row.service, startsAt: row.starts_at };
  },
});

/**
 * Signs in as the firm's agent and checks, in the database, that the account
 * holds exactly one active membership, that it's the agent role, and that it
 * belongs to the routed firm's slug. Any mismatch throws, so a credential
 * pasted under the wrong firm's key can't act for another firm.
 */
type Firm = { slug: string; name: string; time_zone: string };

const signIn = async (supabaseUrl: string, anonKey: string, route: TenantRoute, credentials: Credentials) => {
  const client = createClient(supabaseUrl, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await client.auth.signInWithPassword(credentials);
  if (error || !data.session || !data.user) throw new Error("the agent account could not sign in");
  const memberships = await client.from("memberships").select("role, firms(slug, name, time_zone)").eq("user_id", data.user.id).eq("active", true);
  const rows = (memberships.data ?? []) as unknown as { role: string; firms: Firm | Firm[] | null }[];
  const firm = one(rows[0]?.firms ?? null);
  if (memberships.error || rows.length !== 1 || rows[0]?.role !== "agent" || firm?.slug !== route.slug) {
    throw new Error("the account is not the routed firm's agent");
  }
  return { records: recordsOn(client, firm), expiresAtMs: (data.session.expires_at ?? 0) * 1000 };
};

/** One cache per isolate, keyed by firm slug. A failed sign-in isn't cached. */
export const createTenantSessions = (bindings: Readonly<Record<string, unknown>>) => {
  const sessions = new Map<string, Promise<{ records: TenantRecords; expiresAtMs: number }>>();
  const supabaseUrl = String(bindings["SUPABASE_URL"] ?? "");
  const anonKey = String(bindings["SUPABASE_ANON_KEY"] ?? "");
  return async (route: TenantRoute): Promise<TenantRecords> => {
    const cached = sessions.get(route.slug);
    const entry = await cached?.catch(() => null);
    if (entry && entry.expiresAtMs - 60_000 > Date.now()) return entry.records;
    const credentials = credentialsFor(bindings, route);
    if (!credentials || supabaseUrl === "" || anonKey === "") throw new Error("the firm's database session is not configured");
    const pending = signIn(supabaseUrl, anonKey, route, credentials);
    sessions.set(route.slug, pending);
    pending.catch(() => sessions.delete(route.slug));
    return (await pending).records;
  };
};
