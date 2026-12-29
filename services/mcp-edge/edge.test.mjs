// Run: node --test services/mcp-edge/edge.test.mjs
import assert from "node:assert/strict"
import { generateKeyPairSync, sign } from "node:crypto"
import { once } from "node:events"
import { createServer, request as httpRequest } from "node:http"
import { test } from "node:test"
import { createKeyStore, verifyAccessJwt } from "./access-jwt.mjs"
import { createHandler, loadConfig } from "./edge.mjs"
import { checkClientMessage, filterToolList, rewriteSse, rewriteToolArguments } from "./policy.mjs"

const TEAM = "https://team-x.cloudflareaccess.com"
const AUD_P = "aud-personal"
const AUD_W = "aud-work"
const EMAIL = "owner@example.com"

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
const other = generateKeyPairSync("rsa", { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }

const makeJwt = (claims = {}, { kid = "k1", alg = "RS256", key = privateKey } = {}) => {
  const now = Math.floor(Date.now() / 1000)
  const header = Buffer.from(JSON.stringify({ alg, kid, typ: "JWT" })).toString("base64url")
  const payload = Buffer.from(
    JSON.stringify({ iss: TEAM, aud: [AUD_P], email: EMAIL, iat: now, exp: now + 600, ...claims }),
  ).toString("base64url")
  const sig = sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), key).toString("base64url")
  return `${header}.${payload}.${sig}`
}

const certsFetch = async () => new Response(JSON.stringify({ keys: [jwk] }), { headers: { "content-type": "application/json" } })

const verifyWith = (token, extra = {}) =>
  verifyAccessJwt({
    token,
    keyStore: createKeyStore({ certsUrl: `${TEAM}/cdn-cgi/access/certs`, fetchImpl: certsFetch }),
    issuer: TEAM,
    audiences: [AUD_P],
    allowedEmails: [EMAIL],
    ...extra,
  })

// ── Access JWT ────────────────────────────────────────────────────────────
test("a valid Access JWT for this application is accepted", async () => {
  assert.deepEqual(await verifyWith(makeJwt()), { ok: true, email: EMAIL })
})

for (const [label, token, reason] of [
  ["missing", undefined, "missing"],
  ["wrong audience", () => makeJwt({ aud: [AUD_W] }), "audience"],
  ["expired", () => makeJwt({ exp: Math.floor(Date.now() / 1000) - 3600 }), "expired"],
  ["wrong issuer", () => makeJwt({ iss: "https://evil.cloudflareaccess.com" }), "issuer"],
  ["email not allowed", () => makeJwt({ email: "someone@example.com" }), "email"],
  ["no email (service token)", () => makeJwt({ email: undefined, common_name: "svc" }), "email"],
  ["signed by another key", () => makeJwt({}, { key: other.privateKey }), "signature"],
  ["unknown kid", () => makeJwt({}, { kid: "nope" }), "kid"],
  ["alg none", () => makeJwt({}, { alg: "none" }), "alg"],
]) {
  test(`Access JWT refused: ${label}`, async () => {
    const t = typeof token === "function" ? token() : token
    const r = await verifyWith(t)
    assert.equal(r.ok, false)
    assert.equal(r.reason, reason)
  })
}

test("a tampered payload fails the signature", async () => {
  const [h, , s] = makeJwt().split(".")
  const forged = Buffer.from(JSON.stringify({ iss: TEAM, aud: [AUD_P], email: EMAIL, exp: 9e9 })).toString("base64url")
  const r = await verifyWith(`${h}.${forged}.${s}`)
  assert.equal(r.reason, "signature")
})

// ── policy ────────────────────────────────────────────────────────────────
test("delete, source and unknown tools are refused; read and write tools pass", () => {
  for (const name of ["kl_forget", "mem_forget", "kl_upsert_source", "kl_set_source_availability", "kl_compile_skill", "kl_signal", "hitl_respond", "brand_new_tool"]) {
    const r = checkClientMessage({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: {} } })
    assert.equal(r.ok, false, `${name} must be refused`)
    assert.equal(r.error.id, 7)
  }
  const allowed = ["kl_search", "kl_ask_global", "kl_get_material", "mem_recall", "kl_ingest", "mem_write"]
  for (const name of allowed) {
    assert.equal(checkClientMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }).ok, true, name)
  }
  assert.equal(checkClientMessage({ jsonrpc: "2.0", id: 2, method: "sampling/createMessage" }).ok, false)
  assert.equal(checkClientMessage({ jsonrpc: "2.0", method: "notifications/initialized" }).ok, true)
})

