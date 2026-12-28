// The app: a supervisor's approval pages and the cron that applies each
// proposal's default at its deadline.
//
//   GET  /approvals                          proposals, newest first
//   GET  /approvals/:id                      one proposal, with its evidence and deadline
//   POST /approvals/:id/:decision/sign       starts a passkey sign-off (a single-use challenge)
//   POST /approvals/:id/:decision            finishes it with the signed assertion
//   GET  /approvals/:id/a2h                  the proposal as A2H messages
//   GET  /passkeys, POST /passkeys/register, POST /passkeys, POST /passkeys/:id/remove
//   POST /business                           acts for another business the person decides for
//   GET  /login, POST /login, POST /logout, GET /passkey.js, GET /styles.css
//   scheduled                                proposals_expire_due, every minute
//
// Every request runs on the signed-in person's own Supabase session. The
// service role key is read by the scheduled handler only.

import { createClient } from "@supabase/supabase-js";
import { Hono } from "hono";

import { authorizeRequestFor, expiredStatusFor, responseFor, type ProposalRow } from "./a2h";
import {
  approvalsPage,
  decisionBlock,
  layout,
  loginPage,
  messagePage,
  passkeysPage,
  proposalPage,
  registrationPage,
  signoffPage,
  STYLES,
  whenText,
  type PasskeyRow,
  type ProposalView,
} from "./pages";
import { PASSKEY_SCRIPT, PASSKEY_SCRIPT_PATH } from "./passkey-script";
import { chooseBusiness, sameOrigin, sessionOf, signIn, signOut, type AppContext, type Bindings, type Session } from "./session";
import {
  beginDecision,
  beginRegistration,
  finishDecision,
  finishRegistration,
  readRegistrationForm,
  readSignedDecisionForm,
  signoffConfigOf,
  type Decision,
  type SignoffProblem,
} from "./signoff";

const MAX_BODY_BYTES = 16 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isDecision = (value: string): value is Decision => value === "approve" || value === "decline";

export const CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/** What a person reads when a step stops. Each says what happened and what to do. */
export const refusalText = (problem: SignoffProblem): string => {
  if (problem.kind === "not_configured") return "Passkey sign-off is not set up on this server, so nothing was recorded.";
  if (problem.kind === "unknown_passkey") return "That passkey is not one of yours in this business, so nothing was recorded.";
  if (problem.kind === "verification") return `The passkey response did not check out (${problem.reason}), so nothing was recorded. Start again.`;
  const { code, hint } = problem.error;
  if (hint === "own_proposal") return "You filed this proposal, so you cannot decide it. Another supervisor or an admin must decide it.";
  if (hint === "attestation_mismatch") return "Your passkey checked out, but sign-off is set up wrongly on the server, so nothing was recorded. Tell the operator.";
  if (hint === "reauthentication_required") return "Adding a passkey needs a password sign-in in the last 30 minutes. Sign out, sign in again, and add it.";
  if (hint === "passkey_missing") return "You need a passkey before you can approve or decline. Add one on the Passkeys page.";
  if (code === "VL003") return "This proposal is already decided or past its deadline, so nothing changed.";
  if (code === "VL015") return "The visit was moved after this proposal was filed, so nothing changed. Decline the proposal, and file a new one if the change is still wanted.";
  if (code === "VL005") return "This sign-off was already used or has expired, so nothing changed. Start again.";
  if (code === "VL006") return "Your passkey's signature counter did not move forward, which can mean a copied passkey. Nothing was recorded.";
  if (code === "VL007") return "Too many sign-offs were started and not finished. Wait two minutes and start again.";
  if (code === "P0002") return "That proposal or passkey does not exist, so nothing changed.";
  if (code === "42501") return "Your role does not allow this, so nothing changed.";
  return "The database refused this, so nothing changed.";
};

type ProposalJoin = ProposalRow & {
  visit_id: string;
  created_by: string;
  decided_by: string | null;
  decided_credential_label: string | null;
  visits: { service: string; starts_at: string; ends_at: string; status: string; customers: { full_name: string } | null } | null;
};

