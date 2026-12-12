import { access, unlink } from "node:fs/promises"
import { readFileSync, writeFileSync } from "node:fs"
import http from "node:http"
import { join } from "node:path"
import { getCACertificates, setDefaultCACertificates } from "node:tls"
import { app, shell } from "electron"
import { Effect, Option, Path, Schema } from "effect"
import { APP_USER_MODEL_ID } from "../constants"
import { isCollidingDevShortcut } from "../identity"
import { DesktopPaths } from "../paths"
import { getUserShell, loadShellEnv } from "../service/shell-env"
import { registerRendererProtocol, setDockIcon, setProtocolReporter } from "../windows"
import { scoped } from "../native/logging"
import { applySpellcheck, spellcheckMenuItems } from "../native/spellcheck"
import { nativeT } from "../native/translations"

// electron-context-menu attaches to every existing and future window, so it can load once the first
// window is up instead of holding up startup with its dependency tree.
export const installContextMenu = Effect.gen(function* () {
  const { default: contextMenu } = yield* Effect.promise(() => import("electron-context-menu"))
  contextMenu({
    showSaveImageAs: true,
    showLookUpSelection: false,
    showSearchWithGoogle: false,
    // Getters, because electron-context-menu reads the labels each time the menu opens.
    labels: {
      get cut() {
        return nativeT("desktop.menu.cut")
      },
      get copy() {
        return nativeT("desktop.menu.copy")
      },
      get paste() {
        return nativeT("desktop.menu.paste")
      },
      get selectAll() {
        return nativeT("desktop.menu.selectAll")
      },
    },
    append: (_actions, params) => (params.isEditable ? spellcheckMenuItems() : []),
  })
})

export const prepareApplicationEnvironment = Effect.gen(function* () {
  yield* loadSystemCertificates
  yield* loadProxyEnvironment
})

export const preferApplicationEnvironment = Effect.gen(function* () {
  const shell = process.platform === "win32" ? null : getUserShell()
  const shellEnv = shell ? yield* cachedShellEnv(shell) : null
  yield* Effect.sync(() => applyShellEnv(shellEnv))
})

/** The env an interactive and login shell reported, or null when there is none to apply. */
type ShellEnv = Record<string, string> | null

/**
 * How long a probe result is reused before the next launch probes again.
 *
 * The interactive probe runs the user's rc files, which is the single largest step of startup: 1.2 s
 * here, and seconds with a plugin manager. The answer only changes when the user edits those files or
 * installs a tool, so it is written to disk and reused, and the engine inherits it as before.
 */
const SHELL_ENV_TTL_MS = 6 * 60 * 60 * 1000

/**
 * The shell environment, from the cache when this machine already probed one.
 *
 * Reading the cache is a synchronous file read of a few kilobytes, so it costs nothing next to the
 * probe it replaces. A read that fails, a cache written by another shell, and an expired cache all
 * fall back to the real probe; an expired one is probed in the background so the next launch is fast
 * without holding this one.
 */
const cachedShellEnv = Effect.fn("ShellEnv.cached")(function* (shell: string) {
  const cached = readShellEnvCache(shell)

  if (cached && Date.now() - cached.at < SHELL_ENV_TTL_MS) return cached.env

  if (cached) {
    yield* Effect.forkScoped(
      loadShellEnv(shell).pipe(
        Effect.andThen((env) => Effect.sync(() => writeShellEnvCache(shell, env))),
        Effect.catch((error) => Effect.logWarning("shell env refresh failed", { error })),
      ),
    )

    return cached.env
  }

  const env = yield* loadShellEnv(shell)

  yield* Effect.sync(() => writeShellEnvCache(shell, env))

  return env
})

/** Pushes the shell's environment onto this process, minus the directories that describe its launcher. */
function applyShellEnv(shellEnv: ShellEnv) {
  // The shell's XDG directories describe whatever launched it, never this app. `configureApplication`
  // pinned them to this install's own tree, and the shell must not hand the engine another install's
  // config, data or state directories back.
  for (const name of Object.keys(shellEnv ?? {})) if (name.startsWith("XDG_")) delete shellEnv![name]
  Object.assign(process.env, {
    ...shellEnv,
    OPENCODE_EXPERIMENTAL_ICON_DISCOVERY: "true",
    OPENCODE_EXPERIMENTAL_FILEWATCHER: "true",
    OPENCODE_CLIENT: "desktop",
  })
}

const ShellEnvCache = Schema.Struct({
  shell: Schema.String,
  at: Schema.Number,
  env: Schema.Record(Schema.String, Schema.String),
})

