#!/bin/sh
# Moves the database to the PostgreSQL major version of the db image (postgres:alpine, always the newest).
#
# A PostgreSQL data folder only works with the major version that created it. This script starts the old
# cluster with its own PostgreSQL version, dumps it, and restores the dump into a new cluster of the new
# version. The old cluster stays in the volume untouched, so checking out the previous commit and running
# docker compose up -d still goes back to it. It does nothing when no move is needed, and
# scripts/update.sh runs it on every update.
#
#   scripts/upgrade-db.sh
#
# Settings (environment variables, optional):
#   BACKUP_DIR   where the dump is written   (default: <repo>/backups)
#
# The app and worker are stopped while it runs. When it fails they stay stopped and db-check keeps the
# database from starting empty; fix the cause shown and run it again.

set -eu

PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"
export PATH

REPO_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$REPO_DIR"

BACKUP_DIR=${BACKUP_DIR:-$REPO_DIR/backups}

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }
fail() { log "ERROR: $*"; exit 1; }

# shellcheck disable=SC2046
set -- $(docker compose run --rm --no-deps -T db-check status) || fail "cannot read the database volume"
[ "$#" -eq 4 ] || fail "unexpected answer from db-check: $*"
new=$1 current=$2 older=$3 layout=$4

if [ "$current" = "$new" ]; then
  log "Database is on PostgreSQL $new. Nothing to move."
  exit 0
fi
if [ "$older" = - ]; then
  docker compose run --rm --no-deps -T db-check || fail "db-check failed"
  log "Database is on PostgreSQL $new. Nothing to move."
  exit 0
fi

log "Moving the database from PostgreSQL $older to PostgreSQL $new"

project=$(docker compose config | sed -n 's/^name: *//p' | head -n 1)
volume=$(docker volume ls -q --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.volume=pgdata")
[ -n "$volume" ] || fail "pgdata volume of project '$project' not found"

# shellcheck disable=SC2016,SC2046
set -- $(docker compose run --rm --no-deps -T --entrypoint sh db -c 'echo "$POSTGRES_USER $POSTGRES_DB"')
[ "$#" -eq 2 ] || fail "cannot read POSTGRES_USER and POSTGRES_DB"
pg_user=$1 pg_db=$2

wait_ready() {
  waited=0
  until docker exec "$1" pg_isready -q -h 127.0.0.1 -U "$pg_user" -d "$pg_db" 2>/dev/null; do
    [ "$waited" -ge 120 ] && fail "PostgreSQL in container $1 did not become ready"
    sleep 2
    waited=$((waited + 2))
  done
}

# --- Dump the old cluster with its own PostgreSQL version --------------------
old_container="$project-pg$older-upgrade"
trap 'docker rm -f "$old_container" >/dev/null 2>&1 || true' EXIT INT TERM

log "Stopping app, worker and db"
docker compose stop app worker db

if [ "$layout" = "legacy" ]; then mount=/var/lib/postgresql/data; else mount=/var/lib/postgresql; fi
docker rm -f "$old_container" >/dev/null 2>&1 || true
log "Starting PostgreSQL $older on the old data"
docker run -d --name "$old_container" --network none -v "$volume:$mount" "postgres:$older-alpine" >/dev/null \
  || fail "cannot start postgres:$older-alpine"
wait_ready "$old_container"

mkdir -p "$BACKUP_DIR"
dump="$BACKUP_DIR/music-$(date '+%Y%m%d-%H%M%S')-pg$older.sql.gz"
log "Dumping to $dump"
if ! docker exec "$old_container" pg_dump --clean --if-exists -U "$pg_user" "$pg_db" > "$dump.tmp"; then
  rm -f "$dump.tmp"
  fail "dump failed; the old data is untouched"
fi
gzip -c "$dump.tmp" > "$dump"
rm -f "$dump.tmp"
docker rm -f "$old_container" >/dev/null

# --- Restore into a new cluster ----------------------------------------------
# The postgres image refuses to create a new cluster while an older one is in the volume, but only when
# PGDATA is the default path. So the new cluster is created and filled in a temporary container that mounts
# the volume at /vol; afterwards the db service finds it at /var/lib/postgresql/<major>/docker and starts it.
# shellcheck disable=SC2016
pg_password=$(docker compose run --rm --no-deps -T --entrypoint sh db -c 'printf %s "$POSTGRES_PASSWORD"')
new_container="$project-pg$new-upgrade"
trap 'docker rm -f "$old_container" "$new_container" >/dev/null 2>&1 || true' EXIT INT TERM
docker rm -f "$new_container" >/dev/null 2>&1 || true
log "Starting PostgreSQL $new for the restore"
POSTGRES_PASSWORD="$pg_password" docker run -d --name "$new_container" --network none \
  -v "$volume:/vol" -e PGDATA="/vol/$new/docker" \
  -e POSTGRES_USER="$pg_user" -e POSTGRES_DB="$pg_db" -e POSTGRES_PASSWORD \
  "$(docker compose config --images db | head -n 1)" >/dev/null \
  || fail "cannot start PostgreSQL $new"
wait_ready "$new_container"

log "Restoring the dump"
gunzip -c "$dump" | docker exec -i "$new_container" \
  psql -q -v ON_ERROR_STOP=1 --single-transaction -U "$pg_user" -d "$pg_db" > /dev/null \
  || fail "restore failed; the old data is untouched and the dump is $dump"

# shellcheck disable=SC2016
docker exec "$new_container" sh -c 'echo "$PG_MAJOR" > /vol/.musicreleases-major'
docker rm -f "$new_container" >/dev/null
docker compose run --rm --no-deps -T db-check || fail "db-check still fails after the restore"
docker compose up -d --no-deps db

log "Database moved to PostgreSQL $new. The PostgreSQL $older data is still in the volume, and the dump is $dump"