const PROPOSAL_COLUMNS =
  "id, a2h_request_message_id, rules, evidence, recommendation, status, expires_at, default_outcome, created_at, decided_at, decided_assertion, " +
  "visit_id, requested_starts_at, requested_ends_at, original_starts_at, original_ends_at, created_by, decided_by, decided_credential_label, visits(service, starts_at, ends_at, status, customers(full_name))";

const visitChangeOf = (row: ProposalJoin): ProposalView["visitChange"] => {
  if (row.status !== "pending" || !row.visits) return null;
  if (row.visits.status === "cancelled") return "cancelled";
  const isAsFiled = Date.parse(row.visits.starts_at) === Date.parse(row.original_starts_at) && Date.parse(row.visits.ends_at) === Date.parse(row.original_ends_at);
  return isAsFiled ? null : "moved";
};

const loadProposals = async (session: Session, id?: string): Promise<{ rows: ProposalJoin[]; views: ProposalView[] }> => {
  let query = session.database.from("proposals").select(PROPOSAL_COLUMNS).eq("business_id", session.profile.business.id).order("created_at", { ascending: false }).limit(50);
  if (id) query = query.eq("id", id);
  const [{ data, error }, members] = await Promise.all([query, session.database.from("memberships").select("user_id, display_name")]);
  if (error) throw new Error(`proposals could not be read: ${error.message}`);
  const names = new Map((members.data ?? []).map((member) => [member.user_id as string, member.display_name as string]));
  const rows = (data ?? []) as unknown as ProposalJoin[];
  const views = rows.map((row) => ({
    id: row.id,
    customerName: row.visits?.customers?.full_name ?? "A customer",
    service: row.visits?.service ?? "the visit",
    rules: row.rules,
    evidence: row.evidence,
    recommendation: row.recommendation,
    status: row.status,
    requestedStartsAt: row.requested_starts_at,
    requestedEndsAt: row.requested_ends_at,
    originalStartsAt: row.original_starts_at,
    originalEndsAt: row.original_ends_at,
    visitChange: visitChangeOf(row),
    expiresAt: row.expires_at,
    createdBy: row.created_by,
    filedByName: names.get(row.created_by) ?? "Someone",
    decidedByName: row.decided_by ? (names.get(row.decided_by) ?? null) : null,
    decidedAt: row.decided_at,
    decidedCredentialLabel: row.decided_credential_label,
  }));
  return { rows, views };
};

const ownPasskeys = async (session: Session): Promise<PasskeyRow[]> => {
  const { data } = await session.database
    .from("passkey_credentials")
    .select("id, label, created_at, last_used_at")
    .eq("user_id", session.profile.userId)
    .eq("business_id", session.profile.business.id)
    .is("removed_at", null)
    .order("created_at");
  return (data ?? []) as PasskeyRow[];
};

export const app = new Hono<{ Bindings: Bindings }>();

app.use("*", async (context, next) => {
  const length = Number(context.req.header("content-length") ?? "0");
  if (length > MAX_BODY_BYTES) context.res = context.text("Request body too large", 413);
  else if (context.req.method === "POST" && !sameOrigin(context)) context.res = context.text("Cross-origin post refused", 403);
  else await next();
  context.header("content-security-policy", CONTENT_SECURITY_POLICY);
  context.header("x-content-type-options", "nosniff");
  context.header("referrer-policy", "same-origin");
  context.header("cache-control", "no-store");
});

const page = (context: AppContext, title: string, body: Parameters<typeof layout>[1], session: Session | null, status: 200 | 400 | 403 | 404 | 409 | 500 | 503 = 200) =>
  context.html(
    layout(title, body, session ? { displayName: session.profile.displayName, businessName: session.profile.business.name, otherBusinesses: session.profile.otherBusinesses } : undefined),
    status,
  );

/** The posted form, or an empty one when the body isn't a form. Each handler refuses what's missing. */
const formOf = (context: AppContext): Promise<FormData> => context.req.formData().catch(() => new FormData());

app.notFound((context) => page(context, "Not found", messagePage("Not found", "There is no page at this address."), null, 404));
app.onError((error, context) => {
  console.error(JSON.stringify({ event: "request.failed", message: error.message }));
  return page(context, "Something went wrong", messagePage("Something went wrong", "This page could not be loaded. If you were deciding, open the proposal again to see whether it was recorded."), null, 500);
});

