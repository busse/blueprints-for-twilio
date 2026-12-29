# Security

This page says how to report a security problem in this blueprint, what the blueprint protects today, and what a production deployment must add.

This project is independent and is not affiliated with or endorsed by Twilio.

## Report a problem

Don't open a public issue for a security problem. Use the repository's private vulnerability reporting (the "Report a vulnerability" button on the Security tab), with the steps to reproduce it and the commit you tested. We'll reply as soon as we can.

## What the blueprint protects

| Risk | What the blueprint does | Status |
|---|---|---|
| A message answered for the wrong firm | The firm comes only from the called number in the signed event, looked up in the Worker's own configuration. Anything that doesn't resolve to exactly one firm is refused, and a table with a shared number or configuration routes nothing. | In place |
| One firm reading another's rows | The Worker signs in as the firm's agent account, and Postgres row-level security returns only that firm's rows. Every table denies by default. | In place |
| One firm reading another's Twilio Conversation Memory | Each firm has its own Twilio Agent Connect instance, built from its own Twilio Conversation Orchestrator configuration, which names its own store. | In place, tested against a fake |
| A model talked into another firm's data | Tools are bound to the firm and the sender before the model runs, and the model's arguments are never read. | In place |
| A model that claims a change it didn't make | Code adds a line to every reply the model writes, saying that nothing was booked or changed. It can't remove the claim, or catch a wrong fact. | Partial |
| A direct write through the API | No API role holds a write grant on any table. | In place |
| A row that points across firms | Composite foreign keys on `(id, firm_id)` refuse it, whoever writes it. | In place |
| Forged webhooks | `src/signature.ts` checks every request with the shared signing key, or the auth token if you set one, in constant time, before the body is parsed. | In place |
| A replayed text message | The Worker skips an event id it already answered, in the same isolate only. | Partial |
| Credentials or message text in logs | Log lines hold the firm's slug, outcomes, and error kinds only. | In place |

## What a production deployment must add

- Create each firm's agent account with a generated password, keep it in Worker secrets, and rotate it. The seed's passwords are for the local stack only.
- Record processed events in the database, claimed before the turn runs, so a retry on another isolate isn't answered twice.
- Provision firms through a reviewed process, since one wrong number in the configuration stops every firm.
- Limit the request rate per firm, so one busy firm can't starve the others.
- Review what Twilio Conversation Memory and Twilio Conversation Orchestrator keep about each firm's clients, and set a retention policy per firm.
- Test a real model's prompt with hostile input before you use it.

## Data the blueprint handles

| Data | Where it lives | Retention |
|---|---|---|
| Firms, agent memberships, clients, and appointments | Supabase Postgres | Until you delete them. `make db-stop` deletes the local stack's data. |
| Each firm's agent session | The Worker isolate's memory | Until a minute before the access token expires |
| Answered event ids | The Worker isolate's memory, at most 1,000 | Until the isolate restarts |
| Conversation history and client memory | Each firm's Twilio Conversation Orchestrator configuration and Conversation Memory store | Set by the Twilio account |
