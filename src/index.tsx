// The app router (Hono with server-rendered JSX).
//
// Two properties hold across every handler, and the tests check both.
//
// 1. The database is the authorization boundary. Every query and every
//    write runs as the signed-in user. Guards here decide where a request
//    goes and which controls a page offers. A guard that got it wrong
//    would leak nothing and change nothing, because the query still runs
//    as the user.
// 2. No business rule is written in this file. Role capability comes from
//    src/domain/roles.ts, status rules from src/domain/appointments.ts, and
//    proposal rules from src/domain/proposals.ts. test/source.test.ts checks
//    that no role or status name appears here.

import { Hono } from "hono";
import type { HtmlEscapedString } from "hono/utils/html";

import {
  clearSessionCookies,
  isResponse,
  loadProfile,
  requireSession,
  safeNextPath,
  sameOrigin,
  sessionMiddleware,
  setSessionCookies,
  type AppContext,
  type AppEnvironment,
  type AuthVariables,
} from "./auth";
import { anonClient, userClient } from "./db";
import type { FirmProfile } from "./env";
import { LOGIN_RATE, WRITE_RATE, callerKey, createLimiter } from "./limits";
import { canUseWebApp } from "./domain/roles";
import { APP_CSS } from "./ui/styles";
import { DemoPage, demoPageModel } from "./ui/demo";
import { PublicShell, Shell } from "./ui/layout";
import {
  ErrorPage,
  LoginPage,
  NotFoundPage,
} from "./ui/pages";
import { consoleApp } from "./console/router";

export const app = new Hono<AppEnvironment>();

// ------------------------------------------------------------ page helpers

/** What a component renders. hono/jsx does not export a JSX.Element alias. */
type RenderedNode = HtmlEscapedString | Promise<HtmlEscapedString>;

type PageStatus = 200 | 400 | 401 | 403 | 404 | 409 | 500;

const page = async (
  context: AppContext,
  node: RenderedNode,
  status: PageStatus = 200,
): Promise<Response> => context.html(`<!doctype html>${await node}`, status);

const buildIdOf = (context: AppContext): string => context.env.APP_BUILD_ID || "dev";

const signedInPage = (
  context: AppContext,
  profile: FirmProfile,
  title: string,
  node: RenderedNode,
  status: PageStatus = 200,
) =>
  page(
    context,
    <Shell title={title} profile={profile} buildId={buildIdOf(context)}>
      {node}
    </Shell>,
    status,
  );

const publicPage = (
  context: AppContext,
  title: string,
  node: RenderedNode,
  status: PageStatus = 200,
) =>
  page(
    context,
    <PublicShell title={title} buildId={buildIdOf(context)}>
      {node}
    </PublicShell>,
    status,
  );

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isUuid = (value: string | undefined): value is string =>
  typeof value === "string" && UUID_PATTERN.test(value);

const formField = (form: FormData, name: string): string => String(form.get(name) ?? "").trim();

// ------------------------------------------------------------ middleware

/**
 * The app's only client-side JavaScript is the console's passkey ceremony,
 * served from this origin at /console/passkey.js, so `script-src` is
 * 'self' with no inline script and no eval. The ceremony posts an ordinary
 * form, so there's no `connect-src`. The stylesheet is a real route
 * (/app.css) so `style-src` can stay 'self' without 'unsafe-inline'.
 */
export const CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; form-action 'self'; " +
  "base-uri 'none'; frame-ancestors 'none'";

app.use("*", async (context, next) => {
  await next();
  context.header("content-security-policy", CONTENT_SECURITY_POLICY);
  context.header("x-content-type-options", "nosniff");
  // `same-origin` because `no-referrer` makes browsers send `Origin: null`
  // on form posts, which the same-origin check in src/auth.ts refuses.
  context.header("referrer-policy", "same-origin");
  context.header("x-frame-options", "DENY");
  context.header("permissions-policy", "camera=(), microphone=(), geolocation=()");
  if (new URL(context.req.url).pathname !== "/app.css") {
    context.header("cache-control", "no-store");
  }
});

/** Every form in this app is small. Larger bodies are refused unread. */
const MAX_BODY_BYTES = 4096;

const isMultipart = (contentType: string | undefined): boolean =>
  (contentType ?? "").toLowerCase().startsWith("multipart/");

const loginLimiter = createLimiter(LOGIN_RATE);
const writeLimiter = createLimiter(WRITE_RATE);

