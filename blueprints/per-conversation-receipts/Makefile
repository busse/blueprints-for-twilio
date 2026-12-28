# The single entrypoint for this blueprint. Run `make help` to list every
# target. The README, CI, and the workshop guide rely on these names.
#
# A line that starts with "##@" names a group in `make help`. A target with
# "## description" after its name is listed under the group above it.
#
# Nothing here needs a Twilio, Cloudflare, or model account. Receipts go to
# a D1 database on this machine (SQLite through Miniflare) in
# .wrangler/state, which `make reset` deletes.

.DEFAULT_GOAL := help

TSX := ./node_modules/.bin/tsx
REQUIRE_DEPENDENCIES = if [ ! -x $(TSX) ]; then echo "Error: dependencies are not installed. Run make setup first."; exit 1; fi

VERSION ?=
VERSION_FLAG := $(if $(VERSION),--version "$(VERSION)",)

.PHONY: help setup chat conversation load-fixtures report usage-report reset test check

##@ Setup (run once)

setup: ## Check Node.js and npm, then install dependencies
	@command -v node >/dev/null 2>&1 || { echo "Error: Node.js is not installed. Install Node.js 24 or later from https://nodejs.org."; exit 1; }
	@node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' || { echo "Error: Node.js 24 or later is required. This machine has $$(node --version)."; exit 1; }
	npm ci

##@ Run (no account needed)

chat: ## Text the piano tuner yourself, then see the conversation's receipt. An empty line ends it
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/chat.ts

conversation: ## Run a scripted conversation that moves the tuning, and print its receipt
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/chat.ts --message "Hi, is my tuning still on?" --message "Could we move it to Friday?" --message "yes"

load-fixtures: ## Write the claim test's five recorded conversations to the local database as receipts
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/load-fixtures.ts

report: ## Print cost per outcome and per saved appointment. VERSION=<date> re-estimates under that price list
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/report.ts $(VERSION_FLAG)

usage-report: ## Compare receipts with fake Twilio usage records for FROM to TO (YYYY-MM-DD). Sends nothing
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/usage-report.ts --from "$(FROM)" --to "$(TO)"

reset: ## Delete the local database and every receipt in it
	rm -rf .wrangler/state/d1

##@ Test

test: ## Run the claim test and the unit tests
	npm test

check: ## Run everything CI runs: the type check, then the tests
	npm run typecheck
	npm test

##@ Help

help: ## List every target with a one-line description, in workflow order
	@awk 'BEGIN { FS = ":.*## " } \
		/^##@ / { printf "\n%s\n", substr($$0, 5) } \
		/^[a-zA-Z0-9_-]+:.*## / { printf "  %-14s %s\n", $$1, $$2 }' $(firstword $(MAKEFILE_LIST))
	@printf "\nWorkflow\n"
	@printf "  1. make setup\n"
	@printf "  2. make conversation, or make chat to type your own\n"
	@printf "  3. make reset, make load-fixtures, then make report and make report VERSION=2026-12-10\n"
	@printf "  4. make usage-report FROM=2026-12-11 TO=2026-12-11\n\n"
