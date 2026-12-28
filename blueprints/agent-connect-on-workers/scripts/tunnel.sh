#!/usr/bin/env bash
# Starts a Cloudflare quick tunnel to the Worker that make dev runs, and
# prints its public host. When setup has run, it also points the signing
# rule and every webhook at the host (make update-webhooks). Without setup,
# it prints the setup command to run with the host.
#
# A quick tunnel gets a new random host under trycloudflare.com each time it
# starts, so the webhooks move every time. Press Ctrl+C to stop it.
#
# The tunnel hands the Worker http://<host>/... for a request Twilio sent to,
# and signed over, https://<host>/... src/signature.ts checks the HTTPS
# address too, so the signatures still match.
set -euo pipefail

port="${PORT:-8790}"

if ! command -v cloudflared >/dev/null 2>&1; then
  echo "Error: cloudflared is not installed, so make tunnel cannot start a tunnel." >&2
  echo "Install it from https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/ and run make tunnel again." >&2
  echo "Any other tunnel to http://localhost:${port} works too. Pass its host name to make update-webhooks DOMAIN=<host>." >&2
  exit 1
fi

echo "Starting a Cloudflare quick tunnel to http://localhost:${port}. Press Ctrl+C to stop it."
announced=""
cloudflared tunnel --no-autoupdate --url "http://localhost:${port}" 2>&1 | while IFS= read -r line; do
  if [ -n "$announced" ]; then continue; fi
  host="$(printf '%s\n' "$line" | grep -oE '[a-z0-9-]+\.trycloudflare\.com' | head -n 1 || true)"
  if [ -z "$host" ]; then continue; fi
  announced="yes"
  printf '\nPublic host: %s\n' "$host"
  if ./node_modules/.bin/tsx scripts/status.ts --require-resources >/dev/null 2>&1; then
    ./node_modules/.bin/tsx scripts/setup-twilio.ts --update-webhooks "$host" || echo "Error: the webhook update failed. Read the message above, then run make update-webhooks DOMAIN=${host}." >&2
  else
    printf 'Setup has not run yet. In another terminal, run:\n  make setup-twilio DOMAIN=%s\n  make update-webhooks\nthen restart make dev.\n\n' "$host"
  fi
done
