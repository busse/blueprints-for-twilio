import { describe, expect, it } from "vitest";

import { createMemoryEnvironmentStore, parseEnvironment } from "../scripts/lib/environment-file";
import { resourceProblems, runStatus, statusLines } from "../scripts/status";
import { extractTunnelDomain } from "../scripts/tunnel-domain";
import { FAKE_API_KEY_SID, FAKE_API_SECRET, FAKE_AUTH_TOKEN, FILLED_SECTION_ONE, collectLines } from "./helpers/fake-twilio";

describe("make status", () => {
  it("shows ids and hides secrets", () => {
    const environment = parseEnvironment(
      `${FILLED_SECTION_ONE}TWILIO_API_KEY=${FAKE_API_KEY_SID}\nTWILIO_API_SECRET=${FAKE_API_SECRET}\nMEMORY_STORE_ID=mem_store_fake0001\n`,
    );
    const printed = statusLines(environment).join("\n");
    expect(printed).toContain("mem_store_fake0001");
    expect(printed).toMatch(/TWILIO_AUTH_TOKEN\s+set/);
    for (const secret of [FAKE_AUTH_TOKEN, FAKE_API_SECRET, FAKE_API_KEY_SID]) expect(printed).not.toContain(secret);
  });

  it("warns when telemetry is on", () => {
    expect(statusLines({}).join("\n")).toMatch(/TAC_ANALYTICS_DISABLED is not true/);
    expect(statusLines({ TAC_ANALYTICS_DISABLED: "true" }).join("\n")).not.toMatch(/Warning/);
  });

  it("changes nothing in .env", () => {
    const store = createMemoryEnvironmentStore(FILLED_SECTION_ONE);
    expect(runStatus([], store, () => undefined)).toBe(0);
    expect(store.text()).toBe(FILLED_SECTION_ONE);
  });

  it("with --require-resources, exits 1 until setup has run", () => {
    const output = collectLines();
    expect(runStatus(["--require-resources"], createMemoryEnvironmentStore(FILLED_SECTION_ONE), output.write)).toBe(1);
    expect(output.lines.join("\n")).toMatch(/Run make setup-twilio first/);
    expect(resourceProblems(parseEnvironment(FILLED_SECTION_ONE))).toHaveLength(1);
  });
});

describe("the tunnel domain", () => {
  it("is the host name of the first https tunnel", () => {
    expect(
      extractTunnelDomain({
        tunnels: [{ public_url: "http://plain.example.test" }, { public_url: "https://example-tunnel.ngrok.app" }],
      }),
    ).toBe("example-tunnel.ngrok.app");
    expect(extractTunnelDomain({ tunnels: [] })).toBe("");
    expect(extractTunnelDomain(null)).toBe("");
  });
});