/** Runs a handler with the session, or sends the reader to sign in. */
const withSession = (handler: (context: AppContext, session: Session) => Promise<Response>) => async (context: AppContext) => {
  const session = await sessionOf(context);
  return session ? handler(context, session) : context.redirect("/login", 302);
};

app.get("/styles.css", (context) => context.body(STYLES, 200, { "content-type": "text/css; charset=utf-8" }));
app.get(PASSKEY_SCRIPT_PATH, (context) => context.body(PASSKEY_SCRIPT, 200, { "content-type": "text/javascript; charset=utf-8" }));
app.get("/", (context) => context.redirect("/approvals", 302));
app.get("/login", (context) => page(context, "Sign in", loginPage(), null));

app.post("/login", async (context) => {
  const form = await formOf(context);
  const result = await signIn(context, String(form.get("email") ?? "").trim(), String(form.get("password") ?? ""));
  if (result === "signed_in") return context.redirect("/approvals", 303);
  if (result === "unavailable") return page(context, "Sign in", loginPage("Sign-in is not answering right now, so nothing was checked. Try again in a minute."), null, 503);
  return page(context, "Sign in", loginPage("That email and password did not sign in a supervisor or an admin."), null, 403);
});

app.post(
  "/business",
  withSession(async (context) => {
    chooseBusiness(context, String((await formOf(context)).get("business") ?? ""));
    return context.redirect("/approvals", 303);
  }),
);

app.post("/logout", (context) => {
  signOut(context);
  return context.redirect("/login", 303);
});

app.get(
  "/approvals",
  withSession(async (context, session) => {
    const { views } = await loadProposals(session);
    const config = signoffConfigOf(context.env);
    const notice = config.ready ? "Each decision is confirmed with your passkey." : "Passkey sign-off is not set up on this server.";
    return page(context, "Approvals", approvalsPage(views, session.profile.business.timeZone, notice), session);
  }),
);

/** The proposal page, with the reader's own reason they can't decide, if any. */
const renderProposal = async (context: AppContext, session: Session, id: string, error?: string, status: 200 | 400 | 403 | 409 = 200) => {
  const { views } = await loadProposals(session, id);
  const proposal = views[0];
  if (!proposal) return page(context, "Not found", notFoundBody(), session, 404);
  const blocked = decisionBlock(proposal, session.profile.userId, signoffConfigOf(context.env).ready, (await ownPasskeys(session)).length > 0);
  return page(context, "Proposal", proposalPage(proposal, session.profile.business.timeZone, blocked, error), session, status);
};

const notFoundBody = () => messagePage("Not found", "That proposal does not exist, or it belongs to another business.");

app.get(
  "/approvals/:id",
  withSession(async (context, session) => {
    const id = context.req.param("id") ?? "";
    return UUID.test(id) ? renderProposal(context, session, id) : page(context, "Not found", notFoundBody(), session, 404);
  }),
);

app.post(
  "/approvals/:id/:decision/sign",
  withSession(async (context, session) => {
    const id = context.req.param("id") ?? "";
    const decision = context.req.param("decision") ?? "";
    if (!UUID.test(id) || !isDecision(decision)) return page(context, "Not found", notFoundBody(), session, 404);
    const caller = { userId: session.profile.userId, businessId: session.profile.business.id };
    const begun = await beginDecision(session.database, signoffConfigOf(context.env), caller, id, decision);
    if (!begun.ok) return renderProposal(context, session, id, refusalText(begun.problem), 409);
    const { views } = await loadProposals(session, id);
    return page(context, "Sign off", signoffPage(views[0]!, decision, begun.value, session.profile.business.timeZone), session);
  }),
);

app.post(
  "/approvals/:id/:decision",
  withSession(async (context, session) => {
    const id = context.req.param("id") ?? "";
    const decision = context.req.param("decision") ?? "";
    if (!UUID.test(id) || !isDecision(decision)) return page(context, "Not found", notFoundBody(), session, 404);
    const form = readSignedDecisionForm(await formOf(context));
    if (!form) return renderProposal(context, session, id, "The passkey response was incomplete, so nothing was recorded. Start again.", 400);
    const caller = { userId: session.profile.userId, businessId: session.profile.business.id };
    const result = await finishDecision(session.database, signoffConfigOf(context.env), caller, id, decision, form);
    return result.ok ? context.redirect(`/approvals/${id}`, 303) : renderProposal(context, session, id, refusalText(result.problem), 409);
  }),
);

