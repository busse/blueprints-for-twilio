# Contributing

Thanks for helping improve this blueprint. This page explains how to report a bug and how to propose a change.

This project is independent and is not affiliated with or endorsed by Twilio.

## Report a bug or request a change

This blueprint's source is in [Blueprints for Twilio](https://github.com/busse/blueprints-for-twilio), and standalone copies are generated from it. Open an issue in [its issue tracker](https://github.com/busse/blueprints-for-twilio/issues) and include:

- The steps that reproduce the problem
- The commit you tested
- What you expected and what happened
- Your operating system and your Node.js, Docker, and Supabase CLI versions

Report security problems privately, as [SECURITY.md](SECURITY.md) describes, and leave them out of public issues.

## Propose a change

1. Fork [busse/blueprints-for-twilio](https://github.com/busse/blueprints-for-twilio) and create a branch from `main`.
2. Keep the change focused on one problem.
3. In `blueprints/human-approval-over-a2h`, run `make db-start` (or `make db-start-direct` on a Mac with Apple silicon without Docker), then `make check`, and fix anything it reports.
4. Use synthetic data only, and never commit `.env`.
5. Open a pull request that says what changed and why.

CI starts the blueprint's Supabase stack and runs the type check and every test on each pull request. A change that touches `src/` or `supabase/` should keep `test/claim.test.ts` and `test/database.test.ts` passing. A change to the challenge or the attestation format changes both the SQL and `src/webauthn.ts`, and the tests check that they agree.

## Code of conduct

This project follows the [Contributor Covenant Code of Conduct, version 2.1](https://github.com/busse/blueprints-for-twilio/blob/main/CODE_OF_CONDUCT.md), kept in the root of the Blueprints for Twilio repository. Report a problem with someone's conduct in that repository's issue tracker.

## License

The project is released under the MIT license, in `LICENSE`. Contributions are accepted under the same license.
