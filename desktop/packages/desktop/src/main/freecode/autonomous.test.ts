import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// `paths` reads TEKUCODE_HOME at import time, so this must be set before any
// module that touches it is loaded.
const root = mkdtempSync(path.join(tmpdir(), "tekucode-autonomous-"))

process.env.TEKUCODE_HOME = root

const { AUTONOMOUS_PROMPT, AUTONOMOUS_PERMISSIONS, engineMajor } = await import("./autonomous")
const { buildConfig } = await import("./config")

afterAll(() => rmSync(root, { recursive: true, force: true }))

describe("autonomous agent", () => {
  test("the prompt forbids stopping to ask", () => {
    // This is the whole point of the agent: with nobody at the keyboard, a
    // question is a dead session.
    expect(AUTONOMOUS_PROMPT).toContain("Never stop to ask")
    expect(AUTONOMOUS_PROMPT).toContain("There is no one to answer")
    expect(AUTONOMOUS_PERMISSIONS.question).toBe("deny")
  })

  test("the prompt treats screenshots as the verification for visual work", () => {
    expect(AUTONOMOUS_PROMPT).toContain("Screenshots are how you see")
    // Every supported platform's capture must be named, or the model skips it.
    expect(AUTONOMOUS_PROMPT).toContain("grim /tmp/step.png")
    expect(AUTONOMOUS_PROMPT).toContain("import -window root")
    expect(AUTONOMOUS_PROMPT).toContain("CopyFromScreen")
  })

  test("the prompt knows a capture can succeed and still be black", () => {
    // Learned from a real run on a headless Windows session: CopyFromScreen threw
    // "The handle is invalid", BitBlt produced an all-black PNG, and PrintWindow
    // per window was the only thing that rendered. Without this the agent either
    // reports a blank screen as fact or gives up.
    expect(AUTONOMOUS_PROMPT).toContain("The handle is invalid")
    expect(AUTONOMOUS_PROMPT).toContain("PrintWindow")
    expect(AUTONOMOUS_PROMPT).toContain("mean brightness is 0")
    expect(AUTONOMOUS_PROMPT).toContain("failed measurement")
  })

  test("the prompt defines when to stop", () => {
    expect(AUTONOMOUS_PROMPT).toContain("## When you stop")
    expect(AUTONOMOUS_PROMPT).toContain("no measurable improvement")
  })

  test("an engine version decides the generation, unknown reads as 2.x", () => {
    expect(engineMajor("1.19.6")).toBe(1)
    expect(engineMajor("2.4.6")).toBe(2)
    expect(engineMajor("v2.4.6")).toBe(2)
    // This app is built against a 2.x engine and its store reads the 2.x
    // shapes, so an unusable version must not hand it a 1.x config.
    expect(engineMajor(undefined)).toBe(2)
    expect(engineMajor("not-a-version")).toBe(2)
    expect(engineMajor("0.0.0-dev-14420")).toBe(2)
    expect(engineMajor(undefined, 1)).toBe(1)
  })

  test("the config carries the agent in the generation the engine reads", async () => {
    const base = {
      relayOrigin: "http://127.0.0.1:1",
      relayKey: "k",
      models: [{ id: "free" }],
    }
    const one = await buildConfig({ ...base, engineVersion: "1.19.6" })
    const two = await buildConfig({ ...base, engineVersion: "2.4.6" })

    // Each generation refuses the other's key, and 1.x refuses the 2.x
    // ruleset outright, so exactly one key may be present.
    expect(one.config.agents).toBeUndefined()
    expect(two.config.agent).toBeUndefined()

    const v1 = one.config.agent as Record<string, Record<string, unknown>>
    const v2 = two.config.agents as Record<string, Record<string, unknown>>

    expect(v1.autonomous.mode).toBe("primary")
    expect(v1.autonomous.prompt).toContain("Never stop to ask")
    expect(v1.autonomous.permission).toMatchObject({ question: "deny" })
    expect(v1.autonomous.system).toBeUndefined()

    expect(v2.autonomous.mode).toBe("primary")
    expect(v2.autonomous.system).toContain("Never stop to ask")
    expect(v2.autonomous.prompt).toBeUndefined()
    expect(v2.autonomous.permissions).toEqual(
      expect.arrayContaining([{ action: "question", resource: "*", effect: "deny" }]),
    )
  })
})
