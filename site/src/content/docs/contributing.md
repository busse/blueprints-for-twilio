---
title: Contributing
description: How to report a problem or propose a change to Blueprints for Twilio and the working demo.
---

Changes to Blueprints for Twilio are welcome. The source is on GitHub at [busse/blueprints-for-twilio](https://github.com/busse/blueprints-for-twilio), open under the MIT license, and contributions are accepted under the same license ([license](/license/)). This page explains how to report a problem, how to propose a change, and what every change has to follow.

## Report a problem

Open an issue in the repository's [issue tracker](https://github.com/busse/blueprints-for-twilio/issues) and include:

- The steps that reproduce the problem
- The version of the blueprint, or the commit you tested
- What you expected and what happened
- Your operating system and Node.js version

Report security problems privately, and leave them out of public issues. Use the repository's private vulnerability reporting, the "Report a vulnerability" button on its Security tab.

## Propose a change

1. Fork the repository and create a branch from `main`.
2. Keep the change focused on one problem.
3. Run `npm run typecheck`, `npm test`, and `npm run check:prose`, and fix anything they report.
4. Use synthetic data only, and never commit `.env` or `.dev.vars`.
5. Open a pull request that says what changed and why.

CI runs the type check, the unit tests, the stack suites, a Worker bundle check, the blueprint template's own targets, each blueprint's own targets, and this site's build. A pull request needs a green run before review.

A change to a blueprint's code also gets a new version. [CONTRIBUTING.md](https://github.com/busse/blueprints-for-twilio/blob/main/CONTRIBUTING.md) says which number to raise and how a version is released.

## Rules every change follows

- Every company, person, claim, and phone number is fictional. Email domains end in `.example`, and phone numbers come from the 555-0100 to 555-0199 range.
- No real credential goes in code, tests, or docs.
- Code is TypeScript in strict mode, with functions, named exports, and full words in names.
- Prose is plain and specific. `npm run check:prose` reports wording to look at again.
- Commit messages follow conventional commits, in the imperative mood.

## Propose a new blueprint

Start from `blueprints/template/`. Copy it into a new repository and replace every part marked "Fill in". The template's `make setup`, `make test`, and `make check` work as shipped. Before a blueprint is marked done, a reviewer applies the blueprint review checklist in `docs/blueprint-checklist.md`.

## Change this site

The site's source is in `site/` in the repository. Its pages are Markdown files in `site/src/content/docs/`. Every page states only what the repository's own docs state, and labels anything that isn't built. Run `npm run build` and `npm run check` in `site/` before you open a pull request.

## Code of conduct

Blueprints for Twilio follows the Contributor Covenant Code of Conduct, version 2.1. It's in [CODE_OF_CONDUCT.md](https://github.com/busse/blueprints-for-twilio/blob/main/CODE_OF_CONDUCT.md) at the root of the repository, and the repository's [issue tracker](https://github.com/busse/blueprints-for-twilio/issues) is where you report a problem with someone's conduct.
