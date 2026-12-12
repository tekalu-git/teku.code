/**
 * The gate, client side.
 *
 * Before the engine may run, the app asks the gate whether this machine is
 * permitted. The gate is a Cloudflare Worker (`gate/worker`) and the question is
 * one POST:
 *
 *   POST /v1/attest  { fingerprint, version, platform }
 *     → { allowed: true,  ttlSeconds }
 *     → { allowed: false, reason: "kill_switch" | "blocked" | "invalid_fingerprint" }
 *
 * The fingerprint is the same 43-character hash the app already puts in
 * `x-freecode-machine-identity`, so the gate never learns any hardware detail.
 *
 * Offline behaviour is deliberate: a cached "yes" keeps working for its TTL
 * (12 hours by default), and after that the app refuses rather than silently
 * running unlicensed. A refusal is cached too, so a revoked machine does not
 * get to retry its way back in by going offline.
 */
import { createHash } from 'node:crypto'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { identify } from './identity.mjs'
import { home } from './paths.mjs'

const VERSION = '0.1.0'
const DEFAULT_TTL = 12 * 60 * 60 * 1000

/**
 * Where the gate lives when nothing overrides it.
 *
 * This is baked in on purpose: a build handed to someone else has no
 * TEKUCODE_GATE_URL in its environment, and reading only the environment meant
 * the switch silently did nothing for exactly the people it exists for. An env
 * var still wins, so development can point elsewhere; `TEKUCODE_GATE_URL=none`
 * is the explicit way to run ungated.
 */
export const DEFAULT_GATE_URL = 'https://tekucode-gate.tekaluweb.workers.dev'

const cacheFile = join(home, 'gate.json')

export class GateError extends Error {
  constructor(reason, message) {
    super(message || reason)
    this.name = 'GateError'
    this.reason = reason
  }
}

/** Where the gate is. `none` opts out; unset falls back to the baked default. */
export function gateUrl() {
  const value = process.env.TEKUCODE_GATE_URL?.trim()
  if (value === 'none' || value === 'off') return undefined
  const chosen = value || DEFAULT_GATE_URL
  return chosen ? chosen.replace(/\/+$/, '') : undefined
}

/**
 * This machine's identifier.
 *
 * The fingerprint in the identity header is already a SHA-256 over the machine
 * snapshot, which is exactly what the gate wants. It is re-derived here rather
 * than copied so the value cannot drift from the header the API sees.
 */
export function fingerprint() {
  return identify().fingerprint
}

async function readCache() {
  try {
    return JSON.parse(await readFile(cacheFile, 'utf8'))
  } catch {
    return undefined
  }
}

