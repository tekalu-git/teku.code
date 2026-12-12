/* The shapes below are decoded from Freecode HTTP responses and device payloads this app does not own.
   The `record`, `text` and `number` helpers are the parse boundary; everything past them is typed. */
/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-conditional-empty-object-spread -- see the boundary note above */
/**
 * Freecode auth for the desktop app.
 *
 * OAuth 2.0 device grant against `auth.freecode.sh`, proof-of-possession signed with a local P-256
 * key, refresh tokens rotated on every use. The stored credential belongs to this install alone:
 * the Freecode desktop app keeps its own session under `~/.freecode/native/desktop` and that chain
 * is never read, so signing in here cannot log that app out.
 *
 *   POST /api/auth/device/code                          start the device grant
 *   POST /api/auth/oauth2/token   (device_code grant)   exchange for tokens
 *   POST /api/auth/oauth2/token   (refresh_token grant) rotate
 *   GET  /api/auth/get-session                          who is signed in
 *
 * Authenticated calls carry `authorization: DPoP <access token>` plus a `DPoP` proof whose `ath`
 * claim binds the token.
 */
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises"
import { createProof, generateKey, isPrivateKey, type PrivateKey } from "./dpop"
import { installationId, machineHeader } from "./machine"
import { credentialRoot, installationFile, sessionFile } from "./paths"

export const AUTH_ORIGIN = process.env.TEKUCODE_AUTH_URL || "https://auth.freecode.sh"

export const API_ORIGIN = process.env.TEKUCODE_API_URL || "https://api.freecode.sh"

const CLIENT_ID = "freecode-cli"

const SCOPE = "openid profile email offline_access freecode:inference"

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"

const REFRESH_GRANT = "refresh_token"

const VERSION = "0.1.0"

export type Credential = { refreshToken: string; key: PrivateKey }

type Live = { accessToken: string; key: PrivateKey; expiresAt: number }

/** Fresh access token kept in memory; the persisted state is only the refresh chain. */
let current: Live | undefined

export class AuthError extends Error {
  readonly code: string

  readonly status: number | undefined

  constructor(code: string, options: { status?: number } = {}) {
    super(code)
    this.name = "AuthError"
    this.code = code
    this.status = options.status
  }
}

function record(value: unknown) {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {}
}

function text(value: unknown) {
  return typeof value === "string" ? value : undefined
}

function number(value: unknown) {
  const parsed = Number(value)

  return Number.isFinite(parsed) ? parsed : undefined
}

/** The `error` member of an OAuth error body, which is either a string or `{ code }`. */
function errorCode(value: unknown) {
  if (typeof value === "string") return value

  return text(record(value).code)
}

/**
 * One signed request.
 *
 * `dpop` is only attached when a key is present: the device-code call signs with the key it just
 * generated, and every authenticated call signs with the stored one.
 */
function signedRequest(
  origin: string,
  route: string,
  options: {
    method?: string
    json?: unknown
    form?: Record<string, string>
    token?: string
    key?: PrivateKey
    signal?: AbortSignal
    headers?: Record<string, string>
  } = {},
) {
  const method = options.method ?? "GET"
  const url = `${origin}${route}`

  // Assembled key by key from options; every value is a header string by construction.
  // oxlint-disable-next-line anti-slop/no-known-value-widening -- wire accumulator
  const headers: Record<string, string> = {
    accept: "application/json",
    "user-agent": `TekuCode/${VERSION}`,
    "x-freecode-version": VERSION,
    "x-freecode-platform": process.platform,
    "x-freecode-architecture": process.arch,
    "x-freecode-machine-identity": machineHeader(),
    ...options.headers,
  }

  if (options.form) headers["content-type"] = "application/x-www-form-urlencoded"

  if (options.json) headers["content-type"] = "application/json"

  if (options.token) headers.authorization = `DPoP ${options.token}`

  const body = options.form
    ? new URLSearchParams(options.form).toString()
    : options.json
      ? JSON.stringify(options.json)
      : undefined

  return (async () => {
    if (options.key) headers.dpop = await createProof({ key: options.key, method, url, accessToken: options.token })

    return fetch(url, { method, headers, signal: options.signal, body })
  })()
}

async function readJson(response: Response) {
  const body = await response.text()

  if (!body) return undefined

  try {
    return JSON.parse(body) as unknown
  } catch {
    return { raw: body.slice(0, 400) }
  }
}

