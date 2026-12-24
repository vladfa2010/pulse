#!/bin/sh
set -e
export DSH_HOME="${DSH_HOME:-/opt/dsh-trading}"
PROFILE="trading-web"
cd /app
if [ -d "$DSH_HOME/profiles/$PROFILE" ]; then
  node scripts/sync-profile-overrides.mjs --profile "$PROFILE" || true
else
  echo "[pulse-terminal] profile $PROFILE missing - run one-off setup (docs/hedge-fund.md)" >&2
fi
exec dsh --profile "$PROFILE" --port "${PORT:-8888}" --no-open
