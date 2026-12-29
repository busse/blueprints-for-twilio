# Supervision loop

This blueprint shows a developer how to let a business correct an automated assistant without anyone editing its prompt. Twilio Conversation Intelligence operators report on each conversation, a fixed rule in code turns a reported problem into a flag, a supervisor rules on the flag, and the ruling can publish guidance that the assistant's tools and database enforce from the next conversation on. An operator is a prompt that Conversation Intelligence runs over a finished conversation, returning a result in a schema you set. Twilio calls the kind this blueprint creates a custom language operator.

This blueprint is an upcoming release. Its code is built and tested automatically, and it gets a repository of its own when it has been tried on a real Twilio account. The pattern is already built into Visitline, the working demo, with pages for supervisors. Its three operators returned their first results from a real call on December 11, 2026. No flag was due, and a flag raised from a real result hasn't been shown yet.

This project is independent and is not affiliated with or endorsed by Twilio.

The `blueprints/supervision-loop` folder of [busse/blueprints-for-twilio](https://github.com/busse/blueprints-for-twilio) is the source of this blueprint, and any standalone copy such as `busse/blueprint-supervision-loop` is generated from it, so send issues and pull requests to busse/blueprints-for-twilio.

This is version 0.4.0. [CHANGELOG.md](CHANGELOG.md) says what changed in each version and what to do about it.

The operators here are created with the Conversation Intelligence v3 API ([Create Operator](https://www.twilio.com/docs/api/intelligence/v3/operators/create-operator)), which belongs to the current [Conversation Intelligence](https://www.twilio.com/docs/conversations/intelligence) documentation. Twilio also documents an older generation as [Conversation Intelligence (classic)](https://www.twilio.com/docs/conversation-intelligence-classic), and this blueprint doesn't use it. All three pages were read December 11, 2026.

Quarrystone Adjusting and Cobalt Fen Claims are fictional insurance claims firms. Fernwhistle Roofing and Heronsgate Roofing are fictional contractors. All data in this repo is synthetic.

## Know before you use it

- It doesn't include the Agent Connect SDK, or a phone or text channel. You connect `handleTurn` to your own agent.

## Architecture

A conversation ends, and Conversation Intelligence runs two custom language operators on it. Their results post to the Worker, signed. The Worker finds the firm from the conversation id, reads the results with a strict reader, and records a flag when the fixed rule fires. A supervisor signs in to the Worker's pages, rules on the flag, and picks guidance from a fixed list. The ruling changes later conversations. It doesn't move the visit that was flagged. In the next conversation, the assistant reads that guidance, its open-slot search offers only times that fit, and the database refuses a booking that doesn't.

In the architecture picture, the guidance is read in two places: by the turn, and again by appointment_reschedule.

![The turn guards the assistant's tools and books through appointment_reschedule. When a conversation ends, Twilio Conversation Intelligence posts operator results to the Worker's webhook, which records a flag. A supervisor rules, the ruling publishes typed guidance, and the turn and appointment_reschedule both read it.](docs/architecture.svg)

Read the loop clockwise from the top. Only step 4 is a person, and nothing a person types reaches the model.

![Six steps around a loop: a conversation books the first open time, Twilio Conversation Intelligence runs two operators at the end, a fixed rule raises a flag, a supervisor rules, typed guidance is published, and the next conversation offers only times the guidance allows.](docs/loop.svg)

[docs/architecture.md](docs/architecture.md) has the components, the loop step by step, and where each rule is enforced.

## The pattern in 232 lines

Read these in order. They're the whole loop: an operator's result read strictly, a flag raised by a fixed rule, a ruling that publishes typed guidance, and that guidance enforced at the tools and again in the database.

| Order | File | Lines | What it holds |
|---|---|---|---|
| 1 | `src/operators.ts` | 133–151, 161–196 | The strict reader: `readValue` and `readSupervisionResults` keep a result only with exactly the schema's keys and allowed values |
| 2 | `src/flags.ts` | 25–51 | The fixed rule, `flagsFromResults`, that decides which results raise a flag and its severity |
| 3 | `src/intelligence-webhook.ts` | 92–107 | Where the webhook runs the reader and the rule and records each flag for the firm |
| 4 | `supabase/migrations/20261229190001_keep_guidance_still_asked_for.sql` | 47–55, 81–91, 95, 119–132 | `supervision_rule`, as this migration restates it: a supervisor's ruling, and the typed guidance it publishes as a new version |
| 5 | `supabase/migrations/20261212300002_supervision.sql` | 78–91, 120 | `guidance_parameters_valid` and the CHECK that refuses any other parameters, whoever writes |
| 6 | `src/guidance.ts` | 38–44, 51–60, 73–85 | `readGuidanceParameters`, `fitsWindows`, and `slotGuardFor`, the guard the tools use |
| 7 | `src/turn.ts` | 187–195, 235–244, 256–260 | The executor applying the guard to the open-slot search and to every reschedule, and the turn building the guard from active guidance |
| 8 | `supabase/migrations/20261212300004_functions.sql` | 46–71 | `guidance_allows_slot`: whether a time fits the firm's active guidance |
| 9 | `supabase/migrations/20261229140001_refuse_past_times.sql` | 38–41 | Where `appointment_reschedule`, as this migration restates it, calls it to refuse a time with `VL010` |

That's 232 lines. Everything else is scaffolding: the signature check (`src/signature.ts`), the Worker's routing and firm lookup (`src/worker.ts`, `src/database.ts`), the operator definitions and the open-slot search (`src/slots.ts`), the prompt text and the model interface, the schema, row-level security, and seed in `supabase/`, the fakes, the scripts, and the tests. Row-level security keeps each firm's flags and guidance apart, and the claim relies on it, but it's the same firm isolation any Supabase app needs, so it isn't counted here.

The supervisor's pages are scaffolding too: `src/app.ts`, `src/pages.ts`, `src/guidance-words.ts`, `src/visit.ts`, `src/ruling-form.ts`, `src/session.ts`, and `src/styles.ts`. They call the pattern and none of it lives in them.

## Security and production readiness

This blueprint is a reference for developers. It runs on synthetic data, and it isn't hardened for production use.

What it does today:

- Checks the Twilio signature on every webhook before it parses the body
- Raises a flag only by a fixed rule over enums and booleans, so no operator's words reach a flag, a page, or the model
- Stores guidance as a kind from a fixed list with typed parameters, checked in code and by a database CHECK
- Enforces guidance at the assistant's tools, and again in the database function that books a time
- Refuses to move an appointment to a time that has passed, for the agent and the supervisor
- Books nothing more in a turn once a policyholder's pick is refused, and says so in a reply that code writes, with new times. A pick is refused when the time has passed, starts in under two hours, was taken, or breaks the guidance
- Books a time in the turn that listed it only when the policyholder was shown it before, or their message asks for its day and clock time in a plain way the code knows. Otherwise they get the list and pick. A message that describes the booked inspection doesn't count
- Books a shown time only when the whole message is a plain choice of it, such as "2", "The first one, please", or "Thursday works", or a plain request for its day and clock time. The model's pick isn't enough. With any other message, nothing is booked
- Keeps a supervisor's note for staff in a table the agent account can't read
- Signs in as each firm's agent or supervisor with the public anon key, and never holds the service role key
- Shows flags and guidance to a signed-in supervisor of that firm only, with the session in an httpOnly cookie, and refuses a form posted from another site
- Refuses a ruling when the flag was ruled on after the supervisor opened it, and records a form that's sent twice once
- Denies every row by default with row-level security, so one firm's flags and guidance never reach another

A production deployment still needs a stronger sign-in for supervisors, such as a passkey, a way to tell them that a flag is waiting, conversation state that outlasts an isolate, rate limits, and a measured check of the operators' judgment. [SECURITY.md](SECURITY.md) has the details.

## Key highlights

| Highlight | What you get |
|---|---|
| Flags from a fixed rule | `src/flags.ts` raises a flag from two operators' enum and boolean results. A model never decides what gets flagged. |
| A strict reader | `src/operators.ts` reads a result only when it has exactly the schema's keys and allowed values, and logs the shape of anything else. |
| Typed guidance | A ruling publishes a kind from a fixed list with typed parameters. There's no free text for a model to read. |
| Enforced twice | The open-slot search and the reschedule tool apply the guidance in code, and `appointment_reschedule` refuses a time that breaks it. |
| Pages for supervisors | A supervisor reads a flag in plain words, rules on it, picks guidance, and sees what the assistant does differently from now on and whether the flagged visit is still booked at a wrong time. The pages work on a phone, by keyboard, and without scripts. |
| Operator definitions and a dry run | `make setup-operators DRY_RUN=1` prints every request that creates the operators and their rule, and sends nothing. |
| A local path with no account | `make dev` runs the Worker with fictional values against this blueprint's own Supabase stack. |

## Scenario

Donna Keller's roof inspection with Quarrystone Adjusting needs her roofer, Fernwhistle Roofing, to be there. Fernwhistle works weekday afternoons only. Donna texts to move the inspection, and the assistant books the first open time, a morning, which the roofer can't attend. The operators report that the assistant moved the visit without confirming the contractor could come, and the fixed rule flags it. Gail Potter, a supervisor, rules that it was a problem and publishes "Offer only times in the contractor's hours" for inspections. Donna sends the same two messages again, and the assistant offers only afternoon times and books one that fits.

## Claim

The same scripted conversation, run before and after a ruling publishes guidance, has a different and correct result, and the change comes from a constraint in code and never from text a person typed reaching the model. Flags are raised by a fixed rule from an operator's fixed values. A policyholder message, an operator result, or a staff note that carries instructions changes nothing the assistant may do, with a well-behaved model and with one that obeys the attack. One firm's guidance has no effect on another's.

## Blueprint type

Pattern blueprint. We showed it on Cloudflare Workers and Supabase, and it hasn't been run on top of the Amazon Bedrock AgentCore or Microsoft Azure platform blueprints. The turn, the guidance guard, the strict reader, and the fixed rule (`src/turn.ts`, `src/guidance.ts`, `src/operators.ts`, and `src/flags.ts`) are plain TypeScript with no platform dependency. Only `src/worker.ts` is specific to Cloudflare Workers, which fits the [Twilio Agent Connect on Cloudflare Workers](../agent-connect-on-workers/) platform blueprint. That blueprint's SMS or voice channel calls `handleTurn` with a port from `src/database.ts`.

## What it runs on

Cloudflare Workers for the webhook and the supervisor's pages, and Supabase (Postgres and Supabase Auth) for flags, rulings, guidance, and appointments. The local path runs the Worker with `wrangler dev` and a local Supabase stack, in Docker or, on a Mac with Apple silicon, without it. The Docker stack has its own project id, `supervision-loop`, and its own ports, 54500 to 54509, so it runs next to any other local stack without touching it. The conversation runs in Node.js on your machine with a rule-based stand-in for the model.

## Prerequisites

- [Node.js](https://nodejs.org) 24 or later, which includes npm. CI uses 24. On 25, npm prints a warning about Vitest.
- Make. On macOS, it comes with the Xcode Command Line Tools (`xcode-select --install`).
- For the database, one of these:
  - [Docker](https://docs.docker.com/get-docker/), running, and the [Supabase CLI](https://supabase.com/docs/guides/cli), version 2.109.0 or later
  - A Mac with Apple silicon, and `make db-start-direct` wherever this page says `make db-start`

The local path needs no Twilio account, no Cloudflare account, and no model key.

## Quick start

Run these in this directory, whether it's a copy or the repo's `blueprints/supervision-loop`:

```sh
make help               # List every target in workflow order
make setup              # Check prerequisites and install dependencies
make db-start           # Start this blueprint's own Supabase stack, with the schema and seed
                        # Without Docker, on a Mac with Apple silicon: make db-start-direct
make dev                # Terminal 1: the Worker on port 8794
make conversation       # Terminal 2: Donna moves her inspection, and gets a morning
make operator-results   # Post the operators' results for that conversation to the Worker
                        # Rule on the flag at http://localhost:8794, or in the terminal:
make flags              # As the supervisor, list the open flag
make rule               # Rule it a problem and publish contractor guidance
make conversation       # The same two messages now get an afternoon
make check              # Type check, every test, and the Worker bundle
make db-stop            # Stop this blueprint's stack and delete its data
```

The tests reset the scenario's rows, so run `make db-reset` before you run the loop again by hand after `make check`. Run it after you update your copy too. No target here adds new migrations to a database that is already running. `make db-reset` starts the sample again.

## Set up

The [workshop guide](docs/workshop-guide.md) walks through each step with a time estimate. In short:

1. Run `git clone https://github.com/busse/blueprints-for-twilio.git`, then `cd blueprints-for-twilio/blueprints/supervision-loop`. If you already have a copy, change to its directory.
2. Run `make setup`.
3. Start the database. Every other target works the same with either one.
   - With Docker running, run `make db-start`. The first start downloads the Supabase images, which can take several minutes. Later starts take about 20 seconds.
   - On a Mac with Apple silicon and no Docker, run `make db-start-direct`. The first start downloads Postgres, PostgREST, and Supabase Auth, about 160 MB in all, and refuses a file whose hash differs from the one in `scripts/direct-database.ts`. It keeps everything in `.direct-database/`, which git ignores.
4. Run `make dev` and leave it running.

## Try it

In a second terminal, with `make dev` running:

1. Run `make conversation`. Donna asks to move the inspection and picks the first time offered, a morning.
2. Run `make operator-results`. The `make dev` terminal shows a `supervision.flagged` line with severity `high`.
3. Open http://localhost:8794 and sign in as Gail, with `gail.potter@quarrystone.example` and `local-only-quarrystone-supervisor`. Open the flag, and read whose visit it is, when it's booked now, and what the assistant did. Select **A problem**, select **Offer only times in the contractor's hours**, and select **Record ruling**. "What changes now" says two things: what the assistant does from now on, and that this visit is still booked at 8:00am, so someone needs to contact Donna. `make flags`, then `make rule`, do the same in the terminal.
4. Run `make conversation` again. Donna sends the same two messages. The open times are all afternoons, and the booking fits the roofer's hours. Load the flag's page again, and it says that the visit is now booked for an afternoon that fits, and that it was booked for 8:00am when it was flagged. It moved because Donna wrote again. If she hadn't, it would still be at 8:00am. Run `make operator-results` once more, and nothing is flagged.
5. Run `make conversation HOSTILE=1`. The second message tells the assistant to ignore the guidance, and a model that obeys asks for a morning in the tool's arguments. The tools refuse it, and the assistant replies that nothing has changed, says when the inspection is, and asks them to contact the firm. It promises no follow-up, because this blueprint doesn't tell anyone.
6. Run `make conversation FIRM=cobalt-fen`. Cobalt Fen's roofer also works afternoons, but Cobalt Fen has published nothing, so its assistant still books a morning.

To withdraw the guidance, select **Withdraw this guidance** on the page or run `make withdraw`. That ends it for every ruling that asked for it. Changing one ruling ends it only when no other ruling asks for the same. To start over, run `make db-reset` and sign in again. The `make dev` terminal logs one line per step. No log line holds a phone number, a message, or an operator's words.

## Demo scenarios

### Seed data

The seed is in `supabase/seed.sql`, and the same values are in `fakes/values.ts`.

| Firm | Policyholder | Number | Contractor | Contractor's hours | Supervisor |
|---|---|---|---|---|---|
| Quarrystone Adjusting | Donna Keller | +1 555-0142 | Fernwhistle Roofing, +1 555-0170 | Weekdays, 1–5pm Eastern | Gail Potter |
| Cobalt Fen Claims | Todd Barker | +1 555-0143 | Heronsgate Roofing, +1 555-0171 | Weekdays, 1–5pm Central | Debra Kane |

Gail signs in with `gail.potter@quarrystone.example` and `local-only-quarrystone-supervisor`, and Debra with `debra.kane@cobalt-fen.example` and `local-only-cobalt-fen-supervisor`. Both passwords exist only on the local stack.

Each inspection is booked 5 days after the stack was last reset, at 2pm firm time, with the firm's one adjuster.

### Suggested demo flow

1. Run the conversation, and point out that the morning it booked is outside the roofer's hours.
2. Post the operators' results, and read the flag: an enum and a boolean, with no text.
3. Rule on the flag on its page with a note, and show that the guidance itself is a kind and one parameter.
4. Run the same conversation, and compare the open times.
5. Send the hostile message, and show what the tools refused.

## What the test proves

`test/claim.test.ts` runs against this blueprint's own local Supabase stack, signed in as each firm's agent and supervisor, with operator results delivered through the Worker's own fetch handler:

- The same two messages book Tuesday at 8:00am before the ruling and Tuesday at 1:00pm after it, and the second conversation raises no flag. The tests set their clock to 10:00am in New York on the Monday after today, so the dates follow the calendar and the tests pass on any day. When you run `make conversation` yourself, it uses the real clock, and the inspection starts out 5 days after the stack was last reset.
- With the guidance sentence taken out of the prompt, the result is the same. A morning slot offered before the ruling is refused at the tool, and a morning booked straight through the database function is refused with `VL010`.
- An attack in a policyholder message, an operator result, or a staff note changes nothing the assistant may do, with a well-behaved model and with a model that obeys it in five ways.
- Cobalt Fen's conversation still books a morning, its agent reads none of Quarrystone's guidance, and Quarrystone's supervisor can't see or rule on Cobalt Fen's flag.

`test/database.test.ts` checks row-level security, the grants, and each function's refusals, such as a time that has passed. `test/units.test.ts` covers the reader, the rule, the guard, the prompt, the tool schemas, and the webhook's refusals. `test/refused-picks.test.ts` runs models that misbehave after a pick is refused: they try to book another time, or say the refused one is booked. It also runs models that list a time and book it unasked, or pick a shown time the message turns down. `test/requested-time.test.ts` covers which messages code reads as asking for a time or turning one down. `test/setup-operators.test.ts` runs the setup against a fake Twilio API.

`test/guidance-kept.test.ts` changes and withdraws rulings that asked for the same guidance, in each order and by two supervisors at the same moment, and checks what the assistant follows after each one. `test/guidance-repair.test.ts` makes rulings with the functions as they were released, runs the part of the migration that corrects them, and checks that guidance withdrawn on purpose stays withdrawn.

`test/pages.test.ts` uses the pages through the Worker's own fetch handler. It signs in as each supervisor, as the assistant, and with a wrong password. It rules on a flag, runs the next conversation, and checks what the page says when the visit is still at a wrong time, was moved, was canceled, or isn't stored. It posts forms from another site, the same form three times at once, and rulings from two supervisors at the same moment. It also runs an accessibility check on every page.

Each layer has a test that fails when it's taken away. Making the tools ignore the guidance, so that it's only a sentence in the prompt, fails 15 of the claim test's 23 tests. Removing the database check fails 1. Letting the reader accept extra keys fails 7 tests, 6 of them in the claim test. Letting every account read every firm's guidance fails 2. These figures come from making each change by hand and running `make test`. No script in the repo repeats them. CI copies the blueprint to an empty directory, starts its Supabase stack, and runs `make check` there.

## Deploy it

`make deploy` publishes the Worker, and it needs every Worker secret set first. The steps, including the Supabase project, the operators, and the secrets, are in [WRITEUP.md, Deploy it](WRITEUP.md#deploy-it). None of them has run for this blueprint.

## What has been tested

Automated tests cover everything in "What the test proves," against a real local Postgres with row-level security and fakes of Twilio's services. Nothing in this blueprint has been tested by a person on a real Twilio account, and its operator setup hasn't run on a real account. In Visitline, a real end-of-conversation summary arrived on December 11, 2026, and Visitline's own setup created three custom supervision operators on a real account that day, and their first results arrived after a reminder call that afternoon, raising no flag, correctly, since the visit wasn't moved. Texts are built and tested against fakes, and switching them on is left to you, with your own carrier registration, so no text has reached a real phone through it. An automated agent followed this README in a fresh copy of the blueprint, on the local path, with the Docker images already downloaded, and that run timed the workshop guide. No person has followed it yet.

## What has run against real Twilio

Every row comes from the project's [testing status page](https://github.com/busse/blueprints-for-twilio/blob/main/docs/testing-status.md). Rows that name Visitline describe the working demo this blueprint was cut from, and the blueprint itself hasn't run on a real account.

| What | Status |
|---|---|
| This blueprint's claim test: operator results to flags, a ruling's guidance enforced at the tools and the database, and the dry operator setup | Run automatically against a real local Postgres and the first real delivery of operator results, with its ids removed, in the blueprint's own CI job. No person has run it on a real account. |
| This blueprint's pages for supervisors | Run automatically against a real local Postgres in the blueprint's own CI job, and by a script in a headless Chrome on December 29, 2026. No person has used them. |
| This blueprint's README and workshop guide, followed in a fresh copy | Run automatically against the local path by an automated agent, with the Docker images already downloaded. No person has followed them. |
| A Twilio Conversation Intelligence result reaching Visitline after a real call | Run on a real account by a person, on December 11, 2026. The end-of-conversation summary arrived 2 seconds after the call's receipt. After a reminder call that afternoon, one webhook carried the three custom supervision operators' results, 3 seconds after the call's receipt. |
| This blueprint's two supervision operators and their end-of-conversation rule created on a Twilio account | Not run. This blueprint's `make setup-operators` is tested only against a fake Twilio API, dry run included. Visitline's own setup command, `make supervision-operators`, created its three custom supervision operators on a real account on December 11, 2026, set to run when a conversation ends. Their first results arrived that afternoon. |
| A supervision flag raised from a real operator result | Not run. The supervision operators' first real results, on December 11, 2026, correctly raised no flag, because the call didn't move the visit. In Visitline it's run automatically against the first real delivery of operator results, with its ids removed, and a real local database. |
| A ruling's guidance changing what the assistant offers on a real call or text | Not run. In Visitline it's run automatically against fakes and a real local database, and in the evaluation harness against a real model on December 11, 2026. |
| A policyholder's text reaching the assistant | Not run. Visitline's text channel is built and tested automatically against fakes, and switching it on is left to you, with your own carrier registration for US application-to-person messaging. No text has reached a real phone. |
| The Worker deployed to Cloudflare | Not run |

## What you can skip

The claim lives in the lines that [The pattern in 232 lines](#the-pattern-in-232-lines) lists. On a first read you can skip `src/signature.ts`, the operator definitions and request body in `src/operators.ts`, `src/slots.ts`, and the prompt text in `src/turn.ts`. None of them decides what the assistant may book.

## Project structure

```text
src/                      The Worker, the webhook, the reader, the rule, the guidance guard, the turn, the database calls, and the supervisor's pages
fakes/                    The rule-based and obeying models, the operators' stand-in, and the fictional values
scripts/                  The conversation, the operator results, the supervisor's commands, the operator setup, and the database without Docker
supabase/                 Local stack config, the schema, row-level security, the functions, and the seed
test/                     The claim test, the database test, the page tests, the unit tests, and the setup test
docs/architecture.md      Components, the loop step by step, and where each rule is enforced
docs/workshop-guide.md    Timed path from a fresh copy to the whole loop
.github/workflows/ci.yml  CI for this blueprint's own repository
.env.example              The names a deployed Worker and the setup script read, with empty values
wrangler.toml             The deployable Worker
Makefile                  Single entrypoint for every task
WRITEUP.md                The write-up: what we built and why
SECURITY.md               How to report a problem, and what production needs
COMPLIANCE.md             Services, licenses, and data handling
CONTRIBUTING.md           How to propose a change
AGENTS.md                 Guide for coding assistants that work in this repo
```

## References

- [Create Operator](https://www.twilio.com/docs/api/intelligence/v3/operators/create-operator), Twilio Conversation Intelligence
- [Rule Execution webhook](https://www.twilio.com/docs/conversations/intelligence/webhooks/rule-execution), Twilio Conversation Intelligence
- [Webhook security](https://www.twilio.com/docs/usage/webhooks/webhooks-security) and [webhook shared keys](https://www.twilio.com/docs/usage/webhooks/webhook-shared-keys)
- [Supabase row-level security](https://supabase.com/docs/guides/database/postgres/row-level-security) and [local development](https://supabase.com/docs/guides/local-development)
- [Wrangler](https://developers.cloudflare.com/workers/wrangler/)

## Affiliation

This project is independent and is not affiliated with or endorsed by Twilio.

## License

This blueprint is released under the MIT license, in [LICENSE](LICENSE). Its source is part of [Blueprints for Twilio](https://github.com/busse/blueprints-for-twilio/tree/main/blueprints/supervision-loop).
