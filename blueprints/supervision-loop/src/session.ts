// A supervisor's sign-in and session. The Supabase Auth token rides in an
// httpOnly cookie, and every database call carries the supervisor's own
// token, so row-level security and the functions in supabase/migrations/
// decide what they may see and do. Nothing here holds the service role key.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

import type { Session } from "./database";

export type PageBindings = { SUPABASE_URL: string; SUPABASE_ANON_KEY: string };
export type PageContext = Context<{ Bindings: PageBindings }>;

/** A signed-in supervisor: the session the database calls take, and what the pages show. */
export type SupervisorSession = { session: Session; userId: string; email: string; firm: { name: string; timeZone: string } };

const COOKIE = "supervision-access";
const COOKIE_SECONDS = 60 * 60;
const options = { auth: { persistSession: false, autoRefreshToken: false } };

const clientFor = (bindings: PageBindings, accessToken: string): SupabaseClient =>
  createClient(bindings.SUPABASE_URL, bindings.SUPABASE_ANON_KEY, { ...options, global: { headers: { Authorization: `Bearer ${accessToken}` } } });

/**
 * The session for an account whose one active membership is as a supervisor,
 * read with its own token on every request. Anyone else gets null, the
 * assistant's account included.
 */
const supervisorFor = async (client: SupabaseClient, user: { id: string; email?: string }): Promise<SupervisorSession | null> => {
  const { data, error } = await client.from("memberships").select("role, firm_id, firms(slug, name, time_zone)").eq("user_id", user.id).eq("active", true);
  if (error) throw new Error(`memberships could not be read (${error.code ?? "unknown"})`);
  const rows = (data ?? []) as unknown as { role: string; firm_id: string; firms: { slug: string; name: string; time_zone: string } | null }[];
  const [row] = rows;
  if (rows.length !== 1 || row?.role !== "supervisor" || !row.firms) return null;
  return {
    session: { client, firmId: row.firm_id, slug: row.firms.slug, role: "supervisor", expiresAtMs: Date.now() + COOKIE_SECONDS * 1000 },
    userId: user.id,
    email: user.email ?? "",
    firm: { name: row.firms.name, timeZone: row.firms.time_zone },
  };
};

/** Signs in with a password. A refusal doesn't say which part was wrong. An unreachable database isn't a refusal. */
export const signInSupervisor = async (context: PageContext, email: string, password: string): Promise<"signed_in" | "refused" | "unavailable"> => {
  const { data, error } = await createClient(context.env.SUPABASE_URL, context.env.SUPABASE_ANON_KEY, options).auth.signInWithPassword({ email, password });
  if (error && (!error.status || error.status === 429 || error.status >= 500)) return "unavailable";
  if (error || !data.session || !data.user) return "refused";
  if (!(await supervisorFor(clientFor(context.env, data.session.access_token), data.user))) return "refused";
  const { hostname } = new URL(context.req.url);
  setCookie(context, COOKIE, data.session.access_token, {
    httpOnly: true,
    // Everywhere but this computer, the browser sends the cookie over HTTPS only.
    secure: hostname !== "localhost" && hostname !== "127.0.0.1",
    sameSite: "Lax",
    path: "/",
    maxAge: COOKIE_SECONDS,
  });
  return "signed_in";
};

/** A token is three base64url parts. Anything else can't be sent in a header. */
const tokenOf = (context: PageContext): string | null => {
  const token = getCookie(context, COOKIE);
  return token && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(token) ? token : null;
};

/** The session, or null. When the token expires after an hour, the supervisor signs in again. */
export const supervisorOf = async (context: PageContext): Promise<SupervisorSession | null> => {
  const token = tokenOf(context);
  if (!token) return null;
  const client = clientFor(context.env, token);
  const { data, error } = await client.auth.getUser(token);
  return error || !data.user ? null : supervisorFor(client, data.user);
};

/** Ends the session at Supabase Auth too, so a copied cookie stops opening these pages. */
export const signOutSupervisor = async (context: PageContext): Promise<void> => {
  const token = tokenOf(context);
  if (token) await clientFor(context.env, token).auth.admin.signOut(token, "local");
  deleteCookie(context, COOKIE, { path: "/" });
};

/**
 * Whether a post comes from a form on this site. Browsers send Origin with
 * every post, so a missing one is refused too. The cookie's SameSite=Lax is
 * the other layer.
 */
export const isSameOrigin = (context: PageContext): boolean => context.req.header("origin") === new URL(context.req.url).origin;
