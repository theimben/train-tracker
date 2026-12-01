#!/usr/bin/env bash
# First-time setup for the train tracker on a fresh Oracle Cloud VM
# (Ubuntu, Arm or x86). Run it once, as a user with sudo:
#
#   curl -fsSL https://raw.githubusercontent.com/theimben/train-tracker/main/deploy/setup.sh | bash
#
# Afterwards, put your Rail Data Marketplace credentials in
# /etc/train-tracker.env and start the service. The script tells you how.
set -euo pipefail

REPO=https://github.com/theimben/train-tracker
DIR=/opt/train-tracker
ENV_FILE=/etc/train-tracker.env
SERVICE=train-tracker

say() { printf '\n== %s\n' "$1"; }

say "Installing Node.js 22 and git"
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
sudo apt-get install -y git
node --version

say "Creating the service user"
id -u traintracker >/dev/null 2>&1 || sudo useradd --system --home "$DIR" --shell /usr/sbin/nologin traintracker

say "Fetching the app into $DIR"
if [ -d "$DIR/.git" ]; then
  sudo git -C "$DIR" fetch --depth 1 origin main
  sudo git -C "$DIR" reset --hard origin/main
else
  sudo rm -rf "$DIR"
  sudo git clone --depth 1 "$REPO" "$DIR"
fi
sudo chown -R traintracker:traintracker "$DIR"

say "Installing dependencies"
sudo -u traintracker npm --prefix "$DIR" ci --omit=dev --no-audit --no-fund

say "Setting up the credentials file"
if [ ! -f "$ENV_FILE" ]; then
  sudo tee "$ENV_FILE" >/dev/null <<'ENVEOF'
# Rail Data Marketplace credentials, from your subscription's Pub/Sub tab.
KAFKA_BROKERS=
KAFKA_TOPIC=
KAFKA_USERNAME=
KAFKA_PASSWORD=
KAFKA_GROUP_ID=
KAFKA_SASL_MECHANISM=plain
KAFKA_FROM_BEGINNING=true
PORT=3000
ENVEOF
  sudo chmod 600 "$ENV_FILE"
  echo "Created $ENV_FILE - fill it in before starting."
else
  echo "$ENV_FILE already exists, leaving it alone."
fi

say "Installing the service"
sudo cp "$DIR/deploy/train-tracker.service" /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable "$SERVICE"

say "Opening port 3000 in the VM firewall"
# Oracle's Ubuntu images drop everything except SSH, so this rule is needed as
# well as an ingress rule in the Oracle console (see DEPLOY.md).
if sudo iptables -C INPUT -p tcp --dport 3000 -j ACCEPT 2>/dev/null; then
  echo "rule already present"
else
  sudo iptables -I INPUT 6 -p tcp --dport 3000 -m state --state NEW -j ACCEPT
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y iptables-persistent || true
  sudo netfilter-persistent save || true
fi

say "Installing the auto-update timer"
sudo cp "$DIR/deploy/update.sh" /usr/local/bin/train-tracker-update
sudo chmod +x /usr/local/bin/train-tracker-update
echo "*/5 * * * * root /usr/local/bin/train-tracker-update >/dev/null 2>&1" | sudo tee /etc/cron.d/train-tracker >/dev/null

cat <<'DONE'

Setup finished.

Next:
  1. sudo nano /etc/train-tracker.env      and fill in the seven values
  2. sudo systemctl start train-tracker
  3. sudo systemctl status train-tracker   to check it is happy
  4. journalctl -u train-tracker -f        to watch the log

The app checks GitHub every five minutes and restarts itself when you push.
DONE
