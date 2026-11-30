#!/usr/bin/env bash
# Ollama with the embedding model pinned in memory, plus a watchdog that
# restarts `ollama serve` when real embeddings stop working.
#
# Why (docs/postmortems/2026-11-30-embeddings-oom.md): ollama 0.5.7 keeps
# ~56 MB in `ollama serve` after every model load. With the model unloaded on
# idle, each reload grew the server until the bge-m3 runner (~1.4 GB) no longer
# fit the container limit; the kernel killed every reload and embeddings failed
# for weeks while the old healthcheck (`ollama list`) stayed green.
#   - OLLAMA_KEEP_ALIVE=-1 (compose) loads the model once per server start.
#   - Every EMBED_WATCHDOG_INTERVAL seconds the watchdog makes a real embedding
#     (probe.sh). After EMBED_WATCHDOG_MAX_FAILED failed answers in a row, or
#     EMBED_WATCHDOG_MAX_SILENT probes in a row with no answer at all, it
#     restarts `ollama serve` inside the container, which drops whatever the
#     old server had accumulated. Unanswered probes get a larger allowance
#     because a single large ingest batch can keep the runner busy for minutes.
#   - This script (PID 1) never exits on its own. A container restart resets
#     Docker's health status to "starting" with a fresh start period, so a
#     failure that a restart cannot fix would never show as "unhealthy".
#   - For the same reason the kernel must never pick this script as an OOM
#     victim: compose sets the container's oom_score_adj to -1000, and the
#     server is started with +1000, which its runner inherits. Under memory
#     pressure the server or the runner dies, the watchdog sees it and the
#     health status counts it.
#   - Every failure and every restart is logged with the prefix "embed-watchdog:".
set -u

probe=/opt/embed/probe.sh
model="${EMBED_PROBE_MODEL:-bge-m3}"
interval="${EMBED_WATCHDOG_INTERVAL:-60}"
max_failed="${EMBED_WATCHDOG_MAX_FAILED:-3}"
max_silent="${EMBED_WATCHDOG_MAX_SILENT:-4}"
serve=""

log() { echo "embed-watchdog: $*"; }

# TERM first; a hung server may never act on it, so KILL after 20 s.
stop_serve() {
  [ -n "${serve}" ] || return 0
  kill -TERM "${serve}" 2>/dev/null
  (sleep 20 && kill -KILL "${serve}" 2>/dev/null && echo "embed-watchdog: serve ignored TERM for 20s, killed") &
  local killer=$!
  wait "${serve}" 2>/dev/null
  kill "${killer}" 2>/dev/null
  serve=""
}

start_serve() {
  # shellcheck disable=SC2016  # runs in the child shell, which then becomes the server
  bash -c 'echo 1000 > /proc/self/oom_score_adj || echo "embed-watchdog: cannot raise the server oom_score_adj"; exec ollama serve' &
  serve=$!
  local t0=${SECONDS}
  until ollama list >/dev/null 2>&1; do
    if ! kill -0 "${serve}" 2>/dev/null; then
      log "ollama serve exited during start"
      stop_serve
      return 1
    fi
    if [ $((SECONDS - t0)) -ge 120 ]; then
      log "ollama serve did not answer within 120s"
      stop_serve
      return 1
    fi
    sleep 1
  done
}

# The model lives on the volume; pull it only when it is missing (first start,
# or an earlier pull that failed).
ensure_model() {
  ollama show "${model}" >/dev/null 2>&1 && return 0
  log "pulling ${model}"
  ollama pull "${model}" >/dev/null || log "pull of ${model} failed; the probe decides whether it is usable"
}

trap 'stop_serve; exit 0' TERM INT

start_serve && ensure_model

failed=0
silent=0
restarts=0
degraded=0
while true; do
  # Outer limit too: the probe bounds itself, this guards the guard.
  out=$(timeout $(( ${EMBED_PROBE_TIMEOUT:-300} + 30 )) bash "${probe}" 2>&1)
  rc=$?
  [ "${rc}" -eq 124 ] && out="probe itself did not finish" && rc=2
  case "${rc}" in
    0)
      if [ "${degraded}" -eq 1 ]; then
        log "probe ok again (server restarts in this container: ${restarts})"
      fi
      failed=0
      silent=0
      degraded=0
      ;;
    2)
      silent=$((silent + 1))
      degraded=1
      log "probe unanswered (${silent}/${max_silent}): ${out}"
      ;;
    *)
      failed=$((failed + 1))
      silent=0
      degraded=1
      log "probe failed (${failed}/${max_failed}): ${out}"
      ;;
  esac
  if [ "${failed}" -ge "${max_failed}" ] || [ "${silent}" -ge "${max_silent}" ]; then
    restarts=$((restarts + 1))
    log "embeddings unusable; restarting ollama serve (restart ${restarts} in this container)"
    stop_serve
    start_serve && ensure_model
    failed=0
    silent=0
  fi
  sleep "${interval}" &
  wait $!
done
