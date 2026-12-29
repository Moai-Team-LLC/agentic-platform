// Tool policy for an MCP client the brain does not fully trust (ChatGPT).
//
// The upstream token already lacks the admin scopes, so kl_forget and
// mem_forget fail at the brain. This list is the second, stricter barrier:
// knowledge:write also unlocks kl_upsert_source and kl_set_source_availability,
// which can revise or hide sources written by other integrations. Anything not
// named here is refused, so a tool added to the brain later stays closed until
// someone opens it on purpose.

/** Tools that only read. ChatGPT runs these without asking (readOnlyHint). */
export const READ_TOOLS = new Set([
  "kl_search",
  "kl_ask_global",
  "kl_get_material",
  "kl_graph_neighbors",
  "kl_material_by_key",
  "kl_read_source",
  "kl_get_ingestion_status",
  "mem_recall",
])

/** Tools that write new content. ChatGPT asks the user before each call. */
export const WRITE_TOOLS = new Set(["kl_ingest", "mem_write"])

/** JSON-RPC request methods the edge forwards. Everything else is refused. */
const ALLOWED_METHODS = new Set([
  "initialize",
  "ping",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/templates/list",
  "resources/read",
  "prompts/list",
  "prompts/get",
  "completion/complete",
  "logging/setLevel",
])

/** The source type every ChatGPT write is filed under. */
export const CLIENT_SOURCE_TYPE = "chatgpt"

export const isAllowedTool = (name) =>
  typeof name === "string" && (READ_TOOLS.has(name) || WRITE_TOOLS.has(name))

const jsonRpcError = (id, code, message) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: { code, message },
})

/**
 * Rewrites the arguments of an allowed write so it cannot touch other
 * integrations' data: kl_ingest with a `source` revises that source, so the
 * source type is pinned to this client's own and the connection is dropped;
 * trustTier is dropped so a ChatGPT note never outranks a real source.
 */
export const rewriteToolArguments = (name, args) => {
  if (name !== "kl_ingest" || args === null || typeof args !== "object") {
    return args
  }
  const next = { ...args }
  delete next.trustTier
  if (next.source !== undefined) {
    const source = next.source !== null && typeof next.source === "object" ? next.source : {}
    const pinned = { sourceType: CLIENT_SOURCE_TYPE, externalId: source.externalId }
    if (source.sourceUrl !== undefined) pinned.sourceUrl = source.sourceUrl
    if (source.knowledgeType !== undefined) pinned.knowledgeType = source.knowledgeType
    next.source = pinned
  }
  return next
}

/**
 * Checks one JSON-RPC message from the client.
 * Returns { ok: true, message } (possibly rewritten) or { ok: false, error }.
 */
export const checkClientMessage = (message) => {
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    return { ok: false, error: jsonRpcError(null, -32600, "invalid request") }
  }
  if (typeof message.method !== "string") {
    // A response to a server request (elicitation, sampling): nothing to police.
    return { ok: true, message }
  }
  if (message.method.startsWith("notifications/")) {
    return { ok: true, message }
  }
  if (!ALLOWED_METHODS.has(message.method)) {
    return { ok: false, error: jsonRpcError(message.id, -32601, `method not allowed: ${message.method}`) }
  }
  if (message.method !== "tools/call") {
    return { ok: true, message }
  }
  const name = message.params?.name
  if (!isAllowedTool(name)) {
    return {
      ok: false,
      error: jsonRpcError(message.id, -32602, `tool not available to this client: ${String(name)}`),
    }
  }
  const args = rewriteToolArguments(name, message.params?.arguments)
  return { ok: true, message: { ...message, params: { ...message.params, arguments: args } } }
}

/** Filters a tools/list result to the allowed tools and marks read vs write. */
export const filterToolList = (result) => {
  if (result === null || typeof result !== "object" || !Array.isArray(result.tools)) {
    return result
  }
  const tools = result.tools
    .filter((tool) => isAllowedTool(tool?.name))
    .map((tool) => {
      const readOnly = READ_TOOLS.has(tool.name)
      return {
        ...tool,
        annotations: {
          ...(tool.annotations ?? {}),
          readOnlyHint: readOnly,
          destructiveHint: false,
          idempotentHint: readOnly,
          openWorldHint: false,
        },
      }
    })
  return { ...result, tools }
}

/** Applies filterToolList to every JSON-RPC response in a parsed body. */
export const rewriteServerPayload = (payload) => {
  const one = (msg) =>
    msg !== null && typeof msg === "object" && msg.result !== undefined && Array.isArray(msg.result?.tools)
      ? { ...msg, result: filterToolList(msg.result) }
      : msg
  return Array.isArray(payload) ? payload.map(one) : one(payload)
}

/**
 * Rewrites a text/event-stream body: every `data:` payload that parses as JSON
 * goes through rewriteServerPayload. Other lines pass through untouched.
 */
export const rewriteSse = (text) =>
  text
    .split(/\r?\n\r?\n/u)
    .map((event) => {
      const lines = event.split(/\r?\n/u)
      const dataLines = lines.filter((l) => l.startsWith("data:"))
      if (dataLines.length === 0) return event
      const data = dataLines.map((l) => l.slice(5).replace(/^ /u, "")).join("\n")
      let parsed
      try {
        parsed = JSON.parse(data)
      } catch {
        return event
      }
      const rewritten = JSON.stringify(rewriteServerPayload(parsed))
      const other = lines.filter((l) => !l.startsWith("data:"))
      return [...other, `data: ${rewritten}`].join("\n")
    })
    .join("\n\n")
