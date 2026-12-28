// Session handling. Supabase Auth JWTs ride in httpOnly cookies. Accounts
// are created by the seed engine (sign-up is disabled in
// supabase/config.toml), and this app has no sign-up route. The JWT rides
// every database call (src/db.ts), so row-level security is the
// authorization boundary. The guards below only decide where to send a
// request. They never decide what a query may see.

import type { Context, Next } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { SupabaseClient } from "@supabase/supabase-js";

import { anonClient, toOne, userClient } from "./db";
import type { Env, FirmProfile } from "./env";
import { canUseWebApp, type MemberRole } from "./domain/roles";

export interface AuthVariables {
  database: SupabaseClient;
  profile: FirmProfile;
}

export type AppEnvironment = { Bindings: Env; Variables: Partial<AuthVariables> };

export type AppContext = Context<AppEnvironment>;

const ACCESS_COOKIE = "visitline-access";
const REFRESH_COOKIE = "visitline-refresh";

const cookieOptions = (context: AppContext) => ({
  httpOnly: true,
  secure: new URL(context.req.url).protocol === "https:",
  sameSite: "Lax" as const,
  path: "/",
});

export const setSessionCookies = (
  context: AppContext,
  accessToken: string,
  refreshToken: string,
): void => {
  setCookie(context, ACCESS_COOKIE, accessToken, { ...cookieOptions(context), maxAge: 60 * 60 });
  setCookie(context, REFRESH_COOKIE, refreshToken, {
    ...cookieOptions(context),
    maxAge: 60 * 60 * 24 * 7,
  });
};

export const clearSessionCookies = (context: AppContext): void => {
  deleteCookie(context, ACCESS_COOKIE, { path: "/" });
  deleteCookie(context, REFRESH_COOKIE, { path: "/" });
};

type FirmRow = { slug: string; name: string; time_zone: string };

type MembershipRow = {
  id: string;
  role: MemberRole;
  display_name: string;
  firm_id: string;
  firms: FirmRow | FirmRow[] | null;
};

/**
 * The profile is the user's active membership, read through their own JWT.
 * A deactivated user authenticates (the account is valid) and then reads
 * zero membership rows, because is_firm_member is false for them. This
 * returns null and the app refuses the session. The decision comes from
 * the database, and this code checks no flag of its own.
 *
 * A user with several active memberships resolves to the oldest one, with
 * ties broken by membership id, so the same user always lands in the same
 * firm.
 */
export const loadProfile = async (
  database: SupabaseClient,
  userId: string,
  email: string | null,
): Promise<FirmProfile | null> => {
  const { data, error } = await database
    .from("memberships")
    .select("id, role, display_name, firm_id, firms(slug, name, time_zone)")
    .eq("user_id", userId)
    .eq("active", true)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(1);

  if (error || !Array.isArray(data) || data.length === 0) return null;
  const row = data[0] as unknown as MembershipRow;
  const firm = toOne(row.firms);
  if (!firm) return null;

  return {
    userId,
    email,
    firm: { id: row.firm_id, slug: firm.slug, name: firm.name, timeZone: firm.time_zone },
    membership: { id: row.id, role: row.role, displayName: row.display_name },
  };
};

/**
 * A profile the web app honors for a session. The agent account works
 * through the database only, so a cookie carrying its token is treated as
 * signed out, the same as a deactivated account.
 */
const webProfile = (profile: FirmProfile | null): FirmProfile | null =>
  profile && canUseWebApp(profile.membership.role) ? profile : null;

/**
 * Resolves the session, refreshing once if the access token has expired,
 * and attaches { database, profile }. An unresolved session falls through
 * with nothing attached, and requireSession decides what that means.
 */
export const sessionMiddleware = async (context: AppContext, next: Next): Promise<void> => {
  const accessToken = getCookie(context, ACCESS_COOKIE) ?? null;
  const refreshToken = getCookie(context, REFRESH_COOKIE) ?? null;

  if (accessToken !== null) {
    const database = userClient(context.env, accessToken);
    const { data, error } = await database.auth.getUser(accessToken);
    if (!error && data.user) {
      const profile = webProfile(await loadProfile(database, data.user.id, data.user.email ?? null));
      if (profile) {
        context.set("database", database);
        context.set("profile", profile);
        return next();
      }
      // Authenticated but with no active membership. This app does not
      // honor that session.
      clearSessionCookies(context);
      return next();
    }
  }

  if (refreshToken !== null) {
    const auth = anonClient(context.env);
    const { data, error } = await auth.auth.refreshSession({ refresh_token: refreshToken });
    if (!error && data.session && data.user) {
      const database = userClient(context.env, data.session.access_token);
      const profile = webProfile(await loadProfile(database, data.user.id, data.user.email ?? null));
      if (profile) {
        setSessionCookies(context, data.session.access_token, data.session.refresh_token);
        context.set("database", database);
        context.set("profile", profile);
        return next();
      }
    }
    clearSessionCookies(context);
  }

  return next();
};

/**
 * Sends a signed-out request to the sign-in page and remembers where it
 * was going. This is a routing decision, never a data decision.
 */
export const requireSession = (context: AppContext): AuthVariables | Response => {
  const database = context.get("database");
  const profile = context.get("profile");
  if (!database || !profile) {
    const url = new URL(context.req.url);
    const destination = `${url.pathname}${url.search}`;
    const target =
      destination === "/" ? "/login" : `/login?next=${encodeURIComponent(destination)}`;
    return context.redirect(target, 302);
  }
  return { database, profile };
};

export const isResponse = (value: AuthVariables | Response): value is Response =>
  value instanceof Response;

/**
 * A same-origin check for state-changing posts. SameSite=Lax already keeps
 * cookies off cross-site POSTs, and this check is a second layer.
 *
 * It depends on the browser sending a real Origin header, which depends on
 * the referrer policy. Under `Referrer-Policy: no-referrer` a browser sends
 * the literal string "null" as the Origin of a form POST, and this check
 * would refuse every sign-in. The app sends `same-origin` for that reason
 * (src/index.tsx).
 *
 * A missing Origin is allowed, since some clients omit it on same-origin
 * form posts. A literal "null" is refused, since a sandboxed iframe can
 * produce one on purpose.
 */
export const sameOrigin = (context: AppContext): boolean => {
  const origin = context.req.header("origin");
  if (!origin) return true;
  try {
    return new URL(origin).origin === new URL(context.req.url).origin;
  } catch {
    return false;
  }
};

const LOCAL_ORIGIN = "https://local.invalid";

/**
 * Returns the value when it is a path on this site, and undefined
 * otherwise, so the post-login redirect can never leave the site.
 *
 * A browser treats `/\host` like `//host`, and it removes tabs and line
 * breaks from a URL before reading it, so `/<tab>/host` also leaves the
 * site. This refuses backslashes and control characters outright, requires
 * a single leading slash, and then checks that the path resolves to the
 * same origin.
 */
export const safeNextPath = (raw: string | undefined): string | undefined => {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//")) return undefined;
  if (raw.includes("\\") || /[\u0000-\u001f\u007f]/.test(raw)) return undefined;
  try {
    return new URL(raw, LOCAL_ORIGIN).origin === LOCAL_ORIGIN ? raw : undefined;
  } catch {
    return undefined;
  }
};
