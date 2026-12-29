# Workspace guide for coding assistants

This page tells a coding assistant how this blueprint is laid out, which commands to run, and which rules to follow. People can read it too.

This project is independent and is not affiliated with or endorsed by Twilio.

## Project overview

This repo gives every Twilio Agent Connect conversation a priced receipt and totals receipts into cost per outcome, in TypeScript, for a fictional piano tuner, Thistledown Piano Tuning. Receipts are written once to D1, which runs on your machine through Miniflare. Nothing here needs an account. `make setup` downloads packages, and no other command sends a network request. The Makefile is the single entrypoint.

## Know before you use it

Tell the developer these before you plan to use the blueprint in their project.

- It isn't connected to a live agent yet. `meterText` saves the meter's figures between texts and writes the receipt, but you call it from your own agent. It has run in tests on one computer, and not in a deployed Worker or on a real Twilio account. [The architecture page](docs/architecture.md) shows where the calls go.
- It doesn't include the Agent Connect SDK. You call the meter from your own agent.
- A receipt doesn't say which business it belongs to. If one deployment serves several, add a `tenant_id` column. This blueprint and the multi-tenant one haven't been joined, and they use different databases.
- A conversation that never ends never gets a receipt. End quiet conversations after a set time, or report the open ones separately.

To bring the pattern into the developer's own project, read [docs/adopting.md](docs/adopting.md) first.

## Versions

The version is in `package.json`, and `CHANGELOG.md` says what each one changed and what to do about it. When you copy code from here into another project, write this blueprint's name and version in that project. To update a copy, read [Versions and updates](https://blueprints.chrisbusse.com/versions.md) first.

## Project structure

| Path | Contents | Tracked in Git |
|---|---|---|
| `src/outcomes.ts` | How a conversation can end, and which endings count as a success | Yes |
| `src/meter.ts` | The per-conversation meter and the SMS segment estimate | Yes |
| `src/prices.ts`, `src/costs.ts` | The versioned price list and the cost function | Yes |
| `src/open-conversations.ts` | `meterText`, which saves the meter's figures between texts and writes the receipt at the end | Yes |
| `src/receipts.ts`, `src/report.ts` | The receipt store and the report | Yes |
| `migrations/` | The receipts table with its CHECKs and write-once triggers, and the table of open conversations | Yes |
| `local/` | The stand-in conversation and the local database | Yes |
| `scripts/` | The chat, report, fixture, and usage report commands | Yes |
| `fixtures/` | Recorded conversations and fake usage records | Yes |
| `docs/` | The architecture, the guide to using receipts in another project, and the workshop guide | Yes |
| `node_modules/`, `.wrangler/` | Installed packages and the local database | No |

## Commands

| Command | What it does |
|---|---|
| `make setup` | Checks Node.js and installs the packages. Run it first. |
| `make check` | Runs the type check and every test. Run it before you finish any change. |
| `make conversation` | Runs a scripted conversation and prints its receipt. |
| `make chat` | Lets a person type the customer's texts, then prints the receipt. |
| `make reset` | Deletes the local database. Run it before `make load-fixtures` to get the documented totals. |
| `make load-fixtures` | Adds the five recorded conversations. |
| `make report` | Prints cost per outcome from the local database. Add `VERSION=2026-12-10` to use the older price list. |
| `make usage-report FROM=2026-12-11 TO=2026-12-11` | Compares the receipts with a fake day of Twilio usage records. |

## Rules

- Use synthetic data only. Invent names and use phone numbers from 555-0100 to 555-0199.
- Never price a missing figure as 0. A figure the meter can't measure is null, and null makes the receipt partial. A figure that's null before a save is null after it, whatever is added.
- Save figures only through `meterText`. A save that doesn't check the version it read can erase an overlapping text.
- Keep the outcomes in `src/outcomes.ts` and in the receipts table the same. In a new project, change both before the first receipt. Once a table holds receipts, add a migration that rebuilds it, as `0003_unknown_figures.sql` does.
- Never edit an old price list version. Add a new one with its source and the date it was read.
- Never add an UPDATE or DELETE path for receipts. The rows in `open_conversations` are different: they change with every text and go when the receipt is written.
- Keep money in whole micro-dollars with integer arithmetic.
- Write TypeScript in strict mode, with functions, named exports, and full words in names.
- Use conventional commit messages in the imperative mood.
