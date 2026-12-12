/**
 * Build the Cloudflare approval URL and print it, without opening anything.
 *
 * `mcp auth` does the whole flow (listener, exchange, storage), but it also
 * opens a browser, and on a machine with more than one that is the wrong browser
 * half the time. This prints the exact URL and waits for the code on stdin, so
 * it can be pasted into whichever browser the account is signed into.
 */
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { home } from '../src/paths.mjs'

const server = process.argv[2] || 'cloudflare-api'
const serverUrl = process.argv[3] || 'https://mcp.cloudflare.com/mcp'

const tokenRoot = join(home, 'mcp-oauth')
const clientFile = join(tokenRoot, 'client.json')

const b64url = (bytes) => Buffer.from(bytes).toString('base64url')

const resource = new URL(serverUrl)
const meta = await fetch(`${resource.origin}/.well-known/oauth-protected-resource${resource.pathname}`).then((r) => r.json())
const issuer = meta.authorization_servers[0]
const auth = await fetch(`${issuer}/.well-known/oauth-authorization-server`).then((r) => r.json())

let client
try {
  client = JSON.parse(await readFile(clientFile, 'utf8'))
} catch {
  client = undefined
}
if (!client?.client_id) {
  const registered = await fetch(auth.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'TekuCode',
      redirect_uris: ['http://127.0.0.1:53682/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'offline_access',
    }),
  }).then((r) => r.json())
  client = { client_id: registered.client_id, redirect_uri: 'http://127.0.0.1:53682/callback' }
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

process.stdout.write(`\n${url.toString()}\n\n`)
process.stdout.write(`after approving, the browser will fail to reach 127.0.0.1:53682 —\n`)
process.stdout.write(`copy that URL from the address bar and paste it here:\n> `)

const answer = await new Promise((resolve) => {
  process.stdin.setEncoding('utf8')
  process.stdin.once('data', (data) => resolve(String(data).trim()))
})

const code = answer.includes('code=') ? new URL(answer).searchParams.get('code') : answer
if (!code) {
  process.stderr.write('no code\n')
  process.exit(1)
}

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
  process.stderr.write(`token exchange failed (${response.status}) ${JSON.stringify(body).slice(0, 200)}\n`)
  process.exit(1)
}

const { mkdir, writeFile } = await import('node:fs/promises')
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
