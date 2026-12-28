// The public page at /demo. It runs without a database: SUPABASE_URL is
// empty, so any query would throw, which also proves the page reads none.
import { describe, expect, it } from "vitest";

import { app } from "../src/index";
import { DEMO_LINE_SPOKEN } from "../src/channels/voice/demo-line";
import { demoPageModel, formatPhoneNumber } from "../src/ui/demo";
import { buildScenario } from "../src/seed/scenario";

const base = { SUPABASE_URL: "", SUPABASE_ANON_KEY: "", APP_BUILD_ID: "test" };
const LINE = "+15555550101";
const hosted = { ...base, DEMO_LINE: "true", TWILIO_PHONE_NUMBER_HARBOR_RIDGE: LINE, TWILIO_CONVERSATION_CONFIGURATION_ID_HARBOR_RIDGE: "conv_configuration_dummy" };

const page = async (env: Record<string, string>) => {
  const response = await app.request("/demo", {}, env);
  expect(response.status).toBe(200);
  return response.text();
};

describe("/demo", () => {
  it("shows the configured number, the script with its disclaimer, the limits, and the reset", async () => {
    const html = await page(hosted);
    expect(html).toContain("Try the Visitline demo");
    expect(html).toContain(`tel:${LINE}`);
    expect(html).toContain(formatPhoneNumber(LINE));
    expect(html).toContain("This is a demonstration with fictional data.");
    expect(html).toContain("Does my inspection time still work? Please confirm it.");
    expect(html).toContain("Avery Lindqvist");
    expect(html).not.toContain("Demo caller");
    expect(html).toContain("Each number can place 3 demo calls a day.");
    expect(html).toContain("A call ends after 4 minutes.");
    expect(html).toContain("every hour");
    expect(html).toContain("Synthetic data.");
    expect(html).toContain("The demo answers calls only.");
    expect(html).not.toContain("sms:");
  });

  it("walks the tour without a phone, ending at a second firm", async () => {
    const html = await page(base);
    expect(html).toContain("Take the tour without a phone");
    expect(html).toContain("theo@blue-heron.example");
    expect(html).toContain("seed-blue-heron-theo");
  });

  it("lists a seeded sign-in for each staff role, and never the agent account", async () => {
    const html = await page(hosted);
    const firm = buildScenario().firms.find((candidate) => candidate.slug === "harbor-ridge")!;
    for (const role of ["admin", "supervisor", "adjuster", "viewer"] as const) {
      const user = firm.users.find((candidate) => candidate.role === role && candidate.active)!;
      expect(html, role).toContain(user.email);
      expect(html, role).toContain(user.password);
    }
    expect(html).not.toContain("assistant@harbor-ridge.example");
  });

  it("follows the configured limits and the kill switch", async () => {
    const html = await page({ ...hosted, DEMO_CALLS_PER_CALLER_PER_DAY: "2", VOICE_MAX_CALL_SECONDS: "180", DEMO_RESET_INTERVAL_MINUTES: "30", DEMO_LINE_CLOSED: "true" });
    expect(html).toContain("Each number can place 2 demo calls a day.");
    expect(html).toContain("A call ends after 3 minutes.");
    expect(html).toContain("every 30 minutes");
    expect(html).toContain("The demo line is closed right now.");
    expect(DEMO_LINE_SPOKEN.closed).toContain("The demo line is closed right now.");
  });

  it("says the line isn't connected when no firm number is configured", async () => {
    const html = await page(base);
    expect(html).toContain("The phone line isn&#39;t connected in this deployment.");
    expect(html).not.toContain("tel:");
  });

  it("shows no phone number but the configured line and the seed plan's fictional ones", async () => {
    const html = await page(hosted);
    const numbers = [...html.matchAll(/\+\d{8,15}|\(\d{3}\) \d{3}-\d{4}/g)].map((match) => match[0]);
    for (const number of numbers) expect([LINE, formatPhoneNumber(LINE)]).toContain(number);
    expect(demoPageModel(hosted).phoneNumber).toBe(LINE);
  });

  it("is served with the app's security headers and no session lookup", async () => {
    const response = await app.request("/demo", {}, hosted);
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
