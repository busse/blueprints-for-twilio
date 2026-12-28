# Workshop guide

This guide takes you from a fresh copy of this directory to a priced receipt for a conversation and a cost per saved appointment, in about 25 minutes. You don't need a Twilio account, a Cloudflare account, or a model key. For the architecture and the full list of targets, see the [README](../README.md).

This project is independent and is not affiliated with or endorsed by Twilio.

## What you'll build

You'll text a fictional piano tuner as one of its customers, read the receipt for that conversation, load five recorded conversations, and total them into a cost per saved appointment. Then you'll re-estimate the same receipts under an older price list and compare receipts with a day of fake Twilio usage records.

## 1. Check the prerequisites (3 minutes)

You need Node.js 24 or later, which includes npm, and Make. On macOS, Make comes with the Xcode Command Line Tools (`xcode-select --install`). Check both:

```sh
node --version
make --version
```

## 2. Install (2 minutes)

In this directory:

```sh
make setup
```

## 3. Hold a conversation (5 minutes)

```sh
make conversation
```

Marguerite Ellery asks about her Thursday tuning, moves it to Friday, and confirms. The receipt that follows lists each line with its quantity, its cost, and its status, and the total under today's price list version.

Then hold your own:

```sh
make chat
```

Type "Hi, is my tuning still on?" and then "yes". An empty line ends a conversation early, once you've sent at least one message. Try one that says "cancel" and compare the receipts.

## 4. Total the recorded conversations (5 minutes)

```sh
make reset
make load-fixtures
make report
```

`make reset` empties the local database, so the report holds only the five recorded conversations from the claim test. The report shows $0.162491 in all, 3 saved appointments, $0.040638 per saved appointment from the saving conversations, and $0.054164 fully loaded. Two receipts are partial.

## 5. Change the price list (3 minutes)

```sh
make report VERSION=2026-12-10
make report
```

Under version 2026-12-10, which has no prompt cache prices, the same receipts cost $0.162086, and all five are partial. The second command shows the recorded figures again, unchanged.

## 6. Compare with Twilio's usage records (2 minutes)

```sh
make usage-report FROM=2026-12-11 TO=2026-12-11
```

It reads a fake day of usage records from `fixtures/usage-records.json` and prints them beside the receipts. Receipts account for $0.161131 of $0.330000. Read the gap column with "What receipts can't see" in the README.

## 7. Run the tests (2 minutes)

```sh
make check
```

It runs the type check, the claim test, and the unit tests.

## Troubleshooting

| Problem | Fix |
|---|---|
| `make setup` says Node.js 24 or later is required | Install Node.js 24 or later, then run it again. |
| A command says dependencies are not installed | Run `make setup`. |
| The report's totals are higher than this guide says | Your own conversations are in the database too. Run `make reset`, then `make load-fixtures`. |
| `make load-fixtures` writes 0 receipts | They're already there. A conversation gets one receipt only. |
| `make usage-report` asks for dates | Pass both, as `FROM=2026-12-11 TO=2026-12-11`. |
| `make chat` fails with `CHECK constraint failed: turns >= 1` | You ended the conversation with an empty line before sending a text, and a receipt needs at least one turn. Run `make chat` again and type a message first. |