test("kl_ingest cannot revise another integration's source or raise trust", () => {
  const out = rewriteToolArguments("kl_ingest", {
    title: "t",
    text: "x",
    trustTier: 100,
    source: { sourceType: "granola", externalId: "meeting-1", connectionId: "default", knowledgeType: "canonical" },
  })
  assert.deepEqual(out, { title: "t", text: "x", source: { sourceType: "chatgpt", externalId: "meeting-1", knowledgeType: "canonical" } })
  assert.deepEqual(rewriteToolArguments("kl_ingest", { title: "t", text: "x" }), { title: "t", text: "x" })
  assert.deepEqual(rewriteToolArguments("kl_search", { trustTier: 5 }), { trustTier: 5 })
})

const TOOLS = {
  tools: [
    { name: "kl_search", inputSchema: {} },
    { name: "kl_forget", inputSchema: {} },
    { name: "kl_ingest", inputSchema: {}, annotations: { title: "Ingest" } },
    { name: "kl_upsert_source", inputSchema: {} },
    { name: "mem_forget", inputSchema: {} },
  ],
}

test("tools/list keeps only allowed tools and marks read vs write", () => {
  const out = filterToolList(TOOLS)
  const names = out.tools.map((t) => t.name)
  assert.deepEqual(names, ["kl_search", "kl_ingest"], `got: ${names.join(", ")}`)
  assert.equal(out.tools[0].annotations.readOnlyHint, true)
  assert.equal(out.tools[1].annotations.readOnlyHint, false)
  assert.equal(out.tools[1].annotations.destructiveHint, false)
  assert.equal(out.tools[1].annotations.title, "Ingest")
})

test("SSE replies are rewritten event by event", () => {
  const sse = `event: message\nid: 1\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: TOOLS })}\n\n`
  const out = rewriteSse(sse)
  assert.match(out, /^event: message\nid: 1\ndata: /u)
  const data = JSON.parse(out.split("data: ")[1])
  assert.deepEqual(data.result.tools.map((t) => t.name), ["kl_search", "kl_ingest"])
})

// ── the handler end to end, with a fake brain ─────────────────────────────
const startEdge = async ({ brain }) => {
  const config = loadConfig("routes.json", (p) =>
    p === "routes.json"
      ? JSON.stringify({
          accessTeamDomain: TEAM,
          allowedEmails: [EMAIL.toUpperCase()],
          upstream: "http://brain.test/mcp",
          ratePerMinute: 1000,
          routes: [
            { name: "personal", host: "p.example.com", aud: AUD_P, tokenFile: "p.token" },
            { name: "work", host: "w.example.com", aud: AUD_W, tokenFile: "w.token" },
          ],
        })
      : { "p.token": "tok-personal\n", "w.token": "tok-work" }[p],
  )
  const calls = []
  const audit = []
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith("/cdn-cgi/access/certs")) return certsFetch()
    calls.push({ url: String(url), init })
    return brain(init)
  }
  const server = createServer(createHandler({ config, fetchImpl, audit: (e) => audit.push(e) }))
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const port = server.address().port
  // fetch() will not send a custom Host header, so the tests speak node:http.
  const call = ({ method = "POST", host, path = "/mcp", headers = {}, body }) =>
    new Promise((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, method, path, agent: false, headers: { host, ...headers } }, (res) => {
        const chunks = []
        res.on("data", (c) => chunks.push(c))
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          resolve({ status: res.statusCode, headers: { get: (n) => res.headers[n.toLowerCase()] ?? null }, json: async () => JSON.parse(text) })
        })
      })
      req.on("error", reject)
      if (body !== undefined) req.write(body)
      req.end()
    })
  const post = (host, body, headers = {}) =>
    call({ host, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) })
  return { server, calls, audit, post, call }
}

const jsonBrain = (result) => async () =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { headers: { "content-type": "application/json", "mcp-session-id": "s1" } })

test("no Access JWT: 401 and the brain is never called", async () => {
  const e = await startEdge({ brain: jsonBrain({}) })
  try {
    const r = await e.post("p.example.com", { jsonrpc: "2.0", id: 1, method: "tools/list" })
    assert.equal(r.status, 401)
    assert.equal(e.calls.length, 0)
  } finally {
    e.server.close()
  }
})

test("a JWT for the personal app does not open the work route", async () => {
  const e = await startEdge({ brain: jsonBrain({}) })
  try {
    const r = await e.post("w.example.com", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { "cf-access-jwt-assertion": makeJwt() })
    assert.equal(r.status, 401)
    assert.equal(e.calls.length, 0)
  } finally {
    e.server.close()
  }
})