/** Persisted credential: `{refreshToken, key}`. */
export async function loadCredential(): Promise<Credential | undefined> {
  try {
    const parsed = record(JSON.parse(await readFile(sessionFile, "utf8")))
    const refreshToken = text(parsed.refreshToken)

    if (refreshToken && isPrivateKey(parsed.key)) return { refreshToken, key: parsed.key }
  } catch {
    // not signed in
  }

  return undefined
}

async function saveCredential(credential: Credential) {
  await mkdir(credentialRoot(), { recursive: true })
  await writeFile(sessionFile, `${JSON.stringify({ version: 1, ...credential }, null, 2)}\n`, { mode: 0o600 })
  await chmod(sessionFile, 0o600).catch(() => {})
}

export function machineInstallationId() {
  return installationId(installationFile)
}

export type LoginFlow = {
  key: PrivateKey
  deviceCode: string
  userCode: string
  /** `verification_uri_complete` when the server sends one, so the browser opens pre-filled. */
  url: string
  verificationUri: string
  intervalSeconds: number
  expiresAt: number
}

/** Begin the device grant. Returns what a human needs to open. */
export async function startLogin(): Promise<LoginFlow> {
  const key = await generateKey()

  const response = await signedRequest(AUTH_ORIGIN, "/api/auth/device/code", {
    method: "POST",
    json: { client_id: CLIENT_ID, scope: SCOPE, resource: API_ORIGIN },
    key,
  })

  const body = record(await readJson(response))

  if (!response.ok) throw new AuthError(errorCode(body.error) ?? "device_code_failed", { status: response.status })

  const deviceCode = text(body.device_code)
  const userCode = text(body.user_code)
  const verificationUri = text(body.verification_uri)

  if (!deviceCode || !userCode || !verificationUri) throw new AuthError("invalid_auth_response")

  return {
    key,
    deviceCode,
    userCode,
    url: text(body.verification_uri_complete) ?? verificationUri,
    verificationUri,
    intervalSeconds: number(body.interval) || 5,
    expiresAt: Date.now() + (number(body.expires_in) ?? 600) * 1000,
  }
}

export type Account = { id: string; email?: string; name?: string; tier?: string }

export type PollResult =
  | { status: "waiting"; intervalSeconds: number }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "authenticated"; user: Account }

/** Poll once for the device grant. */
export async function pollLogin(flow: LoginFlow): Promise<PollResult> {
  const response = await signedRequest(AUTH_ORIGIN, "/api/auth/oauth2/token", {
    method: "POST",
    form: { grant_type: DEVICE_GRANT, device_code: flow.deviceCode, client_id: CLIENT_ID },
    key: flow.key,
  })

  const payload = await readJson(response)

  if (!response.ok) {
    const code = errorCode(record(payload).error)

    if (code === "authorization_pending") return { status: "waiting", intervalSeconds: flow.intervalSeconds }

    if (code === "slow_down") return { status: "waiting", intervalSeconds: flow.intervalSeconds + 5 }

    if (code === "access_denied") return { status: "denied" }

    if (code === "expired_token" || code === "invalid_grant") return { status: "expired" }

    throw new AuthError(code ?? "token_exchange_failed", { status: response.status })
  }

  return accept(flow, record(payload))
}

async function accept(flow: LoginFlow, body: Record<string, unknown>): Promise<PollResult> {
  const accessToken = text(body.access_token)
  const refreshToken = text(body.refresh_token)

  if (!accessToken || !refreshToken) throw new AuthError("invalid_auth_response")

  const user = await readSession(accessToken, flow.key)

  if (!user) throw new AuthError("invalid_session", { status: 401 })

  await saveCredential({ refreshToken, key: flow.key })
  current = { accessToken, key: flow.key, expiresAt: Date.now() + (number(body.expires_in) ?? 3600) * 1000 }

  return { status: "authenticated", user }
}

/** Who the token belongs to. */
export async function readSession(token: string, key: PrivateKey): Promise<Account | undefined> {
  const response = await signedRequest(API_ORIGIN, "/api/auth/get-session", { token, key })
  const payload = record(await readJson(response))

  if (!response.ok) return undefined

  const user = record(payload.user ?? payload)
  const id = text(user.id)

  if (!id) return undefined

  const email = text(user.email)
  const name = text(user.name)
  const tier = text(user.tier)

  // Absent fields are omitted rather than set to undefined: the rpc schema encodes optionalKey, and an
  // explicit undefined fails that encode before the renderer ever sees the status.
  return {
    id,
    ...(email === undefined ? {} : { email }),
    ...(name === undefined ? {} : { name }),
    ...(tier === undefined ? {} : { tier }),
  }
}

