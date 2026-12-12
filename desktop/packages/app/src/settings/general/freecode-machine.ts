import type { FreecodeLogin } from "@/runtime/platform/platform"

/** The device grant's polling interval before the first poll response reports its own. */
const DEFAULT_INTERVAL_SECONDS = 5

// The funded model's device grant, as the settings row drives it. One union, one pure transition, and the
// driver in `freecode.tsx` owns the timer. A poll never runs while the flow is over, so a dialog closed
// mid-grant leaves nothing behind.

export type FreecodeSignInState =
  | { type: "starting" }
  | { type: "waiting"; login: FreecodeLogin; intervalSeconds: number }
  | { type: "authenticating" }
  | { type: "failed"; reason: "denied" | "expired" | "request"; message?: string }

export type FreecodeSignInEvent =
  | { type: "started"; login: FreecodeLogin }
  | { type: "start.failed"; message: string }
  | { type: "poll.waiting"; intervalSeconds: number }
  | { type: "poll.authenticated" }
  | { type: "poll.denied" }
  | { type: "poll.expired" }
  | { type: "poll.failed"; message: string }

export type FreecodeSignInEffect = { type: "begin" } | { type: "poll"; delayMs: number } | { type: "stop" }

/** The pure transition's result: the next phase plus the work its driver runs. */
export type FreecodeSignInTransition = { state: FreecodeSignInState; effects: FreecodeSignInEffect[] }

export function startFreecodeSignIn(): FreecodeSignInTransition {
  return { state: { type: "starting" }, effects: [{ type: "begin" }] }
}

export function transitionFreecodeSignIn(state: FreecodeSignInState, event: FreecodeSignInEvent): FreecodeSignInTransition {
  const settle = (next: FreecodeSignInState): FreecodeSignInTransition => ({ state: next, effects: [{ type: "stop" }] })

  if (event.type === "started") {
    // The grant's first interval is the one the poll response reports; until then, the RFC 8628 default.
    const intervalSeconds = DEFAULT_INTERVAL_SECONDS

    return {
      state: { type: "waiting", login: event.login, intervalSeconds },
      effects: [{ type: "poll", delayMs: intervalSeconds * 1000 }],
    }
  }

  if (event.type === "start.failed") return settle({ type: "failed", reason: "request", message: event.message })

  if (state.type !== "waiting") return { state, effects: [] }

  if (event.type === "poll.waiting") {
    const intervalSeconds = Math.max(1, event.intervalSeconds)

    return {
      state: { ...state, intervalSeconds },
      effects: [{ type: "poll", delayMs: intervalSeconds * 1000 }],
    }
  }

  if (event.type === "poll.authenticated") return settle({ type: "authenticating" })

  if (event.type === "poll.denied") return settle({ type: "failed", reason: "denied" })

  if (event.type === "poll.expired") return settle({ type: "failed", reason: "expired" })

  return settle({ type: "failed", reason: "request", message: event.message })
}
