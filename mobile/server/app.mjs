/**
 * TekuCode Mobile — the HTTP server that runs on the phone.
 *
 * One loopback process serves the app shell and the JSON API, and it is the
 * only thing that ever holds the Freecode credential. The UI talks to it, it
 * talks to auth.freecode.sh / api.freecode.sh. No PC, no desktop service, no
 * opencode engine required.
 *
 *   GET  /                      app shell (installs a per-run cookie)
 *   GET  /api/status            account + server info
 *   POST /api/login/start       begin the device grant
 *   GET  /api/login/:id         poll that grant
 *   POST /api/logout            forget the credential on this phone
 *   GET  /api/models            funded catalogue
 *   POST /api/chat              stream a reply (SSE frames)
 *   GET  /api/doctor[?live=1]   honest checks, optional round trip
 *
 * The listener is 127.0.0.1 only. The API additionally requires the per-run
 * cookie (or `x-teku-key`), so another app on the phone cannot drive the
 * account just by finding the port.
 */
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AuthError, fundedModels } from '../../cli/src/auth.mjs'
import { home } from '../../cli/src/paths.mjs'
import { beginLogin, forgetLogin, loginStatus, logout, whoami } from './login.mjs'
import {
  bareModel,
  openChat,
  ssePayloads,
  translateEvent,
  upstreamError,
} from './inference.mjs'
import { clampInt, contentType, isLoopback, parseCookies, readJsonBody, sendError, sendJson } from './util.mjs'

const WEB_ROOT = fileURLToPath(new URL('../web/', import.meta.url))
const VERSION = '0.1.0'
const CHAT_TIMEOUT_MS = 15 * 60_000
const MAX_CHAT_BYTES = 16 * 1024 * 1024

/**
 * Android has no /etc/machine-id, and the API wants a stable, strong-quality
 * device shape. Persist a random id on first launch and hand it to identity.mjs.
 */
function ensureMachineId() {
  if (process.env.TEKUCODE_MACHINE_ID) return
  const file = join(home, 'machine-id')
  try {
    const stored = readFileSync(file, 'utf8').trim()
    if (stored) {
      process.env.TEKUCODE_MACHINE_ID = stored
      return
    }
  } catch {
    // first run
  }
  const id = randomUUID()
  mkdirSync(home, { recursive: true })
  writeFileSync(file, `${id}\n`, { mode: 0o600 })
  process.env.TEKUCODE_MACHINE_ID = id
}

ensureMachineId()

function setRunCookie(response, key) {
  response.setHeader(
    'set-cookie',
    `teku=${encodeURIComponent(key)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`,
  )
}

function authorized(request, key) {
  if (request.headers['x-teku-key'] === key) return true
  return parseCookies(request.headers.cookie ?? '').teku === key
}

async function serveStatic(request, response, url, key) {
  let pathname
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    return sendError(response, 400, 'bad_path', 'Malformed path')
  }
  // The launch URL carries the run key; trade it for the cookie and lose it
  // from the address bar so it does not end up in a screenshot or history.
  if (url.searchParams.get('k') === key) {
    if (url.pathname !== '/') {
      response.writeHead(302, { location: '/', 'cache-control': 'no-store' })
      return response.end()
    }
    setRunCookie(response, key)
  }

  if (pathname === '/' || pathname === '') pathname = '/index.html'
  if (pathname.endsWith('/')) pathname += 'index.html'

  const file = resolve(WEB_ROOT, `.${normalize(pathname)}`)
  if (!file.startsWith(resolve(WEB_ROOT) + sep)) {
    return sendError(response, 403, 'forbidden', 'Outside the app shell')
  }

  let info
  try {
    info = statSync(file)
  } catch {
    return sendError(response, 404, 'not_found', 'Not found')
  }
  if (!info.isFile()) return sendError(response, 404, 'not_found', 'Not found')

  const body = await readFile(file)
  const html = extname(file) === '.html'
  if (html) setRunCookie(response, key)
  response.writeHead(200, {
    'content-type': contentType(file),
    'content-length': body.length,
    'cache-control': html ? 'no-store' : 'public, max-age=3600',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy':
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  })
  response.end(request.method === 'HEAD' ? undefined : body)
}

async function handleChat(request, response, key) {
  const body = await readJsonBody(request, MAX_CHAT_BYTES)
  const model = bareModel(body.model)
  const maxTokens = clampInt(body.maxTokens ?? body.max_tokens, 256, 32000, 8192)

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(new Error('chat_timeout')), CHAT_TIMEOUT_MS)
  timeout.unref?.()
  response.on('close', () => {
    if (!response.writableEnded) controller.abort(new Error('client_closed'))
  })

  let upstream
  try {
    upstream = await openChat({
      model,
      messages: body.messages,
      system: body.system,
      maxTokens,
      conversation: body.conversation,
      signal: controller.signal,
    })
  } catch (error) {
    clearTimeout(timeout)
    if (error instanceof AuthError && error.code === 'authentication_required') {
      return sendError(response, 401, 'authentication_required', 'Sign in on this phone')
    }
    return sendError(response, 502, 'relay_failed', error?.message ?? 'Upstream request failed')
  }

  if (!upstream.ok) {
    const message = await upstreamError(upstream)
    clearTimeout(timeout)
    if (upstream.status === 401) return sendError(response, 401, 'authentication_required', message)
    return sendError(response, upstream.status === 429 ? 429 : 502, 'upstream_error', message)
  }

  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    'x-content-type-options': 'nosniff',
  })
  response.flushHeaders?.()

  const write = (frame) => {
    if (response.writableEnded || response.destroyed) return
    response.write(`data: ${JSON.stringify(frame)}\n\n`)
  }

  try {
    for await (const payload of ssePayloads(upstream.body)) {
      let event
      try {
        event = JSON.parse(payload)
      } catch {
        continue
      }
      for (const frame of translateEvent(event)) {
        if (frame.type === 'error') {
          write(frame)
          write({ type: 'done' })
          return
        }
        write(frame)
      }
    }
    write({ type: 'done' })
  } catch (error) {
    if (!controller.signal.aborted) {
      write({ type: 'error', message: error?.message ?? 'stream_failed' })
      write({ type: 'done' })
    }
  } finally {
    clearTimeout(timeout)
    response.end()
  }
}

