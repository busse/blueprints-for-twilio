# Security

This page says how to report a security problem in this blueprint, what the blueprint protects today, and what a production deployment must add.

## Report a problem

<!-- Fill in: name the private channel for security reports, such as a security advisory on the repository or an email address, and say how soon reporters can expect a reply. -->

Don't open a public issue for a security problem. Report it through the private channel named here, with the steps to reproduce it and the commit you tested.

## What the blueprint protects

<!-- Fill in: add a row for each protection the blueprint's server adds, and keep the status column true. -->

| Risk | What the blueprint does | Status |
|---|---|---|
| Credentials committed to Git | `.env` is in `.gitignore`, and `.env.example` holds empty values only. | In place |
| Credentials printed to a terminal or a CI log | The scripts mask the auth token, the API secret, and anything that looks like a key or token in every line they print. A unit test checks the output. | In place |
| Credentials sent to the wrong host | The scripts send credentials only to `twilio.com` hosts, including the status URLs that setup polls. | In place |
| A pipeline that changes a Twilio account | Every target that needs a Twilio account refuses to run when `CI` is set. | In place |
| Forged webhook requests | Setup creates a webhook signing key. The server must check the `X-Twilio-Signature` header on every webhook, with the signing key when the request carries `X-Twilio-Webhooks-Signature-Settings` and with the auth token otherwise. On a real call on December 10, 2026, Twilio signed the Twilio Conversation Relay WebSocket upgrade with the auth token and not the signing key, so without the auth token the server must bind the socket to its call another way ([docs/architecture.md](docs/architecture.md)). | Fill in |
| Real customer data in the repo | All names, numbers, and records are synthetic. | In place |
| Usage telemetry from the SDK | `.env.example` sets `TAC_ANALYTICS_DISABLED=true`. | In place |

## What a production deployment must add

<!-- Fill in: add the platform's own requirements, such as its secrets manager and its network controls. -->

- Store the Twilio credentials in the platform's secrets manager, and rotate the auth token and the API key.
- Validate the Twilio request signature on every webhook, and reject requests that fail.
- Limit the request rate on every public endpoint.
- Keep conversation content out of application logs, and set a retention period for the logs you keep.
- Review what Twilio Conversation Memory and Twilio Conversation Intelligence store about each caller, and set a retention policy.
- Guard the agent's prompt against injection, and test it with hostile input.
- Run dependency and static analysis scans in CI, and fix what they find.

## Data the blueprint handles

<!-- Fill in: list every place the blueprint stores data, what it holds, and how long it stays there. -->

| Data | Where it lives | Retention |
|---|---|---|
| Twilio credentials and resource ids | `.env` on the developer's machine | Until `make destroy` clears the ids |
| Conversation history and caller profile | Twilio Conversation Memory | Until the memory store is deleted |
| Conversation analysis | Twilio Conversation Intelligence | Set by the Twilio account |
