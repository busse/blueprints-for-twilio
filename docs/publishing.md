# Publishing the blueprints

This page explains how this repository, the documentation site, and the generated blueprint repositories relate, and how to switch on the push to the generated repositories.

The first release is this repository, the documentation site, and four generated repositories. `outbound-reminders` and `supervision-loop` follow when they've been tried on a real Twilio account. Until then they're in this repository only, with `publish` set to `false` in `scripts/split/targets.json`. The split that fills the generated repositories is off until someone switches it on. The hosted Visitline demo is planned and isn't running, and [deploying.md](deploying.md) describes its deploy workflow, which has never run.

## How the pieces relate

This repository, `busse/blueprints-for-twilio`, is the single source of truth. It holds Visitline, the working demo, the six blueprints in `blueprints/`, the blueprint template in `blueprints/template/`, and the documentation site in `site/`.

| Published thing | Where it comes from | How it gets there |
|---|---|---|
| This repository | Itself | Pull requests to `main` |
| The documentation site, https://blueprints.chrisbusse.com | `site/` | `.github/workflows/pages.yml` builds it and deploys it with GitHub Pages on each push to `main`, in `busse/blueprints-for-twilio` only |
| `busse/blueprint-<folder>`, one for each published blueprint | `blueprints/<folder>/` | `.github/workflows/split.yml` generates each tree and pushes it, once switched on |

Each generated repository is a copy. Don't commit to it directly, since the next push from this repository overwrites any change made there. Each blueprint README says so near its top, and names this repository as the place for issues and pull requests. The template stays here only, since it's a starting point for new blueprints and has no scenario of its own.

`scripts/split/targets.json` maps each folder to its repository. Add a row there when a new blueprint folder is ready to publish. The tests in `test/split.test.ts` fail when a folder in `blueprints/` has no row.

## What a generated repository holds

`scripts/split/split.ts` writes one tree for each row in the mapping:

1. It copies the folder's tracked files to the tree's root, so nothing ignored by Git, such as `node_modules/` or `.env`, is copied.
2. It copies this repository's `LICENSE`, which every blueprint already carries unchanged.
3. It replaces `.github/workflows/ci.yml` with a generated workflow that runs the blueprint's own `make setup`, `make test`, and `make check`. A blueprint whose Makefile defines `db-start` also gets the Supabase CLI, `make db-start` before its tests, and `make db-stop` at the end.
4. It rewrites every Markdown link that leaves the folder by relative path, such as `../agent-connect-on-workers/`, to an absolute `/tree/main/` or `/blob/main/` link into this repository.
5. It checks every Markdown link in the tree with no network request. A relative link must name a file or directory inside the tree, a fragment must name a heading, and a link into this repository must name a path that exists here.

The script stops with an error when a blueprint README doesn't carry its source notice.

## Prove each blueprint stands alone

The dry run writes the six trees to a folder of your choosing and runs each one's own targets from there. It pushes nothing and needs no account.

```sh
npx tsx scripts/split/split.ts --out <folder> --dry-run
```

Choose a folder outside this repository, with no `node_modules/` or `package.json` in any folder above it, so a tree can't borrow packages it doesn't install. The script refuses any other folder. For each tree it runs `make setup`, then `make test` and `make check`. For the four blueprints with a database, it runs `make db-start` first and `make db-stop` at the end, so it needs Docker and the Supabase CLI, and each stack uses the ports its Makefile names. Add `--database-lock <folder>` to hold a lock directory while a stack runs, when other work on the machine shares those resources. Add `--only <folder>` to run one blueprint. Each blueprint's output goes to `<folder>/<blueprint>.log`.

To write and check the trees without running them, leave out `--dry-run`.

## Switch the split on

The workflow does nothing until it's switched on. Its jobs run only in `busse/blueprints-for-twilio` and only when the repository variable `SPLIT_ENABLED` is `true`.

1. Create each repository the mapping publishes, empty, with `main` as its default branch. Give it the `description` from its row and the `topics` at the top of the file, so its Twilio subject shows in lists and search results. The names leave Twilio out, because its [trademark usage guidelines](https://www.twilio.com/en-us/legal/trademark) ask for permission before its name is used in the name of software built on its open source.
2. Create a fine-grained personal access token with read and write access to Contents on those repositories only.
3. Save the token as the repository secret `SPLIT_PUSH_TOKEN` in `busse/blueprints-for-twilio`.
4. Set the repository variable `SPLIT_ENABLED` to `true`.
5. Run the workflow by hand from the Actions tab (select **split**, then **Run workflow**) to publish the current state of every blueprint.

After that, each push to `main` that changes `blueprints/` pushes one commit to each generated repository whose folder changed. The commit message names the source range and lists the source commits that touched the folder. A run by hand covers the current commit only. A repository already up to date gets no commit.

To publish a blueprint that was held back, create its repository the same way, add it to the token, set its `publish` to `true`, remove the "upcoming release" paragraph from its README and its page on the site, and run the workflow by hand.

To switch it off, set `SPLIT_ENABLED` to anything other than `true`. The generated repositories keep what they have.
