# Per-conversation receipts

This blueprint shows a developer how to give every Twilio Agent Connect conversation a priced receipt, and how to total receipts into a cost per outcome that a business can act on. Each receipt records the model's tokens, the prompt cache's reads and writes, Twilio usage by product, the conversation's timing, and its outcome, priced from a versioned price list where every price has a source and a date.

This project is independent and is not affiliated with or endorsed by Twilio.

The `blueprints/per-conversation-receipts` folder of [busse/blueprints-for-twilio](https://github.com/busse/blueprints-for-twilio) is the source of this blueprint, and any standalone copy such as `busse/blueprint-per-conversation-receipts` is generated from it, so send issues and pull requests to busse/blueprints-for-twilio.

This is version 0.3.0. [CHANGELOG.md](CHANGELOG.md) says what changed in each version and what to do about it.

Thistledown Piano Tuning is a fictional business. All data in this repo is synthetic.

## Know before you use it

- It isn't connected to a live agent yet. `meterText` saves the meter's figures between texts and writes the receipt, but you call it from your own agent. It has run in tests on one computer, and not in a deployed Worker or on a real Twilio account. [The architecture page](docs/architecture.md) shows where the calls go.
- It doesn't include the Agent Connect SDK. You call the meter from your own agent.
- A receipt doesn't say which business it belongs to. If one deployment serves several, add a `tenant_id` column. This blueprint and the multi-tenant one haven't been joined, and they use different databases.
- A conversation that never ends never gets a receipt. End quiet conversations after a set time, or report the open ones separately.

## Architecture

In a platform blueprint such as Twilio Agent Connect on Cloudflare Workers, the code that answers each text (the turn handler) feeds a meter as a conversation happens: each model call's reported usage, each text in and out, and each Twilio Conversation Memory recall. Between texts, the meter's figures wait in a D1 table. When the conversation ends, they're priced under the price list version in effect that day and written once, as one receipt, to a D1 database. The report reads receipts and totals them. The usage report compares receipts with Twilio's usage records, to show what receipts can't see.

In the architecture picture, a receipt moves left to right: the meter counts and keeps its figures in D1 between texts, prepareReceipt prices them, and D1 keeps the receipt.

![Architecture of the receipts pattern: the platform turn handler feeds a meter, whose figures wait in D1 between texts, prepareReceipt prices them from the versioned price list, the receipt is written once to D1, and the cost report and usage report read the receipts.](docs/architecture.svg)

The lifecycle picture marks where a missing figure turns a receipt partial.

![A receipt's life in six steps: the meter is created, counts each text and model call and is saved after each text, finishes with nulls for anything unreported, is priced under the version in effect on the end date, is written once to D1, and is read by the reports.](docs/receipt-lifecycle.svg)

[docs/architecture.md](docs/architecture.md) has the components, the receipt's fields, and how the meter plugs into a platform blueprint.

## The pattern in 299 lines

Read these in order. They're the receipt pattern itself: meter a conversation, save its figures between texts, price it under the version in effect, write it once, and total it.

| Order | File | Lines | What it holds |
|---|---|---|---|
| 1 | `src/outcomes.ts` | 5–9 | The outcomes, and which ones count as a success |
| 2 | `src/meter.ts` | 95–158 | The meter, which can start from saved figures and keeps an unmeasured figure null |
| 3 | `src/prices.ts` | 84–98 | The price list versions and the one in effect on a date |
| 4 | `src/costs.ts` | 58–100 | Rounding half up in integers, the quantity each line prices, and `estimateCost` |
| 5 | `migrations/0001_receipts.sql` | 12–53 | The receipts table, its CHECKs, and the triggers that refuse updates, deletes, and replacements |
| 6 | `src/receipts.ts` | 46–80 | `prepareReceipt` and `recordReceipt`, which price a finished conversation and insert it once |
| 7 | `migrations/0002_open_conversations.sql` | 10–14 | The table for the figures of conversations that haven't ended |
| 8 | `src/open-conversations.ts` | 19–80 | `meterText`, which adds one text's usage to the saved figures and turns the last text into the receipt |
| 9 | `src/report.ts` | 39–66 | `costReport`, cost per outcome and per saved appointment, as recorded or re-estimated |

That's 299 lines. The rest is scaffolding: the SMS segment estimate, the price lines' data, row mapping and formatting helpers, the stand-in conversation and local D1 database in `local/`, the commands in `scripts/`, the fixtures, and the tests.

## Security and production readiness

This blueprint is a reference for developers. It runs on synthetic data, and it isn't hardened for production use.

What it does today:

- Computes every cost from usage and the price list in code, so no caller can supply a cost
- Refuses a receipt with a figure that's missing, as opposed to measured as unknown, so a gap can't turn into a 0
- Refuses every change and deletion of a receipt in the database, with triggers
- Keeps no message text, phone number, or credential in a receipt
- Sends nothing over the network. The usage report reads Twilio's usage records from a file.

A production deployment still needs access control on the report, a decision about who may read cost data, and a real usage records export for the reconciliation. [SECURITY.md](SECURITY.md) has the details.

## Key highlights

| Highlight | What you get |
|---|---|
| One receipt per conversation | Tokens, cache reads and writes, SMS segments, Twilio Conversation Orchestrator characters, Conversation Memory recalls, timing, and the outcome in one row |
| A versioned price list | Every price has its source page and the date it was read. A new price is a new version. |
| Unmeasured figures marked partial | A figure the meter couldn't measure is null, its line says "not measured" and adds nothing to the total, and the receipt is marked partial. It's never counted as a real 0. |
| Counts that last between texts | Each text's usage is added to figures saved in D1, so a conversation can span many requests. Two overlapping texts both count, unless one of them has already ended the conversation. Then the other is refused with an error. |
| Write once | Triggers refuse every update, delete, and replacement, so a re-estimate can only be a read. |
| Cost per saved appointment | Two figures, from the saving conversations and fully loaded, rounded to a micro-dollar (a millionth of a US dollar) |
| A dry reconciliation | `make usage-report` compares receipts with usage records and names what receipts can't see. |
| No account needed | Everything runs on your machine, with D1 through Miniflare. |

## Scenario

Thistledown Piano Tuning texts its customers about their tuning appointments. Kimberly Tucker asks whether her Thursday tuning is still on, moves it to Friday, and confirms. That conversation gets a receipt. At the end of the week, the owner wants one number: what the assistant cost for each appointment it kept on the calendar.

## Claim

Every conversation has a priced receipt, and for a fixed set of recorded conversations the receipts add up to a known total to the micro-dollar. A missing usage figure marks the receipt partial and never counts as 0, and changing the price list version changes the estimate without rewriting any receipt.

## Blueprint type

Pattern blueprint. It's meant to run inside a platform blueprint's Worker. It has been shown on Cloudflare Workers tooling only, with D1 through Miniflare, and hasn't been run on top of the Amazon Bedrock AgentCore or Microsoft Azure platform blueprints. The outcomes, the meter, the price list, the cost function, and the report (`src/outcomes.ts`, `src/meter.ts`, `src/prices.ts`, `src/costs.ts`, and `src/report.ts`) are plain TypeScript with no platform dependency. Only `src/receipts.ts` and `src/open-conversations.ts` talk to storage, through a D1 binding, which fits the [Twilio Agent Connect on Cloudflare Workers](../agent-connect-on-workers/) platform blueprint. On another platform with SQLite, keep the tables and triggers, and rewrite the queries in those two files. On another kind of database, rewrite the triggers too. [docs/adopting.md](docs/adopting.md) says what to copy and what to change.

## What it runs on

Node.js and Miniflare on your machine, with receipts in a local D1 database (SQLite, the engine D1 runs on Cloudflare). In a deployment, the same code runs in a Worker with a D1 binding. No Twilio account, Cloudflare account, or model key is needed to run anything here.

## Prerequisites

- [Node.js](https://nodejs.org) 24 or later, which includes npm. CI uses 24. On 25, npm prints a warning about Vitest.
- Make. On macOS, it comes with the Xcode Command Line Tools (`xcode-select --install`).

## Quick start

Run these in this directory, whether it's a copy or the repo's `blueprints/per-conversation-receipts`:

```sh
make help                 # List every target in workflow order
make setup                # Check Node.js and install dependencies
make conversation         # A scripted conversation that moves a tuning, with its receipt
make chat                 # Or type your own messages, then see the receipt
make reset                # Delete those, so the totals below match this page
make load-fixtures        # Add the claim test's five recorded conversations
make report               # Cost per outcome and per saved appointment, as recorded
make report VERSION=2026-12-10                 # The same receipts under another price list
make usage-report FROM=2026-12-11 TO=2026-12-11   # Receipts beside fake Twilio usage records
make check                # Type check, then every test
```

## Set up

The [workshop guide](docs/workshop-guide.md) walks through each step with a time estimate. In short:

1. Run `git clone https://github.com/busse/blueprints-for-twilio.git`, then `cd blueprints-for-twilio/blueprints/per-conversation-receipts`. If you already have a copy, change to its directory.
2. Run `make setup`.
3. Run `make conversation`.

`make reset` deletes the local database and every receipt in it.

## Try it

1. Run `make conversation`. The receipt lists each cost line, its quantity, its status, and the total under today's price list version.
2. Run `make chat` and type "Hi, is my tuning still on?", then "yes". Confirming is a saved appointment. Typing "cancel" is not.
3. Run `make reset`, then `make load-fixtures`, then `make report`. With only the five recorded conversations in the database, the total is $0.162491, and the fully loaded cost per saved appointment is $0.054164. Without the reset, your own conversations from steps 1 and 2 are in the totals too.
4. Run `make report VERSION=2026-12-10`. The same receipts cost $0.162086 under the older list, which has no cache prices, and every receipt shows as partial. Run `make report` again, and the recorded figures are unchanged.
5. Run `make usage-report FROM=2026-12-11 TO=2026-12-11` and read the gap column. A conversation you ran yourself on December 11, 2026 (UTC) counts on that day too.

To use your own usage records, save them in the shape of `fixtures/usage-records.json` and run `npx tsx scripts/usage-report.ts --from <date> --to <date> --records <file>`, with the file's path relative to this directory. `make usage-report` always reads the fake file.

## Demo scenarios

### Seed data

The customer and the stand-in assistant are in `local/assistant.ts`. The recorded conversations and the fake usage records are in `fixtures/`.

| Conversation | Outcome | Saved an appointment | Note |
|---|---|---|---|
| `fixture0001` | Confirmed | Yes | Every figure measured |
| `fixture0002` | Rescheduled | Yes | Every figure measured |
| `fixture0003` | Handed to a person | No | Every figure measured |
| `fixture0004` | No action | No | The model didn't report cache figures |
| `fixture0005` | Confirmed | Yes | The inbound segment count wasn't measured |

### Suggested demo flow

1. Run a conversation that confirms, and one that cancels, and compare their receipts.
2. Load the fixtures and read the report as recorded.
3. Re-estimate under the older price list, and point out that the recorded figures didn't change.
4. Read the usage report, and walk through each gap.

## What receipts can't see

A receipt prices only what the meter measured. These costs are real and never on a receipt:

- Twilio Conversation Memory generation, which happens inside Twilio after a conversation
- Twilio Conversation Intelligence operators, which run on Twilio's side
- Phone number fees, carrier fees, and registration fees
- The model provider's minimums, taxes, and any discount
- Picture messages. The meter counts the words sent with a picture as an ordinary text.

SMS segments are estimated from the text, and Twilio's count can differ. Conversation Orchestrator characters are counted from the texts the Worker sees. `make usage-report` shows these gaps next to Twilio's figures. In the fake example day, receipts account for $0.161131 of $0.330000 billed.

The gap is real on a real account too. This blueprint was cut from Visitline, the working demo, which records a receipt for each phone call and each text turn. On December 10, 2026, Visitline ran five conversations on six real calls on a real Twilio account (the first call was refused at the Twilio Conversation Relay socket). Visitline's receipts for four short test calls said $0.08 to $0.16 each, while the real cost averaged about $0.73, mostly because a Twilio Conversation Intelligence rule ran a sentiment operator on every message. At about 9:45pm that day, the account's usage records showed $2.92 for the day, of which Conversation Intelligence was $2.36 (81%). Visitline's [docs/receipts-and-costs.md](https://github.com/busse/blueprints-for-twilio/blob/main/docs/receipts-and-costs.md) has the whole comparison. No receipt from this blueprint has been compared with a real bill.

## Operator characters arrive after the receipt

Twilio Conversation Intelligence runs an end-of-conversation operator after the receipt is written, so the receipt can't hold its cost. The webhook that delivers each result carries `metadata.system.inputCharacters` and `outputCharacters`, the units Twilio bills. Visitline stores the payload, reads those counts in the database, and shows a second figure beside the receipts' estimate. Two real summaries on December 11, 2026 were 3,026 and 1,842 characters, $0.015130 and $0.009210 at $0.005 per 1,000. Visitline's [docs/receipts-and-costs.md](https://github.com/busse/blueprints-for-twilio/blob/main/docs/receipts-and-costs.md) has the method. This blueprint doesn't read the webhook yet.

## What the test proves

`test/claim.test.ts` writes the five recorded conversations from `fixtures/recorded-conversations.json` to a real D1 database and checks, against figures worked out by hand in its comments:

- That each receipt is priced to the micro-dollar under the version in effect when the conversation ended
- That the receipts total $0.162491, with 3 saved appointments at $0.040638 each from the saving conversations, or $0.054164 fully loaded
- That a receipt with an unmeasured inbound segment count is partial, its line is "not measured," and a figure left out entirely is refused
- That re-estimating under version 2026-12-10 gives $0.162086, and that no stored row changed
- That the database refuses to update, delete, or replace a receipt
- That a conversation can't have a second receipt

`test/open-conversations.test.ts` closes and reopens a database on disk between texts and checks that the receipt is the same as in one run. It also checks that overlapping texts lose no usage while the conversation is open, that the receipt is written and the saved figures are removed together or not at all, and that a conversation that was already open gets a partial receipt.

`test/outcomes.test.ts` checks that the code and the receipts table allow the same outcomes. `test/units.test.ts` covers the meter, segment estimates, the price list, and the rounding. `test/demonstration.test.ts` covers the usage report against the fake usage records, and the local conversation's receipt. If you make `estimateCost` in `src/costs.ts` read a null figure as 0 (`quantityOf(usage, item) ?? 0`), 4 of the claim test's 6 tests fail. We last ran that change on December 29, 2026. The parent repository's CI copies the blueprint to an empty directory and runs `make setup`, `make test`, and `make check` there.

## What has run against real Twilio

| What | Status |
|---|---|
| This blueprint's receipts, cost per saved appointment, and dry usage report | Run automatically against D1 in Miniflare and fake usage records, in the blueprint's own CI job. No person has run it. |
| This blueprint's receipts compared with a real account's bill | Not run |
| This blueprint's README and workshop guide, followed in a fresh copy | Run automatically against a fresh copy on the local path, by an automated agent. No person has followed them. |
| SMS segment estimates compared with Twilio's own count | Run automatically against the published GSM-7 and UCS-2 rules. Not compared with Twilio's count, since no text has reached a real phone. |
| A text conversation through a real Twilio number | Not run. Visitline's SMS channel is built and tested against fakes, and switching texts on is left to you, with your own carrier registration (US application-to-person messaging registration). No text has reached a real phone. |
| Visitline's receipts, which this blueprint was cut from, compared with Twilio's usage records | Run on a real account by a person, on December 10, 2026, by hand, and again against a usage report covering December 10 and 11, 2026 |

## What has been tested

Automated tests cover everything in "What the test proves," against D1 in Miniflare. Nothing in this blueprint has been tested by a person on a real Twilio account yet, and its receipts haven't been compared with a real account's bill. The usage records it reconciles against are fake. An automated agent followed this README in a fresh copy of the blueprint, on the local path, and that run timed the workshop guide. No person has followed it yet.

## Project structure

```text
src/                      The outcomes, the meter, the price list, the cost function, the saved figures, the receipt store, and the report
local/                    The stand-in conversation and the local D1 database
scripts/                  The chat, report, fixture, and usage report commands
migrations/               The receipts table, its write-once triggers, and the table of open conversations
fixtures/                 Five recorded conversations and a fake day of Twilio usage records
test/                     The claim test, and the tests of saved figures, outcomes, units, and the demonstration
docs/architecture.md      Components, the receipt's fields, and how to plug the meter in
docs/adopting.md          What to copy, change, and test in your own project
docs/workshop-guide.md    Timed path from a fresh copy to a receipt and a report
.github/workflows/ci.yml  CI for this blueprint's own repository
Makefile                  Single entrypoint for every task
WRITEUP.md                The write-up: what we built and why
SECURITY.md               How to report a problem, and what production needs
COMPLIANCE.md             Prices, packages, licenses, and data handling
CONTRIBUTING.md           How to propose a change
AGENTS.md                 Guide for coding assistants that work in this repo
```

## References

- [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing)
- [Twilio SMS pricing, US](https://www.twilio.com/en-us/sms/pricing/us) and [conversational AI pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing)
- [Twilio Usage Records API](https://www.twilio.com/docs/usage/api/usage-record)
- [Cloudflare D1](https://developers.cloudflare.com/d1/) and [Miniflare](https://developers.cloudflare.com/workers/testing/miniflare/)

## Affiliation

This project is independent and is not affiliated with or endorsed by Twilio.

## License

This blueprint is released under the MIT license, in [LICENSE](LICENSE). Its source is part of [Blueprints for Twilio](https://github.com/busse/blueprints-for-twilio/tree/main/blueprints/per-conversation-receipts).
