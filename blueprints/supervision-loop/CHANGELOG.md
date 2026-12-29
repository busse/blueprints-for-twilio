# Changelog

This file lists the versions of this blueprint, newest first, and what each one asks you to do. Dates are in Coordinated Universal Time.

## 0.4.0, December 29, 2026

**What to do:** apply these to your database, in order: `20261229180001_rule_on_what_was_seen.sql`, `20261229190001_keep_guidance_still_asked_for.sql`, and `20261229190002_flagged_visit_time.sql`, all in `supabase/migrations/`. The second replaces `supervision_rule` and `guidance_withdraw`, and makes guidance active again that a ruling in force still asks for. Look at your active guidance before and after, because the assistant follows it at once. The third adds two columns to `supervision_flags` and replaces `supervision_flag_record`. If you changed one of those functions yourself, add the changes to your version instead. If you're coming from a version before 0.3.0, apply that version's migration first. `hono` is a new dependency. If you use this folder's `make` commands, run `make setup` again, then `make db-reset`. If you copied `src/turn.ts`, copy `src/requested-time.ts` with it. `ToolFlag` has three new values: `slot_not_shown`, `policyholder_said_no`, and `choice_unclear`. Handle them if you check every value. `ConversationState` has a new optional field, `askedAgain`. If you store the state yourself, store that too.

- Supervisors have pages. At the Worker's address, they sign in, read a flag in plain words, rule on it, pick guidance from the fixed list, and withdraw it. After a ruling, the page says what the assistant does differently from now on. `make flags`, `make rule`, and `make withdraw` still work.
- A ruling never moved the visit that was flagged, and now that's said. The page and `make rule` say whether the visit is still booked at a wrong time and whether someone needs to contact the customer. `make flags` shows whose visit it is and when it's booked.
- `supervision_rule_if_unchanged` rules on a flag only if the ruling in force is still the one the supervisor saw. Otherwise it refuses with the new error code `VL017`. The pages use it, so a form sent twice is recorded once, and nobody undoes a colleague's ruling without having read it.
- Changing a ruling no longer ends guidance that another ruling still asks for. When two rulings had published the same guidance and the later one was changed, nothing was in force, and the assistant booked any time again. This was in every version.
- Withdrawing guidance ends it for every ruling that asked for it. Changing one of those rulings later doesn't bring it back. The page and `make rule` say when several rulings ask for the same guidance, and after a withdrawal the page says how many it ended.
- `supervision_rule` accepts a ruling with the same verdict when the note is different, or when it drops the guidance the ruling in force published. It refuses with `VL008` only when nothing would change.
- A flag keeps the time its visit had when the flag was raised, in `flagged_starts_at` and `flagged_ends_at`. If the visit has moved since, the page shows both times.
- The Worker now answers more than the webhook. If you deploy it and don't want the pages, change `src/worker.ts` to answer 404 for every other address, as it did before.
- A time listed in a turn is booked in that turn only when the policyholder was shown it before, or their message names its day and clock time, as in "Can you move it to Tuesday at 9am?" Until now, a model could list times and book one the policyholder had never seen or asked for. They were told which time was booked.
- Code decides whether a message names a time, from a few plain ways to ask. With any other wording, the policyholder gets the open times and picks. [WRITEUP.md](WRITEUP.md#we-book-a-time-nobody-was-shown-only-when-the-message-names-it) says what stays possible.
- A message that describes the booked inspection, such as "Can you move my inspection on Tuesday at 9am?", isn't read as asking for that time.
- A shown time is booked only when the whole message is a plain choice of it, such as "2" or "The first one, please", or asks for its day and clock time. With any other message, the policyholder gets the list again. If that happens twice in a row, the reply asks for only the number and says who to contact. When the whole message says no, the reply says what's still booked. The model's pick used to be enough, so "Not the first one" could book the first time.
- A number that isn't in the offer gets open times that were looked up again. The old offer was repeated, and could include a time that had passed.
- Guidance is read again before every list of times, so a ruling published during a turn applies to the times that turn offers.
- When the model calls no tool, its reply ends with the time that's booked. The model could claim a booking that didn't happen.
- A number with no list behind it gets the time that's booked and how to move it. The reply used to ask a question that "Yes, please" didn't answer.
- When no time fits, or the assistant can't help, the reply says that nothing has changed, when the inspection is, and to contact the firm. It used to promise that someone would follow up, but nothing told anyone. After a database error it doesn't know, it says it couldn't confirm the change. If your channel records a handoff, you can say so in the reply.
- The sample model takes "One second" and "Hold on" as a request to wait. It used to book the second time on "One second". It picks a number only from a plain choice, and lists the times again for any other message with a number in it.

## 0.3.0, December 29, 2026

**What to do:** apply `supabase/migrations/20261229140001_refuse_past_times.sql` to your database. It replaces `appointment_reschedule` and changes no data. If you changed that function yourself, add the new check to your version instead. If you run the sample from this folder, run `make db-reset`.

This version includes everything under 0.2.0. That version was never released by itself, so it has no tag. To compare, start from `supervision-loop-v0.1.1`.

- `appointment_reschedule` refuses a time that has already passed, with the error code `VL016`, for the agent and the supervisor. Until now, an appointment could be moved into the past.
- The assistant books an offered time only with two hours' notice left when the policyholder picks it. New offers already needed that. If the time is too soon or has passed, it says the time is no longer available and offers new ones. A supervisor may still book sooner.
- When a pick is refused for any reason, the turn ends there, and code lists new times and writes the reply. Until now, a model could go on to book a time the policyholder never saw, or say that the refused time was booked. This was in every version, for a time that was taken or that broke the guidance.
- When the model lists times again before it books, and the number the policyholder picked now means another time, nothing is booked and the new times are offered.
- A number sent when no times are waiting for an answer, such as after a booking, gets the time that's booked and a question. The assistant used to ask which time works without naming any.
- If you copied `src/turn.ts`, `src/guidance.ts`, or `src/database.ts`, `WriteResult` has a new kind, `too_soon`, and `ToolFlag` has two new values, `slot_too_soon` and `slot_number_reused`. Handle them if you check every value. `GUIDANCE_REFUSAL` is gone, because the model no longer gets a reason to act on.
- The tests' dates follow the current date. They were fixed to March 2027.

## 0.2.0, December 29, 2026

This version has no tag, because it wasn't released by itself. 0.3.0 includes everything here.

**What to do:** nothing in your own project. If you use this folder's `make` commands, run `make setup` again, because `pg` is a new development dependency.

- `make db-start-direct` starts the local database without Docker, on a Mac with Apple silicon. Every other command works the same with it. Docker still works, and it's still what the automated tests on GitHub use.

If you copied the scripts or tests, these also changed:

- `localStack` in `fakes/local-stack.ts` reads the database that runs without Docker first, when there is one.
- `make test` and `make check` stop with one sentence when no database is running.

## 0.1.1, December 29, 2026

**What to do:** nothing in your own project. If you run the sample from this folder, run `make db-reset`, which rebuilds this blueprint's local database from fresh sample data.

- The sample people have names that are easier to say aloud. The local sign-in addresses use the new names. The passwords are the same.
- The README opens with what to know before you use the blueprint.

## 0.1.0, December 28, 2026

The first public version.
