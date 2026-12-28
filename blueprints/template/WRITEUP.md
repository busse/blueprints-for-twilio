# Write-up title

<!-- Fill in: replace the title with what the reader will build, as a plain statement in sentence case. Name the full Twilio product on first use, for example "Twilio Agent Connect". -->

<!-- Fill in: open with the problem in one or two sentences, then say what we built. Use "we" for what was built and "you" for what the reader will do. -->

State the problem this blueprint solves in one or two sentences. Then say what we built with Twilio Agent Connect to solve it, and which platform or blueprint it runs on.

## What we built

<!-- Fill in: describe the finished result from the reader's side. Say what a customer does and what the agent does in reply. -->

Describe the working result. Say what a customer does, what the agent does in reply, and what the reader will have running at the end.

## How the pieces connect

<!-- Fill in: show the flow before any code. A short numbered list or a diagram works well. Name each service the first time it appears. -->

Walk through one conversation from start to finish before showing any code.

1. Say where the customer's message arrives.
2. Say what Agent Connect does with it.
3. Say what the blueprint's code adds.
4. Say what the customer gets back.

## Design decisions

<!-- Fill in: add one heading per decision. Each heading states the decision plainly. Under it, name the alternative you considered, say why you didn't choose it, and give the tradeoff. The example below describes the template's placeholder code. Replace it. -->

### We build the greeting in one pure function

The greeting comes from `buildGreeting` in `src/greeting.ts`. It takes a customer name and returns a string, with no network calls and no state.

The alternative was to build the greeting inside the code that handles each conversation. We didn't choose it because the claim test would then need a running conversation to check one sentence.

The tradeoff is one more module to read. In return, the claim test runs in milliseconds and needs no accounts.

## Deploy it

<!-- Fill in: give numbered steps from a fresh fork to a deployed blueprint. Name every account, secret, and command. -->

1. Fork the repo and run `make setup`.
2. Add each value that `.env.example` lists.
3. Give the command that deploys the blueprint, and say what the reader should see when it finishes.

## What to try

<!-- Fill in: suggest two to five things the reader can try once it's running. Each one should show the claim or one of the design decisions at work. -->

- Try a conversation that shows the claim at work.
- Change one setting and watch how the agent's reply changes.

## Affiliation

This project is independent and is not affiliated with or endorsed by Twilio.
