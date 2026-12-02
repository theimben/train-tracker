#!/usr/bin/env bash
# First-time setup for the train tracker on a fresh Oracle Cloud VM.
# Works on Ubuntu/Debian and on Oracle Linux/RHEL, Arm or x86.
# Run it once, as a user with sudo:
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

# People reach the VM through Oracle Cloud Shell, and it is easy to run this
# there by mistake. Cloud Shell has no sudo and is not the machine you want.
if [ -n "${OCI_CS_USER_OCID:-}" ] || case "$(hostname)" in *cloudshell*) true;; *) false;; esac; then
  cat >&2 <<'WRONGPLACE'

This is Oracle Cloud Shell, not your VM.

Cloud Shell is only how you connect. SSH to the VM first:

    ssh -i YOUR_KEY_FILE ubuntu@YOUR_VM_IP      (or opc@ on Oracle Linux)

Your prompt will change to show the VM's name. Then run this script there.

WRONGPLACE
  exit 1
fi

if ! command -v sudo >/dev/null; then
  echo "No sudo on this machine, so this is probably not the VM. See above." >&2
  exit 1
fi

say "Working out which Linux this is"
if command -v apt-get >/dev/null; then
  PKG=apt
elif command -v dnf >/dev/null; then
  PKG=dnf
elif command -v yum >/dev/null; then
  PKG=yum
else
  echo "Unsupported Linux: no apt, dnf or yum found." >&2
  exit 1
fi
echo "using $PKG"

say "Installing Node.js 22 and git"
needs_node=1
if command -v node >/dev/null && [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge 20 ]; then
  needs_node=0
fi
case "$PKG" in
  apt)
    [ "$needs_node" = 1 ] && { curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -; sudo apt-get install -y nodejs; }
    sudo apt-get install -y git
    ;;
  dnf|yum)
    [ "$needs_node" = 1 ] && { curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo -E bash -; sudo "$PKG" install -y nodejs; }
    sudo "$PKG" install -y git
    ;;
esac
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
# Oracle's images drop everything except SSH, so this is needed as well as the
# ingress rule in the Oracle console (see DEPLOY.md). Oracle Linux uses
# firewalld; Ubuntu images use plain iptables.
if command -v firewall-cmd >/dev/null && sudo firewall-cmd --state >/dev/null 2>&1; then
  sudo firewall-cmd --permanent --add-port=3000/tcp
  sudo firewall-cmd --reload
  echo "opened via firewalld"
elif sudo iptables -C INPUT -p tcp --dport 3000 -j ACCEPT 2>/dev/null; then
  echo "iptables rule already present"
else
  # Insert above the catch-all REJECT/DROP that Oracle's images end the INPUT
  # chain with. Appending, or guessing a fixed position, puts the rule below it
  # where it never matches - the symptom is "No route to host" from outside.
  POS=$(sudo iptables -L INPUT -n --line-numbers \
        | awk '$2=="REJECT" || $2=="DROP" {print $1; exit}')
  if [ -n "$POS" ]; then
    sudo iptables -I INPUT "$POS" -p tcp --dport 3000 -m state --state NEW -j ACCEPT
  else
    sudo iptables -A INPUT -p tcp --dport 3000 -m state --state NEW -j ACCEPT
  fi
  if [ "$PKG" = apt ]; then
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y iptables-persistent || true
    sudo netfilter-persistent save || true
  else
    sudo "$PKG" install -y iptables-services || true
    sudo service iptables save 2>/dev/null || sudo iptables-save | sudo tee /etc/sysconfig/iptables >/dev/null || true
  fi
  echo "opened via iptables"
fi

say "Installing the auto-update timer"
sudo cp "$DIR/deploy/update.sh" /usr/local/bin/train-tracker-update
sudo chmod +x /usr/local/bin/train-tracker-update
# Send its output to the journal rather than /dev/null: a silent updater
# that has been failing since install looks exactly like one that works.
echo "*/5 * * * * root /usr/local/bin/train-tracker-update 2>&1 | logger -t train-tracker" \
  | sudo tee /etc/cron.d/train-tracker >/dev/null
sudo git config --global --add safe.directory "$DIR" 2>/dev/null || true

cat <<'DONE'

Setup finished.

Next:
  1. sudo nano /etc/train-tracker.env      and fill in the seven values
  2. sudo systemctl start train-tracker
  3. sudo systemctl status train-tracker   to check it is happy
  4. journalctl -u train-tracker -f        to watch the log

The app checks GitHub every five minutes and restarts itself when you push.
DONE
