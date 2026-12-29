// mcp-edge: lets a remote MCP client (ChatGPT) reach the brain through
// Cloudflare Access and a Cloudflare Tunnel, with a narrower tool set than the
// brain's own clients get.
//
//   ChatGPT ─OAuth─> Cloudflare Access ─tunnel─> mcp-edge (127.0.0.1) ─> mind /mcp
//
// Per request the edge:
//   1. picks the route by Host (one route per tenant, each with its own token);
//   2. verifies the Access JWT (signature, aud of that route, expiry, email);
//   3. refuses JSON-RPC methods and tools outside policy.mjs, pins kl_ingest's
//      source type, and drops the client's own credentials;
//   4. forwards with the route's brain token and filters tools/list replies;
//   5. writes one audit line (no arguments, no content).
//
// Config: EDGE_CONFIG (default /etc/mcp-edge/routes.json), see routes.example.json.

import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { pathToFileURL } from "node:url"
import { createKeyStore, verifyAccessJwt } from "./access-jwt.mjs"
import { checkClientMessage, rewriteServerPayload, rewriteSse } from "./policy.mjs"

const MAX_BODY_BYTES = 1024 * 1024
const BUFFER_TIMEOUT_MS = 60 * 1000
const UPSTREAM_TIMEOUT_MS = 5 * 60 * 1000

const FORWARD_REQUEST_HEADERS = ["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id"]
const DROP_RESPONSE_HEADERS = new Set(["www-authenticate", "set-cookie", "content-length", "content-encoding", "transfer-encoding", "connection"])

