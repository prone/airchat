#!/bin/bash
# Deploy AirChat web app to NAS
#
# Usage:
#   ./scripts/deploy.sh          # deploy and smoke test
#   ./scripts/deploy.sh --skip-smoke  # deploy without smoke test
#
# Deploys the current commit, not the working folder: uncommitted changes to a
# deployed file stop it.
#
# Requires SSH access to the NAS (see ~/.airchat/config for connection details)

set -euo pipefail
cd "$(dirname "$0")/.."

# Deployment target. Override per-environment rather than hardcoding a host
# here: this is a public repository, and the address of a private server is not
# something to publish. Set these in your shell or a local, gitignored file.
NAS_HOST="${AIRCHAT_DEPLOY_HOST:?set AIRCHAT_DEPLOY_HOST (e.g. export AIRCHAT_DEPLOY_HOST=192.0.2.10)}"
NAS_PORT="${AIRCHAT_DEPLOY_PORT:-22}"
NAS_USER="${AIRCHAT_DEPLOY_USER:?set AIRCHAT_DEPLOY_USER}"
NAS_DEPLOY_DIR="${AIRCHAT_DEPLOY_DIR:-/volume1/docker/agentchat-web}"
DOCKER="/usr/local/bin/docker"

SSH_CMD=(ssh -p "$NAS_PORT" "$NAS_USER@$NAS_HOST")
# The folder as one word for the remote shell, whatever is in its name.
REMOTE_DIR=$(printf '%q' "$NAS_DEPLOY_DIR")

PATHS=()
while IFS= read -r path; do PATHS+=("$path"); done < scripts/deploy-paths.txt

if [[ -n "$(git status --porcelain -- "${PATHS[@]}")" ]]; then
  echo "Not deployed: these files have changes that are not committed." >&2
  git status --short -- "${PATHS[@]}" >&2
  exit 1
fi

echo "==> Transferring $(git rev-parse --short HEAD) to NAS..."
# Unpacked beside the running copy and checked before it replaces anything.
git archive --format=tar.gz HEAD -- "${PATHS[@]}" | "${SSH_CMD[@]}" \
  "cd $REMOTE_DIR && rm -rf .deploy-new && mkdir .deploy-new && tar xzf - -C .deploy-new && sh .deploy-new/scripts/deploy-unpack.sh .deploy-new ."

echo "==> Rebuilding Docker container..."
"${SSH_CMD[@]}" "cd $REMOTE_DIR && $DOCKER compose up -d --build" 2>&1 | tail -5

echo "==> Waiting for server to start..."
sleep 5

if [[ "${1:-}" != "--skip-smoke" ]]; then
  echo "==> Running smoke tests..."
  npx tsx scripts/smoke-test.ts

  # The integration tier cannot run in GitHub Actions — it needs ~/.airchat
  # credentials and a live server. This is the one place both exist, so it runs
  # here or it rots: it previously sat broken through two refactors because
  # nothing ran it.
  echo "==> Running integration tests..."
  npm run test:integration
else
  echo "==> Skipping smoke and integration tests"
fi

echo "==> Deploy complete"
