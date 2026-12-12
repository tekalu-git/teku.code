/**
 * OAuth for the Cloudflare MCP servers, done here rather than by an editor.
 *
 * Cloudflare's servers refuse a bare POST with 401 and point at their own
 * authorization server. The flow is ordinary MCP OAuth:
 *
 *   POST /register          dynamic client registration, no secret
 *   GET  /authorize         the page the user approves
 *   POST /token             code → access + refresh
 *
 * Tokens are stored per server beside the app's other secrets, mode 600. A
 * refresh happens when the access token is close to expiring, so a long session
 * does not drop its tools.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { home } from './paths.mjs'

const REDIRECT_PORT = Number(process.env.TEKUCODE_OAUTH_PORT) || 53682
const REDIRECT_PATH = '/callback'

const tokenRoot = join(home, 'mcp-oauth')
const clientFile = join(tokenRoot, 'client.json')

export class OAuthError extends Error {
  constructor(message) {
    super(message)
    this.name = 'OAuthError'
  }
}

function tokenFile(server) {
  return join(tokenRoot, `${server.replace(/[^A-Za-z0-9._-]/g, '-')}.json`)
}

function b64url(bytes) {
  return Buffer.from(bytes).toString('base64url')
}

/** RFC 7636 S256. */
function challenge(verifier) {
  return b64url(createHash('sha256').update(verifier).digest())
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return undefined
  }
}

async function writeJson(file, value) {
  await mkdir(tokenRoot, { recursive: true })
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}

/** The authorization server's metadata, read once per run. */
async function metadata(issuer) {
  const response = await fetch(`${issuer}/.well-known/oauth-authorization-server`)
  if (!response.ok) throw new OAuthError(`could not read OAuth metadata from ${issuer}`)
  return response.json()
}

/** Where a protected resource points for its auth server. */
export async function discover(resourceUrl) {
  const url = new URL(resourceUrl)
  const candidates = [
    `${url.origin}/.well-known/oauth-protected-resource${url.pathname}`,
    `${url.origin}/.well-known/oauth-protected-resource`,
  ]
  for (const candidate of candidates) {
    try {
      const response = await fetch(candidate)
      if (!response.ok) continue
      const body = await response.json()
      if (body?.authorization_servers?.[0]) {
        return { issuer: body.authorization_servers[0], scopes: body.scopes_supported ?? [] }
      }
    } catch {
      // try the next one
    }
  }
  throw new OAuthError(`no protected-resource metadata at ${resourceUrl}`)
}

/** One client registration shared by every Cloudflare server. */
async function client(metadataUrl) {
  const existing = await readJson(clientFile)
  if (existing?.client_id && existing.metadata_url === metadataUrl) return existing

  const response = await fetch(metadataUrl.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'TekuCode',
      redirect_uris: [`http://127.0.0.1:${REDIRECT_PORT}${REDIRECT_PATH}`],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'offline_access',
    }),
  })
  if (!response.ok) {
    throw new OAuthError(`client registration failed (${response.status})`)
  }
  const body = await response.json()
  const record = {
    client_id: body.client_id,
    redirect_uri: `http://127.0.0.1:${REDIRECT_PORT}${REDIRECT_PATH}`,
    metadata_url: metadataUrl,
  }
  await writeJson(clientFile, record)
  return record
}

/**
 * Run the flow for one server and store the token.
 *
 * @param {string} server  the name used to store the token
 * @param {string} url     the MCP endpoint
 * @param {(url: string) => void} [open]  called with the approval URL
 */
export async function authorize(server, url, open) {
  const discovered = await discover(url)
  const meta = await metadata(discovered.issuer)
  const registered = await client(meta)

  const verifier = b64url(randomBytes(32))
  const state = randomUUID()

  const auth = new URL(meta.authorization_endpoint)
  auth.searchParams.set('response_type', 'code')
  auth.searchParams.set('client_id', registered.client_id)
  auth.searchParams.set('redirect_uri', registered.redirect_uri)
  auth.searchParams.set('state', state)
  auth.searchParams.set('code_challenge', challenge(verifier))
  auth.searchParams.set('code_challenge_method', 'S256')
  // offline_access is what makes a refresh token come back.
  auth.searchParams.set('scope', ['offline_access', ...discovered.scopes].join(' '))

  const code = await waitForCode(auth.toString(), state, open ?? defaultOpen)

  const response = await fetch(meta.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: registered.client_id,
      redirect_uri: registered.redirect_uri,
      code_verifier: verifier,
    }).toString(),
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok || !body.access_token) {
    throw new OAuthError(`token exchange failed (${response.status}) ${body.error ?? ''}`.trim())
  }

  const record = {
    server,
    url,
    token_endpoint: meta.token_endpoint,
    client_id: registered.client_id,
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    expires_at: Date.now() + (Number(body.expires_in) || 3600) * 1000,
  }
  await writeJson(tokenFile(server), record)
  return record
}

