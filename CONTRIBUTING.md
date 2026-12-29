# Contributing

This page says how a change is made, checked, and released. It's for people and for their coding tools.

This project is independent and is not affiliated with or endorsed by Twilio.

## Report a problem

Open an issue in the [issue tracker](https://github.com/busse/blueprints-for-twilio/issues). Say how to reproduce the problem, what you expected, what happened, and which version of the blueprint you have. Report a security problem privately, as [SECURITY.md](SECURITY.md) says.

## Make a change

1. Start with an issue that says what's wrong and what "done" means.
2. Create a branch from `main`, and keep it to one problem.
3. Run `npm run typecheck`, `npm test`, and `npm run check:prose`. For a blueprint, also run `make check` in its directory.
4. If you changed a blueprint's code, give it a new version, as the next section says.
5. Open a pull request that says what changed and why, and names the issue.

Every check has to pass before a maintainer merges. If a change alters what a caller or a developer meets, someone who didn't build it tries it first, with made-up data. That can be a person or a coding tool, and the pull request says which.

A merge to `main` publishes the documentation site.

## Give a blueprint a new version

Each blueprint has its own version. [Versions and updates](https://blueprints.chrisbusse.com/versions/) says what the numbers mean to someone who copied it.

| What you changed | Before 1.0 | From 1.0 on |
|---|---|---|
| Something now works as it should, or the sample data changed, and nobody has to change their own project | 0.1.0 to 0.1.1 | 1.0.0 to 1.0.1 |
| You added something | 0.1.0 to 0.2.0 | 1.0.0 to 1.1.0 |
| Someone has to act: a new required setting, a migration, or a changed name or type in the code | 0.1.0 to 0.2.0 | 1.0.0 to 2.0.0 |
| Only documents | No new version | No new version |

When two rows fit, use the higher number. A fix that changes what a caller hears or how an answer is read is more than a fix: use the row for an addition.

In the same pull request:

1. In the blueprint's directory, run `npm version 0.2.0 --no-git-tag-version`, with your version. It changes `package.json` and `package-lock.json`.
2. Add the version to the top of the blueprint's `CHANGELOG.md`, with the date. Start with **What to do**, even when the answer is nothing.
3. Put the version in the blueprint's `README.md` and in the table in the root [README.md](README.md).
4. Add a line to the root [CHANGELOG.md](CHANGELOG.md).

`test/blueprint-versions.test.ts` checks steps 1 to 3. It can't check step 4, or whether you chose the right number.

Write **What to do** for someone who has an older copy with their own data in it. Compare the code with the last tag, and name every new setting, migration, and changed export. Never change a migration that has been released. Add a new one.

## Release a version

A maintainer does this after the merge, once the checks on `main` pass:

1. Tag the merge commit with the blueprint's directory and version, such as `outbound-reminders-v0.2.0`.
2. Publish a GitHub release for the tag, with that version's section of the changelog as its notes.

Never move or reuse a tag. If a release is wrong, fix it in a new version.

A coding tool can prepare all of this. It asks a maintainer before it merges, pushes a tag, or publishes a release.

## Rules every change follows

The [contributing page](https://blueprints.chrisbusse.com/contributing/) lists them, and [AGENTS.md](AGENTS.md) has them for coding tools. Everyone follows the [code of conduct](CODE_OF_CONDUCT.md).
