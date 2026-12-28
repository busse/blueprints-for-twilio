// A test Worker for the SMS stack suite. It is the real Worker
// (src/worker.ts) with the outbound interceptor installed first: Twilio
// calls are answered by the fake, and only the local Supabase stack is let
// through, where Miniflare's outboundService checks the host again. One
// test-only route reports the recorded calls. Never deployed.

import "./install-interceptor";
import worker from "../../src/worker";
import { allowHost, outboundCalls } from "./outbound";

type Bindings = Parameters<typeof worker.fetch>[1];

export default {
  fetch: async (request: Request, bindings: Bindings, executionContext: ExecutionContext): Promise<Response> => {
    allowHost(new URL(bindings.SUPABASE_URL).host);
    if (new URL(request.url).pathname === "/test/outbound-calls") {
      return new Response(JSON.stringify(outboundCalls()), { headers: { "content-type": "application/json" } });
    }
    return worker.fetch(request, bindings, executionContext);
  },
};
