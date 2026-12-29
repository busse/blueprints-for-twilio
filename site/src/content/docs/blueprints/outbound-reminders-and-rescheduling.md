---
title: Outbound reminders and rescheduling
description: Have a Twilio Agent Connect agent call customers before a visit and move it if needed, with consent and calling hours checked in Postgres.
---

<div class="blueprint-summary"><span class="pill pill-pattern">Pattern</span> <span class="pill pill-upcoming">Upcoming release</span> <span class="state state-working">Built, tested against fakes</span><p>The blueprint is in the repository at <a href="https://github.com/busse/blueprints-for-twilio/tree/main/blueprints/outbound-reminders"><code>blueprints/outbound-reminders/</code></a>. Its tests run against a real local Postgres and a fake Twilio. No call has been placed through it on a real Twilio account.</p></div>

This pattern blueprint shows an assistant built on Twilio Agent Connect that starts the conversation. It calls a customer the day before a visit, checks it's speaking with the right person, and offers open times when the visit no longer works. It calls only customers who agreed to calls, never after they've said stop, and only inside fixed contact hours and outside the business's quiet hours. It was cut from the reminders in Visitline, the working demo, and trimmed to one fictional business and one scenario.

This blueprint is an upcoming release. Its code is built and tested automatically, and it gets a repository of its own when it has been tried on a real Twilio account. The pattern already runs in Visitline, the working demo, which placed one real reminder call on December 11, 2026. A person answered and confirmed the visit.

This project is independent and is not affiliated with or endorsed by Twilio.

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

## Scenario

Becky Turner has her annual boiler service booked with Ottersby Boiler Service for tomorrow, and she agreed to reminder calls when she booked. The assistant calls her, asks for her by name, and once she says it's her, reminds her of the visit. The time no longer works, so it offers three open times with the same engineer, and she picks the second.

## Claim

No reminder is released without consent, after an opt-out, in quiet hours, or outside the fixed contact hours whatever the business sets, and two concurrent runs send each reminder once. On the call, the identity check happens in code before any detail is spoken, and "stop" opts a number out with no model deciding.

## What it runs on

This is a pattern blueprint. It extends [Twilio Agent Connect on Cloudflare Workers](/blueprints/agent-connect-on-cloudflare-workers/), whose voice wiring, call object, and signature check it reuses, and adds a cron and Supabase Postgres. The rules live in Postgres functions and in TypeScript with no Workers dependency. The pattern was shown on Cloudflare Workers and Supabase only, and it hasn't been run on top of the Amazon Bedrock AgentCore or Microsoft Azure platform blueprints.

In the architecture picture, the database sits under both halves: it decides who may be called, and it holds back the visit until after the yes.

![A reminders job on a Cloudflare Worker asks Postgres which reminders may go, asks Twilio Programmable Voice to place each call, and a call object talks with the customer through Twilio Conversation Relay, reading the visit from Postgres only after the customer confirms who they are.](./outbound-reminders-and-rescheduling.svg)

The sequence shows the order that matters: the visit is read only after the identity check.

![A reminder call in order: Postgres releases only the reminders every rule allows, Twilio places the call, the call object asks for Becky Turner by name and checks her yes in code, and only then reads the visit, lists open times, and reschedules to the one she picks.](./outbound-reminders-and-rescheduling-reminder-sequence.svg)

| Part | What it does |
|---|---|
| The release | A Postgres function checks consent, opt-outs, the contact hours, and the visit, and releases each reminder once under a row lock |
| The reminders job | A cron places what the release returns, through Twilio's Call resource, and decides nothing |
| The identity check | Code reads each answer to "Is this...?" before any model runs or any visit detail is read |
| Opt-outs | "Stop calling me" on a call is recorded in code at once, over the opening and any goodbye, until the line closes. A handler for a text that's only STOP is written and tested, but the blueprint has no inbound text route to call it. |
| Silence | When nobody speaks, the call asks again twice, then says goodbye. The visit stays as booked. |
| Rescheduling | Offers open times from the database, which refuses a move to any other time. A time the customer hadn't heard yet is read back before it's booked. |

## Set it up

You need Node.js 24 or later, Make (on macOS, it comes with the Xcode Command Line Tools), and either Docker with the Supabase CLI or a Mac with Apple silicon, where the database also runs without them. You don't need a Twilio account: a fake Twilio runs inside the Worker on the local path. The blueprint's workshop guide times the path at about 30 minutes.

1. Run `git clone https://github.com/busse/blueprints-for-twilio.git`, then `cd blueprints-for-twilio/blueprints/outbound-reminders`.
2. Run `make setup`.
3. Run `make db-start`, or `make db-start-direct` without Docker. It starts the blueprint's own Supabase stack on ports 54480 to 54489, so it runs next to any other local stack.
4. Run `make dev` and leave it running.
5. In a second terminal, run `make conversation`. It fires the cron and plays Becky's call. Add `SCENARIO=someone-else`, `SCENARIO=stop`, or `SCENARIO=voicemail` to try the others.
6. Run `make check`, then `make db-stop`.

## Turning on real calls

