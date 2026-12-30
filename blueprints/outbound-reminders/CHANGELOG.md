# Changelog

This file lists the versions of this blueprint, newest first, and what each one asks you to do. Dates are in Coordinated Universal Time.

## 0.4.0, December 29, 2026

**What to do:** apply `supabase/migrations/20261229230001_wrong_number_is_final.sql`, which stops the tries after a wrong number, also for one that already waits for another try. The old version stored "she's not here" the same way, so a reminder that waits after that is skipped too. Then apply `20261229230002_customer_died.sql`, and have someone look for reminders with the reason `customer_died`. If you copied the code, take `src/heard.ts` too, pass `rescheduleTurn` its new last argument, and take the four new settings in `handleAnsweredCall`.

- The call books a time at once only if the customer had heard it. "The second one", said over the start of the list, used to book a time they never heard. The call now reads that time back and asks.
- When a time has been taken, a number said over the apology means the list the customer heard. It used to pick from the new list. If their time is the one that's gone, the call offers the new list again.
- "That one", said as a time is read out, books that time.
- The call waits a quarter of a second when Twilio's report of the words heard may arrive after the answer. A late report also used to silence the reply, even after a booking.
- "Hello?" over the opening no longer stops it and leaves the line silent. The opening can't be interrupted, and what people say over it still reaches the call.
- When nobody speaks, the call asks again twice and then says goodbye. It used to wait up to ten minutes.
- "Stop calling me" counts until the line closes, including over the opening and a goodbye. Many more ways to say it count, such as "please don't call anymore", "I don't want these calls" and a plain "stop". If it can't be saved, the call says so, and the call's object tries every minute until it is.
- Nothing said before the opening asks for the customer counts as an answer. "Yeah" used to, and so did "Hi, this is Becky" from a voicemail greeting. A greeting that asks for a message now gets the voicemail line.
- After "wrong number", the reminder isn't tried again. It used to be, up to twice. "No" or "she's not here" still leaves a try.
- When someone says that the customer has died, such as "She passed away", the call says it's sorry and ends, and no more reminders go out for that visit. It used to ask "Is this Becky Turner?" again and call back later. The customer's other visits still need a person.
- "Yes, but I'm busy right now" and "This is Becky, I'm out at the moment" are the customer. Words such as "busy" and "out" used to make them someone else.
- "This is Becky" is a yes when little or nothing follows it. After anything else, such as "but not Becky Turner", "sorry I missed you" or "my husband is out", the call asks once more. The last name alone, as in "I'm Turner", isn't enough.
- "Are you a real person?" gets a plain answer that it's an automated assistant, and the open question again. It used to end the call.
- Someone who answers over the goodbye to a silent line brings the call back, once.
- "What?" and "I can't hear you" get the question again. They used to end the call as if someone else had answered.
- A yes that seems too early, as with a fast voice, gets "Please say yes or no", and a yes to that counts at any speaking rate.
- "Mm-hmm" over the open times no longer stops them, and to "Is this...?" it's a yes.
- "Hello?" while the database is slow gets "One moment, please".
- "One second" to "Is this...?" gets time to answer. "Sorry, hi, yes this is Becky" is now a yes.
- Only a whole phrase that says yes books a time. "Okay so" and "that's okay, thanks" used to, because the call ignored small words. "Yes ma'am", "uh huh", "that's the one", and "yes, Thursday" now count. After an unclear answer, the call asks for a yes or no.
- An answer that opens with a clear yes confirms the visit, as "Yes, we'll be home" does. It asks instead when the answer has a question, a no, a contrast, a change, or another day or time.
- "You didn't call me last time" and "You can end the call now" no longer opt anyone out. After a yes, neither does "don't call me before nine", but "Yes, don't call me at all" does.
- "Hold on", said many times, doesn't end the call.
- "No, that doesn't work", said over the end of the visit question, counts once they've heard the time.
- A goodbye can't be interrupted, except the first one to a silent line, and the call closes the line after it has been said.
- After three answers in a row that came before the time was heard, the call asks for a yes or no. Only if that doesn't help does it give your number and end, with the visit unchanged.
- `make conversation SCENARIO=confirm` confirms the visit again. The script now answers after each line was heard.

If you copied the code, these also changed:

- `rescheduleTurn` needs a fifth argument, how much of the last reply was heard. For text messages, pass `heardInFull(reply)` from `src/heard.ts`.
- `openingMoment` can also return `"before_question"`, and counts from when the call's socket opened.
- `src/call-session.ts` sends each line and the `end` message on the socket itself, in place of the SDK's `sendStreamingResponse`.
- `classifyIdentityAnswer` returns `someone_else` or `wrong_number` in place of `no`. Only a wrong number is stored as `wrong_person`. Someone else is stored as `unconfirmed`.
- `IdentityGate` has two new optional fields, `repeats` and `earlyYeses`, and the identity check can end a call as `voicemail`.
- The Durable Object class has an `alarm` method, which saves a request to stop, or a record that the customer has died, that the database couldn't take. `createCallSession` takes the options `keepOptOut` and `keepDeath` for it.
- `reminder_call_outcome` takes a new outcome, `customer_died`, which replaces an earlier one. If your code lists the outcomes, add it.
- `TurnResult` can end with a new reason, `no_answer`.
- `axios`, which the Agent Connect SDK already installs, is a development dependency for the new tests.
- `ConversationState` has three new optional fields: `heardTimes`, `earlier`, and `cutShort`.
- `make conversation SCENARIO=someone-else` now says "No, she's not here". To its old line, "This is her husband", the call asks once more who it's speaking with. The scenarios' lines are now in `scripts/scenarios.ts`.

## 0.3.0, December 29, 2026

**What to do:** nothing in your own project. If you use this folder's `make` commands, run `make setup` again, because `pg` is a new development dependency.

- `make db-start-direct` starts the local database without Docker, on a Mac with Apple silicon. Every other command works the same with it. Docker still works, and it's still what the automated tests on GitHub use.

If you copied the scripts or tests, these also changed:

- `localStack` moved from `test/helpers.ts` to `scripts/local.ts`. `test/helpers.ts` still exports it.
- `make test` and `make check` stop with one sentence when no database is running.

## 0.2.0, December 29, 2026

**What to do:** set `CALL_BACK_NUMBER` as a Worker secret, in a form such as `+15555550108`. Calls stay off until you do. Pick a number that a person or an answering service picks up.

- Messages that ask for a call read out `CALL_BACK_NUMBER`. They used to say "this number", which the blueprint can't answer.
- The call books or confirms at once only on a plain answer. "One second, please" used to book the second open time, and "That's not a good time" confirmed the visit. The call now reads any other choice back, and asks before it confirms.
- Open times are read as options, such as "The first option is Wednesday, December 30 at 9:00am".
- The call understands more answers, such as "1:00 PM" and "number two". The customer can keep the visit or ask for a person, and the call stops after three answers in a row that it can't read.
- No message promises that a person will call.
- The sample people have names that are easier to say aloud. To see them, run `make db-reset`, which rebuilds this blueprint's local database.

If you copied the code, these also changed:

- `ConversationState`, `IdentityContext`, and `outboundVoicemail` need a `callBackNumber`.
- `ConversationState` has four new optional fields: `asked`, `paused`, `isChecking`, and `misses`.
- `Ending` has two new values: `person_requested` and `not_understood`.
- `resolveChoice` returns null for a choice that isn't plain, and `possibleChoice` returns that one.

## 0.1.0, December 28, 2026

The first public version.
