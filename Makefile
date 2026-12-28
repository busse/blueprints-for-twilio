# Single entrypoint for local development and Twilio setup.
# Run `make help` to list the targets in the order you'd use them.
#
# The Twilio targets read .env themselves, so this file never loads it and
# never sees a credential. Targets that call Twilio check .env first and
# list every missing value before they make any request.
#
# Twilio rejects webhook URLs that are not public HTTPS addresses, so
# setup-twilio needs a public host name: DOMAIN=<host>, or
# TWILIO_VOICE_PUBLIC_DOMAIN in .env. A DOMAIN value is written to .env.
#
# The Twilio targets use the API key for every request. Set
# ALLOW_AUTH_TOKEN_FALLBACK=1 to let a call that the API key can't make
# retry with the auth token. Each retry prints one line naming the call.
#
# setup-twilio gives the shared Conversation Intelligence configuration the
# summary at the end of each conversation only. Real-time sentiment on every
# message costs far more than the rest of a call, so it's off unless .env
# sets TWILIO_INTELLIGENCE_REALTIME_SENTIMENT=true. On a configuration that
# already exists, make intelligence-rules REALTIME=on or REALTIME=off
# adds or removes it, and DRY_RUN=1 prints the plan first.
#
# setup-twilio creates a webhook signing key, so Twilio signs this app's
# webhooks with it and the app needs no auth token. Set SKIP_SIGNING_KEY=1
# on an account without the feature. Webhooks are then signed with the
# auth token, and the app needs TWILIO_AUTH_TOKEN.
#
# Local flow, each in its own terminal: make dev, then make tunnel, then
# make setup-twilio DOMAIN=<host> the first time, or make update-webhooks
# DOMAIN=<host> after the tunnel host changes.
#
# wrangler dev never fires the Worker's cron, so locally the scheduled jobs
# (stuck sends, proposal expiry and approval texts, reminders) run only when
# you run make run-jobs. make dev gives the Worker the local stack's
# service-role key for them. Outbound calls stay off unless .env sets
# OUTBOUND_CALLS_ENABLED=true.
#
# The local database you test with keeps its data. make migrate applies new
# migrations in place and make seed adds whatever part of the seeded
# baseline is missing. Neither deletes a row. make test-stack runs the
# automated suites against a separate test stack (supabase/test-stack).
# make demo-reset is the one target that wipes the firms' data, and it asks
# first unless YES=1. docs/local-database.md explains each one.

SHELL := /bin/bash

AUTH_TOKEN_FALLBACK_FLAG := $(if $(filter 1 yes true,$(ALLOW_AUTH_TOKEN_FALLBACK)),--allow-auth-token-fallback,)
SKIP_SIGNING_KEY_FLAG := $(if $(filter 1 yes true,$(SKIP_SIGNING_KEY)),--skip-signing-key,)
DOMAIN_FLAG := $(if $(DOMAIN),--domain "$(DOMAIN)",)
DRY_RUN_FLAG := $(if $(filter 1 yes true,$(DRY_RUN)),--dry-run,)

# The port wrangler dev listens on, and the one make tunnel points at.
DEV_PORT ?= 8787

.DEFAULT_GOAL := help
.PHONY: help setup-environment setup-twilio setup dev run-jobs tunnel db-start-direct db-stop-direct migrate seed demo-reset test test-stack test-db-start test-db-stop check twilio-status update-webhooks intelligence-rules supervision-operators prove-tenant-memory usage-report destroy-twilio destroy

help: ## List every target in workflow order
	@printf "\nTargets, in the order you'd usually run them:\n\n"
	@awk 'BEGIN { FS = ":.*?## " } /^[a-z][a-z-]*:.*?## / { printf "  \033[36m%-20s\033[0m %s\n", $$1, $$2 }' $(MAKEFILE_LIST)
	@printf "\nBefore the first make setup-twilio, have an API key or the auth token in .env,\n"
	@printf "accept the AI/ML Features Addendum in the Twilio Console, and have a public HTTPS host.\n"
	@printf "docs/twilio-setup.md explains each one.\n"
	@printf "\nLocal flow, each in its own terminal: make dev, make tunnel, then make setup-twilio DOMAIN=<host>\n"
	@printf "the first time, or make update-webhooks DOMAIN=<host> when the tunnel host changes.\n"
	@printf "wrangler dev never fires the cron, so run make run-jobs to run the scheduled jobs once.\n"
	@printf "\nDay to day: make migrate and make seed keep your local data. make demo-reset wipes it, after asking.\n"
	@printf "\nExamples:\n  make setup-twilio DOMAIN=<public-host>\n  make update-webhooks DOMAIN=<public-host>\n  make intelligence-rules REALTIME=off DRY_RUN=1\n  make usage-report FROM=2026-12-10 TO=2026-12-10\n  make destroy-twilio YES=1\n  make setup-twilio ALLOW_AUTH_TOKEN_FALLBACK=1\n  make setup-twilio SKIP_SIGNING_KEY=1\n\n"

setup-environment: ## Check Node.js, npm, Docker, and the Supabase CLI, then install dependencies
	@missing=0; \
	for tool in node npm docker supabase; do \
		if command -v $$tool >/dev/null 2>&1; then \
			printf "  found    %s\n" "$$tool"; \
		else \
			printf "  missing  %s\n" "$$tool"; \
			missing=1; \
		fi; \
	done; \
	if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then \
		echo "[error] Node.js and npm are required. Install Node.js 24 or later and run make setup-environment again."; \
		exit 1; \
	fi; \
	if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)'; then \
		echo "[error] Node.js $$(node --version) is too old. Install Node.js 24 or later."; \
		exit 1; \
	fi; \
	if [ $$missing -eq 1 ]; then \
		echo "[warning] Docker and the Supabase CLI are needed for make dev and make test-stack only. On a Mac with Apple silicon, make db-start-direct runs the database for make dev without them."; \
	fi
	npm ci
	@if [ -f .env ]; then \
		echo "Kept the existing .env."; \
	else \
		cp .env.example .env && chmod 600 .env && \
		echo "Created .env from .env.example. Fill in section 1 before make setup-twilio."; \
	fi

