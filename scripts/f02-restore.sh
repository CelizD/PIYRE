#!/usr/bin/env bash
set -euo pipefail
# Explicit synthetic CI database only; never accept a production connection.
[[ "${PIYRE_MODE:-}" == sandbox && "${COLLECTION_LIVE:-}" == false && "${PAYOUT_LIVE:-}" == false ]]
[[ "${DATABASE_URL:-}" == postgresql://piyre_local:piyre_local_only@127.0.0.1:55432/piyre_sandbox ]]
mkdir -p artifacts/f02
sha256sum -c docs/F05_MIGRATIONS.sha256 | tee artifacts/f02/migrations.txt
dump=$(mktemp)
created=false
cleanup() {
  rm -f "$dump"
  if [[ "$created" == true ]]; then
    docker compose exec -T postgres dropdb -U piyre_local piyre_sandbox_restore
  fi
}
trap cleanup EXIT
docker compose exec -T postgres createdb -U piyre_local piyre_sandbox_restore
created=true
docker compose exec -T postgres pg_dump -U piyre_local -Fc piyre_sandbox > "$dump"
test -s "$dump"
sha256sum "$dump" | cut -d' ' -f1 > artifacts/f02/backup.sha256
docker compose exec -T postgres pg_restore -U piyre_local --exit-on-error --single-transaction -d piyre_sandbox_restore < "$dump"
pnpm exec tsx packages/db/src/restore-check.ts

