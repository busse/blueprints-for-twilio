# Architecture

This page shows how a reminder goes from a waiting row in Postgres to a call that moves a visit, and where each rule is enforced. The [README](../README.md) has the overview, and the [write-up](../WRITEUP.md) explains each decision. The reminders run on Twilio Programmable Voice, Twilio Conversation Relay, and Twilio Agent Connect.

This project is independent and is not affiliated with or endorsed by Twilio.

## Components

| Component | File | What it does |
|---|---|---|
| Worker | `src/worker.ts` | The cron, the outbound call routes and their checks, the socket upgrade, and the action callback |
| Reminders job | `src/reminder-job.ts` | Schedules, releases, and places reminders, and records what the port answered |
| Ports | `src/ports.ts` | The adapter for Twilio's Call resource, its off switch, and the text port with no sender wired |
| Call object | `src/call-session.ts` | One Durable Object per call: the database's check, the greeting, the identity check, then rescheduling, over a Twilio Conversation Relay socket |
| Identity check | `src/identity-check.ts` | Reads each answer to "Is this...?" in code |
| Opt-outs | `src/opt-out.ts` | Spoken and texted requests to stop, read in code. `handleTextOptOut` is tested, and the blueprint has no inbound text route to call it. Adding one is left to you, with your own carrier registration. |
| A customer who has died | `src/bereavement.ts` | Hears it in code, at any point in the call, and holds the line the call ends with |
| What was heard | `src/heard.ts` | Works out how much of a line the customer had heard when they answered, from Conversation Relay's interrupt message or the time that passed |
| Rescheduling | `src/rescheduling.ts` | Confirms, or offers open times and rebooks, with tools bound to the call's visit |
| Database | `supabase/migrations/` | Every contact rule, the release, the call's records, open times, and rebooking |

## The call

```mermaid
sequenceDiagram
    participant Cron
    participant DB as Postgres
    participant Twilio
    participant Worker
    participant Call as Call object
    participant Customer
    Cron->>DB: reminders_schedule, then reminders_release
    DB-->>Cron: Reminders that may go now, each locked and moved to sending
    Cron->>Twilio: POST Calls.json, from the business's number
    Cron->>DB: reminder_attempt_placed (CallSid)
    Twilio->>Customer: Rings
    Twilio->>Worker: POST /twiml/outbound?reminder=..., signed, with AnsweredBy
    Worker->>Call: A person answered
    Call->>DB: reminder_call_answered: this reminder, this call, this number?
    DB-->>Call: The customer's name and number, no visit
    Call-->>Twilio: TwiML: Conversation Relay, greeting asks for the customer by name
    Customer->>Call: "Yes, this is Becky."
    Call->>DB: reminder_call_outcome (answered)
    Call->>DB: reminder_visit, refused before that outcome
    Call-->>Customer: The visit, and does the time still work?
    Customer->>Call: "Could we move it?"
    Call->>DB: open_times
    Customer->>Call: "The second one."
    Call->>DB: appointment_reschedule, only to an open time
    Call-->>Customer: Done, goodbye
    Twilio->>Worker: POST /twilio/call-events/outbound-status
```

## Where each rule is enforced

| Rule | What enforces it | Proven by |
|---|---|---|
| Consent per channel | `reminder_release_refusal`, called by `reminders_release` | `test/claim.test.ts` |
| Never after an opt-out | The same function, and `contact_opt_out_by_phone` skipping waiting reminders at once | `test/claim.test.ts`, `test/call.test.ts` |
| Fixed contact hours, 8:00am to 8:50pm local | `reminder_contact_refusal`, with no setting that widens it | `test/claim.test.ts` |
| The business's quiet hours | The same function | `test/claim.test.ts` |
| Each reminder once | `for update skip locked` and the move to `sending` in `reminders_release`, and a unique attempt number | `test/claim.test.ts` |
| Calls off until turned on | `voicePortOf`, `OUTBOUND_CALLS_ENABLED`, and `CALL_BACK_NUMBER` | `test/units.test.ts` |
| Identity before any detail | The greeting from `outboundOpening`, `identityStep` in code, and `reminder_visit` refusing before the yes is recorded | `test/call.test.ts`, `test/units.test.ts` |
| Stop with no model | `isSpokenOptOut`, read from the socket before anything else reads the message, until the line closes. If the database is down, the call's object keeps the number and tries every minute. `handleTextOptOut` does the same for a text, once you add an inbound text route that calls it. | `test/call.test.ts`, `test/claim.test.ts`, `test/session.test.ts`, `test/units.test.ts` |
| No more calls about the visit when the customer has died | `saysCustomerDied`, read from the socket until the line closes, and `reminder_after_attempt` and `reminders_schedule`. If the database is down, the call's object keeps the record and tries every minute. | `test/call.test.ts`, `test/claim.test.ts`, `test/session.test.ts`, `test/units.test.ts` |
| No line ends in silence | The timer in `src/call-session.ts`, which asks twice and then says goodbye | `test/session.test.ts` |
| Rebook only to an open time | `appointment_reschedule` checking `open_times` | `test/call.test.ts` |
| Book at once only a time the customer heard | `whatWasHeard`, and `meantTime` in `src/rescheduling.ts` | `test/call.test.ts`, `test/units.test.ts` |
| Only this business's call | The signature over the URL and query, the call's fields, and the CallSid the database holds | `test/call.test.ts` |

## The fake-backed path

`make dev` and the call test run `fakes/worker.ts`, which is the real Worker and Durable Object with three additions: a fake Twilio installed in place of `fetch` before any SDK module loads, the fictional environment from `fakes/values.ts`, and a route at `/fake/records` that lists the calls placed and how many times the model was asked. Requests to the local Supabase stack pass through. Anything else is refused. `make dev` also passes `--test-scheduled`, so `scripts/conversation.ts` can fire the cron. The deployable Worker in `wrangler.toml` has none of this.
