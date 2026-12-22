#!/usr/bin/env bash
# Starts deploy/docker-compose.yml with already built images and checks that
# the API, worker and dashboard come up:
#
#   bash scripts/smoke-images.sh <image tag>
#
# Uses a temporary copy of deploy/ with generated secrets, its own Compose
# project and plain HTTP, and removes all of it afterwards.
set -euo pipefail

tag=${1:?usage: smoke-images.sh <image tag>}
port=${SMOKE_HTTP_PORT:-18088}
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
cp -r "$root/deploy" "$work/deploy"
secret() { od -An -N24 -tx1 /dev/urandom | tr -d ' \n'; }
sed -E "s|^(POSTGRES_PASSWORD\|S3_SECRET_ACCESS_KEY\|JWT_ACCESS_SECRET)=.*|\1=$(secret)|" \
  "$root/deploy/.env.example" | grep -vE '^(SHIPMAP_|HTTPS?_PORT=)' > "$work/deploy/.env"
cat >> "$work/deploy/.env" <<ENV
SHIPMAP_IMAGE_TAG=$tag
SHIPMAP_DOMAIN=http://localhost
SHIPMAP_STORAGE_DOMAIN=http://storage.localhost
SHIPMAP_URL=http://localhost:$port
SHIPMAP_STORAGE_URL=http://storage.localhost:$port
HTTP_PORT=$port
HTTPS_PORT=${SMOKE_HTTPS_PORT:-18443}
ENV

compose() {
  docker compose -p shipmap-smoke -f "$work/deploy/docker-compose.yml" --env-file "$work/deploy/.env" "$@"
}
finish() {
  status=$?
  if [ "$status" -ne 0 ]; then
    compose ps -a || true
    compose logs --no-color --tail 40 migrate api worker web || true
  fi
  compose down --volumes --timeout 5 > /dev/null 2>&1 || true
  rm -rf "$work"
  exit "$status"
}
trap finish EXIT

# `web` starts only once the migrations succeeded and the API is healthy.
compose up -d --no-build --quiet-pull
curl -fsS --retry 10 --retry-delay 1 --retry-all-errors "http://localhost:$port/readyz"
echo
curl -fsS "http://localhost:$port/" | grep -q '<div id="root">'
sleep 5
worker=$(docker inspect -f '{{.State.Status}} {{.RestartCount}}' "$(compose ps -aq worker)")
if [ "$worker" != 'running 0' ]; then
  echo "The worker is not running steadily: $worker" >&2
  exit 1
fi
echo "Images $tag: migrations, API, worker and dashboard are up."
