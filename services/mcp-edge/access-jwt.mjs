// Verifies the Cloudflare Access JWT (Cf-Access-Jwt-Assertion) on every request.
//
// Access sits in front of the edge and runs the OAuth flow with the MCP client.
// It forwards the request with a signed JWT naming the user. The edge trusts the
// request only when that JWT verifies against the team's published keys, is
// meant for this application (aud), is current, and names an allowed email.
// Without this check anything that reached the edge's port would be trusted.

import { createPublicKey, verify } from "node:crypto"

const SKEW_SECONDS = 60
const KEYS_TTL_MS = 10 * 60 * 1000
const KEYS_MIN_REFRESH_MS = 30 * 1000

const b64urlJson = (part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"))

/**
 * Fetches and caches the team's signing keys. An unknown kid triggers at most
 * one refresh per KEYS_MIN_REFRESH_MS, so a flood of forged kids cannot turn
 * the edge into a request amplifier against Access.
 */
export const createKeyStore = ({ certsUrl, fetchImpl = fetch, now = () => Date.now() }) => {
  let keys = new Map()
  let fetchedAt = 0
  let inflight = null

  const refresh = async () => {
    if (inflight) return inflight
    inflight = (async () => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 5000)
      try {
        const res = await fetchImpl(certsUrl, { signal: controller.signal })
        if (!res.ok) throw new Error(`certs fetch ${res.status}`)
        const body = await res.json()
        const next = new Map()
        for (const jwk of body.keys ?? []) {
          if (typeof jwk.kid === "string" && jwk.kty === "RSA") {
            next.set(jwk.kid, createPublicKey({ key: jwk, format: "jwk" }))
          }
        }
        if (next.size === 0) throw new Error("certs: no RSA keys")
        keys = next
        fetchedAt = now()
      } finally {
        clearTimeout(timer)
        inflight = null
      }
    })()
    return inflight
  }

  return {
    async get(kid) {
      const age = now() - fetchedAt
      if (fetchedAt === 0 || age > KEYS_TTL_MS || (!keys.has(kid) && age > KEYS_MIN_REFRESH_MS)) {
        await refresh()
      }
      return keys.get(kid)
    },
  }
}

/**
 * Returns { ok: true, email } or { ok: false, reason }. Never throws.
 * `audiences` is the Access application's AUD tag(s) for the requested host.
 */
export const verifyAccessJwt = async ({ token, keyStore, issuer, audiences, allowedEmails, now = () => Date.now() }) => {
  try {
    if (typeof token !== "string" || token === "") return { ok: false, reason: "missing" }
    const parts = token.split(".")
    if (parts.length !== 3) return { ok: false, reason: "malformed" }
    const header = b64urlJson(parts[0])
    if (header.alg !== "RS256") return { ok: false, reason: "alg" }
    const key = await keyStore.get(header.kid)
    if (!key) return { ok: false, reason: "kid" }
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`)
    const signature = Buffer.from(parts[2], "base64url")
    if (!verify("RSA-SHA256", signed, key, signature)) return { ok: false, reason: "signature" }
    const claims = b64urlJson(parts[1])
    const nowSec = Math.floor(now() / 1000)
    if (typeof claims.exp !== "number" || claims.exp + SKEW_SECONDS < nowSec) return { ok: false, reason: "expired" }
    if (typeof claims.nbf === "number" && claims.nbf - SKEW_SECONDS > nowSec) return { ok: false, reason: "not-yet-valid" }
    if (claims.iss !== issuer) return { ok: false, reason: "issuer" }
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
    if (!aud.some((a) => audiences.includes(a))) return { ok: false, reason: "audience" }
    const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : ""
    if (email === "" || !allowedEmails.includes(email)) return { ok: false, reason: "email" }
    return { ok: true, email }
  } catch (error) {
    return { ok: false, reason: `error:${error instanceof Error ? error.message : String(error)}` }
  }
}
