#!/usr/bin/env bash
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y ca-certificates curl gnupg

if ! command -v node >/dev/null 2>&1 || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)'; then
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  chmod 0644 /etc/apt/keyrings/nodesource.gpg
  echo 'deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main' > /etc/apt/sources.list.d/nodesource.list
  apt-get update
  apt-get install -y nodejs
fi

if ! getent group food-mood >/dev/null; then groupadd --system food-mood; fi
if ! id food-mood >/dev/null 2>&1; then useradd --system --gid food-mood --home-dir /var/lib/food-mood --no-create-home --shell /usr/sbin/nologin food-mood; fi

install -d -o root -g root -m 0755 /opt/food-mood
install -d -o root -g food-mood -m 0750 /etc/food-mood
install -d -o food-mood -g food-mood -m 0700 /var/lib/food-mood
tar -xzf /tmp/food-mood-release.tar.gz -C /opt/food-mood
chown -R root:food-mood /opt/food-mood
find /opt/food-mood -type d -exec chmod 0750 {} +
find /opt/food-mood -type f -exec chmod 0640 {} +
chmod 0750 /opt/food-mood

install -o root -g food-mood -m 0640 /tmp/.env /etc/food-mood/food-mood.env
if [ ! -e /var/lib/food-mood/memory.jsonl ]; then
  if [ -f /opt/food-mood/memory.jsonl ]; then
    install -o food-mood -g food-mood -m 0600 /opt/food-mood/memory.jsonl /var/lib/food-mood/memory.jsonl
  else
    install -o food-mood -g food-mood -m 0600 /dev/null /var/lib/food-mood/memory.jsonl
  fi
fi

npm ci --omit=dev --prefix /opt/food-mood
chown -R root:food-mood /opt/food-mood
find /opt/food-mood -type d -exec chmod 0750 {} +
find /opt/food-mood -type f -exec chmod 0640 {} +

install -o root -g root -m 0644 /opt/food-mood/deploy/food-mood.service.example /etc/systemd/system/food-mood.service
sed -i "s|^ExecStart=.*|ExecStart=$(command -v node) /opt/food-mood/bot.js|" /etc/systemd/system/food-mood.service
systemd-analyze verify /etc/systemd/system/food-mood.service
systemctl daemon-reload
systemctl enable --now food-mood
rm -f /tmp/.env /tmp/food-mood-release.tar.gz

printf 'DEPLOY_OK\n'
node --version
systemctl is-enabled food-mood
systemctl is-active food-mood
stat -c 'env_permissions=%a env_owner=%U:%G' /etc/food-mood/food-mood.env
stat -c 'memory_permissions=%a memory_owner=%U:%G' /var/lib/food-mood/memory.jsonl
