# Blueprint review checklist

A reviewer applies this checklist before a blueprint is marked done. A blueprint is a small reference project with one repo, one scenario, and one write-up that uses Twilio Agent Connect. New blueprints start from `blueprints/template/`.

Each item says what to look at and what passes. Work through every group. A blueprint is done when every item passes, or when the review notes why an item doesn't apply.

## Standard

- [ ] Read the README's "Scenario" section and the write-up. It passes when both describe the same single scenario and the repo has one write-up.
- [ ] Fork the repo to a clean machine and follow `docs/workshop-guide.md` with a timer running. It passes when the guide's time estimates add up to under 60 minutes, and you have a working conversation within that time using only the steps the guide gives.
- [ ] Read everything in `src/` in one sitting. It passes when you finish without opening other files and can say what each file does.
- [ ] Read the README's "Blueprint type" and "What it runs on" sections. It passes when a platform blueprint names its platform, or a pattern blueprint says it runs on any platform blueprint or links the blueprint it extends.
- [ ] Check every name in the code, test data, and write-up. It passes when the company is fictional and every person, number, and record is synthetic (the privacy and data group has the details).
- [ ] Read each heading under "Design decisions" in the write-up. It passes when each heading states one decision plainly, and its section names the alternative, says why it wasn't chosen, and gives the tradeoff.
- [ ] Compare the README's "Claim" section with `test/claim.test.ts`, then break the behavior the claim describes and run `make test`. It passes when the test checks that claim, fails on the broken code, and is green in the latest CI run on the main branch.

## Writing mechanics

- [ ] Run `npm run check:prose -- $(find <path> -name '*.md' -not -path '*/node_modules/*')` from a checkout of this repo, with `<path>` as the blueprint's directory, so every Markdown file is checked. It passes when there are zero matches, or the review gives a reason for each one.
- [ ] Read every title and heading. It passes when each is in sentence case and is a plain statement, with no colon titles and no questions.
- [ ] Search the running text for em dashes, semicolons, and middle-dot chains. It passes when there are none.
- [ ] Search for contrast slogans, such as "not X, but Y". `npm run check:prose` lists them. It passes when there are none, or the one that remains corrects a real misunderstanding.
- [ ] Look for hype and filler words, such as those in `site/test/forbidden-strings.test.ts`. It passes when there are none, and no task is called easy or simple.
- [ ] Read every bullet list. It passes when each list has seven items or fewer, and every item starts with the same part of speech and ends with the same punctuation.

## Writing voice and accuracy

- [ ] Read the README and write-up as a Twilio developer writer would. It passes when they are plain, specific, and complete enough to follow.
- [ ] Look for punchlines, taglines, and lists of three. It passes when every list has as many items as there are real things to list, and no line exists only for rhythm.
- [ ] Find the first mention of each Twilio product on every page. It passes when it uses the full name ("Twilio Agent Connect") and later mentions use the short form ("Agent Connect").
- [ ] Check each claim against the code and the latest CI run. It passes when every claim is true today and anything unfinished is labeled.
- [ ] Read the write-up aloud. It passes when it sounds like a person explaining something to a colleague.

## Privacy and data

- [ ] Search the web for the blueprint's company name. It passes when no real company uses it in the same line of business and the name differs from the template's placeholder, Example Lantern Works.
- [ ] Check every person, email address, and phone number in the code, test data, and write-up. It passes when names are invented, email domains end in `.example`, and phone numbers use a range set aside for fiction, such as 555-0100 to 555-0199 in the US.
- [ ] Search the full history with `git log -p` for credentials, including Twilio Account SIDs (`AC` followed by 32 hex characters) and API key SIDs (`SK` followed by 32 hex characters). It passes when there are none, and every value in `.env.example` is empty except `TAC_ANALYTICS_DISABLED=true`, which turns off the SDK's usage telemetry.
- [ ] Check fixtures, logs, screenshots, and recordings. It passes when none of them hold real customer data or real call audio.
- [ ] Read the commit history and every file for names of real people or clients and for internal tracking ids. It passes when there are none.
- [ ] Find the non-affiliation notice in the README and the write-up. It passes when both say "This project is independent and is not affiliated with or endorsed by Twilio."

## Setup and teardown

- [ ] Run `make setup-twilio DOMAIN=<public-host> DRY_RUN=1`, then `make setup-twilio DOMAIN=<public-host>` twice against a test Twilio account that has accepted the AI/ML Features Addendum. It passes when the dry run sends no request and shows the webhook URLs, the first run creates each resource and writes its id to `.env`, and the second run creates nothing.
- [ ] Stop `make setup-twilio` partway, then run it again. It passes when the second run creates only the resources that are missing.
- [ ] Run `make destroy` after setup, then check the Twilio Console and `make status`. It passes when every resource setup created is gone and section 2 of `.env` is empty.
- [ ] Read the terminal output of every target you ran. It passes when no auth token, API key, or API secret appears in it.
- [ ] Run `make setup-twilio` with an empty `.env`, again with `CI=true`, and again with `DOMAIN=placeholder.example.com`. It passes when all three stop with a clear message and send no request.

## Repo hygiene

- [ ] Clone the repo into an empty directory and run `make setup`, `make test`, and `make check`. It passes when all three succeed with no steps beyond the README, and `make help` lists every target in the Makefile with a one-line description.
- [ ] Open `.github/workflows/ci.yml`. It passes when the triggers are push and pull request only, there is no schedule and no deploy step, permissions are `contents: read`, and every action is pinned to a commit SHA.
- [ ] Open `tsconfig.json` and `package.json`. It passes when `strict` is `true`, the lockfile is committed, and every dependency is used by `src/`, `test/`, or `scripts/`.
- [ ] Run `grep -rn --exclude-dir=node_modules --exclude-dir=.git "Fill in" .` from the repo root. It passes when nothing is found.
- [ ] List the repo's top-level files. It passes when `SECURITY.md`, `COMPLIANCE.md`, `CONTRIBUTING.md`, `AGENTS.md`, `docs/architecture.md`, and `docs/workshop-guide.md` exist, and `.gitignore` ignores `node_modules/` and `.env` and keeps `.env.example`.