async function handleApi(request, response, url, key, state) {
  const { pathname } = url
  const method = request.method ?? 'GET'

  if (!authorized(request, key)) {
    return sendError(response, 401, 'unauthorized', 'Open the app from the URL it printed')
  }

  if (pathname === '/api/status' && method === 'GET') {
    const user = await whoami()
    return sendJson(response, 200, {
      version: VERSION,
      signedIn: Boolean(user),
      user,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      startedAt: state.startedAt,
    })
  }

  if (pathname === '/api/login/start' && method === 'POST') {
    const flow = await beginLogin()
    return sendJson(response, 200, flow)
  }

  if (pathname.startsWith('/api/login/') && method === 'GET') {
    const id = pathname.slice('/api/login/'.length)
    return sendJson(response, 200, loginStatus(id))
  }

  if (pathname.startsWith('/api/login/') && method === 'DELETE') {
    forgetLogin(pathname.slice('/api/login/'.length))
    return sendJson(response, 200, { ok: true })
  }

  if (pathname === '/api/logout' && method === 'POST') {
    await logout()
    return sendJson(response, 200, { ok: true })
  }

  if (pathname === '/api/models' && method === 'GET') {
    try {
      return sendJson(response, 200, await fundedModels())
    } catch (error) {
      if (error instanceof AuthError && error.code === 'authentication_required') {
        return sendError(response, 401, 'authentication_required', 'Sign in on this phone')
      }
      return sendError(response, 502, 'models_failed', error?.message ?? 'Could not load models')
    }
  }

  if (pathname === '/api/chat' && method === 'POST') {
    return handleChat(request, response, key)
  }

  if (pathname === '/api/doctor' && method === 'GET') {
    const checks = []
    let ok = true
    const record = (name, passed, detail) => {
      checks.push({ name, ok: passed, detail })
      if (!passed) ok = false
    }
    record('server', true, `${VERSION} on node ${process.version} (${process.platform}/${process.arch})`)
    const user = await whoami()
    record('account', Boolean(user), user ? `${user.email ?? user.id} (${user.tier ?? 'unknown tier'})` : 'not signed in')
    if (user) {
      try {
        const catalogue = await fundedModels()
        record('funded models', true, catalogue.models.map((entry) => entry.id ?? entry).join(', '))
        if (url.searchParams.get('live') === '1') {
          const started = Date.now()
          const responseUpstream = await openChat({
            model: catalogue.defaultModel ?? catalogue.models[0]?.id,
            messages: [{ role: 'user', content: 'reply with the single word: ok' }],
            maxTokens: 8,
            conversation: 'doctor',
            signal: AbortSignal.timeout(120_000),
          })
          if (!responseUpstream.ok) {
            record('inference', false, await upstreamError(responseUpstream))
          } else {
            let text = ''
            for await (const payload of ssePayloads(responseUpstream.body)) {
              try {
                const event = JSON.parse(payload)
                for (const frame of translateEvent(event)) if (frame.type === 'text') text += frame.text
              } catch {
                // ignore
              }
            }
            record('inference', true, `${Date.now() - started}ms — ${text.trim() || 'ok'}`)
          }
        }
      } catch (error) {
        record('funded models', false, error?.message ?? 'failed')
      }
    }
    return sendJson(response, ok ? 200 : 503, { ok, checks })
  }

  return sendError(response, 404, 'not_found', 'Unknown API route')
}

/**
 * @param {object} [options]
 * @param {number} [options.port]
 * @param {string} [options.host]
 * @returns {Promise<{url:string, port:number, key:string, close:()=>Promise<void>}>}
 */
export async function createApp({ port = 8787, host = '127.0.0.1' } = {}) {
  const key = randomUUID()
  const state = { startedAt: Date.now() }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? '127.0.0.1'}`)
    try {
      if (!isLoopback(request.socket.remoteAddress)) {
        return sendError(response, 403, 'loopback_only', 'This server only answers on the phone')
      }
      if (url.pathname.startsWith('/api/')) {
        return await handleApi(request, response, url, key, state)
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return sendError(response, 405, 'method_not_allowed', 'GET only')
      }
      return await serveStatic(request, response, url, key)
    } catch (error) {
      if (response.headersSent) {
        response.end()
        return
      }
      const status = error?.status ?? 500
      sendError(response, status, error?.message ?? 'internal_error', 'Request failed')
    }
  })

  server.on('clientError', (_error, socket) => {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
  })

  const listener = await listen(server, port, host)
  return {
    url: `http://${host}:${listener.port}/?k=${encodeURIComponent(key)}`,
    port: listener.port,
    key,
    close: () =>
      new Promise((resolveClose) => {
        server.closeAllConnections?.()
        server.close(() => resolveClose())
      }),
  }
}

function listen(server, port, host) {
  return new Promise((resolveListen, reject) => {
    const attempt = (candidate, remaining) => {
      const onError = (error) => {
        server.off('listening', onListening)
        if (error.code === 'EADDRINUSE' && remaining > 0) return attempt(candidate + 1, remaining - 1)
        reject(error)
      }
      const onListening = () => {
        server.off('error', onError)
        resolveListen({ port: server.address().port })
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(candidate, host)
    }
    attempt(port, 20)
  })
}
