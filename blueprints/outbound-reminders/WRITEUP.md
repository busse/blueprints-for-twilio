# Remind customers by phone and let them rebook

Most assistants wait for the customer to call. A reminder turns that around: the assistant calls first, and a call nobody asked for has to follow rules a reply never needs. It may only reach people who agreed to it, never after they've said stop, and never at night. It mustn't read someone's appointment to whoever picks up the phone. And when two copies of the job run at once, the customer should still get one call.

We built a Worker that calls the customers of a fictional business, Ottersby Boiler Service, the day before their boiler service. It asks for the customer by name, reminds them of the visit once they confirm who they are, and moves the visit to an open time if they ask. The code was cut from Visitline, the working demo this blueprint came from, which reminds policyholders of claims inspections. We trimmed it to one business and one scenario: a reminder that the customer reschedules. It runs on Twilio Agent Connect, Twilio Conversation Relay, and Twilio Conversation Orchestrator.

This project is independent and is not affiliated with or endorsed by Twilio.

## What we built

Becky Turner's annual boiler service is tomorrow. The cron finds her reminder due, and Postgres agrees she may be called now: she consented to calls when she booked, she hasn't opted out, and it's inside the fixed contact hours and outside the business's quiet hours. The Worker asks Twilio to place the call. When Becky answers, the assistant says who it is and asks if it's speaking with her. She says yes. Only then does it read the visit and ask if the time still works. It doesn't, so the assistant offers three open times with the same engineer, and she picks the second.

At the end, you'll have:

- A Worker on your machine (`make dev`) with a fake Twilio inside it, so the local path needs no account
- A local Supabase stack where every contact rule lives in a Postgres function
- Tests that prove the rules against real Postgres, and the call in the Workers runtime

## How the pieces connect

1. Every minute, the cron runs the reminders job. `reminders_schedule` makes a reminder for each visit inside the 48 hour lead time.
2. `reminders_release` takes the reminders that are due and checks each one. One that may go now moves from waiting to sending, with a new attempt row, in the statement that locks it. One that may not is skipped or deferred, with its reason stored.
3. For each released reminder, the job asks Twilio's Call resource to place a call from the business's number, with Answering Machine Detection on.
4. When the call is answered, Twilio posts to `/twiml/outbound?reminder=<id>`, signed. A machine gets a short voicemail. A person goes to the call's Durable Object.
5. The call object asks Postgres whether this reminder is being placed on this call to this number. Postgres answers with the customer's name and number and the business's name, and nothing about the visit. The greeting asks for her by name.
6. Each answer goes through the identity check in code. A yes is recorded as the call's outcome, and only then does `reminder_visit` return the visit.
7. From there, each answer is a turn of the rescheduling conversation, with its tools bound to that visit. The final call status arrives at `/twilio/call-events/outbound-status`.

In the architecture picture, the database sits under both halves: it decides who may be called, and it holds back the visit until after the yes.

![A reminders job on a Cloudflare Worker asks Postgres which reminders may go, asks Twilio Programmable Voice to place each call, and a call object talks with the customer through Twilio Conversation Relay, reading the visit from Postgres only after the customer confirms who they are.](docs/architecture.svg)

The sequence shows the order that matters: the visit is read only after the identity check.

![A reminder call in order: Postgres releases only the reminders every rule allows, Twilio places the call, the call object asks for Becky Turner by name and checks her yes in code, and only then reads the visit, lists open times, and reschedules to the one she picks.](docs/reminder-sequence.svg)

[docs/architecture.md](docs/architecture.md) draws the call and marks where each rule is enforced.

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

## Design decisions

### We put every contact rule in the database

`reminder_release_refusal` checks the visit, the attempts, whether reminders are on for the channel, the consent, an opt-out, and the contact window, in that order, and `reminders_release` acts on its answer. The job in `src/reminder-job.ts` never decides whether a reminder may go. It places what the database released.

The alternative was the rules in TypeScript, with the database as storage. We didn't choose it because the rules would then hold only for code that remembers to call them. A second job, a script, or a fix that skips a step would reach people the rules forbid. With the rules in the release, the job can't place a reminder that didn't pass them. Other code that holds the service role key could still reach Twilio on its own, so keep that key in Worker secrets.

