# Compliance

This page lists the services and packages the blueprint uses, with their licenses, and says how the blueprint handles data.

This project is independent and is not affiliated with or endorsed by Twilio.

## Services

| Component | Type | Terms |
|---|---|---|
| Rule-based stand-in (`src/assistant.ts`) | Code in this repo, the only model | MIT, the repo's license |
| Twilio Agent Connect SDK (`twilio-agent-connect` 2.8.0) | Open source package | MIT |
| Twilio Conversation Orchestrator and Twilio Conversation Memory | Twilio services, used only when you deploy | Twilio Terms of Service and the AI/ML Features Addendum |
| Supabase (Postgres and Supabase Auth) | Local Docker stack, or a hosted project when you deploy | Each container's own open source license for the local stack, listed in the Supabase CLI's repository, and Supabase's terms for a hosted project |
| Postgres, PostgREST, and Supabase Auth, as programs | Downloaded and run on your machine by `make db-start-direct` only | The PostgreSQL License, MIT, and MIT. The Postgres build comes from the `@embedded-postgres/darwin-arm64` package. |
| Cloudflare Workers | Cloudflare service, used only when you deploy | Cloudflare's terms for your plan |

## Third-party packages

| Package | Purpose | License |
|---|---|---|
| `twilio-agent-connect` | The Agent Connect SDK, bundled into the Worker | MIT |
| `@supabase/supabase-js` | Signs in as each firm's agent and reads through row-level security | MIT |
| `wrangler` | Runs, bundles, and deploys the Worker | MIT OR Apache-2.0 |
| `miniflare` | Runs the bundled Worker in the claim test | MIT |
| `@cloudflare/workers-types` | Workers type definitions | MIT OR Apache-2.0 |
| `typescript` | Type checking | Apache-2.0 |
| `vitest` | Tests | MIT |
| `tsx` | Runs the TypeScript scripts | MIT |
| `pg` | Runs the migrations and the seed for `make db-start-direct` | MIT |
| `@types/node`, `@types/pg` | Type definitions | MIT |

The SDK brings its own dependencies, including the `twilio` helper library and `pino`. Check every license in `package-lock.json` before you publish.

## Data handling

- All data in the repo and in the tests is synthetic. Both firms are fictional, and phone numbers come from the 555-0100 to 555-0199 range.
- Each firm's data stays in that firm's rows and that firm's memory store. The tests check this at the database, the route, and the memory port.
- The Worker's own log lines hold no message text, phone number, or secret. An error line holds the first 120 characters of the error's message.
- The default model is rule-based and sends nothing anywhere. A real model behind the same interface would receive the client's message and the tool results for one firm.
- The blueprint doesn't train or fine-tune a model.

## Responsible use

The assistant answers two questions from a firm's own records and decides nothing on a client's behalf. A firm that adds writes, such as booking or cancelling, should keep them behind the same tenant binding and add a way to reach a person.