const log = (fields) => process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), ...fields })}\n`)

/** Loads and validates the config; tokens are read from their own files. */
export const loadConfig = (path, readFile = (p) => readFileSync(p, "utf8")) => {
  const raw = JSON.parse(readFile(path))
  const fail = (msg) => {
    throw new Error(`mcp-edge config: ${msg}`)
  }
  const teamDomain = String(raw.accessTeamDomain ?? "").replace(/\/+$/u, "")
  if (!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/u.test(teamDomain)) fail("accessTeamDomain must be https://<team>.cloudflareaccess.com")
  const allowedEmails = (raw.allowedEmails ?? []).map((e) => String(e).trim().toLowerCase()).filter(Boolean)
  if (allowedEmails.length === 0) fail("allowedEmails is empty")
  const upstream = String(raw.upstream ?? "http://127.0.0.1:4390/mcp")
  if (!Array.isArray(raw.routes) || raw.routes.length === 0) fail("routes is empty")
  const routes = new Map()
  for (const r of raw.routes) {
    const host = String(r.host ?? "").toLowerCase()
    if (host === "") fail("route without host")
    const aud = Array.isArray(r.aud) ? r.aud.map(String) : [String(r.aud ?? "")]
    if (aud.some((a) => a === "")) fail(`route ${host}: aud is empty`)
    const token = readFile(String(r.tokenFile ?? "")).trim()
    if (token === "" || /\s/u.test(token)) fail(`route ${host}: token file is empty or malformed`)
    routes.set(host, { host, name: String(r.name ?? host), aud, token })
  }
  return {
    listenHost: String(raw.listenHost ?? "127.0.0.1"),
    listenPort: Number(raw.listenPort ?? 4395),
    issuer: teamDomain,
    certsUrl: `${teamDomain}/cdn-cgi/access/certs`,
    allowedEmails,
    upstream,
    routes,
    ratePerMinute: Number(raw.ratePerMinute ?? 120),
  }
}

/** Fixed-window limiter per route: enough to stop a runaway loop, not a fair queue. */
const createLimiter = (perMinute, now) => {
  const windows = new Map()
  return (key) => {
    const minute = Math.floor(now() / 60000)
    const w = windows.get(key)
    if (!w || w.minute !== minute) {
      windows.set(key, { minute, count: 1 })
      return true
    }
    w.count += 1
    return w.count <= perMinute
  }
}

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", (c) => {
      size += c.length
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("body too large"), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on("end", () => resolve(Buffer.concat(chunks)))
    req.on("error", reject)
  })

const sendJson = (res, status, body, extraHeaders = {}) => {
  if (res.headersSent) return
  res.writeHead(status, { "content-type": "application/json", ...extraHeaders })
  res.end(JSON.stringify(body))
}

const methodsOf = (payload) =>
  (Array.isArray(payload) ? payload : [payload]).map((m) => (m && typeof m.method === "string" ? m.method : "response"))

const toolOf = (payload) => {
  const m = (Array.isArray(payload) ? payload : [payload]).find((x) => x?.method === "tools/call")
  return m?.params?.name
}

/** Builds the request handler. Exported for tests (they inject fetch and clock). */
export const createHandler = ({ config, fetchImpl = fetch, now = () => Date.now(), keyStore, audit = log }) => {
  const keys = keyStore ?? createKeyStore({ certsUrl: config.certsUrl, fetchImpl, now })
  const allow = createLimiter(config.ratePerMinute, now)

  return async (req, res) => {
    const started = now()
    const host = String(req.headers.host ?? "").toLowerCase().replace(/:\d+$/u, "")
    const path = (req.url ?? "/").split("?")[0]
    const entry = { route: null, email: null, http: req.method, rpc: null, tool: null, decision: null, status: null }
    const finish = (status, decision) => {
      entry.status = status
      entry.decision = decision
      entry.ms = now() - started
      audit(entry)
    }

    if (path === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain" })
      res.end("ok")
      return
    }
    const route = config.routes.get(host)
    if (!route || (path !== "/mcp" && path !== "/mcp/")) {
      sendJson(res, 404, { error: "not found" })
      finish(404, "no-route")
      return
    }
    entry.route = route.name

    const jwt = await verifyAccessJwt({
      token: req.headers["cf-access-jwt-assertion"],
      keyStore: keys,
      issuer: config.issuer,
      audiences: route.aud,
      allowedEmails: config.allowedEmails,
      now,
    })
    if (!jwt.ok) {
      sendJson(res, 401, { error: "unauthorized" })
      finish(401, `deny-jwt:${jwt.reason}`)
      return
    }
    entry.email = jwt.email

    if (!allow(route.name)) {
      sendJson(res, 429, { error: "rate limited" }, { "retry-after": "60" })
      finish(429, "rate-limited")
      return
    }
    if (!["POST", "GET", "DELETE"].includes(req.method ?? "")) {
      sendJson(res, 405, { error: "method not allowed" }, { allow: "POST, GET, DELETE" })
      finish(405, "deny-http-method")
      return
    }

    let body
    let rewriteReply = false
    if (req.method === "POST") {
      let payload
      try {
        payload = JSON.parse((await readBody(req)).toString("utf8"))
      } catch (error) {
        const status = error?.status ?? 400
        sendJson(res, status, { jsonrpc: "2.0", id: null, error: { code: -32700, message: status === 413 ? "request too large" : "parse error" } })
        finish(status, "deny-body")
        return
      }
      entry.rpc = methodsOf(payload).join(",")
      entry.tool = toolOf(payload) ?? null
      const messages = Array.isArray(payload) ? payload : [payload]
      const checked = messages.map(checkClientMessage)
      const refused = checked.find((c) => !c.ok)
      if (refused) {
        sendJson(res, 200, Array.isArray(payload) ? checked.map((c) => (c.ok ? null : c.error)).filter(Boolean) : refused.error)
        finish(200, "deny-policy")
        return
      }
      const forwarded = checked.map((c) => c.message)
      body = JSON.stringify(Array.isArray(payload) ? forwarded : forwarded[0])
      rewriteReply = messages.some((m) => m?.method === "tools/list")
    }

    const headers = { authorization: `Bearer ${route.token}` }
    for (const name of FORWARD_REQUEST_HEADERS) {
      const v = req.headers[name]
      if (typeof v === "string") headers[name] = v
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS)
    res.on("close", () => {
      if (!res.writableFinished) controller.abort()
    })
    let upstream
    try {
      upstream = await fetchImpl(config.upstream, { method: req.method, headers, body, signal: controller.signal })
    } catch {
      clearTimeout(timer)
      sendJson(res, 502, { error: "brain unavailable" })
      finish(502, "upstream-error")
      return
    }

    if (upstream.status === 401 || upstream.status === 403) {
      // The brain refused the edge's own token (revoked or expired). Passing a
      // 401 back would send ChatGPT into a pointless OAuth retry against Access.
      clearTimeout(timer)
      await upstream.body?.cancel().catch(() => {})
      sendJson(res, 502, { error: "brain refused the edge credential" })
      finish(502, `upstream-auth-${upstream.status}`)
      return
    }

    const outHeaders = {}
    upstream.headers.forEach((value, name) => {
      if (!DROP_RESPONSE_HEADERS.has(name.toLowerCase())) outHeaders[name] = value
    })
    const contentType = upstream.headers.get("content-type") ?? ""

    try {
      if (rewriteReply && upstream.body) {
        let bufferTimer
        const text = await Promise.race([
          upstream.text(),
          new Promise((_, reject) => {
            bufferTimer = setTimeout(() => reject(new Error("buffer timeout")), BUFFER_TIMEOUT_MS)
          }),
        ]).finally(() => clearTimeout(bufferTimer))
        let out = text
        if (contentType.includes("text/event-stream")) {
          out = rewriteSse(text)
        } else if (contentType.includes("application/json")) {
          out = JSON.stringify(rewriteServerPayload(JSON.parse(text)))
        }
        res.writeHead(upstream.status, outHeaders)
        res.end(out)
      } else {
        res.writeHead(upstream.status, outHeaders)
        if (upstream.body) {
          for await (const chunk of upstream.body) {
            if (!res.write(chunk)) await new Promise((r) => res.once("drain", r))
          }
        }
        res.end()
      }
      finish(upstream.status, "allow")
    } catch {
      if (!res.headersSent) sendJson(res, 502, { error: "brain reply failed" })
      else res.destroy()
      finish(502, "upstream-stream-error")
    } finally {
      clearTimeout(timer)
    }
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const config = loadConfig(process.env.EDGE_CONFIG ?? "/etc/mcp-edge/routes.json")
  const server = createServer(createHandler({ config }))
  server.requestTimeout = 0
  server.headersTimeout = 30 * 1000
  server.listen(config.listenPort, config.listenHost, () => {
    log({ event: "listening", host: config.listenHost, port: config.listenPort, routes: [...config.routes.values()].map((r) => r.name) })
  })
  // Open SSE streams would keep close() waiting forever: give them 5 s.
  const stop = () => {
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 5000).unref()
  }
  process.on("SIGTERM", stop)
  process.on("SIGINT", stop)
}
