#!/bin/sh
# Relay restore: load a backup made by scripts/backup.sh into a database.
#
#   DATABASE_URL=postgres://… ./scripts/restore.sh backups/relay-<ts>.sql.gz --yes
#
# ⚠️  DESTRUCTIVE: this DROPS the target database's "public" schema and
# recreates it from the dump. Everything currently in the target database
# is lost. The --yes flag is required precisely so this can never run by
# accident; without it the script prints this warning and exits non-zero.
# The target is whatever DATABASE_URL points at (required — there is no
# default), so double-check the URL before you confirm.
set -eu

usage() {
  echo "usage: DATABASE_URL=<url> $0 <dump.sql.gz> --yes" >&2
}

DUMP=""
YES=0
for arg in "$@"; do
  case "$arg" in
    --yes) YES=1 ;;
    -*) echo "unknown flag: $arg" >&2; usage; exit 2 ;;
    *)
      if [ -z "$DUMP" ]; then DUMP="$arg"; else echo "unexpected argument: $arg" >&2; usage; exit 2; fi
      ;;
  esac
done

if [ -z "$DUMP" ]; then usage; exit 2; fi
if [ ! -f "$DUMP" ]; then echo "dump file not found: $DUMP" >&2; exit 1; fi
if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL is required (it names the database to overwrite)" >&2
  exit 1
fi
if [ "$YES" -ne 1 ]; then
  echo "REFUSING to restore without --yes." >&2
  echo "This would DROP and recreate the public schema of:" >&2
  echo "  $DATABASE_URL" >&2
  echo "from $DUMP, destroying its current contents. Re-run with --yes if that is really what you want." >&2
  exit 1
fi

echo "Restoring $DUMP into $DATABASE_URL"
echo "Dropping and recreating the public schema…"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public;"
gunzip -c "$DUMP" | psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q
echo "restore complete."
