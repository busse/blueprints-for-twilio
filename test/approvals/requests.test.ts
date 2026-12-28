import { describe, expect, it } from "vitest";

import { validateRequest } from "../../src/approvals/lifecycle";
import type { AuthorizeRequest } from "../../src/approvals/types";
import { collectRequest, informRequest, weekendVisitRequest } from "./fixtures";

const ENVELOPE_KEYS = ["a2h_version", "agent_id", "message_id", "principal_id", "type"];

describe("request shapes", () => {
  it("builds an INFORM with the envelope, render and a topic", () => {
    const request = informRequest();
    for (const key of ENVELOPE_KEYS) expect(request).toHaveProperty(key);
    expect(request.type).toBe("INFORM");
    expect(request.render.body.length).toBeGreaterThan(0);
    expect(request.params?.topic).toBe("receipt");
    expect(validateRequest(request).ok).toBe(true);
  });

  it("builds a COLLECT with ttl_sec and named components", () => {
    const request = collectRequest();
    for (const key of ENVELOPE_KEYS) expect(request).toHaveProperty(key);
    expect(request.type).toBe("COLLECT");
    expect(request.ttl_sec).toBe(900);
    expect(request.components.map((component) => component.name)).toEqual(["adjuster", "note"]);
    expect(validateRequest(request).ok).toBe(true);
  });

  it("builds an AUTHORIZE with assurance, explanation and every extension inside params", () => {
    const request = weekendVisitRequest();
    for (const key of ENVELOPE_KEYS) expect(request).toHaveProperty(key);
    expect(request.type).toBe("AUTHORIZE");
    expect(request.assurance).toEqual({ level: "HIGH", required_factors: ["passkey.webauthn.v1"] });
    expect(request.explanation_bundle?.why).toMatch(/weekdays/);
    expect(Object.keys(request.params)).toEqual(["extensions"]);
    expect(Object.keys(request.params.extensions).sort()).toEqual(["deadline_default", "proposal"]);
    expect(validateRequest(request).ok).toBe(true);
  });

  it("keeps extension fields off the top level of the envelope", () => {
    const specFields = new Set([
      ...ENVELOPE_KEYS,
      "channel",
      "created_at",
      "render",
      "ttl_sec",
      "assurance",
      "explanation_bundle",
      "params",
    ]);
    expect(Object.keys(weekendVisitRequest()).filter((key) => !specFields.has(key))).toEqual([]);
  });

  it.each([
    ["ttl_sec below the minimum", { ttl_sec: 29 }],
    ["ttl_sec above the maximum", { ttl_sec: 86_401 }],
    ["a fractional ttl_sec", { ttl_sec: 60.5 }],
    ["an empty body", { render: { body: "" } }],
    ["a channel address that is not a URI", { channel: { type: "sms", address: "5555550123" } }],
    ["no required factor", { assurance: { level: "HIGH", required_factors: [] } }],
  ] as const)("rejects an AUTHORIZE with %s", (_label, overrides) => {
    const result = validateRequest(weekendVisitRequest(overrides as Partial<AuthorizeRequest>));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("ERR.INVALID_REQUEST");
  });

  it("rejects a COLLECT with duplicate component names", () => {
    const result = validateRequest(
      collectRequest({
        components: [
          { type: "TEXT", name: "note" },
          { type: "TEXTAREA", name: "note" },
        ],
      }),
    );
    expect(result.ok).toBe(false);
  });
});
