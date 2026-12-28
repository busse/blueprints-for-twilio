# Workshop guide

This guide takes you from a fresh copy of this directory to a weekend request approved with a passkey, in about 30 minutes. You don't need a Twilio account or a passkey device. The data comes from a local Supabase stack, and a headless Chrome with a virtual authenticator can play the supervisor's device. For the architecture and the full list of targets, see the [README](../README.md).

This project is independent and is not affiliated with or endorsed by Twilio.

The times are estimates. They come from one run in which an automated agent followed the README in a fresh copy, with the Docker images already downloaded. A second run, on December 25, 2026, did the same without Docker. No person has followed this guide yet.

## What you'll build

You'll start this blueprint's own Supabase stack, run the Worker on your machine, and text the assistant as Fennimore Hask to ask for a Saturday visit. Then you'll approve the proposal as Leopold Ostrander with a passkey, and ask the assistant what happened.

## 1. Check the prerequisites (10 minutes)

You need:

- Node.js 24 or later, which includes npm
- Make. On macOS, it comes with the Xcode Command Line Tools (`xcode-select --install`).
- For the database, either Docker, running, with the Supabase CLI, version 2.109.0 or later, or a Mac with Apple silicon
- Google Chrome or Chromium, for step 6

The first start downloads the Supabase images, or about 160 MB without Docker. On a slow connection that can take longer than this step's estimate, so start early.

## 2. Install (2 minutes)

In this directory:

```sh
make setup
```

It checks Node.js, warns if Docker or the Supabase CLI is missing, and installs the dependencies from the lockfile.

## 3. Start the database (5 minutes)

```sh
make db-start
```

This starts a Supabase stack named `human-approval-over-a2h` on ports 54490 to 54499, runs the two migrations, and loads `supabase/seed.sql`. It prints the stack's local address and keys when it's ready. Those keys are Supabase's fixed local defaults, never real credentials. Other local stacks keep running.

On a Mac with Apple silicon and no Docker, run this in its place:

```sh
make db-start-direct
```

It starts the same three parts of Supabase as ordinary programs, on the same address, with the same migrations and seed. Every later step is the same.

## 4. Start the Worker (2 minutes)

```sh
make dev
```

Wrangler starts the Worker on port 8793 and prints `Ready on http://localhost:8793`. Leave it running.

## 5. Ask for Saturday (3 minutes)

In a second terminal, in the same directory:

```sh
make conversation
```

It sends two texts as Fennimore and prints each reply:

1. He asks for Saturday at 10am. The database refuses a direct reschedule, so the assistant files a proposal and tells him a supervisor has 4 hours to decide.
2. He asks what happened. The proposal is still waiting.

## 6. Approve it with a passkey (5 minutes)

```sh
make browser-demo
```

It launches a headless Chrome with a virtual passkey, signs in as Leopold, adds a passkey, opens the waiting proposal, selects **Approve proposal**, and confirms with the passkey. It prints each page. The last one says the proposal was approved with the passkey "This device".

To do it by hand instead, open `http://localhost:8793` in Chrome, Safari, or Edge, sign in as `leopold@quillfeather.example` with `local-only-leopold`, select **Passkeys**, then **Add a passkey**, and follow your browser's prompt. Then select **Approvals**, open the proposal, and select **Approve proposal**.

Then ask the assistant again:

```sh
make converse MESSAGE="What happened to my request?"
```

## 7. Run the tests (3 minutes)

```sh
make check
```

It runs the type check and every test against the stack: the claim test, the database test, the verifier tests, and the unit tests. The tests clear proposals and passkeys between cases, so run `make db-reset` before you try the scenario again.

## 8. Clean up (2 minutes)

Stop `make dev` with Ctrl+C, then:

```sh
make db-stop
```

It stops this blueprint's stack and deletes its data.

## Troubleshooting

| Problem | Fix |
|---|---|
| `make db-start` says it can't connect to the Docker daemon | Start Docker, then run `make db-start` again. On a Mac with Apple silicon, you can run `make db-start-direct` in its place. |
| `make db-start` says a port is already allocated | Another program uses a port from 54490 to 54499. Stop it, or change the ports in `supabase/config.toml` and `scripts/local.ts`. |
| Any target says the local Supabase stack isn't running | Run `make db-start` first, or `make db-start-direct` without Docker. |
| `make db-start-direct` says the database did not start | Read the logs in `.direct-database/logs/`, then run it again. |
| `make browser-demo` says nothing answered on port 8793 | Start `make dev` in another terminal, and leave it running. |
| `make browser-demo` says nothing is waiting | Run `make conversation` first. After the tests or an approval, run `make db-reset` and then `make conversation`. |
| `make browser-demo` says Chrome wasn't found | Install Chrome or Chromium, or set `CHROME_PATH` to its executable. |
| The assistant says your request is waiting for a supervisor | One proposal waits per visit. Approve it, let the deadline pass with `make deadline-passes`, or run `make db-reset`. |
| Adding a passkey says it needs a recent sign-in | Sign out and sign in again. A passkey can only be added within 30 minutes of a password sign-in. |
