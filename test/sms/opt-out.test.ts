// A text that is only STOP opts the number out of texts in code, gets one
// confirmation, and never reaches the conversation core. No network, no
// database, and no Agent Connect SDK.
import { describe, expect, it } from "vitest";

import { handleSmsWebhook } from "../../src/channels/sms/handler";
import { TEXT_OPT_OUT_REPLY } from "../../src/reminders/opt-out";
import { createHarness, FIRM_A, inboundPayload, signedRequest, type Harness } from "./helpers";

const deliver = async (harness: Harness, text: string) => {
  const payload = inboundPayload({ text, from: FIRM_A.policyholderPhone, to: FIRM_A.number, configurationId: FIRM_A.configurationId });
  const response = await handleSmsWebhook(signedRequest(JSON.stringify(payload)), harness.dependencies, (work) => harness.pending.push(work));
  await harness.settle();
  return response;
};

const withOptOuts = (harness: Harness) => {
  const optOuts: { phone: string; channel: string }[] = [];
  harness.records[FIRM_A.slug]!.records.recordOptOut = async (input) => {
    optOuts.push(input);
    return 1;
  };
  return optOuts;
};

describe("STOP by text", () => {
  it("opts the sender out of texts, replies once, and makes no turn, write, or receipt", async () => {
    const harness = createHarness();
    const optOuts = withOptOuts(harness);
    expect((await deliver(harness, "STOP")).status).toBe(200);
    expect(optOuts).toEqual([{ phone: FIRM_A.policyholderPhone, channel: "sms" }]);
    expect(harness.sent.map((reply) => reply.text)).toEqual([TEXT_OPT_OUT_REPLY]);
    expect(harness.worlds[FIRM_A.slug]!.writes).toEqual([]);
    expect(harness.records[FIRM_A.slug]!.receipts).toEqual([]);
    expect(harness.logs.some((entry) => entry.event === "sms.opted_out")).toBe(true);
  });

  it("leaves a longer message that mentions cancel or stop to the assistant", async () => {
    const harness = createHarness();
    const optOuts = withOptOuts(harness);
    await deliver(harness, "Can you cancel my inspection?");
    expect(optOuts).toEqual([]);
    expect(harness.sent.map((reply) => reply.text)).not.toContain(TEXT_OPT_OUT_REPLY);
  });
});
