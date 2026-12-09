#!/bin/sh
# Relay backup: one timestamped, gzipped pg_dump of the Relay database.
#
# Where the database comes from (first match wins):
#   1. DATABASE_URL — used as-is (dev machines, the compose "backup"
#      service, this script's tests).
#   2. Docker Compose — when DATABASE_URL is unset, the dump is taken by
#      running pg_dump inside the compose "postgres" service, so running
#      this on the host next to docker-compose.yml just works.
#
# Output: $BACKUP_DIR/relay-<UTC timestamp>.sql.gz (BACKUP_DIR defaults to
# ./backups). Only the newest BACKUP_KEEP dumps are kept (default 14);
# older ones are pruned after a successful dump. Any failure exits
# non-zero and prunes nothing.
#
# Backups are plain pg_dump output, gzipped — keep them somewhere only you
# can read (they contain the whole hub: tasks, approvals, KB, OAuth state).
set -eu

BACKUP_DIR="${BACKUP_DIR:-./backups}"
BACKUP_KEEP="${BACKUP_KEEP:-14}"
POSTGRES_USER="${POSTGRES_USER:-relay}"
POSTGRES_DB="${POSTGRES_DB:-relay}"

mkdir -p "$BACKUP_DIR"
ts="$(date -u +%Y%m%dT%H%M%SZ)"
out="$BACKUP_DIR/relay-$ts.sql.gz"
tmp="$BACKUP_DIR/.relay-$ts.sql.tmp"

cleanup() { rm -f "$tmp"; }
trap cleanup EXIT

if [ -n "${DATABASE_URL:-}" ]; then
  pg_dump "$DATABASE_URL" > "$tmp"
else
  # Host path: dump through the compose postgres service.
  docker compose exec -T postgres pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" > "$tmp"
fi

gzip -c "$tmp" > "$out"
rm -f "$tmp"
trap - EXIT

# Prune: keep the newest BACKUP_KEEP dumps (ls -t is newest-first).
count=0
for f in $(ls -t "$BACKUP_DIR"/relay-*.sql.gz 2>/dev/null); do
  count=$((count + 1))
  if [ "$count" -gt "$BACKUP_KEEP" ]; then
    rm -f "$f"
  fi
done

echo "backup written: $out"
