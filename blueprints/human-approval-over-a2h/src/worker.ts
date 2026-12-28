// The Worker entry. Workers read only handlers from this module, so the
// routes live in app.ts. The cron (wrangler.toml, every minute) applies the
// default of each proposal past its deadline.

import { app, expireDueProposals } from "./app";
import type { Bindings } from "./session";

export default {
  fetch: app.fetch,
  scheduled: async (_controller: ScheduledController, env: Bindings, context: ExecutionContext) => {
    context.waitUntil(expireDueProposals(env));
  },
} satisfies ExportedHandler<Bindings>;
