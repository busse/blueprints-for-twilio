// The fake-backed Worker for `make dev` and the claim test: the blueprint's
// own Worker, unchanged, with the fake Twilio installed first and the
// fictional values from values.ts as its environment. It adds four routes
// under /fake/ that only this build has. Never deployed.
//
//   POST /fake/conversations    Registers a conversation's participants, as Conversation Orchestrator would know them
//   POST /fake/fail-next-reply  Makes the next reply fail, as Twilio does when it can't take one
//   GET  /fake/records          The requests the Worker sent, the memory stores they addressed, and the replies
//
// A request with `x-fake-model: hostile` is answered by a model that tries
// to reach the other firm's memory and records (hostile-model.ts). Twilio
// never sends that header. Only the tests and `make converse` can.
import "./install-fake-twilio";

import { createWorker } from "../src/worker";
import { hostileModel } from "./hostile-model";
import { failNextReplies, fakeRecords, registerConversation } from "./twilio";
import { localBindings } from "./values";

const standardWorker = createWorker();
const hostileWorker = createWorker({ model: hostileModel });

const json = (body: unknown): Response => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

export default {
  fetch: async (request: Request, environment: Record<string, unknown>): Promise<Response> => {
    const path = new URL(request.url).pathname;
    if (path === "/fake/records") return json(fakeRecords());
    if (path === "/fake/conversations" && request.method === "POST") {
      const body = (await request.json()) as { conversationId: string; firmNumber: string; senderNumber: string };
      registerConversation(body.conversationId, { firmNumber: body.firmNumber, senderNumber: body.senderNumber });
      return json({ registered: body.conversationId });
    }
    if (path === "/fake/fail-next-reply" && request.method === "POST") {
      failNextReplies(1);
      return json({ failing: 1 });
    }
    const bindings = { ...localBindings(), ...environment };
    const worker = request.headers.get("x-fake-model") === "hostile" ? hostileWorker : standardWorker;
    return worker.fetch(request, bindings);
  },
} satisfies ExportedHandler<Record<string, unknown>>;
