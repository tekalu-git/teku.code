/**
 * Freecode auth for this app.
 *
 * OAuth 2.0 device grant against `auth.freecode.sh`, proof-of-possession signed
 * with a local P-256 key, refresh tokens rotated on every use. The stored
 * credential is this app's own — the Freecode desktop app's session is a
 * separate chain and is never read, so signing in here cannot log it out.
 *
 *   POST /api/auth/device/code                          start the device grant
 *   POST /api/auth/oauth2/token   (device_code grant)   exchange for tokens
 *   POST /api/auth/oauth2/token   (refresh_token grant) rotate
 *   GET  /api/auth/get-session                          who is signed in
 *
 * Authenticated calls use `authorization: DPoP <access token>` plus a `DPoP`
 * proof whose `ath` claim binds the token.
 */
import { readFile, writeFile, mkdir, chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { createProof, generateKey, isPrivateKey } from './dpop.mjs'
import { installationId, machineHeader } from './identity.mjs'
import { home, sessionFile } from './paths.mjs'

export const AUTH_ORIGIN = process.env.TEKUCODE_AUTH_URL || 'https://auth.freecode.sh'
export const API_ORIGIN = process.env.TEKUCODE_API_URL || 'https://api.freecode.sh'

const CLIENT_ID = 'freecode-cli'
const SCOPE = 'openid profile email offline_access freecode:inference'
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
const REFRESH_GRANT = 'refresh_token'
const VERSION = '0.1.0'

const installationFile = join(home, 'installation')

/** Fresh access token kept in memory; persisted state is only the refresh chain. */
let current

export class AuthError extends Error {
  constructor(code, { status, retryAfter } = {}) {
    super(code)
    this.name = 'AuthError'
    this.code = code
    this.status = status
    this.retryAfter = retryAfter
  }
}

function clientHeaders() {
  return {
    'user-agent': `TekuCode/${VERSION}`,
    'x-freecode-version': VERSION,
    'x-freecode-platform': process.platform,
    'x-freecode-architecture': process.arch,
  }
}

/**
 * One signed request.
 *
 * @param {string} origin
 * @param {string} path
 * @param {object} [options]
 * @param {string} [options.method]
 * @param {object} [options.json]      JSON body
 * @param {object} [options.form]      form-encoded body
 * @param {string} [options.token]     access token to present
 * @param {object} [options.key]       DPoP key
 * @param {AbortSignal} [options.signal]
 */
async function signedRequest(origin, path, { method = 'GET', json, form, token, key, signal, headers = {} } = {}) {
  const url = `${origin}${path}`
  const requestHeaders = { accept: 'application/json', ...clientHeaders(), ...headers }
  if (form) requestHeaders['content-type'] = 'application/x-www-form-urlencoded'
  if (json) requestHeaders['content-type'] = 'application/json'
  requestHeaders['x-freecode-machine-identity'] = machineHeader()
  if (key) requestHeaders.dpop = await createProof({ key, method, url, accessToken: token })
  if (token) requestHeaders.authorization = `DPoP ${token}`
  return fetch(url, {
    method,
    headers: requestHeaders,
    signal,
    ...(form ? { body: new URLSearchParams(form).toString() } : {}),
    ...(json ? { body: JSON.stringify(json) } : {}),
  })
}

async function readJson(response) {
  const text = await response.text()
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return { raw: text.slice(0, 400) }
  }
}

/** Persisted credential: `{refreshToken, key}`. */
export async function loadCredential() {
  try {
    const parsed = JSON.parse(await readFile(sessionFile, 'utf8'))
    if (typeof parsed?.refreshToken === 'string' && parsed.refreshToken && isPrivateKey(parsed.key)) {
      return { refreshToken: parsed.refreshToken, key: parsed.key }
    }
  } catch {
    // not signed in
  }
  return undefined
}

async function saveCredential(credential) {
  await mkdir(home, { recursive: true })
  await writeFile(sessionFile, `${JSON.stringify({ version: 1, ...credential }, null, 2)}\n`, { mode: 0o600 })
  await chmod(sessionFile, 0o600).catch(() => {})
}

export function machineInstallationId() {
  return installationId(installationFile)
}

/** Begin the device grant. Returns what the human needs to open. */
export async function startLogin() {
  const key = await generateKey()
  const response = await signedRequest(AUTH_ORIGIN, '/api/auth/device/code', {
    method: 'POST',
    json: { client_id: CLIENT_ID, scope: SCOPE, resource: API_ORIGIN },
    key,
  })
  const body = await readJson(response)
  if (!response.ok) throw new AuthError(body?.error ?? 'device_code_failed', { status: response.status })
  if (!body?.device_code || !body?.user_code) throw new AuthError('invalid_auth_response')
  return {
    key,
    deviceCode: body.device_code,
    userCode: body.user_code,
    url: body.verification_uri_complete ?? body.verification_uri,
    verificationUri: body.verification_uri,
    intervalSeconds: Number(body.interval) || 5,
    expiresAt: Date.now() + (Number(body.expires_in) || 600) * 1000,
  }
}

/**
 * Poll once for the device grant.
 *
 * @returns {Promise<{status:'waiting'|'denied'|'expired'|'authenticated', user?: object, intervalSeconds?: number}>}
 */
