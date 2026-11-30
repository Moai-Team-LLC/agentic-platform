#!/usr/bin/env bash
# One REAL embedding against the local Ollama: proves the model runner can
# produce a vector right now, not just that the HTTP server is up.
#
# Exit codes — kept apart on purpose, "measured and bad" is not "could not measure":
#   0  the model returned a vector
#   1  Ollama answered without a vector (model missing, runner killed and not
#      reloadable, HTTP error), or refused the connection
#   2  no answer within EMBED_PROBE_TIMEOUT seconds (busy behind a large batch, or hung)
#
# Used by the container healthcheck and by the watchdog in entrypoint.sh.
# The image ships neither curl nor wget, so this speaks HTTP/1.0 over bash's /dev/tcp.
set -u

model="${EMBED_PROBE_MODEL:-bge-m3}"
port="${EMBED_PROBE_PORT:-11434}"
limit="${EMBED_PROBE_TIMEOUT:-300}"
body="{\"model\":\"${model}\",\"input\":\"embedding health probe\"}"

# The whole exchange runs under the limit, connect included: a hung server
# with a full accept backlog stalls connect() itself, not only the read.
# shellcheck disable=SC2016  # $1/$2 expand inside the child bash, by design
resp=$(timeout "${limit}" bash -c '
  exec 3<>"/dev/tcp/127.0.0.1/$1" || exit 99
  printf "POST /api/embed HTTP/1.0\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n%s" \
    "${#2}" "$2" >&3
  cat <&3
' probe "${port}" "${body}" 2>/dev/null)
rc=$?
if [ "${rc}" -eq 124 ]; then
  echo "probe: no answer from ${model} within ${limit}s"
  exit 2
fi
if [ "${rc}" -eq 99 ]; then
  echo "probe: cannot connect to 127.0.0.1:${port}"
  exit 1
fi

status_line=${resp%%$'\r'*}
case "${status_line}" in
  "HTTP/1."?" 200"*) ;;
  *)
    payload=${resp#*$'\r\n\r\n'}
    echo "probe: ${status_line:-empty response} ${payload:0:300}"
    exit 1
    ;;
esac
if grep -Eq '"embeddings":\[\[-?[0-9]' <<<"${resp}"; then
  exit 0
fi
echo "probe: HTTP 200 from ${model} without a vector"
exit 1
