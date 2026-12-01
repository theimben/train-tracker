#!/usr/bin/env bash
# Pulls the latest code and restarts the app, but only when something changed.
# Run from cron every few minutes. No inbound access or deploy keys needed.
set -euo pipefail
DIR=/opt/train-tracker

before=$(git -C "$DIR" rev-parse HEAD)
git -C "$DIR" fetch --depth 1 --quiet origin main
after=$(git -C "$DIR" rev-parse origin/main)
[ "$before" = "$after" ] && exit 0

logger -t train-tracker "updating $before -> $after"
git -C "$DIR" reset --hard --quiet origin/main
chown -R traintracker:traintracker "$DIR"
sudo -u traintracker npm --prefix "$DIR" ci --omit=dev --no-audit --no-fund >/dev/null
systemctl restart train-tracker
logger -t train-tracker "updated and restarted"