export async function pollLogin(flow) {
  const response = await signedRequest(AUTH_ORIGIN, '/api/auth/oauth2/token', {
    method: 'POST',
    form: { grant_type: DEVICE_GRANT, device_code: flow.deviceCode, client_id: CLIENT_ID },
    key: flow.key,
  })
  const body = await readJson(response)
  if (!response.ok) {
    if (body?.error === 'authorization_pending') return { status: 'waiting', intervalSeconds: flow.intervalSeconds }
    if (body?.error === 'slow_down') return { status: 'waiting', intervalSeconds: flow.intervalSeconds + 5 }
    if (body?.error === 'access_denied') return { status: 'denied' }
    if (body?.error === 'expired_token' || body?.error === 'invalid_grant') return { status: 'expired' }
    throw new AuthError(body?.error ?? 'token_exchange_failed', { status: response.status })
  }
  return accept(flow, body)
}

async function accept(flow, body) {
  const accessToken = body?.access_token
  const refreshToken = body?.refresh_token
  if (typeof accessToken !== 'string' || typeof refreshToken !== 'string') {
    throw new AuthError('invalid_auth_response')
  }
  const session = await readSession(accessToken, flow.key)
  if (!session?.id) throw new AuthError('invalid_session', { status: 401 })
  await saveCredential({ refreshToken, key: flow.key })
  current = { accessToken, key: flow.key, expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000 }
  return { status: 'authenticated', user: session }
}

/** Who the token belongs to. */
export async function readSession(token, key) {
  const response = await signedRequest(API_ORIGIN, '/api/auth/get-session', { token, key })
  const body = await readJson(response)
  if (!response.ok) return undefined
  const user = body?.user ?? body
  if (!user?.id) return undefined
  return { id: user.id, email: user.email, name: user.name, tier: user.tier }
}

/**
 * Refresh, rotating the stored token.
 *
 * Refresh tokens are single-use: the response carries the next one, and the
 * store is updated before the access token is handed out, so a crash cannot
 * leave a dead chain behind.
 */
async function refresh(credential) {
  const response = await signedRequest(AUTH_ORIGIN, '/api/auth/oauth2/token', {
    method: 'POST',
    form: { grant_type: REFRESH_GRANT, refresh_token: credential.refreshToken, client_id: CLIENT_ID },
    key: credential.key,
    signal: AbortSignal.timeout(60_000),
  })
  const body = await readJson(response)
  if (!response.ok) {
    throw new AuthError(body?.error === 'invalid_grant' ? 'authentication_required' : 'refresh_failed', {
      status: response.status,
    })
  }
  const accessToken = body?.access_token
  const refreshToken = body?.refresh_token ?? credential.refreshToken
  if (typeof accessToken !== 'string') throw new AuthError('invalid_auth_response')
  await saveCredential({ refreshToken, key: credential.key })
  current = {
    accessToken,
    key: credential.key,
    expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000,
  }
  return current
}

/** A live access token, refreshing when it is expired or close to it. */
export async function accessToken() {
  if (current && current.expiresAt - Date.now() > 60_000) return { token: current.accessToken, key: current.key }
  const credential = await loadCredential()
  if (!credential) throw new AuthError('authentication_required', { status: 401 })
  if (current) return { token: current.accessToken, key: current.key }
  const refreshed = await refresh(credential)
  return { token: refreshed.accessToken, key: refreshed.key }
}

/** Signed API request, refreshing once if the server rejects the token. */
export async function apiRequest(path, { method = 'GET', json, body, headers = {}, signal } = {}) {
  const first = await accessToken()
  const send = (token, key) =>
    signedRequest(API_ORIGIN, path, { method, json, token, key, headers, signal }).then(async (response) => ({
      response,
      payload: response.headers.get('content-type')?.includes('json') ? await readJson(response) : undefined,
    }))

  let { response, payload } = await send(first.token, first.key)
  if (response.status === 401) {
    const credential = await loadCredential()
    if (!credential) throw new AuthError('authentication_required', { status: 401 })
    const refreshed = await refresh(credential)
    ;({ response, payload } = await send(refreshed.accessToken, refreshed.key))
  }
  if (response.status === 403 && payload?.error === 'device_verification_required') {
    // The device fingerprint changed under us; a fresh registration is enough.
    const retry = await send((await accessToken()).token, (await accessToken()).key)
    if (retry.response.ok) return retry
  }
  return { response, payload }
}

/**
 * Signed request whose body is left unread, for streaming.
 *
 * A streaming chat completion can run for minutes, so the body must be handed
 * back as it arrives instead of being buffered. The only case that reads it is
 * a 401, which is a small JSON body and is thrown away before the retry.
 *
 * @returns {Promise<Response>} the undici response, body untouched
 */
export async function apiStream(path, { method = 'POST', json, headers = {}, signal } = {}) {
  const first = await accessToken()
  const send = (token, key) => signedRequest(API_ORIGIN, path, { method, json, token, key, headers, signal })

  let response = await send(first.token, first.key)
  if (response.status === 401) {
    await response.arrayBuffer().catch(() => {})
    const credential = await loadCredential()
    if (!credential) throw new AuthError('authentication_required', { status: 401 })
    const refreshed = await refresh(credential)
    response = await send(refreshed.accessToken, refreshed.key)
  }
  return response
}

/** The signed-in account, or undefined. */
export async function account() {
  const credential = await loadCredential()
  if (!credential) return undefined
  try {
    const live = await accessToken()
    return await readSession(live.token, live.key)
  } catch {
    return undefined
  }
}

/** Catalogue of models this account may run, with the default id. */
export async function fundedModels() {
  const { response, payload } = await apiRequest('/api/workspace/funded-models')
  if (!response.ok) throw new AuthError('funded_models_failed', { status: response.status })
  const models = Array.isArray(payload?.models) ? payload.models : []
  if (!models.length) throw new AuthError('no_funded_models')
  return { models, defaultModel: payload.defaultModel ?? models[0].id }
}

export function signOut() {
  current = undefined
}