app.get(
  "/approvals/:id/a2h",
  withSession(async (context, session) => {
    const id = context.req.param("id") ?? "";
    const { rows, views } = UUID.test(id) ? await loadProposals(session, id) : { rows: [], views: [] };
    const proposal = rows[0];
    if (!proposal) return context.json({ error: "not_found" }, 404);
    const { data } = await session.database.from("approval_numbers").select("phone").eq("business_id", session.profile.business.id).limit(1);
    const phone = (data ?? [])[0]?.phone as string | undefined;
    const zone = session.profile.business.timeZone;
    return context.json({
      request: phone
        ? authorizeRequestFor({
            proposal,
            businessName: session.profile.business.name,
            deadlineText: whenText(proposal.expires_at, zone),
            filedByName: views[0]?.filedByName ?? "",
            recipient: { userId: session.profile.userId, phone },
            appOrigin: context.env.APP_ORIGIN ?? new URL(context.req.url).origin,
            now: new Date(),
          })
        : null,
      response: responseFor(proposal),
      status: expiredStatusFor(proposal),
    });
  }),
);

app.get(
  "/passkeys",
  withSession(async (context, session) => {
    const saved = context.req.query("saved");
    const message = saved === "added" ? "Passkey added." : saved === "removed" ? "Passkey removed. It can never sign again." : null;
    return page(context, "Passkeys", passkeysPage(await ownPasskeys(session), session.profile.business.timeZone, message), session);
  }),
);

app.post(
  "/passkeys/register",
  withSession(async (context, session) => {
    const label = String((await formOf(context)).get("label") ?? "").trim().slice(0, 60) || "Passkey";
    const caller = { userId: session.profile.userId, businessId: session.profile.business.id, userName: `${session.profile.email} (${session.profile.business.name})`, displayName: session.profile.displayName };
    const begun = await beginRegistration(session.database, signoffConfigOf(context.env), caller);
    if (!begun.ok) return page(context, "Passkeys", passkeysPage(await ownPasskeys(session), session.profile.business.timeZone, refusalText(begun.problem)), session, 409);
    return page(context, "Add a passkey", registrationPage(begun.value, label), session);
  }),
);

app.post(
  "/passkeys",
  withSession(async (context, session) => {
    const form = readRegistrationForm(await formOf(context));
    const caller = { userId: session.profile.userId, businessId: session.profile.business.id };
    const result = form ? await finishRegistration(session.database, signoffConfigOf(context.env), caller, form) : null;
    if (result?.ok) return context.redirect("/passkeys?saved=added", 303);
    const message = result ? refusalText(result.problem) : "The passkey response was incomplete, so nothing was saved.";
    return page(context, "Passkeys", passkeysPage(await ownPasskeys(session), session.profile.business.timeZone, message), session, 409);
  }),
);

app.post(
  "/passkeys/:id/remove",
  withSession(async (context, session) => {
    const id = context.req.param("id") ?? "";
    const { error } = UUID.test(id) ? await session.database.rpc("passkey_credential_remove", { p_credential: id }) : { error: { code: "P0002", message: "" } };
    if (!error) return context.redirect("/passkeys?saved=removed", 303);
    const message = refusalText({ kind: "database", error });
    return page(context, "Passkeys", passkeysPage(await ownPasskeys(session), session.profile.business.timeZone, message), session, 409);
  }),
);

/** The job plane: applies each passed deadline's default. Throws so a failed run shows in the cron's metrics. */
export const expireDueProposals = async (env: Bindings): Promise<number> => {
  if (!env.SUPABASE_SERVICE_ROLE_KEY) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set, so proposals cannot expire");
  const service = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await service.rpc("proposals_expire_due");
  if (error) throw new Error(`proposals_expire_due failed: ${error.message}`);
  console.log(JSON.stringify({ event: "proposals.expired", count: data }));
  return Number(data);
};
