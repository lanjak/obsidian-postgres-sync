#!/usr/bin/env bash
# Database tests: sql/schema.sql and tests/sql/*.test.sql in Postgres, then
# tests/integration/*.integration.ts against PostgREST on the same database.
#
# With DATABASE_URL set (a CI service), it uses that database. Without it,
# it starts a throwaway pgvector container. PostgREST always starts here,
# after the schema exists: PostgREST 16 exits when its first login fails.
# Containers are removed, with their volumes, on exit (also on failure).
set -euo pipefail
cd "$(dirname "$0")/.."

PG_IMAGE="${PGVECTOR_IMAGE:-pgvector/pgvector:pg17}"
PGRST_IMAGE="${POSTGREST_IMAGE:-postgrest/postgrest:v16.6}"
export NOTES_KEY="${NOTES_KEY:-integration-test-key}"

name="postgres-sync-dbtest-$$"
cleanup() {
  docker rm -f -v "${name}-rest" >/dev/null 2>&1 || true
  docker rm -f -v "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT
# Rootless podman cannot set an OOM score below the caller's own score.
oom_score="$(cat /proc/self/oom_score_adj 2>/dev/null || echo 0)"

if [[ -z "${DATABASE_URL:-}" ]]; then
  docker run --rm -d --name "$name" --oom-score-adj "$oom_score" -e POSTGRES_PASSWORD=test \
    -p 127.0.0.1::3000 "$PG_IMAGE" >/dev/null
  for _ in $(seq 1 60); do
    docker exec "$name" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1 && break
    sleep 1
  done
  docker cp sql "$name":/sql >/dev/null
  docker cp tests "$name":/tests >/dev/null
  run_psql() { docker exec -i "$name" psql -U postgres -h 127.0.0.1 -d postgres -v ON_ERROR_STOP=1 -q "$@"; }
  root=""
else
  run_psql() { psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q "$@"; }
  root="$PWD"
fi

# Schema plus the SQL tests, in a scratch database so the tests do not leave rows behind.
run_psql -c "create database sqltest"
if [[ -z "${DATABASE_URL:-}" ]]; then
  run_sqltest() { docker exec -i "$name" psql -U postgres -h 127.0.0.1 -d sqltest -v ON_ERROR_STOP=1 -q "$@"; }
else
  run_sqltest() { psql "${DATABASE_URL%/*}/sqltest" -v ON_ERROR_STOP=1 -q "$@"; }
fi
run_sqltest -f "${root}/sql/schema.sql" >/dev/null
for test_file in tests/sql/*.test.sql; do
  run_sqltest -f "${root}/${test_file}"
done

# The main database for PostgREST.
run_psql -f "${root}/sql/schema.sql" >/dev/null
run_psql -c "alter role authenticator with login password 'test'" \
  -c "update app_settings set bearer_token = '${NOTES_KEY}'"

pgrst_env=(-e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=web_anon -e PGRST_DB_PRE_REQUEST=public.check_bearer_token)
if [[ -z "${DATABASE_URL:-}" ]]; then
  docker run --rm -d --name "${name}-rest" --oom-score-adj "$oom_score" --network "container:${name}" \
    -e PGRST_DB_URI="postgres://authenticator:test@127.0.0.1:5432/postgres" "${pgrst_env[@]}" "$PGRST_IMAGE" >/dev/null
  port="$(docker port "$name" 3000/tcp | head -n1 | sed 's/.*://')"
else
  # The CI database listens on the host, so PostgREST uses the host network.
  port=3000
  docker run --rm -d --name "${name}-rest" --network host \
    -e PGRST_DB_URI="postgres://authenticator:test@127.0.0.1:5432/postgres" -e PGRST_SERVER_PORT="$port" "${pgrst_env[@]}" "$PGRST_IMAGE" >/dev/null
fi
export NOTES_URL="http://127.0.0.1:${port}"

for _ in $(seq 1 60); do
  [[ "$(curl -s -o /dev/null -w '%{http_code}' -H "X-Api-Key: ${NOTES_KEY}" "${NOTES_URL}/notes?limit=0" || true)" == "200" ]] && break
  sleep 1
done

node --import tsx --test tests/integration/*.integration.ts

# With enforcement on, a blind write through PostgREST fails with HTTP 426.
run_psql -c "update app_settings set require_sync_write = true"
status="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "X-Api-Key: ${NOTES_KEY}" -H "Content-Type: application/json" \
  -d '{"id":"00000000-0000-4000-a000-000000000001","path":"blind.md","content":"x","mtime":1}' "${NOTES_URL}/notes")"
if [[ "$status" != "426" ]]; then
  echo "expected HTTP 426 for a blind write with require_sync_write on, got $status" >&2
  exit 1
fi
echo "blind write rejected with HTTP 426"
