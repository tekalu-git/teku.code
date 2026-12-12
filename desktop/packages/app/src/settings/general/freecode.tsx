import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { Loader } from "@opencode/ui/loader"
import { createSignal, onCleanup, onMount, Show, type Component } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform, type FreecodeLogin, type FreecodeStatus } from "@/runtime/platform/platform"
import { SettingsRow } from "@/settings/row"
import {
  transitionFreecodeSignIn,
  type FreecodeSignInEffect,
  type FreecodeSignInEvent,
  type FreecodeSignInState,
} from "./freecode-machine"

type Language = ReturnType<typeof useLanguage>

/**
 * The funded model's account: who this install answers for, and the device grant that signs it in.
 *
 * Main owns the credential, the relay and the provider config, so this row only reads the status and starts
 * or ends a grant. A signed-out install keeps working on whatever providers it already had.
 */
export const FreecodeAccountSetting: Component = () => {
  const language = useLanguage()
  const platform = usePlatform()
  const dialog = useDialog()
  const [status, setStatus] = createSignal<FreecodeStatus>()
  const load = platform.getFreecodeStatus

  const read = () => {
    if (!load) return

    void load().then(setStatus, (error: Error) => setStatus({ status: "failed", error: message(error) }))
  }

  const signOut = () => {
    const out = platform.freecodeLogout

    if (!out) return

    void out().then(read, () => undefined)
  }

  onMount(read)

  return (
    <Show when={load}>
      <SettingsRow
        title={language.t("settings.general.row.freecode.title")}
        description={describe(language, status(), language.t("settings.general.row.freecode.description"))}
      >
        <Show
          when={status()?.status === "ready"}
          fallback={
            <Show
              when={status()?.status === "starting"}
              fallback={
                <Button
                  data-action="settings-freecode-sign-in"
                  onClick={() => dialog.show(() => <DialogFreecodeSignIn onSignedIn={read} />)}
                >
                  {language.t("settings.freecode.signIn")}
                </Button>
              }
            >
              <Loader class="size-4 shrink-0 text-v2-icon-icon-muted" />
            </Show>
          }
        >
          <Button variant="ghost" data-action="settings-freecode-sign-out" onClick={signOut}>
            {language.t("settings.freecode.signOut")}
          </Button>
        </Show>
      </SettingsRow>
    </Show>
  )
}

function describe(language: Language, status: FreecodeStatus | undefined, fallback: string) {
  if (!status || status.status === "signed-out") return fallback

  if (status.status === "starting") return language.t("settings.freecode.status.starting")

  if (status.status === "failed") return language.t("settings.freecode.status.failed", { error: status.error })

  const account = status.account.email ?? status.account.name ?? status.account.id
  const model = status.models.find((entry) => entry.id === status.model)?.name ?? status.model

  return language.t("settings.freecode.status.ready", { account, model })
}

/**
 * The device grant, shown while it waits.
 *
 * The browser opens straight away; the code stays on screen for the case where it did not, since that is
 * what a human types when the link landed on the wrong browser or the wrong machine.
 */
function DialogFreecodeSignIn(props: { onSignedIn: () => void }) {
  const language = useLanguage()
  const platform = usePlatform()
  const dialog = useDialog()
  const [state, setState] = createSignal<FreecodeSignInState>({ type: "starting" })
  let timer: ReturnType<typeof setTimeout> | undefined

  const settle = (event: FreecodeSignInEvent) => {
    const next = transitionFreecodeSignIn(state(), event)
    setState(next.state)
    next.effects.forEach(run)
  }

  const run = (effect: FreecodeSignInEffect) => {
    clearTimeout(timer)

    if (effect.type === "begin") return begin()

    if (effect.type === "stop") return

    timer = setTimeout(poll, effect.delayMs)
  }

  const begin = () => {
    const start = platform.beginFreecodeLogin

    if (!start) return settle({ type: "start.failed", message: "unavailable" })

    void start().then(
      (login) => {
        settle({ type: "started", login })
        open(login)
      },
      (error: Error) => settle({ type: "start.failed", message: message(error) }),
    )
  }

  const open = (login: FreecodeLogin) => {
    if (platform.openBrowser) {
      void platform.openBrowser(login.url).catch(() => undefined)

      return
    }

    platform.openExternal(login.url)
  }

  const poll = () => {
    const check = platform.pollFreecodeLogin

    if (!check) return settle({ type: "poll.failed", message: "unavailable" })

    void check().then(
      (result) => {
        if (result.status === "authenticated") {
          settle({ type: "poll.authenticated" })
          props.onSignedIn()

          if (!dialog.closing) dialog.close()

          return
        }

        if (result.status === "denied") return settle({ type: "poll.denied" })

        if (result.status === "expired") return settle({ type: "poll.expired" })

        settle({ type: "poll.waiting", intervalSeconds: result.intervalSeconds })
      },
      (error: Error) => settle({ type: "poll.failed", message: message(error) }),
    )
  }

  onMount(() => run({ type: "begin" }))
  onCleanup(() => clearTimeout(timer))

  const failed = () => state().type === "failed"

  return (
    <Dialog size="normal">
      <DialogHeader>
        <DialogTitleGroup
          title={language.t("settings.freecode.dialog.title")}
          description={language.t("settings.freecode.dialog.description")}
        />
      </DialogHeader>
      <DialogBody>
        <div class="flex flex-col gap-4 px-3 pb-3 text-[13px] font-[440] leading-5 tracking-[-0.04px] text-v2-text-text-muted">
          <Show when={code(state())}>
            {(current) => (
              <div class="flex flex-col gap-2">
                <span class="text-11-regular uppercase tracking-wide">
                  {language.t("settings.freecode.dialog.code")}
                </span>
                <span class="text-16-medium tracking-[0.2em] text-v2-text-text-base">{current()}</span>
              </div>
            )}
          </Show>
          <Show
            when={failure(language, state())}
            fallback={
              <div class="flex items-center gap-2">
                <Loader class="size-4 shrink-0 text-v2-icon-icon-muted" />
                <span>{language.t("settings.freecode.dialog.waiting")}</span>
              </div>
            }
          >
            {(current) => (
              <div role="alert" class="text-v2-state-fg-danger">
                {current()}
              </div>
            )}
          </Show>
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" disabled={dialog.closing} onClick={() => dialog.close()}>
          {failed() ? language.t("common.close") : language.t("common.cancel")}
        </Button>
      </DialogFooter>
    </Dialog>
  )
}

function code(state: FreecodeSignInState) {
  return state.type === "waiting" ? state.login.userCode : undefined
}

function failure(language: Language, state: FreecodeSignInState) {
  if (state.type !== "failed") return undefined

  if (state.reason === "denied") return language.t("settings.freecode.dialog.denied")

  if (state.reason === "expired") return language.t("settings.freecode.dialog.expired")

  return language.t("settings.freecode.dialog.requestFailed", { error: state.message ?? "" })
}

// The rejection value crosses the IPC boundary undecoded: an rpc failure carries whatever the handler
// failed with, and a defect whatever it threw. It is only ever shown, so anything else is stringified.
// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- see above
function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
