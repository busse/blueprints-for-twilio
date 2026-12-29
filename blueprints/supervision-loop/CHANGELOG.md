# Changelog

This file lists the versions of this blueprint, newest first, and what each one asks you to do. Dates are in Coordinated Universal Time.

## 0.3.0, December 29, 2026

**What to do:** apply `supabase/migrations/20261229140001_refuse_past_times.sql` to your database. It replaces `appointment_reschedule` and changes no data. If you changed that function yourself, add the new check to your version instead. If you run the sample from this folder, run `make db-reset`.

- `appointment_reschedule` refuses a time that has already passed, with the error code `VL016`, for the agent and the supervisor. Until now, an appointment could be moved into the past. If someone picks a time from an old offer that has since passed, the assistant hands the conversation off and books nothing.
- The tests' dates follow the current date. They were fixed to March 2027.

## 0.2.0, December 29, 2026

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
