# Compliance

This page lists the services and packages the blueprint uses, with their licenses, and says how the blueprint handles data and consent.

This project is independent and is not affiliated with or endorsed by Twilio.

## Services

| Component | Type | Terms |
|---|---|---|
| Rule-based intent model (`src/rescheduling.ts`) | Code in this repo, the only model | MIT, the repo's license |
| Twilio Agent Connect SDK (`twilio-agent-connect` 2.8.0) | Package | MIT |
| Twilio Programmable Voice (the Call resource and Answering Machine Detection), Twilio Conversation Relay, and Twilio Conversation Orchestrator | Twilio services, used only when you deploy and turn calls on | Twilio Terms of Service and the Predictive and Generative AI/ML Features Addendum |
| Supabase (Postgres and its REST API) | Local Docker stack, or a hosted project when you deploy | Each container's own open source license for the local stack, listed in the Supabase CLI's repository, and Supabase's terms for a hosted project |
| Postgres, PostgREST, and Supabase Auth, as programs | Downloaded and run on your machine by `make db-start-direct` only | The PostgreSQL License, MIT, and MIT. The Postgres build comes from the `@embedded-postgres/darwin-arm64` package. |
| Cloudflare Workers, cron triggers, and Durable Objects | Cloudflare service, used only when you deploy | Cloudflare's terms for your plan |

## Third-party packages

| Package | Purpose | License |
|---|---|---|
| `twilio-agent-connect` | The Twilio Agent Connect SDK, bundled into the Worker | MIT |
| `wrangler` | Runs, bundles, and deploys the Worker | MIT OR Apache-2.0 |
| `miniflare` | Runs the bundled Worker in the call test | MIT |
| `@cloudflare/workers-types` | Workers type definitions | MIT OR Apache-2.0 |
| `typescript` | Type checking | Apache-2.0 |
| `vitest` | Tests | MIT |
| `tsx` | Runs the TypeScript script | MIT |
| `pg` | Runs the migrations and the seed for `make db-start-direct` | MIT |
| `@types/node`, `@types/pg` | Type definitions | MIT |

The SDK brings its own dependencies, including the `twilio` helper library and `pino`. Check every license in `package-lock.json` before you publish.

## Consent and contact rules

- A customer is called only with a consent for calls on record, and texted only with a consent for texts. No row means no consent.
- Consent is recorded by `contact_consent_record`, with how it was given. The call can't record a consent, since only a person can say someone agreed.
- An opt-out heard on a call is recorded in code at once and stops waiting reminders on that channel. `handleTextOptOut` does the same for a text, once an inbound text route calls it. The blueprint has none, and adding one is left to you, with your own carrier registration.
- Nothing is released before 8:00am or from 8:50pm local time, and nothing inside the business's quiet hours.
- These rules are a starting point. Laws on automated calls and texts differ by country and state, and some need a written consent or a do-not-call list check. Check what applies to you before you turn calls on.

## Data handling

- All data in the repo and in the tests is synthetic. The business is fictional, and phone numbers come from the 555-0100 to 555-0199 range.
- The Worker's logs hold no phone number, message text, or secret. A failed call stores Twilio's numeric error code, never its message.
- The greeting and the voicemail name no visit. The visit is read only after the customer confirms who they are.
- The default model is rule-based and sends nothing anywhere. A real model behind the same interface would receive the customer's words after the identity check.
- The blueprint doesn't train or fine-tune a model.

## Responsible use

The assistant reminds a customer of one visit and moves it to an open time when asked. It can't cancel, change the price, or book a new service, and it hands nothing else to a person. A business that adds more should keep each action behind a database function and give the customer a way to reach a person.
