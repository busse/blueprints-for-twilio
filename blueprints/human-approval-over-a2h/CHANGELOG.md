# Changelog

This file lists the versions of this blueprint, newest first, and what each one asks you to do. Dates are in Coordinated Universal Time.

## 0.2.0, December 29, 2026

**What to do:** nothing in your database or settings. If you copied `src/assistant.ts`, take the new replies. They ask the customer to contact the business, so put your phone number in them if you can.

- When no visit is found, or a move or a request fails, the reply says what happened and asks the customer to contact the business. It used to promise that "a person from our team will follow up", but nothing told anyone.
- When the database's answer is lost, the reply says it couldn't confirm the change. The move or the request may have gone through.
- `REPLIES` in `src/assistant.ts` is a new export that holds these five replies.

## 0.1.2, December 29, 2026

**What to do:** nothing, unless you copied `scripts/direct-database.ts` or run `make db-start-direct`. Then take the new script. If `GOTRUE_DB_DATABASE_URL` or `PGRST_DB_URI` was set in your shell when you ran it, look at the database it named. Supabase Auth may have created its tables there.

- `make db-start-direct` no longer passes your shell's settings to the programs it starts. A variable such as `GOTRUE_DB_DATABASE_URL` or `PGRST_DB_URI` used to win over the script's own setting, so a program could work on another database.
- Ctrl-C, or a start that takes too long, now stops everything `make db-start-direct` started. It used to keep running in the background.
- It checks the ports again after the downloads, says that another copy of the blueprint may be using one, and keeps every program's output in `.direct-database/logs/`.
- `make db-stop` says so in one sentence when nothing is running.

## 0.1.1, December 29, 2026

**What to do:** nothing in your own project. If you run the sample from this folder, run `make db-reset`, which rebuilds this blueprint's local database from fresh sample data.

- The sample people have names that are easier to say aloud. The local sign-in addresses and passwords use the new names, such as `greg@quillfeather.example`.
- The README opens with what to know before you use the blueprint.

## 0.1.0, December 28, 2026

The first public version.
