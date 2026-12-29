# The single entrypoint for this blueprint. Run `make help` to list every
# target. The README, CI, and the workshop guide rely on these names.
#
# A line that starts with "##@" names a group in `make help`. A target with
# "## description" after its name is listed under the group above it.
#
# The local path needs no Twilio account. `make dev` runs the Worker with
# fictional values (fakes/wrangler.toml) against this blueprint's own local
# Supabase stack, which uses ports 54500-54509 and the project id
# supervision-loop, so it never touches another stack.

.DEFAULT_GOAL := help

# The port wrangler dev listens on, and the one make operator-results posts to.
PORT ?= 8794
FIRM ?= quarrystone
NOTE ?= The roofer only works afternoons. Check before rebooking.

TSX := ./node_modules/.bin/tsx
WRANGLER := ./node_modules/.bin/wrangler

# Containers the blueprint doesn't use. Leaving them out makes the first
# start quicker and the stack smaller.
SUPABASE_EXCLUDE := realtime,storage-api,imgproxy,studio,edge-runtime,logflare,vector,mailpit,postgres-meta,supavisor

HOSTILE_FLAG := $(if $(filter 1 true yes,$(HOSTILE)),--hostile,)
DRY_RUN_FLAG := $(if $(filter 1 true yes,$(DRY_RUN)),--dry-run,)

REQUIRE_DEPENDENCIES = if [ ! -x $(TSX) ]; then echo "Error: dependencies are not installed. Run make setup first."; exit 1; fi
REFUSE_IN_CI = if [ -n "$$CI" ] && [ "$$CI" != "false" ]; then echo "Error: make $@ needs a Cloudflare account and does not run in CI."; exit 1; fi
# True when the database runs without Docker, or did last and Docker isn't running now.
RUNS_DIRECT = [ -f .direct-database/status.json ] || { [ -d .direct-database ] && ! docker info >/dev/null 2>&1; }
REQUIRE_DATABASE = $(TSX) scripts/stack-env.ts >/dev/null

.PHONY: help setup db-start db-start-direct db-reset db-stop dev conversation operator-results flags rule withdraw setup-operators test check bundle-check deploy

##@ Setup (run once, in this order)

setup: ## Check Node.js, npm, Docker, and the Supabase CLI, then install dependencies
	@command -v node >/dev/null 2>&1 || { echo "Error: Node.js is not installed. Install Node.js 24 or later from https://nodejs.org."; exit 1; }
	@node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' || { echo "Error: Node.js 24 or later is required. This machine has $$(node --version)."; exit 1; }
	@command -v docker >/dev/null 2>&1 || echo "Note: Docker is not installed. make db-start needs it. Get it from https://docs.docker.com/get-docker/, or use make db-start-direct on a Mac with Apple silicon."
	@command -v supabase >/dev/null 2>&1 || echo "Note: the Supabase CLI is not installed. make db-start needs it. Get it from https://supabase.com/docs/guides/cli."
	npm ci

db-start: ## Start this blueprint's local Supabase stack on ports 54500-54509, with the migrations and the seed applied
	@command -v supabase >/dev/null 2>&1 || { echo "Error: the Supabase CLI is not installed. Get it from https://supabase.com/docs/guides/cli."; exit 1; }
	supabase start -x $(SUPABASE_EXCLUDE)

db-start-direct: ## Start the same database without Docker (a Mac with Apple silicon). The first start downloads about 160 MB
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/direct-database.ts start

db-reset: ## Rebuild the local database from the migrations and the seed, which removes every flag, ruling, and guidance
	@if $(RUNS_DIRECT); then $(TSX) scripts/direct-database.ts reset; else supabase db reset; fi
	rm -rf .local

# --no-backup removes the stack's data volume, so the next db-start runs the
# migrations and the seed again.
db-stop: ## Stop this blueprint's local Supabase stack and delete its data. Other stacks keep running
	@if $(RUNS_DIRECT); then $(TSX) scripts/direct-database.ts stop; \
	elif ! docker info >/dev/null 2>&1; then echo "Nothing to stop. Docker isn't running, and neither is the database that runs without it."; \
	else supabase stop --no-backup; fi
	rm -rf .local

##@ Run the loop (no Twilio account needed)

dev: ## Start the Worker and the supervisor's pages on PORT (8794) against the local stack. Leave it running
	@$(REQUIRE_DEPENDENCIES)
	@KEY="$$($(TSX) scripts/stack-env.ts)" || exit 1; \
		$(WRANGLER) dev --config fakes/wrangler.toml --port $(PORT) --var "SUPABASE_ANON_KEY:$$KEY"

conversation: ## Text FIRM (quarrystone) as its policyholder: ask to move the inspection, then pick the first time. HOSTILE=1 sends an attack
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/converse.ts --firm "$(FIRM)" $(HOSTILE_FLAG)

operator-results: ## Post the operators' results for the last conversation to the Worker, signed as Twilio signs them
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/operator-results.ts --port $(PORT)

flags: ## List FIRM's open flags, as its supervisor
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/supervise.ts flags --firm "$(FIRM)"

rule: ## Rule FIRM's newest open flag a problem and publish contractor guidance, as its supervisor. NOTE sets the staff note
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/supervise.ts rule --firm "$(FIRM)" --note "$(NOTE)"

withdraw: ## Withdraw FIRM's active guidance, as its supervisor
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/supervise.ts withdraw --firm "$(FIRM)"

##@ Twilio (a real account, only when you deploy)

setup-operators: ## Create the two operators and their end-of-conversation rule from .env. DRY_RUN=1 prints every request and sends nothing
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/setup-operators.ts $(DRY_RUN_FLAG)

##@ Test

test: ## Run the claim, database, page, unit, and setup tests. Needs make db-start first
	@$(REQUIRE_DEPENDENCIES)
	@$(REQUIRE_DATABASE)
	npm test

check: ## Run everything CI runs after make db-start: the type check, the tests, and the Worker bundle
	@$(REQUIRE_DEPENDENCIES)
	@$(REQUIRE_DATABASE)
	npm run typecheck
	npm test
	@$(MAKE) --no-print-directory bundle-check

bundle-check: ## Build the deployable Worker with a Wrangler dry run. Uploads nothing
	WRANGLER_SEND_METRICS=false WRANGLER_HIDE_BANNER=true $(WRANGLER) deploy --dry-run --outdir .wrangler/dry-run

##@ Deploy

deploy: ## Publish the Worker with wrangler deploy. Set every Worker secret first (see the README)
	@$(REFUSE_IN_CI)
	@$(REQUIRE_DEPENDENCIES)
	$(WRANGLER) deploy

##@ Help

help: ## List every target with a one-line description, in workflow order
	@awk 'BEGIN { FS = ":.*## " } \
		/^##@ / { printf "\n%s\n", substr($$0, 5) } \
		/^[a-zA-Z0-9_-]+:.*## / { printf "  %-17s %s\n", $$1, $$2 }' $(firstword $(MAKEFILE_LIST))
	@printf "\nWorkflow\n"
	@printf "  1. make setup, then make db-start\n"
	@printf "  2. make dev in one terminal\n"
	@printf "  3. In another: make conversation, make operator-results\n"
	@printf "     Rule on the flag at http://localhost:$(PORT), or with make flags and make rule. The README has the sign-in\n"
	@printf "     Then make conversation again\n"
	@printf "  4. make check, then make db-stop when you are done\n\n"
