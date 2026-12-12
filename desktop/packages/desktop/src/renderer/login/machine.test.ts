import { describe, expect, test } from "bun:test"
import { idle, transition, type GateEvent, type GateState } from "./machine"

const login = {
  userCode: "ABCD-1234",
  url: "https://tekucode.dev/device?code=ABCD-1234",
  verificationUri: "https://tekucode.dev/device",
  expiresAt: 1_796_800_000_000,
}

// Folds events through the machine and keeps the effects of each step, the way the driver runs them.
function replay(events: readonly GateEvent[], from: GateState = idle) {
  return events.reduce<{ state: GateState; effects: string[] }>(
    (result, event) => {
      const next = transition(result.state, event)

      return { state: next.state, effects: [...result.effects, ...next.effects.map((effect) => effect.type)] }
    },
    { state: from, effects: [] },
  )
}

describe("login gate machine", () => {
  test("goes from idle to waiting and polls once, on the interval the response reports", () => {
    const started = replay([{ type: "start" }, { type: "started", login }])

    expect(started.state).toEqual({ type: "waiting", login, intervalSeconds: 5 })
    expect(started.effects).toEqual(["begin", "poll"])
  })

  test("re-reads the interval the poll response asks for", () => {
    const next = transition({ type: "waiting", login, intervalSeconds: 5 }, { type: "poll.waiting", intervalSeconds: 0 })

    // A peer that reports a sub-second interval would spin; the machine floors it at one second.
    expect(next.state).toEqual({ type: "waiting", login, intervalSeconds: 1 })
    expect(next.effects).toEqual([{ type: "poll", delayMs: 1000 }])
  })

  test("approval stops polling and waits for the provider to come up", () => {
    const approved = transition({ type: "waiting", login, intervalSeconds: 5 }, { type: "poll.authenticated" })

    expect(approved.state).toEqual({ type: "authenticating" })
    expect(approved.effects).toEqual([{ type: "await-ready" }])
  })

  test("a poll answer that lands after the grant closed is ignored, not a restart", () => {
    // The gate keeps polling while a human decides; a response for a flow already abandoned must not
    // pull the machine back into `waiting` and leave a timer running behind the screen.
    const late = transition({ type: "authenticating" }, { type: "poll.waiting", intervalSeconds: 5 })

    expect(late.state).toEqual({ type: "authenticating" })
    expect(late.effects).toEqual([])
  })

  test("every way the grant can end leaves the button to try again", () => {
    const denied = transition({ type: "waiting", login, intervalSeconds: 5 }, { type: "poll.denied" })
    const expired = transition({ type: "waiting", login, intervalSeconds: 5 }, { type: "poll.expired" })
    const rejected = transition({ type: "waiting", login, intervalSeconds: 5 }, { type: "poll.failed", message: "boom" })

    expect([denied.state, expired.state, rejected.state].map((state) => state.type)).toEqual([
      "failed",
      "failed",
      "failed",
    ])
    expect([denied, expired, rejected].map((result) => result.effects)).toEqual([
      [{ type: "stop" }],
      [{ type: "stop" }],
      [{ type: "stop" }],
    ])
  })

  test("pressing the button after a failure replaces it instead of stacking", () => {
    const failed: GateState = { type: "failed", reason: "expired" }
    const next = transition(failed, { type: "start" })

    expect(next.state).toEqual({ type: "starting" })
    expect(next.effects).toEqual([{ type: "begin" }])
  })
})
