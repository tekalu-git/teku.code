import type { Login } from "../../shared/ipc-rpc/freecode"

/**
 * The sign-in gate's device grant, as the desktop window drives it.
 *
 * The window shows nothing but this gate until the funded provider is ready, so the grant is the only way
 * in: no dismiss, no skip, no second path. One union, one pure transition, and the driver in `index.tsx`
 * owns the timer. A poll never runs once the flow is over, so a gate closed mid-grant leaves nothing behind.
 */

/** The grant's polling interval before the first poll response reports its own (RFC 8628 default). */
const DEFAULT_INTERVAL_SECONDS = 5

export type GateState =
  | { readonly type: "idle" }
  | { readonly type: "starting" }
  | { readonly type: "waiting"; readonly login: Login; readonly intervalSeconds: number }
  /** Approved in the browser; main is starting the relay and writing the provider config. */
  | { readonly type: "authenticating" }
  | {
      readonly type: "failed"
      readonly reason: "denied" | "expired" | "request" | "activation"
      readonly message?: string
    }

export type GateEvent =
  | { readonly type: "start" }
  | { readonly type: "started"; readonly login: Login }
  | { readonly type: "start.failed"; readonly message: string }
  | { readonly type: "poll.waiting"; readonly intervalSeconds: number }
  | { readonly type: "poll.authenticated" }
  | { readonly type: "poll.denied" }
  | { readonly type: "poll.expired" }
  | { readonly type: "poll.failed"; readonly message: string }
  | { readonly type: "activation.failed"; readonly message: string }

export type GateEffect =
  | { readonly type: "begin" }
  | { readonly type: "poll"; readonly delayMs: number }
  | { readonly type: "await-ready" }
  | { readonly type: "stop" }

export type GateTransition = { readonly state: GateState; readonly effects: readonly GateEffect[] }

export const idle: GateState = Object.freeze({ type: "idle" })

/** The button was pressed: start a grant. Any previous failure is replaced, never stacked. */
export function transition(state: GateState, event: GateEvent): GateTransition {
  if (event.type === "start") return { state: { type: "starting" }, effects: [{ type: "begin" }] }

  if (event.type === "started")
    return {
      state: { type: "waiting", login: event.login, intervalSeconds: DEFAULT_INTERVAL_SECONDS },
      effects: [{ type: "poll", delayMs: DEFAULT_INTERVAL_SECONDS * 1000 }],
    }

  if (event.type === "start.failed")
    return settle({ type: "failed", reason: "request", message: event.message })

  // A poll answer only means something while the grant is still open; a late one is ignored rather than
  // restarting a flow the human already abandoned.
  if (state.type !== "waiting") return { state, effects: [] }

  if (event.type === "poll.waiting") {
    const intervalSeconds = Math.max(1, event.intervalSeconds)

    return {
      state: { ...state, intervalSeconds },
      effects: [{ type: "poll", delayMs: intervalSeconds * 1000 }],
    }
  }

  if (event.type === "poll.authenticated") return { state: { type: "authenticating" }, effects: [{ type: "await-ready" }] }

  if (event.type === "poll.denied") return settle({ type: "failed", reason: "denied" })

  if (event.type === "poll.expired") return settle({ type: "failed", reason: "expired" })

  return settle({ type: "failed", reason: "request", message: event.message })
}

/** The provider never came up after a successful grant: the gate stays up and offers the button again. */
export function activationFailed(message: string): GateTransition {
  return settle({ type: "failed", reason: "activation", message })
}

function settle(state: GateState): GateTransition {
  return { state, effects: [{ type: "stop" }] }
}
