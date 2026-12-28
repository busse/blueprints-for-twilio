# Contributing

Thanks for helping improve this blueprint. This page explains how to report a bug and how to propose a change.

This project is independent and is not affiliated with or endorsed by Twilio.

## Report a bug or request a change

<!-- Fill in: link the repository's issue tracker. -->

Open an issue and include:

- The steps that reproduce the problem
- The commit you tested
- What you expected and what happened
- Your operating system and Node.js version

Report security problems privately, as [SECURITY.md](SECURITY.md) describes, and leave them out of public issues.

## Propose a change

1. Fork the repository and create a branch from `main`.
2. Keep the change focused on one problem.
3. Run `make check` and fix anything it reports.
4. Use synthetic data only, and never commit `.env`.
5. Open a pull request that says what changed and why.

CI runs the type check and every test on each pull request. A pull request needs a green run before review.

## Code of conduct

<!-- Fill in: link the code of conduct this project adopts, and name who enforces it. -->

The template follows the [Contributor Covenant Code of Conduct, version 2.1](https://github.com/busse/blueprints-for-twilio/blob/main/CODE_OF_CONDUCT.md), kept in the root of the Blueprints for Twilio repository. Report a problem with someone's conduct in the repository's issue tracker.

## License

<!-- Fill in: keep the MIT license, or name the license you chose. -->

The project is released under the MIT license, in `LICENSE`. Contributions are accepted under the same license.
