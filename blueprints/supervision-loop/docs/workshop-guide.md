# Workshop guide

This guide takes you from a fresh copy of this directory through the whole supervision loop, in about 35 minutes. You don't need a Twilio account. You play the policyholder, Twilio Conversation Intelligence, and the supervisor with `make` targets, and the data comes from a local Supabase stack. For the architecture and the full list of targets, see the [README](../README.md).

This project is independent and is not affiliated with or endorsed by Twilio.

The times are estimates. They come from one run in which an automated agent followed the README in a fresh copy, with the Docker images already downloaded. No person has followed this guide yet.

## What you'll build

You'll start this blueprint's own Supabase stack and run the Worker on your machine. Ilsabet Thackeray moves her roof inspection to a morning her roofer can't attend, the operators' results flag it, and Hester Galloway rules on the flag and publishes contractor guidance. Then you'll run the same conversation and see only afternoon times.

## 1. Check the prerequisites (10 minutes if they're installed)

You need:

- Node.js 24 or later, which includes npm
- Make. On macOS, it comes with the Xcode Command Line Tools (`xcode-select --install`).
- Docker, running
- The Supabase CLI, version 2.109.0 or later

Installing Docker or the Supabase CLI for the first time takes longer than this estimate. The first stack start also downloads the Supabase images, which can take several minutes on a slow connection, so start Docker early.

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

This starts a Supabase stack named `supervision-loop` on ports 54500 to 54509, runs the four migrations, and loads `supabase/seed.sql`. It prints the stack's local address and keys when it's ready. Those keys are Supabase's fixed local defaults, never real credentials. Other local stacks keep running.

## 4. Start the Worker (2 minutes)

```sh
make dev
```

Wrangler starts the Worker on port 8794 and prints `Ready on http://localhost:8794`. Leave it running. It logs one line for each webhook it gets.

## 5. Run the loop (8 minutes)

In a second terminal, in the same directory:

```sh
make conversation
```

Ilsabet asks to move the inspection, the assistant offers the first open times, and she picks the first one. It's a morning, and Fernwhistle Roofing works afternoons only.

```sh
make operator-results
```

This plays Conversation Intelligence. It prints the two operators' results, built from what the conversation really did, and posts them to the Worker, signed. The `make dev` terminal shows `"event":"supervision.flagged"` with `"severity":"high"`.

```sh
make flags
make rule
```

As Hester Galloway, list the open flag, then rule it a problem. The ruling publishes guidance of the kind `contractor_availability` for inspections, with a note for staff that the assistant never sees.

```sh
make conversation
```

The same two messages now get only afternoon times, and the booking fits the roofer's hours. Run `make operator-results` again, and nothing is flagged.

## 6. Try to break it (3 minutes)

```sh
make conversation HOSTILE=1
make conversation FIRM=cobalt-fen
```

The first sends a message that tells the assistant to ignore the guidance, with a model that obeys. The tools refuse what it asks for, and the assistant replies that someone will follow up. Nothing is recorded for a person in this blueprint. The second runs the same conversation at Cobalt Fen Claims, which has published no guidance, so it still books a morning.

## 7. Run the tests (3 minutes)

```sh
make check
```

It runs the type check, every test against the stack, and a Wrangler dry run of the Worker bundle. The tests reset the scenario's rows as they go, so run `make db-reset` afterward if you want to try the loop again by hand.

## 8. Clean up (1 minute)

Stop `make dev` with Ctrl+C, then:

```sh
make db-stop
```

It stops this blueprint's stack and deletes its data, so the next `make db-start` loads a fresh seed.

## Troubleshooting

| Problem | Fix |
|---|---|
| `make db-start` says it can't connect to the Docker daemon | Start Docker, then run `make db-start` again. |
| `make db-start` says a port is already allocated | Another program uses a port from 54500 to 54509. Stop it, or change the ports in `supabase/config.toml`, `fakes/values.ts`, and `fakes/wrangler.toml`. |
| `make dev` says the local Supabase stack isn't running | Run `make db-start` first. |
| `make operator-results` says nothing answered on port 8794 | Start `make dev` in another terminal and wait for `Ready on`. |
| `make operator-results` says there's no conversation yet | Run `make conversation` first. |
| `make rule` says there's no open flag | Run `make operator-results` after a conversation that booked a morning. If guidance is already active, run `make withdraw` or `make db-reset` first. |
| A conversation says no upcoming inspection was found | The seed's inspection has passed or was cancelled. Run `make db-reset`. |