The tradeoff is that the rules are SQL, which fewer developers read as readily as TypeScript, and testing them needs a real Postgres. We think that's the right place for a rule whose failure is calling someone who said stop. Visitline also keeps a TypeScript twin of the contact window so its console can say why a reminder waits. This blueprint has no console, so it leaves the twin out.

### The fixed contact hours aren't a setting

`reminder_contact_refusal` refuses anything before 8:00am or from 8:50pm, local time, before it reads the business's quiet hours. A business can add quiet hours, and nothing it sets can widen the fixed window, since there's no column for it. A call released at 8:49pm and run to its 10 minute limit ends by about 9:00pm.

The alternative was contact hours as a business setting with a sensible default. We didn't choose it because a setting can be set wrong, and the result is a call at 6:00am. The tradeoff is a business that wants to call at 7:30am can't. It has to change the migration, and that change goes through review.

The hours are read in the business's time zone. Visitline made the same choice and explains it: a postal code doesn't fix a time zone, and the app holds no table that maps them. A business whose customers span a zone line needs a zone per customer, and `reminder_contact_refusal` already takes the zone as an argument.

### We release each reminder once, under a row lock

`reminders_release` selects due reminders `for update skip locked` and moves each one it releases to `sending` in the same transaction, with an attempt row whose number is unique per reminder. A second run that starts at the same moment skips the rows the first holds, and finds them no longer waiting once the first commits. The claim test starts six runs together and checks that each reminder was placed once.

The alternative was a lock outside the database, such as a Durable Object that the cron goes through. We didn't choose it because the database already serializes the rows, and a second lock is a second thing to get right. The tradeoff is that the job's "claim, then call Twilio" isn't one transaction: a Worker that dies after the release and before the call leaves the reminder in `sending`. Visitline had the same gap and now runs a sweep on its cron for reminders left in `sending`. This blueprint doesn't have the sweep, so a production deployment should add one.

With the lock taken out, the claim test's six runs collide on the attempt's unique number and fail, so the test fails.

### The identity check is code, and the visit stays out of reach until it passes

The greeting asks for the customer by name and names no visit, date, or engineer. `src/identity-check.ts` reads each answer with a short word list: a yes holds an affirmative and nothing but filler, the customer's own name, and that they're busy. Someone who says "This is Becky, I'm out at the moment" is Becky. After "This is Becky" only a few things may follow, because "but not Becky Turner" and "sorry I missed you" can follow too, and a wrong guess reads the visit to a stranger. The call asks once more instead. Only a plain "no", "she's not here", or "wrong number" is someone else. A yes next to words that point at another person ("Yes, my husband handles that"), and anything else, is asked once more, then ends the call as unconfirmed. "One second" gets time to fetch someone, and isn't counted.

Most people say "Hello?" as they pick up, which is while the opening plays. By default, any speech stops a Conversation Relay greeting. So this one can't be interrupted, and a "Hello?" over it is dropped. Twilio also drops what's said over such a line unless it's told not to, so the call asks for it (`reportInputDuringAgentSpeech`), because it may be "stop calling me". Nothing said before the opening asks for the customer counts as an answer, even "Hi, this is Becky", because Twilio can take a voicemail greeting for a person. A greeting that asks for a message gets the voicemail line, with no name in it. The tradeoff is that someone who says "wrong number" in the first seconds has to say it again.

"What?" and "I can't hear you" get the question again, up to four times. When the answers don't settle who it is, the goodbye says so. It doesn't treat the customer as someone else. Only a wrong number ends the tries. After "she's not here", a later try may reach the customer.

When someone says that the customer has died, the call says "I'm very sorry for your loss", gives your number, and ends, at any point in the call. `src/bereavement.ts` reads it with no model. The attempt's outcome becomes `customer_died`, even after a yes, and the reminder is skipped with that reason. No other outcome says this truthfully: `wrong_person` would tell staff that the number is wrong. The visit stays booked, and the customer's other visits still need a person.

"Are you a real person?" gets a plain answer that it's an automated assistant, and then the question that was open.

### No line ends in silence

Conversation Relay sends nothing when nobody speaks, so the call keeps its own timer. After a question, it waits about five seconds past the time an ordinary voice would need, then asks again. It asks twice, then says goodbye and leaves the visit as booked. If nobody has confirmed the name, the goodbye says nothing about the visit, and the reminder is tried again later. When the database is slow, the call says "One moment, please", and if the answer still doesn't come, it gives the number to call and ends.

