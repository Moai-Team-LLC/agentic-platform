#!/usr/bin/env bash
#
# tests/embeddings-drill.sh — red/green drill for the embeddings service.
#
# Recreates the 2026-11-30 failure on the real image and model: the bge-m3
# runner is OOM-killed and cannot be reloaded. Passes only if
#   1. the service turns healthy with a real embedding,
#   2. the healthcheck turns RED (unhealthy) while embeddings fail,
#   3. the watchdog restarts `ollama serve` inside the container,
#   4. the status STAYS unhealthy after that restart (a container restart
#      would have reset it to "starting" and hidden the failure),
#   5. the service turns healthy again once memory is back.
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
EVENTS="$(mktemp)"
events_pid=""
t_red=""
dc() { docker compose -f "$ROOT/deploy/docker-compose.yml" --env-file "$ENV_FILE" -p "$P" "$@"; }

# Docker's own record of what happened, relative to the start of the red phase.
print_events() {
  [ -n "$t_red" ] || return 0
  echo "-- docker events (seconds after the red phase began)"
  while read -r t action; do
    echo "  +$((t - t_red))s ${action}"
  done < "$EVENTS"
}
# Which processes the kernel chose as OOM victims (the runner and the server
# are expected; the watchdog never).
print_victims() {
  local k
  k=$(sudo -n dmesg 2>/dev/null || dmesg 2>/dev/null)
  echo "-- kernel OOM victims (whole host, last 12)"
  grep -E 'Killed process [0-9]+ \(' <<<"$k" | sed -E 's/.*Killed process ([0-9]+) \(([^)]*)\).*/  \2 (pid \1)/' | tail -12
}
fail() {
  echo "DRILL FAILED: $*"
  if [ -n "${cid:-}" ]; then
    local h
    h=$(docker inspect -f '{{json .State.Health}}' "$cid")
    echo "${h:0:3000}"
    docker logs -t "$cid" 2>&1 | grep 'embed-watchdog:'
    print_events
    print_victims
  fi
  exit 1
}
cleanup() {
  [ -n "$events_pid" ] && kill "$events_pid" 2>/dev/null
  rm -f "$EVENTS"
  dc down -v --remove-orphans >/dev/null 2>&1
}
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
serve_restarted() {
  local logs
  logs=$(docker logs "$cid" 2>&1)
  grep -q 'embed-watchdog: embeddings unusable; restarting ollama serve' <<<"$logs"
}
oom_out=""
probe_shows_oom() {
  oom_out=$(probe)
  grep -q 'llama runner process has terminated: signal: killed' <<<"$oom_out"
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
adj=$(docker inspect -f '{{.HostConfig.OomScoreAdj}}' "$cid")
echo "container oom_score_adj: $adj"
[ "$adj" = "-1000" ] || fail "the watchdog can be chosen as an OOM victim (container oom_score_adj $adj)"

echo "== GREEN: real embedding"
wait_for 1200 "healthy (image + model pull + load)" is_healthy
out=$(probe); rc=$?
[ "$rc" -eq 0 ] || fail "probe rc=$rc on a healthy service: $out"
echo "probe rc=0"
docker top "$cid" -o pid,rss,comm | awk 'NR>1 {printf "  %s %d MB\n", $3, $2/1024}'
# OOM preference per process: the watchdog must be exempt, the server and its
# runner first in line.
init_pid=$(docker inspect -f '{{.State.Pid}}' "$cid")
procs=$(docker top "$cid" -o pid,args | awk 'NR>1')
serve_pid=$(awk '$2 ~ /ollama$/ && $3 == "serve" {print $1; exit}' <<<"$procs")
runner_pid=$(awk '$2 ~ /ollama_llama_server$/ {print $1; exit}' <<<"$procs")
for role in "watchdog:$init_pid:-1000" "server:$serve_pid:1000" "runner:$runner_pid:1000"; do
  IFS=: read -r name pid want <<<"$role"
  [ -n "$pid" ] || fail "no $name process found in: $procs"
  a=$(cat "/proc/$pid/oom_score_adj")
  echo "  $name (pid $pid) oom_score_adj=$a"
  [ "$a" = "$want" ] || fail "$name has oom_score_adj $a, expected $want"
done

echo "== RED: memory below the runner's need, as on 2026-11-30"
t_red=$(date +%s)
docker events --filter "container=$cid" \
  --format '{{.Time}} {{.Action}}{{with index .Actor.Attributes "exitCode"}} exit={{.}}{{end}}' > "$EVENTS" &
events_pid=$!
docker update --memory 600m --memory-swap 600m "$cid" >/dev/null || fail "docker update"
sleep 3
# The resident runner dies at once; the server may die with it (both carry
# oom_score_adj 1000), so the first answer is either a 500 or a refused connection.
out=$(probe); rc=$?
echo "probe rc=$rc: $out"
[ "$rc" -eq 1 ] || fail "probe should fail with rc=1 right after the limit drops (got $rc)"
wait_for 300 "healthcheck unhealthy" is_unhealthy
wait_for 600 "watchdog restarts ollama serve" serve_restarted
# The restarted server cannot load the runner either: the incident's own error.
wait_for 180 "the incident's error from the restarted server ('signal: killed')" probe_shows_oom
echo "probe: $oom_out"
sleep 20
[ "$(health)" = unhealthy ] || fail "status must stay unhealthy after the server restart (got $(health))"
[ "$(restarts)" -eq 0 ] || fail "the container itself restarted ($(restarts)); its health status was reset"
echo "ok: still unhealthy 20s after the server restart; container restarts: 0"
docker logs -t "$cid" 2>&1 | grep -m 8 'embed-watchdog:'

echo "== GREEN again: memory restored"
docker update --memory 2g --memory-swap 2g "$cid" >/dev/null || fail "docker update (restore)"
wait_for 900 "healthy after recovery" is_healthy
out=$(probe); rc=$?
[ "$rc" -eq 0 ] || fail "probe rc=$rc after recovery: $out"
print_events
print_victims
echo "DRILL PASSED: green -> red (unhealthy, server restarted, still unhealthy) -> green"
