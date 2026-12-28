// The firm console, a Hono sub-app mounted at /console by src/index.tsx.
//
// It holds to the same two properties as the app router.
//
// 1. The database is the authorization boundary. Every read and every
//    write runs on the signed-in user's own client (the session middleware
//    in src/auth.ts attaches it), so row-level security scopes every row to
//    the user's firm, and the audited functions refuse what a role may not
//    do. The console hides controls a role cannot use, and it never refuses
//    a write on its own: a posted action the page hid goes to the database
//    and comes back as the database's refusal.
// 2. No business rule is written here. Role capability comes from
//    src/domain/roles.ts and the twins beside it, and the view models
//    decide only what to show.
//
// The parent app's middleware runs first: security headers, the body size
// limit, the write rate limit, the same-origin check on posts, and the
// session.

import { Hono } from "hono";
import type { HtmlEscapedString } from "hono/utils/html";

import { isResponse, requireSession, type AppContext, type AppEnvironment, type AuthVariables } from "../auth";
import { isAppointmentAction } from "../domain/appointments";
import { isHandoffAction, type HandoffStatus } from "../domain/handoffs";
import { PROPOSAL_DECISIONS, type ProposalDecision } from "../domain/policy";
import { canReadCostReport, canUseWebApp } from "../domain/roles";
import { loadCostReport, readReportRange } from "../views/costs";
import {
  loadAppointments,
  loadAppointmentsBetween,
  loadA2hRecord,
  loadChannelConversations,
  loadClaims,
  loadFirmPolicy,
  loadHandoffs,
  loadIntelligenceEvents,
  loadNavigationCounts,
  loadPolicyholders,
  loadProposal,
  loadProposals,
  loadReceiptsSince,
  loadRoster,
} from "./data";
import { timeZoneLabel } from "./format";
import { CONSOLE_STYLESHEET, ConsoleShell, MessagePage, type Section } from "./layout";
import { SUPERVISION_ROUTES, registerSupervisionRoutes } from "./supervision/routes";
import { MISSES_ROUTES, registerMissesRoutes } from "./misses/routes";
import { canReadMisses } from "./misses/view-models";
import { loadChanges } from "./changes";
import {
  beginDecision,
  beginRegistration,
  carriesAssertion,
  finishDecision,
  finishRegistration,
  loadColleaguePasskeys,
  loadOwnPasskeys,
  loadOwnTextSetting,
  loadSignoffMode,
  readRegistrationForm,
  readSignedDecisionForm,
  removePasskey,
  saveTextSetting,
  signoffConfigOf,
} from "../approvals/signoff";
import { hasPermission } from "../domain/roles";
import { formatWhen } from "./format";
import { A2hMessagesPage, ApprovalHistoryPage, ApprovalsPage, SignoffPage, type SignoffView } from "./pages/approvals";
import { a2hMessagesFor } from "../approvals/a2h-proposal";
import { PasskeysPage, RegistrationPage } from "./pages/passkeys";
import { AlternativeSignoffPage, AlternativeTimePage } from "./pages/alternative-time";
import {
  approveAlternativeOnSession,
  beginAlternative,
  finishAlternative,
  loadAlternativeTimes,
  readChosenStart,
  readSignedAlternativeForm,
} from "./alternative-time";
import { PASSKEY_SCRIPT, PASSKEY_SCRIPT_PATH } from "./passkey-script";
import { ConversationsPage } from "./pages/conversations";
import { HandoffsPage } from "./pages/handoffs";
import { CostMethodPage } from "./pages/cost-method";
import { LedgerPage } from "./pages/ledger";
import { PoliciesPage } from "./pages/policies";
import { RemindersPage } from "./pages/reminders";
import {
  buildReminders,
  cancelReminder,
  isChannel,
  isConsentSource,
  isReminderTab,
  loadReminderRows,
  recordConsent,
  recordOptOut,
  REMINDER_MESSAGES,
  type ReminderTab,
} from "./reminders";
import { TodayPage } from "./pages/today";
import {
  formValuesOf,
  readPolicyForm,
  readReminderForm,
  reminderValuesOf,
  type PolicyFormValues,
  type ReminderFormValues,
} from "./policy-form";
import type { ProposalRow } from "./rows";
import { CONSOLE_CSS } from "./styles";
import {
  buildApprovalDetail,
  buildApprovals,
  buildConversations,
  buildHandoffs,
  buildPolicies,
  buildToday,
  CONVERSATION_DAYS,
  conversationReadAccess,
  isHandoffStatus,
  RECENT_DAYS,
  sinceDays,
  todayWindow,
  type ApprovalRows,
  type Reader,
} from "./view-models";
import {
  ALTERNATIVE_MESSAGES,
  classifyRemovalProblem,
  classifySignoffProblem,
  DAILY_VISITS_MESSAGES,
  decideProposal,
  REFUSAL_STATUS,
  runAppointmentAction,
  runHandoffAction,
  updateDailyVisits,
  updateFirmPolicy,
  updateReminderSettings,
  type Refusal,
} from "./writes";

