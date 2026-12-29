// The Supervision section's routes, registered on the console's sub-app by
// src/console/router.tsx with its own helpers, so they share its session,
// shell, and refusal pages. Every read and write runs on the signed-in
// person's own client. The pages hide controls a role can't use, and a
// posted ruling or withdrawal goes to the database whatever the page showed.

import type { Hono } from "hono";
import type { HtmlEscapedString } from "hono/utils/html";

import { isResponse, type AppContext, type AppEnvironment, type AuthVariables } from "../../auth";
import { canReadAuditLog, canReadSupervision } from "../../domain/roles";
import { loadClaims, loadPolicyholders, loadRoster } from "../data";
import type { Section } from "../layout";
import { REFUSAL_STATUS } from "../writes";
import { loadFlag, loadFlagRecords, loadFlags, loadGuidance, loadGuidanceNotes, loadRulings, loadRulingsById } from "./data";
import { FlagDetailPage, GuidancePage, SupervisionPage } from "./pages";
import {
  EMPTY_RULING_FORM,
  buildFlagDetail,
  buildGuidance,
  buildSupervision,
  readRaiseFlagForm,
  readRulingForm,
  type RulingFormValues,
  type SupervisionReader,
} from "./view-models";
import { SUPERVISION_MESSAGES, raiseFlag, ruleOnFlag, withdrawGuidance } from "./writes";

type Status = 200 | 400 | 403 | 404 | 409;

type RenderedNode = HtmlEscapedString | Promise<HtmlEscapedString>;

/** The console's helpers the routes reuse. */
export type SupervisionRouteHelpers = {
  sessionOf: (context: AppContext) => AuthVariables | Response;
  render: (context: AppContext, session: AuthVariables, page: { title: string; section: Section | null; status?: Status }, node: RenderedNode) => Promise<Response>;
  message: (
    context: AppContext,
    session: AuthVariables,
    section: Section | null,
    status: Status,
    title: string,
    text: string,
    back?: { href: string; label: string },
  ) => Promise<Response>;
  notFound: (context: AppContext, session: AuthVariables, section: Section | null, back: string) => Promise<Response>;
  now: () => Date;
};

export const SUPERVISION_ROUTES = [
  "/supervision",
  "/supervision/guidance",
  "/supervision/guidance/:id/withdraw",
  "/supervision/flags/:id",
  "/supervision/flags/:id/rule",
  "/conversations/flag",
] as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const READ_REFUSAL = "Your role does not allow reading supervision flags. A supervisor or an admin of your firm reads and rules on them.";

const BACK = { href: "/console/supervision", label: "Return to Supervision" };