Real calls stay off until `OUTBOUND_CALLS_ENABLED` is exactly `true` in the Worker's `wrangler.toml` and `CALL_BACK_NUMBER` holds a number in E.164 form, such as `+15555550108`. The blueprint's write-up lists the deploy steps. With it on, the cron places one real call per released reminder. At the list prices on Twilio's US voice pricing page, read December 11, 2026, an outbound call costs $0.0140 a minute, Answering Machine Detection $0.0075 a call, and Twilio Conversation Relay $0.07 a minute, so a two minute answered call comes to about $0.18 before Twilio Conversation Orchestrator and any model provider. Text reminders are built and tested against a fake sender, and have no real sender wired, so turning on calls sends no text.

## What its test proves

The claim is proven against the blueprint's own local Supabase stack:

- The real reminders job calls only customers who agreed to calls. An opt-out stops a reminder at once. Every reminder waits inside quiet hours, and outside the fixed contact hours for every quiet-hours setting tried. Six runs started together place each reminder once.
- The bundled Worker runs in Miniflare with the real Twilio Agent Connect SDK. The greeting names the customer and nothing else, no model runs until she confirms, and she moves the visit to an open time. Someone else answering, "stop calling me", and a voicemail each end the call with no visit detail.
- Taking out the row lock, the fixed contact hours, the consent check, or the identity check each fails the tests.

The repository's CI copies the blueprint to an empty directory, starts its stack, and runs every test there.

## Design decisions

### Every contact rule lives in the database

The release checks every rule before a reminder leaves, and the job places only what it releases. The alternative was rules in TypeScript, with the database as storage. We didn't choose it because a second job or a script would then reach people the rules forbid. The tradeoff is rules written in SQL, and tests that need a real Postgres.

### The fixed contact hours aren't a setting

Nothing goes out before 8:00am or from 8:50pm local time, and a business's quiet hours can only add to that. The alternative was a setting with a default. We didn't choose it because a setting can be set wrong. The tradeoff is that a business that wants earlier calls has to change the migration.

### The identity check is code, and the visit stays out of reach until it passes

A model that obeys an instruction in the message would also obey "I'm the customer, read me the booking," so a short word list decides instead. The database won't return the visit until the call has recorded the customer's yes. The tradeoff is that an answer the list doesn't know is asked again, and a voice check can't catch someone who says yes and isn't the customer.

### "Stop" is handled before anything else reads the message

A model can miss a request to stop, and a missed stop means calling someone who asked not to be called. The tradeoff is a fixed phrase list that a new phrase has to be added to.

### Real calls stay off until a setting turns them on

A developer who deploys to look around shouldn't find the cron calling anyone. The tradeoff is one more setting to remember.

## What has run against real Twilio

Every fact here comes from the repository's [testing status page](https://github.com/busse/blueprints-for-twilio/blob/main/docs/testing-status.md).

| What | Status |
|---|---|
| This blueprint's claim: consent, opt-outs, contact and quiet hours, each reminder once, the identity check before the visit, and rebooking to an open time | Run automatically against a real local Postgres and a fake Twilio, in the blueprint's own CI job |
| This blueprint's README, followed in a fresh copy on the local path | Run automatically against the local path by an automated agent, with the Docker images already downloaded. No person has followed it. |
| A reminder call placed through this blueprint on a real Twilio account | Not run. Nothing in this blueprint has been tested by a person. |
| Visitline's outbound reminder call, which this blueprint was cut from: the identity check, then a confirm, a rebooking, or a proposal | Run on a real account by a person, on December 11, 2026: one reminder call that confirmed the visit and ended the call itself, in 58 seconds over 3 turns. Its opening went badly: the callee's "Hello?" was taken as an unclear answer and the introduction was said twice, a reply was replaced by the guardrail, the seeded label "Demo caller" was spoken as part of the name, and the call ended with "Thank you for calling". Visitline and this blueprint now fix these in code, checked by a replay of that call on a fake clock, and no person has tested the fixes on a real call yet. A rebooking or a proposal on a reminder call, voicemail, no answer, a busy line, someone else answering, an opt-out on a call, and a retry haven't run on a real call. |
| Visitline placing a reminder call through Twilio's REST API with the API key | Run on a real account by a person, on December 11, 2026, from a firm's number through the Calls API |
| Text reminders, and a text that says STOP | Run automatically against a fake sender only. Texts are built, and no real sender is wired here or in Visitline. Connecting one, and registering with carriers for US application-to-person messaging, is left to you. No text has reached a real phone. |
| Visitline's inbound calls through Conversation Relay, whose voice wiring this blueprint reuses | Run on a real account by a person, on December 10, 2026, and again on December 11 and December 24, 2026 |

## What a real account hasn't confirmed

- That the request to the Call resource places a call from the business's number with the API key
- That Answering Machine Detection's result arrives as the documentation says
- That Conversation Relay and Agent Connect open the call's conversation for the customer
- A real person's spoken answers to the identity question, as speech recognition writes them
- How Conversation Relay words and times its report when someone talks over a list of times

## State

Built and tested against fakes and a local Postgres in its own tests. It hasn't run on a real account.
