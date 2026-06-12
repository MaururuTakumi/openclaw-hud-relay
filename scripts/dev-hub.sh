#!/usr/bin/env sh
set -eu

if [ -f .env ]; then
  set -a
  . ./.env
  set +a
fi

if [ -f .env.hub ]; then
  set -a
  . ./.env.hub
  set +a
fi

HUB_HOST="${HUB_HOST:-127.0.0.1}"
HUB_PORT="${HUB_PORT:-8789}"
HUB_PATH="${HUB_PATH:-/hub}"
HUB_PUBLIC_HOST="${HUB_PUBLIC_HOST:-127.0.0.1}"

if [ -z "${HUB_URL:-}" ]; then
  export HUB_URL="ws://${HUB_PUBLIC_HOST}:${HUB_PORT}${HUB_PATH}"
fi

if [ -z "${HUB_PAIR_ID:-}" ]; then
  HUB_PAIR_ID="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(16).toString("base64url"))')"
  export HUB_PAIR_ID
  echo "dev:hub using ephemeral HUB_PAIR_ID; put one in .env.hub to persist pairing." >&2
fi

if [ -z "${HUB_E2E_KEY:-}" ]; then
  HUB_E2E_KEY="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))')"
  export HUB_E2E_KEY
  echo "dev:hub using ephemeral HUB_E2E_KEY; put one in .env.hub to persist pairing." >&2
fi

echo "Starting hub at ${HUB_HOST}:${HUB_PORT}${HUB_PATH}" >&2
echo "Starting relay with HUB_URL=${HUB_URL}" >&2

cleanup() {
  if [ -n "${hub_pid:-}" ]; then
    kill "$hub_pid" 2>/dev/null || true
  fi
}
trap cleanup INT TERM EXIT

HUB_HOST="$HUB_HOST" HUB_PORT="$HUB_PORT" HUB_PATH="$HUB_PATH" node dist/src/hub-server.js &
hub_pid="$!"

node dist/src/server.js