export const registerSupervisionRoutes = (consoleApp: Hono<AppEnvironment>, helpers: SupervisionRouteHelpers): void => {
  const { sessionOf, render, message, notFound, now } = helpers;

  const readerOf = (session: AuthVariables): SupervisionReader => ({
    userId: session.profile.userId,
    role: session.profile.membership.role,
    timeZone: session.profile.firm.timeZone,
    now: now(),
  });

  consoleApp.get("/supervision", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    if (!canReadSupervision(session.profile.membership.role)) return message(context, session, "supervision", 403, "Supervision", READ_REFUSAL);
    const database = session.database;
    const [flags, roster] = await Promise.all([loadFlags(database), loadRoster(database)]);
    const [rulings, policyholders, claims] = await Promise.all([
      loadRulings(database, flags.map((flag) => flag.id)),
      loadPolicyholders(database, flags.flatMap((flag) => (flag.policyholder_id ? [flag.policyholder_id] : []))),
      loadClaims(database, flags.flatMap((flag) => (flag.claim_id ? [flag.claim_id] : []))),
    ]);
    const model = buildSupervision({ flags, rulings, roster, policyholders, claims }, readerOf(session));
    return render(context, session, { title: "Supervision", section: "supervision" }, <SupervisionPage model={model} flash={context.req.query("saved")} />);
  });

  const renderFlag = async (
    context: AppContext,
    session: AuthVariables,
    flagId: string,
    posted?: { status: Status; text: string; values: RulingFormValues; ruledSince?: boolean },
  ) => {
    const database = session.database;
    const flag = await loadFlag(database, flagId);
    if (!flag) return notFound(context, session, "supervision", "/console/supervision");
    const reader = readerOf(session);
    const [rulings, guidance, roster, records] = await Promise.all([
      loadRulings(database, [flag.id]),
      loadGuidance(database),
      loadRoster(database),
      loadFlagRecords(database, flag, { readAudit: canReadAuditLog(reader.role) }),
    ]);
    const model = buildFlagDetail({ flag, rulings, guidance, roster, records }, reader);
    // A form sent twice is refused like an outdated one, and the ruling in force is the reader's own.
    const isOwn = rulings.some((ruling) => ruling.superseded_by === null && ruling.decided_by === reader.userId);
    const error = posted?.ruledSince && isOwn ? SUPERVISION_MESSAGES.ruledByYou : posted?.text;
    return render(
      context,
      session,
      { title: `Supervision, ${model.title}`, section: "supervision", status: posted?.status ?? 200 },
      <FlagDetailPage model={model} form={posted?.values ?? EMPTY_RULING_FORM} flash={context.req.query("saved")} error={error} />,
    );
  };

  consoleApp.get("/supervision/flags/:id", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    if (!canReadSupervision(session.profile.membership.role)) return message(context, session, "supervision", 403, "Supervision", READ_REFUSAL);
    const flagId = context.req.param("id");
    if (!UUID_PATTERN.test(flagId)) return notFound(context, session, "supervision", "/console/supervision");
    return renderFlag(context, session, flagId);
  });

  // A ruling goes to supervision_rule_if_unchanged whatever the page showed, so a role
  // that may not rule meets the database's refusal.
  consoleApp.post("/supervision/flags/:id/rule", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const flagId = context.req.param("id");
    if (!UUID_PATTERN.test(flagId)) return notFound(context, session, "supervision", "/console/supervision");
    const reading = readRulingForm(await context.req.formData());
    if (!reading.ok) {
      if (!canReadSupervision(session.profile.membership.role)) return message(context, session, "supervision", 400, "Supervision", reading.message, BACK);
      return renderFlag(context, session, flagId, { status: 400, text: reading.message, values: reading.values });
    }
    const result = await ruleOnFlag(session.database, flagId, reading.request);
    if (result.ok) return context.redirect(`/console/supervision/flags/${flagId}?saved=ruled`, 303);
    if (result.refusal.kind === "missing") return notFound(context, session, "supervision", "/console/supervision");
    if (!canReadSupervision(session.profile.membership.role)) {
      return message(context, session, "supervision", REFUSAL_STATUS[result.refusal.kind], "Supervision", result.refusal.message, BACK);
    }
    return renderFlag(context, session, flagId, { status: REFUSAL_STATUS[result.refusal.kind], text: result.refusal.message, values: EMPTY_RULING_FORM, ruledSince: result.ruledSince });
  });

  const renderGuidance = async (context: AppContext, session: AuthVariables, error?: { status: Status; text: string }) => {
    const database = session.database;
    const [guidance, roster] = await Promise.all([loadGuidance(database), loadRoster(database)]);
    const [notes, rulings] = await Promise.all([
      loadGuidanceNotes(database, guidance.map((entry) => entry.id)),
      canReadSupervision(session.profile.membership.role) ? loadRulingsById(database, guidance.map((entry) => entry.ruling_id)) : Promise.resolve([]),
    ]);
    const model = buildGuidance({ guidance, notes, rulings, roster }, readerOf(session));
    return render(
      context,
      session,
      { title: "Guidance", section: "supervision", status: error?.status ?? 200 },
      <GuidancePage model={model} flash={context.req.query("saved")} error={error?.text} />,
    );
  };

  consoleApp.get("/supervision/guidance", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    return renderGuidance(context, session);
  });

  consoleApp.post("/supervision/guidance/:id/withdraw", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const guidanceId = context.req.param("id");
    if (!UUID_PATTERN.test(guidanceId)) return notFound(context, session, "supervision", "/console/supervision/guidance");
    const result = await withdrawGuidance(session.database, guidanceId);
    if (result.ok) return context.redirect("/console/supervision/guidance?saved=guidance_withdrawn", 303);
    if (result.refusal.kind === "missing") return notFound(context, session, "supervision", "/console/supervision/guidance");
    return renderGuidance(context, session, { status: REFUSAL_STATUS[result.refusal.kind], text: result.refusal.message });
  });

  // A person raises a flag from the Conversations page.
  consoleApp.post("/conversations/flag", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    const back = { href: "/console/conversations", label: "Return to Conversations" };
    const reading = readRaiseFlagForm(await context.req.formData());
    if (!reading.ok) return message(context, session, "conversations", 400, "Raise a flag", reading.message, back);
    const result = await raiseFlag(session.database, reading.request);
    if (result.ok) return context.redirect("/console/conversations?saved=flag_raised", 303);
    if (result.refusal.kind === "missing") return notFound(context, session, "conversations", "/console/conversations");
    return message(context, session, "conversations", REFUSAL_STATUS[result.refusal.kind], "Raise a flag", result.refusal.message, back);
  });
};
