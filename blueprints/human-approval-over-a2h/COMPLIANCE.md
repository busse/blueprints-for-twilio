# Compliance

This page lists the services and packages the blueprint uses, with their licenses, and says how the blueprint handles data.

This project is independent and is not affiliated with or endorsed by Twilio.

## Services

| Component | Type | Terms |
|---|---|---|
| Rule-based assistant (`src/assistant.ts`) | Code in this repo, the only model | MIT, the repo's license |
| Supabase (Postgres and Supabase Auth) | Local Docker stack, or a hosted project when you deploy | Each container's own open source license for the local stack, listed in the Supabase CLI's repository, and Supabase's terms for a hosted project |
| Postgres, PostgREST, and Supabase Auth, as programs | Downloaded and run on your machine by `make db-start-direct` only | The PostgreSQL License, MIT, and MIT. The Postgres build comes from the `@embedded-postgres/darwin-arm64` package. |
| Cloudflare Workers and Cron Triggers | Cloudflare service, used only when you deploy | Cloudflare's terms for your plan |
| [A2H (agent-to-human) protocol](https://github.com/twilio-labs/Agent2Human) v1.0, published by Twilio Labs | A specification the messages follow | MIT, per the A2H repository's LICENSE at commit `961143a` |
| Google Chrome or Chromium | Used by `make browser-demo` only, on your machine | The browser's own terms |

The blueprint calls no Twilio service and sends no text message.

## Third-party packages

| Package | Purpose | License |
|---|---|---|
| `@supabase/supabase-js` | Signs people in and calls the database as them | MIT |
| `hono` | Routes and HTML for the pages | MIT |
| `wrangler` | Runs, bundles, and deploys the Worker | MIT OR Apache-2.0 |
| `@cloudflare/workers-types` | Workers type definitions | MIT OR Apache-2.0 |
| `typescript` | Type checking | Apache-2.0 |
| `vitest` | Tests | MIT |
| `tsx` | Runs the TypeScript scripts | MIT |
| `pg` | Runs the migrations and the seed for `make db-start-direct` | MIT |
| `@types/node`, `@types/pg` | Type definitions | MIT |

The WebAuthn verifier uses no package. Check every license in `package-lock.json` before you publish.

## Data handling

- All data in the repo and in the tests is synthetic. Both businesses and every person are fictional, and phone numbers come from the 555-0100 to 555-0199 range.
- A proposal stores the customer's own words as evidence, which every active member of the business can read. Keep evidence to what a supervisor needs to decide.
- The approval request's text names the business, the deadline, and a link, and never the customer or the requested time.
- A supervisor's approval number is readable by its owner only.
- The Worker's logs hold reason codes and counts, never a token, a key, or a customer's words.
- The blueprint doesn't train or fine-tune a model.

## Responsible use

The assistant files proposals and reports outcomes. It never decides one, and it never tells a customer a request was approved unless the proposal's row says so. A business that lets the assistant do more alone should keep those actions behind the same policy check in the database.
