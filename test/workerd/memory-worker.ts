// A test Worker for the Workers-runtime test. POST /webhook runs the real
// SMS handler with the real Agent Connect SDK (one instance per firm), but
// with in-memory firms and records in place of Supabase, and the rule-based
// model. Every outbound request is caught by the interceptor. Two test-only
// routes report what happened. This file is bundled by the test only and is
// never part of the deployed Worker.

import "./install-interceptor";
import { createMemoryPort, type MemoryPort } from "../../src/agent/memory-port";
import { createRuleBasedModel } from "../../src/agent/rule-based-model";
import { createModelTopicClassifier } from "../../src/agent/topic-classifier";
import { createAgentConnectChannels, type FirmChannelFactory } from "../../src/channels/sms/agent-connect";
import { handleSmsWebhook, type LogEntry, type SmsDependencies } from "../../src/channels/sms/handler";
import { createMemoryRecords, type MemoryRecords } from "../../src/channels/sms/memory-records";
import { buildRoutingTable } from "../../src/channels/sms/routing";
import { describeSigningConfiguration, signingConfigurationFrom } from "../../src/channels/webhook-signature";
import { NOW, otherFirm, ownFirm } from "../agent/fixtures";
import { FIRM_A, FIRM_B } from "../sms/firms";
import { outboundCalls } from "./outbound";

type Bindings = Record<string, string>;

const worlds: Record<string, MemoryPort> = {};
const records: Record<string, MemoryRecords> = {};
for (const firm of [FIRM_A, FIRM_B]) {
  worlds[firm.slug] = createMemoryPort({ firms: [ownFirm(), otherFirm()], boundFirmId: firm.firmId, clock: () => NOW });
  records[firm.slug] = createMemoryRecords({ firmId: firm.firmId });
}
const logs: LogEntry[] = [];
const model = createRuleBasedModel();
let channels: FirmChannelFactory | null = null;

const dependenciesFor = (bindings: Bindings): SmsDependencies => {
  channels ??= createAgentConnectChannels({
    accountSid: bindings["TWILIO_ACCOUNT_SID"] ?? "",
    authToken: bindings["TWILIO_AUTH_TOKEN"] ?? "",
    apiKey: bindings["TWILIO_API_KEY"] ?? "",
    apiSecret: bindings["TWILIO_API_SECRET"] ?? "",
    analyticsDisabled: bindings["TAC_ANALYTICS_DISABLED"],
  });
  return {
    signing: signingConfigurationFrom(bindings),
    routingTable: buildRoutingTable(bindings),
    openFirm: async (route) => ({
      firmId: route.slug === FIRM_A.slug ? FIRM_A.firmId : FIRM_B.firmId,
      port: worlds[route.slug]!.port,
      records: records[route.slug]!.records,
    }),
    channelFor: channels,
    models: () => ({ model, topicClassifier: createModelTopicClassifier({ model }) }),
    clock: () => NOW,
    log: (entry) => logs.push(entry),
  };
};

const json = (body: unknown): Response => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

export default {
  fetch: async (request: Request, bindings: Bindings, executionContext: ExecutionContext): Promise<Response> => {
    const path = new URL(request.url).pathname;
    if (path === "/webhook") {
      return handleSmsWebhook(request, dependenciesFor(bindings), (work) => executionContext.waitUntil(work));
    }
    if (path === "/test/observations") {
      return json({
        outboundCalls: outboundCalls(),
        logs,
        signingConfiguration: describeSigningConfiguration(signingConfigurationFrom(bindings)),
        firms: Object.fromEntries(
          Object.entries(worlds).map(([slug, world]) => [
            slug,
            {
              calls: world.calls.length,
              writes: world.writes,
              handoffs: world.handoffs.length,
              foreignAccessAttempts: world.foreignAccessAttempts,
              receipts: records[slug]!.receipts.length,
              events: [...records[slug]!.events.entries()],
            },
          ]),
        ),
      });
    }
    return new Response("not found", { status: 404 });
  },
};
