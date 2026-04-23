#!/usr/bin/env bash
# Sync app to server (includes .env), exclude node_modules; remote: npm install, build, PM2.
# From repo root: ./scripts/deploy-katamara.sh
# Overrides: DEPLOY_HOST=myhost DEPLOY_REL=apps/overpump ./scripts/deploy-katamara.sh
#
# DEPLOY_REL is relative to the remote user's $HOME (default: overpump → ~/overpump).

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

REMOTE_HOST="${DEPLOY_HOST:-katamara}"
REMOTE_REL="${DEPLOY_REL:-overpump}"

echo "==> Rsync ${ROOT}/ -> ${REMOTE_HOST}:${REMOTE_REL}/ (excluding deps & local caches)"
rsync -avz --progress \
  --exclude node_modules \
  --exclude .git \
  --exclude .pnpm-store \
  --exclude coverage \
  --exclude dist \
  "${ROOT}/" "${REMOTE_HOST}:${REMOTE_REL}/"

echo "==> Remote: npm install, build, PM2"
ssh -o BatchMode=yes "${REMOTE_HOST}" bash -s -- "${REMOTE_REL}" <<'EOS'
set -euo pipefail
REL="$1"
mkdir -p "${HOME}/${REL}"
cd "${HOME}/${REL}"
command -v npm >/dev/null || { echo 'npm not found on PATH'; exit 1; }
command -v pm2 >/dev/null || { echo 'pm2 not found on PATH'; exit 1; }
npm install
npm run build
if pm2 describe overpump >/dev/null 2>&1; then
  pm2 reload ecosystem.config.cjs --only overpump --update-env
else
  pm2 start ecosystem.config.cjs --update-env
fi
pm2 save
echo "Done. Logs: pm2 logs overpump"
EOS