setup-twilio: ## Create the Twilio resources and the webhook signing key for DOMAIN (or the host .env records) and record their ids in .env
	npm run --silent twilio:setup -- $(DOMAIN_FLAG) $(AUTH_TOKEN_FALLBACK_FLAG) $(SKIP_SIGNING_KEY_FLAG)

setup: ## Run setup-environment, then setup-twilio (passes DOMAIN through)
	@$(MAKE) --no-print-directory setup-environment
	@$(MAKE) --no-print-directory setup-twilio

dev: ## Start the Worker on DEV_PORT against the local Supabase stack, with the values in .env and .dev.vars
	npm run dev -- --port $(DEV_PORT)

run-jobs: ## Run the Worker's scheduled jobs once on the running dev server (DEV_PORT) and print each job's summary
	npm run --silent jobs:run -- --port $(DEV_PORT)

tunnel: ## Start a Cloudflare quick tunnel to the dev port and print its public host (needs cloudflared)
	@DEV_PORT=$(DEV_PORT) scripts/tunnel.sh

db-start-direct: ## Start the working database without Docker (a Mac with Apple silicon). Keeps its data between starts
	npm run --silent db:start-direct

db-stop-direct: ## Stop the working database that runs without Docker. Deletes nothing
	npm run --silent db:stop-direct

migrate: ## Apply new migrations to the local database in place. Deletes nothing
	npm run db:migrate

seed: ## Add whatever part of the seeded baseline is missing, then apply .local-overrides.json. Deletes nothing
	npm run seed

demo-reset: ## Wipe every firm's data in the local database and rebuild the seeded baseline. Asks first unless YES=1
	npm run demo:reset -- $(if $(filter 1 yes true,$(YES)),--yes,)

test: ## Run the unit tests, including the Twilio script tests
	npm test

test-stack: ## Reset the separate test stack, seed it, and run the stack suites against it
	npm run test:stack

test-db-start: ## Start the test stack (supabase/test-stack, ports 54510-54519). make test-stack starts it when it's down
	npm run test-db:start

test-db-stop: ## Stop the test stack
	npm run test-db:stop

check: ## Run the type check, the unit tests, and the prose check
	npm run typecheck
	npm test
	npm run check:prose

twilio-status: ## Show which Twilio resources .env records, whether each still exists, and whether its name matches what setup creates (read only)
	npm run --silent twilio:status -- $(AUTH_TOKEN_FALLBACK_FLAG)

update-webhooks: ## Point the signing rule and the Conversation Orchestrator, Conversation Intelligence, and voice webhooks at DOMAIN, and bring display names in line with setup
	@if [ -z "$(DOMAIN)" ]; then \
		echo "[error] Set DOMAIN to the public host name, as in make update-webhooks DOMAIN=<public-host>"; \
		exit 1; \
	fi
	npm run --silent twilio:setup -- --update-webhooks "$(DOMAIN)" $(AUTH_TOKEN_FALLBACK_FLAG)

intelligence-rules: ## Add (REALTIME=on) or remove (REALTIME=off) the Conversation Intelligence rule that runs on every message. DRY_RUN=1 prints the plan
	@if [ "$(REALTIME)" != "on" ] && [ "$(REALTIME)" != "off" ]; then \
		echo "[error] Set REALTIME to on or off, as in make intelligence-rules REALTIME=off"; \
		exit 1; \
	fi
	npm run --silent twilio:intelligence-rules -- --realtime-sentiment $(REALTIME) $(DRY_RUN_FLAG) $(AUTH_TOKEN_FALLBACK_FLAG)

supervision-operators: ## Create the supervision loop's Conversation Intelligence operators and their end-of-conversation rule. DRY_RUN=1 prints the plan
	npm run --silent twilio:supervision-operators -- $(DRY_RUN_FLAG) $(AUTH_TOKEN_FALLBACK_FLAG)

prove-tenant-memory: ## Prove two firms' Conversation Memory stores can't read each other's items. Dry run unless REAL=1. FIRMS=a,b picks the two
	npm run --silent twilio:prove-tenant-memory -- $(if $(filter 1 yes true,$(REAL)),--real,) $(if $(FIRMS),--firms "$(FIRMS)",)

usage-report: ## Compare Twilio's usage records with the app's receipts for FROM to TO (YYYY-MM-DD). STORE=1 saves each day. DRY_RUN=1 prints the request only
	@if [ -z "$(FROM)" ] || [ -z "$(TO)" ]; then \
		echo "[error] Set FROM and TO, as in make usage-report FROM=2026-12-10 TO=2026-12-10"; \
		exit 1; \
	fi
	npm run --silent usage:report -- --from "$(FROM)" --to "$(TO)" $(if $(filter 1 yes true,$(STORE)),--store,) $(DRY_RUN_FLAG) $(AUTH_TOKEN_FALLBACK_FLAG)

destroy-twilio: ## Delete the Twilio resources .env records (needs YES=1, never deletes phone numbers)
	npm run --silent twilio:destroy -- $(if $(filter 1 yes true,$(YES)),--yes,) $(AUTH_TOKEN_FALLBACK_FLAG)

destroy: ## Delete everything setup created (today that's the Twilio resources only)
	@$(MAKE) --no-print-directory destroy-twilio
