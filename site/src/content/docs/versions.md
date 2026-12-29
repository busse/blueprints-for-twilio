---
title: Versions and updates
description: What a blueprint's version number means, how to record the one you copied, and how to compare it with a newer one before you update your own project.
---

Each blueprint has its own version. You copy a blueprint into your own project and change it, so nothing updates your copy by itself. This page says how to know which version you have, and how to bring in what you want from a newer one.

## What the numbers mean

| Change | Example | What it asks of you |
|---|---|---|
| A fix | 0.1.0 to 0.1.1 | Nothing in your own project. Something now works as it should, or the sample data changed. |
| An addition or a breaking change | 0.1.0 to 0.2.0 | Read the changelog. It says what's new and what you have to change. |
| Version 1.0.0 | 0.9.0 to 1.0.0 | From here on, a breaking change raises the first number. |

A blueprint reaches 1.0.0 when it has run by itself on a real Twilio account and is ready to be kept stable. None is there yet.

A change to the documents alone doesn't get a new version. Visitline, the working demo, isn't versioned.

## Where to find a version

| Where | What to look at |
|---|---|
| In your copy | `version` in `package.json`, and the top of `CHANGELOG.md` |
| On GitHub | A tag that names the blueprint, such as `outbound-reminders-v0.2.0`, and [a release](https://github.com/busse/blueprints-for-twilio/releases) with the same notes as the changelog |

If you copied a blueprint before December 29, 2026, your copy says 0.1.0 even if it holds later changes. Compare your files with the `v0.1.0` tag first. If they already hold some of the changes, your copy is from between the two versions.

## When you copy a blueprint

Write down the blueprint and its version where your team will see it, such as your project's README. If you copy only some of its files, name them too:

```text
The files in src/reminders/ came from outbound-reminders 0.2.0 in
https://github.com/busse/blueprints-for-twilio
```

## Update your copy

1. Read the blueprint's changelog from your version up. Each version starts with what to do.
2. Compare the two versions. In a clone of the repository, run:

   ```bash
   git fetch --tags
   git diff outbound-reminders-v0.1.0 outbound-reminders-v0.2.0 -- blueprints/outbound-reminders
   ```

3. Bring over the changes you want, with their tests, and keep your own. If your copy keeps the same folders, you can save the diff to a file and try it with `git apply --check` before you apply it.
4. Add any new migration as a new file. Don't edit one that has already run on your database.
5. Run your tests, and try it with made-up data before it reaches a customer.

## Update with your AI tool

Open your own project in your tool and paste this. Change the first line to name your blueprint and version.

```text wrap
My project uses outbound-reminders 0.1.0 from https://github.com/busse/blueprints-for-twilio. Read https://blueprints.chrisbusse.com/versions.md and that blueprint's CHANGELOG.md. Compare my version's tag with the newest one, and compare both with my own files, because I've changed them. Tell me what's new, what I'd have to do, and which of my changes conflict. Then show me a plan with the tests you'd bring over. Don't change any files, run a migration, or deploy until I agree.
```

## How a version is released

[CONTRIBUTING.md](https://github.com/busse/blueprints-for-twilio/blob/main/CONTRIBUTING.md) has the steps for anyone who changes a blueprint, and for their coding tools.