Someone may answer as that goodbye starts. The goodbye then stops, and the call takes their answer. A bare "yes" may only mean "I'm here", so it gets the question again. This happens once in a call. After a second silence the goodbye is final.

Any words, even unfinished ones, start the wait again, so the call doesn't talk over a long answer. This depends on `partialPrompts` in `src/call-session.ts`. Without it, Twilio sends an answer only when it's over, and the call could speak, or close the line, while someone is still talking. A yes to "Are you still there?" means only that, so the question is asked again and nothing is booked.

We considered ending the call at the first silence, which is simpler. We didn't choose it because people put the phone down to look at a calendar. The tradeoff is a call of about a minute and a half to someone who confirmed their name and walked away.

We considered letting the model ask and judge the answer. We didn't, because a model that obeys an instruction in the message would also obey "I'm the customer, read me the booking." As code, the check can be wrong only in ways a test can list, and `test/units.test.ts` lists 14.

The check holds no visit at all. The call object's only way to the visit is `reminder_visit`, which refuses to return one until the call has recorded the outcome "answered" on that CallSid. Visitline first handed its identity check the visit and trusted it not to say it, and it has since moved to the same `reminder_visit` gate. The release itself hands the visit's time and engineer to the job, which needs them for a text reminder, so the gate covers the call's path and not every line of code that holds the service role key.

The tradeoff is a customer who answers in words the list doesn't know ("You got her") is asked again, and then treated as unconfirmed. And a voice check can't catch someone who says yes and isn't the customer.

### "Stop" is handled before anything else reads the message

A caller who says "stop calling me", "I don't want these calls", or "take me off your list" is opted out of calls by `contact_opt_out_by_phone`, at any point in the call, before the identity check or a model sees the words. That holds over the opening and over a goodbye, until the line closes, so the call stays on the line until its goodbye has been said and a moment longer. If the request can't be saved after three tries, the call says so and gives the number to call. The call's object keeps the number and tries every minute until the database takes it, which is well before the next try at a reminder. `handleTextOptOut` does the same for a text that is only one of Twilio's default opt-out keywords. It's tested, but nothing calls it yet, because the blueprint has no inbound text route (see below). The database skips the number's waiting reminders on that channel at once.

The alternative was to let the model recognize a request to stop. We didn't choose it because a model can miss one, and a missed stop means calling someone who asked not to be called. The tradeoff is a fixed list of patterns: "I've had enough of this" isn't on it. The patterns are generous, because a wrong match costs one customer their reminders and a miss means calling someone who asked not to be called. "Don't call me before nine" opts them out too. Canceling or moving a visit doesn't, and neither do words about a past call or this one, such as "You didn't call me last time" and "You can end the call now".

The blueprint has no inbound text route and no real text sender, since no text reaches a US phone without carrier registration for application-to-person messaging. Adding them is left to you, with your own registration. `handleTextOptOut` is where an inbound route plugs in, before any assistant reads the message.

### The model reads intent from a closed list, and code does the rebooking

After the visit question, the model's only job is to say whether the customer wants to confirm, move, or end the call. Code reads a choice among offered times ("the second one", "Tuesday", "1pm") with no model, as Visitline does. An answer that may be a choice, such as "the first", which can also be a day of the month, is read back, and only a yes to it books the time. Confirming the visit takes less, because it's already booked and a mistake costs less. The model must hear a yes, and code must find one that opens a sentence, with no question, no, contrast, change, or other day or time anywhere. So "Yes, we'll be home" confirms, and "Yes, how much is it?" and "Yes, hold off" get the question "Please say yes or no. Should I keep your visit?". The tools are bound to the visit the database tied to this call before any model runs. `appointment_reschedule` refuses any time that isn't one of `open_times`, so a weekend, a night, or another customer's slot can't be booked.

A yes to a new time is read as a whole phrase, from its first word to its last. An answer with any other word in it, such as "okay so" or "that's work time", gets the question again, and the call asks for a yes or no. The tradeoff is that a customer who says yes in words the list doesn't know is asked once more.

People also talk over a list, so a plain choice isn't enough. The customer must have heard that time. When they cut a line off, Twilio Conversation Relay reports the words spoken until then, and `src/heard.ts` finds them in the line. A customer who hears "The second option is Wednesday, December 30 at 1:00pm" and says "that one" gets it at once. One who says "the second one" before any time was read out hears that time read back, and a yes books it.

