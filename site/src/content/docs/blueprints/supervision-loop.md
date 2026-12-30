---
title: Supervision loop
description: Turn a supervisor's ruling on a conversation into a limit a Twilio Agent Connect agent follows next time, using Conversation Intelligence results.
---

<div class="blueprint-summary"><span class="pill pill-pattern">Pattern</span> <span class="pill pill-upcoming">Upcoming release</span> <span class="state state-working">Built, tested against fakes</span><p>The blueprint is in the repository at <a href="https://github.com/busse/blueprints-for-twilio/tree/main/blueprints/supervision-loop"><code>blueprints/supervision-loop/</code></a>. Its tests run against a real local Postgres and the first real delivery of operator results, with its ids removed. In Visitline, the operators' first real results arrived on December 11, 2026, and correctly raised no flag.</p></div>

This pattern blueprint shows how a business can correct an automated assistant without anyone editing its prompt. Twilio Conversation Intelligence runs custom language operators when a conversation ends, a fixed rule in code turns their results into a flag, a supervisor rules on the flag, and the ruling can publish guidance that the assistant follows from its next conversation. It was cut from the supervision loop in Visitline, the working demo, and trimmed to one mistake and one fix, for two fictional claims firms.

This blueprint is an upcoming release. Its code is built and tested automatically, and it gets a repository of its own when it has been tried on a real Twilio account. The pattern is already built into Visitline, the working demo, with pages for supervisors. Its three operators returned their first results from a real call on December 11, 2026. No flag was due, and a flag raised from a real result hasn't been shown yet.

This project is independent and is not affiliated with or endorsed by Twilio.

