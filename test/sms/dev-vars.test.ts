import { describe, expect, it } from "vitest";

import { agentDevVars, mergeDevVars } from "../../scripts/dev-vars";

describe("the agent credentials the seed writes to .dev.vars", () => {
  it("has an email and a password for each seeded firm's agent, from the seed plan's fictional values", () => {
    const values = agentDevVars();
    expect(Object.keys(values).sort()).toEqual([
      "AGENT_ACCOUNT_EMAIL_BLUE_HERON",
      "AGENT_ACCOUNT_EMAIL_CORROWIND",
      "AGENT_ACCOUNT_EMAIL_HARBOR_RIDGE",
      "AGENT_ACCOUNT_EMAIL_QUILLFEN_MUTUAL",
      "AGENT_ACCOUNT_PASSWORD_BLUE_HERON",
      "AGENT_ACCOUNT_PASSWORD_CORROWIND",
      "AGENT_ACCOUNT_PASSWORD_HARBOR_RIDGE",
      "AGENT_ACCOUNT_PASSWORD_QUILLFEN_MUTUAL",
    ]);
    expect(values["AGENT_ACCOUNT_EMAIL_HARBOR_RIDGE"]).toBe("assistant@harbor-ridge.example");
  });

  it("replaces its own keys and keeps every other line", () => {
    const merged = mergeDevVars('ANTHROPIC_API_KEY="kept"\nAGENT_ACCOUNT_EMAIL_CORROWIND="old"\n', {
      AGENT_ACCOUNT_EMAIL_CORROWIND: "assistant@corrowind.example",
      AGENT_ACCOUNT_PASSWORD_CORROWIND: "seed-corrowind-assistant",
    });
    expect(merged).toBe(
      'ANTHROPIC_API_KEY="kept"\nAGENT_ACCOUNT_EMAIL_CORROWIND="assistant@corrowind.example"\nAGENT_ACCOUNT_PASSWORD_CORROWIND="seed-corrowind-assistant"\n',
    );
  });
});
