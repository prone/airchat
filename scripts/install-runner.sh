#!/bin/bash
# Keeps the AirChat runner running on macOS (launchd) or Linux (systemd), as
# your own user. Set it up in ~/.airchat/config first: see "Starting work on a
# machine" in the README. On Windows use install-runner.ps1.
#
#   scripts/install-runner.sh                      install and start
#   scripts/install-runner.sh --remove             stop and remove
#   scripts/install-runner.sh --print macos|linux  only show the service file
set -euo pipefail

LABEL=work.airchat.runner
UNIT=airchat-runner.service
repo="$(cd "$(dirname "$0")/.." && pwd)"
main="$repo/packages/runner/dist/index.js"
log="$HOME/.airchat/runner.log"
plist="$HOME/Library/LaunchAgents/$LABEL.plist"
unit="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$UNIT"
node="$(command -v node || true)"
[ -n "$node" ] || { echo "node was not found in PATH" >&2; exit 1; }

xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
# Inside double quotes in a unit file: \ and " are escaped, % and $ doubled.
sd() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/%/%%/g'; }
sdx() { sd "$1" | sed -e 's/\$/$$/g'; }

# Both start with an almost empty PATH. The sessions need yours, to find
# claude, git and the tools of your projects. Both also have to leave a running
# session alone when the runner itself is stopped or restarted.
service_file() {
  case "$1" in
    macos) cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml "$node")</string>
    <string>$(xml "$main")</string>
    <string>--log</string>
    <string>$(xml "$log")</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$(xml "$PATH")</string></dict>
  <key>WorkingDirectory</key><string>$(xml "$HOME")</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>AbandonProcessGroup</key><true/>
</dict>
</plist>
EOF
    ;;
    linux) cat <<EOF
[Unit]
Description=AirChat runner

[Service]
ExecStart="$(sdx "$node")" "$(sdx "$main")" --log "$(sdx "$log")"
Environment="PATH=$(sd "$PATH")"
Restart=always
RestartSec=60
KillMode=process

[Install]
WantedBy=default.target
EOF
    ;;
    *) echo "Use macos or linux" >&2; exit 1 ;;
  esac
}

if [ "${1:-}" = "--print" ]; then service_file "${2:-}"; exit 0; fi

case "$(uname -s)" in
  Darwin) os=macos ;;
  Linux) os=linux ;;
  *) echo "This script is for macOS and Linux. On Windows use scripts\\install-runner.ps1." >&2; exit 1 ;;
esac

if [ "${1:-}" = "--remove" ]; then
  if [ "$os" = macos ]; then
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$plist"
  else
    systemctl --user disable --now "$UNIT" 2>/dev/null || true
    rm -f "$unit"
    systemctl --user daemon-reload
  fi
  echo "Removed the AirChat runner service."
  exit 0
fi
[ $# -eq 0 ] || { echo "Unknown option: $1" >&2; exit 1; }

[ -f "$main" ] || { echo "Not built yet: run \"npm install\" and \"npm run build\" in $repo first." >&2; exit 1; }
grep -qiE '^[[:space:]]*AIRCHAT_RUNNER[[:space:]]*=[[:space:]]*on[[:space:]]*$' "$HOME/.airchat/config" 2>/dev/null \
  || { echo "Set AIRCHAT_RUNNER=on in ~/.airchat/config first." >&2; exit 1; }

if [ "$os" = macos ]; then
  mkdir -p "$(dirname "$plist")"
  service_file macos > "$plist"
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  # bootout returns before the old one is gone.
  for _ in 1 2 3 4 5; do
    launchctl bootstrap "gui/$(id -u)" "$plist" 2>/dev/null && break
    sleep 1
  done
  launchctl print "gui/$(id -u)/$LABEL" >/dev/null || { echo "launchd did not accept $plist" >&2; exit 1; }
else
  mkdir -p "$(dirname "$unit")"
  service_file linux > "$unit"
  systemctl --user daemon-reload
  systemctl --user enable "$UNIT"
  systemctl --user restart "$UNIT"
  echo "It runs while you are signed in. To keep it running after that: loginctl enable-linger"
fi
echo "Installed and started. Log: $log"