/** Serve one callback on loopback and wait for the code. */
function waitForCode(authUrl, state, open) {
  return new Promise((resolve, reject) => {
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', `http://127.0.0.1:${REDIRECT_PORT}`)
      if (url.pathname !== REDIRECT_PATH) {
        response.writeHead(404).end()
        return
      }
      const error = url.searchParams.get('error')
      const returnedState = url.searchParams.get('state')
      const code = url.searchParams.get('code')

      if (error) {
        response.writeHead(200, { 'content-type': 'text/html' }).end(page('Authorization failed', error))
        finish(new OAuthError(error))
        return
      }
      if (returnedState !== state) {
        response.writeHead(400, { 'content-type': 'text/html' }).end(page('State mismatch', 'Try again.'))
        finish(new OAuthError('state mismatch'))
        return
      }
      if (!code) {
        response.writeHead(400, { 'content-type': 'text/html' }).end(page('No code returned', 'Try again.'))
        finish(new OAuthError('no code returned'))
        return
      }
      response.writeHead(200, { 'content-type': 'text/html' }).end(page('TekuCode is connected', 'You can close this tab.'))
      finish(undefined, code)
    })

    const timer = setTimeout(() => finish(new OAuthError('timed out waiting for approval')), 5 * 60_000)

    function finish(error, code) {
      clearTimeout(timer)
      server.close()
      if (error) reject(error)
      else resolve(code)
    }

    server.on('error', (error) => finish(error))
    server.listen(REDIRECT_PORT, '127.0.0.1', () => {
      if (open) open(authUrl)
      else process.stdout.write(`\nOpen this URL to approve ${authUrl}\n\n`)
    })
  })
}

/** `TEKUCODE_BROWSER` wins, then the usual desktop openers. */
function defaultOpen(url) {
  const configured = process.env.TEKUCODE_BROWSER?.trim()
  const candidates = configured ? [configured] : ['xdg-open', 'librewolf', 'firefox', 'google-chrome', 'chromium']
  for (const command of candidates) {
    try {
      const child = spawn(command, [url], { stdio: 'ignore', detached: true })
      child.on('error', () => {})
      child.unref()
      return
    } catch {
      // try the next one
    }
  }
  process.stdout.write(`\nOpen this URL to approve:\n${url}\n\n`)
}

function page(title, detail) {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font-family:system-ui,sans-serif;background:#101316;color:#cfd4d9;display:grid;place-items:center;height:100vh;margin:0">
<div style="text-align:center"><h1 style="font-size:20px;font-weight:600">${title}</h1><p style="color:#8b949d">${detail}</p></div>`
}

/** A valid access token, refreshed when it is close to expiring. */
export async function accessToken(server) {
  const record = await readJson(tokenFile(server))
  if (!record) return undefined
  if (record.expires_at - Date.now() > 60_000) return record.access_token
  if (!record.refresh_token) return undefined

  const response = await fetch(record.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: record.refresh_token,
      client_id: record.client_id,
    }).toString(),
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok || !body.access_token) return undefined

  const next = {
    ...record,
    access_token: body.access_token,
    refresh_token: body.refresh_token ?? record.refresh_token,
    expires_at: Date.now() + (Number(body.expires_in) || 3600) * 1000,
  }
  await writeJson(tokenFile(server), next)
  return next.access_token
}

export async function forget(server) {
  try {
    await writeFile(tokenFile(server), '')
  } catch {
    // nothing stored
  }
  return true
}

export async function stored(server) {
  const record = await readJson(tokenFile(server))
  return record ? { expiresAt: record.expires_at, url: record.url } : undefined
}
