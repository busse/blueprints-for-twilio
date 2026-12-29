# Compliance

This page lists the services and packages the blueprint uses, with their licenses, and says how the blueprint handles data.

This project is independent and is not affiliated with or endorsed by Twilio.

## Services

| Component | Type | Terms |
|---|---|---|
| Rule-based stand-in (`fakes/rule-based-model.ts`) | Code in this repo, the only model | MIT, the repo's license |
| Twilio Conversation Intelligence, with two custom language operators | Twilio service, used only when you deploy | Twilio Terms of Service and the AI/ML Features Addendum |
| Supabase (Postgres and Supabase Auth) | Local Docker stack, or a hosted project when you deploy | Each container's own open source license for the local stack, listed in the Supabase CLI's repository, and Supabase's terms for a hosted project |
| Postgres, PostgREST, and Supabase Auth, as programs | Downloaded and run on your machine by `make db-start-direct` only | The PostgreSQL License, MIT, and MIT. The Postgres build comes from the `@embedded-postgres/darwin-arm64` package. |
| Cloudflare Workers | Cloudflare service, used only when you deploy | Cloudflare's terms for your plan |

The operators run a language model inside Twilio over each conversation's transcript. Twilio's AI/ML Features Addendum covers that, and the account owner accepts it in the Twilio Console.

## Third-party packages

| Package | Purpose | License |
|---|---|---|
| `@supabase/supabase-js` | Signs in as each firm's agent or supervisor and reads through row-level security | MIT |
| `hono` | Routes the supervisor's pages, escapes their HTML, and sets the cookie | MIT |
| `wrangler` | Runs, bundles, and deploys the Worker | MIT OR Apache-2.0 |
| `@cloudflare/workers-types` | Workers type definitions | MIT OR Apache-2.0 |
| `typescript` | Type checking | Apache-2.0 |
| `vitest` | Tests | MIT |
| `tsx` | Runs the TypeScript scripts | MIT |
| `pg` | Runs the migrations and the seed for `make db-start-direct` | MIT |
| `@types/node`, `@types/pg` | Type definitions | MIT |

Check every license in `package-lock.json` before you publish.

## Data handling

- All data in the repo and in the tests is synthetic. Both firms, both contractors, and every person are fictional, and phone numbers come from the 555-0100 to 555-0199 range.
- A flag holds an operator's validated result (enums and booleans), the conversation id, and the policyholder and appointment ids. It holds no transcript and no text from the conversation.
- The supervisor's pages show a policyholder's name and phone number and the contractor's phone number to that firm's supervisors only.
- A supervisor's notes are stored for staff only. The agent account can't read them, and they never reach a model.
- Each firm's flags, rulings, guidance, and notes stay in that firm's rows. The tests check this against the database.
- The pages set one cookie, for the supervisor's sign-in. They load nothing from another site.
- The Worker's logs hold no message text, phone number, operator wording, or secret.
- The blueprint doesn't train or fine-tune a model.

## Responsible use

Operators judge conversations with a language model, and their judgment can be wrong. In this blueprint an operator result only ever raises a flag for a person to decide, and the person's ruling is what changes the assistant. Keep it that way: don't let an operator result publish guidance or change a booking by itself.
