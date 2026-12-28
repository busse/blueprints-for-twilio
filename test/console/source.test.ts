// Structural checks on the console's code, in the spirit of
// test/source.test.ts: nothing the Content-Security-Policy would drop, no
// service role, no firm id from a request, and one mount in the app router.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { app } from "../../src/index";
import { CONSOLE_ROUTES } from "../../src/console/router";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const read = (relativePath: string): string => readFileSync(join(repositoryRoot, relativePath), "utf8");

const listFiles = (directory: string): string[] =>
  readdirSync(join(repositoryRoot, directory), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listFiles(`${directory}/${entry.name}`) : [`${directory}/${entry.name}`],
  );

const CONSOLE_FILES = listFiles("src/console");

describe("the console's source", () => {
  it.each(CONSOLE_FILES.filter((file) => file.endsWith(".tsx")))("%s uses classes, no style attribute, and no script", (file) => {
    const source = read(file);
    expect(source).not.toContain("style=");
    expect(source).not.toContain("<script");
  });

  it("never names the service role", () => {
    for (const file of CONSOLE_FILES) expect(read(file), file).not.toContain("SERVICE_ROLE");
  });

  it("sends a firm id only from the signed-in profile", () => {
    for (const file of CONSOLE_FILES) {
      for (const assignment of read(file).match(/p_firm_id:[^,\n]*/g) ?? []) {
        expect(assignment.replace(/\s+/g, " ").trim(), file).toBe("p_firm_id: profile.firm.id");
      }
    }
  });

  it("filters no read by firm in the app, leaving that to row-level security", () => {
    for (const file of CONSOLE_FILES) expect(read(file), file).not.toMatch(/\.eq\(\s*["']firm_id["']/);
  });

  it("never reads the audit trail's detail into a page as raw JSON", () => {
    for (const file of CONSOLE_FILES) expect(read(file), file).not.toContain("JSON.stringify");
  });
});

describe("the app router", () => {
  const router = read("src/index.tsx");

  it("mounts the console once at /console", () => {
    expect(router.match(/app\.route\("\/console", consoleApp\)/g)).toHaveLength(1);
    expect(router).toContain('import { consoleApp } from "./console/router";');
  });

  it("serves the console behind the app's session middleware and security headers", async () => {
    const response = await app.request("/console", {}, { SUPABASE_URL: "http://127.0.0.1:1", SUPABASE_ANON_KEY: "anon", APP_BUILD_ID: "test" });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/login?next=%2Fconsole");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("lists every console route", () => {
    expect(CONSOLE_ROUTES).toContain("/approvals/:id/:decision");
    expect(CONSOLE_ROUTES).toContain("/approvals/:id/:decision/sign");
    expect(CONSOLE_ROUTES).toContain("/supervision/flags/:id/rule");
    expect(CONSOLE_ROUTES).toContain("/conversations/flag");
    expect(CONSOLE_ROUTES).toContain("/reminders/:id/cancel");
    expect(CONSOLE_ROUTES).toContain("/policies/reminders");
    expect(CONSOLE_ROUTES).toContain("/policies/daily-visits");
    expect(CONSOLE_ROUTES).toContain("/approvals/:id/a2h");
    expect(CONSOLE_ROUTES).toContain("/approvals/:id/alternative");
    expect(CONSOLE_ROUTES).toContain("/approvals/:id/alternative/sign");
    expect(CONSOLE_ROUTES).toContain("/conversations/misses");
    expect(CONSOLE_ROUTES).toHaveLength(34);
  });
});
