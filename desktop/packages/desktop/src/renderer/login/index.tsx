import { Button } from "@opencode/ui/button"
import { Wordmark } from "@opencode/ui/wordmark"
import { useLanguage } from "@opencode/app/desktop"
import { createSignal, onCleanup, onMount, Show } from "solid-js"
import type { ElectronAPI } from "../api-types"
import type { Login, Status } from "../../shared/ipc-rpc/freecode"
import { activationFailed, idle, transition, type GateEffect, type GateEvent, type GateState } from "./machine"
import "./login.css"

/**
 * The window's front door.
 *
 * This build has one funded provider and no account service of its own, so nothing behind this screen
 * works until the device is signed in: the app interface is never mounted, the server's provider list is
 * never shown, and there is no skip. A signed-in device goes straight through; a signed-out one has to
 * finish the grant, and a grant that fails keeps the screen up with the button to try again.
 */
export function LoginGate(props: {
  api: ElectronAPI
  /** The provider state read once at startup, before the first paint. */
  initial: Status
  onReady: () => void
}) {
  const language = useLanguage()
  const platform = props.api
  const [state, setState] = createSignal<GateState>(idle)
  let timer: ReturnType<typeof setTimeout> | undefined
  let alive = true

  const settle = (event: GateEvent) => {
    const next = transition(state(), event)

    setState(next.state)
    next.effects.forEach(run)
  }

  const run = (effect: GateEffect) => {
    clearTimeout(timer)

    if (effect.type === "begin") return begin()

    if (effect.type === "await-ready") return void awaitReady()

    if (effect.type === "stop") return

    timer = setTimeout(poll, effect.delayMs)
  }

  const begin = () => {
    void platform.beginFreecodeLogin().then(
      (login) => {
        settle({ type: "started", login })
        open(login)
      },
      (error: Error) => settle({ type: "start.failed", message: message(error) }),
    )
  }

  const open = (login: Login) => {
    // The system browser owns the approval page. Not opening it is not a failure to sign in: the code
    // stays on screen for exactly that case.
    platform.openExternal(login.url)
  }

  const poll = () => {
    void platform.pollFreecodeLogin().then(
      (result) => {
        if (result.status === "authenticated") return settle({ type: "poll.authenticated" })

        if (result.status === "denied") return settle({ type: "poll.denied" })

        if (result.status === "expired") return settle({ type: "poll.expired" })

        if (result.status === "failed") return settle({ type: "poll.failed", message: result.error })

        settle({ type: "poll.waiting", intervalSeconds: result.intervalSeconds })
      },
      (error: Error) => settle({ type: "poll.failed", message: message(error) }),
    )
  }

  // Approval only means main started the relay; the window opens once the provider reports ready.
  const awaitReady = () => {
    void platform.getFreecodeStatus().then(
      (status) => {
        if (!alive) return

        if (status.status === "ready") return props.onReady()

        if (status.status === "failed") return setState(activationFailed(status.error).state)

        timer = setTimeout(awaitReady, 500)
      },
      (error: Error) => {
        if (alive) setState(activationFailed(message(error)).state)
      },
    )
  }

  onMount(() => {
    // A window opened while the provider was already connecting does not need a fresh grant; it waits.
    if (props.initial.status === "starting") {
      setState({ type: "authenticating" })
      awaitReady()
    }
  })

  onCleanup(() => {
    alive = false
    clearTimeout(timer)
    clearTimeout(copiedTimer)
  })

  const busy = () => state().type === "starting" || state().type === "waiting" || state().type === "authenticating"

  const code = () => {
    const current = state()

    return current.type === "waiting" ? current.login.userCode : undefined
  }

  // The page the code is typed into. The browser usually opens pre-filled; this is the way in when it did
  // not open, or when the human approves from another device.
  const link = () => {
    const current = state()

    return current.type === "waiting" ? current.login.verificationUri : undefined
  }

  const [copied, setCopied] = createSignal(false)
  let copiedTimer: ReturnType<typeof setTimeout> | undefined

  const copy = (url: string) => {
    void props.api.writeClipboardText(url).then(
      () => {
        setCopied(true)
        clearTimeout(copiedTimer)
        copiedTimer = setTimeout(() => setCopied(false), 2000)
      },
      () => undefined,
    )
  }

  return (
    <div
      data-component="login-gate"
      class="h-dvh w-screen flex flex-col items-center justify-center bg-v2-background-bg-base px-6"
    >
      <div class="w-full max-w-[400px] flex flex-col gap-8">
        <Wordmark class="w-[190px] self-center text-v2-text-text-base" muted={false} />

        <div class="flex flex-col gap-2 text-center">
          <h1 class="text-16-medium text-v2-text-text-base">{language.t("login.title")}</h1>
          <p class="text-13-regular text-v2-text-text-muted">{language.t("login.description")}</p>
        </div>

        <Show when={code()}>
          {(current) => (
            <div class="flex flex-col gap-3 rounded-[8px] bg-v2-background-bg-layer-01 px-4 py-3">
              <span class="text-11-regular uppercase tracking-wide text-v2-text-text-faint">
                {language.t("login.code.label")}
              </span>
              <span class="text-16-medium tracking-[0.2em] text-v2-text-text-base">{current()}</span>
              <span class="text-12-regular text-v2-text-text-muted">{language.t("login.code.hint")}</span>
              <Show when={link()}>
                {(url) => (
                  <div class="flex flex-col gap-2 border-t border-v2-border-border-base pt-3">
                    <span class="text-11-regular uppercase tracking-wide text-v2-text-text-faint">
                      {language.t("login.link.label")}
                    </span>
                    <div class="flex items-center gap-2">
                      <span
                        data-selectable
                        class="min-w-0 flex-1 truncate font-mono text-12-regular text-v2-text-text-base"
                      >
                        {url()}
                      </span>
                      <Button variant="ghost" size="small" onClick={() => copy(url())}>
                        {copied() ? language.t("login.link.copied") : language.t("login.link.copy")}
                      </Button>
                    </div>
                  </div>
                )}
              </Show>
            </div>
          )}
        </Show>

        <div class="flex flex-col items-center gap-3">
          <Show
            when={!busy()}
            fallback={
              <span class="text-13-regular text-v2-text-text-muted" role="status">
                {state().type === "authenticating" ? language.t("login.authenticating") : language.t("login.waiting")}
              </span>
            }
          >
            <Button
              variant="submit"
              size="large"
              class="w-full"
              data-action="login-gate-sign-in"
              onClick={() => settle({ type: "start" })}
            >
              {state().type === "failed" ? language.t("login.action.retry") : language.t("login.action")}
            </Button>
          </Show>

          <Show when={failure(language, state())}>
            {(text) => (
              <p class="text-12-regular text-v2-text-text-muted text-center" role="alert">
                {text()}
              </p>
            )}
          </Show>

        </div>
      </div>
    </div>
  )
}

function failure(language: ReturnType<typeof useLanguage>, state: GateState) {
  if (state.type !== "failed") return undefined

  if (state.reason === "denied") return language.t("login.failed.denied")

  if (state.reason === "expired") return language.t("login.failed.expired")

  if (state.reason === "activation") return language.t("login.failed.activation", { error: state.message ?? "" })

  return language.t("login.failed.request", { error: state.message ?? "" })
}

// The rejection value crosses the IPC boundary undecoded: an rpc failure carries whatever the handler
// failed with, and a defect whatever it threw. It is only ever shown, so anything else is stringified.
// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- see above
function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
