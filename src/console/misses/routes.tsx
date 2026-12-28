// The Misses page's route, registered on the console's sub-app by
// src/console/router.tsx with its helpers. Only admins and supervisors
// read it. The console hides the tab from other roles, and the
// database refuses them whatever the console shows (misses_read, 42501).

import type { Hono } from "hono";

import { isResponse, type AppEnvironment } from "../../auth";
import { readReportRange } from "../../views/costs";
import type { SupervisionRouteHelpers } from "../supervision/routes";
import { loadMisses } from "./data";
import { MissesPage } from "./pages";
import { buildMisses, canReadMisses } from "./view-models";

export const MISSES_ROUTES = ["/conversations/misses"] as const;

export const MISSES_REFUSAL = "Your role does not allow reading misses. An admin or a supervisor of your firm can read them.";

const TODAY_LINK = { href: "/console", label: "Return to Today" };

export const registerMissesRoutes = (consoleApp: Hono<AppEnvironment>, helpers: SupervisionRouteHelpers): void => {
  const { sessionOf, render, message, now } = helpers;

  consoleApp.get("/conversations/misses", async (context) => {
    const session = sessionOf(context);
    if (isResponse(session)) return session;
    // misses_read refuses the wrong role on its own. This check, like the
    // Ledger's, only saves the round trip.
    const refuse = () => message(context, session, "conversations", 403, "Misses", MISSES_REFUSAL, TODAY_LINK);
    if (!canReadMisses(session.profile.membership.role)) return refuse();
    const at = now();
    const reading = readReportRange({ from: context.req.query("from"), to: context.req.query("to") }, at, session.profile.firm.timeZone);
    const payload = await loadMisses(session.database, session.profile, reading.range);
    if (payload === "forbidden") return refuse();
    return render(
      context,
      session,
      { title: "Misses", section: "conversations", status: reading.ok ? 200 : 400 },
      <MissesPage model={buildMisses(payload, at)} range={reading.range} error={reading.ok ? undefined : reading.error} />,
    );
  });
};
