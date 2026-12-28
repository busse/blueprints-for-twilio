// make setup-operators against a fake Twilio API. Nothing leaves the
// machine: every request goes to the fake fetch below, which answers the way
// Twilio's Create Operator and configuration pages say it does.

import { describe, expect, it } from "vitest";

import { operatorRequestBody, SUPERVISION_OPERATORS } from "../src/operators";
import { OPERATOR_ENV_KEYS, RULE_NAME, runSetupOperators, type SetupDependencies } from "../scripts/setup-operators";

const VALUES = {
  TWILIO_ACCOUNT_SID: `AC${"0".repeat(32)}`,
  TWILIO_API_KEY: `SK${"0".repeat(32)}`,
  TWILIO_API_SECRET: "fake-api-secret",
  TWILIO_INTELLIGENCE_CONFIGURATION_ID: "intelligence_configuration_fake",
  PUBLIC_DOMAIN: "supervision-tunnel.example.com",
};

const EXISTING_CONFIGURATION = {
  id: "intelligence_configuration_fake",
  accountId: VALUES.TWILIO_ACCOUNT_SID,
  version: 3,
  displayName: "shared-intelligence",
  rules: [
    { id: "rule_summary", displayName: "Summary", operators: [{ id: "op_summary", version: 1, parameters: {} }], triggers: [{ on: "CONVERSATION_END" }], actions: [] },
    { id: "rule_old", displayName: RULE_NAME, operators: [{ id: "op_old" }], triggers: [{ on: "CONVERSATION_END" }], actions: [] },
  ],
};

const fakeTwilio = () => {
  const requests: { method: string; url: string; body: unknown; authorization: string }[] = [];
  let created = 0;
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const url = String(input);
    const headers = new Headers(init?.headers);
    requests.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null, authorization: headers.get("authorization") ?? "" });
    if (method === "POST" && url.endsWith("/v3/ControlPlane/Operators")) {
      created += 1;
      return Response.json({ id: `intelligence_operator_fake${created}` }, { status: 201 });
    }
    if (url.endsWith("/v3/ControlPlane/Configurations/intelligence_configuration_fake")) return Response.json(method === "GET" ? EXISTING_CONFIGURATION : {});
    return Response.json({ message: "not found" }, { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, requests };
};

const run = async (dryRun: boolean, environment: Record<string, string>) => {
  const twilio = fakeTwilio();
  const lines: string[] = [];
  const recorded: Record<string, string> = {};
  const dependencies: SetupDependencies = { environment, fetch: twilio.fetch, write: (line) => lines.push(line), record: (key, value) => (recorded[key] = value) };
  const code = await runSetupOperators({ dryRun }, dependencies);
  return { code, output: lines.join("\n"), requests: twilio.requests, recorded };
};

describe("make setup-operators", () => {
  it("prints every request body on a dry run, sends nothing, and needs no credentials", async () => {
    const { code, output, requests } = await run(true, {});
    expect(code).toBe(0);
    expect(requests).toEqual([]);
    for (const definition of SUPERVISION_OPERATORS) expect(output).toContain(JSON.stringify(operatorRequestBody(definition), null, 2));
    expect(output).toContain('"on": "CONVERSATION_END"');
    expect(output).toContain("https://<PUBLIC_DOMAIN>/intelligence-webhook");
    expect(output).toContain("A real run also needs TWILIO_ACCOUNT_SID");
  });

  it("creates both operators with the API key, records each id, and replaces only its own rule", async () => {
    const { code, requests, recorded } = await run(false, VALUES);
    expect(code).toBe(0);
    expect(requests.map((request) => request.method)).toEqual(["POST", "POST", "GET", "PUT"]);
    expect(requests.every((request) => request.authorization === `Basic ${btoa(`${VALUES.TWILIO_API_KEY}:${VALUES.TWILIO_API_SECRET}`)}`)).toBe(true);
    expect(requests[0]?.body).toEqual(operatorRequestBody(SUPERVISION_OPERATORS[0]!));
    expect(recorded).toEqual({ [OPERATOR_ENV_KEYS.third_party]: "intelligence_operator_fake1", [OPERATOR_ENV_KEYS.availability_before_rebooking]: "intelligence_operator_fake2" });
    const put = requests[3]?.body as { id?: string; version?: number; rules: { id?: string; displayName: string; operators: unknown[]; triggers: unknown[]; actions: unknown[] }[] };
    expect(put.id).toBeUndefined();
    expect(put.version).toBeUndefined();
    expect(put.rules.map((rule) => rule.displayName)).toEqual(["Summary", RULE_NAME]);
    expect(put.rules[0]).toEqual({ displayName: "Summary", operators: [{ id: "op_summary" }], triggers: [{ on: "CONVERSATION_END" }], actions: [] });
    expect(put.rules[1]).toEqual({
      displayName: RULE_NAME,
      operators: [{ id: "intelligence_operator_fake1" }, { id: "intelligence_operator_fake2" }],
      triggers: [{ on: "CONVERSATION_END" }],
      actions: [{ type: "WEBHOOK", method: "POST", url: "https://supervision-tunnel.example.com/intelligence-webhook" }],
    });
  });

  it("creates nothing twice on a rerun", async () => {
    const { requests } = await run(false, { ...VALUES, [OPERATOR_ENV_KEYS.third_party]: "op_a", [OPERATOR_ENV_KEYS.availability_before_rebooking]: "op_b" });
    expect(requests.map((request) => request.method)).toEqual(["GET", "PUT"]);
  });

  it("refuses to run for real in CI or with values missing, and sends nothing", async () => {
    const inCi = await run(false, { ...VALUES, CI: "true" });
    expect(inCi.code).toBe(1);
    expect(inCi.requests).toEqual([]);
    const missing = await run(false, { ...VALUES, TWILIO_API_SECRET: "" });
    expect(missing.code).toBe(1);
    expect(missing.output).toContain("TWILIO_API_SECRET");
    expect(missing.requests).toEqual([]);
  });

  it("never prints the API secret", async () => {
    const { output } = await run(false, VALUES);
    expect(output).not.toContain(VALUES.TWILIO_API_SECRET);
  });
});
