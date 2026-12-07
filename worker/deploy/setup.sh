#!/usr/bin/env bash
# One-time setup of a fresh Ubuntu 24.04 VPS for the STORLYTIC build worker + site router.
# Usage (as root): DEPLOY_BASE_DOMAIN=example.com bash setup.sh
set -euo pipefail
: "${DEPLOY_BASE_DOMAIN:?set DEPLOY_BASE_DOMAIN}"
REPO="${REPO:-https://github.com/perera555/storearagebackend}"

apt-get update -y && apt-get install -y ca-certificates curl git debian-keyring debian-archive-keyring apt-transport-https ufw
curl -fsSL https://get.docker.com | sh
curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs
curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
apt-get update -y && apt-get install -y caddy

id storlytic >/dev/null 2>&1 || useradd --system --create-home --shell /usr/sbin/nologin storlytic
usermod -aG docker storlytic
mkdir -p /opt/storlytic /var/lib/storlytic/{work,sites}
[ -d /opt/storlytic/.git ] || git clone "$REPO" /opt/storlytic
cd /opt/storlytic && npm ci --omit=dev --ignore-scripts
chown -R storlytic:storlytic /opt/storlytic /var/lib/storlytic
for v in 18 20 22 24; do docker pull "node:${v}-bookworm-slim"; done

# Containers must not reach cloud metadata; only 22/80/443 are open to the internet.
iptables -C DOCKER-USER -d 169.254.169.254 -j DROP 2>/dev/null || iptables -I DOCKER-USER -d 169.254.169.254 -j DROP
ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443/tcp && ufw --force enable

install -m 644 worker/deploy/storlytic-worker.service worker/deploy/storlytic-router.service /etc/systemd/system/
sed "s/{{BASE}}/${DEPLOY_BASE_DOMAIN}/g" worker/deploy/Caddyfile > /etc/caddy/Caddyfile
[ -f /opt/storlytic/.env ] || { echo "Create /opt/storlytic/.env (see worker/README.md), chmod 600, then: systemctl enable --now storlytic-worker storlytic-router && systemctl reload caddy"; exit 0; }
chmod 600 /opt/storlytic/.env && chown storlytic:storlytic /opt/storlytic/.env
systemctl daemon-reload && systemctl enable --now storlytic-worker storlytic-router && systemctl reload caddy
echo "Done. Check: systemctl status storlytic-worker storlytic-router"