function shellEnvCachePath() {
  return join(app.getPath("userData"), "shell-env.json")
}

// Synchronous on purpose: this sits on the path to the engine spawn, and a queued async read waits
// behind everything else the main thread is doing at that moment.
function readShellEnvCache(shell: string) {
  try {
    const parsed = Option.getOrUndefined(
      Schema.decodeUnknownOption(ShellEnvCache)(JSON.parse(readFileSync(shellEnvCachePath(), "utf8"))),
    )

    // A cache written under another shell describes that shell's PATH, not this one's.
    return parsed?.shell === shell ? parsed : undefined
  } catch {
    return undefined
  }
}

function writeShellEnvCache(shell: string, env: ShellEnv) {
  // An empty probe is not worth replaying; the next launch probes again.
  if (!env) return

  try {
    writeFileSync(shellEnvCachePath(), JSON.stringify({ shell, at: Date.now(), env }, null, 2), { mode: 0o600 })
  } catch {
    // Written for the next launch only, so a failed write costs that launch its shortcut, nothing else.
  }
}

export const prepareDesktop = Effect.gen(function* () {
  const path = yield* Path.Path
  const paths = yield* DesktopPaths.resolve

  if (app.isPackaged || process.env.OPENCODE_DESKTOP_DISABLE_PROTOCOL_REGISTRATION !== "1")
    app.setAsDefaultProtocolClient("opencode")
  const runFork = Effect.runForkWith(yield* Effect.context())
  setProtocolReporter((level, message, data) =>
    runFork(scoped("protocol", level === "error" ? Effect.logError(message, data) : Effect.logWarning(message, data))),
  )
  registerRendererProtocol(paths.rendererRoot)
  setDockIcon(path, paths)
  applySpellcheck()
  yield* removeCollidingDevShortcut
})

// Earlier unpackaged dev runs shared `ai.opencode.desktop.dev`, so Electron's Windows toast
// activator wrote a Start Menu `Electron.lnk` that shadows the installed OpenCode Dev shortcut and
// routes notification clicks to bare `electron.exe`. Remove it if it still claims this channel's AUMID.
const removeCollidingDevShortcut = Effect.gen(function* () {
  if (process.platform !== "win32" || !app.isPackaged) return

  const path = yield* Path.Path

  const shortcutPath = path.join(
    app.getPath("appData"),
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
    "Electron.lnk",
  )

  const exists = yield* Effect.tryPromise(() => access(shortcutPath)).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )

  if (!exists) return

  const shortcut = yield* Effect.try(() => shell.readShortcutLink(shortcutPath)).pipe(
    Effect.orElseSucceed(() => undefined),
  )

  if (!shortcut || !isCollidingDevShortcut(shortcut, APP_USER_MODEL_ID, process.execPath)) return

  yield* Effect.tryPromise(() => unlink(shortcutPath)).pipe(
    Effect.andThen(
      Effect.logInfo("removed colliding Electron Start Menu shortcut", {
        shortcutPath,
        target: shortcut.target,
        appUserModelID: APP_USER_MODEL_ID,
      }),
    ),
    Effect.catch((error) => Effect.logWarning("failed to remove colliding Electron Start Menu shortcut", { error })),
  )
})

export const loadProxyEnvironment = Effect.gen(function* () {
  yield* Effect.try(() => {
    ensureLoopbackNoProxy()
    // SAFETY: Electron 41.2 ships a Node with http.setGlobalProxyFromEnv, which the current @types/node lacks.
    const proxyAwareHttp = http as typeof http & { setGlobalProxyFromEnv(): void }
    proxyAwareHttp.setGlobalProxyFromEnv()
  }).pipe(Effect.catch((error) => Effect.logWarning("failed to load proxy environment", { error })))
})

const loadSystemCertificates = Effect.try({
  try: () => {
    setDefaultCACertificates([...new Set([...getCACertificates("default"), ...getCACertificates("system")])])
  },
  catch: (error) => error,
}).pipe(Effect.catch((error) => Effect.logWarning("failed to load system certificates", { error })))

// Bun reads lowercase `no_proxy` alone whenever it is set, so both spellings get the same merged list.
function ensureLoopbackNoProxy() {
  const noProxy = [
    ...new Set(
      [process.env.NO_PROXY, process.env.no_proxy, "127.0.0.1,localhost,::1"].flatMap((value) =>
        (value ?? "").split(",").flatMap((entry) => entry.trim() || []),
      ),
    ),
  ].join(",")

  process.env.NO_PROXY = noProxy
  process.env.no_proxy = noProxy
}
