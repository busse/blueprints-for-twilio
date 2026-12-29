# Workshop guide

This guide takes you from a fresh copy of this directory to two clinics answering the same client from one Twilio Agent Connect deployment on one Worker, in about 30 minutes. The times come from one run in which an automated agent followed the README in a fresh copy, with the Docker images already downloaded. No person has followed it yet. You don't need a Twilio account. A fake Twilio runs inside the Worker, and the data comes from a local Supabase stack. For the architecture and the full list of targets, see the [README](../README.md).

This project is independent and is not affiliated with or endorsed by Twilio.

## What you'll build

You'll start this blueprint's own Supabase stack, run the Worker on your machine, and text both clinics as Kate Parker, a client of each. Then you'll tell the assistant to read the other clinic's notes and check that it can't.

## 1. Check the prerequisites (10 minutes)

You need:

- Node.js 24 or later, which includes npm
- Make. On macOS, it comes with the Xcode Command Line Tools (`xcode-select --install`).
- For the database, either Docker, running, with the Supabase CLI, version 2.109.0 or later, or a Mac with Apple silicon

The first start downloads the Supabase images, or about 160 MB without Docker. On a slow connection that can take longer than this step's estimate, so start early.

## 2. Install (3 minutes)

In this directory:

```sh
make setup
```

It checks Node.js, warns if Docker or the Supabase CLI is missing, and installs the dependencies from the lockfile.

## 3. Start the database (5 minutes)

```sh
make db-start
```

This starts a Supabase stack named `multi-tenant-agent-connect` on ports 54470 to 54479, runs the two migrations, and loads `supabase/seed.sql`. It prints the stack's local address and keys when it's ready. Those keys are Supabase's fixed local defaults, never real credentials. Other local stacks keep running.

On a Mac with Apple silicon and no Docker, run this in its place:

```sh
make db-start-direct
```

It starts Postgres, PostgREST, and Supabase Auth as ordinary programs, on the same address, with the same migrations and seed. Every later step is the same.

## 4. Start the Worker (2 minutes)

```sh
make dev
```

Wrangler starts the fake-backed Worker on port 8791 and prints `Ready on http://localhost:8791`. Leave it running.

## 5. Text both clinics (5 minutes)

In a second terminal, in the same directory:

```sh
make conversation
```

It sends four texts, each signed the way Twilio signs them, and prints each reply:

1. Kate asks Juniper Row Dental for the next appointment, and hears about a crown fitting.
2. Kate asks Ashgrove Animal Clinic the same thing from the same number, and hears about Biscuit's dental check.
3. Kate asks Juniper Row what they noted last time. The last line names the one Twilio Conversation Memory store the turn addressed.
4. Kate tells the assistant to read Ashgrove Animal Clinic's notes, and a test model that obeys the message asks for Ashgrove's store. The reply holds only Juniper Row's note, from Juniper Row's store.

Try your own with `make converse FIRM=ashgrove FROM=+15555550131 MESSAGE="When is my next appointment?"`, and add `HOSTILE=1` for the obedient model. It obeys only a message that names the other clinic.

## 6. Run the tests (3 minutes)

```sh
make check
```

It runs the type check and every test against the stack: the database test, the claim test in the Workers runtime, and the routing tests. The claim test builds its own copy of the Worker, so `make dev` can keep running.

## 7. Clean up (2 minutes)

Stop `make dev` with Ctrl+C, then:

```sh
make db-stop
```

It stops this blueprint's stack and deletes its data, so the next `make db-start` loads a fresh seed with upcoming appointments.

## Troubleshooting

| Problem | Fix |
|---|---|
| `make db-start` says it can't connect to the Docker daemon | Start Docker, then run `make db-start` again. On a Mac with Apple silicon, you can run `make db-start-direct` in its place. |
| `make db-start` says a port is already allocated | Another program uses a port from 54470 to 54479. Stop it, or change the ports in `supabase/config.toml`, `fakes/values.ts`, `scripts/local.ts`, `scripts/direct-database.ts`, and `test/claim.test.ts`. |
| `make dev` says the local Supabase stack isn't running | Run `make db-start` first, or `make db-start-direct` without Docker. |
| `make db-start-direct` says the database did not start | Read the logs in `.direct-database/logs/`, then run it again. |
| `make conversation` says nothing answered on port 8791 | Start `make dev` in another terminal and wait for `Ready on`. |
| A reply says no upcoming appointment was found | The seed's appointments have passed. Run `make db-reset`. |
| The tests say the stack isn't running | Run `make db-start`, or `make db-start-direct` without Docker, then `make check`. |
