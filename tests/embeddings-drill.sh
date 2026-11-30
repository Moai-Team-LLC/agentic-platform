#!/usr/bin/env bash
#
# tests/embeddings-drill.sh — red/green drill for the embeddings service.
#
# Recreates the 2026-11-30 failure on the real image and model: the bge-m3
# runner is OOM-killed and cannot be reloaded. Passes only if
#   1. the service turns healthy with a real embedding,
#   2. the healthcheck turns RED (unhealthy) while embeddings fail,
#   3. the watchdog stops the container and Docker restarts it,
#   4. the service turns healthy again once memory is back.
#
# Needs Docker with compose v2 and ~4 GB free RAM; pulls the image and ~1.2 GB
# model. Uses its own compose project ("embeddings-drill"), never a running stack.
#
#   EMBEDDINGS_HEALTH_INTERVAL=5s EMBEDDINGS_WATCHDOG_INTERVAL=45 \
#     bash tests/embeddings-drill.sh [env-file]
#
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${1:-/dev/null}"
P=embeddings-drill
dc() { docker compose -f "$ROOT/deploy/docker-compose.yml" --env-file "$ENV_FILE" -p "$P" "$@"; }

fail() {
  echo "DRILL FAILED: $*"
  if [ -n "${cid:-}" ]; then
    local h
    h=$(docker inspect -f '{{json .State.Health}}' "$cid")
    echo "${h:0:3000}"
    docker logs --tail 60 "$cid" 2>&1 | grep -v '\[GIN\]'
  fi
  exit 1
}
cleanup() { dc down -v --remove-orphans >/dev/null 2>&1; }
trap cleanup EXIT

health()   { docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$cid"; }
restarts() { docker inspect -f '{{.RestartCount}}' "$cid"; }
probe()    { docker exec "$cid" bash /opt/embed/probe.sh; }

# wait_for <seconds> <description> <command...>: polls every 2 s.
wait_for() {
  local limit=$1 what=$2 t0=$SECONDS
  shift 2
  until "$@"; do
    [ $((SECONDS - t0)) -ge "$limit" ] && fail "$what not reached within ${limit}s (health=$(health), restarts=$(restarts))"
    sleep 2
  done
  echo "ok: $what after $((SECONDS - t0))s"
}
is_healthy()   { [ "$(health)" = healthy ]; }
is_unhealthy() { [ "$(health)" = unhealthy ]; }
# Logs go to a variable first: `docker logs | grep -q` under pipefail can report
# the writer's SIGPIPE instead of the match.
watchdog_restarted() {
  local logs
  logs=$(docker logs "$cid" 2>&1)
  [ "$(restarts)" -ge 1 ] && grep -q 'embed-watchdog: embeddings unusable' <<<"$logs"
}

echo "== start embeddings alone"
dc up -d --no-deps embeddings || fail "compose up"
cid=$(dc ps -q embeddings)
[ -n "$cid" ] || fail "no container id"

echo "== configuration as deployed"
test_cmd=$(docker inspect -f '{{json .Config.Healthcheck.Test}}' "$cid")
log_cfg=$(docker inspect -f '{{json .HostConfig.LogConfig}}' "$cid")
keep=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$cid" | grep '^OLLAMA_KEEP_ALIVE=')
echo "healthcheck: $test_cmd"; echo "logging: $log_cfg"; echo "$keep"
grep -q 'probe.sh' <<<"$test_cmd" || fail "healthcheck does not run probe.sh"
grep -q '"max-size":"10m"' <<<"$log_cfg" || fail "log rotation missing"
[ "$keep" = "OLLAMA_KEEP_ALIVE=-1" ] || fail "model is not pinned"

echo "== GREEN: real embedding"
wait_for 1200 "healthy (image + model pull + load)" is_healthy
out=$(probe); rc=$?
[ "$rc" -eq 0 ] || fail "probe rc=$rc on a healthy service: $out"
echo "probe rc=0"
docker top "$cid" -o pid,rss,comm | awk 'NR>1 {printf "  %s %d MB\n", $3, $2/1024}'

echo "== RED: memory below the runner's need, as on 2026-11-30"
docker update --memory 600m --memory-swap 600m "$cid" >/dev/null || fail "docker update"
sleep 3
out=$(probe); rc=$?
echo "probe rc=$rc: $out"
[ "$rc" -eq 1 ] || fail "probe should fail with rc=1 while the runner cannot load (got $rc)"
grep -q 'signal: killed' <<<"$out" || fail "expected the OOM signature 'signal: killed'"
wait_for 300 "healthcheck unhealthy" is_unhealthy
wait_for 600 "watchdog stop + Docker restart" watchdog_restarted
docker logs "$cid" 2>&1 | grep -m 8 'embed-watchdog:'

echo "== GREEN again: memory restored"
docker update --memory 2g --memory-swap 2g "$cid" >/dev/null || fail "docker update (restore)"
wait_for 900 "healthy after recovery" is_healthy
out=$(probe); rc=$?
[ "$rc" -eq 0 ] || fail "probe rc=$rc after recovery: $out"
echo "DRILL PASSED: green -> red (unhealthy, restarts=$(restarts)) -> green"
