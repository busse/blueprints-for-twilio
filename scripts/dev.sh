#!/usr/bin/env bash
# Starts `wrangler dev` against the running local Supabase stack.
#
# The Worker gets, in order, with later values winning:
#   1. wrangler.toml [vars]
#   2. .env, the Twilio values make setup-twilio writes, minus empty values
#      (scripts/worker-env-file.ts), so an empty line never replaces a
#      wrangler.toml default
#   3. .dev.vars, the agent credentials npm run seed writes
#   4. the Supabase URL, public anon key, and service-role key of the
#      running stack, read from the Supabase CLI at start (stack-env.sh)
#   5. APP_ORIGIN, defaulted to this dev server's own address when nothing
#      else sets it, so passkey sign-off works on localhost
#
# The scheduled jobs (the stuck-send sweep, proposal expiry and approval
# texts, and reminders) run on the job plane with the service role, as they
# do when deployed. The key is passed as a --var, which wrangler shows as
# "(hidden)", and is never printed or written to a file. The Worker keeps
# it from the channels (channelBindings in src/worker.ts). wrangler dev
# never fires the cron by itself: make run-jobs runs the jobs once.
# Outbound calls stay off unless .env or the shell sets
# OUTBOUND_CALLS_ENABLED=true, and this script never sets it.
#
# wrangler writes its log, the jobs' summary lines included, to
# .wrangler/logs/dev-<port>.log, emptied at each start, so make run-jobs
# can print them. Set WRANGLER_LOG_PATH to write it elsewhere.
#
# Either file may be missing. wrangler dev reads .dev.vars on its own only
# when no --env-file is given, so both are passed explicitly.
set -euo pipefail
script_directory="$(cd "$(dirname "$0")" && pwd)"
repository_root="$(cd "$script_directory/.." && pwd)"

environment_files=()
filtered_environment=""
remove_filtered_environment() {
  if [ -n "$filtered_environment" ]; then rm -f "$filtered_environment"; fi
}
trap remove_filtered_environment EXIT

if [ -f "$repository_root/.env" ]; then
  filtered_environment="$(mktemp "${TMPDIR:-/tmp}/worker-env.XXXXXX")"
  chmod 600 "$filtered_environment"
  npx tsx "$script_directory/worker-env-file.ts" "$repository_root/.env" "$filtered_environment"
  environment_files+=(--env-file "$filtered_environment")
else
  echo "No .env found. Run make setup-environment and make setup-twilio to give the Worker its Twilio values."
fi
if [ -f "$repository_root/.dev.vars" ]; then
  environment_files+=(--env-file "$repository_root/.dev.vars")
else
  echo "No .dev.vars found. Run npm run seed to write the agent account values the channels sign in with."
fi

# Passkey sign-off needs the app's own address (APP_ORIGIN), and refuses to
# guess it from a request. Locally that address is known, so default it to
# this dev server unless .env, the shell, or a --var argument already set it.
default_origin=()
origin_is_set=false
if [ -n "${APP_ORIGIN:-}" ]; then origin_is_set=true; fi
if [ -n "$filtered_environment" ] && grep -q '^APP_ORIGIN=' "$filtered_environment"; then origin_is_set=true; fi
development_port=8787
previous_argument=""
for argument in "$@"; do
  case "$argument" in
    APP_ORIGIN:*) origin_is_set=true ;;
    --port=*) development_port="${argument#--port=}" ;;
  esac
  if [ "$previous_argument" = "--port" ]; then development_port="$argument"; fi
  previous_argument="$argument"
done
if [ "$origin_is_set" = false ]; then
  default_origin=(--var "APP_ORIGIN:http://localhost:${development_port}")
elif [ -n "${APP_ORIGIN:-}" ]; then
  default_origin=(--var "APP_ORIGIN:${APP_ORIGIN}")
fi

if [ -z "${WRANGLER_LOG_PATH:-}" ]; then
  mkdir -p "$repository_root/.wrangler/logs"
  WRANGLER_LOG_PATH="$repository_root/.wrangler/logs/dev-${development_port}.log"
  : > "$WRANGLER_LOG_PATH"
fi
export WRANGLER_LOG_PATH

"$script_directory/stack-env.sh" bash -c '
  npx wrangler dev \
    --var SUPABASE_URL:"$SUPABASE_URL" \
    --var SUPABASE_ANON_KEY:"$SUPABASE_ANON_KEY" \
    --var SUPABASE_SERVICE_ROLE_KEY:"$SUPABASE_SERVICE_ROLE_KEY" \
    --var APP_BUILD_ID:dev "$@"
' -- ${environment_files[@]+"${environment_files[@]}"} ${default_origin[@]+"${default_origin[@]}"} "$@"
