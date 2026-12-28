// Fill in: replace this placeholder with the test that proves the
// blueprint's claim. The claim in README.md and the name of the describe
// block below should say the same thing, and CI runs this file.
import { describe, expect, it } from "vitest";

import { COMPANY_NAME, buildGreeting } from "../src/greeting";

describe("claim: every greeting names the customer and the company", () => {
  it.each(["Ada", "Rafael", "  Mei  "])("the greeting for %j names them and the company", (customerName) => {
    const greeting = buildGreeting(customerName);
    expect(greeting).toContain(customerName.trim());
    expect(greeting).toContain(COMPANY_NAME);
  });
});
