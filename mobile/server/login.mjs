/**
 * Device-grant login, owned by the phone.
 *
 * The flow is the same one the CLI runs (`freecode-cli` device grant, DPoP key
 * generated on this device), but the human-facing half lives in the phone UI:
 *
 *   browser UI ──POST /api/login/start──▶ server ──▶ auth.freecode.sh
 *             ◀── user code + URL ───────
 *             opens the URL in the phone browser, approves
 *             ◀── polled status ────────── server ──poll──▶ auth.freecode.sh
 *             ◀── {status:"authenticated", user} ──────── credential written to
 *                                                        ~/.tekucode/session.json
 *
 * Flows are kept in memory only. The refresh token is persisted by auth.mjs
 * with mode 600; the DPoP private key never leaves the device.
 */
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { account, AuthError, pollLogin, signOut, startLogin } from '../../cli/src/auth.mjs'
import { sessionFile } from '../../cli/src/paths.mjs'

/** @type {Map<string, ReturnType<typeof makeFlow>>} */
const flows = new Map()
const MAX_AGE = 15 * 60_000

function makeFlow(flow) {
  return {
    status: 'waiting',
    user: undefined,
    error: undefined,
    startedAt: Date.now(),
    expiresAt: flow.expiresAt,
    intervalMs: Math.max(3, flow.intervalSeconds) * 1000,
    ...flow,
  }
}

function schedule(state) {
  if (state.timer) clearTimeout(state.timer)
  state.timer = setTimeout(async () => {
    if (Date.now() > state.expiresAt) {
      state.status = 'expired'
      return
    }
    try {
      const polled = await pollLogin(state)
      if (polled.intervalSeconds) state.intervalMs = Math.max(3, polled.intervalSeconds) * 1000
      if (polled.status === 'authenticated') {
        state.status = 'authenticated'
        state.user = polled.user
        return
      }
      if (polled.status === 'denied' || polled.status === 'expired') {
        state.status = polled.status
        return
      }
      schedule(state)
    } catch (error) {
      state.status = 'failed'
      state.error = error?.message ?? 'login_failed'
    }
  }, state.intervalMs)
  state.timer.unref?.()
}

export async function beginLogin() {
  // Drop abandoned flows before adding another one.
  for (const [id, state] of flows) {
    if (Date.now() - state.startedAt > MAX_AGE) {
      clearTimeout(state.timer)
      flows.delete(id)
    }
  }

  const flow = makeFlow(await startLogin())
  const id = randomUUID()
  flows.set(id, flow)
  schedule(flow)
  return {
    id,
    userCode: flow.userCode,
    url: flow.url,
    verificationUri: flow.verificationUri,
    expiresAt: flow.expiresAt,
    intervalSeconds: Math.round(flow.intervalMs / 1000),
  }
}

export function loginStatus(id) {
  const state = flows.get(id)
  if (!state) return { status: 'unknown' }
  return {
    status: state.status,
    user: state.user,
    error: state.error,
    expiresAt: state.expiresAt,
  }
}

/** Stop polling a flow once the UI has picked up its result. */
export function forgetLogin(id) {
  const state = flows.get(id)
  if (!state) return
  clearTimeout(state.timer)
  flows.delete(id)
}

export async function whoami() {
  try {
    return (await account()) ?? null
  } catch (error) {
    if (error instanceof AuthError) return null
    throw error
  }
}

export async function logout() {
  signOut()
  await rm(sessionFile, { force: true })
}
