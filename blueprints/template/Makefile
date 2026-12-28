# The single entrypoint for this blueprint. Run `make help` to list every
# target. The README, CI, the workshop guide, and the review checklist rely
# on these targets, so keep their names.
#
# A line that starts with "##@" names a group in `make help`. A target with
# "## description" after its name is listed under the group above it.
#
# Targets that need a Twilio account refuse to run when CI is set. The
# scripts behind them read .env themselves, so this file never loads it.

.DEFAULT_GOAL := help

# The port the blueprint's server listens on for make run-local.
PORT ?= 3000

TSX := ./node_modules/.bin/tsx

# Pass DRY_RUN=1 to print the plan and send no request. Pass YES=1 to skip
# the confirmation prompt in destroy-twilio. Pass DOMAIN=<host> to
# setup-twilio with the public host name for the webhook URLs. Twilio
# rejects webhook URLs that are not public HTTPS addresses, so setup needs
# one. Setup saves it to .env, so later runs can leave DOMAIN out.
DRY_RUN_FLAG := $(if $(filter 1 true yes,$(DRY_RUN)),--dry-run,)
YES_FLAG := $(if $(filter 1 true yes,$(YES)),--yes,)
DOMAIN_FLAG := $(if $(DOMAIN),--domain "$(DOMAIN)",)
# Pass SKIP_SIGNING_KEY=1 to setup-twilio on an account without webhook
# signing keys. Twilio then signs webhooks with the auth token.
SKIP_SIGNING_KEY_FLAG := $(if $(filter 1 true yes,$(SKIP_SIGNING_KEY)),--skip-signing-key,)

REFUSE_IN_CI = if [ -n "$$CI" ] && [ "$$CI" != "false" ]; then echo "Error: make $@ needs a Twilio account and does not run in CI. Run it on your own machine."; exit 1; fi
REQUIRE_DEPENDENCIES = if [ ! -x $(TSX) ]; then echo "Error: dependencies are not installed. Run make setup-environment first."; exit 1; fi

.PHONY: help setup setup-environment setup-twilio status run-local deploy test check destroy destroy-twilio

##@ Setup (run once, in this order)

setup: ## Run setup-environment, then setup-twilio (with DOMAIN, if given) when section 1 of .env is filled in
	@$(MAKE) --no-print-directory setup-environment
	@$(TSX) scripts/setup-twilio.ts --skip-when-unconfigured $(DOMAIN_FLAG) $(DRY_RUN_FLAG) $(SKIP_SIGNING_KEY_FLAG)

setup-environment: ## Check Node.js and npm, install dependencies, and create .env from .env.example
	@command -v node >/dev/null 2>&1 || { echo "Error: Node.js is not installed. Install Node.js 24 or later from https://nodejs.org."; exit 1; }
	@command -v npm >/dev/null 2>&1 || { echo "Error: npm is not installed. It comes with Node.js 24 or later."; exit 1; }
	@node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' || { echo "Error: Node.js 24 or later is required. This machine has $$(node --version)."; exit 1; }
	npm ci
	@if [ ! -f .env ]; then cp .env.example .env && chmod 600 .env && echo "Created .env from .env.example. Fill in section 1 before make setup-twilio."; fi
	@command -v ngrok >/dev/null 2>&1 || echo "Note: ngrok is not installed. make run-local needs it. Get it from https://ngrok.com/download."

setup-twilio: ## Create the Twilio resources and the webhook signing key through the API and save their ids to .env. Needs DOMAIN=<public host> the first time
	@$(REFUSE_IN_CI)
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/setup-twilio.ts $(DOMAIN_FLAG) $(DRY_RUN_FLAG) $(SKIP_SIGNING_KEY_FLAG)

status: ## Show which .env values are set, without changing anything or sending a request
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/status.ts

##@ Run

# Fill in: add a "start" script to package.json that runs the blueprint's
# server on $PORT. run-local checks for it before it starts the tunnel.
run-local: ## Run the blueprint on this machine behind an ngrok tunnel and point the webhooks at it
	@$(REFUSE_IN_CI)
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/status.ts --require-resources
	@command -v ngrok >/dev/null 2>&1 || { echo "Error: ngrok is not installed. Get it from https://ngrok.com/download, then run make run-local again."; exit 1; }
	@node -e 'process.exit(require("./package.json").scripts?.start ? 0 : 1)' || { echo "Error: package.json has no start script. Add one that runs the blueprint's server on PORT."; exit 1; }
	@bash -c ' \
		ngrok http $(PORT) --log=stdout >/dev/null 2>&1 & TUNNEL_PROCESS=$$!; \
		trap "kill $$TUNNEL_PROCESS 2>/dev/null" EXIT INT TERM; \
		DOMAIN=$$($(TSX) scripts/tunnel-domain.ts) || exit 1; \
		$(TSX) scripts/setup-twilio.ts --update-webhooks "$$DOMAIN" || exit 1; \
		echo "Serving https://$$DOMAIN. Press Ctrl+C to stop the server and the tunnel."; \
		PORT=$(PORT) npm start'

# Fill in: replace this placeholder with the steps that deploy the blueprint
# to its platform, then run scripts/setup-twilio.ts --update-webhooks with the
# deployed host name. A pattern blueprint can delete this target.
deploy: ## Placeholder for the platform deploy. Fill in the steps for this blueprint
	@$(REFUSE_IN_CI)
	@echo "Error: make deploy is a placeholder. Add the platform deploy steps to the Makefile."; exit 1

##@ Test

test: ## Run the unit tests and the claim test
	npm test

check: ## Run everything CI runs: the type check, then the tests
	npm run typecheck
	npm test

##@ Destroy

# Fill in: when deploy creates platform resources, add a destroy-platform
# target and run it here after destroy-twilio.
destroy: ## Remove everything setup created. In the template that is the Twilio resources
	@$(MAKE) --no-print-directory destroy-twilio

destroy-twilio: ## Delete the Twilio resources whose ids are in .env, after a confirmation prompt
	@$(REFUSE_IN_CI)
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/destroy-twilio.ts $(DRY_RUN_FLAG) $(YES_FLAG)

##@ Help

help: ## List every target with a one-line description, in workflow order
	@awk 'BEGIN { FS = ":.*## " } \
		/^##@ / { printf "\n%s\n", substr($$0, 5) } \
		/^[a-zA-Z0-9_-]+:.*## / { printf "  %-20s %s\n", $$1, $$2 }' $(firstword $(MAKEFILE_LIST))
	@printf "\nWorkflow\n"
	@printf "  1. make setup-environment, then fill in section 1 of .env\n"
	@printf "  2. Accept the AI/ML Features Addendum in the Twilio Console, and find your ngrok host name\n"
	@printf "  3. make setup-twilio DOMAIN=<public host> (add DRY_RUN=1 to see the plan first)\n"
	@printf "  4. make status, then make run-local\n"
	@printf "  5. make destroy when you are done\n\n"
