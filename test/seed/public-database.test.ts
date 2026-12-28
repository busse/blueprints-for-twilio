// The public database switch and the agent passwords it decides. Pure
// functions only. test/stack/public-database.test.ts runs the same rules
// against the test stack.
import { describe, expect, it } from "vitest";

import {
  agentAccountsOf,
  agentPasswordsFromBindings,
  isPublicDatabase,
  publicAgentPasswords,
  randomAgentPassword,
  withAgentPasswords,
} from "../../src/seed/public-database";
import { buildScenario } from "../../src/seed/scenario";

const plan = buildScenario();
const accounts = agentAccountsOf(plan);

describe("the switch", () => {
  it.each([
    [{}, false],
    [{ DEMO_LINE: "false" }, false],
    [{ DEMO_LINE: "true" }, true],
    [{ DEMO_LINE: "true", PUBLIC_DATABASE: "false" }, false],
    [{ PUBLIC_DATABASE: "true" }, true],
    [{ PUBLIC_DATABASE: " TRUE " }, true],
    [{ PUBLIC_DATABASE: "flase" }, true],
    [{ PUBLIC_DATABASE: "", DEMO_LINE: "true" }, true],
  ])("%o is public: %s", (settings, expected) => {
    expect(isPublicDatabase(settings)).toBe(expected);
  });
});

describe("agent passwords on a public database", () => {
  it("covers every firm's agent account and nobody else", () => {
    expect(accounts.map((account) => account.email).sort()).toEqual(
      plan.firms.flatMap((firm) => firm.users.filter((user) => user.role === "agent").map((user) => user.email)).sort(),
    );
    expect(accounts.length).toBe(plan.firms.length);
  });

  it("gives every agent a random password that differs on every run", () => {
    const first = publicAgentPasswords(plan, {});
    const second = publicAgentPasswords(plan, {});
    for (const account of accounts) {
      const password = first.get(account.email) ?? "";
      expect(password).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(password).not.toBe(account.publishedPassword);
      expect(second.get(account.email)).not.toBe(password);
    }
  });

  it("keeps a password the Worker holds, and refuses one that follows the published rule", () => {
    const [held, published] = accounts;
    if (!held || !published) throw new Error("the plan needs two firms");
    const passwords = publicAgentPasswords(plan, {
      [held.email]: "worker-held-password-0123456789",
      [published.email]: published.publishedPassword,
    });
    expect(passwords.get(held.email)).toBe("worker-held-password-0123456789");
    expect(passwords.get(published.email)).not.toBe(published.publishedPassword);
    expect(passwords.get(published.email)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("changes only agent accounts in the plan, so people keep their published sign-ins", () => {
    const changed = withAgentPasswords(plan, publicAgentPasswords(plan, {}));
    for (const [index, firm] of changed.firms.entries()) {
      for (const [userIndex, user] of firm.users.entries()) {
        const original = plan.firms[index]?.users[userIndex];
        if (user.role === "agent") expect(user.password).not.toBe(original?.password);
        else expect(user.password).toBe(original?.password);
      }
    }
  });

  it("makes 43-character passwords with no two alike", () => {
    const made = new Set(Array.from({ length: 200 }, randomAgentPassword));
    expect(made.size).toBe(200);
  });
});

describe("the credentials a Worker holds", () => {
  it("pairs each agent email binding with its password binding, and skips a half pair", () => {
    expect(
      agentPasswordsFromBindings({
        AGENT_ACCOUNT_EMAIL_HARBOR_RIDGE: "assistant@harbor-ridge.example",
        AGENT_ACCOUNT_PASSWORD_HARBOR_RIDGE: "held-password",
        AGENT_ACCOUNT_EMAIL_CORROWIND: "assistant@corrowind.example",
        AGENT_ACCOUNT_PASSWORD_BLUE_HERON: "orphan",
        DEMO_LINE: "true",
      }),
    ).toEqual({ "assistant@harbor-ridge.example": "held-password" });
  });
});
