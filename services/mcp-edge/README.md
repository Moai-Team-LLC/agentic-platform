# mcp-edge

Lets ChatGPT (or another remote MCP client that speaks OAuth) use the brain
without opening the brain to the internet and without giving the client the
brain's full tool set.

```
ChatGPT ──OAuth──> Cloudflare Access ──tunnel──> mcp-edge (127.0.0.1:4395) ──> mind /mcp (127.0.0.1:4390)
```

- **Who may connect** is decided by Cloudflare Access: an Access application
  per hostname with Managed OAuth on, and a policy naming the allowed emails.
  ChatGPT runs the OAuth flow against Access; the brain never sees it.
- **The edge trusts nothing it cannot verify.** Every request must carry a
  `Cf-Access-Jwt-Assertion` that verifies against the team's keys, names the
  Access application of the requested host (`aud`), is current, and carries an
  allowed email. Otherwise 401, and the brain is not called.
- **One hostname = one tenant.** Each route holds its own brain token, minted
  for that tenant only. A JWT for one hostname does not open another.
- **Narrow tools** (`policy.mjs`): reading (`kl_search`, `kl_ask_global`,
  `kl_get_material`, `kl_graph_neighbors`, `kl_material_by_key`,
  `kl_read_source`, `kl_get_ingestion_status`, `mem_recall`) and writing new
  content (`kl_ingest`, `mem_write`). Everything else is refused, including
  `kl_forget`, `mem_forget`, `kl_upsert_source`, `kl_set_source_availability`
  and any tool the brain adds later. `kl_ingest` is filed under source type
  `chatgpt` and loses `trustTier`, so it cannot revise or outrank another
  integration's source.
- **ChatGPT asks before writes.** `tools/list` replies carry `readOnlyHint`;
  tools without it are treated by ChatGPT as write actions that need
  confirmation.
- **Audit.** One JSON line per request on stdout (route, email, JSON-RPC
  method, tool, decision, status, duration, queue wait). No arguments, no
  content.
- **Load cap.** At most `maxConcurrentCalls` (default 2) `tools/call` run in
  the brain at once, counted across all routes (they share one brain). Up to `maxQueuedCalls` (default 4) more wait, for at
  most `queueWaitMs` (default 30000); past that the caller gets a tool error
  saying the brain is busy, which the model reads and can retry. Handshakes and
  `tools/list` never wait. A call the client abandons keeps its slot until the
  brain finishes it, because the brain finishes it anyway: releasing early would
  let the next burst stack on top. `ratePerMinute` stays as a runaway-loop stop.

## Brain tokens

Mint one token per tenant inside the mind-server image, with its own
principal so everything ChatGPT writes is attributable (`materials.created_by`):

```
bun scripts/mint-token.ts --tenant <tenant uuid> --principal <new uuid> \
  --scopes knowledge:read,knowledge:write,memory:read,memory:write \
  --label chatgpt-<tenant> --ttl-days 365 --out /run/token
```

No admin scopes: even if the edge policy were bypassed, the brain itself
refuses `kl_forget` and `mem_forget`.

## Host setup

1. Cloudflare: a remotely managed tunnel whose ingress sends each hostname to
   `http://127.0.0.1:4395`; a proxied CNAME per hostname to the tunnel; an
   Access self-hosted application per hostname with **Managed OAuth** on and an
   Allow policy for the owner's email. Note each application's AUD tag.
2. Files in `/etc/mcp-edge/` as listed at the top of `docker-compose.yml`
   (`routes.json` from `routes.example.json`).
3. `docker compose -f services/mcp-edge/docker-compose.yml up -d`

## Tests

```
node --test services/mcp-edge/edge.test.mjs
```
