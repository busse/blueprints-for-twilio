# Security

This page says how to report a security problem in this blueprint, what the blueprint protects today, and what a production deployment must add.

This project is independent and is not affiliated with or endorsed by Twilio.

## Report a problem

Don't open a public issue for a security problem. Use the repository's private vulnerability reporting (the "Report a vulnerability" button on the Security tab), with the steps to reproduce it and the commit you tested. We'll reply as soon as we can.

## What the blueprint protects

| Risk | What the blueprint does | Status |
|---|---|---|
| A call to someone who didn't agree, or said stop | `reminders_release` refuses a reminder without consent on record for the channel, or after an opt-out | In place |
| A call at night | `reminder_contact_refusal` refuses outside 8:00am to 8:50pm local time, and inside the business's quiet hours. No setting widens the fixed hours. | In place |
| Two calls for one reminder | Each reminder moves to sending under a row lock that a second run skips | In place |
| A visit read to the wrong person | The greeting names no visit. `reminder_visit` returns it only after the call recorded that the customer confirmed who they are. | In place |
| A missed request to stop | Spoken opt-outs on a call are read in code before any model. `handleTextOptOut` does the same for a text, once you add an inbound text route that calls it. | Calls in place. Texts: handler only, no inbound route. |
| Forged webhooks, or a reminder id changed in the URL | `src/signature.ts` checks every form webhook over the URL, its query included, with the shared signing key, in constant time | In place |
| A call that isn't this business's | The routes check the account, `outbound-api`, the business's number as `From`, and the database checks the CallSid against the reminder | In place |
| Real calls from a test deployment | Calls stay off unless `OUTBOUND_CALLS_ENABLED` is exactly `true` and `CALL_BACK_NUMBER` holds a phone number in E.164 form | In place |
| Credentials or phone numbers in logs | Log lines hold ids, outcomes, and error codes only | In place |
| A reminder left in `sending` when the Worker stops mid-run | Not handled. It stays there and isn't retried. | Not in place |

Every row is tested against a local Postgres and a fake Twilio. None has run on a real Twilio account.

## What a production deployment must add

- Keep the Supabase service role key in Worker secrets only. It can do anything in this database.
- Sweep reminders stuck in `sending` for more than a few minutes back to waiting.
- Store a time zone per customer if customers span a zone line.
- Record how each consent was given, from a person's own record, and check what the law needs where you call.
- Limit how many calls one run places, and alert when calls fail in a row.
- Review what Twilio keeps about each call, and set a retention policy.

## Data the blueprint handles

| Data | Where it lives | Retention |
|---|---|---|
| The business, customers, visits, consents, reminders, and attempts | Supabase Postgres | Until you delete them. `make db-stop` deletes the local stack's data. |
| One call's state: the customer's name and number, and the visit once confirmed | The call's Durable Object, in memory | Until the call ends, at most 10 minutes |
| The call's audio and conversation | Twilio, for the call and its Twilio Conversation Orchestrator conversation | Set by the Twilio account |
