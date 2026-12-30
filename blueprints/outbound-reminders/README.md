# Outbound reminders and rescheduling

This blueprint shows a developer how a Twilio Agent Connect assistant can start the conversation: it calls a customer before a visit, checks it's speaking with the right person, and offers open times when the visit no longer works. It calls only customers who agreed to calls, never after they've said stop, and only inside fixed contact hours and outside the business's quiet hours. The database enforces those rules, and the reminders job places only the reminders the database releases.

This blueprint is an upcoming release. Its code is built and tested automatically, and it gets a repository of its own when it has been tried on a real Twilio account. The pattern already runs in Visitline, the working demo, which placed one real reminder call on December 11, 2026. A person answered and confirmed the visit.

This project is independent and is not affiliated with or endorsed by Twilio.

The `blueprints/outbound-reminders` folder of [busse/blueprints-for-twilio](https://github.com/busse/blueprints-for-twilio) is the source of this blueprint, and any standalone copy such as `busse/blueprint-outbound-reminders` is generated from it, so send issues and pull requests to busse/blueprints-for-twilio.

This is version 0.4.0. [CHANGELOG.md](CHANGELOG.md) says what changed in each version and what to do about it.

Ottersby Boiler Service is a fictional business. All data in this repo is synthetic.

## Know before you use it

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

## Architecture

A cron on a Cloudflare Worker runs the reminders job every minute. The job asks Postgres which reminders may go now, and Postgres releases each one once, under a row lock. For each released reminder the Worker asks Twilio Programmable Voice to place a call, through the Call resource of its REST API. When the customer answers, Twilio asks the Worker what to say, and the Worker hands the call to a Durable Object, which runs a Twilio Conversation Relay session through the Twilio Agent Connect SDK.

In the architecture picture, the database sits under both halves: it decides who may be called, and it holds back the visit until after the yes.

![A reminders job on a Cloudflare Worker asks Postgres which reminders may go, asks Twilio Programmable Voice to place each call, and a call object talks with the customer through Twilio Conversation Relay, reading the visit from Postgres only after the customer confirms who they are.](docs/architecture.svg)

The sequence shows the order that matters: the visit is read only after the identity check.

![A reminder call in order: Postgres releases only the reminders every rule allows, Twilio places the call, the call object asks for Becky Turner by name and checks her yes in code, and only then reads the visit, lists open times, and reschedules to the one she picks.](docs/reminder-sequence.svg)

[docs/architecture.md](docs/architecture.md) has the call's sequence, the components, and where each rule is enforced.

## The pattern in 751 lines

Read these in order. Together they're the reminder pattern: the rules that decide who may be called and when, the job that places only what those rules release, and the call that checks who answered before it reads the visit.

| Order | File | Lines | What it holds |
|---|---|---|---|
| 1 | `supabase/migrations/20261211130001_outbound_reminders.sql` | 145–161, 266–342 | The fixed contact hours and quiet hours, each reminder's refusal reasons, and `reminders_release`, which releases each reminder once under a row lock |
| 2 | `src/reminder-job.ts` | 60–83 | `runReminderJob`, which places only what the release returned |
| 3 | `src/call-session.ts` | 252–498 | What the call does with a request to stop, with news that the customer has died, with silence, and with one answer, in that order: a stop counts until the line closes, silence is asked about twice, and an answer goes to the identity check, then the visit question until the time is heard, then rescheduling |
| 4 | `src/opt-out.ts` | 31–100 | The spoken phrases that opt a number out with no model |
| 5 | `src/identity-check.ts` | 256–346 | `classifyIdentityAnswer` and `identityStep`, which read an answer to "Is this...?" in code, drop a "Hello?" said over the opening, and take no answer before the name |
| 6 | `supabase/migrations/20261211130001_outbound_reminders.sql` | 457–480 | `reminder_visit`, which refuses to return the visit until the call has recorded a yes |
| 7 | `src/heard.ts` | 52–82 | `whatWasHeard` and `hasHeard`, which work out how much of a line the customer had heard when they answered |
| 8 | `src/rescheduling.ts` | 463–603 | `meantTime`, `answerToOffer`, and `rescheduleTurn`, one turn after the visit question: a choice read in code and booked only if they heard that time, a time read back when the answer is unsure, and tools bound to that visit |
| 9 | `src/bereavement.ts` | 13–41 | `saysCustomerDied`, which hears that the customer has died with no model |

That's 751 lines. The rest is scaffolding: the tables and grants, the scheduler and attempt bookkeeping, open times and rebooking in the migration, the Worker's routes and signature check, the Twilio Agent Connect and Twilio Conversation Relay wiring carried from the platform blueprint, the Calls adapter and its off switch, the fake Twilio and seed for the local stack, the conversation script, and the tests.

## Security and production readiness

This blueprint is a reference for developers. It runs on synthetic data, and it isn't hardened for production traffic.

What it does today:

- Decides who may be contacted, and when, in Postgres functions that the job can't skip
- Releases each reminder once, even when several runs start at the same moment
- Asks for the customer by name, and checks the answer in code, before any model runs or any visit detail is read
- Opts a number out in code when the customer says "stop calling me" on a call. A text that's only STOP is handled by `handleTextOptOut`, which is tested against fakes. The blueprint has no inbound text route, and adding one is left to you, with your own carrier registration.
- Checks the Twilio signature on every webhook, over the URL and its query, so a reminder id can't be swapped
- Keeps real outbound calling off unless `OUTBOUND_CALLS_ENABLED` is exactly `true` and `CALL_BACK_NUMBER` holds a phone number
- Refuses to start the Agent Connect SDK unless its usage telemetry is off

A production deployment still needs a person's record of each consent, a time zone per customer, rate limits, and a review of what Twilio keeps about each call. [SECURITY.md](SECURITY.md) has the details.

## Key highlights

| Highlight | What you get |
|---|---|
| Rules in the database | `reminders_release` checks consent, opt-outs, the fixed contact hours, quiet hours, and the visit before any reminder leaves. |
| Once, under concurrency | Each reminder moves from waiting to sending in the statement that locks it, and a second run skips locked rows. |
| Identity before detail | The greeting names the customer and nothing else. The visit is read only after the call records a yes, and the database refuses to return it before that. |
| Opt-out in code | "Stop calling me" on a call is handled before any model sees it, over the opening and any goodbye, until the line closes. The text handler, `handleTextOptOut`, is ready for an inbound text route the blueprint doesn't have. |
| Rebooking to open times only | The database offers open times and refuses a move to any other time. |
| Voice ready for a real account, text against a fake | Calls go through Twilio's Call resource once you turn them on. No real call has been placed through this blueprint. Visitline, which it was cut from, placed its first real reminder call on December 11, 2026. Text reminders are built and tested automatically against a fake sender, and wiring a real sender is left to you, with your own carrier registration for US application-to-person messaging. |
| A local path with no account | `make dev` runs the Worker with a fake Twilio inside it, against a local Supabase stack. |

## Scenario

Becky Turner has her annual boiler service booked with Ottersby Boiler Service for tomorrow. She agreed to reminder calls when she booked. The day before, the assistant calls her, asks for her by name, and once she says it's her, reminds her of the visit. The time no longer works, so she asks to move it. The assistant offers three open times with the same engineer, and she picks the second one. The visit moves, and the call ends.

## Claim

No reminder is released without consent, after an opt-out, in quiet hours, or outside the fixed contact hours whatever the business sets, and two concurrent runs send each reminder once. On the call, the identity check happens in code before any detail is spoken, and "stop" opts a number out with no model deciding.

## Blueprint type

Pattern blueprint. It extends the [Twilio Agent Connect on Cloudflare Workers](../agent-connect-on-workers/) platform blueprint, whose voice wiring, call object, socket token, and signature check it reuses. The reminder rules live in Postgres and the conversation rules in `src/identity-check.ts`, `src/opt-out.ts`, and `src/rescheduling.ts`, none of which depends on Workers. We showed the pattern on Cloudflare Workers and Supabase only, and it hasn't been run on top of the Amazon Bedrock AgentCore or Microsoft Azure platform blueprints.

## What it runs on

Cloudflare Workers with a cron trigger and Durable Objects, Supabase Postgres through its REST API, and the `twilio-agent-connect` 2.8.0 SDK, used as published with no local patches. The local path runs the Worker with `wrangler dev` and a local Supabase stack, in Docker or, on a Mac with Apple silicon, without it. The Docker stack has its own project id, `outbound-reminders`, and its own ports, 54480 to 54489, so it runs next to any other local stack without touching it.

## Prerequisites

- [Node.js](https://nodejs.org) 24 or later, which includes npm. CI uses 24. On 25, npm prints a warning about Vitest.
- Make. On macOS, it comes with the Xcode Command Line Tools (`xcode-select --install`).
- For the database, one of these:
  - [Docker](https://docs.docker.com/get-docker/), running, and the [Supabase CLI](https://supabase.com/docs/guides/cli), version 2.109.0 or later
  - A Mac with Apple silicon, and `make db-start-direct` wherever this page says `make db-start`

The local path needs no Twilio account, no Cloudflare account, and no model key.

## Quick start

Run these in this directory, whether it's a copy or the repo's `blueprints/outbound-reminders`:

```sh
make help            # List every target in workflow order
make setup           # Check prerequisites and install dependencies
make db-start        # Start this blueprint's own Supabase stack, with the schema and seed
                     # Without Docker, on a Mac with Apple silicon: make db-start-direct
make dev             # Terminal 1: the fake-backed Worker on port 8792
make conversation    # Terminal 2: fire the cron, then play Becky's reminder call
make check           # Type check, then every test, the claim test included
make db-stop         # Stop this blueprint's stack and delete its data
```

## Set up

The [workshop guide](docs/workshop-guide.md) walks through each step with a time estimate. In short:

1. Run `git clone https://github.com/busse/blueprints-for-twilio.git`, then `cd blueprints-for-twilio/blueprints/outbound-reminders`. If you already have a copy, change to its directory.
2. Run `make setup`.
3. Start the database. Every other target works the same with either one.
   - With Docker running, run `make db-start`. The first start downloads the Supabase images, which can take several minutes. Later starts take about 20 seconds.
   - On a Mac with Apple silicon and no Docker, run `make db-start-direct`. The first start downloads Postgres, PostgREST, and Supabase Auth, about 160 MB in all, and refuses a file whose hash differs from the one in `scripts/direct-database.ts`. It keeps everything in `.direct-database/`, which git ignores.
4. Run `make dev` and leave it running.

## Try it

In a second terminal, with `make dev` running:

1. Run `make conversation`. It reseeds the data, fires the Worker's cron, answers Becky's call the way Twilio would, and plays her moving the visit. The last line shows what the database recorded.
2. Run `make conversation SCENARIO=confirm` to keep the visit instead.
3. Run `make conversation SCENARIO=someone-else`. Her husband answers, and the call ends without a word about the visit.
4. Run `make conversation SCENARIO=stop`. She asks not to be called again, and her consent to calls reads `opted_out`.
5. Run `make conversation SCENARIO=voicemail` to hear the message left on a machine.

The contact hours are real, so `make conversation` moves the fictional business to a time zone where it's daytime now. That's why the visit's local time can look odd, such as 8:00pm. The `make dev` terminal prints one `reminders.run` line per cron run and one line per step of the call. No log line holds a phone number or what anyone said.

## Demo scenarios

### Seed data

The seed is in `supabase/seed.sql`. Each visit is set a day and a few hours after the seed runs, with engineer Rick Dawson, so each one is inside the 48 hour lead time.

| Customer | Number | Consent on record | What the job does |
|---|---|---|---|
| Becky Turner | +1 555-0174 | Calls and texts | Calls her |
| Doug Palmer | +1 555-0175 | Agreed to calls, then said stop | Skips him, `opted_out` |
| Patty Duncan | +1 555-0176 | None | Skips her, `no_consent` |
| Tara Bennett | +1 555-0177 | Calls | Calls her |

The business's number is +1 555-0107.

### Suggested demo flow

1. Run `make conversation` and read who was called and who wasn't.
2. Run it with `SCENARIO=someone-else` and check that nothing about the visit was said.
3. Run it with `SCENARIO=stop` and read her consent to calls in the last line. Each run of `make conversation` starts again from the seed, so the next run calls her again.

## What the test proves

The claim is proven against this blueprint's own local Supabase stack:

- `test/claim.test.ts` runs the real reminders job with ports that record every call and text. Only customers who agreed to calls are called. An opt-out stops a reminder at once, and the release still refuses it if the row is put back to waiting. Every reminder waits inside quiet hours, and outside the fixed contact hours for every quiet-hours setting tried, in the night and in the evening. The business has no setting for the fixed hours. Six runs started together place each reminder once. The newest migration is applied to a database with older calls, where a wrong number that waited for another try is skipped and nothing else changes. Text reminders go only to customers who agreed to texts, and `handleTextOptOut`, called directly, opts a number out when a text is only STOP. The anon role can't call or read anything.
- `test/call.test.ts` bundles the fake-backed Worker with a Wrangler dry run and runs it in Miniflare with the real Agent Connect SDK, against the same stack. It fires the cron, reads the calls the fake Twilio was asked to place, and plays Twilio's side of each one. The greeting names the customer and nothing else, an instruction to skip the check is asked again, and no model runs until she confirms. Then she moves the visit to the second open time. In five more calls she talks over the assistant, once after a time was taken and once with Twilio's report arriving late, and only a time she heard is booked. A wrong number, "stop calling me", and a voicemail each end the call with no visit detail and no model, and each is recorded. A request to stop that the database refuses is kept by the Durable Object and saved once the database answers, before any later reminder. A forged request, a moved reminder id, and a call the database didn't place are refused. Nothing leaves the machine.
- `test/session.test.ts` runs the call object with the real Agent Connect SDK on a fake clock, with no network and no database. `test/phone.ts` plays Twilio's side as its documentation describes: it speaks each line at a steady rate, and stops it, or doesn't, when the customer talks over it. A "Hello?" over the opening doesn't stop it. A silent call is asked twice and then ends with a goodbye, said in full. A plain yes works at every speaking rate from 40 to 90 milliseconds a character. A voicemail greeting that says "Hi, this is Becky" doesn't get the visit read out. An answer over the goodbye to a silent line brings the call back once. "Stop calling me" is recorded over the opening, over a goodbye, and during a slow answer.
- `test/units.test.ts` checks 14 answers from someone who isn't the customer, 59 ways to ask for no more calls and 47 that aren't one, the Calls adapter and its off switch, how a choice among open times is read, and what the call does with an answer said over the list.

The parent repository's CI copies the blueprint to an empty directory, starts its Supabase stack with the Supabase CLI, and runs `make check`. Taking out the fixed contact hours or the consent check fails the claim test, taking out the row lock in `reminders_release` fails it in most runs, and letting any answer pass the identity check fails the call test.

## What has run against real Twilio

Automated tests cover everything in "What the test proves," against a real local Postgres and a fake Twilio. Every fact below comes from the repository's [testing status page](https://github.com/busse/blueprints-for-twilio/blob/main/docs/testing-status.md).

| What | Status |
|---|---|
| This blueprint's claim: consent, opt-outs, contact and quiet hours, each reminder once, the identity check before the visit, and rebooking to an open time | Run automatically against a real local Postgres and a fake Twilio, in the blueprint's own CI job |
| This blueprint's README, followed in a fresh copy on the local path | Run automatically against the local path by an automated agent, with the Docker images already downloaded. No person has followed it. |
| A reminder call placed through this blueprint on a real Twilio account | Not run. Nothing in this blueprint has been tested by a person. |
| Visitline's outbound reminder call, which this blueprint was cut from: the identity check, then a confirm, a rebooking, or a proposal | Run on a real account by a person, on December 11, 2026: one reminder call that confirmed the visit and ended the call itself, in 58 seconds over 3 turns. Its opening went badly: the callee's "Hello?" was taken as an unclear answer and the introduction was said twice, a reply was replaced by the guardrail, the seeded label "Demo caller" was spoken as part of the name, and the call ended with "Thank you for calling". Visitline and this blueprint now fix these in code, checked by a replay of that call on a fake clock, and no person has tested the fixes on a real call yet. A rebooking or a proposal on a reminder call, voicemail, no answer, a busy line, someone else answering, an opt-out on a call, and a retry haven't run on a real call. |
| Visitline placing a reminder call through Twilio's REST API with the API key | Run on a real account by a person, on December 11, 2026, from a firm's number through the Calls API |
| Text reminders, and a text that says STOP | Run automatically against a fake sender only. Texts are built, and no real sender is wired here or in Visitline. Connecting one, and registering with carriers for US application-to-person messaging, is left to you. No text has reached a real phone. |
| Visitline's inbound calls through Conversation Relay, whose voice wiring this blueprint reuses | Run on a real account by a person, on December 10, 2026, and again on December 11 and December 24, 2026 |

## Turn on real calls

Real outbound calling stays off until `OUTBOUND_CALLS_ENABLED` is exactly `true` on the Worker and `CALL_BACK_NUMBER` holds a number your customers can call back, in E.164 form such as `+15555550108`. Use the business's Twilio number only if something else answers it. The switch is a `[vars]` value in `wrangler.toml`, so you turn calls on by changing it there and deploying again. [Deploy it](WRITEUP.md#deploy-it) in the write-up lists the deploy steps and the secrets to set. With calls on, and with the account, API key, business number, call-back number, and public host set, the cron places one real call per released reminder, every minute, to the customer's real number, from the business's Twilio number. Every rule above still applies, so only customers with consent on record are called, and only in the contact hours.

Each call costs money on your Twilio account. On Twilio's [US voice pricing page](https://www.twilio.com/en-us/voice/pricing/us), read December 11, 2026 (the page says its prices are current as of October 2026), these list prices apply:

| Item | List price |
|---|---|
| An outbound call to a US number | $0.0140 a minute |
| Answering Machine Detection, which every reminder call asks for | $0.0075 a call |
| Twilio Conversation Relay, while the assistant talks | $0.07 a minute |
| A US local number | $1.15 a month |

A two minute answered call comes to about $0.18 at these prices, before Twilio Conversation Orchestrator and any model provider. A call that rings out costs the detection and little else. The page doesn't list Agent Connect or Conversation Orchestrator, so check your account's own usage before you turn calls on for real customers. Text reminders have no sender wired (`textPortOf` in `src/ports.ts` returns none), so turning on calls sends no text.

## Project structure

```text
src/                      The Worker, the reminders job, the call object, the identity check, opt-outs, and rescheduling
fakes/                    The fake-backed Worker for make dev and the tests: a fake Twilio and a counting model
supabase/                 Local stack config, the migration with every rule, and the seed
test/                     The claim test, the call test, the call on a fake clock, and the unit tests
scripts/conversation.ts   Fires the cron and plays one reminder call against make dev
scripts/scenarios.ts      What the customer says in each make conversation scenario
scripts/direct-database.ts  Runs the database without Docker (make db-start-direct)
scripts/local.ts          The local stack's address and keys, which scripts/stack-env.ts prints for make dev
docs/architecture.md      Components, the call's sequence, and where each rule is enforced
docs/workshop-guide.md    Timed path from a fresh copy to a working conversation
.github/workflows/ci.yml  CI for this blueprint's own repository
.env.example              The names a deployed Worker reads, with empty values
wrangler.toml             The deployable Worker, with its cron
Makefile                  Single entrypoint for every task
WRITEUP.md                The write-up: what we built and why
SECURITY.md               How to report a problem, and what production needs
COMPLIANCE.md             Services, licenses, and data handling
CONTRIBUTING.md           How to propose a change
AGENTS.md                 Guide for coding assistants that work in this repo
```

## References

- [Twilio Agent Connect TypeScript SDK](https://www.npmjs.com/package/twilio-agent-connect) (`twilio-agent-connect` 2.8.0)
- [Call resource](https://www.twilio.com/docs/voice/api/call-resource) and [Answering Machine Detection](https://www.twilio.com/docs/voice/answering-machine-detection)
- [Webhook security](https://www.twilio.com/docs/usage/webhooks/webhooks-security)
- [Twilio US voice pricing](https://www.twilio.com/en-us/voice/pricing/us)
- [Supabase CLI local development](https://supabase.com/docs/guides/local-development)
- [Cron triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) and [Miniflare](https://developers.cloudflare.com/workers/testing/miniflare/)

## Affiliation

This project is independent and is not affiliated with or endorsed by Twilio.

## License

This blueprint is released under the MIT license, in [LICENSE](LICENSE). Its source is part of [Blueprints for Twilio](https://github.com/busse/blueprints-for-twilio/tree/main/blueprints/outbound-reminders).
