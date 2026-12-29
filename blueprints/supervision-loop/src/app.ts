// The supervisor's pages. They need no script in the browser.
//
//   GET  /flags                  flags waiting for a ruling, what the assistant follows now, and decided flags
//   GET  /flags/:id              one flag, what a ruling changed, and the ruling form
//   POST /flags/:id/rule         rules on it, and publishes guidance when the ruling has some
//   POST /guidance/:id/withdraw  withdraws guidance
//   GET  /login, POST /login, POST /logout, GET /styles.css
//
// Every read and write runs on the signed-in supervisor's own Supabase
// session. Another firm's flag reads as missing, because row-level security
// returns no row for it.

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

import { contractorHours, guidanceInForce, ruleIfUnchanged, rulingsEndedWith, staffFlagById, staffFlags, withdrawGuidance, type StaffFlag } from "./database";
import { flagPage, flagsPage, layout, loginPage, messagePage, type Markup, type Reader } from "./pages";
import type { AvailabilityWindow } from "./guidance";
import { EMPTY_RULING_FORM, formFromRuling, readRulingForm, UUID, type RulingForm } from "./ruling-form";
import { isSameOrigin, signInSupervisor, signOutSupervisor, supervisorOf, type PageBindings, type PageContext, type SupervisorSession } from "./session";
import { STYLES } from "./styles";
import type { VisitSetting } from "./visit";

const FLAGS_READ = 100;

export const CONTENT_SECURITY_POLICY = "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

type Status = 200 | 400 | 401 | 403 | 404 | 409 | 500 | 503;

const readerOf = ({ userId, email, firm }: SupervisorSession): Reader => ({ userId, email, firm });

const page = (context: PageContext, title: string, body: Markup, supervisor: SupervisorSession | null, status: Status = 200) =>
  context.html(layout(status >= 400 ? `Problem: ${title}` : title, body, supervisor && readerOf(supervisor)), status);

const notFound = (context: PageContext, supervisor: SupervisorSession | null) =>
  page(context, "Not found", messagePage("Not found", "There is nothing at this address, or it belongs to another firm."), supervisor, 404);

/** The posted form, or an empty one when the body isn't a form. Each handler refuses what's missing. */
const formOf = (context: PageContext): Promise<FormData> => context.req.formData().catch(() => new FormData());

/** An id, or nothing. What isn't one never reaches an address or a form. */
const idOf = (value: unknown): string | undefined => (typeof value === "string" && UUID.test(value) ? value : undefined);

/** Runs a handler for a signed-in supervisor. Anyone else gets the sign-in page and nothing else. */
const forSupervisor = (handler: (context: PageContext, supervisor: SupervisorSession) => Promise<Response>) => async (context: PageContext) => {
  const supervisor = await supervisorOf(context);
  if (supervisor) return handler(context, supervisor);
  const flagId = context.req.path.startsWith("/flags/") ? idOf(context.req.param("id")) : undefined;
  if (context.req.method === "GET") return context.redirect(flagId ? `/login?flag=${flagId}` : "/login", 302);
  return page(context, "Sign in", loginPage("You are not signed in, so nothing was saved. Sign in and try again.", flagId), null, 401);
};

export const app = new Hono<{ Bindings: PageBindings }>();

app.use("*", async (context, next) => {
  if (context.req.method === "POST" && !isSameOrigin(context)) context.res = context.text("This form was sent from another site, so nothing was saved.", 403);
  else await next();
  context.header("content-security-policy", CONTENT_SECURITY_POLICY);
  context.header("x-content-type-options", "nosniff");
  context.header("referrer-policy", "same-origin");
  context.header("cache-control", "no-store");
});
app.use("*", bodyLimit({ maxSize: 16 * 1024, onError: (context) => context.text("The form was too large, so nothing was saved.", 413) }));

app.notFound((context) => notFound(context, null));
app.onError((error, context) => {
  console.error(JSON.stringify({ event: "page.failed", reason: error.message }));
  return page(context, "Something went wrong", messagePage("Something went wrong", "This page could not be loaded. If you were ruling on a flag, open it again to see whether your ruling was recorded."), null, 500);
});

app.get("/styles.css", (context) => context.body(STYLES, 200, { "content-type": "text/css; charset=utf-8" }));
app.get("/", (context) => context.redirect("/flags", 302));

// ------------------------------------------------------------ sign-in

app.get("/login", (context) => page(context, "Sign in", loginPage(undefined, idOf(context.req.query("flag"))), null));

app.post("/login", async (context) => {
  const form = await formOf(context);
  const result = await signInSupervisor(context, String(form.get("email") ?? "").trim(), String(form.get("password") ?? ""));
  const flagId = idOf(form.get("flag"));
  if (result === "signed_in") return context.redirect(flagId ? `/flags/${flagId}` : "/flags", 303);
  if (result === "unavailable") return page(context, "Sign in", loginPage("Sign-in is not answering right now, so nothing was checked. Try again in a minute.", flagId), null, 503);
  return page(context, "Sign in", loginPage("That email and password did not sign in a supervisor.", flagId), null, 403);
});

app.post("/logout", async (context) => {
  await signOutSupervisor(context);
  return context.redirect("/login", 303);
});

// ------------------------------------------------------------ flags and guidance