type RenderedNode = HtmlEscapedString | Promise<HtmlEscapedString>;

type Status = 200 | 400 | 403 | 404 | 409;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isUuid = (value: string | undefined): value is string => typeof value === "string" && UUID_PATTERN.test(value);

const isDecision = (value: string): value is ProposalDecision => (PROPOSAL_DECISIONS as readonly string[]).includes(value);

const NOT_FOUND_MESSAGE = "This item was not found. The link may be out of date. Return to the list and select it again.";

const AGENT_MESSAGE =
  "This account belongs to the automated scheduling assistant. It cannot use the firm console.";

const TODAY_LINK = { href: "/console", label: "Return to Today" };

const A2H_REFUSAL =
  "Your role does not allow reading a proposal's A2H messages. An admin or a supervisor of your firm can read them.";

const LEDGER_REFUSAL =
  "Your role does not allow reading the ledger. An admin or a supervisor of your firm can read it.";

export type ConsoleOptions = {
  /** The clock. Tests pass a fixed time. */
  now?: () => Date;
};

/** The console's routes, relative to where it is mounted. */
export const CONSOLE_ROUTES = [
  "/console.css",
  "/",
  "/appointments/:id/:action",
  "/passkey.js",
  "/approvals",
  "/approvals/passkeys",
  "/approvals/passkeys/register",
  "/approvals/passkeys/texts",
  "/approvals/passkeys/:id/remove",
  "/approvals/:id",
  "/approvals/:id/a2h",
  "/approvals/:id/alternative",
  "/approvals/:id/alternative/sign",
  "/approvals/:id/:decision/sign",
  "/approvals/:id/:decision",
  "/handoffs",
  "/handoffs/:id/:action",
  "/conversations",
  "/reminders",
  "/reminders/consent",
  "/reminders/opt-out",
  "/reminders/:id/cancel",
  "/policies",
  "/policies/reminders",
  "/policies/daily-visits",
  "/ledger",
  "/ledger/method",
  ...SUPERVISION_ROUTES,
  ...MISSES_ROUTES,
] as const;

