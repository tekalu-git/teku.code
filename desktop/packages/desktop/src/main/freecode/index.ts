/* The shapes below are decoded from Freecode HTTP responses and device payloads this app does not own.
   The `record`, `text` and `number` helpers are the parse boundary; everything past them is typed. */
/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-conditional-empty-object-spread -- see the boundary note above */
export * as Freecode from "./index"

/**
 * The funded model, as the desktop app runs it.
 *
 * Startup order matters: the engine is spawned with `OPENCODE_CONFIG` pointed at this install's
 * generated config, so the first write has to land before the child reads it. The catalogue from the
 * previous run makes that write possible without a network round trip; a refresh follows in the
 * background and rewrites the config, which the engine reloads because it watches that file.
 *
 * Nothing here is fatal. Without a credential the app starts on whatever providers the user already
 * has, and a later sign-in lights the relay up without a relaunch.
 */
import { readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import type { Account, Login, LoginPoll, Status } from "../../shared/ipc-rpc/freecode"
import { account, fundedModels, loadCredential, pollLogin, startLogin, signOut } from "./auth"
import { buildConfig, writeConfig } from "./config"
import { credentialRoot, opencodeFile } from "./paths"
import { startRelay, type Relay } from "./relay"
import { usage } from "./usage"

export { AuthError, AUTH_ORIGIN, API_ORIGIN } from "./auth"

export { PROVIDER_ID } from "./config"

export type { Login, LoginPoll, Status, Usage } from "../../shared/ipc-rpc/freecode"

export { usage }

const catalogueFile = path.join(credentialRoot(), "funded.json")

type Catalogue = { models: Record<string, unknown>[]; defaultModel: string }

/** What the last run knew: the model list, and the account it was read for. */
type Cached = { readonly catalogue: Catalogue; readonly account?: Account }

let relay: Relay | undefined

let state: Status = { status: "signed-out" }

let booted: Promise<Status> | undefined

let refreshing: Promise<Status> | undefined

export function status(): Status {
  return state
}

/** The environment every engine spawn needs: the generated config path, whether or not it exists yet. */
export function environment() {
  return { OPENCODE_CONFIG: opencodeFile }
}

/** Start the layer once and write the config, or resolve to the signed-out state without failing. */
/**
 * The engine version this app was started beside, set once by the service layer.
 *
 * `buildConfig` runs before the engine is spawned, so the version cannot be read
 * back from the running service. The caller that resolves the binary already
 * knows it and hands it over here. Unset reads as 1.x, the generation a newer
 * engine can still mostly read.
 */
let engineVersion: string | undefined

/** Declare which engine generation the generated config must target. */
export function useEngineVersion(version: string | undefined) {
  engineVersion = version
}

export function start(): Promise<Status> {
  booted ??= run()

  return booted
}

async function run(): Promise<Status> {
  const credential = await loadCredential()

  if (!credential) {
    await writeEmptyConfig()

    return (state = { status: "signed-out" })
  }

  state = { status: "starting" }

  try {
    // The engine is spawned with this config, so the write has to land before the child reads it. The
    // previous run's catalogue and account make that possible without a network round trip; the refresh
    // below picks up anything that changed.
    const cached = await readCatalogue()
    const who = cached?.account ?? (await account())

    if (!who) throw new Error("authentication_required")

    const catalogue = cached?.catalogue ?? (await refreshCatalogue(who))
    const live = await startRelayRun(catalogue)

    await publish(catalogue, live)
    state = ready(catalogue, who)

    // The cached catalogue makes startup fast; this picks up a model added since the last run.
    void refresh()
  } catch (error) {
    return (state = { status: "failed", error: message(error) })
  }

  return state
}

/**
 * Re-read the account and catalogue, and rewrite the config.
 *
 * Runs after a sign-in and after startup, so a rotated token or a changed catalogue reaches the
 * engine without a relaunch.
 */
export function refresh(): Promise<Status> {
  refreshing ??= runRefresh().finally(() => {
    refreshing = undefined
  })

  return refreshing
}

async function runRefresh() {
  if (!(await loadCredential())) {
    await writeEmptyConfig()

    return (state = { status: "signed-out" })
  }

  try {
    const who = await account()

    if (!who) throw new Error("authentication_required")

    const catalogue = await refreshCatalogue(who)
    const live = await startRelayRun(catalogue)

    await publish(catalogue, live)

    return (state = ready(catalogue, who))
  } catch (error) {
    // A refresh that fails leaves the running relay and config alone: the last good model keeps working.
    return (state = { status: "failed", error: message(error) })
  }
}

/** Ensure a relay for this model id. Reuses the running one when the model still exists. */
async function startRelayRun(catalogue: Catalogue) {
  if (!relay || !catalogue.models.some((model) => modelId(model) === catalogue.defaultModel)) {
    await relay?.stop()
    relay = await startRelay({ model: catalogue.defaultModel })
  }

  return relay
}

async function publish(catalogue: Catalogue, live: Relay) {
  const { config } = await buildConfig({
    relayOrigin: live.origin,
    relayKey: live.key,
    models: catalogue.models,
    defaultModel: catalogue.defaultModel,
    // The agent section is written in the generation this engine reads; the two
    // are mutually exclusive and a mismatch either drops the prompt or refuses
    // to start.
    engineVersion,
  })

  await writeConfig(config)
}

function ready(catalogue: Catalogue, who: Account): Status {
  return {
    status: "ready",
    model: catalogue.defaultModel,
    models: catalogue.models.flatMap((model) => {
      const id = modelId(model)
      const name = model.label ?? model.name

      return id ? [{ id, name: typeof name === "string" && name ? name : id }] : []
    }),
    account: who,
  }
}

function modelId(model: Record<string, unknown>) {
  for (const key of ["id", "model", "slug"]) {
    const value = model[key]

    if (typeof value === "string" && value) return value
  }

  return undefined
}

/** The catalogue endpoint is the authority; the local copy only saves a round trip at startup. */
async function refreshCatalogue(who: Account): Promise<Catalogue> {
  const funded = await fundedModels()
  const catalogue: Catalogue = { models: funded.models, defaultModel: funded.defaultModel }

  await writeFile(catalogueFile, `${JSON.stringify({ ...catalogue, account: who }, null, 2)}\n`, { mode: 0o600 }).catch(
    () => {},
  )

  return catalogue
}

async function readCatalogue(): Promise<Cached | undefined> {
  try {
    const parsed = JSON.parse(await readFile(catalogueFile, "utf8")) as Partial<Catalogue & { account: unknown }>

    if (!Array.isArray(parsed.models) || !parsed.models.length) return undefined

    if (typeof parsed.defaultModel !== "string") return undefined

    return {
      catalogue: { models: parsed.models, defaultModel: parsed.defaultModel },
      account: decodeAccount(parsed.account),
    }
  } catch {
    return undefined
  }
}

// Written by this app and read back here, so a malformed entry only means the next run asks the API.
function decodeAccount(value: unknown): Account | undefined {
  if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "string") return undefined

  return {
    id: value.id,
    ...("email" in value && typeof value.email === "string" ? { email: value.email } : {}),
    ...("name" in value && typeof value.name === "string" ? { name: value.name } : {}),
    ...("tier" in value && typeof value.tier === "string" ? { tier: value.tier } : {}),
  }
}