An operator is a prompt Conversation Intelligence runs over a finished conversation, returning a result in a schema you set. This blueprint creates its operators with the Conversation Intelligence v3 API, which belongs to the current [Conversation Intelligence](https://www.twilio.com/docs/conversations/intelligence) documentation. Twilio documents an older generation as [Conversation Intelligence (classic)](https://www.twilio.com/docs/conversation-intelligence-classic), which the blueprint doesn't use. Both pages were read December 11, 2026.

## Watch it in 94 seconds

<video class="page-film" controls playsinline preload="none" width="1080" height="1920" poster="/film/supervision-loop-poster.jpg" aria-label="A supervisor corrects the assistant once, and it offers only times that fit in the next conversation. 1 minute 34 seconds, with sound and captions in the picture."><source src="/film/supervision-loop.mp4" type="video/mp4"><track kind="captions" src="/film/supervision-loop.en.vtt" srclang="en" label="English"></video>

The assistant books a time when the roofer can't be there. The supervisor corrects it once, and the next conversation offers only times that fit. The people and firms are made up, stand-ins play the language model and Twilio's results, and the voice is made by a computer.

## Know before you use it

- It doesn't include the Agent Connect SDK, or a phone or text channel. You connect `handleTurn` to your own agent.

## Scenario

Donna Keller's roof inspection with Quarrystone Adjusting needs her roofer, Fernwhistle Roofing, a fictional contractor that works weekday afternoons only. She texts to move it, and the assistant books the first open time, a morning. The operators report that the assistant moved the visit without confirming the contractor could attend, and the rule flags it. A supervisor rules that it was a problem and publishes "Offer only times in the contractor's hours" for inspections. Donna sends the same two messages again, and the assistant offers only afternoon times and books one that fits.

## Claim

The same scripted conversation, run before and after a ruling publishes guidance, has a different and correct result, and the change comes from a constraint in code and never from text a person typed reaching the model. Flags are raised by a fixed rule from an operator's fixed values. A policyholder message, an operator result, or a staff note that carries instructions changes nothing the assistant may do, with a well-behaved model and with one that obeys the attack. One firm's guidance has no effect on another's.

## What it runs on

This is a pattern blueprint. It was shown on Cloudflare Workers and Supabase, and it hasn't been run on top of the Amazon Bedrock AgentCore or Microsoft Azure platform blueprints. Its turn, guidance guard, strict reader, and fixed rule are plain TypeScript with no platform dependency. Its webhook runs on Cloudflare Workers, which fits [Twilio Agent Connect on Cloudflare Workers](/blueprints/agent-connect-on-cloudflare-workers/), and its data lives in Supabase.

In the architecture picture, the guidance is read in two places: by the turn, and again by appointment_reschedule.

![The turn guards the assistant's tools and books through appointment_reschedule. When a conversation ends, Twilio Conversation Intelligence posts operator results to the Worker's webhook, which records a flag. A supervisor rules, the ruling publishes typed guidance, and the turn and appointment_reschedule both read it.](./supervision-loop.svg)

Read the loop clockwise from the top. Only step 4 is a person, and nothing a person types reaches the model.

![Six steps around a loop: a conversation books the first open time, Twilio Conversation Intelligence runs two operators at the end, a fixed rule raises a flag, a supervisor rules, typed guidance is published, and the next conversation offers only times the guidance allows.](./supervision-loop-loop.svg)

| Part | What it does |
|---|---|
| Strict reader and fixed rule | Reads two operators' enum and boolean results, and raises a flag by a rule in code |
| Firm lookup | Finds the firm from the conversation id, through each firm's own agent session |
| Typed guidance | A ruling publishes a kind from a fixed list with typed parameters, never free text |
| Supervisor's pages | A supervisor signs in, reads a flag, rules on it, picks guidance, and sees what the assistant does differently from now on. A ruling doesn't move the flagged visit, and the page says when someone still has to contact the customer |
| Two checks | The assistant's tools offer and book only times that fit, and the database refuses a time that doesn't |

## Set it up

You need Node.js 24 or later, Make (on macOS it comes with the Xcode Command Line Tools), and either Docker with the Supabase CLI or a Mac with Apple silicon, where the database also runs without them. You don't need a Twilio account: you play the policyholder and Conversation Intelligence with `make` targets, and the supervisor in a browser. The blueprint's workshop guide times the path at about 35 minutes.

1. Run `git clone https://github.com/busse/blueprints-for-twilio.git`, then `cd blueprints-for-twilio/blueprints/supervision-loop`.
2. Run `make setup`, then `make db-start`, or `make db-start-direct` without Docker. The stack uses ports 54500 to 54509, so it runs next to any other local stack.
3. Run `make dev` and leave it running.
4. In a second terminal, run `make conversation` and `make operator-results`. Then rule on the flag at http://localhost:8794. The blueprint's README has the sign-in. `make flags` and `make rule` do the same in the terminal.
5. Run `make conversation` again, and compare the open times.
6. Run `make check`, then `make db-stop`.

`make setup-operators DRY_RUN=1` prints every request that would create the two operators and their end-of-conversation rule, and sends nothing.

## What its test proves

The claim test runs against the blueprint's own local Supabase stack, signed in as each firm's agent and supervisor:

- The same two messages book a morning before the ruling and an afternoon after it, and the second conversation raises no flag. The test's dates follow the calendar, so it passes on any day.
- With the guidance sentence taken out of the prompt, the result is the same. A slot offered before the ruling is refused at the tool, and a time booked straight through the database is refused there.
- An attack in a policyholder message, an operator result, or a staff note changes nothing the assistant may do, with a well-behaved model and with a model that obeys it in five ways.
- The other firm's conversation still books a morning, its agent reads none of the first firm's guidance, and the first firm's supervisor can't see or rule on the other firm's flag.

CI copies the blueprint to an empty directory, starts its stack, and runs every test there. Taking the guidance check away from the tools fails 15 of the claim test's 23 tests, and taking it out of the database fails 1.

## Design decisions

### We raise flags with a fixed rule in code

The alternative was a model that reads the conversation and decides what deserves a supervisor. We didn't choose it because the decision would then depend on text a policyholder controls. The tradeoff is that the rule finds only the mistake it was written for.

### Every operator result is an enum or a boolean, read strictly

A result is read only with exactly the schema's keys and allowed values. The alternative was an operator that explains its answer in a sentence. We didn't choose it because that sentence would reach a flag and a supervisor's page. The tradeoff is that the reader drops every result if Twilio's real payload differs from the documentation. One real delivery, on December 11, 2026, was read as expected. Assumptions it didn't cover are still unconfirmed.

### Guidance is a kind from a fixed list with typed parameters

The alternative was a lesson the supervisor types, added to the prompt. We didn't choose it because typed text is a path for prompt injection into every later conversation, and a model can ignore it. The tradeoff is that a new kind of guidance needs a migration, code, and tests.

### We enforce guidance at the tools and again in the database

Visitline checks guidance in the database only when the firm's agent books, so staff there can still book any time. This blueprint checks every caller, so that a person, a script, or a buggy tool can't book a time the guidance refuses either. The tradeoff is two checks that must agree, and the claim test runs both.

### The staff note lives where the agent can't read it

The alternative was a note on the guidance row. We didn't choose it because the agent reads that row. The tradeoff is a second table for staff pages.

## What automated tests cover and what a person has tested

Automated tests cover the claim against a real local Postgres with row-level security, the Worker's own webhook handler, and a fake Twilio API for the operator setup. Nothing in this blueprint has been tested by a person on a real Twilio account. The blueprint's own operator setup hasn't run on a real account. In Visitline, three custom supervision operators were created on a real Twilio account on December 11, 2026, with `make supervision-operators`, and set to run when a conversation ends. Their first results arrived after a reminder call that afternoon and raised no flag, correctly, since the visit wasn't moved. Texts are built and tested against fakes, and switching them on is left to you, with your own carrier registration for US application-to-person messaging. No text has reached a real phone through it. An automated agent followed the blueprint's README in a fresh copy, on the local path, with the Docker images already downloaded, and that run timed the workshop guide. No person has followed it yet.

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

## What a real account hasn't confirmed

- Where a real result carries the conversation id and the operator's name, and that its JSON matches the schema exactly
- Whether Conversation Intelligence signs its webhook with the shared signing key or the auth token
- That the operators judge real conversations the way their prompts ask
- The operator setup, the Worker, and the database on real accounts

## State

Built and tested against fakes and a local Postgres in its own tests. The blueprint hasn't run on a real account. In Visitline, the operators' first real results arrived on December 11, 2026, and correctly raised no flag.
