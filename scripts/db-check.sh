#!/bin/sh
# Runs in the db-check service: the postgres image the db service uses, with the pgdata volume at
# /var/lib/postgresql. A PostgreSQL data folder only works with the major version that created it, so when
# postgres:alpine moves to a new major version the db service would start an empty new database while the
# real data sits in the old one. This check stops that: db only starts once the data has been moved
# (scripts/upgrade-db.sh does that).
#
#   db-check.sh          exit 0 when db can start, 1 when scripts/upgrade-db.sh must run first
#   db-check.sh status   print "<image major> <major in use> <older major> <older layout>" (- when none)
set -eu

root=/var/lib/postgresql
marker="$root/.musicreleases-major"
new="$PG_MAJOR"
current=$(cat "$marker" 2>/dev/null || echo -)

# Find the newest cluster in the volume that is not the image's major version.
#   legacy:  data directly in the volume root (images before PostgreSQL 18 mounted it at .../data)
#   current: data in <major>/docker (PostgreSQL 18 and newer)
older=-
layout=-
if [ -f "$root/PG_VERSION" ]; then
  older=$(cat "$root/PG_VERSION")
  layout=legacy
fi
for version_file in "$root"/*/docker/PG_VERSION; do
  [ -f "$version_file" ] || continue
  major=$(cat "$version_file")
  [ "$major" = "$new" ] && continue
  if [ "$older" = - ] || [ "$major" -gt "$older" ]; then
    older="$major"
    layout=current
  fi
done

if [ "${1:-}" = "status" ]; then
  echo "$new $current $older $layout"
  exit 0
fi

[ "$current" = "$new" ] && exit 0

if [ "$older" = - ]; then
  # Nothing older to move: a new install, or the volume only has this major version.
  echo "$new" > "$marker"
  exit 0
fi

echo "The database is on PostgreSQL $older, but the db image is PostgreSQL $new." >&2
echo "Run scripts/upgrade-db.sh to move the data (scripts/update.sh does this for you), then: docker compose up -d" >&2
exit 1
