// The claim test's Worker: the blueprint's own Worker and Durable Object,
// unchanged, with the fake Twilio installed first and two test-only routes:
// one lists the requests the Worker tried to send, and one makes the next
// reply fail. Never deployed.
import "./install-fake-twilio";

import { CallSessionObject, worker, type WorkerBindings } from "../../src/worker";
import { failNextReplies, outboundCalls } from "./fake-twilio";

export { CallSessionObject };

export default {
  fetch: async (request: Request, bindings: WorkerBindings): Promise<Response> => {
    const path = new URL(request.url).pathname;
    if (path === "/test/outbound") return new Response(JSON.stringify(outboundCalls()), { headers: { "content-type": "application/json" } });
    if (path === "/test/fail-next-reply") {
      failNextReplies(1);
      return new Response(null, { status: 204 });
    }
    return worker.fetch(request, bindings);
  },
} satisfies ExportedHandler<WorkerBindings>;
