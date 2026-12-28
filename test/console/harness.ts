// Runs the console sub-app the way src/index.tsx mounts it, with the
// session the parent app's middleware would attach replaced by a fake
// client and a fixture profile.

import { Hono } from "hono";

import type { AppEnvironment } from "../../src/auth";
import { createConsoleApp } from "../../src/console/router";
import type { FirmProfile } from "../../src/env";
import { NOW } from "./fixtures";
import type { FakeClient } from "./fake-client";

export const consoleTestApp = (
  session: (FakeClient & { profile: FirmProfile }) | null,
  env?: Partial<AppEnvironment["Bindings"]>,
) => {
  const app = new Hono<AppEnvironment>();
  if (env) {
    app.use("*", async (context, next) => {
      context.env = { ...context.env, ...env } as AppEnvironment["Bindings"];
      await next();
    });
  }
  if (session) {
    app.use("*", async (context, next) => {
      context.set("database", session.client);
      context.set("profile", session.profile);
      await next();
    });
  }
  app.route("/console", createConsoleApp({ now: () => NOW }));
  return app;
};

export type Page = { status: number; html: string; location: string | null };

const toPage = async (response: Response): Promise<Page> => ({
  status: response.status,
  html: await response.text(),
  location: response.headers.get("location"),
});

export const getPage = async (app: Hono<AppEnvironment>, path: string): Promise<Page> =>
  toPage(await app.request(path));

export const postPage = async (
  app: Hono<AppEnvironment>,
  path: string,
  fields: Record<string, string | string[]> = {},
): Promise<Page> => {
  const body = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) {
    for (const item of Array.isArray(value) ? value : [value]) body.append(name, item);
  }
  return toPage(
    await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    }),
  );
};

/** Hono escapes text on render, so compare against the escaped form. */
export const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** The text a reader sees: tags removed, entities decoded, whitespace collapsed. */
export const visibleText = (html: string): string =>
  html
    .replace(/<head>[\s\S]*?<\/head>/i, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

/** The pages every signed-in member can open. */
export const CONSOLE_PAGES = [
  "/console",
  "/console/approvals",
  "/console/approvals?view=history",
  "/console/handoffs",
  "/console/handoffs?status=claimed",
  "/console/handoffs?status=closed",
  "/console/conversations",
  "/console/reminders",
  "/console/policies",
] as const;
