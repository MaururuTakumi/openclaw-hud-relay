#!/usr/bin/env sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$SCRIPT_DIR"

LOG_DIR="${LOG_DIR:-$SCRIPT_DIR/.setup-logs}"
mkdir -p "$LOG_DIR"

require_node_20() {
  if ! command -v node >/dev/null 2>&1; then
    echo "Node.js 20 or newer is required. Install Node.js, then rerun ./setup.sh." >&2
    exit 1
  fi

  if ! node -e 'const major = Number(process.versions.node.split(".")[0]); process.exit(major >= 20 ? 0 : 1)' >/dev/null 2>&1; then
    echo "Node.js 20 or newer is required. Current version: $(node -v)" >&2
    exit 1
  fi
}

load_env_files() {
  saved_hub_url=${HUB_URL-}
  saved_hub_url_set=${HUB_URL+x}
  saved_relay_port=${RELAY_PORT-}
  saved_relay_port_set=${RELAY_PORT+x}
  saved_setup_skip_persist=${SETUP_SKIP_PERSIST-}
  saved_setup_skip_persist_set=${SETUP_SKIP_PERSIST+x}

  set -a
  if [ -f .env ]; then
    . ./.env
  fi
  if [ -f .env.hub ]; then
    . ./.env.hub
  fi
  set +a

  # Let explicit command-env values win over existing files on reruns.
  if [ "$saved_hub_url_set" = x ]; then
    HUB_URL=$saved_hub_url
    export HUB_URL
  fi
  if [ "$saved_relay_port_set" = x ]; then
    RELAY_PORT=$saved_relay_port
    export RELAY_PORT
  fi
  if [ "$saved_setup_skip_persist_set" = x ]; then
    SETUP_SKIP_PERSIST=$saved_setup_skip_persist
    export SETUP_SKIP_PERSIST
  fi
}

install_dependencies() {
  if [ -f package-lock.json ]; then
    npm ci
  else
    npm install
  fi
}

ensure_relay_env() {
  node --input-type=module -e 'import("./dist/src/config.js").then(({ loadRelayConfig }) => { loadRelayConfig({ ignoreHub: true }); })'
}

require_hub_url() {
  load_env_files
  if [ -z "${HUB_URL:-}" ]; then
    cat >&2 <<'EOF'
HUB_URL is required before pairing.

Set it to your approved hub WebSocket URL, then rerun setup:
  HUB_URL=wss://your-hub.example/hub ./setup.sh

If you already have .env.hub, add:
  HUB_URL=wss://your-hub.example/hub
EOF
    exit 1
  fi
}

generate_pairing() {
  PAIRING_STRING=$(HUB_URL="$HUB_URL" npm run --silent pair -- --no-qr)
  export PAIRING_STRING
}

skip_persist_enabled() {
  [ "${SETUP_SKIP_PERSIST:-}" = "1" ]
}

install_launchd_agent() {
  if [ "$(uname -s)" != "Darwin" ]; then
    echo "Non-macOS detected. Start the relay with: npm start" >&2
    return 0
  fi

  launch_agents_dir="$HOME/Library/LaunchAgents"
  plist_path="$launch_agents_dir/com.evenapp.relay.plist"
  mkdir -p "$launch_agents_dir"

  command="cd $(shell_quote "$SCRIPT_DIR") || exit 1; set -a; [ ! -f .env ] || . ./.env; [ ! -f .env.hub ] || . ./.env.hub; set +a; exec node dist/src/server.js"
  command_xml=$(xml_escape "$command")
  stdout_xml=$(xml_escape "$LOG_DIR/relay.out.log")
  stderr_xml=$(xml_escape "$LOG_DIR/relay.err.log")

  cat > "$plist_path" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.evenapp.relay</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>$command_xml</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$stdout_xml</string>
  <key>StandardErrorPath</key>
  <string>$stderr_xml</string>
</dict>
</plist>
EOF

  launchctl unload "$plist_path" >/dev/null 2>&1 || true
  launchctl load "$plist_path"
}

find_relay_listener_pid() {
  relay_port="$1"

  if command -v lsof >/dev/null 2>&1; then
    lsof -tiTCP:"$relay_port" -sTCP:LISTEN 2>/dev/null | sed -n '1p'
    return 0
  fi

  if command -v fuser >/dev/null 2>&1; then
    fuser "$relay_port/tcp" 2>/dev/null | tr ' ' '\n' | sed -n '1p'
    return 0
  fi

  return 0
}

