import { describe, expect, test } from "bun:test"
import type { FreecodeLogin } from "@/runtime/platform/platform"
import {
  startFreecodeSignIn,
  transitionFreecodeSignIn,
  type FreecodeSignInEvent,
  type FreecodeSignInState,
} from "./freecode-machine"

const login: FreecodeLogin = {
  userCode: "ABCD-1234",
  url: "https://auth.example/device?code=ABCD-1234",
  verificationUri: "https://auth.example/device",
  expiresAt: Date.now() + 600_000,
}

const waiting: FreecodeSignInState = { type: "waiting", login, intervalSeconds: 5 }

// One table across every state and event: the row only shows what this returns, and a poll must never
// survive a settled flow.
const cases: Array<{
  name: string
  state: FreecodeSignInState
  event: FreecodeSignInEvent
  state_: FreecodeSignInState["type"]
  effects: string[]
}> = [
  { name: "start begins the grant", state: { type: "starting" }, event: { type: "started", login }, state_: "waiting", effects: ["poll:5000"] },
  { name: "start failure settles", state: { type: "starting" }, event: { type: "start.failed", message: "offline" }, state_: "failed", effects: ["stop"] },
  { name: "pending keeps polling", state: waiting, event: { type: "poll.waiting", intervalSeconds: 5 }, state_: "waiting", effects: ["poll:5000"] },
  { name: "slow_down widens the interval", state: waiting, event: { type: "poll.waiting", intervalSeconds: 10 }, state_: "waiting", effects: ["poll:10000"] },
  { name: "approval stops polling", state: waiting, event: { type: "poll.authenticated" }, state_: "authenticating", effects: ["stop"] },
  { name: "denial settles", state: waiting, event: { type: "poll.denied" }, state_: "failed", effects: ["stop"] },
  { name: "expiry settles", state: waiting, event: { type: "poll.expired" }, state_: "failed", effects: ["stop"] },
  { name: "request failure settles", state: waiting, event: { type: "poll.failed", message: "502" }, state_: "failed", effects: ["stop"] },
  { name: "a settled flow ignores later polls", state: { type: "authenticating" }, event: { type: "poll.waiting", intervalSeconds: 5 }, state_: "authenticating", effects: [] },
  { name: "a failed flow ignores later polls", state: { type: "failed", reason: "expired" }, event: { type: "poll.authenticated" }, state_: "failed", effects: [] },
]

describe("freecode sign in", () => {
  test("starts on the grant, not on a poll", () => {
    const start = startFreecodeSignIn()

    expect(start.state).toEqual({ type: "starting" })
    expect(start.effects).toEqual([{ type: "begin" }])
  })

  for (const entry of cases) {
    test(entry.name, () => {
      const next = transitionFreecodeSignIn(entry.state, entry.event)

      expect(next.state.type).toBe(entry.state_)
      expect(
        next.effects.map((effect) =>
          effect.type === "poll" ? `poll:${effect.delayMs}` : effect.type,
        ),
      ).toEqual(entry.effects)
    })
  }

  test("the flow that failed says which way it failed", () => {
    expect(transitionFreecodeSignIn(waiting, { type: "poll.denied" }).state).toEqual({
      type: "failed",
      reason: "denied",
    })
    expect(transitionFreecodeSignIn(waiting, { type: "poll.expired" }).state).toEqual({
      type: "failed",
      reason: "expired",
    })
    expect(transitionFreecodeSignIn(waiting, { type: "poll.failed", message: "502" }).state).toEqual({
      type: "failed",
      reason: "request",
      message: "502",
    })
  })
})
