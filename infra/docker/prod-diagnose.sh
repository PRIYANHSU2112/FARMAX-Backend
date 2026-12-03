#!/usr/bin/env sh
# READ-ONLY production diagnostics for the FarmX compose deployment.
# Run on the server from the backend folder (where docker-compose.prod.yml and .env live):
#   sh infra/docker/prod-diagnose.sh [requestId ...] > farmx-diagnose.txt 2>&1
# It changes nothing: no restarts, no migrations, no writes. Secrets are not printed.
set -u
PROJECT="${COMPOSE_PROJECT_NAME:-}"
if [ -z "$PROJECT" ]; then
  PROJECT=$(docker ps -a --filter "label=com.docker.compose.service=api-gateway" --format '{{.Label "com.docker.compose.project"}}' 2>/dev/null | head -n 1)
fi
if [ -n "$PROJECT" ]; then
  COMPOSE="docker compose -p $PROJECT -f docker-compose.prod.yml"
else
  COMPOSE="docker compose -f docker-compose.prod.yml"
fi

echo "== deployed commit"
git log -1 --format='%h %ci %s' 2>/dev/null || echo "(not a git checkout)"

echo
echo "== containers (status, restarts)"
$COMPOSE ps -a --format 'table {{.Name}}\t{{.State}}\t{{.Status}}'

echo
echo "== db-migrate (exit code + last 80 lines): a non-zero exit means later migrations never ran"
MIGRATE_CONTAINER=$($COMPOSE ps -aq db-migrate 2>/dev/null | head -n 1)
if [ -n "$MIGRATE_CONTAINER" ]; then
  docker inspect "$MIGRATE_CONTAINER" --format 'exit={{.State.ExitCode}} finished={{.State.FinishedAt}}' 2>/dev/null
  docker logs --tail 80 "$MIGRATE_CONTAINER" 2>&1
else
  echo "(db-migrate container not found)"
fi

PG_CONTAINER=$($COMPOSE ps -aq postgres 2>/dev/null | head -n 1)

echo
echo "== applied / failed migrations (read-only SELECT)"
if [ -n "$PG_CONTAINER" ]; then
  docker exec "$PG_CONTAINER" sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -A -F " | " -c "
    SELECT migration_name,
           CASE WHEN rolled_back_at IS NOT NULL THEN '"'"'ROLLED_BACK'"'"'
                WHEN finished_at IS NULL THEN '"'"'FAILED/INCOMPLETE'"'"'
                ELSE '"'"'ok'"'"' END AS state,
           left(regexp_replace(coalesce(logs, '"'"''"'"'), '"'"'\s+'"'"', '"'"' '"'"', '"'"'g'"'"'), 300) AS error
    FROM _prisma_migrations ORDER BY started_at;"'
else
  echo "(postgres container not found)"
fi

echo
echo "== do the failing endpoints' tables exist?"
if [ -n "$PG_CONTAINER" ]; then
  docker exec "$PG_CONTAINER" sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -A -c "
    SELECT t, to_regclass(t) IS NOT NULL AS exists FROM unnest(ARRAY[
      '"'"'categories'"'"','"'"'brands'"'"','"'"'products'"'"','"'"'product_lookups'"'"',
      '"'"'banners'"'"','"'"'banner_placements'"'"','"'"'farms'"'"'
    ]) AS t;"'
else
  echo "(postgres container not found)"
fi

echo
echo "== last errors per service"
for s in api-gateway product-service catalog-service farm-service auth-service; do
  echo "--- $s"
  cid=$($COMPOSE ps -aq "$s" 2>/dev/null | head -n 1)
  if [ -n "$cid" ]; then
    docker logs --tail 400 "$cid" 2>&1 | grep -iE '"level":(50|60)|error|exception|P20[0-9][0-9]|ECONNREFUSED|does not exist' | tail -15
  else
    echo "(container not found)"
  fi
done

if [ "$#" -gt 0 ]; then
  echo
  echo "== request ids"
  for id in "$@"; do
    echo "--- $id"
    for cid in $($COMPOSE ps -aq 2>/dev/null); do
      cname=$(docker inspect --format '{{.Name}}' "$cid" 2>/dev/null | sed 's|^/||')
      docker logs "$cid" 2>&1 | grep -F "$id" | sed "s/^/[$cname] /" | head -20
    done
  done
fi
