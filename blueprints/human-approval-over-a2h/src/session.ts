// Sign-in and the session. Supabase Auth tokens ride in httpOnly cookies,
// and every database call carries the person's own token, so row-level
// security and the audited functions decide what they may see and do.
// Nothing here holds the service role key.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

export type Bindings = {
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
  /** The job plane only: the cron's expiry run. Never used for a request. */
  SUPABASE_SERVICE_ROLE_KEY?: string;
  PASSKEY_VERIFIER_KEY?: string;
  APP_ORIGIN?: string;
};

export type Profile = {
  userId: string;
  email: string;
  displayName: string;
  role: "admin" | "supervisor";
  business: { id: string; name: string; timeZone: string };
  /** The other businesses the person decides for. A passkey belongs to one business, so they act for one at a time. */
  otherBusinesses: { id: string; name: string }[];
};

export type Session = { database: SupabaseClient; profile: Profile };

export type AppContext = Context<{ Bindings: Bindings }>;

const ACCESS_COOKIE = "approval-access";
const BUSINESS_COOKIE = "approval-business";
const options = { auth: { persistSession: false, autoRefreshToken: false } };

export const anonClient = (env: Bindings): SupabaseClient => createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, options);

const userClient = (env: Bindings, accessToken: string): SupabaseClient =>
  createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, { ...options, global: { headers: { Authorization: `Bearer ${accessToken}` } } });

const cookieOptions = (context: AppContext) =>
  ({ httpOnly: true, secure: new URL(context.env.APP_ORIGIN ?? context.req.url).protocol === "https:", sameSite: "Lax", path: "/", maxAge: 60 * 60 }) as const;

type MembershipRow = { role: "admin" | "supervisor"; display_name: string; business_id: string; businesses: { name: string; time_zone: string } | null };

/**
 * The person's active admin or supervisor membership at the business they
 * chose, or their oldest one, read through their own token. Anyone else, the assistant's account included, has no
 * session on these pages.
 */
const loadProfile = async (database: SupabaseClient, userId: string, email: string, chosen?: string): Promise<Profile | null> => {
  const { data } = await database
    .from("memberships")
    .select("role, display_name, business_id, businesses(name, time_zone)")
    .eq("user_id", userId)
    .eq("active", true)
    .in("role", ["admin", "supervisor"])
    .order("created_at", { ascending: true })
    .order("business_id", { ascending: true });
  const rows = (data ?? []) as unknown as MembershipRow[];
  const row = rows.find((membership) => membership.business_id === chosen) ?? rows[0];
  if (!row?.businesses) return null;
  return {
    userId,
    email,
    displayName: row.display_name,
    role: row.role,
    business: { id: row.business_id, name: row.businesses.name, timeZone: row.businesses.time_zone },
    otherBusinesses: rows.filter((other) => other !== row).map((other) => ({ id: other.business_id, name: other.businesses?.name ?? "another business" })),
  };
};

/** Signs in with a password. A refusal doesn't say which part was wrong. An unreachable database isn't a refusal. */
export const signIn = async (context: AppContext, email: string, password: string): Promise<"signed_in" | "refused" | "unavailable"> => {
  const { data, error } = await anonClient(context.env).auth.signInWithPassword({ email, password });
  if (error && (!error.status || error.status >= 500)) return "unavailable";
  if (error || !data.session || !data.user) return "refused";
  const profile = await loadProfile(userClient(context.env, data.session.access_token), data.user.id, data.user.email ?? email);
  if (!profile) return "refused";
  setCookie(context, ACCESS_COOKIE, data.session.access_token, cookieOptions(context));
  return "signed_in";
};

/** Which business the person acts for. It grants nothing: the next request checks it against their memberships. */
export const chooseBusiness = (context: AppContext, businessId: string): void => {
  setCookie(context, BUSINESS_COOKIE, businessId, cookieOptions(context));
};

export const signOut = (context: AppContext): void => {
  deleteCookie(context, ACCESS_COOKIE, { path: "/" });
  deleteCookie(context, BUSINESS_COOKIE, { path: "/" });
};

/**
 * The session, or null. An expired token is signed out, and the person signs
 * in again. Visitline, the working demo, refreshes tokens, and this blueprint leaves
 * that out to stay short.
 */
export const sessionOf = async (context: AppContext): Promise<Session | null> => {
  const token = getCookie(context, ACCESS_COOKIE);
  // A token is three base64url parts. Anything else can't be sent in a header.
  if (!token || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return null;
  const database = userClient(context.env, token);
  const { data, error } = await database.auth.getUser(token);
  if (error || !data.user) return null;
  const profile = await loadProfile(database, data.user.id, data.user.email ?? "", getCookie(context, BUSINESS_COOKIE));
  return profile ? { database, profile } : null;
};

/**
 * A same-origin check for posts, a second layer behind SameSite=Lax. It
 * compares the Origin header with APP_ORIGIN, the address the passkeys are
 * bound to, so it holds behind a tunnel too. A missing Origin is allowed,
 * and the literal "null" is refused.
 */
export const sameOrigin = (context: AppContext): boolean => {
  const origin = context.req.header("origin");
  if (!origin) return true;
  try {
    return new URL(origin).origin === new URL(context.env.APP_ORIGIN ?? context.req.url).origin;
  } catch {
    return false;
  }
};
