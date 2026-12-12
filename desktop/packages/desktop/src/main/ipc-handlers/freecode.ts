import { Effect } from "effect"
import { FreecodeRpcs } from "../../shared/ipc-rpc"
import { Freecode } from "../freecode"

export const freecodeHandlers = FreecodeRpcs.toLayer(
  Effect.gen(function* () {
    return FreecodeRpcs.of({
      FreecodeGetStatus: () => Effect.sync(() => Freecode.status()),
      // Spend moves with every request, so the row reloads this rather than caching it. A signed-out
      // install has no account to measure and gets `null`, which the row renders as the sign-in state.
      FreecodeGetUsage: () => Effect.promise(() => Freecode.usage()).pipe(Effect.orDie, Effect.map((usage) => usage ?? null)),
      // The device grant is a network round trip. Its failures are defects here: the rpc contract has no
      // typed error channel, so a rejected promise surfaces to the settings row instead of hanging it.
      FreecodeBeginLogin: () => Effect.promise(() => Freecode.beginLogin()).pipe(Effect.orDie),
      FreecodePollLogin: () => Effect.promise(() => Freecode.pollBeginLogin()).pipe(Effect.orDie),
      FreecodeLogout: () => Effect.promise(() => Freecode.logout()).pipe(Effect.orDie),
    })
  }),
)