export const createConsoleApp = (options: ConsoleOptions = {}) => {
  const now = options.now ?? (() => new Date());
  const consoleApp = new Hono<AppEnvironment>();

  const readerOf = (session: AuthVariables, at: Date): Reader => ({
    userId: session.profile.userId,
    role: session.profile.membership.role,
    timeZone: session.profile.firm.timeZone,
    now: at,
  });

  /** The signed-in session, or the response that replaces the page. */
  const sessionOf = (context: AppContext): AuthVariables | Response => {
    const session = requireSession(context);
    if (isResponse(session)) return session;
    if (!canUseWebApp(session.profile.membership.role)) return context.text(AGENT_MESSAGE, 403);
    return session;
  };

  const render = async (
    context: AppContext,
    session: AuthVariables,
    page: { title: string; section: Section | null; status?: Status },
    node: RenderedNode,
  ): Promise<Response> => {
    const counts = await loadNavigationCounts(session.database, now());
    const shell = (
      <ConsoleShell
        title={page.title}
        section={page.section}
        profile={session.profile}
        counts={counts}
      >
        {node}
      </ConsoleShell>
    );
    return context.html(`<!doctype html>${await shell}`, page.status ?? 200);
  };

  const message = (
    context: AppContext,
    session: AuthVariables,
    section: Section | null,
    status: Status,
    title: string,
    text: string,
    back?: { href: string; label: string },
  ) => render(context, session, { title, section, status }, <MessagePage title={title} message={text} back={back} />);

  const notFound = (context: AppContext, session: AuthVariables, section: Section | null, back: string) =>
    message(context, session, section, 404, "Not found", NOT_FOUND_MESSAGE, { href: back, label: "Return to the list" });

  // ---------------------------------------------------------- stylesheet

  consoleApp.get("/console.css", (context) =>
    context.body(CONSOLE_CSS, 200, { "content-type": "text/css; charset=utf-8" }),
  );

  // The console's one script. Same origin, so script-src 'self' allows it.
  consoleApp.get(PASSKEY_SCRIPT_PATH.slice("/console".length), (context) =>
    context.body(PASSKEY_SCRIPT, 200, { "content-type": "text/javascript; charset=utf-8" }),
  );

  // ---------------------------------------------------------- today

  const renderToday = async (context: AppContext, session: AuthVariables, error?: { status: Status; text: string }) => {
    const at = now();
    const reader = readerOf(session, at);
    const window = todayWindow(at, reader.timeZone);
    const since = sinceDays(at, RECENT_DAYS);
    const database = session.database;
    const [roster, windowAppointments, proposals, handoffs, receipts, policy] = await Promise.all([
      loadRoster(database),
      loadAppointmentsBetween(database, window.from, window.until),
      loadProposals(database),
      loadHandoffs(database),
      loadReceiptsSince(database, since),
      loadFirmPolicy(database),
    ]);
    const known = new Set(windowAppointments.map((appointment) => appointment.id));
    const proposalAppointments = await loadAppointments(
      database,
      proposals.map((proposal) => proposal.appointment_id).filter((id) => !known.has(id)),
    );
    const appointments = [...windowAppointments, ...proposalAppointments];
    const claims = await loadClaims(database, [
      ...appointments.map((appointment) => appointment.claim_id),
      ...handoffs.flatMap((handoff) => (handoff.claim_id ? [handoff.claim_id] : [])),
    ]);
    // Every role that may see a visit sees who or what changed it, through
    // appointment_changes. The audit trail itself stays admin-only.
    const [policyholders, changes] = await Promise.all([
      loadPolicyholders(database, [
        ...claims.map((claim) => claim.policyholder_id),
        ...handoffs.flatMap((handoff) => (handoff.policyholder_id ? [handoff.policyholder_id] : [])),
      ]),
      loadChanges(database, windowAppointments.map((appointment) => appointment.id)),
    ]);
    const model = buildToday(
      { roster, appointments, claims, policyholders, proposals, handoffs, receipts, changes, policy },
      reader,
    );
    return render(
      context,
      session,
      { title: "Today", section: "today", status: error?.status ?? 200 },
      <TodayPage
        firmName={session.profile.firm.name}
        zoneLabel={timeZoneLabel(reader.timeZone, at)}
        model={model}
        flash={context.req.query("saved")}
        error={error?.text}
      />,
    );
  };

  consoleApp.get("/", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    return renderToday(context, session);
  });

  consoleApp.post("/appointments/:id/:action", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const appointmentId = context.req.param("id");
    const action = context.req.param("action");
    if (!isUuid(appointmentId) || !isAppointmentAction(action)) return notFound(context, session, "today", "/console");
    const result = await runAppointmentAction(session.database, appointmentId, action);
    if (result.ok) return context.redirect(`/console?saved=${action}`, 303);
    if (result.refusal.kind === "missing") return notFound(context, session, "today", "/console");
    return renderToday(context, session, { status: REFUSAL_STATUS[result.refusal.kind], text: result.refusal.message });
  });

  // ---------------------------------------------------------- approvals

  const loadApprovalRows = async (session: AuthVariables, extra: ProposalRow | null = null): Promise<ApprovalRows> => {
    const database = session.database;
    const [roster, listed] = await Promise.all([loadRoster(database), loadProposals(database)]);
    const proposals = extra && !listed.some((proposal) => proposal.id === extra.id) ? [...listed, extra] : listed;
    const appointments = await loadAppointments(database, proposals.map((proposal) => proposal.appointment_id));
    const claims = await loadClaims(database, appointments.map((appointment) => appointment.claim_id));
    const policyholders = await loadPolicyholders(database, claims.map((claim) => claim.policyholder_id));
    return { roster, proposals, appointments, claims, policyholders };
  };

  // The configuration comes from the Worker's bindings only, never from the request.
  const configOf = (context: AppContext) => signoffConfigOf(context.env);

  const problemOf = (context: AppContext) => {
    const config = configOf(context);
    return config.ready ? null : config.problem;
  };

  const callerOf = (session: AuthVariables) => ({ userId: session.profile.userId, firmId: session.profile.firm.id });

  const signoffViewOf = async (context: AppContext, session: AuthVariables): Promise<SignoffView> => {
    const [mode, passkeys] = await Promise.all([
      loadSignoffMode(session.database),
      loadOwnPasskeys(session.database, session.profile.userId),
    ]);
    return { mode, problem: problemOf(context), hasPasskey: passkeys.length > 0 };
  };

  const renderApprovalDetail = async (
    context: AppContext,
    session: AuthVariables,
    proposalId: string,
    error?: { status: Status; text: string },
  ) => {
    const reader = readerOf(session, now());
    const proposal = await loadProposal(session.database, proposalId);
    if (!proposal) return notFound(context, session, "approvals", "/console/approvals");
    const [rows, policy, signoff] = await Promise.all([
      loadApprovalRows(session, proposal),
      loadFirmPolicy(session.database),
      signoffViewOf(context, session),
    ]);
    const detail = buildApprovalDetail(proposal, { ...rows, policy }, reader);
    return render(
      context,
      session,
      { title: `Approvals, ${detail.title}`, section: "approvals", status: error?.status ?? 200 },
      <ApprovalsPage model={buildApprovals(rows, reader)} detail={detail} signoff={signoff} error={error?.text} />,
    );
  };

  consoleApp.get("/approvals", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const reader = readerOf(session, now());
    const model = buildApprovals(await loadApprovalRows(session), reader);
    if (context.req.query("view") === "history") {
      return render(context, session, { title: "Approval history", section: "approvals" }, <ApprovalHistoryPage model={model} />);
    }
    const signoff = await signoffViewOf(context, session);
    return render(
      context,
      session,
      { title: "Approvals", section: "approvals" },
      <ApprovalsPage model={model} detail={null} signoff={signoff} flash={context.req.query("saved")} />,
    );
  });

  // ---------------------------------------------------------- passkeys and texts
  // Registered before /approvals/:id so these static paths win.

  const renderPasskeys = async (context: AppContext, session: AuthVariables, error?: { status: Status; text: string }) => {
    const userId = session.profile.userId;
    const [mode, passkeys, colleagues, roster, textSetting] = await Promise.all([
      loadSignoffMode(session.database),
      loadOwnPasskeys(session.database, userId),
      loadColleaguePasskeys(session.database, userId),
      loadRoster(session.database),
      loadOwnTextSetting(session.database),
    ]);
    const nameOf = (id: string) => roster.find((member) => member.user_id === id)?.display_name ?? "A former member";
    return render(
      context,
      session,
      { title: "Passkeys and texts", section: "approvals", status: error?.status ?? 200 },
      <PasskeysPage
        mode={mode}
        problem={problemOf(context)}
        canDecide={hasPermission(session.profile.membership.role, "proposals.decide")}
        passkeys={passkeys}
        colleaguePasskeys={colleagues.map((passkey) => ({ ...passkey, ownerName: nameOf(passkey.user_id) }))}
        textSetting={textSetting}
        timeZone={session.profile.firm.timeZone}
        flash={context.req.query("saved")}
        error={error?.text}
      />,
    );
  };

  consoleApp.get("/approvals/passkeys", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    return renderPasskeys(context, session);
  });

  consoleApp.post("/approvals/passkeys/register", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const form = await context.req.formData();
    const label = String(form.get("label") ?? "").replace(/\s+/g, " ").trim().slice(0, 60) || "Passkey";
    const begun = await beginRegistration(session.database, configOf(context), {
      ...callerOf(session),
      userName: session.profile.email ?? session.profile.membership.displayName,
      displayName: session.profile.membership.displayName,
    });
    if (!begun.ok) {
      const refusal = classifySignoffProblem(begun.problem);
      if (refusal.kind === "missing") return notFound(context, session, "approvals", "/console/approvals/passkeys");
      return renderPasskeys(context, session, { status: REFUSAL_STATUS[refusal.kind], text: refusal.message });
    }
    return render(context, session, { title: "Add a passkey", section: "approvals" }, <RegistrationPage ceremony={begun.value} label={label} />);
  });

  consoleApp.post("/approvals/passkeys", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const form = readRegistrationForm(await context.req.formData());
    const result = form
      ? await finishRegistration(session.database, configOf(context), callerOf(session), form)
      : ({ ok: false, problem: { kind: "malformed" } } as const);
    if (result.ok) return context.redirect("/console/approvals/passkeys?saved=passkey", 303);
    const refusal = classifySignoffProblem(result.problem);
    if (refusal.kind === "missing") return notFound(context, session, "approvals", "/console/approvals/passkeys");
    return renderPasskeys(context, session, { status: REFUSAL_STATUS[refusal.kind], text: refusal.message });
  });

  // Removes a passkey. The database allows the owner and an admin of the
  // firm, and refuses everyone else, whatever the page showed.
  consoleApp.post("/approvals/passkeys/:id/remove", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const passkeyId = context.req.param("id");
    if (!isUuid(passkeyId)) return notFound(context, session, "approvals", "/console/approvals/passkeys");
    const result = await removePasskey(session.database, passkeyId);
    if (result.ok) return context.redirect("/console/approvals/passkeys?saved=passkey_removed", 303);
    const refusal = classifyRemovalProblem(result.problem);
    if (refusal.kind === "missing") return notFound(context, session, "approvals", "/console/approvals/passkeys");
    return renderPasskeys(context, session, { status: REFUSAL_STATUS[refusal.kind], text: refusal.message });
  });

  consoleApp.post("/approvals/passkeys/texts", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const form = await context.req.formData();
    const phone = String(form.get("phone") ?? "").replace(/[\s().-]/g, "");
    const result = await saveTextSetting(session.database, session.profile, { phone, enabled: form.get("enabled") === "on" });
    if (result.ok) return context.redirect("/console/approvals/passkeys?saved=texts", 303);
    const refusal = classifySignoffProblem(result.problem);
    if (refusal.kind === "missing") return notFound(context, session, "approvals", "/console/approvals/passkeys");
    return renderPasskeys(context, session, { status: REFUSAL_STATUS[refusal.kind], text: refusal.message });
  });

  // ---------------------------------------------------------- one proposal

  consoleApp.get("/approvals/:id", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const proposalId = context.req.param("id");
    if (!isUuid(proposalId)) return notFound(context, session, "approvals", "/console/approvals");
    return renderApprovalDetail(context, session, proposalId);
  });

  // A settled proposal's A2H request and response, built from what the
  // database stored. proposal_a2h_record answers admins and supervisors of
  // the proposal's firm only, so the page needs no role check of its own.
  consoleApp.get("/approvals/:id/a2h", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const proposalId = context.req.param("id");
    if (!isUuid(proposalId)) return notFound(context, session, "approvals", "/console/approvals");
    const read = await loadA2hRecord(session.database, proposalId);
    if (!read.ok) {
      if (read.code === "P0002") return notFound(context, session, "approvals", "/console/approvals");
      return message(context, session, "approvals", 403, "A2H messages", A2H_REFUSAL, {
        href: `/console/approvals/${proposalId}`,
        label: "Return to the proposal",
      });
    }
    const config = configOf(context);
    const appOrigin = config.ready ? config.relyingParty.origin : new URL(context.req.url).origin;
    const messages = a2hMessagesFor(read.record, appOrigin);
    const decided = await loadProposal(session.database, proposalId);
    const title = `filed ${formatWhen(read.record.created_at, session.profile.firm.timeZone)}`;
    return render(
      context,
      session,
      { title: "A2H messages", section: "approvals" },
      <A2hMessagesPage
        title={title}
        proposalId={proposalId}
        messages={messages}
        publicKey={messages.response ? read.record.credential : null}
        approvedInstead={Boolean(decided?.approved_starts_at)}
      />,
    );
  });

  // ---------------------------------------------------------- a different time
  // Registered before /approvals/:id/:decision so these paths win.

  const renderAlternative = async (
    context: AppContext,
    session: AuthVariables,
    proposalId: string,
    error?: { status: Status; text: string },
  ) => {
    const at = now();
    const reader = readerOf(session, at);
    const proposal = await loadProposal(session.database, proposalId);
    if (!proposal) return notFound(context, session, "approvals", "/console/approvals");
    const [rows, policy, signoff] = await Promise.all([
      loadApprovalRows(session, proposal),
      loadFirmPolicy(session.database),
      signoffViewOf(context, session),
    ]);
    const detail = buildApprovalDetail(proposal, { ...rows, policy }, reader);
    const appointment = rows.appointments.find((row) => row.id === proposal.appointment_id);
    const times =
      detail.alternativeHref && appointment
        ? await loadAlternativeTimes(session.database, { proposal, appointment, policy, timeZone: reader.timeZone, now: at })
        : [];
    return render(
      context,
      session,
      { title: `Approve a different time, ${detail.title}`, section: "approvals", status: error?.status ?? 200 },
      <AlternativeTimePage detail={detail} times={times} timeZone={reader.timeZone} signoff={signoff} error={error?.text} />,
    );
  };

  const refusedAlternative = (context: AppContext, session: AuthVariables, proposalId: string, refusal: Refusal) =>
    refusal.kind === "missing"
      ? notFound(context, session, "approvals", "/console/approvals")
      : renderAlternative(context, session, proposalId, { status: REFUSAL_STATUS[refusal.kind], text: refusal.message });

  consoleApp.get("/approvals/:id/alternative", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const proposalId = context.req.param("id");
    if (!isUuid(proposalId)) return notFound(context, session, "approvals", "/console/approvals");
    return renderAlternative(context, session, proposalId);
  });

  // Starts a passkey approval of one different time: the database checks
  // the time against its fixed limits and issues a single-use challenge
  // bound to this proposal, the reader, the firm, and that exact time.
  consoleApp.post("/approvals/:id/alternative/sign", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const proposalId = context.req.param("id");
    if (!isUuid(proposalId)) return notFound(context, session, "approvals", "/console/approvals");
    const startsAt = readChosenStart(await context.req.formData());
    if (!startsAt) return renderAlternative(context, session, proposalId, { status: 400, text: ALTERNATIVE_MESSAGES.unreadable });
    const begun = await beginAlternative(session.database, configOf(context), callerOf(session), proposalId, startsAt);
    if (!begun.ok) return refusedAlternative(context, session, proposalId, classifySignoffProblem(begun.problem));
    const reader = readerOf(session, now());
    const proposal = await loadProposal(session.database, proposalId);
    if (!proposal) return notFound(context, session, "approvals", "/console/approvals");
    const [rows, policy] = await Promise.all([loadApprovalRows(session, proposal), loadFirmPolicy(session.database)]);
    const detail = buildApprovalDetail(proposal, { ...rows, policy }, reader);
    return render(
      context,
      session,
      { title: `Sign off, ${detail.title}`, section: "approvals" },
      <AlternativeSignoffPage
        detail={detail}
        ceremony={begun.value}
        timeZone={reader.timeZone}
        expiresLabel={formatWhen(begun.value.expiresAt, reader.timeZone)}
      />,
    );
  });

  // Approves a different time. With a passkey assertion it goes through
  // proposal_approve_alternative_signed. Without one it goes to
  // proposal_approve_alternative, which the database refuses unless the
  // firm has session sign-off turned on.
  consoleApp.post("/approvals/:id/alternative", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const proposalId = context.req.param("id");
    if (!isUuid(proposalId)) return notFound(context, session, "approvals", "/console/approvals");
    const form = await context.req.formData();
    if (carriesAssertion(form)) {
      const signed = readSignedAlternativeForm(form);
      const result = signed
        ? await finishAlternative(session.database, configOf(context), callerOf(session), proposalId, signed)
        : ({ ok: false, problem: { kind: "malformed" } } as const);
      if (result.ok) return context.redirect("/console/approvals?saved=approve_alternative", 303);
      return refusedAlternative(context, session, proposalId, classifySignoffProblem(result.problem));
    }
    const startsAt = readChosenStart(form);
    if (!startsAt) return renderAlternative(context, session, proposalId, { status: 400, text: ALTERNATIVE_MESSAGES.unreadable });
    const result = await approveAlternativeOnSession(session.database, proposalId, startsAt);
    if (result.ok) return context.redirect("/console/approvals?saved=approve_alternative", 303);
    return refusedAlternative(context, session, proposalId, classifySignoffProblem(result.problem));
  });

  // Starts a passkey decision: the database issues a single-use challenge
  // bound to this proposal, this decision, the firm, and the reader.
  consoleApp.post("/approvals/:id/:decision/sign", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const proposalId = context.req.param("id");
    const decision = context.req.param("decision");
    if (!isUuid(proposalId) || !isDecision(decision)) return notFound(context, session, "approvals", "/console/approvals");
    const begun = await beginDecision(session.database, configOf(context), callerOf(session), proposalId, decision);
    if (!begun.ok) return refusedDecision(context, session, proposalId, classifySignoffProblem(begun.problem));
    const reader = readerOf(session, now());
    const proposal = await loadProposal(session.database, proposalId);
    if (!proposal) return notFound(context, session, "approvals", "/console/approvals");
    const [rows, policy] = await Promise.all([loadApprovalRows(session, proposal), loadFirmPolicy(session.database)]);
    const detail = buildApprovalDetail(proposal, { ...rows, policy }, reader);
    return render(
      context,
      session,
      { title: `Sign off, ${detail.title}`, section: "approvals" },
      <SignoffPage
        detail={detail}
        decision={decision}
        ceremony={begun.value}
        expiresLabel={formatWhen(begun.value.expiresAt, reader.timeZone)}
      />,
    );
  });

  // A decision. With a passkey assertion it goes through
  // proposal_decide_signed. Without one it goes to proposal_decide, which
  // the database refuses unless the firm has session sign-off turned on.
  consoleApp.post("/approvals/:id/:decision", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const proposalId = context.req.param("id");
    const decision = context.req.param("decision");
    if (!isUuid(proposalId) || !isDecision(decision)) return notFound(context, session, "approvals", "/console/approvals");
    const form = await context.req.formData();
    if (carriesAssertion(form)) {
      const signed = readSignedDecisionForm(form);
      const result = signed
        ? await finishDecision(session.database, configOf(context), callerOf(session), proposalId, decision, signed)
        : ({ ok: false, problem: { kind: "malformed" } } as const);
      if (result.ok) return context.redirect(`/console/approvals?saved=${decision}`, 303);
      return refusedDecision(context, session, proposalId, classifySignoffProblem(result.problem));
    }
    const result = await decideProposal(session.database, proposalId, decision);
    if (result.ok) return context.redirect(`/console/approvals?saved=${decision}`, 303);
    return refusedDecision(context, session, proposalId, result.refusal);
  });

  const refusedDecision = (context: AppContext, session: AuthVariables, proposalId: string, refusal: Refusal) =>
    refusal.kind === "missing"
      ? notFound(context, session, "approvals", "/console/approvals")
      : renderApprovalDetail(context, session, proposalId, { status: REFUSAL_STATUS[refusal.kind], text: refusal.message });

  // ---------------------------------------------------------- handoffs

  const renderHandoffs = async (
    context: AppContext,
    session: AuthVariables,
    tab: HandoffStatus,
    error?: { status: Status; text: string },
  ) => {
    const reader = readerOf(session, now());
    const database = session.database;
    const [roster, handoffs] = await Promise.all([loadRoster(database), loadHandoffs(database)]);
    const claims = await loadClaims(database, handoffs.flatMap((handoff) => (handoff.claim_id ? [handoff.claim_id] : [])));
    const policyholders = await loadPolicyholders(
      database,
      handoffs.flatMap((handoff) => (handoff.policyholder_id ? [handoff.policyholder_id] : [])),
    );
    const model = buildHandoffs({ roster, handoffs, claims, policyholders }, tab, reader);
    return render(
      context,
      session,
      { title: "Handoffs", section: "handoffs", status: error?.status ?? 200 },
      <HandoffsPage model={model} flash={context.req.query("saved")} error={error?.text} />,
    );
  };

  const OPEN_TAB: HandoffStatus = "open";

  consoleApp.get("/handoffs", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const requested = context.req.query("status");
    return renderHandoffs(context, session, isHandoffStatus(requested) ? requested : OPEN_TAB);
  });

  consoleApp.post("/handoffs/:id/:action", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const handoffId = context.req.param("id");
    const action = context.req.param("action");
    if (!isUuid(handoffId) || !isHandoffAction(action)) return notFound(context, session, "handoffs", "/console/handoffs");
    const result = await runHandoffAction(session.database, handoffId, action);
    if (result.ok) return context.redirect(`/console/handoffs?saved=${action}`, 303);
    if (result.refusal.kind === "missing") return notFound(context, session, "handoffs", "/console/handoffs");
    return renderHandoffs(context, session, OPEN_TAB, {
      status: REFUSAL_STATUS[result.refusal.kind],
      text: result.refusal.message,
    });
  });

  // ---------------------------------------------------------- conversations

  consoleApp.get("/conversations", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const at = now();
    const reader = readerOf(session, at);
    const access = conversationReadAccess(reader.role);
    const since = sinceDays(at, CONVERSATION_DAYS);
    const database = session.database;
    const [receipts, handoffs, records, intelligence] = await Promise.all([
      loadReceiptsSince(database, since),
      loadHandoffs(database),
      access.records ? loadChannelConversations(database, since) : Promise.resolve([]),
      access.intelligence ? loadIntelligenceEvents(database) : Promise.resolve([]),
    ]);
    const appointments = await loadAppointments(
      database,
      receipts.flatMap((receipt) => (receipt.claim_id === null && receipt.appointment_id ? [receipt.appointment_id] : [])),
    );
    const claims = await loadClaims(database, [
      ...receipts.flatMap((receipt) => (receipt.claim_id ? [receipt.claim_id] : [])),
      ...appointments.map((appointment) => appointment.claim_id),
    ]);
    const policyholders = await loadPolicyholders(database, [
      ...claims.map((claim) => claim.policyholder_id),
      ...records.flatMap((record) => (record.policyholder_id ? [record.policyholder_id] : [])),
    ]);
    const model = buildConversations(
      { receipts, appointments, claims, policyholders, handoffs, records, intelligence },
      reader,
    );
    return render(
      context,
      session,
      { title: "Conversations", section: "conversations" },
      <ConversationsPage
        model={model}
        days={CONVERSATION_DAYS}
        showMethodLink={canReadCostReport(reader.role)}
        showMisses={canReadMisses(reader.role)}
        flash={context.req.query("saved")}
      />,
    );
  });

  // ---------------------------------------------------------- supervision

  registerSupervisionRoutes(consoleApp, { sessionOf, render, message, notFound, now });

  // ---------------------------------------------------------- misses, a part of Conversations

  registerMissesRoutes(consoleApp, { sessionOf, render, message, notFound, now });

  // ---------------------------------------------------------- policies

  const renderPolicies = async (
    context: AppContext,
    session: AuthVariables,
    posted?: { values?: PolicyFormValues; reminderValues?: ReminderFormValues; dailyVisits?: string; status: Status; text: string },
  ) => {
    const reader = readerOf(session, now());
    const policy = await loadFirmPolicy(session.database);
    const model = policy ? buildPolicies(policy, reader) : null;
    const form = posted?.values ?? (policy ? formValuesOf(policy) : null);
    const reminderForm = posted?.reminderValues ?? (policy ? reminderValuesOf(policy) : null);
    return render(
      context,
      session,
      { title: "Policies", section: "policies", status: posted?.status ?? 200 },
      <PoliciesPage
        firmName={session.profile.firm.name}
        model={model}
        form={form}
        reminderForm={reminderForm}
        dailyVisits={posted?.dailyVisits ?? (policy ? String(policy.adjuster_daily_visits) : null)}
        flash={context.req.query("saved")}
        error={posted?.text}
      />,
    );
  };

  consoleApp.get("/policies", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    return renderPolicies(context, session);
  });

  consoleApp.post("/policies", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const reading = readPolicyForm(await context.req.formData());
    if (!reading.ok) return renderPolicies(context, session, { values: reading.values, status: 400, text: reading.message });
    const result = await updateFirmPolicy(session.database, session.profile, reading.update);
    if (result.ok) return context.redirect("/console/policies?saved=policy", 303);
    const text = result.refusal.kind === "missing" ? NOT_FOUND_MESSAGE : result.refusal.message;
    return renderPolicies(context, session, {
      values: reading.values,
      status: REFUSAL_STATUS[result.refusal.kind],
      text,
    });
  });

  consoleApp.post("/policies/reminders", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const reading = readReminderForm(await context.req.formData());
    if (!reading.ok) return renderPolicies(context, session, { reminderValues: reading.values, status: 400, text: reading.message });
    const result = await updateReminderSettings(session.database, session.profile, reading.update);
    if (result.ok) return context.redirect("/console/policies?saved=reminder_settings", 303);
    const text = result.refusal.kind === "missing" ? NOT_FOUND_MESSAGE : result.refusal.message;
    return renderPolicies(context, session, {
      reminderValues: reading.values,
      status: REFUSAL_STATUS[result.refusal.kind],
      text,
    });
  });

  // Admins set the visits per adjuster per day. The database checks the
  // role (firm.administer) and the fixed range, and writes the audit row.
  consoleApp.post("/policies/daily-visits", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const raw = String((await context.req.formData()).get("visits") ?? "").trim();
    const visits = /^[0-9]{1,3}$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isInteger(visits)) {
      return renderPolicies(context, session, { dailyVisits: raw, status: 400, text: DAILY_VISITS_MESSAGES.range });
    }
    const result = await updateDailyVisits(session.database, session.profile, visits);
    if (result.ok) return context.redirect("/console/policies?saved=daily_visits", 303);
    const text = result.refusal.kind === "missing" ? NOT_FOUND_MESSAGE : result.refusal.message;
    return renderPolicies(context, session, { dailyVisits: raw, status: REFUSAL_STATUS[result.refusal.kind], text });
  });

  // ---------------------------------------------------------- reminders

  const renderReminders = async (
    context: AppContext,
    session: AuthVariables,
    tab: ReminderTab,
    error?: { status: Status; text: string },
  ) => {
    const reader = readerOf(session, now());
    const rows = await loadReminderRows(session.database);
    return render(
      context,
      session,
      { title: "Reminders", section: "reminders", status: error?.status ?? 200 },
      <RemindersPage model={buildReminders(rows, tab, reader)} flash={context.req.query("saved")} error={error?.text} />,
    );
  };

  consoleApp.get("/reminders", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const requested = context.req.query("tab");
    return renderReminders(context, session, isReminderTab(requested) ? requested : "waiting");
  });

  /** A refused reminder write: missing reads as not found, anything else is shown on the page. */
  const refusedReminderWrite = (context: AppContext, session: AuthVariables, refusal: Refusal) =>
    refusal.kind === "missing"
      ? notFound(context, session, "reminders", "/console/reminders")
      : renderReminders(context, session, "waiting", { status: REFUSAL_STATUS[refusal.kind], text: refusal.message });

  consoleApp.post("/reminders/consent", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const form = await context.req.formData();
    const policyholderId = form.get("policyholder_id");
    const channel = form.get("channel");
    const source = form.get("source");
    if (typeof policyholderId !== "string" || !isUuid(policyholderId) || !isChannel(channel) || !isConsentSource(source)) {
      return renderReminders(context, session, "waiting", { status: 400, text: REMINDER_MESSAGES.invalid });
    }
    const result = await recordConsent(session.database, { policyholderId, channel, source });
    if (result.ok) return context.redirect("/console/reminders?saved=consent", 303);
    return refusedReminderWrite(context, session, result.refusal);
  });

  consoleApp.post("/reminders/opt-out", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const form = await context.req.formData();
    const policyholderId = form.get("policyholder_id");
    const channel = form.get("channel");
    if (typeof policyholderId !== "string" || !isUuid(policyholderId) || !isChannel(channel)) {
      return renderReminders(context, session, "waiting", { status: 400, text: REMINDER_MESSAGES.invalid });
    }
    const result = await recordOptOut(session.database, { policyholderId, channel });
    if (result.ok) return context.redirect("/console/reminders?saved=opt_out", 303);
    return refusedReminderWrite(context, session, result.refusal);
  });

  consoleApp.post("/reminders/:id/cancel", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const reminderId = context.req.param("id");
    if (!isUuid(reminderId)) return notFound(context, session, "reminders", "/console/reminders");
    const result = await cancelReminder(session.database, reminderId);
    if (result.ok) return context.redirect("/console/reminders?saved=reminder_cancelled", 303);
    return refusedReminderWrite(context, session, result.refusal);
  });

  // ---------------------------------------------------------- ledger

  consoleApp.get("/ledger", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    if (!canReadCostReport(session.profile.membership.role)) {
      return message(context, session, "ledger", 403, "Ledger", LEDGER_REFUSAL, TODAY_LINK);
    }
    const reading = readReportRange(
      { from: context.req.query("from"), to: context.req.query("to") },
      now(),
      session.profile.firm.timeZone,
    );
    const report = await loadCostReport(session.database, session.profile, reading.range);
    if (report === "forbidden") return message(context, session, "ledger", 403, "Ledger", LEDGER_REFUSAL, TODAY_LINK);
    return render(
      context,
      session,
      { title: "Ledger", section: "ledger", status: reading.ok ? 200 : 400 },
      <LedgerPage
        firmName={session.profile.firm.name}
        range={reading.range}
        report={report}
        error={reading.ok ? undefined : reading.error}
      />,
    );
  });

  consoleApp.get("/ledger/method", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    if (!canReadCostReport(session.profile.membership.role)) {
      return message(context, session, "ledger", 403, "Ledger", LEDGER_REFUSAL, TODAY_LINK);
    }
    return render(context, session, { title: "How cost estimates work", section: "ledger" }, <CostMethodPage />);
  });

  return consoleApp;
};

/** The console as src/index.tsx mounts it, on the real clock. */
export const consoleApp = createConsoleApp();

export { CONSOLE_STYLESHEET };
