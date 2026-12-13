#!/usr/bin/env bash
# ParkShare: pull the latest code and redeploy backend, web app and landing page.
# Runs as the "parkshare" user (setup-vps.sh installs it as /opt/parkshare/deploy.sh):
#   sudo -u parkshare /opt/parkshare/deploy.sh
set -euo pipefail

DOMAIN="${DOMAIN:-park-share.ro}"
BASE=/opt/parkshare
WEB_ROOT="/var/www/$DOMAIN"
API_URL="https://$DOMAIN/api"

log(){ printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }

log "Pull"
git -C "$BASE/app" pull --ff-only
git -C "$BASE/landing" pull --ff-only

log "Backend"
cd "$BASE/app/backend"
npm ci --no-audit --no-fund
npx prisma generate
sudo /usr/bin/systemctl restart parkshare-api

log "Web app (/platform)"
cd "$BASE/app/frontend"
npm ci --no-audit --no-fund
rm -rf dist
EXPO_BASE_URL=/platform EXPO_PUBLIC_API_URL="$API_URL" npx expo export --platform web --output-dir dist
mkdir -p "$WEB_ROOT/platform"
rsync -a --delete dist/ "$WEB_ROOT/platform/"

log "Landing page"
cd "$BASE/landing"
npm ci --no-audit --no-fund
npm run build
rsync -a --delete --exclude platform dist/ "$WEB_ROOT/"

log "Health"
for _ in 1 2 3 4 5 6; do
  if curl -fsS http://127.0.0.1:8745/health; then echo; exit 0; fi
  sleep 3
done
echo "API is not healthy: journalctl -u parkshare-api -e" >&2
exit 1
