#!/usr/bin/env node
/**
 * The control panel.
 *
 * A local web app: this process serves a page on loopback and holds the admin
 * token, so the token never reaches the browser and the panel cannot be opened
 * by anything else on the network. Every action is a call to the gate.
 *
 *   TEKUCODE_GATE_URL=https://tekucode-gate.you.workers.dev \
 *   TEKUCODE_ADMIN_TOKEN=… \
 *   node gate/panel/server.mjs
 *
 * Then open the URL it prints. `--open` launches a browser.
 */
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { extname, join, normalize, resolve, sep } from 'node:path'

const WEB = fileURLToPath(new URL('./web/', import.meta.url))
const VERSION = '0.1.0'

const gate = (process.env.TEKUCODE_GATE_URL || '').trim().replace(/\/+$/, '')
const token = (process.env.TEKUCODE_ADMIN_TOKEN || '').trim()
const port = Number(process.env.TEKUCODE_PANEL_PORT) || 8790

if (!gate) {
  process.stderr.write('TEKUCODE_GATE_URL is not set. Point it at your deployed Worker.\n')
  process.exit(1)
}
if (!token) {
  process.stderr.write('TEKUCODE_ADMIN_TOKEN is not set. Use the same value as the Worker secret.\n')
  process.exit(1)
}

const key = randomUUID()

const TYPES = new Map(
  Object.entries({
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
  }),
)

async function call(path, method = 'GET', body) {
  const response = await fetch(`${gate}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  })
  const text = await response.text()
  let payload
  try {
    payload = text ? JSON.parse(text) : {}
  } catch {
    payload = { error: { code: 'bad_gateway', message: text.slice(0, 300) } }
  }
  if (!response.ok) {
    const error = new Error(payload?.error?.message || `gate answered ${response.status}`)
    error.status = response.status
    error.code = payload?.error?.code
    throw error
  }
  return payload
}

function json(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  response.end(body)
}

async function serveStatic(response, pathname) {
  let name = pathname === '/' ? '/index.html' : pathname
  if (name.endsWith('/')) name += 'index.html'
  const file = resolve(WEB, `.${normalize(name)}`)
  if (!file.startsWith(resolve(WEB) + sep)) {
    response.writeHead(403).end('forbidden')
    return
  }
  try {
    const body = await readFile(file)
    response.writeHead(200, {
      'content-type': TYPES.get(extname(file)) ?? 'application/octet-stream',
      'content-length': body.length,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    response.end(body)
  } catch {
    response.writeHead(404).end('not found')
  }
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`)

  try {
    if (url.pathname.startsWith('/api/')) {
      // The browser gets a per-run key, so another local process cannot drive
      // the panel through its own port just by guessing.
      if (request.headers['x-panel-key'] !== key) {
        json(response, 401, { error: { code: 'unauthorized', message: 'open the panel from the URL it printed' } })
        return
      }

      if (url.pathname === '/api/state' && request.method === 'GET') {
        const state = await call('/v1/admin/state')
        json(response, 200, { ...state, gate, version: VERSION })
        return
      }

      if (url.pathname === '/api/kill' && request.method === 'POST') {
        const body = await readBody(request)
        json(response, 200, await call('/v1/admin/kill', 'POST', { on: body.on === true }))
        return
      }

      if (url.pathname === '/api/block' && request.method === 'POST') {
        const body = await readBody(request)
        json(response, 200, await call('/v1/admin/block', 'POST', {
          fingerprint: body.fingerprint,
          note: body.note,
        }))
        return
      }

      if (url.pathname === '/api/unblock' && request.method === 'POST') {
        const body = await readBody(request)
        json(response, 200, await call('/v1/admin/unblock', 'POST', { fingerprint: body.fingerprint }))
        return
      }

      if (url.pathname === '/api/forget' && request.method === 'POST') {
        const body = await readBody(request)
        json(response, 200, await call('/v1/admin/forget', 'POST', { fingerprint: body.fingerprint }))
        return
      }

      json(response, 404, { error: { code: 'not_found', message: 'no such route' } })
      return
    }

    await serveStatic(response, url.pathname)
  } catch (error) {
    json(response, error.status ?? 502, {
      error: { code: error.code ?? 'panel_error', message: error.message },
    })
  }
})

async function readBody(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text.trim()) return {}
  try {
    return JSON.parse(text)
  } catch {
    return {}
  }
}

function listen(candidate, remaining) {
  server.once('error', (error) => {
    if (error.code === 'EADDRINUSE' && remaining > 0) {
      server.removeAllListeners('error')
      listen(candidate + 1, remaining - 1)
      return
    }
    process.stderr.write(`panel could not start: ${error.message}\n`)
    process.exit(1)
  })
  server.listen(candidate, '127.0.0.1', () => onListen(candidate))
}

listen(port, 10)

function onListen(port) {
  const url = `http://127.0.0.1:${port}/?k=${encodeURIComponent(key)}`
  process.stdout.write(
    [
      '',
      '  TekuCode control panel',
      `  gate: ${gate}`,
      `  ${url}`,
      '',
      '  Keep this running. The admin token stays in this process.',
      '',
    ].join('\n'),
  )
  if (process.argv.includes('--open')) {
    const browser = process.env.TEKUCODE_BROWSER?.trim()
    const command = browser || 'xdg-open'
    const child = spawn(command, [url], { stdio: 'ignore', detached: true })
    child.on('error', () => {})
    child.unref()
  }
}
