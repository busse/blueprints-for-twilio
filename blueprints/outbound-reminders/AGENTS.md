# Workspace guide for coding assistants

This page tells a coding assistant how this blueprint is laid out, which commands to run, and which rules to follow. People can read it too.

This project is independent and is not affiliated with or endorsed by Twilio.

## Project overview

This repo calls the customers of a fictional business, Ottersby Boiler Service, to remind them of a visit, with Twilio Agent Connect on Cloudflare Workers and Supabase Postgres, in TypeScript. A cron releases reminders through Postgres functions that hold every contact rule. Each call runs in a Durable Object, checks identity in code, and can move the visit to an open time. The Makefile is the single entrypoint.

## Know before you use it

Tell the developer these before you plan to use the blueprint in their project.

- It only places calls and can't answer one. Thirteen of its messages ask for a call: to a customer who wants to cancel, to one who asks for a person, to one who turns down every time, to one who finds no open time, after three answers it can't read, when a turn fails, when a request to stop can't be saved, to someone else who picks up, when it can't tell who picked up, to voicemail, in two goodbyes to a silent line, and when someone says that the customer has died. They read out the number in `CALL_BACK_NUMBER`, and calls stay off until you set it. The blueprint can't check that the number answers, so call it yourself before you turn calls on.
- Rules in code decide which spoken answers are clear enough to act on. They were tried with made-up answers, in English, and not yet with a real caller. Listen to your first calls.
- A time is booked only when the customer had heard it. When they talk over the list, the call goes by the words Twilio reports they heard. If no report comes, it judges by the time that passed, so with a slow voice it can count a time as heard too early. After "Done", nothing the customer says changes the booking.
- The call judges silence and the end of a goodbye by the length of each line, at a slow speaking rate. Twilio Conversation Relay can send events about who is speaking, but its documentation doesn't show what they hold, so the call doesn't use them. After a question, an ordinary voice is followed by about five seconds of quiet before the call speaks again. After the longest line that can be 2 seconds with a slow voice and 15 with a very fast one. A voice slower than 90 milliseconds a character could have its goodbye cut off.
- "Stop calling me" is recorded until the line closes. If someone starts to say it in the last half second, they may not hear the answer. If the database is down, the call says so, and the Worker tries again every minute until it's saved.
- When someone says that the customer has died, the call says it's sorry and ends, and no more reminders go out for that visit. The reminder is skipped with the reason `customer_died`. The visit stays booked, and the customer's other visits still get calls until a person sees to them, so look for that reason every day. The wordings are a fixed list, in English.
- Besides that, only "wrong number" ends the tries, and for that visit only. Nothing marks the number as wrong, so the customer's next visit is called about too, until you correct it. After "she's not here", the call is tried again later.
- A customer with two visits, or two customers who share a number, can get two calls in one run.
- An answer that opens with a clear yes confirms the visit, since it's already booked: "Yes, we'll be home". Words that point at a problem make the call ask, but the list can miss one.
- If the Worker stops after a reminder is released and before the call is placed, that reminder stays in `sending` and isn't tried again. Add a job that finds these before you use it in production.

## Versions

The version is in `package.json`, and `CHANGELOG.md` says what each one changed and what to do about it. When you copy code from here into another project, write this blueprint's name and version in that project. To update a copy, read [Versions and updates](https://blueprints.chrisbusse.com/versions.md) first.

## Project structure

| Path | Contents | Tracked in Git |
|---|---|---|
| `src/worker.ts` | The routes, their checks, the cron, and the Durable Object class | Yes |
| `src/reminder-job.ts`, `src/ports.ts` | The reminders job, the Twilio Calls adapter, and its off switch | Yes |
| `src/call-session.ts` | The call's Durable Object | Yes |
| `src/identity-check.ts`, `src/opt-out.ts`, `src/bereavement.ts`, `src/heard.ts`, `src/rescheduling.ts` | The conversation's rules | Yes |
| `src/database.ts`, `src/local-time.ts`, `src/call-back.ts` | Calls to Postgres functions, and dates and phone numbers as the customer hears them | Yes |
| `src/agent-connect.ts`, `src/signature.ts`, `src/call-token.ts`, `src/node-style-socket.ts`, `src/ws-module-replacement.ts` | Carried from the platform blueprint | Yes |
| `fakes/` | The fake-backed Worker, the fake Twilio, and the fictional values | Yes |
| `supabase/` | Stack config, the migrations, and the local seed | Yes |
| `scripts/` | The reminder call played against `make dev`, the local stack's values, and the database without Docker | Yes |
| `test/` | The claim, call, session, and unit tests | Yes |
| `node_modules/`, `.wrangler/`, `supabase/.temp/`, `.direct-database/` | Installed packages, build output, CLI state, and the database without Docker | No |

## Commands

| Command | What it does |
|---|---|
| `make db-start` | Starts this blueprint's Supabase stack on ports 54480 to 54489. Run it before the tests. |
| `make db-start-direct` | Starts the same database without Docker, on a Mac with Apple silicon. |
| `make check` | Runs the type check and every test. Run it before you finish any change. |
| `make dev` and `make conversation` | Run the fake-backed Worker and play one reminder call. |
| `make db-stop` | Stops this blueprint's stack and deletes its data. |

Don't run `make deploy` unless the person you're working with asks you to, and never set `OUTBOUND_CALLS_ENABLED` to `true` on a deployment yourself. Never stop or reset a Supabase stack with another project id.

## Rules

- Use synthetic data only. Invent names, use `.example` email domains, and use phone numbers from 555-0100 to 555-0199.
- Keep every contact rule in the database. The job places what `reminders_release` returns and decides nothing.
- Never let a model decide an opt-out or an identity check, and never read the visit before the call records a yes.
- Never log a phone number, what anyone said, or a provider's error message.
- Keep `TAC_ANALYTICS_DISABLED=true`.
- Write TypeScript in strict mode, with functions, named exports, and full words in names. The Durable Object class is the one class, because the Workers runtime needs it.
- Use conventional commit messages in the imperative mood.
