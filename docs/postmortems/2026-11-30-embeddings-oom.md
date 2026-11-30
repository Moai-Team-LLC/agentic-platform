# Postmortem: embeddings failed intermittently for six weeks (2026-10-19 → 2026-11-30)

## Summary

The `embeddings` service (ollama 0.5.7 serving bge-m3) could not load its model
whenever the `ollama serve` process had grown past ~650 MB: the model runner
(~1.4 GB) no longer fit the container's 2 GiB limit and the kernel killed it.
Mind's `kl_search` and `kl_ingest` then failed with "Failed to embed". The
container's healthcheck stayed green the whole time.

## Impact

- From 2026-10-19 to 2026-11-30: 518 embedding requests reached the service,
  163 (31 %) answered HTTP 500. Failures arrive in groups of six (one call plus
  Mind's retries): roughly 27 searches or ingests failed outright.
- 136 runner kills by the container's memory limit before the diagnosis, 23
  during it, and one by the host's own out-of-memory killer.
- On 2026-11-30 at 14:15–14:25 UTC the diagnosis reproduced the failure on
  production (model load/unload cycles; see Cause), causing a 10-minute outage
  of search and ingest until the container was restarted.

## Timeline (UTC)

| when | what |
|---|---|
| 2026-08-07 | `embeddings` container created with the model loaded on demand (`OLLAMA_KEEP_ALIVE=10m`), healthcheck `ollama list \| grep bge-m3` |
| 2026-10-19 05:53 | first runner kill by the 2 GiB limit; the healthcheck stays green |
| 2026-10-19 → 11-29 | kills on 12 different days, 6–24 per day |
| 2026-11-30 ~13:50 | found while deploying tenant isolation; container restarted by hand |
| 2026-11-30 14:15 | diagnosis reproduces the failure on production; restarted at 14:25 |
| 2026-11-30 | this fix |

## Cause

ollama 0.5.7 keeps about 56 MB in the `ollama serve` process after every model
load. Measured on production: five load/unload cycles took the server from
305 MB to 587 MB; 300 embedding requests with the model already loaded left it
flat (171 → 168 MB). With `OLLAMA_KEEP_ALIVE=10m` the model was unloaded after
every idle period and reloaded on the next request, so the server grew with
each reload until server plus runner exceeded 2 GiB: at the 13:33 kill the
server held 715 MB and the runner 1325 MB. Each failed reload was killed in
turn, so the service stayed broken until the Go runtime happened to return
memory or the container restarted.

The changelog from 0.5.7 to v0.40.19 lists leak fixes for images, Gemma 3 and
MLX, none for this case, so upgrading was not taken as the fix.

## Why nobody noticed for six weeks

- **The healthcheck could not go red.** `ollama list` asks the HTTP server
  which models exist on disk. A killed runner does not change that answer, so
  the check passed while every embedding failed. It had never been shown red.
- **Nothing read the signals that existed.** The kernel logged every kill and
  ollama logged every 500, but nothing alerted on either. The container log
  (no rotation, 620 MB, mostly healthcheck lines every 5 s) buried them.
- **Retries made it intermittent.** Mind retries embeddings, and between bad
  stretches calls succeeded; it looked like flakiness, not an outage.

## Fix

- `OLLAMA_KEEP_ALIVE=-1`: the model is loaded once per container start and
  stays resident (~1.6 GB), so the per-load growth no longer accumulates.
- `deploy/embeddings/probe.sh`: a real embedding of a short string. Exit 0 =
  vector, 1 = answered without a vector, 2 = no answer within 300 s. It is the
  healthcheck (every 30 s, red after 3 failures).
- `deploy/embeddings/entrypoint.sh`: a watchdog runs the same probe every 60 s
  and restarts `ollama serve` inside the container after 3 failed answers in a
  row, or 4 probes with no answer at all (a large ingest batch can keep the
  runner busy for minutes). A fresh server drops whatever the old one had
  accumulated. It restarts the process, not the container, on purpose: a
  container restart resets Docker's health status to `starting` with a fresh
  start period, so a failure that the restart cannot fix would never show as
  `unhealthy`. The first version of this change did restart the container, and
  the CI drill caught exactly that (status stuck at `starting`, 4 restarts).
  The watchdog (PID 1) therefore never exits on its own.
- OOM preference: the container runs with `oom_score_adj: -1000` and the
  watchdog starts the server at +1000, which the runner inherits. The second
  CI drill showed why: when the limit dropped under the resident 1.4 GB
  runner, Docker recorded two OOM kills and the container's own exit in the
  same second. Only the death of PID 1 ends a container, and the watchdog has
  no path that exits that fast, so the kernel most likely went on to kill it
  while the runner's memory was still being freed. The restart reset the
  status to `starting` again. Now the server or the runner is always the
  victim and the watchdog never is. Every step is logged as
  `embed-watchdog: …`.
- Log rotation: `json-file`, 10 MB × 3.
- `mem_limit` stays 2 GiB. The host has 3.9 GB and no swap; a larger limit
  would move the kill from this container to the host (one host-level kill on
  2026-11-30 already hit this runner while images were being built).

## What catches it now

- The healthcheck turns `unhealthy` within ~2 minutes of embeddings failing,
  and the watchdog restarts `ollama serve` within ~3–4 minutes. If that does
  not help, the status stays `unhealthy`; it is not reset by the restart.
- `tests/embeddings-drill.sh`, run by the `embeddings drill` workflow on every
  change to these files, recreates this incident on the real image and model
  (memory lowered below the runner's need) and passes only if the healthcheck
  goes red, the watchdog restarts the server, the status stays `unhealthy`
  with the container itself not restarted, and the service recovers once
  memory is back.
- The probe, watchdog, hung-server escalation (TERM, then KILL after 20 s) and
  the exact production error (`llama runner process has terminated: signal:
  killed`) were each shown red in a throwaway container before this change.

## Still open

- No alert reaches a person: `unhealthy` and the restart count are visible on
  the host only. A notifier is a separate change.
- ollama is two years behind. An upgrade needs an embedding-drift check against
  the stored vectors first.
- The 4 GB host runs without swap at ~82 % memory with the model resident.
