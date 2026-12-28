# Use receipts in your own project

This page is for a developer who has run the blueprint and wants its receipts in their own agent. It says which files to copy, what to change, how to keep the meter's figures between texts, and which tests to bring. The [README](../README.md) has the overview, and [architecture.md](architecture.md) has the receipt's fields.

This project is independent and is not affiliated with or endorsed by Twilio.

On December 28, 2026, an AI coding tool moved this pattern into a small fictional Node.js project with its own SQLite database. This page is written from what it had to work out, and from checking each step against the code. The saving design below isn't in this blueprint's code, and nothing here has run on a real Twilio account.

## Before you start

1. Run the blueprint first, so you know what a right answer looks like.
2. Decide what counts as success in your project, such as a booked pickup. The report divides cost by it.
3. Find where your code answers a text, and where it decides that a conversation has ended.
4. List the Twilio products you use. For one you don't use, remove its figure from the meter as well as its price line. A figure above 0 with no price makes the receipt partial.

## What to copy

| File | What to do with it |
|---|---|
| `src/meter.ts` | Copy it. Change `OUTCOMES` and `savesAppointment` to your outcomes. Keep the SMS segment estimate, which the meter needs. `modelCall` expects usage as the Anthropic Messages API reports it, with cached tokens left out of `input_tokens`, so convert another provider's figures first. |
| `src/prices.ts` | Copy the current version, and check every price against its source. Add lines for your model, under the exact name you give the meter. Start the version on or before the day of your first receipt, because `recordReceipt` refuses a day with no version. |
| `src/costs.ts` | Copy it. It has no platform dependency. |
| `src/receipts.ts` | Copy it if you use Cloudflare D1. On another database, rewrite its two queries, and keep the `StoredReceipt` type, which the report uses. |
| `src/report.ts` | Copy it, and rename "saved appointment" to your own result. |
| `migrations/0001_receipts.sql` | Copy it if your database is D1 or another SQLite, and change the allowed outcomes. On another kind of database, rewrite the table and its three triggers so they refuse the same things. |
| `LICENSE` | Keep the MIT notice with the code you copy. |

The imports have no file extensions, so run the code with a bundler or `tsx`, or add the extensions.

Two changes touch several files:

- The outcomes are in both `src/meter.ts` and the migration. Change them together.
- Twilio Conversation Orchestrator characters are always counted. If you don't use that product, take `orchestratorCharacters` out of the meter, the cost function, the price list, `src/receipts.ts`, and the table, or you're charged for it on paper. In the INSERT, remove the column and one `?`, since the type check doesn't read SQL.

The blueprint handles text messages only. For another channel, change the `channel = 'sms'` rule in the migration and the fixed `'sms'` in `src/receipts.ts`, and don't count SMS segments for it.

`local/`, `fixtures/`, and `scripts/` belong to the piano tuner's demonstration, except that the claim test uses `local/database.ts` and the recorded conversations. Read the rest for how the parts fit, and write your own.

## Keep the meter's figures between texts

Each text usually reaches your code as its own request, and the meter keeps its figures in memory. Your project has to save them after each text and load them before the next one.

1. Give the meter a way to return all its running figures, and a way to start from saved ones. The figures are the model name, the start time, the turns, the model's time, and every count in the table of [receipt fields](architecture.md#what-a-receipt-holds).
2. Save null as null. A figure that was unknown before a save has to be unknown after it.
3. Save the conversation, its figures, and its receipt together, so all of them are saved or none are. `recordReceipt` runs its own INSERT. On D1, move its pricing and INSERT into a function that returns the prepared statement, and pass that with your other writes to one `database.batch()`. Keep `recordReceipt` as a small function that runs the statement, because the claim test calls it. On another database, run it inside your transaction.
4. Handle one conversation's texts one at a time, from loading to saving, with a queue or a lock for each conversation. If two overlapping texts load the same conversation, the slower save erases what the faster one added, and a transaction alone doesn't always prevent that.
5. Decide what happens to a text that arrives after the receipt is written. The receipt can't change, so start a new conversation with a new id.

## Decide these three cases

### Conversations already open when you switch receipts on

Their earlier usage was never counted, so mark every usage figure as unknown. Their receipts are then partial. The blueprint requires a number for input tokens, output tokens, and outbound segments, so this takes a change in four places:

1. In `src/costs.ts`, allow null for those three. In `quantityOf`, return null for the input line when the input tokens are null. In `checkUsage`, skip the comparison with cached tokens then. Don't use `?? 0` there, because it prices the unknown figure as 0 and marks the receipt complete.
2. In `src/meter.ts`, let a meter restored from an already open conversation hold null for those three and the memory recalls, and keep them null when more is added, as `sumKnown` does for the cache figures. A new conversation still starts at 0. In JavaScript, `null + 5` is 5, which turns an unknown figure into a count.
3. In `src/receipts.ts`, allow null in the row type.
4. In the migration, allow null in those three columns.

The start time, the turns, and the model's time can't be null. Use the real start time and number of turns if your project has them. Otherwise, note that the turns and the model's time count from the switch. The table refuses a receipt with 0 turns, so if an old conversation ends with no text after the switch and you don't know its turns, end it without a receipt and count it separately.

### Conversations that never end

A receipt is written when a conversation ends, so one that goes quiet never gets a receipt. Either end it after a set time, or show open conversations and their cost so far beside the report.

### Picture messages

The meter doesn't price them. A picture with no words can be passed to `inboundText` as null, which makes the receipt partial. A picture with words is counted as an ordinary text unless your code records that a picture came with it.

## Tests to bring

Keep a test's name when you keep its promise, so you can tell which promise each test guards. If a promise doesn't come over whole, give the test a new name.

| Test | Bring it |
|---|---|
| The four in `test/claim.test.ts` on pricing, totals, missing figures, and second receipts | Yes, with your own conversations. Work out the expected totals by hand. |
| "changes the estimate under another price list version without rewriting a receipt" | It checks two promises: re-pricing, and that a receipt can't change. To keep re-pricing, your price list needs a second version for the test to name. If you leave out re-pricing, keep the second promise under a new name. |
| The meter and price list tests in `test/units.test.ts` | Yes, for the parts you kept. Change the dates in the version test to match your price list. |
| The usage report and local conversation tests in `test/units.test.ts` | No. They test the demonstration, and the file imports it, so copy the tests you need one at a time. |

`test/claim.test.ts` opens its database with `local/database.ts` and reads `fixtures/recorded-conversations.json`. On D1, copy `local/database.ts` and install `miniflare` and `@cloudflare/workers-types`. On another database, write your own `openDatabase` that runs the migration, and rewrite the test's direct database calls. Its `rowid` check is only for SQLite.

Then add tests for what's new in your project:

- The figures survive two separate requests, and closing and reopening the database.
- Two overlapping texts lose no usage.
- If the receipt can't be saved, nothing else is.
- A conversation that was already open gets a partial receipt, and its input, output, and outbound lines each say `not_measured`.

## Check that the promise came across

In your copy of `src/costs.ts`, change `quantityOf(usage, item)` to `quantityOf(usage, item) ?? 0`, and run your tests. The test named "marks a receipt with a missing figure partial, and never prices the missing figure as 0" has to fail. Put the line back.

That shows one promise holds. It doesn't show that the rest is right, so read the whole change before you commit it. If an AI coding tool made the change, check that it didn't loosen a test to make it pass.
