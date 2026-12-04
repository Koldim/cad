#!/bin/sh
# One-shot Postgres backup (compose).
#   ./scripts/run-backup.sh
# Cron example (Sun 03:00 UTC), from the repo root:
#   0 3 * * 0 cd /path/to/app && ./scripts/run-backup.sh >> ./backups/cron.log 2>&1
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
cd "$ROOT"
docker compose -f docker-compose.prod.yml --profile backup run --rm backup
