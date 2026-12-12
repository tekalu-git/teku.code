import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"

// The funded model is the one provider this build ships with. Main owns the credential, the relay and
// the generated config; the renderer only ever sees who is signed in and which model answers.

export const FreecodeAccount = Schema.Struct({
  id: Schema.String,
  email: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  tier: Schema.optionalKey(Schema.String),
})

export const FreecodeModel = Schema.Struct({ id: Schema.String, name: Schema.String })

export const FreecodeStatus = Schema.Union([
  Schema.Struct({ status: Schema.Literal("signed-out") }),
  Schema.Struct({ status: Schema.Literal("starting") }),
  Schema.Struct({
    status: Schema.Literal("ready"),
    model: Schema.String,
    models: Schema.Array(FreecodeModel),
    account: FreecodeAccount,
  }),
  Schema.Struct({ status: Schema.Literal("failed"), error: Schema.String }),
])

export const FreecodeLogin = Schema.Struct({
  userCode: Schema.String,
  url: Schema.String,
  verificationUri: Schema.String,
  expiresAt: Schema.Number,
})

export const FreecodeLoginPoll = Schema.Union([
  Schema.Struct({ status: Schema.Literal("waiting"), intervalSeconds: Schema.Number }),
  Schema.Struct({ status: Schema.Literal("denied") }),
  Schema.Struct({ status: Schema.Literal("expired") }),
  // A poll that ended in a state the UI must show: a gate refusal, a failed
  // activation, a missing credential. Without this variant main had to throw,
  // and a throw crosses the rpc boundary as a defect, which the renderer can
  // only report as "Desktop IPC handler failed" — true, and useless.
  Schema.Struct({ status: Schema.Literal("failed"), error: Schema.String }),
  Schema.Struct({
    status: Schema.Literal("authenticated"),
    account: FreecodeAccount,
    model: Schema.String,
  }),
])

/** One day of funded-model activity, as the account reports it. */
export const FreecodeUsageDay = Schema.Struct({
  /** `YYYY-MM-DD`. */
  day: Schema.String,
  active: Schema.Boolean,
  tokens: Schema.Number,
})

/**
 * The funded model's allowance and the activity behind it.
 *
 * The numbers cover the account, not this install: a second machine signed in the same way sees the
 * same day, so these are read live and never cached across a session.
 */
export const FreecodeUsage = Schema.Struct({
  /** Today's share of the allowance, 0 to 100. */
  percent: Schema.Number,
  /** When today's allowance resets, in milliseconds. */
  resetsAt: Schema.Number,
  days: Schema.Array(FreecodeUsageDay),
  windowDays: Schema.Number,
  messages: Schema.Number,
  tokens: Schema.Number,
  memberSince: Schema.optionalKey(Schema.Number),
})

/** Current provider state, read on every settings render and after each poll. */
export const FreecodeGetStatus = Rpc.make("FreecodeGetStatus", { success: FreecodeStatus })

/** The funded model's usage, or `null` while this install is signed out. */
export const FreecodeGetUsage = Rpc.make("FreecodeGetUsage", {
  success: Schema.NullOr(FreecodeUsage),
})

export type Status = typeof FreecodeStatus.Type

export type Usage = typeof FreecodeUsage.Type

export type UsageDay = typeof FreecodeUsageDay.Type

export type Account = typeof FreecodeAccount.Type

export type Model = typeof FreecodeModel.Type

export type Login = typeof FreecodeLogin.Type

export type LoginPoll = typeof FreecodeLoginPoll.Type

/** Start a device grant. Returns the code and URL a human opens in a browser. */
export const FreecodeBeginLogin = Rpc.make("FreecodeBeginLogin", { success: FreecodeLogin })

/** One poll of the grant `FreecodeBeginLogin` started. */
export const FreecodePollLogin = Rpc.make("FreecodePollLogin", { success: FreecodeLoginPoll })

/** Forget this device's credential. Shared with the CLI: one identity, one sign-out. */
export const FreecodeLogout = Rpc.make("FreecodeLogout")

export const FreecodeRpcs = RpcGroup.make(
  FreecodeGetStatus,
  FreecodeGetUsage,
  FreecodeBeginLogin,
  FreecodePollLogin,
  FreecodeLogout,
)