start_relay_without_persistence() {
  relay_port="${RELAY_PORT:-8788}"
  relay_url="http://127.0.0.1:$relay_port/health"

  if curl -fsS "$relay_url" >/dev/null 2>&1; then
    existing_pid=$(find_relay_listener_pid "$relay_port")
    if [ -n "$existing_pid" ]; then
      echo "SETUP_SKIP_PERSIST=1: relay is already healthy at $relay_url. PID: $existing_pid"
    else
      echo "SETUP_SKIP_PERSIST=1: relay is already healthy at $relay_url. PID: unknown"
    fi
    echo "Skipping a second background start."
    return 0
  fi

  command="cd $(shell_quote "$SCRIPT_DIR") || exit 1; set -a; [ ! -f .env ] || . ./.env; [ ! -f .env.hub ] || . ./.env.hub; set +a; exec node dist/src/server.js"
  nohup sh -c "$command" >"$LOG_DIR/relay.skip-persist.out.log" 2>"$LOG_DIR/relay.skip-persist.err.log" < /dev/null &
  relay_background_pid=$!

  echo "SETUP_SKIP_PERSIST=1: started relay in the background. PID: $relay_background_pid"
  echo "Relay logs: $LOG_DIR/relay.skip-persist.out.log $LOG_DIR/relay.skip-persist.err.log"
}

wait_for_relay_health() {
  relay_port="${RELAY_PORT:-8788}"
  relay_url="http://127.0.0.1:$relay_port/health"

  if [ "$(uname -s)" != "Darwin" ] && ! skip_persist_enabled && ! curl -fsS "$relay_url" >/dev/null 2>&1; then
    (load_env_files; exec node dist/src/server.js >"$LOG_DIR/relay.selftest.out.log" 2>"$LOG_DIR/relay.selftest.err.log") &
    selftest_pid=$!
  fi

  i=0
  while [ "$i" -lt 30 ]; do
    if curl -fsS "$relay_url" >/dev/null 2>&1; then
      if [ -n "${selftest_pid:-}" ]; then
        kill "$selftest_pid" >/dev/null 2>&1 || true
      fi
      return 0
    fi
    i=$((i + 1))
    sleep 1
  done

  if [ -n "${selftest_pid:-}" ]; then
    kill "$selftest_pid" >/dev/null 2>&1 || true
  fi
  echo "Relay health check failed at $relay_url. See logs in $LOG_DIR." >&2
  exit 1
}

check_hub_connection() {
  load_env_files
  node --input-type=module <<'NODE'
import WebSocket from "ws";

const hubUrl = process.env.HUB_URL;
const pairId = process.env.HUB_PAIR_ID;
if (!hubUrl || !pairId) {
  console.error("Hub connection check requires HUB_URL and HUB_PAIR_ID.");
  process.exit(1);
}

const socket = new WebSocket(hubUrl);
let done = false;

const finish = (ok, message) => {
  if (done) return;
  done = true;
  try {
    socket.close();
  } catch {
    // ignore close failures during setup cleanup
  }
  if (!ok) console.error(message);
  process.exit(ok ? 0 : 1);
};

const timer = setTimeout(() => finish(false, "Hub connection check timed out before relay peer-online."), 10000);
timer.unref?.();

socket.on("open", () => {
  socket.send(JSON.stringify({ type: "hello", pairId, role: "app" }));
});
socket.on("message", (data) => {
  try {
    const payload = JSON.parse(data.toString("utf8"));
    if (payload.type === "peer-online") finish(true);
  } catch {
    finish(false, "Hub connection check received an invalid control frame.");
  }
});
socket.on("error", () => finish(false, "Hub connection check could not connect to HUB_URL."));
socket.on("close", () => {
  if (!done) finish(false, "Hub connection closed before relay peer-online.");
});
NODE
}

shell_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

xml_escape() {
  printf '%s' "$1" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g; s/"/\&quot;/g; s/'"'"'/\&apos;/g'
}

require_node_20
install_dependencies
npm run build
ensure_relay_env
require_hub_url
generate_pairing
if skip_persist_enabled; then
  start_relay_without_persistence
else
  install_launchd_agent
fi
wait_for_relay_health
check_hub_connection

printf '\nPairing string:\n%s\n' "$PAIRING_STRING"
if skip_persist_enabled; then
  printf '\n常駐化はスキップされました。本番運用ではSETUP_SKIP_PERSISTなしで再実行してください\n'
fi
