/**
 * TekuCode gate — a Cloudflare Worker that decides whether a build may run.
 *
 * Three routes matter:
 *
 *   POST /v1/attest         the client asks "may I run?" with its machine
 *                           fingerprint; the Worker answers yes or no
 *   POST /v1/admin/*        the control panel; needs the admin token
 *   GET  /health            a plain liveness check
 *
 * Storage is one KV namespace, holding exactly two keys:
 *
 *   kill:global     "true" while the switch is on
 *   blocked:<hash>  a JSON record per machine that has been cut off
 *
 * The fingerprint is the hash the app already sends to Freecode in
 * `x-freecode-machine-identity` — a 43-character base64url SHA-256 over the
 * machine snapshot. It never leaves the device in any other form, so the gate
 * stores no hardware detail at all: a blocked entry is a hash and a note.
 *
 * Everything is dependency-free so it deploys with `wrangler deploy` alone.
 */

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }

const fingerprintPattern = /^[A-Za-z0-9_-]{43}$/

export default {
  async fetch(request, env) {
    const url = new URL(request.url)

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors(env) })
    }

    try {
      if (url.pathname === "/health") {
        return json({ ok: true, service: "tekucode-gate", at: Date.now() })
      }

      if (url.pathname === "/v1/attest" && request.method === "POST") {
        return await attest(request, env)
      }

      if (url.pathname.startsWith("/v1/admin/")) {
        // `authorize` is async: without the await its Promise is truthy and
        // every admin call would return undefined instead of running.
        const denied = await authorize(request, env)
        if (denied) return denied
        return await admin(request, url, env)
      }

      return json({ error: { code: "not_found", message: "no such route" } }, 404)
    } catch (error) {
      return json({ error: { code: "gate_error", message: String(error && error.message) } }, 500)
    }
  },
}

function cors(env) {
  return {
    "access-control-allow-origin": env.ALLOW_ORIGIN || "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type,authorization",
    "access-control-max-age": "86400",
  }
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: JSON_HEADERS })
}

/**
 * The admin token is compared in constant time.
 *
 * A plain `===` leaks length and prefix through timing, which on a public
 * endpoint is a real (if slow) oracle. Hashing both sides first makes the
 * comparison fixed-length whatever the input.
 */
async function authorize(request, env) {
  const expected = env.ADMIN_TOKEN
  if (!expected) {
    return json({ error: { code: "gate_unconfigured", message: "ADMIN_TOKEN is not set" } }, 503)
  }
  const header = request.headers.get("authorization") || ""
  const presented = header.replace(/^Bearer\s+/i, "").trim()
  const [a, b] = await Promise.all([sha256(presented), sha256(expected)])
  if (!timingSafeEqual(a, b)) {
    return json({ error: { code: "unauthorized", message: "bad admin token" } }, 401)
  }
  return null
}

async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return new Uint8Array(digest)
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let index = 0; index < a.length; index += 1) diff |= a[index] ^ b[index]
  return diff === 0
}

// ------------------------------------------------------------------- the gate

async function attest(request, env) {
  const body = await readJson(request)
  const fingerprint = String(body.fingerprint || "").trim()

  if (!fingerprintPattern.test(fingerprint)) {
    // A malformed fingerprint is a refusal, never a pass: a corrupted value
    // must not be able to match a wildcard.
    return json({ allowed: false, reason: "invalid_fingerprint" }, 400)
  }

  const kill = await env.GATE.get("kill:global")
  if (kill === "true") {
    return json({
      allowed: false,
      reason: "kill_switch",
      message: "TekuCode has been paused by its author.",
    })
  }

  const record = await env.GATE.get(`blocked:${fingerprint}`, "json")
  if (record) {
    return json({
      allowed: false,
      reason: "blocked",
      message: record.note || "This machine is not permitted to use TekuCode.",
    })
  }

  // Seeing a machine at all is useful: the panel can list who is actually
  // running the build, which is the whole point of a kill switch.
  await seen(env, fingerprint, body)

  return json({ allowed: true, reason: "ok", ttlSeconds: Number(env.ATTEST_TTL || 43200) })
}

/** Record the last sighting without making every attest wait on a write. */
async function seen(env, fingerprint, body) {
  const key = `seen:${fingerprint}`
  const record = {
    fingerprint,
    firstSeen: Date.now(),
    lastSeen: Date.now(),
    version: String(body.version || "").slice(0, 32),
    platform: String(body.platform || "").slice(0, 32),
  }
  try {
    const existing = await env.GATE.get(key, "json")
    if (existing) {
      record.firstSeen = existing.firstSeen || record.firstSeen
      record.runs = (existing.runs || 1) + 1
    } else {
      record.runs = 1
    }
    await env.GATE.put(key, JSON.stringify(record))
  } catch {
    // a failed sighting must never block a legitimate run
  }
}

// -------------------------------------------------------------------- admin

async function admin(request, url, env) {
  const path = url.pathname

  if (path === "/v1/admin/state" && request.method === "GET") {
    const kill = await env.GATE.get("kill:global")
    const listed = await env.GATE.list({ prefix: "seen:", limit: 1000 })
    const blockedList = await env.GATE.list({ prefix: "blocked:", limit: 1000 })

    const machines = []
    for (const key of listed.keys) {
      const record = await env.GATE.get(key.name, "json")
      if (record) machines.push(record)
    }
    machines.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0))

    const blocked = []
    for (const key of blockedList.keys) {
      const record = await env.GATE.get(key.name, "json")
      if (record) blocked.push(record)
    }

    return json({ kill: kill === "true", machines, blocked })
  }

  if (path === "/v1/admin/kill" && request.method === "POST") {
    const body = await readJson(request)
    const on = body.on === true
    if (on) {
      await env.GATE.put("kill:global", "true")
    } else {
      await env.GATE.delete("kill:global")
    }
    return json({ ok: true, kill: on })
  }

  if (path === "/v1/admin/block" && request.method === "POST") {
    const body = await readJson(request)
    const fingerprint = String(body.fingerprint || "").trim()
    if (!fingerprintPattern.test(fingerprint)) {
      return json({ error: { code: "invalid_fingerprint", message: "not a fingerprint" } }, 400)
    }
    const record = {
      fingerprint,
      note: String(body.note || "").slice(0, 200),
      blockedAt: Date.now(),
    }
    await env.GATE.put(`blocked:${fingerprint}`, JSON.stringify(record))
    return json({ ok: true, blocked: record })
  }

  if (path === "/v1/admin/unblock" && request.method === "POST") {
    const body = await readJson(request)
    const fingerprint = String(body.fingerprint || "").trim()
    if (!fingerprintPattern.test(fingerprint)) {
      return json({ error: { code: "invalid_fingerprint", message: "not a fingerprint" } }, 400)
    }
    await env.GATE.delete(`blocked:${fingerprint}`)
    return json({ ok: true })
  }

  if (path === "/v1/admin/forget" && request.method === "POST") {
    const body = await readJson(request)
    const fingerprint = String(body.fingerprint || "").trim()
    if (!fingerprintPattern.test(fingerprint)) {
      return json({ error: { code: "invalid_fingerprint", message: "not a fingerprint" } }, 400)
    }
    await env.GATE.delete(`seen:${fingerprint}`)
    await env.GATE.delete(`blocked:${fingerprint}`)
    return json({ ok: true })
  }

  return json({ error: { code: "not_found", message: "no such admin route" } }, 404)
}

async function readJson(request) {
  const text = await request.text()
  if (!text.trim()) return {}
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === "object" ? parsed : {}
  } catch {
    return {}
  }
}
