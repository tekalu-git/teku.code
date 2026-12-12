/**
 * The loopback listener, decoupled from opening a browser.
 *
 * `waitForCode` in `oauth.mjs` starts a server and hands the URL to an opener.
 * Here the server comes up first and prints the URL, so the approval page can be
 * opened in whichever browser the account actually lives in — a machine with
 * several browsers makes `xdg-open` a coin toss.
 *
 * Usage:
 *   node script/auth-listen.mjs cloudflare-api https://mcp.cloudflare.com/mcp
 *
 * It prints the URL, waits for the callback, exchanges the code and stores the
 * token. Nothing is opened for you.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { home } from '../src/paths.mjs'

const server = process.argv[2] || 'cloudflare-api'
const serverUrl = process.argv[3] || 'https://mcp.cloudflare.com/mcp'
const port = Number(process.env.TEKUCODE_OAUTH_PORT) || 53682
const redirect = `http://127.0.0.1:${port}/callback`

const tokenRoot = join(home, 'mcp-oauth')
const clientFile = join(tokenRoot, 'client.json')

const b64url = (bytes) => Buffer.from(bytes).toString('base64url')

const resource = new URL(serverUrl)
const meta = await fetch(
  `${resource.origin}/.well-known/oauth-protected-resource${resource.pathname}`,
).then((response) => response.json())
const issuer = meta.authorization_servers[0]
const auth = await fetch(`${issuer}/.well-known/oauth-authorization-server`).then((response) => response.json())

let client
try {
  const stored = JSON.parse(await readFile(clientFile, 'utf8'))
  if (stored?.client_id && stored.redirect_uri === redirect) client = stored
} catch {
  client = undefined
}

if (!client) {
  const registered = await fetch(auth.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'TekuCode',
      redirect_uris: [redirect],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'offline_access',
    }),
  }).then((response) => response.json())
  client = { client_id: registered.client_id, redirect_uri: redirect }
  await mkdir(tokenRoot, { recursive: true })
  await writeFile(clientFile, `${JSON.stringify({ ...client, issuer }, null, 2)}\n`, { mode: 0o600 })
}

const verifier = b64url(randomBytes(32))
const challenge = b64url(createHash('sha256').update(verifier).digest())

const url = new URL(auth.authorization_endpoint)
url.searchParams.set('response_type', 'code')
url.searchParams.set('client_id', client.client_id)
url.searchParams.set('redirect_uri', client.redirect_uri)
url.searchParams.set('code_challenge', challenge)
url.searchParams.set('code_challenge_method', 'S256')
url.searchParams.set('scope', ['offline_access', ...(meta.scopes_supported ?? [])].join(' '))

const code = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => {
    listener.close()
    reject(new Error('timed out after 5 minutes'))
  }, 5 * 60_000)

  const listener = createServer((request, response) => {
    const incoming = new URL(request.url ?? '/', redirect)
    if (incoming.pathname !== '/callback') {
      response.writeHead(404).end()
      return
    }
    const error = incoming.searchParams.get('error')
    const value = incoming.searchParams.get('code')

    const finish = (page, status) => {
      response.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }).end(page)
      clearTimeout(timer)
      listener.close()
    }

    if (error || !value) {
      finish(page('Authorization failed', error ?? 'no code returned'), 400)
      reject(new Error(error ?? 'no code returned'))
      return
    }
    finish(page('Connected', 'TekuCode has the token. You can close this tab.'), 200)
    resolve(value)
  })

  listener.on('error', (error) => {
    clearTimeout(timer)
    reject(error)
  })

  listener.listen(port, '127.0.0.1', () => {
    process.stdout.write('\nOpen this in the browser your Cloudflare account is signed into:\n\n')
    process.stdout.write(`${url.toString()}\n\n`)
    process.stdout.write('waiting for the callback…\n')
  })
})

const response = await fetch(auth.token_endpoint, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id: client.client_id,
    redirect_uri: client.redirect_uri,
    code_verifier: verifier,
  }).toString(),
})
const body = await response.json().catch(() => ({}))
if (!response.ok || !body.access_token) {
  process.stderr.write(`token exchange failed (${response.status}) ${JSON.stringify(body).slice(0, 300)}\n`)
  process.exit(1)
}

await mkdir(tokenRoot, { recursive: true })
await writeFile(
  join(tokenRoot, `${server}.json`),
  `${JSON.stringify({
    server,
    url: serverUrl,
    token_endpoint: auth.token_endpoint,
    client_id: client.client_id,
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    expires_at: Date.now() + (Number(body.expires_in) || 3600) * 1000,
  }, null, 2)}\n`,
  { mode: 0o600 },
)

process.stdout.write(`authorized ${server}\n`)

function page(title, detail) {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font-family:system-ui,sans-serif;background:#101316;color:#cfd4d9;display:grid;place-items:center;height:100vh;margin:0">
<div style="text-align:center"><h1 style="font-size:20px;font-weight:600">${title}</h1><p style="color:#8b949d">${detail}</p></div>`
}