A number belongs to the list it was heard in. When a time has been taken, the new list numbers the times differently, and a customer who cuts in on the apology means the old list. The call reads that time back, or offers the new list again if their time is the one that's gone. A day and hour mean the same time in either list. After three answers in a row that came before the time was heard, the call asks for a yes or no. If that doesn't help either, it gives the number to call and ends, with the visit unchanged.

Twilio doesn't say that the report arrives before the customer's words, so the call waits a quarter of a second for one when the line may still have been playing. If none comes, it judges by the time from when the line was sent to about when the customer began to talk, at a slow speaking rate. The tradeoff is that a customer sometimes hears a time read back that they had already heard. If the report is lost and the voice is slower than that rate, a time can still count as heard too early.

A fast voice has the opposite problem: the line is over sooner than the call assumes, so a proper yes can look too early. The call then asks "Please say yes or no" with the time again, and takes a yes to that at any speaking rate.

After "Done", the call says goodbye and ends. The goodbye can't be interrupted, so the customer hears which time was booked, and only a request to stop acts on anything said over it. The alternative was to stay on the line for a correction. We didn't choose it because the visit has already moved. The tradeoff is that a customer who changes their mind at that moment has to call back.

A request to cancel wins over a yes, so "Yes, please cancel it" never confirms. The blueprint has no way to cancel a visit, so the call says that, reads out the number in `CALL_BACK_NUMBER`, and leaves the visit as it is.

The alternative was a model with booking tools that take a time as an argument. We didn't choose it for a reminder call, because the call has one visit and a short list of open times, and a model adds nothing a closed list can't do. The tradeoff is a narrow conversation: the assistant can't answer "do you also clean radiators". The blueprint ships a rule-based model, and a real one goes behind the same `IntentModel` type.

### The Worker uses the service role key

The cron needs the service role to release reminders, so the Worker already holds it. The call's routes use the same key through Supabase's REST API, and only through functions. No API role but the service role can call a function or read a table.

The alternative was Visitline's design, where the call signs in as the business's agent account and every function checks that account's permission. We didn't choose it because this blueprint serves one business, and that design's purpose is keeping firms apart, which the [multi-tenant blueprint](../multi-tenant-agent-connect/) covers. The tradeoff is that a leaked service role key can do anything in this database. Keep it in Worker secrets only.

### Real calls stay off until a setting turns them on

`voicePortOf` returns no port unless `OUTBOUND_CALLS_ENABLED` is exactly `true` and every value it needs is set. With no port, voice reminders wait with the reason `no_sender`, and nothing is called. One of those values is `CALL_BACK_NUMBER`, because this Worker can't answer a call and thirteen of its messages ask for one. If the switch is on and that number is missing or malformed, each cron run logs `voice.calls_off`. The deployable `wrangler.toml` sets `OUTBOUND_CALLS_ENABLED` to `false`.

The alternative was to call whenever credentials are present. We didn't choose it because a developer who deploys to try the inbound path shouldn't find the cron calling the seed's customers. The tradeoff is one more setting to remember. The README says exactly what turning it on does and costs.

### We test the call in the Workers runtime, against the real database

`test/call.test.ts` bundles the fake-backed Worker the way `wrangler deploy` would and runs it in Miniflare, with the real Agent Connect SDK and the real database functions. The fake Twilio answers the Call resource and Conversation Orchestrator inside the Worker, and Miniflare refuses anything else, so the test can show nothing left the machine.

The alternative was unit tests of the call object with a fake database. We didn't choose it because the claim depends on the order of database calls, such as recording the yes before reading the visit, and a fake database would accept any order. The tradeoff is weight: the suite needs a local database, which runs in Docker or, on a Mac with Apple silicon, without it.

## What has run against real Twilio

The pattern was shown on Cloudflare Workers and Supabase, through this blueprint's own tests. It hasn't been run on top of the Amazon Bedrock AgentCore or Microsoft Azure platform blueprints.

Automated tests cover the claim against a real local Postgres and a fake Twilio. Taking out the fixed contact hours or the consent check fails the claim test, taking out the row lock in `reminders_release` fails it in most runs, and letting any answer pass the identity check fails the call test. Every fact below comes from the repository's [testing status page](https://github.com/busse/blueprints-for-twilio/blob/main/docs/testing-status.md).

