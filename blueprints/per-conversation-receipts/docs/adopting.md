# Use receipts in your own project

This page is for a developer who has run the blueprint and wants its receipts in their own agent. It says which files to copy, what to change, how to keep the meter's figures between texts, and which tests to bring. The [README](../README.md) has the overview, and [architecture.md](architecture.md) has the receipt's fields.

This project is independent and is not affiliated with or endorsed by Twilio.

On December 28, 2026, an AI coding tool moved this pattern into a small fictional Node.js project with its own SQLite database. This page is written from what it had to work out, and from checking each step against the code. The blueprint couldn't save the meter's figures then, and that project had to add it. Now it can. On December 29, 2026, an AI coding tool followed this page for a second made-up project, a bicycle repair shop on Node's built-in `node:sqlite`, and we added what it had to work out. Nothing here has run on a real Twilio account.

## Before you start

1. Run the blueprint first, so you know what a right answer looks like.
2. Decide what counts as success in your project, such as a booked pickup, and which id names it. The report divides cost by the number of different ids. If a success has no id of its own yet, you have to give it one.
3. Find where your code answers a text, and where it decides that a conversation has ended.
4. List the Twilio products you use. Without Conversation Orchestrator, you pass one option, as [below](#if-you-dont-use-conversation-orchestrator). Without Conversation Memory, don't call `memoryRecall`. Both figures then stay at 0 and cost nothing, and you can leave their price lines, columns, and types alone.

## What to copy

| File | What to do with it |
|---|---|
| `src/outcomes.ts` | Copy it, and put in your own outcomes and your own rule for a success. |
| `src/meter.ts` | Copy it as it is. You can leave out the line that exports the older names. `modelCall` expects usage as the Anthropic Messages API reports it, with cached tokens left out of `input_tokens`, so convert another provider's figures first. |
| `src/prices.ts` | Copy the file. In a new project, keep only the newest version in `PRICE_LIST_VERSIONS`, and check every price against its source. Add lines for your model, under the exact name you give the meter. Start the version on or before the day of your first receipt, because `recordReceipt` refuses a day with no version. |
| `src/costs.ts` | Copy it. It has no platform dependency. |
| `src/receipts.ts` | Copy it if you use Cloudflare D1. On another SQLite, keep its SQL and change the calls around it. `prepareReceipt` returns a D1 statement for `meterText` to run in a batch, so that part of its result changes too. On another kind of database, rewrite the SQL as well. Keep the `StoredReceipt` type, which the report uses. |
| `src/open-conversations.ts` | Copy it if you use Cloudflare D1. On another SQLite, keep its steps and its SQL, and run the last two statements in one transaction where it calls `database.batch()`. On another kind of database, rewrite the SQL as well. |
| `src/report.ts` | Copy it as it is. Its names say "success", so put your own word for one where you show the report. |
| `migrations/0001_receipts.sql` | Copy it if your database is D1 or another SQLite, and change the allowed outcomes to match `src/outcomes.ts`. On another kind of database, rewrite the table and its three triggers so they refuse the same things. |
| `migrations/0002_open_conversations.sql` | Copy it on D1 or another SQLite. On another kind of database, rewrite the table. |
| `migrations/0003_unknown_figures.sql` | Copy it only if your receipts table came from version 0.1.0. A new project doesn't need it. |
| `LICENSE` | Keep the MIT notice with the code you copy. |

The imports have no file extensions, so run the code with a bundler or `tsx`, or add the extensions. To run the files with Node.js alone, add `.ts` to each import.

### Your outcomes

The outcomes are in both `src/outcomes.ts` and the migration. Change them together, before you run the migration. `0003_unknown_figures.sql` lists them too, so if you run it, change it as well. `test/outcomes.test.ts` fails if they differ. To add an outcome once the table holds receipts, write a new migration that rebuilds the table, as `0003_unknown_figures.sql` does, because SQLite can't change a CHECK.

`appointmentId`, and `appointment_id` in the table, hold the id of whatever a success is about, such as a pickup or an order. A success has to have one, and two successes with the same id count once. You can keep the name and store your own id in it. To rename it, change `src/receipts.ts`, `src/report.ts`, `src/open-conversations.ts`, and the table together.

### If you don't use Conversation Orchestrator

The meter counts Twilio Conversation Orchestrator characters unless you tell it not to. Pass `usesConversationOrchestrator: false` beside the model's name on every call to `meterText`, or to `createMeter`:

```ts
{ conversationId, modelName, startedAt, usesConversationOrchestrator: false }
```

Without it, every receipt has a charge for a product you don't use. If you add the option later, new conversations stay at 0. One that's already open keeps the characters counted before, and is charged for them. If its figure was saved as unknown, it stays unknown, and the receipt is partial.

### Another channel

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

Their earlier usage was never counted, so pass `earlierUsage: "unknown"` with those conversations, on every text. To tell which ones they are, keep the time you switched receipts on, and compare each conversation's start with it. Every usage figure is then null and stays null, except Conversation Orchestrator characters if you pass `usesConversationOrchestrator: false` from the first metered text, and the receipt is partial with a total of 0. It tells you that the conversation happened and how it ended, and not what it cost.

The start time, the turns, and the model's time can't be null. Pass the real start time if your project has it. The turns and the model's time count from the switch. If an old conversation ends with no text after the switch, `meterText` refuses the receipt, so count that conversation separately.

### Conversations that never end

A receipt is written when a conversation ends, so one that goes quiet never gets a receipt. Either end it after a set time, by calling `meterText` with an ending and a `count` function that adds nothing, or show open conversations and their cost so far beside the report. The `open_conversations` table has no times of its own, so keep the time of each conversation's last text in your project. A text that arrives while you end its conversation is either counted on the receipt or refused as late.

### Picture messages

The meter doesn't price them. A picture with no words can be passed to `inboundText` as null, which makes the receipt partial. A picture with words is counted as an ordinary text unless your code records that a picture came with it.

## Tests to bring

The tests run on [Vitest](https://vitest.dev), so install `vitest`. A project with another test runner can have both, or you can rewrite the tests for yours.

The table says what to change on D1. On another database, every test that opens the database also needs its database calls rewritten, as the text below the table says.

Keep a test's name when you keep its promise, so you can tell which promise each test guards. If a promise doesn't come over whole, give the test a new name.

| Test | Bring it |
|---|---|
| The four in `test/claim.test.ts` on pricing, totals, missing figures, and second receipts | Yes, with your own conversations. Work out the expected totals by hand. |
| "refuses to update, delete, or replace a receipt" in `test/claim.test.ts` | Yes, as it is. |
| "changes the estimate under another price list version without rewriting a receipt" in `test/claim.test.ts` | Only if you keep re-pricing. Your price list then needs a second version for the test to name. |
| `test/outcomes.test.ts` | Yes, as it is. It reads the outcomes and the dates from your code. |
| `test/open-conversations.test.ts` | Yes. It imports the piano tuner's conversation from `local/assistant.ts`, so replace that import with a conversation of yours, and change the price list version, the dates, and the outcomes it names. Its `withOverlap` helper makes two texts overlap the same way every time. |
| `test/units.test.ts` | Yes. It imports only from `src/`. Change the price list versions, dates, and prices it names to match your price list. |
| `test/demonstration.test.ts` | No. It tests the piano tuner's demonstration. |
| `test/migrations.test.ts` | Only if your receipts table came from version 0.1.0. |

`test/claim.test.ts` opens its database with `local/database.ts` and reads `fixtures/recorded-conversations.json`. On D1, copy `local/database.ts` and install `miniflare` and `@cloudflare/workers-types`.

On another database:

- Write your own `openDatabase`. It has to run each migration once only, because they fail on a table that already exists.
- Rewrite the direct database calls in the claim test, the outcomes test, and `test/open-conversations.test.ts`.
- Rewrite `withOverlap`, which imitates D1's calls. With a driver that isn't async, such as `node:sqlite`, check that the overlapping text still runs between the read and the save. To check, take the version out of the save, and see "loses no usage when one text is saved while another is being counted" fail. Put it back.
- Leave out the claim test's `rowid` check if your database isn't SQLite.

In the claim test, one INSERT written in SQL names the outcome `no_action`. Change it to one of yours.

Then add tests for what's new in your project, such as a webhook that's delivered twice.

## Check that the promise came across

In your copy of `src/costs.ts`, change `quantityOf(usage, item)` to `quantityOf(usage, item) ?? 0`, and run your tests. The test named "marks a receipt with a missing figure partial, and never prices the missing figure as 0" has to fail. Put the line back.

That shows one promise holds. It doesn't show that the rest is right, so read the whole change before you commit it. If an AI coding tool made the change, check that it didn't loosen a test to make it pass.