test("tools/list goes out with the route's token and comes back filtered", async () => {
  const e = await startEdge({ brain: jsonBrain(TOOLS) })
  try {
    const r = await e.post(
      "p.example.com",
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { "cf-access-jwt-assertion": makeJwt(), authorization: "Bearer access-opaque-token", cookie: "CF_Authorization=x" },
    )
    assert.equal(r.status, 200)
    assert.equal(r.headers.get("mcp-session-id"), "s1")
    const body = await r.json()
    assert.deepEqual(body.result.tools.map((t) => t.name), ["kl_search", "kl_ingest"])
    assert.equal(e.calls.length, 1)
    const h = e.calls[0].init.headers
    assert.equal(h.authorization, "Bearer tok-personal")
    assert.equal(h.cookie, undefined)
    assert.equal(h["cf-access-jwt-assertion"], undefined)
  } finally {
    e.server.close()
  }
})

test("the work host uses the work token", async () => {
  const e = await startEdge({ brain: jsonBrain({ content: [] }) })
  try {
    const r = await e.post(
      "w.example.com",
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "kl_search", arguments: { query: "x" } } },
      { "cf-access-jwt-assertion": makeJwt({ aud: [AUD_W] }) },
    )
    assert.equal(r.status, 200)
    assert.equal(e.calls[0].init.headers.authorization, "Bearer tok-work")
  } finally {
    e.server.close()
  }
})

test("kl_forget is answered by the edge and never reaches the brain", async () => {
  const e = await startEdge({ brain: jsonBrain({}) })
  try {
    const r = await e.post(
      "p.example.com",
      { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "kl_forget", arguments: { id: "m1" } } },
      { "cf-access-jwt-assertion": makeJwt() },
    )
    const body = await r.json()
    assert.equal(body.id, 9)
    assert.match(body.error.message, /not available/u)
    assert.equal(e.calls.length, 0)
    assert.equal(e.audit.at(-1).decision, "deny-policy")
    assert.equal(e.audit.at(-1).tool, "kl_forget")
  } finally {
    e.server.close()
  }
})

test("kl_ingest reaches the brain with the source pinned to chatgpt", async () => {
  const e = await startEdge({ brain: jsonBrain({ content: [] }) })
  try {
    await e.post(
      "p.example.com",
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "kl_ingest", arguments: { title: "t", text: "x", trustTier: 99, source: { sourceType: "granola", externalId: "e1" } } },
      },
      { "cf-access-jwt-assertion": makeJwt() },
    )
    const sent = JSON.parse(e.calls[0].init.body)
    assert.deepEqual(sent.params.arguments, { title: "t", text: "x", source: { sourceType: "chatgpt", externalId: "e1" } })
  } finally {
    e.server.close()
  }
})

test("the brain rejecting the edge token surfaces as 502, not 401", async () => {
  const e = await startEdge({ brain: async () => new Response("no", { status: 401, headers: { "www-authenticate": "Bearer" } }) })
  try {
    const r = await e.post(
      "p.example.com",
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "kl_search", arguments: {} } },
      { "cf-access-jwt-assertion": makeJwt() },
    )
    assert.equal(r.status, 502)
    assert.equal(r.headers.get("www-authenticate"), null)
  } finally {
    e.server.close()
  }
})

test("unknown host or path: 404 without touching the brain", async () => {
  const e = await startEdge({ brain: jsonBrain({}) })
  try {
    const a = await e.post("evil.example.com", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { "cf-access-jwt-assertion": makeJwt() })
    const b = await e.call({ method: "GET", host: "p.example.com", path: "/admin", headers: { "cf-access-jwt-assertion": makeJwt() } })
    assert.equal(a.status, 404)
    assert.equal(b.status, 404)
    assert.equal(e.calls.length, 0)
  } finally {
    e.server.close()
  }
})

test("config refuses an empty token file and a non-Access team domain", () => {
  const base = { accessTeamDomain: TEAM, allowedEmails: [EMAIL], routes: [{ host: "p", aud: "a", tokenFile: "t" }] }
  assert.throws(() => loadConfig("c", (p) => (p === "c" ? JSON.stringify(base) : "  \n")), /token file/u)
  assert.throws(() => loadConfig("c", (p) => (p === "c" ? JSON.stringify({ ...base, accessTeamDomain: "https://evil.com" }) : "t")), /accessTeamDomain/u)
  assert.throws(() => loadConfig("c", (p) => (p === "c" ? JSON.stringify({ ...base, allowedEmails: [] }) : "t")), /allowedEmails/u)
})