| What | Status |
|---|---|
| This blueprint's claim: consent, opt-outs, contact and quiet hours, each reminder once, the identity check before the visit, and rebooking to an open time | Run automatically against a real local Postgres and a fake Twilio, in the blueprint's own CI job |
| This blueprint's README, followed in a fresh copy on the local path | Run automatically against the local path by an automated agent, with the Docker images already downloaded. No person has followed it. |
| A reminder call placed through this blueprint on a real Twilio account | Not run. Nothing in this blueprint has been tested by a person. |
| Visitline's outbound reminder call, which this blueprint was cut from: the identity check, then a confirm, a rebooking, or a proposal | Run on a real account by a person, on December 11, 2026: one reminder call that confirmed the visit and ended the call itself, in 58 seconds over 3 turns. Its opening went badly: the callee's "Hello?" was taken as an unclear answer and the introduction was said twice, a reply was replaced by the guardrail, the seeded label "Demo caller" was spoken as part of the name, and the call ended with "Thank you for calling". Visitline and this blueprint now fix these in code, checked by a replay of that call on a fake clock, and no person has tested the fixes on a real call yet. A rebooking or a proposal on a reminder call, voicemail, no answer, a busy line, someone else answering, an opt-out on a call, and a retry haven't run on a real call. |
| Visitline placing a reminder call through Twilio's REST API with the API key | Run on a real account by a person, on December 11, 2026, from a firm's number through the Calls API |
| Text reminders, and a text that says STOP | Run automatically against a fake sender only. Texts are built, and no real sender is wired here or in Visitline. Connecting one, and registering with carriers for US application-to-person messaging, is left to you. No text has reached a real phone. |
| Visitline's inbound calls through Conversation Relay, whose voice wiring this blueprint reuses | Run on a real account by a person, on December 10, 2026, and again on December 11 and December 24, 2026 |

## What is not confirmed

- That the Calls request places a call from the business's number with the API key
- That `AnsweredBy` arrives on the request to `Url` as Twilio's documentation says, and the voicemail starts after the beep
- That Conversation Relay and Agent Connect open the call's conversation for the customer when the SDK is given the customer as `From`
- A real person's spoken answers to the identity question, as speech recognition writes them. The accepted answers are a list to tune.
- A text reminder reaching a phone. Texts are built and tested against fakes, and connecting a real sender and registering with carriers is left to you.

## Deploy it

The blueprint ships no Twilio setup scripts. Create the business's number, API key, signing key, and Conversation Orchestrator configuration with the [Twilio Agent Connect on Cloudflare Workers](../agent-connect-on-workers/) blueprint's `make setup-twilio DOMAIN=<host>`, where `<host>` is this Worker's public host, since the signing rule matches webhooks by host. That setup also points the number's inbound webhooks at the other blueprint's routes. This blueprint doesn't use them, because each reminder call names its own webhook URLs.

1. Create a Supabase project and run the migration. Don't run `supabase/seed.sql` there: `demo_seed` deletes every row.
2. Record your customers and their consent with `contact_consent_record`, from a person's own record of how each one agreed.
3. Sign Wrangler in with `npx wrangler login`, and set every name in Sections 1 and 2 of `.env.example` as a Worker secret with `npx wrangler secret put <name>`. `TAC_ANALYTICS_DISABLED` and `OUTBOUND_CALLS_ENABLED` are `[vars]` values in `wrangler.toml`, so don't set them as secrets.
4. Run `make deploy`. The cron starts at once and releases reminders, but calls nobody until `OUTBOUND_CALLS_ENABLED` is `true` and `CALL_BACK_NUMBER` holds a number in E.164 form, such as `+15555550108`. To turn calls on, call that number to check that it answers, change the switch in `wrangler.toml` and run `make deploy` again.

None of these steps has run for this blueprint.

## What to try

- Run `make conversation SCENARIO=someone-else`, then change the line in `scripts/conversation.ts` to your own answer and see whether the check lets it through.
- Add your own quiet-hours setting to the list in `test/claim.test.ts`, run `make check`, and see the reminders wait.
- Add a phrase to the spoken opt-out list in `src/opt-out.ts` and a test for it.

## Affiliation

This project is independent and is not affiliated with or endorsed by Twilio.
