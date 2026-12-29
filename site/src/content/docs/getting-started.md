---
title: Getting started
description: Run the Visitline working demo on your own machine, then connect it to a Twilio account for a first conversation with Twilio Agent Connect.
---

This page runs Visitline, the working demo that the six blueprints were cut from, on your own machine. It's for developers who want to see Twilio Agent Connect run a scheduling assistant end to end before they build on one blueprint. The first part needs no Twilio account. The second part connects the demo to your own Twilio account for a first phone call.

To try a single blueprint on its own, follow the setup on [its page](/blueprints/) and in its README.

This project is independent and is not affiliated with or endorsed by Twilio. No person has followed this page from start to finish yet.

## Prerequisites

To run the demo and its tests on your machine, you need:

- Node.js 24, the version CI uses
- Docker, running, and the [Supabase CLI](https://supabase.com/docs/guides/cli). On a Mac with Apple silicon, you can run the demo without either (step 3). The test suites that use the database still need both.
- Make. On macOS, it comes with the Xcode Command Line Tools (`xcode-select --install`).

To connect it to Twilio, you also need:

- A Twilio account, and an API key and secret for it, or the account auth token so setup can create a key
- The Predictive and Generative AI/ML Features Addendum, accepted in the Twilio Console
- A public HTTPS host name that Twilio can send webhooks to. `make tunnel` starts one with [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/).
- A phone number in the account for each firm you want to reach. Setup never buys a number.

A real account turned up the last three requirements. Until the account accepts the addendum, the first create call fails with HTTP 401. Twilio refuses a webhook URL on a host that isn't a public HTTPS address with HTTP 400.

## Run the demo on your machine

1. Clone the [repository](https://github.com/busse/blueprints-for-twilio) and go to its directory.

   ```sh
   git clone https://github.com/busse/blueprints-for-twilio.git
   cd blueprints-for-twilio
   ```

2. Check the tools, install the dependencies, and create `.env` from `.env.example`. You fill in `.env` only when you connect a Twilio account.

   ```sh
   make setup-environment
   ```

3. Start the local Supabase stack. It uses ports 54460–54469.

   ```sh
   supabase start
   ```

   On a Mac with Apple silicon, this command runs the same database without Docker. The first start downloads about 160 MB.

   ```sh
   make db-start-direct
   ```

4. Seed the fictional firms. This also writes each firm's fictional agent account credentials to `.dev.vars`, which the Worker reads.

   ```sh
   npm run seed
   ```

5. Run the unit tests. They run the SMS and voice channels in the Workers runtime with every Twilio call answered by a fake, so they need no account.

   ```sh
   npm test
   ```

6. Start the Worker. It listens on port 8787.

   ```sh
   make dev
   ```

7. Open http://localhost:8787 and sign in with a seeded account. Emails follow `<user-key>@<firm-slug>.example`, and passwords follow `seed-<firm-slug>-<user-key>`. For example, `milo@harbor-ridge.example` with `seed-harbor-ridge-milo` is a Harbor Ridge Adjusting supervisor. Staff land on the firm console. `make dev` sets `APP_ORIGIN` to `http://localhost:8787`, which passkey sign-off on the Approvals page needs. Through a tunnel, set it as the repository's `docs/approvals.md` shows.

To run the suites that need the database, use `npm run test:stack`, which needs Docker. It resets a separate test stack, seeds it, and runs every stack suite against it, in the order the repository's README lists them. Your working database keeps its data. After you pull changes, `make migrate` and `make seed` update it in place without deleting anything.

## Connect it to Twilio

Run each long-running command in its own terminal.

1. Fill in section 1 of `.env`, which `make setup-environment` created: your Account SID, an API key and secret (or the auth token), and a phone number for each firm that has one. `PROJECT_NAME`, the prefix for every resource name setup creates, starts as `demo`.

2. Accept the AI/ML Features Addendum. In the Twilio Console, go to Orchestration, then Conversation Intelligence, then Intelligence configurations. On the "AI/ML Features" page, select the checkbox, then select **Save**. The services can take a little while to become available.
3. With `make dev` running, start a tunnel and note the host it prints.

   ```sh
   make tunnel
   ```

4. Preview the Twilio setup. The dry run sends no request.

   ```sh
   npx tsx scripts/twilio/setup.ts --dry-run --domain <host>
   ```

5. Create the Twilio resources. Setup creates an API key if you didn't bring one, a webhook signing key, a Twilio Conversation Intelligence configuration, and a Twilio Conversation Memory store and Conversation Configuration for each firm. It writes each id to `.env` as soon as Twilio returns it, so a run that stops partway continues where it stopped.

   ```sh
   make setup-twilio DOMAIN=<host>
   ```

6. Restart `make dev`, since it reads `.env` when it starts.
7. Call a firm's number.

## What happens on a call

The greeting says it's the firm's automated scheduling assistant. When the caller's number isn't a policyholder's in the firm, the assistant says it couldn't find the number in the firm's records and that a person at the firm will follow up, then ends the call. It records a handoff with the number, which staff see on the handoffs page.

On December 10, 2026, six real calls were placed to one firm's number. The first was refused at the Twilio Conversation Relay socket, and the other five were conversations. On December 11, 2026, a person called the same number twice more, and on December 24, 2026, three more times. The other three firms' numbers haven't been called. The SMS channel is built and tested automatically against fakes, and no text has reached a real phone. Switching texts on is left to you, with your own carrier registration: US carriers deliver application texts only from a number registered for application-to-person (A2P 10DLC) messaging or a verified toll-free number. Twilio's [trial account page](https://www.twilio.com/docs/usage/tutorials/how-to-use-your-free-trial-account) (read December 11, 2026) says registration needs a paid account.

## When the tunnel restarts

A quick tunnel gets a new host each time it starts. Point the webhooks at the new host:

```sh
make update-webhooks DOMAIN=<host>
```

Twilio's docs give 30 to 90 seconds for a signing rule change to take effect, and the scripts wait for it.

## A script for your first call

The assistant is a demonstration that handles a set of scheduling requests. It isn't full natural-language understanding, so follow this script on a call. Say each line after the assistant's reply to the one before it.

1. "Does my inspection time still work? Please confirm it."
2. "Can I move it to Tuesday?"
3. "The first one."
4. "Can I move it to Saturday morning?" When the firm needs a supervisor for weekend visits, this files a proposal for a person to decide.
5. "No, that's all." The assistant says goodbye and ends the call.

To see a handoff, call again and ask "Does my policy cover the roof?". A person at the firm answers questions about coverage, so the assistant passes it on and ends the call. The repository's `docs/call-script.md` has the full script, with what you should hear at each step.

## Take the guided tour

The repository's `docs/guided-tour.md` walks through the demo in five steps, and needs no phone and no Twilio account. A customer asks for a Saturday, a supervisor approves it with a passkey, the ledger shows what it cost, a reviewer's ruling changes the assistant's rules, and a second firm sees none of it. To start from fresh data, run `make demo-reset`. It wipes every firm's data in your local database and rebuilds the seeded baseline, so it asks first.

## Clean up

List what would be deleted, then delete it:

```sh
make destroy-twilio
make destroy-twilio YES=1
```

Destroy deletes every resource `.env` records, in reverse order, and never deletes a phone number or an API key you brought.
