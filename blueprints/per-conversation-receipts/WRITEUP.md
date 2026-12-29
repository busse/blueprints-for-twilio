# Price every Twilio Agent Connect conversation, and total cost per outcome

An assistant that answers a business's texts costs money on every turn: model tokens, SMS segments, Twilio Conversation Orchestrator characters, Twilio Conversation Memory recalls. The business doesn't care about any of those on their own. It wants to know what the assistant cost for each appointment it kept, and it wants a figure it can trust, including when it can't be exact.

We built a receipt for every conversation, for a fictional piano tuner, Thistledown Piano Tuning. Each receipt records what the conversation used, its timing, and its outcome, and prices them from a versioned price list where every price has a source and a date. The report totals receipts into cost per outcome and cost per saved appointment. The pricing and rounding were cut from Visitline, the working demo this blueprint came from, which records a receipt for each phone call and each text turn. We trimmed them to one channel and one outcome that matters.

This project is independent and is not affiliated with or endorsed by Twilio.

## What we built

Kimberly Tucker texts to ask whether her Thursday tuning is on, moves it to Friday, and confirms. As the conversation happens, a meter counts each model call's tokens as the provider reported them, each text's SMS segments and characters, and the one Conversation Memory recall when the conversation starts. When the conversation ends, the meter's figures are priced under the price list version in effect that day and written once to D1. At the end of the week, `make report` says what the assistant cost per saved appointment, two ways.

At the end, you'll have:

- A conversation on your machine (`make conversation` or `make chat`) that ends with its receipt
- A report of cost per outcome, as recorded and re-estimated under any price list version
- A dry usage report that compares receipts with a day of fake Twilio usage records
- A claim test that checks five recorded conversations to the micro-dollar

## How the pieces connect

1. After each text, the platform blueprint's turn handler calls `meterText` (`src/open-conversations.ts`), which tells the meter (`src/meter.ts`) about the text in, each model call's reported usage, the text out, and any memory recall.
2. `meterText` saves the meter's figures in D1 until the next text.
3. When a text ends the conversation, `prepareReceipt` (`src/receipts.ts`) picks the price list version in effect on the end date, prices the usage with `estimateCost` (`src/costs.ts`), and prepares one row. `meterText` writes it and removes the saved figures together.
4. `costReport` (`src/report.ts`) reads receipts and totals them, either as recorded or re-estimated under a version you name.
5. `make usage-report` reads Twilio's usage records for the same days and prints them beside the receipts, product by product.

In the architecture picture, a receipt moves left to right: the meter counts and keeps its figures in D1 between texts, prepareReceipt prices them, and D1 keeps the receipt.

![Architecture of the receipts pattern: the platform turn handler feeds a meter, whose figures wait in D1 between texts, prepareReceipt prices them from the versioned price list, the receipt is written once to D1, and the cost report and usage report read the receipts.](docs/architecture.svg)

The lifecycle picture marks where a missing figure turns a receipt partial.

