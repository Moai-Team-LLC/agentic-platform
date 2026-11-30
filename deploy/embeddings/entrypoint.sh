#!/usr/bin/env bash
# Ollama with the embedding model pinned in memory, plus a watchdog that
# restarts the container when real embeddings stop working.
#
# Why (docs/postmortems/2026-11-30-embeddings-oom.md): ollama 0.5.7 keeps
# ~56 MB in `ollama serve` after every model load. With the model unloaded on
# idle, each reload grew the server until the bge-m3 runner (~1.4 GB) no longer
# fit the container limit; the kernel killed every reload and embeddings failed
# for weeks while the old healthcheck (`ollama list`) stayed green.
#   - OLLAMA_KEEP_ALIVE=-1 (compose) loads the model once per container start.
#   - Every EMBED_WATCHDOG_INTERVAL seconds the watchdog makes a real embedding
#     (probe.sh). After EMBED_WATCHDOG_MAX_FAILED failed answers in a row, or
#     EMBED_WATCHDOG_MAX_SILENT probes in a row with no answer at all, it stops
#     `ollama serve`: the container exits and Docker's restart policy brings it
#     back with a fresh server. Unanswered probes get a larger allowance because
#     a single large ingest batch can keep the runner busy for minutes.
#   - Every failure and every restart is logged with the prefix "embed-watchdog:".
set -u

probe=/opt/embed/probe.sh
model="${EMBED_PROBE_MODEL:-bge-m3}"
interval="${EMBED_WATCHDOG_INTERVAL:-60}"
max_failed="${EMBED_WATCHDOG_MAX_FAILED:-3}"
max_silent="${EMBED_WATCHDOG_MAX_SILENT:-4}"

log() { echo "embed-watchdog: $*"; }

# TERM first; a hung server may never act on it, so KILL after 20 s.
stop_serve() {
  kill -TERM "${serve}" 2>/dev/null
  (sleep 20 && kill -KILL "${serve}" 2>/dev/null && echo "embed-watchdog: serve ignored TERM for 20s, killed") &
  local killer=$!
  wait "${serve}"
  kill "${killer}" 2>/dev/null
}

ollama serve &
serve=$!
trap 'stop_serve; exit 0' TERM INT

until ollama list >/dev/null 2>&1; do
  if ! kill -0 "${serve}" 2>/dev/null; then
    wait "${serve}"
    log "ollama serve exited during startup ($?)"
    exit 1
  fi
  sleep 1
done
ollama pull "${model}" || log "pull of ${model} failed; the probe decides whether it is usable"

failed=0
silent=0
while kill -0 "${serve}" 2>/dev/null; do
  # Outer limit too: the probe bounds itself, this guards the guard.
  out=$(timeout $(( ${EMBED_PROBE_TIMEOUT:-300} + 30 )) bash "${probe}" 2>&1)
  rc=$?
  [ "${rc}" -eq 124 ] && out="probe itself did not finish" && rc=2
  case "${rc}" in
    0)
      if [ $((failed + silent)) -gt 0 ]; then
        log "probe ok again after ${failed} failed and ${silent} unanswered"
      fi
      failed=0
      silent=0
      ;;
    2)
      silent=$((silent + 1))
      log "probe unanswered (${silent}/${max_silent}): ${out}"
      ;;
    *)
      failed=$((failed + 1))
      silent=0
      log "probe failed (${failed}/${max_failed}): ${out}"
      ;;
  esac
  if [ "${failed}" -ge "${max_failed}" ] || [ "${silent}" -ge "${max_silent}" ]; then
    log "embeddings unusable; stopping ollama serve so Docker restarts the container"
    stop_serve
    exit 1
  fi
  sleep "${interval}" &
  wait $!
done
wait "${serve}"
log "ollama serve exited ($?)"
exit 1
