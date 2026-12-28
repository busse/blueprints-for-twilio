# Use receipts in your own project

This page is for a developer who has run the blueprint and wants its receipts in their own agent. It says which files to copy, what to change, how to keep the meter's figures between texts, and which tests to bring. The [README](../README.md) has the overview, and [architecture.md](architecture.md) has the receipt's fields.

This project is independent and is not affiliated with or endorsed by Twilio.

On December 28, 2026, an AI coding tool moved this pattern into a small fictional Node.js project with its own SQLite database. This page is written from what it had to work out. The saving design below isn't in this blueprint's code, and nothing here has run on a real Twilio account.

## Before you start

1. Run the blueprint first, so you know what a right answer looks like.
2. Decide what counts as success in your project, such as a booked pickup. The report divides cost by it.
3. Find where your code answers a text, and where it decides that a conversation has ended.
4. List the Twilio products you use. Leave out the price lines for the ones you don't.

## What to copy

| File | What to do with it |
|---|---|
| `src/meter.ts` | Copy it. Change `OUTCOMES` and `savesAppointment` to your outcomes. Keep the SMS segment estimate, which the meter needs. |
| `src/prices.ts` | Copy the current version, and check every price against its source before you use it. The older version is there to show re-pricing. |
| `src/costs.ts` | Copy it. It has no platform dependency. |
| `src/report.ts` | Copy it, and rename "saved appointment" to your own result. |
| `migrations/0001_receipts.sql` | Copy it. Change the allowed outcomes, and the `channel = 'sms'` rule if you have other channels. Keep the three triggers. |
| `src/receipts.ts` | Copy it if you use Cloudflare D1. On another database, rewrite its two queries. They use D1's asynchronous calls. |
| `LICENSE` | Keep the MIT notice with the code you copy. |

The outcomes are in both `src/meter.ts` and the migration, so change them together. If you don't use Twilio Conversation Orchestrator, take `orchestratorCharacters` out of the meter, the cost function, the price list, and the table. The meter always counts it, so leaving it in charges you on paper for a product you don't use.

`local/`, `fixtures/`, and `scripts/` belong to the piano tuner's demonstration. Read them for how the parts fit, and write your own.

## Keep the meter's figures between texts

Each text usually reaches your code as its own request, and the meter keeps its figures in memory. Your project has to save them after each text and load them before the next one.

1. Give the meter a way to return all its running figures, and a way to start from saved ones. The figures are the model name, the start time, the turns, the model's time, and every count in the table of [receipt fields](architecture.md#what-a-receipt-holds).
2. Save null as null. A figure that was unknown before a save has to be unknown after it.
3. Save the conversation, its figures, and its receipt in one transaction, so all of them are saved or none are.
4. Decide what happens when two texts from one customer overlap. If both load the same figures, the slower save erases the faster one's. Handle one conversation's texts one at a time, or call the model first, and then load the latest figures, add this text's usage, and save, all in one transaction. Don't hold a transaction open while the model answers.

## Decide these three cases

### Conversations already open when you switch receipts on

Their earlier usage was never counted. Mark their figures as unknown, so their receipts are partial. The blueprint requires a number for input tokens, output tokens, and outbound segments, so allow null for those three in `src/costs.ts` and the migration.

### Conversations that never end

A receipt is written when a conversation ends, so one that goes quiet never gets a receipt. Either end it after a set time, or show open conversations and their cost so far beside the report.

### Picture messages

The meter doesn't price them. A picture with no words can be passed to `inboundText` as null, which makes the receipt partial. A picture with words is counted as an ordinary text unless your code records that a picture came with it.

## Tests to bring

Keep a test's name when you keep its promise, so you can tell which promise each test guards. If a promise doesn't come over whole, give the test a new name.

| Test | Bring it |
|---|---|
| The four in `test/claim.test.ts` on pricing, totals, missing figures, and second receipts | Yes, with your own conversations. Work out the expected totals by hand. |
| "changes the estimate under another price list version without rewriting a receipt" | It checks two promises: re-pricing, and that a receipt can't change. If you leave out re-pricing, keep the second under a new name. |
| The meter and price list tests in `test/units.test.ts` | Yes, for the parts you kept |
| The usage report and local conversation tests in `test/units.test.ts` | No. They test the demonstration, and the file imports it, so copy the tests you need one at a time. |

Then add tests for what's new in your project:

- The figures survive two separate requests, and closing and reopening the database.
- Two overlapping texts lose no usage.
- If the receipt can't be saved, nothing else is.
- A conversation that was already open gets a partial receipt.

## Check that the promise came across

In your copy of `src/costs.ts`, change `quantityOf(usage, item)` to `quantityOf(usage, item) ?? 0`, and run your tests. The test named "marks a receipt with a missing figure partial, and never prices the missing figure as 0" has to fail. Put the line back.

That shows one promise holds. It doesn't show that the rest is right, so read the whole change before you commit it. If an AI coding tool made the change, check that it didn't loosen a test to make it pass.
