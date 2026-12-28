#!/usr/bin/env bash
# Starts a Cloudflare quick tunnel to the local Worker and prints its public
# host name, for make setup-twilio DOMAIN=<host> or make update-webhooks
# DOMAIN=<host>. Run make dev first, in another terminal.
#
#   scripts/tunnel.sh          tunnel to port 8787, the wrangler dev default
#   DEV_PORT=8788 scripts/tunnel.sh
#
# A quick tunnel gets a new random host under trycloudflare.com each time it
# starts, so run make update-webhooks with the new host after every restart.
# Press Ctrl+C to stop it.
set -euo pipefail

port="${DEV_PORT:-8787}"

if ! command -v cloudflared >/dev/null 2>&1; then
  echo "[error] cloudflared is not installed, so make tunnel cannot start a tunnel." >&2
  echo "Install it from https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/ and run make tunnel again." >&2
  echo "Any other tunnel to http://localhost:${port} works too. Pass its host name to make update-webhooks DOMAIN=<host>." >&2
  exit 1
fi

echo "Starting a Cloudflare quick tunnel to http://localhost:${port}. Press Ctrl+C to stop it."
announced=""
cloudflared tunnel --no-autoupdate --url "http://localhost:${port}" 2>&1 | while IFS= read -r line; do
  printf '%s\n' "$line"
  if [ -z "$announced" ]; then
    host="$(printf '%s\n' "$line" | grep -oE '[a-z0-9-]+\.trycloudflare\.com' | head -n 1 || true)"
    if [ -n "$host" ]; then
      announced="yes"
      printf '\nPublic host: %s\n' "$host"
      printf 'First run:  make setup-twilio DOMAIN=%s\n' "$host"
      printf 'Later runs: make update-webhooks DOMAIN=%s\n\n' "$host"
    fi
  fi
done
