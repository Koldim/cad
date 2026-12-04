#!/bin/sh
# Postgres backup for CAD MVP.
# Local:  DATABASE_URL=... ./scripts/backup-postgres.sh
# Docker: docker compose -f docker-compose.prod.yml --profile backup run --rm backup
set -eu

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
OUT_DIR=${BACKUP_DIR:-./backups}
mkdir -p "$OUT_DIR"
FILE="$OUT_DIR/cad-$STAMP.sql.gz"

if [ -n "${DATABASE_URL:-}" ]; then
  # parse postgres://user:pass@host:port/db — use pg_dump with URL
  pg_dump "$DATABASE_URL" | gzip -c > "$FILE"
elif [ -n "${POSTGRES_HOST:-}" ]; then
  PGPASSWORD="${POSTGRES_PASSWORD:-cad}" pg_dump \
    -h "${POSTGRES_HOST:-postgres}" \
    -U "${POSTGRES_USER:-cad}" \
    -d "${POSTGRES_DB:-cad}" | gzip -c > "$FILE"
else
  # compose backup profile defaults
  PGPASSWORD="${POSTGRES_PASSWORD:-cad}" pg_dump \
    -h postgres \
    -U "${POSTGRES_USER:-cad}" \
    -d "${POSTGRES_DB:-cad}" | gzip -c > "$FILE"
fi

# keep last 14 backups (portable: no GNU xargs -r)
ls -1t "$OUT_DIR"/cad-*.sql.gz 2>/dev/null | tail -n +15 | while IFS= read -r old; do
  rm -f "$old"
done
echo "backup ok: $FILE"
