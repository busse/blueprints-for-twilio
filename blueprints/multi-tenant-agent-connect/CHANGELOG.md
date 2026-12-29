# Changelog

This file lists the versions of this blueprint, newest first, and what each one asks you to do. Dates are in Coordinated Universal Time.

## 0.2.0, December 29, 2026

**What to do:** nothing in your own project. If you use this folder's `make` commands, run `make setup` again, because `pg` is a new development dependency.

- `make db-start-direct` starts the local database without Docker, on a Mac with Apple silicon. Every other command works the same with it. Docker still works, and it's still what the automated tests on GitHub use.
- The README, `AGENTS.md`, and write-up say that Twilio recommends subaccounts when a software vendor has to keep customers' data apart. This blueprint is for businesses that share one account.

If you copied the scripts or tests, these also changed:

- `localStack` moved from `test/helpers.ts` to `scripts/local.ts`. `test/helpers.ts` still exports it.
- `make test` and `make check` stop with one sentence when no database is running.

## 0.1.1, December 29, 2026

**What to do:** nothing in your own project. If you run the sample from this folder, run `make db-reset`, which rebuilds this blueprint's local database from fresh sample data.

- The sample people have names that are easier to say aloud.
- The README opens with what to know before you use the blueprint.

## 0.1.0, December 28, 2026

The first public version.
