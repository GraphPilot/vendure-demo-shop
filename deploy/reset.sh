#!/usr/bin/env sh
# Resets the demo shop to its pristine state (database + assets).
#
#   deploy/reset.sh           restore the pg_dump snapshot from the seed volume (seconds)
#   deploy/reset.sh --fresh   re-populate from scratch and replace the snapshot (about a minute;
#                             needed after changing the seed, the superadmin credentials or
#                             upgrading Vendure)
#
# Stops server and worker during the reset (they cache channels and settings in memory) and
# starts them again afterwards, also when the reset fails.
# Env: ENV_FILE (default deploy/.env), COMPOSE_FILE (default deploy/compose.yaml).
# Nightly via cron, for example:
#   15 3 * * * cd /opt/vendure-demo-shop && deploy/reset.sh >> /var/log/vendure-demo-reset.log 2>&1
set -eu

cd "$(dirname "$0")/.."
ENV_FILE=${ENV_FILE:-deploy/.env}
export COMPOSE_FILE=${COMPOSE_FILE:-deploy/compose.yaml}

dc() { docker compose --env-file "$ENV_FILE" "$@"; }

echo "[$(date -u +%FT%TZ)] vendure-demo reset ${1:-} starting"
dc stop vendure-server vendure-worker
trap 'dc start vendure-server vendure-worker' EXIT

if [ "${1:-}" = "--fresh" ]; then
  dc run --rm vendure-reset node dist/prepare-server.js --fresh
else
  dc run --rm vendure-reset
fi
echo "[$(date -u +%FT%TZ)] vendure-demo reset done"