/**
 * Refresh, rotating the stored token.
 *
 * Refresh tokens are single-use: the response carries the next one, and the store is updated before
 * the access token is handed out, so a crash cannot leave a dead chain behind.
 */
async function refresh(credential: Credential): Promise<Live> {
  const response = await signedRequest(AUTH_ORIGIN, "/api/auth/oauth2/token", {
    method: "POST",
    form: { grant_type: REFRESH_GRANT, refresh_token: credential.refreshToken, client_id: CLIENT_ID },
    key: credential.key,
    signal: AbortSignal.timeout(60_000),
  })

  const body = record(await readJson(response))

  if (!response.ok) {
    throw new AuthError(errorCode(body.error) === "invalid_grant" ? "authentication_required" : "refresh_failed", {
      status: response.status,
    })
  }

  const accessToken = text(body.access_token)

  if (!accessToken) throw new AuthError("invalid_auth_response")

  await saveCredential({ refreshToken: text(body.refresh_token) ?? credential.refreshToken, key: credential.key })

  current = {
    accessToken,
    key: credential.key,
    expiresAt: Date.now() + (number(body.expires_in) ?? 3600) * 1000,
  }

  return current
}

/** A live access token, refreshing when it is expired or close to it. */
async function accessToken() {
  if (current && current.expiresAt - Date.now() > 60_000) return { token: current.accessToken, key: current.key }

  const credential = await loadCredential()

  if (!credential) throw new AuthError("authentication_required", { status: 401 })

  if (current) return { token: current.accessToken, key: current.key }

  const refreshed = await refresh(credential)

  return { token: refreshed.accessToken, key: refreshed.key }
}

/** Signed API request, refreshing once if the server rejects the token. */
export async function apiRequest(
  route: string,
  options: {
    method?: string
    json?: unknown
    headers?: Record<string, string>
    signal?: AbortSignal
  } = {},
) {
  const send = async (token: string, key: PrivateKey) => {
    const response = await signedRequest(API_ORIGIN, route, { ...options, token, key })
    const payload = response.headers.get("content-type")?.includes("json") ? await readJson(response) : undefined

    return { response, payload }
  }

  const first = await accessToken()
  let result = await send(first.token, first.key)

  if (result.response.status === 401) {
    const credential = await loadCredential()

    if (!credential) throw new AuthError("authentication_required", { status: 401 })

    const refreshed = await refresh(credential)
    result = await send(refreshed.accessToken, refreshed.key)
  }

  return result
}

/**
 * Signed request whose body is left unread, for streaming.
 *
 * A chat completion can run for minutes, so the body is handed back as it arrives. The only case
 * that reads it is a 401, which is a small JSON body discarded before the retry.
 */
export async function apiStream(
  route: string,
  options: {
    method?: string
    json?: unknown
    headers?: Record<string, string>
    signal?: AbortSignal
  } = {},
) {
  const send = (token: string, key: PrivateKey) =>
    signedRequest(API_ORIGIN, route, { method: "POST", ...options, token, key })

  const first = await accessToken()
  let response = await send(first.token, first.key)

  if (response.status === 401) {
    await response.arrayBuffer().catch(() => {})
    const credential = await loadCredential()

    if (!credential) throw new AuthError("authentication_required", { status: 401 })

    const refreshed = await refresh(credential)
    response = await send(refreshed.accessToken, refreshed.key)
  }

  return response
}

/** The signed-in account, or undefined. */
export async function account(): Promise<Account | undefined> {
  const credential = await loadCredential()

  if (!credential) return undefined

  try {
    const live = await accessToken()

    return await readSession(live.token, live.key)
  } catch {
    return undefined
  }
}

export type FundedModel = Record<string, unknown>

/** Catalogue of models this account may run, with the default id. */
export async function fundedModels(): Promise<{ models: FundedModel[]; defaultModel: string }> {
  const { response, payload } = await apiRequest("/api/workspace/funded-models")

  if (!response.ok) throw new AuthError("funded_models_failed", { status: response.status })

  const body = record(payload)
  const models = Array.isArray(body.models) ? body.models.map(record) : []
  const first = text(models[0]?.id) ?? text(models[0]?.model) ?? text(models[0]?.slug)

  if (!models.length || !first) throw new AuthError("no_funded_models")

  return { models, defaultModel: text(body.defaultModel) ?? first }
}

export function signOut() {
  current = undefined
}
