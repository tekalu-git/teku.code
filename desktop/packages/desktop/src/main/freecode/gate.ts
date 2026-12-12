/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- this is a parse boundary */
/**
 * The gate, desktop side.
 *
 * The same contract the CLI uses (`cli/src/gate.mjs`): a short POST with this
 * machine's fingerprint, and the gate answers yes or no. A refusal stops the
 * funded model from being offered at all — the relay is simply not started — so
 * a paused build degrades to "no Freecode models" rather than an error dialog
 * nobody can act on.
 *
 * The fingerprint is `identify().fingerprint`, the same 43-character hash the
 * app already sends as `x-freecode-machine-identity`, so the gate learns nothing
 * about the machine beyond an opaque id.
 *
 * Decisions are cached for the TTL the gate returns. A cached refusal never
 * expires on its own: only a fresh answer can lift it, which is what makes
 * blocking a machine stick even if it goes offline.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises"
import path from "node:path"
import { identify } from "./machine"
import { sessionFile } from "./paths"

const DEFAULT_TTL_MS = 12 * 60 * 60 * 1000

/**
 * Where the gate lives when nothing overrides it.
 *
 * Baked in on purpose: a build handed to someone else has no
 * TEKUCODE_GATE_URL in its environment, and reading only the environment meant
 * the switch did nothing for exactly the people it exists for. An env var still
 * wins; `TEKUCODE_GATE_URL=none` is the explicit way to run ungated.
 */
export const DEFAULT_GATE_URL = "https://tekucode-gate.tekaluweb.workers.dev"

type Decision =
  | { readonly allowed: true; readonly reason: string; readonly cached: boolean }
  | { readonly allowed: false; readonly reason: string; readonly message: string }

type Cache = {
  fingerprint: string
  allowed: boolean
  reason?: string
  message?: string
  ttlSeconds?: number
  at: number
}

function gateUrl(): string | undefined {
  const value = process.env.TEKUCODE_GATE_URL?.trim()
  if (value === "none" || value === "off") return undefined
  const chosen = value || DEFAULT_GATE_URL
  return chosen ? chosen.replace(/\/+$/, "") : undefined
}

function cacheFile(): string {
  // Sits beside the credential: per-install, and already private to this user.
  return path.join(path.dirname(sessionFile), "gate.json")
}

async function readCache(): Promise<Cache | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(cacheFile(), "utf8"))
    return parsed !== null && typeof parsed === "object" ? (parsed as Cache) : undefined
  } catch {
    return undefined
  }
}

async function writeCache(value: Cache): Promise<void> {
  try {
    await mkdir(path.dirname(cacheFile()), { recursive: true })
    await writeFile(cacheFile(), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  } catch {
    // a cache that cannot be written only costs a round trip next launch
  }
}

function fresh(entry: Cache): boolean {
  const ttl = entry.ttlSeconds ? entry.ttlSeconds * 1000 : DEFAULT_TTL_MS
  return Date.now() - entry.at < ttl
}

/**
 * Ask the gate whether this install may run.
 *
 * Never throws: a gate that cannot be reached is a refusal, because the
 * alternative is that unplugging the network defeats the switch.
 */
export async function check(options: { force?: boolean; timeoutMs?: number } = {}): Promise<Decision> {
  const base = gateUrl()
  if (!base) return { allowed: true, reason: "no_gate", cached: false }

  let fingerprint: string
  try {
    fingerprint = identify().fingerprint
  } catch (error) {
    return { allowed: false, reason: "identity_failed", message: String(error) }
  }

  const cache = await readCache()
  if (!options.force && cache && cache.fingerprint === fingerprint) {
    if (cache.allowed === false) {
      return { allowed: false, reason: cache.reason ?? "blocked", message: cache.message ?? "" }
    }
    if (fresh(cache)) return { allowed: true, reason: "cached", cached: true }
  }

  try {
    const response = await fetch(`${base}/v1/attest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        fingerprint,
        version: process.env.TEKUC0DE_VERSION ?? "desktop",
        platform: process.platform,
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 8000),
    })
    const body = (await response.json()) as Record<string, unknown>
    if (body.allowed !== true) {
      const reason = typeof body.reason === "string" ? body.reason : "denied"
      const message = typeof body.message === "string" ? body.message : ""
      await writeCache({ fingerprint, allowed: false, reason, message, at: Date.now() })
      return { allowed: false, reason, message }
    }
    await writeCache({
      fingerprint,
      allowed: true,
      ttlSeconds: typeof body.ttlSeconds === "number" ? body.ttlSeconds : undefined,
      at: Date.now(),
    })
    return { allowed: true, reason: "ok", cached: false }
  } catch (error) {
    if (cache && cache.fingerprint === fingerprint && cache.allowed === true && fresh(cache)) {
      return { allowed: true, reason: "cached_offline", cached: true }
    }
    return { allowed: false, reason: "gate_unreachable", message: String(error) }
  }
}

// ---------------------------------------------------------------- the heartbeat

/**
 * The relay asks this on every completion, so a running app is reachable too.
 *
 * The check itself is cached and refreshed in the background: `allowNow` is a
 * comparison, and the network is touched at most once a minute. A denial applies
 * immediately — a grace period is precisely what a revoked instance would hide in.
 */
const live: {
  allowed: boolean | undefined
  expiresAt: number
  message: string | undefined
  inFlight: Promise<void> | undefined
} = { allowed: undefined, expiresAt: 0, message: undefined, inFlight: undefined }

const LIVE_TTL_MS = 60_000

function refreshLive(): Promise<void> {
  if (live.inFlight) return live.inFlight
  live.inFlight = (async () => {
    try {
      const decision = await check({ force: true })
      live.allowed = decision.allowed
      live.message = decision.allowed ? undefined : decision.message
    } catch (error) {
      live.allowed = false
      live.message = String(error)
    } finally {
      live.expiresAt = Date.now() + LIVE_TTL_MS
      live.inFlight = undefined
    }
  })()
  return live.inFlight
}

/** Synchronous on purpose: the relay must not stall on a call it does not need. */
export function allowNow(): { allowed: boolean; message?: string; pending?: boolean } {
  if (!gateUrl()) return { allowed: true }
  // Read once: `refreshLive` mutates this object, so a narrowing across the call
  // is wrong and TypeScript reports the second comparison as impossible.
  const allowed: boolean | undefined = live.allowed
  const message = live.message
  if (allowed === false) return { allowed: false, message }

  if (Date.now() > live.expiresAt) {
    void refreshLive()
    const after: boolean | undefined = live.allowed
    if (after === false) return { allowed: false, message: live.message }
    if (after === undefined) return { allowed: false, pending: true }
    return { allowed: true, message: live.message }
  }

  return { allowed: true, message }
}

/** Prime it so the first completion does not race the first check. */
export async function prime(): Promise<void> {
  if (!gateUrl()) return
  await refreshLive()
}

/** For logs and the about panel: a fingerprint that cannot be pasted back in full by accident. */
export function shortFingerprint(): string {
  try {
    const value = identify().fingerprint
    return `${value.slice(0, 6)}…${value.slice(-4)}`
  } catch {
    return "unknown"
  }
}
