#!/usr/bin/env bash
# Checks migration 014 (categories, merchants and gifts as a projection of the imports and the
# decision log) against a copy of the real database, without changing it: dumps
# finance_reports from the cluster (pg_dump, read-only, as the nightly backup does), restores it
# into a throwaway PostgreSQL in a temporary directory, and runs the dry run there
# (src/server/dry-run.ts): migrate, project, rebuild from the log, and compare each with what
# came before. Prints counts and transaction ids only, never what a transaction says. The copy
# is deleted on exit.
#
#   scripts/check-event-sourced-migration.sh
#
# Run it from a checkout of the branch to check, with its dependencies installed (`npm ci`).
# DUMP=/path/to/finance_reports.dump checks a dump file instead of taking one (a nightly one
# from /data/firefly/backups, say). KUBECTL overrides the kubectl command.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ "${INNER:-}" != 1 ]]; then
  WORK="$(mktemp -d /tmp/finreports-check.XXXXXX)"
  chmod 700 "$WORK"
  cleanup() {
    if [[ -f "$WORK/pg/postmaster.pid" ]]; then
      nix shell nixpkgs#postgresql_17 --command pg_ctl -D "$WORK/pg" -m immediate stop >/dev/null 2>&1 || true
    fi
    rm -rf "$WORK"
  }
  trap cleanup EXIT

  echo "== Building the server at $(git -C "$ROOT" rev-parse --short HEAD)"
  (cd "$ROOT" && npm run --silent build:server)

  if [[ -n "${DUMP:-}" ]]; then
    echo "== Using the dump $DUMP"
    cp "$DUMP" "$WORK/prod.dump"
  else
    echo "== Dumping finance_reports from firefly-postgresql-0 (read-only)"
    ${KUBECTL:-kubectl} -n firefly exec firefly-postgresql-0 -c postgresql -- \
      sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" exec pg_dump -U "$POSTGRES_USER" -d finance_reports --format=custom' \
      >"$WORK/prod.dump"
  fi
  echo "   $(du -h "$WORK/prod.dump" | cut -f1)"

  INNER=1 WORK="$WORK" ROOT="$ROOT" nix shell nixpkgs#postgresql_17 nixpkgs#nodejs_22 --command bash "$ROOT/scripts/check-event-sourced-migration.sh"
  exit $?
fi

# ---- Inside `nix shell`, with WORK set up. ----

echo "== Starting a throwaway PostgreSQL $(postgres --version | awk '{print $3}')"
initdb -D "$WORK/pg" -U postgres --auth=trust --no-sync -E UTF8 >/dev/null
pg_ctl -D "$WORK/pg" -l "$WORK/pg.log" -o "-c listen_addresses='' -k $WORK -c fsync=off" -w start >/dev/null
export PGHOST="$WORK" PGUSER=postgres PGDATABASE=chk
createdb chk
pg_restore --no-owner --no-privileges --exit-on-error -d chk "$WORK/prod.dump"

q() { psql --no-psqlrc -X -q -t -A -v ON_ERROR_STOP=1 -c "$1"; }
echo "   applied in production: $(q "SELECT string_agg(name, ' ' ORDER BY name) FROM schema_migration")"
q "SELECT format('   %s transactions (%s deleted), %s decision events, %s rules, %s categories',
     (SELECT count(*) FROM txn), (SELECT count(*) FROM txn WHERE deleted_at IS NOT NULL),
     (SELECT count(*) FROM decision_event), (SELECT count(*) FROM rule), (SELECT count(*) FROM category))"

echo
echo "== The dry run"
cd "$ROOT"
DATABASE_URL="postgresql:///chk?host=$WORK&user=postgres" node dist/server/server/dry-run.js --copy
