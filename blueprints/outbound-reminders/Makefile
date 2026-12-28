# The single entrypoint for this blueprint. Run `make help` to list every
# target. The README, CI, and the workshop guide rely on these names.
#
# A line that starts with "##@" names a group in `make help`. A target with
# "## description" after its name is listed under the group above it.
#
# The local path needs no Twilio account. `make dev` runs the Worker with a
# fake Twilio inside it (fakes/worker.ts) against this blueprint's own local
# Supabase stack, which uses ports 54480-54489 and the project id
# outbound-reminders, so it never touches another stack.

.DEFAULT_GOAL := help

# The port wrangler dev listens on, and the one make conversation calls.
PORT ?= 8792
SCENARIO ?= reschedule

TSX := ./node_modules/.bin/tsx
WRANGLER := ./node_modules/.bin/wrangler

# Containers the blueprint doesn't use. Leaving them out makes the first
# start quicker and the stack smaller.
SUPABASE_EXCLUDE := realtime,storage-api,imgproxy,studio,edge-runtime,logflare,vector,mailpit,postgres-meta,supavisor

REFUSE_IN_CI = if [ -n "$$CI" ] && [ "$$CI" != "false" ]; then echo "Error: make $@ needs a Cloudflare account and does not run in CI."; exit 1; fi
REQUIRE_DEPENDENCIES = if [ ! -x $(TSX) ]; then echo "Error: dependencies are not installed. Run make setup first."; exit 1; fi
SERVICE_ROLE_KEY = $$(supabase status -o env 2>/dev/null | grep '^SERVICE_ROLE_KEY=' | cut -d= -f2- | tr -d '"')

.PHONY: help setup db-start db-reset db-stop dev conversation test check bundle-check deploy

##@ Setup (run once, in this order)

setup: ## Check Node.js, npm, Docker, and the Supabase CLI, then install dependencies
	@command -v node >/dev/null 2>&1 || { echo "Error: Node.js is not installed. Install Node.js 24 or later from https://nodejs.org."; exit 1; }
	@node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' || { echo "Error: Node.js 24 or later is required. This machine has $$(node --version)."; exit 1; }
	@command -v docker >/dev/null 2>&1 || echo "Note: Docker is not installed. make db-start needs it. Get it from https://docs.docker.com/get-docker/."
	@command -v supabase >/dev/null 2>&1 || echo "Note: the Supabase CLI is not installed. make db-start needs it. Get it from https://supabase.com/docs/guides/cli."
	TAC_ANALYTICS_DISABLED=true npm ci

db-start: ## Start this blueprint's local Supabase stack on ports 54480-54489, with the migration and the seed applied
	@command -v supabase >/dev/null 2>&1 || { echo "Error: the Supabase CLI is not installed. Get it from https://supabase.com/docs/guides/cli."; exit 1; }
	supabase start -x $(SUPABASE_EXCLUDE)

db-reset: ## Rebuild the local database from the migration and the seed. Deletes anything else in this blueprint's stack, never another stack
	supabase db reset

# --no-backup removes the stack's data volume, so the next db-start runs the
# migration and the seed again.
db-stop: ## Stop this blueprint's local Supabase stack and delete its data. Other stacks keep running
	supabase stop --no-backup

##@ Run (no Twilio account needed)

dev: ## Start the fake-backed Worker on PORT (8792) against the local stack, with its cron callable
	@$(REQUIRE_DEPENDENCIES)
	@KEY="$(SERVICE_ROLE_KEY)"; if [ -z "$$KEY" ]; then echo "Error: the local Supabase stack isn't running. Run make db-start first."; exit 1; fi; \
		$(WRANGLER) dev --config fakes/wrangler.toml --port $(PORT) --test-scheduled --var "SUPABASE_SERVICE_ROLE_KEY:$$KEY"

conversation: ## Fire the cron and play one reminder call. SCENARIO is reschedule, confirm, someone-else, stop, or voicemail
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/conversation.ts --scenario "$(SCENARIO)" --port $(PORT)

##@ Test

test: ## Run the unit tests, the claim test, and the call test. Needs make db-start first
	npm test

check: ## Run everything CI runs after make db-start: the type check, then the tests
	npm run typecheck
	npm test

bundle-check: ## Build the deployable Worker with a Wrangler dry run and print its size. Uploads nothing
	WRANGLER_SEND_METRICS=false $(WRANGLER) deploy --dry-run --outdir .wrangler/dry-run

##@ Deploy

deploy: ## Publish the Worker with wrangler deploy. Set every Worker secret first (see the README)
	@$(REFUSE_IN_CI)
	@$(REQUIRE_DEPENDENCIES)
	$(WRANGLER) deploy

##@ Help

help: ## List every target with a one-line description, in workflow order
	@awk 'BEGIN { FS = ":.*## " } \
		/^##@ / { printf "\n%s\n", substr($$0, 5) } \
		/^[a-zA-Z0-9_-]+:.*## / { printf "  %-14s %s\n", $$1, $$2 }' $(firstword $(MAKEFILE_LIST))
	@printf "\nWorkflow\n"
	@printf "  1. make setup, then make db-start\n"
	@printf "  2. make dev in one terminal\n"
	@printf "  3. make conversation in another, or make conversation SCENARIO=stop\n"
	@printf "  4. make check, then make db-stop when you are done\n\n"
