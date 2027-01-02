#!/bin/bash
# Installs the runner's service for real, checks that it starts, and removes
# it. For CI only: it writes ~/.airchat, and refuses a machine that has one.
set -euo pipefail
cd "$(dirname "$0")/.."
[ ! -e "$HOME/.airchat" ] || { echo "FAIL: ~/.airchat exists; this is for CI machines only"; exit 1; }

if [ "$(uname -s)" = Darwin ]; then
  scripts/install-runner.sh --print macos > /tmp/runner.plist
  plutil -lint /tmp/runner.plist
else
  # A CI user has no session of its own; give it a systemd user manager.
  sudo loginctl enable-linger "$USER"
  export XDG_RUNTIME_DIR="/run/user/$(id -u)"
  export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
  for _ in $(seq 20); do [ -S "$XDG_RUNTIME_DIR/bus" ] && break; sleep 0.5; done
fi

mkdir -p "$HOME/.airchat" "$HOME/runner projects"
openssl rand -hex 32 > "$HOME/.airchat/machine.key"
cat > "$HOME/.airchat/config" <<EOF
MACHINE_NAME=ci
AIRCHAT_WEB_URL=http://127.0.0.1:9
AIRCHAT_RUNNER=on
AIRCHAT_RUNNER_FROM=nobody
AIRCHAT_RUNNER_ROOT=$HOME/runner projects
EOF

scripts/install-runner.sh
for _ in $(seq 40); do grep -q 'ci--runner: tasks tagged' "$HOME/.airchat/runner.log" 2>/dev/null && break; sleep 0.5; done
cat "$HOME/.airchat/runner.log"
grep -q 'ci--runner: tasks tagged' "$HOME/.airchat/runner.log"
pgrep -f packages/runner/dist/index.js > /dev/null

scripts/install-runner.sh --remove
for _ in $(seq 20); do pgrep -f packages/runner/dist/index.js > /dev/null || break; sleep 0.5; done
if pgrep -f packages/runner/dist/index.js > /dev/null; then echo "FAIL: still running after --remove"; exit 1; fi
echo "OK: the service installs, starts and can be removed"