app.use("*", async (context, next) => {
  if (context.req.method === "POST") {
    const declaredLength = Number(context.req.header("content-length") ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
      return context.text("Request body too large", 413);
    }
    if (isMultipart(context.req.header("content-type"))) {
      return context.text("File uploads are not accepted", 415);
    }
    const key = callerKey(context.req.raw.headers);
    if (key !== null) {
      const limiter =
        new URL(context.req.url).pathname === "/login" ? loginLimiter : writeLimiter;
      const now = Date.now();
      if (!limiter.take(key, now)) {
        context.header("retry-after", String(limiter.retryAfterSeconds(key, now)));
        return context.text("Too many requests. Wait a minute and try again.", 429);
      }
    }
    if (!sameOrigin(context)) return context.text("Cross-origin form posts are refused", 403);
  }
  return next();
});

// ------------------------------------------------------------ public routes

// Registered before the session middleware so a health probe never costs a
// token check.
app.get("/healthz", (context) =>
  context.json({ ok: true, service: "app", build: buildIdOf(context) }),
);

app.get("/app.css", (context) =>
  context.body(APP_CSS, 200, {
    "content-type": "text/css; charset=utf-8",
    "cache-control": "public, max-age=3600",
  }),
);

// The public demo page. It reads configuration and the seed plan only,
// never the database, so it costs no token check and shows no caller.
app.get("/demo", (context) =>
  publicPage(context, "Try the demo", <DemoPage model={demoPageModel(context.env as unknown as Readonly<Record<string, unknown>>)} />),
);

app.use("*", sessionMiddleware);

/** Where staff land after signing in. */
const STAFF_HOME = "/console";

app.get("/login", (context) => {
  if (context.get("profile")) return context.redirect(STAFF_HOME, 302);
  const next = safeNextPath(context.req.query("next"));
  return publicPage(context, "Sign in", <LoginPage next={next} />);
});

app.post("/login", async (context) => {
  const form = await context.req.formData();
  const email = formField(form, "email");
  const password = String(form.get("password") ?? "");
  const next = safeNextPath(formField(form, "next") || undefined);

  const refuse = (message: string) =>
    publicPage(
      context,
      "Sign in",
      <LoginPage error={message} next={next} email={email} />,
      401,
    );

  if (!email || !password) return refuse("Enter an email address and a password.");

  const auth = anonClient(context.env);
  const { data, error } = await auth.auth.signInWithPassword({ email, password });
  if (error || !data.session || !data.user) {
    // One message for both an unknown account and a wrong password, so the
    // form does not reveal which accounts exist.
    return refuse("That email and password combination did not work.");
  }

  const database = userClient(context.env, data.session.access_token);
  const profile = await loadProfile(database, data.user.id, data.user.email ?? null);
  if (!profile) {
    await auth.auth.signOut();
    clearSessionCookies(context);
    return refuse("This account is deactivated. It has no access to any firm's data.");
  }

  if (!canUseWebApp(profile.membership.role)) {
    await auth.auth.signOut();
    clearSessionCookies(context);
    return refuse(
      "This account belongs to the automated scheduling assistant. It cannot sign in to the web app.",
    );
  }

  setSessionCookies(context, data.session.access_token, data.session.refresh_token);
  return context.redirect(next ?? STAFF_HOME, 303);
});

app.post("/logout", (context) => {
  clearSessionCookies(context);
  return context.redirect("/login", 303);
});

// ------------------------------------------------------------ console

/** The front door: staff go to Today, and anyone signed out goes to sign in. */
app.get("/", (context) => {
  const session = requireSession(context);
  return isResponse(session) ? session : context.redirect(STAFF_HOME, 302);
});

app.route("/console", consoleApp);

// ------------------------------------------------------------ fallbacks

app.notFound((context) => {
  const profile = context.get("profile");
  if (!profile) return context.redirect("/login", 302);
  return signedInPage(context, profile, "Not found", <NotFoundPage />, 404);
});

app.onError((error, context) => {
  console.error("request failed", {
    path: new URL(context.req.url).pathname,
    error: String(error),
  });
  const detail =
    "The request could not be completed. Nothing partial was rendered. Try again, and check the Worker logs if it fails again.";
  const profile = context.get("profile");
  return profile
    ? signedInPage(context, profile, "Error", <ErrorPage detail={detail} />, 500)
    : publicPage(context, "Error", <ErrorPage detail={detail} />, 500);
});

/** The app plane's routes, exported so tests can name the surface. */
export const ROUTES = [
  "/healthz",
  "/app.css",
  "/demo",
  "/login",
  "/logout",
  "/",
] as const;
