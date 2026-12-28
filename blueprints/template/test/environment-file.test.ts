import { describe, expect, it } from "vitest";

import {
  createMemoryEnvironmentStore,
  parseEnvironment,
  setEnvironmentValue,
  updateEnvironment,
} from "../scripts/lib/environment-file";
import { maskSecrets } from "../scripts/lib/output";

describe("the .env helpers", () => {
  it("parses assignments and skips comments and blank lines", () => {
    const text = "# comment\n\nNAME=value\nQUOTED=\"with space\"\nEMPTY=\nexport EXPORTED=yes\n";
    expect(parseEnvironment(text)).toEqual({ NAME: "value", QUOTED: "with space", EMPTY: "", EXPORTED: "yes" });
  });

  it("keeps everything after the first equals sign as the value", () => {
    expect(parseEnvironment("URL=https://example.test/?a=b")).toEqual({ URL: "https://example.test/?a=b" });
  });

  it("replaces an existing line and leaves the other lines alone", () => {
    const text = "# Section 1\nA=1\nB=\n# keep me\nC=3\n";
    expect(setEnvironmentValue(text, "B", "two")).toBe("# Section 1\nA=1\nB=two\n# keep me\nC=3\n");
  });

  it("appends a missing key", () => {
    expect(setEnvironmentValue("A=1", "B", "2")).toBe("A=1\nB=2\n");
    expect(setEnvironmentValue("A=1\n", "B", "2")).toBe("A=1\nB=2\n");
  });

  it("refuses a value with a line break and an invalid name", () => {
    expect(() => setEnvironmentValue("", "A", "one\nB=injected")).toThrow(/line break/);
    expect(() => setEnvironmentValue("", "A B", "1")).toThrow(/invalid variable name/);
  });

  it("writes through the store and returns the new values", () => {
    const store = createMemoryEnvironmentStore("A=1\n");
    expect(updateEnvironment(store, { B: "2" })).toEqual({ A: "1", B: "2" });
    expect(store.text()).toBe("A=1\nB=2\n");
  });
});

describe("secret masking", () => {
  it("replaces known secrets", () => {
    expect(maskSecrets("token is fake-auth-token-for-unit-tests here", ["fake-auth-token-for-unit-tests"])).toBe(
      "token is **** here",
    );
  });

  it("replaces long token-like strings but keeps Twilio resource ids", () => {
    const accountSid = `AC${"0".repeat(32)}`;
    expect(maskSecrets(`id ${accountSid} secret ${"a1".repeat(16)}`, [])).toBe(`id ${accountSid} secret ****`);
  });
});
