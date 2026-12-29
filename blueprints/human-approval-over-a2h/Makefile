# The single entrypoint for this blueprint. Run `make help` to list every
# target. The README, CI, and the workshop guide rely on these names.
#
# A line that starts with "##@" names a group in `make help`. A target with
# "## description" after its name is listed under the group above it.
#
# The local path needs no Twilio account. The Worker runs with `wrangler
# dev` on port 8793 against this blueprint's own local Supabase stack, which
# uses ports 54490-54499 and the project id human-approval-over-a2h, so it
# never touches another stack.

.DEFAULT_GOAL := help

PORT := 8793
APP_ORIGIN := http://localhost:$(PORT)
# Local only. seed.sql stores the same value in the database. A deployment
# generates its own (see the README).
LOCAL_VERIFIER_KEY := local-only-passkey-verifier-key-change-me
# With an https address, for a tunnel to a phone, Wrangler must know the
# address too, or it rewrites the browser's Origin header to localhost and the
# same-origin check refuses every post. The cron's test endpoint stays off,
# since anyone with the address could call it.
DEV_FLAGS = $(if $(filter https://%,$(APP_ORIGIN)),--local-upstream "$(patsubst https://%,%,$(APP_ORIGIN))" --upstream-protocol https,--test-scheduled)

TSX := ./node_modules/.bin/tsx
WRANGLER := ./node_modules/.bin/wrangler

# Containers the blueprint doesn't use. Leaving them out makes the first
# start quicker and the stack smaller.
SUPABASE_EXCLUDE := realtime,storage-api,imgproxy,studio,edge-runtime,logflare,vector,mailpit,postgres-meta,supavisor

MESSAGE ?= Could you come Saturday at 10am instead? I work weekdays.

REFUSE_IN_CI = if [ -n "$$CI" ] && [ "$$CI" != "false" ]; then echo "Error: make $@ needs a Cloudflare account and does not run in CI."; exit 1; fi
REQUIRE_DEPENDENCIES = if [ ! -x $(TSX) ]; then echo "Error: dependencies are not installed. Run make setup first."; exit 1; fi
# True when the database runs without Docker, or did last and Docker isn't running now.
RUNS_DIRECT = [ -f .direct-database/status.json ] || { [ -d .direct-database ] && ! docker info >/dev/null 2>&1; }
REQUIRE_DATABASE = $(TSX) scripts/stack-env.ts >/dev/null

.PHONY: help setup db-start db-start-direct db-reset db-stop dev converse conversation deadline-passes browser-demo test check bundle-check deploy

##@ Setup (run once, in this order)

setup: ## Check Node.js, npm, Docker, and the Supabase CLI, then install dependencies
	@command -v node >/dev/null 2>&1 || { echo "Error: Node.js is not installed. Install Node.js 24 or later from https://nodejs.org."; exit 1; }
	@node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' || { echo "Error: Node.js 24 or later is required. This machine has $$(node --version)."; exit 1; }
	@command -v docker >/dev/null 2>&1 || echo "Note: Docker is not installed. make db-start needs it. Get it from https://docs.docker.com/get-docker/, or use make db-start-direct on a Mac with Apple silicon."
	@command -v supabase >/dev/null 2>&1 || echo "Note: the Supabase CLI is not installed. make db-start needs it. Get it from https://supabase.com/docs/guides/cli."
	npm ci

db-start: ## Start this blueprint's local Supabase stack on ports 54490-54499, with the migrations and the seed applied
	@command -v supabase >/dev/null 2>&1 || { echo "Error: the Supabase CLI is not installed. Get it from https://supabase.com/docs/guides/cli."; exit 1; }
	supabase start -x $(SUPABASE_EXCLUDE)

db-start-direct: ## Start the same database without Docker (a Mac with Apple silicon). The first start downloads about 160 MB
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/direct-database.ts start

db-reset: ## Rebuild the local database from the migrations and the seed. Every proposal and passkey goes
	@if $(RUNS_DIRECT); then $(TSX) scripts/direct-database.ts reset; else supabase db reset; fi

# --no-backup removes the stack's data volume, so the next db-start runs the
# migrations and the seed again.
db-stop: ## Stop this blueprint's local Supabase stack and delete its data. Other stacks keep running
	@if $(RUNS_DIRECT); then $(TSX) scripts/direct-database.ts stop; \
	elif ! docker info >/dev/null 2>&1; then echo "Nothing to stop. Docker isn't running, and neither is the database that runs without it."; \
	else supabase stop --no-backup; fi

##@ Run (no Twilio account needed)

dev: ## Start the Worker on port 8793 against the local stack, with the cron's handler callable. Set APP_ORIGIN for a tunnel
	@$(REQUIRE_DEPENDENCIES)
	@STACK="$$($(TSX) scripts/stack-env.ts)" || exit 1; eval "$$STACK"; \
		$(WRANGLER) dev --port $(PORT) $(DEV_FLAGS) \
			--var "SUPABASE_URL:$$URL" --var "SUPABASE_ANON_KEY:$$ANON" --var "SUPABASE_SERVICE_ROLE_KEY:$$SERVICE" \
			--var "PASSKEY_VERIFIER_KEY:$(LOCAL_VERIFIER_KEY)" --var "APP_ORIGIN:$(APP_ORIGIN)"

# Make would expand MESSAGE to pass it on, so it isn't passed on.
unexport MESSAGE
# The value itself, never expanded by Make or read by the shell, so a price
# or a quote in the message arrives as typed.
converse: export MESSAGE_TEXT = $(value MESSAGE)
converse: ## Text the assistant as the customer, and print the reply. Set MESSAGE
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/converse.ts

conversation: ## The scenario: ask for Saturday, which files a proposal, then ask what happened
	@$(MAKE) --no-print-directory converse MESSAGE="Could you come Saturday at 10am instead? I work weekdays."
	@$(MAKE) --no-print-directory converse MESSAGE="What happened to my request?"

deadline-passes: ## Local shortcut: move waiting deadlines to now and run the cron's handler. Needs make dev
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/pass-deadline.ts

browser-demo: ## Add a passkey and approve the waiting proposal in a headless Chrome with a virtual authenticator. Needs make dev
	@$(REQUIRE_DEPENDENCIES)
	@$(TSX) scripts/browser-demo.ts

##@ Test

test: ## Run the claim test, the database test, and the unit tests. Needs make db-start first
	@$(REQUIRE_DEPENDENCIES)
	@$(REQUIRE_DATABASE)
	npm test

check: ## Run everything CI runs after make db-start: the type check, then the tests
	@$(REQUIRE_DEPENDENCIES)
	@$(REQUIRE_DATABASE)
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
		/^[a-zA-Z0-9_-]+:.*## / { printf "  %-16s %s\n", $$1, $$2 }' $(firstword $(MAKEFILE_LIST))
	@printf "\nWorkflow\n"
	@printf "  1. make setup, then make db-start\n"
	@printf "  2. make dev in one terminal\n"
	@printf "  3. make conversation in another, then sign in at http://localhost:8793 and approve with a passkey\n"
	@printf "     (or make browser-demo, which does it in a headless Chrome)\n"
	@printf "  4. make check, then make db-stop when you are done\n\n"