![A receipt's life in six steps: the meter is created, counts each text and model call and is saved after each text, finishes with nulls for anything unreported, is priced under the version in effect on the end date, is written once to D1, and is read by the reports.](docs/receipt-lifecycle.svg)

[docs/architecture.md](docs/architecture.md) shows how the meter plugs into the SMS handler of the Twilio Agent Connect on Cloudflare Workers blueprint.

This pattern has been shown on Cloudflare Workers tooling only. Its tests run the code in Node.js against a real D1 database through Miniflare, the local runtime for Workers, and no Worker has run it on Cloudflare. The Visitline receipts it was cut from run in a Worker and store receipts in Supabase. The pattern hasn't been run on top of the Amazon Bedrock AgentCore or Microsoft Azure platform blueprints.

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

## Design decisions

### We write one receipt per conversation

A receipt holds a whole conversation: the summed usage of every turn, the number of turns, the time spent on the model, and the one outcome it ended with. The question the business asks is about conversations, and a conversation's outcome only exists once it ends.

Visitline writes one receipt for each phone call and one for each text turn, and groups them into conversations when it reports, by firm, policyholder, and channel, with no more than 24 hours between receipts. We didn't copy that because the grouping is a second rule that has to agree with the channel's own idea of a conversation, and every report has to run it.

The tradeoff is that a conversation that never ends never gets a receipt. The platform blueprint has to end one on an outcome, a goodbye, or a timeout. A crash loses at most the text being answered, because the figures are saved after each one.

### We save the figures after every text, and check the version

Each text usually arrives as its own webhook, so the meter's figures wait in D1 between two texts. Two texts from one customer can overlap. Both then read the same figures, and the slower save would erase what the faster one added. So every save names the version it read and changes nothing if that version is gone. The text is then counted again on the latest figures, without calling the model again. The receipt is written and the saved figures are removed in one D1 batch, so both happen or neither does.

The alternative was a Durable Object for each conversation, which handles one request at a time. We didn't choose it because it would need a Worker to run at all, and the check works on any SQLite database. The tradeoff is that a text is counted again each time it loses the race, and after 20 losses `meterText` gives up with an error. A text that overlaps the last one and loses is refused with an error too, because the receipt can't change.

### Unknown is null, and null makes the receipt partial

Every usage figure the meter can fail to measure is `number | null`. A null figure costs nothing on the receipt, its line says "not measured," and the receipt is marked partial. The report counts partial receipts and says next to the totals that they're incomplete. A total that includes one is incomplete: a missing text, character, or recall figure makes it too low, and a missing cache figure can make it too high, because the cached tokens are priced as new input. A figure that's missing entirely, `undefined` in place of a number or null, is refused before anything is written, and the database's CHECK constraints refuse a negative one.

The meter never fills in a figure it didn't see. If one model call in a conversation reports the prompt cache's figures and the next one doesn't, the conversation's cache figures are null. Visitline's turn-level sum used to keep the figures from the calls that did report them, which counted the silent call's cache tokens as 0. We fixed that here first, and Visitline now does the same.

The alternative was to record 0 for what wasn't measured, which keeps every total clean. We didn't choose it because a total that counts a missing figure as 0 looks complete and is too low, and nothing on the report would show it. The tradeoff is that partial receipts leave every total uncertain, and the report has to say so.

### The price list holds only what a receipt can measure

Visitline's price list also prices Conversation Memory generation and Twilio Conversation Intelligence operators, which no receipt can measure. So every one of its receipts is partial, and the partial mark no longer tells a reader which receipts to doubt. Here the price list prices model tokens, the prompt cache, SMS segments each way, Conversation Orchestrator characters, and memory recalls. A project that doesn't use Conversation Orchestrator passes `usesConversationOrchestrator: false`, and the characters of its new conversations stay at 0. Everything else is in "What receipts can't see" below, and the usage report shows its size.

The tradeoff is that a receipt's total leaves those costs out without marking itself partial. That's why the usage report exists, and why the report's labels say "estimated cost at list prices."

### Prices are versioned, and a receipt is never rewritten

`src/prices.ts` holds every version of the price list, oldest first. Each line names its item, its unit, its price in micro-dollars, the vendor page it came from, and the date it was read. A receipt is priced by the latest version in effect on its UTC end date, and it stores that version's name with its total.

Re-estimating is a read. `costReport(receipts, version)` prices each receipt's stored usage under the version you name and writes nothing. Two triggers in `migrations/0001_receipts.sql` refuse every UPDATE and DELETE on the receipts table, so this holds for any code that touches the database, ours included. The claim test re-estimates five receipts under an older version, and compares every stored row before and after. Another test tries an update, a delete, and a replacement.

The alternative was to recompute stored costs when prices change. We didn't choose it because the receipt would then say what a conversation costs today, and nobody could explain last month's report. The tradeoff is that the price list lives in code, so a new price needs a code change and a deploy, and that change goes through code review like any other.

### Costs are whole micro-dollars, rounded half up per line

Each line is quantity times price divided by the price's unit quantity, in millionths of a dollar, rounded half up, in integer arithmetic with BigInt for the product. The total is the sum of the rounded lines. Cost per saved appointment is rounded half up the same way. 500 cache write tokens at $0.125 per million is 62.5 micro-dollars, which the receipt records as 63.

The alternative was floating-point dollars. We didn't choose it because the claim is a total to the micro-dollar, and floating-point sums of small prices drift. The tradeoff is that a receipt can differ from a vendor's bill by up to half a micro-dollar per line, since vendors round their own way.

### A saved appointment is one the assistant confirmed or moved

The outcome that matters is an appointment kept on the calendar. A conversation that ends "confirmed" or "rescheduled" saved one. "Cancelled," "handed to a person," and "no action" didn't. `src/outcomes.ts` holds that rule, and the rest of the code calls it a success, so another business changes one file and one line of the migration. The report gives two costs per saved appointment: the cost of the saving conversations over the appointments they saved, and the fully loaded cost of every conversation over the same count.

Visitline has a stricter rule: a confirmation counts only while the appointment is still confirmed, and a proposal counts only once a person approves it. We left that out because it needs the appointment's current state, which belongs to the platform blueprint's data. The tradeoff is that an appointment confirmed today and cancelled tomorrow still counts here.

### We keep receipts in SQLite through D1

Receipts are one table, written once and read in date order. SQLite through Cloudflare D1 runs in the same Worker as the Twilio Agent Connect on Cloudflare Workers blueprint with one binding, and on your machine through Miniflare with no server and no Docker. The claim test runs against that real SQLite engine, triggers and CHECKs included, in a few seconds.

The alternative was plain Postgres, which Visitline uses for its receipts, priced by a database function. We didn't choose it because a pattern blueprint that needs a database server to show one table spends most of a one-hour workshop on setup. The tradeoff is that SQLite has no row-level security and no database functions, so the cost is computed in TypeScript in the same Worker that records it, and a business with many tenants would need a `tenant_id` column and its own checks.

### The usage report reads a file and sends nothing

`make usage-report` reads a day of usage records from `fixtures/usage-records.json`, in the shape the Twilio Usage Records API returns, and compares them with the receipts for the same days. It adds up leaf categories only, since Twilio's records nest (`sms` holds `sms-inbound`, which holds `sms-inbound-longcode`), and prints Twilio's own `totalprice` beside that sum as a check. On the fake day, adding up every row would say $1.089100 where the leaf categories say $0.330000.

Visitline's report calls the API with the account's API key. We cut that out so the blueprint runs with no account, and so a reviewer can reproduce every figure. To use it on a real account, save the API's answer to a file and run `npx tsx scripts/usage-report.ts --from <date> --to <date> --records <file>`, with the path relative to the blueprint's directory. `make usage-report` always reads the fake file. The category parents are taken from the names, since Twilio's documentation lists the categories without saying how they nest.

## What receipts can't see

A receipt prices what the meter measured, and nothing else. These costs are real and never on a receipt:

- Conversation Memory generation, which Twilio runs after a conversation
- Conversation Intelligence operators, which run on Twilio's side
- Phone number fees, carrier fees, and registration fees
- The model provider's minimums, taxes, and discounts

Two measured figures are estimates. SMS segments are counted from the text with the GSM-7 and UCS-2 rules, and Twilio's count can differ. Conversation Orchestrator characters are counted from the texts the meter sees. On the fake example day, the receipts account for $0.161131 of $0.330000 billed. The gap is Conversation Intelligence ($0.100000), the phone number ($0.046500), the rest of the Conversation Memory charge ($0.014000), which the fake records don't break down beyond 4 recalls, one inbound segment a receipt didn't measure ($0.008300), and a few characters of Orchestrator ingestion.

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

Automated tests cover the claim and the parts it rests on: the claim test, the tests of figures saved between texts, the outcomes test, the unit tests, and the demonstration's tests, against D1 in Miniflare. The claim test's comments work out every total by hand. Making `estimateCost` in `src/costs.ts` read a null figure as 0 fails 4 of the 6 claim tests. We last ran that change on December 29, 2026.

Nothing in this blueprint has been tested by a person on a real Twilio account. Its receipts haven't been compared with a real account's bill, and the usage records it reconciles against are fake. An automated agent followed the README in a fresh copy of the blueprint, on the local path, and that run timed the workshop guide. No person has followed it yet.

Visitline's receipts have been compared with a real bill twice: by hand on December 10, 2026, and against a usage report covering December 10 and 11, 2026. This is the first comparison. On December 10, 2026, Visitline ran five conversations on six real calls on a real Twilio account (the first call was refused at the Twilio Conversation Relay socket). Its receipts for four short test calls said $0.08 to $0.16 each, while the real cost averaged about $0.73, mostly because a Twilio Conversation Intelligence rule ran a sentiment operator on every message. At about 9:45pm that day, the account's usage records showed $2.92 for the day, of which Conversation Intelligence was $2.36 (81%). That's the cost "What receipts can't see" describes. Visitline's [docs/receipts-and-costs.md](https://github.com/busse/blueprints-for-twilio/blob/main/docs/receipts-and-costs.md) has the whole comparison.

## Deploy it

The receipts run inside the platform blueprint's Worker. None of these steps has run for this blueprint.

Run the Wrangler commands from the platform blueprint's directory, since this blueprint doesn't depend on Wrangler.

1. Create the database with `npx wrangler d1 create receipts`, and add a D1 binding named `RECEIPTS` for it to the platform blueprint's `wrangler.toml`.
2. Copy `0001_receipts.sql` and `0002_open_conversations.sql` from `migrations/` into the platform blueprint's migrations directory, and apply them with `npx wrangler d1 migrations apply receipts --remote`.
3. Copy `src/` into the platform blueprint, and call `meterText` after each text, with an ending on the last one, as [docs/architecture.md](docs/architecture.md) shows.
4. Put the report behind the business's own sign-in before anyone outside it can read cost data.

## What to try

- Run `make chat`, cancel, and compare the receipt with one that confirms.
- Add a price list version with a new SMS price and an `effectiveFrom` date in the past, then run `make report` with and without `VERSION`.
- Set one fixture's `orchestratorCharacters` to null and run `make test`. The claim test fails and shows the figures that moved.
- Save a real day's usage records to a file and run the usage report on it with `--records`.

## Affiliation

This project is independent and is not affiliated with or endorsed by Twilio.
