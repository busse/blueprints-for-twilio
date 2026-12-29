# Changelog

This file lists the versions of this blueprint, newest first, and what each one asks you to do. Dates are in Coordinated Universal Time.

## 0.4.0, December 29, 2026

**What to do:** if you copied the code, take `src/heard.ts` too and pass `rescheduleTurn` its new last argument. Otherwise, nothing.

- The call books a time at once only if the customer had heard it. "The second one", said over the start of the list, used to book a time they never heard. The call now reads that time back and asks.
- When a time has been taken, a number said over the apology means the list the customer heard. It used to pick from the new list. If their time is the one that's gone, the call offers the new list again.
- "That one", said as a time is read out, books that time.
- The call waits a quarter of a second when Twilio's report of the words heard may arrive after the answer. A late report also used to silence the reply, even after a booking.
- After three answers in a row that came before the time was heard, the call gives your number and ends, with the visit unchanged.
- `make conversation SCENARIO=confirm` confirms the visit again. The script now answers after each line was heard.

If you copied the code, these also changed:

- `rescheduleTurn` needs a fifth argument, how much of the last reply was heard. For text messages, pass `heardInFull(reply)` from `src/heard.ts`.
- `ConversationState` has three new optional fields: `heardTimes`, `earlier`, and `cutShort`.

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
