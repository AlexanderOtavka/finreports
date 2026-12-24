#!/usr/bin/env bash
# The app on the sample data, to look at and click through: a throwaway PostgreSQL, the built
# server with BACKEND=sample and the dev login bypass, at http://localhost:${PORT:-8099}/reports/.
# Ctrl-C (or SIGTERM) stops both and deletes the database.
#
#   nix develop -c scripts/dev-sample.sh          # builds first if there is no build
#   BUILD=1 nix develop -c scripts/dev-sample.sh  # rebuilds first
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
port="${PORT:-8099}"
cd "$root"

if [[ -n "${BUILD:-}" || ! -f dist/server/server/main.js || ! -f dist/web/index.html ]]; then
  npm run build >&2
fi

pg="$(mktemp -d "${TMPDIR:-/tmp}/finreports-dev-XXXXXX")"
pg_port="$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
initdb -D "$pg/data" -U postgres --auth=trust --no-sync >/dev/null
pg_ctl -D "$pg/data" -l "$pg/log" -o "-k $pg -p $pg_port -h 127.0.0.1 -c fsync=off" -w start >/dev/null
stop() {
  pg_ctl -D "$pg/data" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$pg"
}
trap stop EXIT
trap 'exit 130' INT TERM

echo "finreports on the sample data: http://localhost:$port/reports/" >&2
NODE_ENV=development BACKEND=sample DEV_AUTH_BYPASS=i-understand-this-disables-login \
  DATABASE_URL="postgresql://postgres@127.0.0.1:$pg_port/postgres" PORT="$port" HOST="${HOST:-127.0.0.1}" \
  node dist/server/server/main.js
