#!/usr/bin/env bash
# Pulls the latest code and restarts the app, but only when something changed.
# Run from cron every few minutes. No inbound access or deploy keys needed.
set -euo pipefail
DIR=/opt/train-tracker

# Cron runs this as root, but the checkout belongs to the service user, and
# git refuses to work in a repository owned by somebody else ("detected
# dubious ownership"). Without this the updater fails on its very first
# command, every time, and with cron's output discarded nobody finds out.
GIT="git -c safe.directory=$DIR -C $DIR"

# Anything that goes wrong should end up in the journal, not nowhere.
trap 'logger -t train-tracker "update FAILED at line $LINENO"' ERR

before=$($GIT rev-parse HEAD)
$GIT fetch --depth 1 --quiet origin main
after=$($GIT rev-parse origin/main)
[ "$before" = "$after" ] && exit 0

logger -t train-tracker "updating $before -> $after"
$GIT reset --hard --quiet origin/main
chown -R traintracker:traintracker "$DIR"
sudo -u traintracker npm --prefix "$DIR" ci --omit=dev --no-audit --no-fund >/dev/null
systemctl restart train-tracker
logger -t train-tracker "updated and restarted"
