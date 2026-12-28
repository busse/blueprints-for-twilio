# The single entrypoint for this blueprint. Run `make help` to list every
# target. The README, CI, the workshop guide, and the review checklist rely
# on these targets, so keep their names.
#
# A line that starts with "##@" names a group in `make help`. A target with
# "## description" after its name is listed under the group above it.
#
# Targets that need a Twilio or Cloudflare account refuse to run when CI is
# set. The scripts behind them read .env themselves, so this file never
# loads it.

.DEFAULT_GOAL := help

# The port wrangler dev listens on, and the one make tunnel points at.
PORT ?= 8790

TSX := ./node_modules/.bin/tsx
WRANGLER := ./node_modules/.bin/wrangler

# Pass DRY_RUN=1 to print the plan and send no request. Pass YES=1 to skip
# the confirmation prompt in destroy-twilio. Pass DOMAIN=<host> to
# setup-twilio and update-webhooks with the public host name for the webhook
# URLs. Twilio rejects webhook URLs that are not public HTTPS addresses, so
# setup needs one. Setup saves it to .env, so later runs can leave DOMAIN out.
DRY_RUN_FLAG := $(if $(filter 1 true yes,$(DRY_RUN)),--dry-run,)
YES_FLAG := $(if $(filter 1 true yes,$(YES)),--yes,)
DOMAIN_FLAG := $(if $(DOMAIN),--domain "$(DOMAIN)",)
# Pass SKIP_SIGNING_KEY=1 to setup-twilio on an account without webhook
# signing keys. Twilio then signs webhooks with the auth token.
SKIP_SIGNING_KEY_FLAG := $(if $(filter 1 true yes,$(SKIP_SIGNING_KEY)),--skip-signing-key,)

REFUSE_IN_CI = if [ -n "$$CI" ] && [ "$$CI" != "false" ]; then echo "Error: make $@ needs a Twilio or Cloudflare account and does not run in CI. Run it on your own machine."; exit 1; fi
REQUIRE_DEPENDENCIES = if [ ! -x $(TSX) ]; then echo "Error: dependencies are not installed. Run make setup-environment first."; exit 1; fi

.PHONY: help setup setup-environment setup-twilio update-webhooks status dev tunnel run-local deploy test check bundle-check destroy destroy-twilio

##@ Setup (run once, in this order)

setup: ## Run setup-environment, then setup-twilio (with DOMAIN, if given) when section 1 of .env is set
	@$(MAKE) --no-print-directory setup-environment
	@$(TSX) scripts/setup-twilio.ts --skip-when-unconfigured $(DOMAIN_FLAG) $(DRY_RUN_FLAG) $(SKIP_SIGNING_KEY_FLAG)

setup-environment: ## Check Node.js and npm, install dependencies, and create .env from .env.example
	@command -v node >/dev/null 2>&1 || { echo "Error: Node.js is not installed. Install Node.js 24 or later from https://nodejs.org."; exit 1; }
	@command -v npm >/dev/null 2>&1 || { echo "Error: npm is not installed. It comes with Node.js 24 or later."; exit 1; }
	@node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' || { echo "Error: Node.js 24 or later is required. This machine has $$(node --version)."; exit 1; }
	TAC_ANALYTICS_DISABLED=true npm ci
	@if [ ! -f .env ]; then cp .env.example .env && chmod 600 .env && echo "Created .env from .env.example. Set the values in section 1 before make setup-twilio."; fi
	@command -v cloudflared >/dev/null 2>&1 || echo "Note: cloudflared is not installed. make tunnel needs it. Get it from https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/."

setup-twilio: ## Create the Twilio resources and the webhook signing key through the API and save their ids to .env. Needs DOMAIN=<public host> the first time
	@$(REFUSE_IN_CI)
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/setup-twilio.ts $(DOMAIN_FLAG) $(DRY_RUN_FLAG) $(SKIP_SIGNING_KEY_FLAG)

update-webhooks: ## Bind the phone number and point the signing rule and every webhook at DOMAIN (or the host in .env)
	@$(REFUSE_IN_CI)
	@$(REQUIRE_DEPENDENCIES)
	@HOST="$(DOMAIN)"; if [ -z "$$HOST" ] && [ -f .env ]; then HOST=$$(grep -E '^TWILIO_VOICE_PUBLIC_DOMAIN=' .env | cut -d= -f2-); fi; \
		if [ -z "$$HOST" ]; then echo "Error: no host. Run make update-webhooks DOMAIN=<public host>."; exit 1; fi; \
		$(TSX) scripts/setup-twilio.ts --update-webhooks "$$HOST" $(DRY_RUN_FLAG) $(SKIP_SIGNING_KEY_FLAG)

status: ## Show which .env values are set, without changing anything or sending a request
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/status.ts

##@ Run

dev: ## Start the Worker on this machine with wrangler dev on PORT (8790), with the values in .env
	@$(REQUIRE_DEPENDENCIES)
	@if [ ! -f .env ]; then echo "Error: .env does not exist. Run make setup-environment first."; exit 1; fi
	$(WRANGLER) dev --port $(PORT) --env-file .env

tunnel: ## Start a Cloudflare quick tunnel to PORT, print its host, and point the webhooks at it when setup has run
	@$(REFUSE_IN_CI)
	@$(REQUIRE_DEPENDENCIES)
	@PORT=$(PORT) bash scripts/tunnel.sh

run-local: ## Run make dev and make tunnel together in one terminal. Press Ctrl+C to stop both
	@$(REFUSE_IN_CI)
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/status.ts --require-resources
	@bash -c ' \
		$(WRANGLER) dev --port $(PORT) --env-file .env & DEV_PROCESS=$$!; \
		trap "kill $$DEV_PROCESS 2>/dev/null" EXIT INT TERM; \
		PORT=$(PORT) bash scripts/tunnel.sh'

# Publishes the Worker and its Durable Object class to the Cloudflare account
# Wrangler is signed in to (npx wrangler login). Set the Worker's secrets
# first, as the "Deploy it" steps in WRITEUP.md say, then run make update-webhooks
# DOMAIN=<the workers.dev host> so Twilio calls the deployed Worker.
deploy: ## Publish the Worker to Cloudflare with wrangler deploy. Set the Worker secrets first (see WRITEUP.md, "Deploy it")
	@$(REFUSE_IN_CI)
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/status.ts --require-resources
	$(WRANGLER) deploy
	@echo "Deployed. Run make update-webhooks DOMAIN=<the host wrangler printed, without https://> to point Twilio at it."

##@ Test

test: ## Run the unit tests and the claim test
	npm test

check: ## Run everything CI runs: the type check, then the tests
	npm run typecheck
	npm test

bundle-check: ## Build the Worker bundle with a Wrangler dry run and print its size. Uploads nothing
	WRANGLER_SEND_METRICS=false $(WRANGLER) deploy --dry-run --outdir .wrangler/dry-run

##@ Destroy

# Deleting the deployed Worker is left to you (npx wrangler delete), since
# make deploy is optional.
destroy: ## Remove the Twilio resources setup created. A deployed Worker stays until you run npx wrangler delete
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
	@printf "  1. make setup-environment, then set the values in section 1 of .env\n"
	@printf "  2. Accept the AI/ML Features Addendum in the Twilio Console\n"
	@printf "  3. make dev in one terminal, make tunnel in another, and copy the host it prints\n"
	@printf "  4. make setup-twilio DOMAIN=<host> (add DRY_RUN=1 to see the plan first), then make update-webhooks\n"
	@printf "  5. Restart make dev so the Worker reads the new values, then text or call the number\n"
	@printf "  6. make destroy when you are done\n\n"