async function writeCache(value) {
  try {
    await mkdir(dirname(cacheFile), { recursive: true })
    await writeFile(cacheFile, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  } catch {
    // a cache that cannot be written is not fatal; the next run just asks again
  }
}

function fresh(entry, ttlMs) {
  if (!entry || typeof entry.at !== 'number') return false
  return Date.now() - entry.at < ttlMs
}

/**
 * Ask the gate. Returns the decision, or throws `GateError` when the answer is
 * a refusal or cannot be obtained.
 *
 * @param {object} [options]
 * @param {boolean} [options.force]  ignore the cache
 * @param {number}  [options.timeoutMs]
 */
export async function check({ force = false, timeoutMs = 8000 } = {}) {
  const base = gateUrl()
  if (!base) return { allowed: true, reason: 'no_gate', cached: false }

  const id = fingerprint()
  const cache = await readCache()

  if (!force && cache && cache.fingerprint === id) {
    // A refusal is honoured from cache with no expiry: only a new answer from
    // the gate can lift it.
    if (cache.allowed === false) {
      throw new GateError(cache.reason || 'blocked', cache.message)
    }
    const ttl = (cache.ttlSeconds ? cache.ttlSeconds * 1000 : DEFAULT_TTL)
    if (fresh(cache, ttl)) return { allowed: true, reason: 'cached', cached: true }
  }

  let response
  try {
    response = await fetch(`${base}/v1/attest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fingerprint: id, version: VERSION, platform: process.platform }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    // The network failed rather than the gate saying no. A still-valid cached
    // yes is allowed to carry on; anything else is a refusal, because the
    // alternative is that unplugging the network defeats the switch.
    if (cache && cache.fingerprint === id && cache.allowed === true) {
      const ttl = cache.ttlSeconds ? cache.ttlSeconds * 1000 : DEFAULT_TTL
      if (fresh(cache, ttl)) return { allowed: true, reason: 'cached_offline', cached: true }
      throw new GateError('gate_unreachable', 'the gate could not be reached and the last check has expired')
    }
    throw new GateError('gate_unreachable', `the gate could not be reached: ${error.message}`)
  }

  let body
  try {
    body = await response.json()
  } catch {
    throw new GateError('gate_invalid', `the gate answered ${response.status} without JSON`)
  }

  if (response.ok === false && !body.reason) {
    throw new GateError('gate_invalid', `the gate answered ${response.status}`)
  }

  if (body.allowed !== true) {
    await writeCache({
      fingerprint: id,
      allowed: false,
      reason: body.reason || 'denied',
      message: body.message,
      at: Date.now(),
    })
    throw new GateError(body.reason || 'denied', body.message)
  }

  await writeCache({
    fingerprint: id,
    allowed: true,
    ttlSeconds: Number(body.ttlSeconds) || undefined,
    at: Date.now(),
  })
  return { allowed: true, reason: 'ok', cached: false }
}

// ---------------------------------------------------------------- the heartbeat

/**
 * A decision that is cheap enough to consult on every request.
 *
 * The relay serves one completion at a time, but each may run for minutes, so a
 * launch-time check cannot reach a session that is already going. This keeps the
 * last answer and re-asks in the background; `allow()` is then a comparison, and
 * the network cost is paid once per refresh.
 *
 * A denial takes effect immediately: there is no grace period once the gate has
 * said no, because a grace period is exactly what a revoked instance would use.
 */
const live = {
  /** @type {boolean | undefined} */
  allowed: undefined,
  /** @type {number} */
  expiresAt: 0,
  /** @type {string | undefined} */
  message: undefined,
  /** @type {Promise<unknown> | undefined} */
  inFlight: undefined,
}

/** How long a refreshed yes may be reused by the relay. */
const LIVE_TTL_MS = 60_000

/** Ask again, whether or not the last answer is still fresh. */
async function refreshLive() {
  if (live.inFlight) return live.inFlight
  live.inFlight = (async () => {
    try {
      const decision = await check({ force: true })
      live.allowed = decision.allowed !== false
      live.message = undefined
      live.expiresAt = Date.now() + LIVE_TTL_MS
    } catch (error) {
      // A gate that refuses or cannot be reached stops the relay. A stale yes is
      // not extended: that is the whole point of a heartbeat.
      live.allowed = false
      live.message = error instanceof GateError ? error.message || error.reason : String(error)
      live.expiresAt = Date.now() + LIVE_TTL_MS
    } finally {
      live.inFlight = undefined
    }
    return live
  })()
  return live.inFlight
}

/**
 * May this instance talk to the model right now?
 *
 * Synchronous by design: the relay should not stall a request on a network call
 * it does not need. A missing answer means "not yet", so the first request of a
 * session triggers exactly one refresh.
 */
export function allow() {
  if (!gateUrl()) return { allowed: true, reason: 'no_gate' }
  if (live.allowed === false) return { allowed: false, reason: 'denied', message: live.message }

  if (Date.now() > live.expiresAt) {
    void refreshLive()
    if (live.allowed === false) return { allowed: false, reason: 'denied', message: live.message }
  }
  return { allowed: live.allowed !== false, reason: live.allowed === true ? 'ok' : 'pending' }
}

/** Prime the heartbeat so the first request does not race the first check. */
export async function prime() {
  if (!gateUrl()) return { allowed: true, reason: 'no_gate' }
  await refreshLive()
  return allow()
}

/** For the doctor: what the heartbeat currently believes. */
export function heartbeat() {
  return { allowed: live.allowed, expiresAt: live.expiresAt || undefined, message: live.message }
}

/** A short, stable label for logs and the doctor: never the whole hash. */
export function shortFingerprint() {
  try {
    const id = fingerprint()
    return `${id.slice(0, 6)}…${id.slice(-4)}`
  } catch {
    return 'unknown'
  }
}

/** A checksum of the fingerprint, so the panel can be shown something to paste. */
export function fingerprintDigest() {
  return createHash('sha256').update(fingerprint()).digest('hex').slice(0, 12)
}
