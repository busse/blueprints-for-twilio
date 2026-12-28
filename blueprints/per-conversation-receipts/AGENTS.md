# Workspace guide for coding assistants

This page tells a coding assistant how this blueprint is laid out, which commands to run, and which rules to follow. People can read it too.

This project is independent and is not affiliated with or endorsed by Twilio.

## Project overview

This repo gives every Twilio Agent Connect conversation a priced receipt and totals receipts into cost per outcome, in TypeScript, for a fictional piano tuner, Thistledown Piano Tuning. Receipts are written once to D1, which runs on your machine through Miniflare. Nothing here needs an account or sends a network request. The Makefile is the single entrypoint.

## Project structure

| Path | Contents | Tracked in Git |
|---|---|---|
| `src/meter.ts` | The per-conversation meter and the SMS segment estimate | Yes |
| `src/prices.ts`, `src/costs.ts` | The versioned price list and the cost function | Yes |
| `src/receipts.ts`, `src/report.ts` | The receipt store and the report | Yes |
| `migrations/` | The receipts table, CHECKs, and write-once triggers | Yes |
| `local/` | The stand-in conversation and the local database | Yes |
| `scripts/` | The chat, report, fixture, and usage report commands | Yes |
| `fixtures/` | Recorded conversations and fake usage records | Yes |
| `node_modules/`, `.wrangler/` | Installed packages and the local database | No |

## Commands

| Command | What it does |
|---|---|
| `make check` | Runs the type check and every test. Run it before you finish any change. |
| `make conversation` | Runs a scripted conversation and prints its receipt. |
| `make report` | Prints cost per outcome from the local database. |
| `make reset` | Deletes the local database. |

## Rules

- Use synthetic data only. Invent names and use phone numbers from 555-0100 to 555-0199.
- Never price a missing figure as 0. A figure the meter can't measure is null, and null makes the receipt partial.
- Never edit an old price list version. Add a new one with its source and the date it was read.
- Never add an UPDATE or DELETE path for receipts.
- Keep money in whole micro-dollars with integer arithmetic.
- Write TypeScript in strict mode, with functions, named exports, and full words in names.
- Use conventional commit messages in the imperative mood.
