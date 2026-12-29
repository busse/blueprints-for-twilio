# Workshop guide

This guide takes you from a fresh copy of this directory to a reminder call that moves a visit, in about 30 minutes. You don't need a Twilio account. A fake Twilio runs inside the Worker, and the data comes from a local Supabase stack. For the architecture and the full list of targets, see the [README](../README.md).

This project is independent and is not affiliated with or endorsed by Twilio.

## What you'll build

You'll start this blueprint's own Supabase stack, run the Worker on your machine, fire its cron, and answer Becky Turner's reminder call as Twilio would. Then you'll see what happens when someone else answers, when she says stop, and when a machine answers.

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

This starts a Supabase stack named `outbound-reminders` on ports 54480 to 54489, runs the migration, and loads `supabase/seed.sql`. It prints the stack's local address and keys when it's ready. Those keys are Supabase's fixed local defaults, never real credentials. Other local stacks keep running.

On a Mac with Apple silicon and no Docker, run this in its place:

```sh
make db-start-direct
```

It starts Postgres, PostgREST, and Supabase Auth as ordinary programs, on the same address, with the same migration and seed. Every later step is the same.

## 4. Start the Worker (2 minutes)

```sh
make dev
```

Wrangler starts the fake-backed Worker on port 8792 and prints `Ready on http://localhost:8792`. Leave it running.

## 5. Take the reminder call (5 minutes)

In a second terminal, in the same directory:

```sh
make conversation
```

It starts the data again from the seed, moves the fictional business to a time zone where it's daytime now, fires the Worker's cron, and plays Becky's call:

1. The job calls Becky and Tara, who agreed to calls, and skips the other two.
2. The assistant asks for Becky by name, and says nothing about the visit.
3. She says yes, and the assistant names the visit and asks if the time still works.
4. She asks to move it, and the assistant offers three open times with the same engineer.
5. She picks the second, and the visit moves. The last line shows what the database recorded.

Then try the others:

```sh
make conversation SCENARIO=someone-else
make conversation SCENARIO=stop
make conversation SCENARIO=voicemail
make conversation SCENARIO=confirm
```

## 6. Run the tests (3 minutes)

```sh
make check
```

It runs the type check and every test against the stack: the unit tests, the claim test against real Postgres, and the call test in the Workers runtime. The call test builds its own copy of the Worker, so `make dev` can keep running. The tests reseed the data, so run `make conversation` again afterward if you want to keep playing.

## 7. Clean up (2 minutes)

Stop `make dev` with Ctrl+C, then:

```sh
make db-stop
```

It stops this blueprint's stack and deletes its data.

## Troubleshooting

| Problem | Fix |
|---|---|
| `make db-start` says it can't connect to the Docker daemon | Start Docker, then run `make db-start` again. On a Mac with Apple silicon, you can run `make db-start-direct` in its place. |
| `make db-start` says a port is already allocated | Another program uses a port from 54480 to 54489. Stop it, or change the ports in `supabase/config.toml`, `fakes/values.ts`, `scripts/local.ts`, `scripts/direct-database.ts`, and `test/call.test.ts`. |
| `make dev` says the local Supabase stack isn't running | Run `make db-start` first, or `make db-start-direct` without Docker. |
| `make db-start-direct` says the database did not start | Read the logs in `.direct-database/logs/`, then run it again. |
| `make conversation` says nothing answered on port 8792 | Start `make dev` in another terminal and wait for `Ready on`. |
| `make conversation` says no call was placed to Becky Turner | Restart `make dev` so it picks up the stack's key, then try again. |
| The tests say the stack isn't running | Run `make db-start`, or `make db-start-direct` without Docker, then `make check`. |
