# Use receipts in your own project

This page is for a developer who has run the blueprint and wants its receipts in their own agent. It says which files to copy, what to change, how to keep the meter's figures between texts, and which tests to bring. The [README](../README.md) has the overview, and [architecture.md](architecture.md) has the receipt's fields.

This project is independent and is not affiliated with or endorsed by Twilio.

On December 28, 2026, an AI coding tool moved this pattern into a small fictional Node.js project with its own SQLite database. This page is written from what it had to work out, and from checking each step against the code. The blueprint couldn't save the meter's figures then, and that project had to add it. Now it can. Nothing here has run on a real Twilio account.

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
| `src/receipts.ts` | Copy it if you use Cloudflare D1. On another database, rewrite its INSERT and its SELECT, and keep the `StoredReceipt` type, which the report uses. |
| `src/open-conversations.ts` | Copy it if you use Cloudflare D1. On another database, keep its steps and rewrite its queries. |
| `src/report.ts` | Copy it, and rename "saved appointment" to your own result. |
| `migrations/0001_receipts.sql` | Copy it if your database is D1 or another SQLite, and change the allowed outcomes. On another kind of database, rewrite the table and its three triggers so they refuse the same things. |
| `migrations/0002_open_conversations.sql` | Copy it on D1 or another SQLite. On another kind of database, rewrite the table. |
| `migrations/0003_unknown_figures.sql` | Copy it only if your receipts table came from version 0.1.0. A new project doesn't need it. |
| `LICENSE` | Keep the MIT notice with the code you copy. |

The imports have no file extensions, so run the code with a bundler or `tsx`, or add the extensions.

Two changes touch several files:

- The outcomes are in both `src/meter.ts` and the migration. Change them together.
- Twilio Conversation Orchestrator characters are always counted. If you don't use that product, take `orchestratorCharacters` out of the meter, the cost function, the price list, `src/receipts.ts`, and the table, or you're charged for it on paper. In the INSERT, remove the column and one `?`, since the type check doesn't read SQL.

The blueprint handles text messages only. For another channel, change the `channel = 'sms'` rule in the migration and the fixed `'sms'` in `src/receipts.ts`, and don't count SMS segments for it.

`local/`, `fixtures/`, and `scripts/` belong to the piano tuner's demonstration, except that the claim test uses `local/database.ts` and the recorded conversations. Read the rest for how the parts fit, and write your own.

## Keep the meter's figures between texts

Each text usually reaches your code as its own request. Call `meterText` once for each text, and it adds that text's usage to figures saved in D1. On the last text, pass an ending, and it writes the receipt and removes the saved figures together. [architecture.md](architecture.md#how-the-meter-plugs-into-a-platform-blueprint) shows the call.

Plan for these:

- `meterText` can run your `count` function again when two texts overlap. Call the model and send the reply before it, and only count inside it.
- A text delivered twice is counted twice. If your platform can deliver a webhook more than once, drop the repeat before you answer it.
- A text that arrives after the receipt is refused with an error, because the receipt can't change. Start a new conversation with a new id.
- Your own record of the conversation is saved separately. If your code stops between the two saves, the receipt can miss a text. To prevent that, change `meterText` so that your own writes go in the same `database.batch()` as the figures and the receipt.
- If `meterText` throws, log it and let the webhook succeed, since the reply is already sent. Don't retry it without checking. If the database saved the text and only its answer was lost, a retry counts the text twice. On a last text, "already has its receipt" can mean that the first try worked.
- A receipt prices one model. If you change models while conversations are open, `meterText` refuses the new name for them, so keep the old model until they end.

On another database, keep three rules. Save null as null. Save figures only if nobody else has saved since you read them, or handle one conversation's texts one at a time. Write the receipt and remove the figures in one transaction.

## Decide these three cases

### Conversations already open when you switch receipts on

Their earlier usage was never counted, so pass `earlierUsage: "unknown"` with those conversations, on every text. All eight usage figures are then null and stay null, and the receipt is partial with a total of 0. It tells you that the conversation happened and how it ended, and not what it cost.

The start time, the turns, and the model's time can't be null. Pass the real start time if your project has it. The turns and the model's time count from the switch. If an old conversation ends with no text after the switch, `meterText` refuses the receipt, so count that conversation separately.

### Conversations that never end

A receipt is written when a conversation ends, so one that goes quiet never gets a receipt. Either end it after a set time, by calling `meterText` with an ending and a `count` function that adds nothing, or show open conversations and their cost so far beside the report. The `open_conversations` table has no times of its own, so keep the time of each conversation's last text in your project. A text that arrives while you end its conversation is either counted on the receipt or refused as late.

### Picture messages

The meter doesn't price them. A picture with no words can be passed to `inboundText` as null, which makes the receipt partial. A picture with words is counted as an ordinary text unless your code records that a picture came with it.

## Tests to bring

Keep a test's name when you keep its promise, so you can tell which promise each test guards. If a promise doesn't come over whole, give the test a new name.

| Test | Bring it |
|---|---|
| The four in `test/claim.test.ts` on pricing, totals, missing figures, and second receipts | Yes, with your own conversations. Work out the expected totals by hand. |
| "changes the estimate under another price list version without rewriting a receipt" | It checks two promises: re-pricing, and that a receipt can't change. To keep re-pricing, your price list needs a second version for the test to name. If you leave out re-pricing, keep the second promise under a new name. |
| `test/open-conversations.test.ts` | Yes. It imports the piano tuner's conversation from `local/assistant.ts`, so replace that import with a conversation of yours, and change the price list version, the dates, and the outcomes it names. Its `withOverlap` helper makes two texts overlap the same way every time. |
| The meter and price list tests in `test/units.test.ts` | Yes, for the parts you kept. Change the dates in the version test to match your price list. |
| The usage report and local conversation tests in `test/units.test.ts` | No. They test the demonstration, and the file imports it, so copy the tests you need one at a time. |

`test/claim.test.ts` opens its database with `local/database.ts` and reads `fixtures/recorded-conversations.json`. On D1, copy `local/database.ts` and install `miniflare` and `@cloudflare/workers-types`. On another database, write your own `openDatabase` that runs the migration, and rewrite the test's direct database calls. Its `rowid` check is only for SQLite.

Then add tests for what's new in your project, such as a webhook that's delivered twice.

## Check that the promise came across

In your copy of `src/costs.ts`, change `quantityOf(usage, item)` to `quantityOf(usage, item) ?? 0`, and run your tests. The test named "marks a receipt with a missing figure partial, and never prices the missing figure as 0" has to fail. Put the line back.

That shows one promise holds. It doesn't show that the rest is right, so read the whole change before you commit it. If an AI coding tool made the change, check that it didn't loosen a test to make it pass.
