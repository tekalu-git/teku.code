/* The shapes below are decoded from a Freecode HTTP response this app does not own.
   The `record`, `number` and `text` helpers are the parse boundary; everything past them is typed. */
/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-conditional-empty-object-spread -- see the boundary note above */
/**
 * The funded model's usage, as `GET /api/workspace/usage` reports it:
 *
 *   today.usedRatio   the share of today's allowance already spent, 0 to 1
 *   today.resetsAt    when that allowance comes back
 *   activity.days     one entry per day in the window, with the tokens it moved
 *   totals            every message this account has sent, and its tokens
 *
 * Nothing here is billed against this install alone: the numbers cover the account, so a second
 * machine signed in the same way sees the same day. Read them, never cache them across a session.
 */
import { apiRequest, AuthError } from "./auth"

export type UsageDay = { day: string; active: boolean; tokens: number }

export type Usage = {
  /** Today's share of the allowance, as a percentage from 0 to 100. */
  percent: number
  /** When today's allowance resets, in milliseconds. */
  resetsAt: number
  days: UsageDay[]
  windowDays: number
  messages: number
  tokens: number
  memberSince?: number
}

/**
 * Today's allowance and the recent activity behind it.
 *
 * A signed-out install has no account to measure, so it reports none rather than an empty meter:
 * callers show the sign-in row instead of a zero.
 */
export async function usage(): Promise<Usage | undefined> {
  const result = await apiRequest("/api/workspace/usage").catch((error: unknown) => {
    // A missing credential is an answer, not a failure: the account row already says how to sign in.
    if (error instanceof AuthError && error.code === "authentication_required") return undefined

    throw error
  })

  if (!result) return undefined

  const { response, payload } = result

  if (!response.ok) throw new AuthError("usage_failed", { status: response.status })

  const body = record(record(payload).usage)
  const today = record(body.today)
  const activity = record(body.activity)
  const totals = record(body.totals)

  return {
    percent: percent(today.usedRatio),
    resetsAt: date(today.resetsAt) ?? Date.now(),
    days: (Array.isArray(activity.days) ? activity.days : []).flatMap((entry) => {
      const day = record(entry)
      const name = text(day.day)

      return name ? [{ day: name, active: day.active === true, tokens: count(day.tokens) }] : []
    }),
    windowDays: count(activity.windowDays) || 30,
    messages: count(totals.messages),
    tokens: count(totals.tokens),
    memberSince: date(body.memberSince),
  }
}

function record(value: unknown) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function text(value: unknown) {
  return typeof value === "string" && value ? value : undefined
}

function count(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

/** A ratio the server sends as a fraction of one; clamped because a float can land a hair over. */
function percent(value: unknown) {
  const ratio = typeof value === "number" && Number.isFinite(value) ? value : 0

  return Math.min(100, Math.max(0, ratio * 100))
}

function date(value: unknown) {
  if (typeof value !== "string" || !value) return undefined

  const at = Date.parse(value)

  return Number.isFinite(at) ? at : undefined
}