/**
 * `{}` clears the provider on the next reload, which is what a signed-out install should run.
 *
 * `enabled_providers: []` is a deny-all in the engine's config normalizer, and it is what keeps the
 * upstream catalogue — Ollama Cloud, Nvidia, the free tier — out of a signed-out install. Without it the
 * picker lists providers this build has no funded route to and a new user picks one that cannot answer.
 */
async function writeEmptyConfig() {
  await writeConfig({ enabled_providers: [] })
}

let flow: Awaited<ReturnType<typeof startLogin>> | undefined

export async function beginLogin(): Promise<Login> {
  flow = await startLogin()

  return {
    userCode: flow.userCode,
    url: flow.url,
    verificationUri: flow.verificationUri,
    expiresAt: flow.expiresAt,
  }
}

/**
 * Consecutive polls that failed for a reason that is not the grant's own state.
 *
 * A device grant is polled every few seconds for minutes, and one failed request
 * (a proxy, a sleeping laptop, a flaky Wi-Fi handoff) is not a failed sign-in.
 * Only when the failures pile up is the user told something is wrong.
 */
let pollErrors = 0
const POLL_ERROR_LIMIT = 5

/** Poll the flow `beginLogin` started, and activate the provider once the device is approved. */
export async function pollBeginLogin(): Promise<LoginPoll> {
  if (!flow) throw new Error("no_login_in_progress")

  let result: Awaited<ReturnType<typeof pollLogin>>
  try {
    result = await pollLogin(flow)
    pollErrors = 0
  } catch (error) {
    // Treated as "not yet", not as a defect: throwing here crosses the rpc
    // boundary as a defect and the UI can only say "IPC handler failed".
    pollErrors += 1
    if (pollErrors < POLL_ERROR_LIMIT) {
      return { status: "waiting", intervalSeconds: flow.intervalSeconds }
    }
    return { status: "failed", error: message(error) }
  }

  if (result.status !== "authenticated") return result

  flow = undefined
  pollErrors = 0
  const next = await refresh()

  if (next.status !== "ready") {
    // Reported, not thrown: a defect here would reach the renderer as a generic
    // IPC failure and hide the reason (a failed activation, a missing credential).
    return { status: "failed", error: next.status === "failed" ? next.error : "authentication_required" }
  }

  return { status: "authenticated", account: result.user, model: next.model }
}

/** Forget this device's credential and drop the provider. Shares the CLI's store: one identity, one sign-out. */
export async function logout() {
  signOut()
  flow = undefined

  await rm(path.join(credentialRoot(), "session.json"), { force: true })
  await rm(catalogueFile, { force: true })
  await relay?.stop()
  relay = undefined
  await writeEmptyConfig()

  state = { status: "signed-out" }
}

export async function stop() {
  await relay?.stop()
  relay = undefined
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