const settingWith = (hours: Record<string, AvailabilityWindow[]>, timeZone: string) => {
  const now = new Date();
  return ({ appointment }: StaffFlag): VisitSetting => ({ hours: hours[appointment?.contractorPhone ?? ""] ?? [], timeZone, now });
};

const renderFlags = async (context: PageContext, supervisor: SupervisorSession, problem?: { status: Status; text: string }) => {
  const { session } = supervisor;
  const [open, ruled, guidance] = await Promise.all([staffFlags(session, "open", FLAGS_READ), staffFlags(session, "ruled", FLAGS_READ), guidanceInForce(session)]);
  const hours = await contractorHours(session, ruled.flatMap(({ appointment }) => appointment?.contractorPhone ?? []));
  const settingOf = settingWith(hours, supervisor.firm.timeZone);
  return page(context, "Supervision", flagsPage({ open, ruled, guidance, settingOf }, readerOf(supervisor), problem?.text), supervisor, problem?.status);
};

type RulingProblem = { status: Status; text: string; values?: RulingForm };

const renderFlag = async (context: PageContext, supervisor: SupervisorSession, flagId: string, problem?: RulingProblem | ((lastDecidedBy: string | undefined) => RulingProblem)) => {
  const flag = await staffFlagById(supervisor.session, flagId);
  if (!flag) return notFound(context, supervisor);
  const phone = flag.appointment?.contractorPhone;
  const asked = flag.rulings[0]?.guidance;
  const [hours, following, endedFor] = await Promise.all([
    contractorHours(supervisor.session, phone ? [phone] : []),
    guidanceInForce(supervisor.session),
    asked?.status === "withdrawn" ? rulingsEndedWith(supervisor.session, asked) : 0,
  ]);
  const setting = settingWith(hours, supervisor.firm.timeZone)(flag);
  const shown = typeof problem === "function" ? problem(flag.rulings[0]?.decidedBy) : problem;
  const [current] = flag.rulings;
  const values = shown?.values ?? (current ? formFromRuling(current) : undefined) ?? { ...EMPTY_RULING_FORM, ...(flag.appointment ? { appointmentKind: flag.appointment.kind } : {}) };
  return page(context, "Flag", flagPage(flag, following, endedFor, setting, readerOf(supervisor), { values, ...(shown ? { error: shown.text } : {}) }), supervisor, shown?.status);
};

app.get("/flags", forSupervisor((context, supervisor) => renderFlags(context, supervisor)));

app.get(
  "/flags/:id",
  forSupervisor(async (context, supervisor) => {
    const flagId = context.req.param("id") ?? "";
    return UUID.test(flagId) ? renderFlag(context, supervisor, flagId) : notFound(context, supervisor);
  }),
);

/** What a supervisor reads when the database refuses a ruling. */
const refusedRuling = (code: string): RulingProblem => {
  if (code === "42501") return { status: 403, text: "Your account may no longer rule on flags, so nothing was saved." };
  if (code === "VL008") return { status: 409, text: "This flag already has that ruling, so nothing was saved. To change it, select another ruling, other guidance, or another note." };
  return { status: 409, text: "The database refused this ruling, so nothing was saved. Try again." };
};

app.post(
  "/flags/:id/rule",
  forSupervisor(async (context, supervisor) => {
    const flagId = context.req.param("id") ?? "";
    if (!UUID.test(flagId)) return notFound(context, supervisor);
    const reading = readRulingForm(await formOf(context));
    if (!reading.ok) return renderFlag(context, supervisor, flagId, { status: 400, text: reading.message, values: reading.values });
    const answer = await ruleIfUnchanged(supervisor.session, { flagId, ...reading.ruling }, reading.seenRulingId);
    if (!("refused" in answer)) return context.redirect(`/flags/${flagId}#outcome`, 303);
    if (answer.refused === "P0002") return notFound(context, supervisor);
    if (answer.refused !== "VL017") return renderFlag(context, supervisor, flagId, refusedRuling(answer.refused));
    return renderFlag(context, supervisor, flagId, (lastDecidedBy) => ({
      status: 409,
      text:
        lastDecidedBy === supervisor.userId
          ? "You already ruled on this flag, so this second ruling was not saved. The one in force is below."
          : "Another supervisor ruled on this flag after you opened it, so your ruling was not saved. Read theirs below. If you still see it differently, change the ruling.",
    }));
  }),
);

app.post(
  "/guidance/:id/withdraw",
  forSupervisor(async (context, supervisor) => {
    const guidanceId = context.req.param("id") ?? "";
    if (!UUID.test(guidanceId)) return notFound(context, supervisor);
    // The flag the button was on is where the supervisor sees what changed.
    const flagId = idOf((await formOf(context)).get("flag"));
    const answer = await withdrawGuidance(supervisor.session, guidanceId);
    if (!("refused" in answer)) return context.redirect(flagId ? `/flags/${flagId}#outcome` : "/flags", 303);
    if (answer.refused === "P0002") return notFound(context, supervisor);
    if (answer.refused === "42501") return renderFlags(context, supervisor, { status: 403, text: "Your account may no longer withdraw guidance, so nothing changed." });
    return renderFlags(context, supervisor, { status: 409, text: "That guidance was already withdrawn or replaced, so nothing changed." });
  }),
);
