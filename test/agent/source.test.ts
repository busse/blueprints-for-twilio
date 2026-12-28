// Structural checks on src/agent: functional modules with named exports,
// no globals for secrets, no service role, and copy that follows the
// product copy rules.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { introduction, MESSAGES } from "../../src/agent/messages";
import { INSTRUCTIONS } from "../../src/agent/prompt";

const agentDirectory = join(dirname(fileURLToPath(import.meta.url)), "../../src/agent");
const files = readdirSync(agentDirectory).filter((file) => file.endsWith(".ts"));
const sourceOf = (file: string) => readFileSync(join(agentDirectory, file), "utf8");

describe("src/agent source", () => {
  it.each(files)("%s has no class, default export, global secret, service role, or logging", (file) => {
    const source = sourceOf(file);
    expect(source).not.toMatch(/\bclass\s+\w/);
    expect(source).not.toMatch(/export\s+default/);
    expect(source).not.toMatch(/process\.env|import\.meta\.env/);
    expect(source).not.toMatch(/SERVICE_ROLE|service_role|serviceRole/);
    expect(source).not.toMatch(/console\./);
    expect(source).not.toMatch(/^await\s/m);
  });
});

describe("message copy", () => {
  const samples = [
    introduction("Saltmarsh Adjusting"),
    MESSAGES.confirmed("Wednesday, December 16 at 10:00am"),
    MESSAGES.alreadyConfirmed("Wednesday, December 16 at 10:00am"),
    MESSAGES.rescheduled("Thursday, December 17 at 9:00am", "Corin"),
    MESSAGES.slotsOffered("Corin", ["a", "b", "c"]),
    MESSAGES.noSlots("Corin"),
    MESSAGES.proposalMove("Saltmarsh Adjusting", "a", "b", "c"),
    MESSAGES.proposalCancel("Saltmarsh Adjusting", "b", "c"),
    MESSAGES.proposalAlreadyPending("Saltmarsh Adjusting"),
    MESSAGES.handoffPersonOnly("Saltmarsh Adjusting"),
    MESSAGES.handoffGeneral("Saltmarsh Adjusting"),
    MESSAGES.handoffAfterFailure("Saltmarsh Adjusting"),
    MESSAGES.clarify("Wednesday, December 16 at 10:00am"),
    MESSAGES.noUpcomingInspection("Saltmarsh Adjusting"),
    MESSAGES.unknownSender,
    INSTRUCTIONS,
  ];

  it.each(samples)("%j has no exclamation point, em dash, semicolon, or avoided word", (text) => {
    expect(text).not.toContain("!");
    expect(text).not.toContain("\u2014");
    expect(text).not.toContain(";");
    expect(text).not.toMatch(/\b(just|simply|easily|seamless|please note)\b/i);
  });

  it("the first message says it is automated and names the firm", () => {
    expect(introduction("Saltmarsh Adjusting")).toBe("This is the automated scheduling assistant for Saltmarsh Adjusting.");
    expect(MESSAGES.unknownSender).toContain("automated");
  });

  it("failure messages use no contractions", () => {
    for (const text of [MESSAGES.handoffAfterFailure("Saltmarsh Adjusting"), MESSAGES.unknownSender, MESSAGES.noUpcomingInspection("Saltmarsh Adjusting")]) {
      expect(text).not.toMatch(/\b\w+'(t|s|re|ve|ll|d)\b/);
    }
  });

  it("every fixed reply fits in two SMS segments", () => {
    for (const text of samples.slice(0, -1)) expect(text.length).toBeLessThanOrEqual(306);
  });
});
