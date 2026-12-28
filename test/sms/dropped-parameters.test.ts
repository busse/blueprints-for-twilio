// A model parameter the provider rejects by name is dropped and the call
// sent again, and the SMS channel logs the parameter's name, with no
// content. The model is the Anthropic model over an injected fake fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAnthropicModel } from "../../src/agent/anthropic-model";
import { handleSmsWebhook } from "../../src/channels/sms/handler";
import { createHarness, FIRM_A, inboundPayload, signedRequest } from "./helpers";

beforeEach(() => {
  vi.stubGlobal("fetch", () => Promise.reject(new Error("the real fetch must not be called in tests")));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a dropped model parameter on a text message", () => {
  // Text turns ask for no reasoning, which on Claude Haiku 5.5 sends thinking disabled.
  it("confirms the inspection and logs the parameter's name on sms.turn_done, with no content", async () => {
    let calls = 0;
    const fakeFetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "This model does not support the thinking parameter." } }), { status: 400 });
      }
      return new Response(
        JSON.stringify({ model: "claude-haiku-5-5", stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_1", name: "confirm_appointment", input: {} }], usage: { input_tokens: 10, output_tokens: 3 } }),
        { status: 200 },
      );
    }) as typeof fetch;
    const harness = createHarness();
    const model = createAnthropicModel({ apiKey: "test-key-not-real", fetch: fakeFetch });
    harness.dependencies.models = () => ({ model });
    const text = "Yes, that works. Confirm it.";
    const payload = inboundPayload({ text, from: FIRM_A.policyholderPhone, to: FIRM_A.number, configurationId: FIRM_A.configurationId });
    const response = await handleSmsWebhook(signedRequest(JSON.stringify(payload)), harness.dependencies, (work) => harness.pending.push(work));
    await harness.settle();
    expect(response.status).toBe(200);
    expect(calls).toBe(2);
    const done = harness.logs.at(-1);
    expect(done).toMatchObject({ event: "sms.turn_done", outcome: "confirmed", dropped_parameters: "thinking" });
    expect(JSON.stringify(harness.logs)).not.toContain(text);
    expect(JSON.stringify(harness.logs)).not.toContain("test-key-not-real");
  });
});
